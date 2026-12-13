/*
 * Phase 25e: formation fixes after playtest pt-L (ARCHITECTURE.md "Фаза 25e", "25e-core — решения").
 * Open 80x30 grass world, RTS (rules.production), rules.formations on; fuel rule on (only the jet burns fuel).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, Formation, FormationTask, GameEvent, TriggerCondition } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { dropFarTrip } from '../src/core/logistics';
import { isKnownReason } from '../src/i18n/reasons';
import { ARRIVE_FRACTION, NOTE_AIR_RANGE, SUPPORT_FOLLOW, arrivalShare, noteContact } from '../src/core/formations';
import { compilePlan } from '../src/ai/plan-llm';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 30;

function world25e(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25e' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'he', name: 'HE', damage: 10 }, { id: 'fuel', name: 'Fuel', damage: 0 }],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 20, minRange: 2, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 2, abilities: ['entrench'] },
      { id: 'rifle', name: 'Rifle', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 10, retreatAmmo: null,
        movement: 'ground', mobility: 'tracked', speed: 2 },
      { id: 'recruit', name: 'Recruit', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 2, requiresBuilding: 'barracks' },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.25 },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 3, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
    ],
    upgrades: [],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [
        { defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 },
        { defId: 'airfield', side: 'player', x: 4, y: 26 }, { defId: 'barracks', side: 'player', x: 4, y: 14 },
      ],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 0, enemy: 0 }, income: { player: 0, enemy: 0 }, winOnWavesCleared: false,
      production: { enabled: true },
      logistics: { maxServiceDistance: 0, attachments: true },
      fuel: { enabled: true, ammoType: 'fuel' },
      formations: { enabled: true, maxFormations: 20, maxTriggers: 40 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) => ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const cmd = (sim: Simulation, ...cs: Command[]) => { for (const c of cs) sim.enqueue(c); return sim.step(); };

function unitAt(sim: Simulation, defId: string, x: number, y: number, side: 'player' | 'enemy' = 'player'): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  holdHere(e, true);
  return e;
}
const forms = (sim: Simulation): Formation[] => sim.state.formations?.player ?? [];
function create(sim: Simulation, name: string, units: Entity[], task: FormationTask | null = null): Formation {
  const ev = cmd(sim, { type: 'createFormation', side: 'player', name, unitIds: units.map((u) => u.id), task });
  expect(rejected(ev)).toEqual([]);
  return forms(sim)[forms(sim).length - 1];
}
const live = (sim: Simulation, e: Entity) => sim.state.entities[e.id];
const trig = (sim: Simulation, when: TriggerCondition, then: { formationId: number; task: FormationTask }[], name?: string) =>
  rejected(cmd(sim, { type: 'addTrigger', side: 'player', trigger: { when, then, ...(name ? { name } : {}) } }));
const lastTrig = (sim: Simulation) => sim.state.triggers!.player[sim.state.triggers!.player.length - 1];
const mv = (x: number, y: number, onArrival: 'hold' | 'entrench' | 'clear' = 'hold'): FormationTask => ({ type: 'move', x, y, attack: true, onArrival });

describe('phase 25e: arrival', () => {
  it('bug 1: an arrived trigger is tied to the goal it was written for (filled from the move task), not to another arrival', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 10, 10), b = unitAt(sim, 'tank', 10, 20);
    const fa = create(sim, 'Alpha', [a], mv(20, 10));
    const fb = create(sim, 'Bravo', [b]);
    expect(trig(sim, { type: 'arrived', formationId: fa.id }, [{ formationId: fb.id, task: { type: 'hold' } }], 'old')).toEqual([]);
    const tOld = lastTrig(sim);
    expect(tOld.when).toEqual({ type: 'arrived', formationId: fa.id, x: 20, y: 10 });
    // another order sends Alpha elsewhere before it gets there; a trigger for that goal (explicit x/y)
    cmd(sim, { type: 'setFormationTask', side: 'player', formationId: fa.id, task: mv(14, 22) });
    expect(trig(sim, { type: 'arrived', formationId: fa.id, x: 14, y: 22 }, [{ formationId: fb.id, task: mv(30, 20) }], 'new')).toEqual([]);
    const tNew = lastTrig(sim);
    sim.run(20);
    expect(fa.status).toBe('arrived');
    expect(tNew.firedAt).toBeDefined();
    expect(tOld.firedAt).toBeUndefined();
    // invalid x/y or minFraction are refused
    expect(trig(sim, { type: 'arrived', formationId: fa.id, x: -3, y: 2 }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual(['invalid trigger']);
    expect(trig(sim, { type: 'arrived', formationId: fa.id, minFraction: 1.5 }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual(['invalid trigger']);
  });

  it('bug 2: arrival = share of current members there (absent: far / rearming); status follows membership; minFraction', () => {
    const sim = new Simulation(world25e());
    const near = [unitAt(sim, 'tank', 30, 10), unitAt(sim, 'tank', 30, 11), unitAt(sim, 'tank', 31, 10)];
    const fa = create(sim, 'Alpha', near, mv(30, 10));
    const fb = create(sim, 'B', [unitAt(sim, 'tank', 5, 25)]);
    sim.run(3);
    expect(fa.status).toBe('arrived');
    // two far units join (addIds): 3 of 5 at the goal < 0.7 → not arrived any more
    const far = [unitAt(sim, 'tank', 70, 25), unitAt(sim, 'tank', 70, 27)];
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: fa.id, addIds: far.map((e) => e.id) }))).toEqual([]);
    expect(fa.unitIds).toHaveLength(5);
    expect(fa.status).toBe('moving');
    expect(arrivalShare(ctxOf(sim), fa, { x: 30, y: 10 })).toBeCloseTo(0.6);
    expect(trig(sim, { type: 'arrived', formationId: fa.id }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual([]);
    const t70 = lastTrig(sim);
    expect(trig(sim, { type: 'arrived', formationId: fa.id, minFraction: 0.5 }, [{ formationId: fb.id, task: mv(6, 25) }])).toEqual([]);
    const t50 = lastTrig(sim);
    sim.step();
    expect(t50.firedAt).toBeDefined();
    expect(t70.firedAt).toBeUndefined();
    // a rearming member counts as absent
    live(sim, near[0]).state = 'rearming';
    expect(arrivalShare(ctxOf(sim), fa, { x: 30, y: 10 })).toBeCloseTo(0.4);
    delete live(sim, near[0]).state;
    // removeIds of the far ones → arrived again
    cmd(sim, { type: 'editFormation', side: 'player', formationId: fa.id, removeIds: far.map((e) => e.id) });
    sim.run(2);
    expect(fa.unitIds).toEqual(near.map((e) => e.id));
    expect(fa.status).toBe('arrived');
    expect(ARRIVE_FRACTION).toBe(0.7);
  });

  it('bug 4: a repeated move + entrench to where the formation is already dug in leaves it dug in', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 10, 10), b = unitAt(sim, 'tank', 10, 12);
    const f = create(sim, 'A', [a, b], mv(20, 11, 'entrench'));
    sim.run(40);
    expect(live(sim, a).state).toBe('entrenched');
    expect(live(sim, b).state).toBe('entrenched');
    cmd(sim, { type: 'setFormationTask', side: 'player', formationId: f.id, task: mv(20.5, 11, 'entrench') });
    let dugOut = false;
    for (let i = 0; i < 100; i++) { sim.step(); if (live(sim, a).state !== 'entrenched' || live(sim, b).state !== 'entrenched') dugOut = true; }
    expect(dugOut).toBe(false);
    expect(f.done).toBe(true);
    expect(f.status).toBe('arrived');
  });
});

describe('phase 25e: support / bombard / trucks', () => {
  it('bug 3: aircraft sortie only within fuel reach (note otherwise)', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 72, 15), jet = unitAt(sim, 'jet', 5, 27);
    const fa = create(sim, 'A', [a], { type: 'hold' });
    const fs = create(sim, 'Air', [jet], { type: 'support', formationId: fa.id });
    fa.contactAt = sim.state.time; fa.contactSince = sim.state.time; fa.contact = { x: 74, y: 15 };
    sim.step();
    expect(fs.note).toBe(NOTE_AIR_RANGE);
    expect(isKnownReason(fs.note!)).toBe(true);
    expect(live(sim, jet).order?.type).not.toBe('move');
    // a contact within reach: it flies
    live(sim, a).x = 20; live(sim, a).y = 20;
    fa.contactAt = sim.state.time; fa.contact = { x: 21, y: 20 };
    sim.run(1.2);
    expect(fs.note).toBeUndefined();
    expect(live(sim, jet).order).toMatchObject({ type: 'move', attack: true });
  });

  it('bug 5: support artillery with nothing to hit follows SUPPORT_FOLLOW behind the target (towards its HQ); a left-behind contact is not shelled', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 20, 15), art = unitAt(sim, 'arty', 12, 15);
    const fa = create(sim, 'A', [a], mv(50, 15));
    create(sim, 'S', [art], { type: 'support', formationId: fa.id });
    sim.run(30);
    const da = Math.hypot(live(sim, a).x - live(sim, art).x, live(sim, a).y - live(sim, art).y);
    expect(live(sim, art).x).toBeGreaterThan(30); // went along
    expect(da).toBeGreaterThan(SUPPORT_FOLLOW - 4);
    expect(da).toBeLessThan(SUPPORT_FOLLOW + 6);
    expect(live(sim, art).x).toBeLessThan(live(sim, a).x); // behind (HQ is at the west)
    // A is "in contact" at a point it left 30 tiles behind: artillery doesn't shell it
    fa.contactAt = sim.state.time; fa.contact = { x: live(sim, a).x - 30, y: 15 };
    sim.run(1.5);
    expect(live(sim, art).order?.type).toBe('move');
    // followDist is validated
    expect(rejected(cmd(sim, { type: 'setFormationTask', side: 'player', formationId: forms(sim)[1].id, task: { type: 'support', formationId: fa.id, followDist: 0 } }))).toEqual(['invalid formation task']);
  });

  it('task bombard: artillery shells the point, the others hold; status arrived (not moving forever)', () => {
    const sim = new Simulation(world25e());
    const art = unitAt(sim, 'arty', 20, 15), t = unitAt(sim, 'tank', 22, 15);
    cmd(sim, { type: 'orderUnits', side: 'player', ids: [t.id], order: { type: 'move', x: 40, y: 15, attack: true } });
    const f = create(sim, 'F', [art, t], { type: 'bombard', x: 35, y: 15 });
    sim.run(2);
    expect(live(sim, art).order).toMatchObject({ type: 'bombard', x: 35, y: 15 });
    expect(live(sim, t).order?.type).toBe('hold');
    expect(f.status === 'arrived' || f.status === 'engaged').toBe(true);
    expect(rejected(cmd(sim, { type: 'setFormationTask', side: 'player', formationId: f.id, task: { type: 'bombard', x: 500, y: 1 } }))).toEqual(['invalid formation task']);
  });

  it('bug 6: a truck joining a formation drops a far trip for someone else', () => {
    const sim = new Simulation(world25e());
    const tank = unitAt(sim, 'tank', 60, 22);
    const truck = spawnUnit(ctxOf(sim), 'player', 'truck', { x: 60, y: 20 });
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    const ctx = ctxOf(sim);
    // a near trip is kept, a far one dropped (unit check)
    truck.state = 'delivering'; truck.deliverToId = hq.id;
    expect(dropFarTrip(ctx, truck, { x: 10, y: 5 })).toBe(false);
    expect(truck.deliverToId).toBe(hq.id);
    // via the formation: joins (own formation → attached to its members) and drops the 60-tile trip
    create(sim, 'T', [tank, truck], { type: 'hold' });
    expect(live(sim, truck).attachedTo).toEqual([tank.id]);
    expect(live(sim, truck).deliverToId ?? null).not.toBe(hq.id);
  });

  it('bug 7: escort without contact is arrived when in place; engaged only by contacts near the formation centre', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 30, 10), e = unitAt(sim, 'tank', 28, 12);
    const fa = create(sim, 'A', [a], { type: 'hold' });
    const fe = create(sim, 'E', [e], { type: 'escort', formationId: fa.id });
    sim.run(8);
    expect(fe.status).toBe('arrived');
    // 5 near + 1 far member: the far one's contact doesn't count
    const near = [10, 11, 12, 13, 14].map((y) => unitAt(sim, 'tank', 10, y));
    const far = unitAt(sim, 'tank', 75, 25);
    const g = create(sim, 'G', [...near, far], { type: 'hold' });
    noteContact(ctxOf(sim), live(sim, far), 76, 25);
    sim.step();
    expect(g.status).not.toBe('engaged');
    noteContact(ctxOf(sim), live(sim, near[0]), 12, 10);
    sim.step();
    expect(g.status).toBe('engaged');
  });
});

describe('phase 25e: triggers and commands', () => {
  it('a contact trigger added during an ongoing contact waits for a new contact', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 30, 10), b = unitAt(sim, 'tank', 10, 20);
    const fa = create(sim, 'A', [a]), fb = create(sim, 'B', [b]);
    const ctx = ctxOf(sim);
    noteContact(ctx, live(sim, a), 31, 10);
    sim.run(1);
    expect(trig(sim, { type: 'contact', formationId: fa.id }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual([]);
    const t = lastTrig(sim);
    for (let i = 0; i < 5; i++) { noteContact(ctx, live(sim, a), 31, 10); sim.run(1); } // the same episode goes on
    expect(t.firedAt).toBeUndefined();
    sim.run(11); // quiet > CONTACT_MEMORY
    expect(t.firedAt).toBeUndefined();
    noteContact(ctx, live(sim, a), 31, 10);
    sim.step();
    expect(t.firedAt).toBeDefined();
  });

  it('fired triggers are outside maxTriggers; disband removes triggers on the formation and its steps elsewhere', () => {
    const sim = new Simulation(world25e((w) => { w.rules!.formations = { enabled: true, maxFormations: 20, maxTriggers: 2 }; }));
    const a = unitAt(sim, 'tank', 30, 10), b = unitAt(sim, 'tank', 10, 20), c = unitAt(sim, 'tank', 10, 25);
    const fa = create(sim, 'A', [a]), fb = create(sim, 'B', [b]), fc = create(sim, 'C', [c]);
    expect(trig(sim, { type: 'time', at: 0 }, [{ formationId: fa.id, task: { type: 'hold' } }])).toEqual([]);
    sim.step();
    expect(lastTrig(sim).firedAt).toBeDefined();
    expect(trig(sim, { type: 'contact', formationId: fb.id }, [{ formationId: fa.id, task: { type: 'hold' } }])).toEqual([]);
    expect(trig(sim, { type: 'time', at: 999 }, [{ formationId: fb.id, task: { type: 'hold' } }, { formationId: fc.id, task: { type: 'hold' } }])).toEqual([]);
    expect(trig(sim, { type: 'time', at: 998 }, [{ formationId: fa.id, task: { type: 'hold' } }])).toEqual(['too many triggers']);
    expect(sim.state.triggers!.player).toHaveLength(3);
    cmd(sim, { type: 'disbandFormation', side: 'player', formationId: fb.id });
    const ts = sim.state.triggers!.player;
    expect(ts).toHaveLength(2); // the contact-on-B trigger is gone
    expect(ts[1].then.map((s) => s.formationId)).toEqual([fc.id]); // B's step dropped, C's kept
    cmd(sim, { type: 'disbandFormation', side: 'player', formationId: fc.id });
    expect(sim.state.triggers!.player).toHaveLength(1); // no steps left → removed
  });

  it('ready / supplyLow conditions', () => {
    const sim = new Simulation(world25e());
    const r1 = unitAt(sim, 'rifle', 30, 10), r2 = unitAt(sim, 'rifle', 30, 12), b = unitAt(sim, 'tank', 10, 20);
    live(sim, r1).ammo = { ap: 10 }; live(sim, r2).ammo = { ap: 9 };
    const fr = create(sim, 'R', [r1, r2]), fb = create(sim, 'B', [b]);
    expect(trig(sim, { type: 'ready', formationId: fr.id, fraction: 0.95 }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual([]);
    const tReady95 = lastTrig(sim);
    expect(trig(sim, { type: 'ready', formationId: fr.id, fraction: 0.8 }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual([]);
    const tReady80 = lastTrig(sim);
    expect(trig(sim, { type: 'supplyLow', formationId: fr.id, fraction: 0.3 }, [{ formationId: fb.id, task: mv(12, 20) }])).toEqual([]);
    const tLow = lastTrig(sim);
    sim.step();
    expect(tReady80.firedAt).toBeDefined();
    expect(tReady95.firedAt).toBeUndefined();
    expect(tLow.firedAt).toBeUndefined();
    live(sim, r1).ammo = { ap: 2 }; live(sim, r2).ammo = { ap: 3 };
    sim.step();
    expect(tLow.firedAt).toBeDefined();
    expect(trig(sim, { type: 'ready', formationId: fr.id, fraction: 0 }, [{ formationId: fb.id, task: { type: 'hold' } }])).toEqual(['invalid trigger']);
  });

  it('setJoinFormation: units launched from the barracks join the formation; null stops; checks', () => {
    const sim = new Simulation(world25e());
    const a = unitAt(sim, 'tank', 30, 10);
    const fa = create(sim, 'A', [a], mv(30, 10));
    const bar = Object.values(sim.state.entities).find((e) => e.defId === 'barracks')!;
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    expect(rejected(cmd(sim, { type: 'setJoinFormation', side: 'player', buildingId: hq.id, formationId: fa.id }))).toEqual(['invalid launch building']);
    expect(rejected(cmd(sim, { type: 'setJoinFormation', side: 'player', buildingId: bar.id, formationId: 4242 }))).toEqual(['unknown formation']);
    expect(rejected(cmd(sim, { type: 'setJoinFormation', side: 'player', buildingId: bar.id, formationId: fa.id }))).toEqual([]);
    expect(bar.joinFormation).toBe(fa.id);
    const before = new Set(Object.keys(sim.state.entities));
    expect(rejected(cmd(sim, { type: 'spawnUnit', side: 'player', unitId: 'recruit', fromId: bar.id }))).toEqual([]);
    sim.run(1);
    const recruit = Object.values(sim.state.entities).find((e) => !before.has(String(e.id)) && e.defId === 'recruit')!;
    expect(recruit).toBeDefined();
    expect(recruit.formation).toBe(fa.id);
    expect(fa.unitIds).toContain(recruit.id);
    sim.run(20);
    expect(Math.hypot(live(sim, recruit).x - 30, live(sim, recruit).y - 10)).toBeLessThan(4); // it got the formation's task
    // disband clears the building's join
    cmd(sim, { type: 'disbandFormation', side: 'player', formationId: fa.id });
    expect(bar.joinFormation).toBeUndefined();
    // role 'structures' can't
    const s2 = new Simulation(world25e((w) => { w.rules!.roles = { player: 'structures', enemy: 'full' }; }));
    const b2 = Object.values(s2.state.entities).find((e) => e.defId === 'barracks')!;
    expect(rejected(cmd(s2, { type: 'setJoinFormation', side: 'player', buildingId: b2.id, formationId: null }))).toEqual(['role']);
  });

  it('editFormation addIds / removeIds', () => {
    const sim = new Simulation(world25e());
    const [a, b, c] = [unitAt(sim, 'tank', 10, 10), unitAt(sim, 'tank', 10, 12), unitAt(sim, 'tank', 10, 14)];
    const en = unitAt(sim, 'tank', 60, 10, 'enemy');
    const f = create(sim, 'A', [a]);
    const g = create(sim, 'B', [c]);
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, addIds: [b.id, c.id] }))).toEqual([]);
    expect(f.unitIds).toEqual([a.id, b.id, c.id]);
    expect(g.unitIds).toEqual([]);
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, removeIds: [a.id] }))).toEqual([]);
    expect(f.unitIds).toEqual([b.id, c.id]);
    expect(live(sim, a).formation).toBeUndefined();
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, addIds: [en.id] }))).toEqual(['no units for formation']);
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, unitIds: [a.id], addIds: [b.id], removeIds: [a.id] }))).toEqual([]);
    expect(f.unitIds).toEqual([b.id]);
  });
});

describe('phase 25e: plan-llm', () => {
  it('an arrived trigger in a plan gets the goal of the formation\'s move from the plan; new tasks / conditions compile', () => {
    const sim = new Simulation(world25e());
    for (let i = 0; i < 3; i++) unitAt(sim, 'tank', 10 + i, 10);
    unitAt(sim, 'arty', 10, 20);
    const p = compilePlan([
      { op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 3 } }], task: { type: 'move', to: [40, 12], attack: true, onArrival: 'hold' } },
      { op: 'create', name: 'Fire', units: [{ pick: { type: 'arty', count: 1 } }], task: { type: 'support', formation: 'Alpha', followDist: 6 } },
      { op: 'trigger', when: { type: 'arrived', formation: 'Alpha' }, then: [{ formation: 'Fire', task: { type: 'bombard', at: [50, 12] } }] },
      { op: 'task', formation: 'Alpha', task: { type: 'move', to: [60, 12], attack: true, onArrival: 'entrench' } },
      { op: 'trigger', when: { type: 'arrived', formation: 'Alpha', minFraction: 80 }, then: [{ formation: 'Fire', task: { type: 'hold' } }] },
      { op: 'trigger', when: { type: 'supplyLow', formation: 'Alpha', fraction: 0.25 }, then: [{ formation: 'Fire', task: { type: 'hold' } }] },
      { op: 'trigger', when: { type: 'ready', formation: 'Alpha' }, then: [{ formation: 'Fire', task: { type: 'hold' } }] },
    ], { sim, side: 'player', selection: [] }, sim.world.rules);
    expect(p.dropped).toEqual([]);
    const [a, f, t1, , t2, t3, t4] = p.steps;
    if (a.op !== 'create' || f.op !== 'create' || t1.op !== 'trigger' || t2.op !== 'trigger' || t3.op !== 'trigger' || t4.op !== 'trigger') throw new Error('shape');
    expect(f.task).toEqual({ type: 'support', formationId: a.vid, followDist: 6 });
    expect(t1.when).toEqual({ type: 'arrived', formationId: a.vid, x: 40, y: 12 });
    expect(t1.then[0].task).toEqual({ type: 'bombard', x: 50, y: 12 });
    expect(t2.when).toEqual({ type: 'arrived', formationId: a.vid, x: 60, y: 12, minFraction: 0.8 });
    expect(t3.when).toEqual({ type: 'supplyLow', formationId: a.vid, fraction: 0.25 });
    expect(t4.when).toEqual({ type: 'ready', formationId: a.vid, fraction: 0.8 });
  });
});

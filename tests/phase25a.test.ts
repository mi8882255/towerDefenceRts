/*
 * Phase 25a: formations (named groups with a task) and operation triggers — core (ARCHITECTURE.md "Фаза 25", "25a — решения").
 * Open 80x30 grass world, RTS (rules.production), rules.formations on.
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, Formation, FormationTask, GameEvent } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { applyDamage } from '../src/core/combat';
import { stateHash } from '../src/core/hash';
import { isKnownReason } from '../src/i18n/reasons';
import { SUPPORT_SLACK } from '../src/core/formations';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 30;

function world25(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'he', name: 'HE', damage: 10 }],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 20, minRange: 2, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 2, abilities: ['entrench'] },
      { id: 'slow', name: 'Slow', cost: 0, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 1, abilities: ['entrench'] },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'air', speed: 4 },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 3, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
    ],
    upgrades: [],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 0, enemy: 0 }, income: { player: 0, enemy: 0 }, winOnWavesCleared: false,
      production: { enabled: true },
      logistics: { maxServiceDistance: 0, attachments: true },
      formations: { enabled: true, maxFormations: 20, maxTriggers: 40 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) => ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const cmd = (sim: Simulation, ...cs: Command[]) => { for (const c of cs) sim.enqueue(c); return sim.step(); };
const run = (sim: Simulation, s: number) => sim.run(s);

function unitAt(sim: Simulation, defId: string, x: number, y: number, side: 'player' | 'enemy' = 'player'): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  holdHere(e, true);
  return e;
}
const forms = (sim: Simulation): Formation[] => sim.state.formations?.player ?? [];
const fm = (sim: Simulation, name: string) => forms(sim).find((f) => f.name === name)!;
function create(sim: Simulation, name: string, units: Entity[], task: FormationTask | null = null): Formation {
  const ev = cmd(sim, { type: 'createFormation', side: 'player', name, unitIds: units.map((u) => u.id), task });
  expect(rejected(ev)).toEqual([]);
  return forms(sim)[forms(sim).length - 1];
}
const live = (sim: Simulation, e: Entity) => sim.state.entities[e.id];

describe('phase 25a: commands', () => {
  it('create / edit / disband; a unit is in one formation at most', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 5, 10), b = unitAt(sim, 'tank', 5, 12), c = unitAt(sim, 'slow', 5, 14);
    const f1 = create(sim, '  Alpha  ', [b, a, a]);
    expect(f1).toMatchObject({ name: 'Alpha', unitIds: [a.id, b.id], task: null, status: 'idle' });
    expect(live(sim, a).formation).toBe(f1.id);
    const f2 = create(sim, 'Bravo'.repeat(10), [b, c]);
    expect(f2.name).toBe('BravoBravoBravoBravoBrav'); // 24 chars
    expect(f1.unitIds).toEqual([a.id]);
    expect(live(sim, b).formation).toBe(f2.id);
    cmd(sim, { type: 'editFormation', side: 'player', formationId: f1.id, name: 'A1', unitIds: [a.id, c.id] });
    expect(f1).toMatchObject({ name: 'A1', unitIds: [a.id, c.id] });
    expect(f2.unitIds).toEqual([b.id]);
    cmd(sim, { type: 'disbandFormation', side: 'player', formationId: f1.id });
    expect(forms(sim).map((f) => f.id)).toEqual([f2.id]);
    expect(live(sim, a).formation).toBeUndefined();
    expect(live(sim, c).formation).toBeUndefined();
    // emptied by edit → status empty (event)
    const ev = cmd(sim, { type: 'editFormation', side: 'player', formationId: f2.id, unitIds: [] });
    expect(ofType(ev, 'formationStatus')).toContainEqual({ type: 'formationStatus', side: 'player', formationId: f2.id, status: 'empty' });
  });

  it('rejections (all localised); classic worlds get no formation state', () => {
    const off = new Simulation(world25((w) => { w.rules!.formations = { enabled: false }; }));
    const t0 = unitAt(off, 'tank', 5, 10);
    expect(rejected(cmd(off, { type: 'createFormation', side: 'player', name: 'A', unitIds: [t0.id] }))).toEqual(['formations disabled']);
    off.run(2);
    expect('formations' in off.state).toBe(false);
    expect('triggers' in off.state).toBe(false);

    const sim = new Simulation(world25((w) => { w.rules!.formations = { enabled: true, maxFormations: 2, maxTriggers: 1 }; }));
    const a = unitAt(sim, 'tank', 5, 10), en = unitAt(sim, 'tank', 60, 10, 'enemy');
    const all: string[] = [];
    const r = (c: Command) => { const x = rejected(cmd(sim, c)); all.push(...x); return x; };
    expect(r({ type: 'createFormation', side: 'player', name: '   ', unitIds: [a.id] })).toEqual(['invalid formation name']);
    expect(r({ type: 'createFormation', side: 'player', name: 'A', unitIds: [en.id, 9999] })).toEqual(['no units for formation']);
    expect(r({ type: 'createFormation', side: 'player', name: 'A', unitIds: [a.id], task: { type: 'escort', formationId: 9999 } })).toEqual(['invalid formation task']);
    expect(r({ type: 'createFormation', side: 'player', name: 'A', unitIds: [a.id], task: { type: 'move', x: -1, y: 5, attack: true, onArrival: 'hold' } })).toEqual(['invalid formation task']);
    const f = create(sim, 'A', [a]);
    expect(r({ type: 'setFormationTask', side: 'player', formationId: f.id, task: { type: 'support', formationId: f.id } })).toEqual(['invalid formation task']);
    expect(r({ type: 'setFormationTask', side: 'enemy', formationId: f.id, task: { type: 'hold' } })).toEqual(['unknown formation']);
    expect(r({ type: 'editFormation', side: 'player', formationId: 12345, name: 'x' })).toEqual(['unknown formation']);
    expect(r({ type: 'disbandFormation', side: 'player', formationId: 12345 })).toEqual(['unknown formation']);
    const b = unitAt(sim, 'tank', 5, 14), c = unitAt(sim, 'tank', 5, 16);
    create(sim, 'B', [b]);
    expect(r({ type: 'createFormation', side: 'player', name: 'C', unitIds: [c.id] })).toEqual(['too many formations']);
    expect(r({ type: 'addTrigger', side: 'player', trigger: { when: { type: 'losses', formationId: f.id, fraction: 0 }, then: [{ formationId: f.id, task: { type: 'hold' } }] } })).toEqual(['invalid trigger']);
    expect(r({ type: 'addTrigger', side: 'player', trigger: { when: { type: 'time', at: 5 }, then: [] } })).toEqual(['invalid trigger']);
    expect(r({ type: 'addTrigger', side: 'player', trigger: { when: { type: 'time', at: 5 }, then: [{ formationId: 777, task: { type: 'hold' } }] } })).toEqual(['unknown formation']);
    expect(r({ type: 'addTrigger', side: 'player', trigger: { when: { type: 'time', at: 5 }, then: [{ formationId: f.id, task: { type: 'hold' } }] } })).toEqual([]);
    expect(r({ type: 'addTrigger', side: 'player', trigger: { when: { type: 'time', at: 6 }, then: [{ formationId: f.id, task: { type: 'hold' } }] } })).toEqual(['too many triggers']);
    expect(r({ type: 'removeTrigger', side: 'player', triggerId: 4242 })).toEqual(['unknown trigger']);
    for (const why of all) expect(isKnownReason(why), why).toBe(true);
  });

  it('commands work during a planning pause; the task runs after it', () => {
    const sim = new Simulation(world25((w) => { w.rules!.planning = { enabled: true, budget: 600, requestSeconds: 300 }; }));
    const a = unitAt(sim, 'tank', 5, 10);
    sim.run(0.5);
    cmd(sim, { type: 'pause', side: 'player', action: 'start' });
    expect(sim.state.pause).toBeDefined();
    const ev = cmd(sim, { type: 'createFormation', side: 'player', name: 'A', unitIds: [a.id], task: { type: 'move', x: 30, y: 10, attack: true, onArrival: 'hold' } });
    expect(rejected(ev)).toEqual([]);
    expect(fm(sim, 'A').task).toMatchObject({ type: 'move', x: 30 });
    for (let i = 0; i < 20; i++) sim.step();
    expect(live(sim, a).x).toBeCloseTo(5, 5); // nothing runs in the pause
    cmd(sim, { type: 'pause', side: 'player', action: 'ready' });
    expect(sim.state.pause).toBeUndefined();
    sim.run(3);
    expect(live(sim, a).x).toBeGreaterThan(8);
  });
});

describe('phase 25a: tasks', () => {
  it('move: together at the slowest member pace, then arrived (status event); builders / internal orders keep membership', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 5, 10), b = unitAt(sim, 'slow', 5, 12);
    const f = create(sim, 'A', [a, b], { type: 'move', x: 40, y: 11, attack: false, onArrival: 'hold' });
    sim.run(5);
    expect(live(sim, a).speedLimit).toBeCloseTo(1);
    expect(live(sim, b).speedLimit).toBeCloseTo(1);
    expect(Math.abs(live(sim, a).x - live(sim, b).x)).toBeLessThan(1.5);
    expect(f.status).toBe('moving');
    expect(f.unitIds).toEqual([a.id, b.id]);
    const ev = run(sim, 45);
    expect(ofType(ev, 'formationStatus').map((e) => e.status)).toContain('arrived');
    expect(f.status).toBe('arrived');
    expect(f.done).toBe(true);
    expect(live(sim, a).speedLimit).toBeUndefined(); // free pace after arrival
    expect(Math.hypot(live(sim, a).x - 40, live(sim, a).y - 11)).toBeLessThan(3);
  });

  it('move attack:false keeps going through contact (return fire only); attack:true stops to fight', () => {
    for (const attack of [false, true]) {
      const sim = new Simulation(world25());
      const a = unitAt(sim, 'tank', 5, 10);
      unitAt(sim, 'tank', 25, 13, 'enemy');
      const f = create(sim, 'A', [a], { type: 'move', x: 45, y: 10, attack, onArrival: 'hold' });
      let engaging = false, engaged = false;
      for (let i = 0; i < 30 * 20; i++) {
        sim.step();
        if (live(sim, a)?.state === 'engaging') engaging = true;
        if (f.status === 'engaged') engaged = true;
      }
      expect(engaged).toBe(true);
      expect(f.contact).toBeDefined();
      if (!attack) { expect(engaging).toBe(false); expect(live(sim, a).x).toBeGreaterThan(40); }
      else expect(engaging).toBe(true);
    }
  });

  it('onArrival entrench digs in; clear sweeps the radius (kills what it finds), then entrenches', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 5, 10), b = unitAt(sim, 'tank', 5, 12);
    const f = create(sim, 'A', [a, b], { type: 'move', x: 20, y: 11, attack: true, onArrival: 'entrench' });
    sim.run(25);
    expect(f.done).toBe(true);
    expect(live(sim, a).order?.type).toBe('entrench');
    sim.run(10);
    expect(live(sim, a).state).toBe('entrenched');

    const sim2 = new Simulation(world25());
    const c = unitAt(sim2, 'tank', 5, 20), d = unitAt(sim2, 'tank', 5, 22);
    const foe = unitAt(sim2, 'jet', 40, 25, 'enemy'); // out of sight from the centre, inside the sweep
    sim2.state.entities[foe.id].hp = 10;
    const g = create(sim2, 'C', [c, d], { type: 'move', x: 40, y: 20, attack: true, onArrival: 'clear', radius: 8 });
    const legs: number[] = [];
    for (let i = 0; i < 120 * 20 && !g.done; i++) { sim2.step(); if (g.leg !== undefined && !legs.includes(g.leg)) legs.push(g.leg); }
    expect(legs).toEqual([1, 2, 3, 4, 5]);
    expect(g.done).toBe(true);
    expect(sim2.state.entities[foe.id]).toBeUndefined();
    sim2.run(1);
    expect(live(sim2, c).order).toMatchObject({ type: 'entrench' });
  });

  it('escort follows the other formation and engages its attackers', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'slow', 5, 10), e = unitAt(sim, 'tank', 5, 20);
    const fa = create(sim, 'A', [a], { type: 'move', x: 50, y: 10, attack: false, onArrival: 'hold' });
    const fe = create(sim, 'E', [e], { type: 'escort', formationId: fa.id });
    sim.run(25);
    expect(Math.hypot(live(sim, a).x - live(sim, e).x, live(sim, a).y - live(sim, e).y)).toBeLessThan(6);
    expect(fe.status).toBe('moving');
    sim.run(30);
    expect(Math.hypot(live(sim, e).x - 50, live(sim, e).y - 10)).toBeLessThan(6);
    // the escorted formation gets shot at: the escort heads for the contact point
    const foe = unitAt(sim, 'tank', live(sim, a).x + 2, live(sim, a).y + 2, 'enemy');
    sim.run(3);
    expect(fa.status).toBe('engaged');
    expect(fe.goal).toBeDefined();
    expect(Math.hypot(fe.goal!.x - foe.x, fe.goal!.y - foe.y)).toBeLessThan(3);
  });

  it('supply: the formation\'s trucks attach to the other formation\'s members and follow membership changes', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 10, 10), b = unitAt(sim, 'tank', 10, 12), c = unitAt(sim, 'tank', 10, 14);
    const t = spawnUnit(ctxOf(sim), 'player', 'truck', { x: 4, y: 10 });
    const fa = create(sim, 'A', [a, b]);
    create(sim, 'T', [t], { type: 'supply', formationId: fa.id });
    sim.step();
    expect(live(sim, t).attachedTo).toEqual([a.id, b.id]);
    cmd(sim, { type: 'editFormation', side: 'player', formationId: fa.id, unitIds: [b.id, c.id] });
    sim.step();
    expect(live(sim, t).attachedTo).toEqual([b.id, c.id]);
    applyDamage(ctxOf(sim), live(sim, b), 1000, 'enemy');
    sim.step(); sim.step();
    expect(live(sim, t).attachedTo).toEqual([c.id]);
  });

  // 25e: with nothing to hit, support artillery follows SUPPORT_FOLLOW tiles behind the supported formation (was: stood still)
  it('support: artillery bombards the contact point of the supported formation, follows it when contact is over; jets sortie', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 30, 10), art = unitAt(sim, 'arty', 15, 10), jet = unitAt(sim, 'jet', 12, 14);
    const fa = create(sim, 'A', [a], { type: 'hold' });
    const fs = create(sim, 'S', [art, jet], { type: 'support', formationId: fa.id });
    sim.run(2);
    expect(live(sim, art).order?.type).toBe('move');
    const foe = unitAt(sim, 'tank', 33, 12, 'enemy');
    sim.state.entities[foe.id].hp = 100000;
    holdHere(sim.state.entities[foe.id], false);
    sim.run(3);
    expect(fa.status).toBe('engaged');
    const o = live(sim, art).order;
    expect(o?.type).toBe('bombard');
    expect(Math.hypot((o as { x: number }).x - foe.x, (o as { y: number }).y - foe.y)).toBeLessThan(SUPPORT_SLACK + 1);
    expect(live(sim, jet).order).toMatchObject({ type: 'move', attack: true });
    expect(fs.goal).toBeDefined();
    // contact over → artillery follows behind A again, the jet goes home (system hold)
    delete sim.state.entities[foe.id];
    sim.run(12);
    expect(live(sim, art).order?.type).toBe('move');
    expect(live(sim, jet).order).toMatchObject({ type: 'hold', system: true });
  });

  it('an individual order takes the unit out of its formation; orders of the formation itself do not', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 5, 10), b = unitAt(sim, 'tank', 5, 12);
    const f = create(sim, 'A', [a, b], { type: 'move', x: 30, y: 10, attack: true, onArrival: 'hold' });
    sim.run(2);
    expect(f.unitIds).toEqual([a.id, b.id]);
    const ev = cmd(sim, { type: 'orderUnits', side: 'player', ids: [b.id], order: { type: 'hold' } });
    expect(rejected(ev)).toEqual([]);
    expect(f.unitIds).toEqual([a.id]);
    expect(live(sim, b).formation).toBeUndefined();
    // a rejected order changes nothing
    cmd(sim, { type: 'orderUnits', side: 'player', ids: [a.id], order: { type: 'bombard', x: 10, y: 10 } });
    expect(f.unitIds).toEqual([a.id]);
  });
});

describe('phase 25a: triggers', () => {
  it('arrived: the second formation moves out once Alpha arrived (fires once)', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 5, 10), art = unitAt(sim, 'arty', 3, 20);
    const fa = create(sim, 'Alpha', [a], { type: 'move', x: 20, y: 10, attack: true, onArrival: 'hold' });
    const fb = create(sim, 'Art', [art]);
    const ev0 = cmd(sim, { type: 'addTrigger', side: 'player', trigger: { name: ' art after Alpha ', when: { type: 'arrived', formationId: fa.id },
      then: [{ formationId: fb.id, task: { type: 'move', x: 15, y: 20, attack: false, onArrival: 'hold' } }] } });
    expect(rejected(ev0)).toEqual([]);
    const tr = sim.state.triggers!.player[0];
    expect(tr.name).toBe('art after Alpha');
    sim.run(3);
    expect(fb.task).toBeNull();
    const ev = run(sim, 30);
    expect(ofType(ev, 'triggerFired')).toEqual([{ type: 'triggerFired', side: 'player', triggerId: tr.id }]);
    expect(tr.firedAt).toBeGreaterThan(0);
    expect(fb.task).toMatchObject({ type: 'move', x: 15 });
    expect(live(sim, art).x).toBeGreaterThan(8);
  });

  it('contact, losses, time and enemyNear fire once each', () => {
    const sim = new Simulation(world25());
    const a = unitAt(sim, 'tank', 10, 10), b = unitAt(sim, 'tank', 10, 12), c = unitAt(sim, 'tank', 10, 20), d = unitAt(sim, 'tank', 10, 25);
    const fa = create(sim, 'A', [a, b]), fc = create(sim, 'C', [c]), fd = create(sim, 'D', [d]);
    const add = (when: object, f: Formation, task: FormationTask) =>
      cmd(sim, { type: 'addTrigger', side: 'player', trigger: { when: when as never, then: [{ formationId: f.id, task }] } });
    add({ type: 'contact', formationId: fa.id }, fc, { type: 'hold' });
    add({ type: 'losses', formationId: fa.id, fraction: 0.5 }, fd, { type: 'hold' });
    add({ type: 'time', at: 3 }, fd, { type: 'move', x: 12, y: 27, attack: true, onArrival: 'hold' });
    add({ type: 'enemyNear', x: 60, y: 25, radius: 5 }, fc, { type: 'move', x: 14, y: 20, attack: true, onArrival: 'hold' });
    const [tContact, tLoss, tTime, tNear] = sim.state.triggers!.player;
    const fired = () => sim.state.triggers!.player.filter((t) => t.firedAt !== undefined).map((t) => t.id);
    const evs: GameEvent[] = [];
    evs.push(...run(sim, 2));
    expect(fired()).toEqual([]);
    evs.push(...run(sim, 1.5));
    expect(fired()).toEqual([tTime.id]);
    // contact: an enemy shoots at A
    const foe = unitAt(sim, 'tank', 13, 11, 'enemy');
    sim.state.entities[foe.id].hp = 100000;
    evs.push(...run(sim, 2));
    expect(fired()).toContain(tContact.id);
    expect(fc.task).toEqual({ type: 'hold' });
    delete sim.state.entities[foe.id];
    // losses: one of the two original members dies
    applyDamage(ctxOf(sim), live(sim, a), 10000, 'enemy');
    evs.push(...run(sim, 0.5));
    expect(fired()).toContain(tLoss.id);
    expect(fd.task).toEqual({ type: 'hold' });
    expect(fa.unitIds).toEqual([b.id]);
    // enemyNear: no player entity sees (60,25) yet (fog off: always visible) → an enemy unit there fires it
    expect(fired()).not.toContain(tNear.id);
    unitAt(sim, 'tank', 61, 25, 'enemy');
    evs.push(...run(sim, 0.5));
    expect(fired()).toContain(tNear.id);
    evs.push(...run(sim, 5));
    const counts = new Map<number, number>();
    for (const e of ofType(evs, 'triggerFired')) counts.set(e.triggerId, (counts.get(e.triggerId) ?? 0) + 1);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    expect(counts.size).toBe(4);
  });
});

describe('phase 25a: determinism', () => {
  it('two runs of the same scenario hash equal', () => {
    const go = () => {
      const sim = new Simulation(world25(), 7);
      const a = unitAt(sim, 'tank', 5, 10), b = unitAt(sim, 'slow', 5, 12), art = unitAt(sim, 'arty', 3, 16), e = unitAt(sim, 'tank', 4, 20);
      const t = spawnUnit(ctxOf(sim), 'player', 'truck', { x: 3, y: 10 });
      unitAt(sim, 'tank', 35, 12, 'enemy');
      const fa = create(sim, 'A', [a, b], { type: 'move', x: 45, y: 11, attack: true, onArrival: 'clear' });
      create(sim, 'S', [art], { type: 'support', formationId: fa.id });
      const fe = create(sim, 'E', [e], { type: 'escort', formationId: fa.id });
      create(sim, 'T', [t], { type: 'supply', formationId: fa.id });
      cmd(sim, { type: 'addTrigger', side: 'player', trigger: { when: { type: 'contact', formationId: fa.id }, then: [{ formationId: fe.id, task: { type: 'hold' } }] } });
      sim.run(60);
      return stateHash(sim.state);
    };
    expect(go()).toBe(go());
  });
});


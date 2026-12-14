/*
 * Phase 25h (formations core): fixes after the pt3 playtests N / O / P / Q (ARCHITECTURE.md "Фаза 25h" items 1–9,
 * "25h-formations — решения"). Open 80x30 grass world, RTS (rules.production), rules.formations on, fuel rule on.
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, Formation, FormationTask, GameEvent } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { applyDamage } from '../src/core/combat';
import { isKnownReason } from '../src/i18n/reasons';
import {
  BOMBARD_COVER, NOTE_BOMBARD_RANGE, NOTE_BULK_TRUCKS, NOTE_NO_SPOTTER, NOTE_SUPPORT_CLEAR, REARM_REBASE_WAIT, formationCentre,
} from '../src/core/formations';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 30;

function world25h(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25h' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'he', name: 'HE', damage: 10 }, { id: 'fuel', name: 'Fuel', damage: 0 }],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 20, minRange: 2, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true, friendlyFire: true },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 100, fuelUse: 0.1, retreatFuel: 0.2, abilities: ['entrench'] },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.25 },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 3, behavior: 'supply', cargo: 100 },
      { id: 'hauler', name: 'Hauler', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 3, behavior: 'supply', cargo: 400, bulkOnly: true },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0, w: 2, h: 2, storage: 100 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 200, rearmRate: 20, buildTime: 5 },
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
const byDef = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === 'player');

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
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
/** Keeps formation f in contact at p (as if its members were trading fire there) for `sec` seconds. */
function contactFor(sim: Simulation, f: Formation, p: { x: number; y: number }, sec: number, each?: () => void): void {
  const n = Math.round(sec / (1 / sim.world.rules.tickRate));
  for (let i = 0; i < n; i++) {
    f.contactAt = sim.state.time;
    f.contactSince ??= sim.state.time;
    f.contact = { x: p.x, y: p.y };
    sim.step();
    each?.();
  }
}

describe('phase 25h — formations core', () => {
  it('1: support never aims at a point within autoTargetClearance of own troops; an unknown shooter leaves no contact on the member', () => {
    const sim = new Simulation(world25h((w) => { w.rules!.artillery = { autoTargetClearance: 3 }; }));
    const tanks = [unitAt(sim, 'tank', 38, 15), unitAt(sim, 'tank', 38, 16)];
    const art = unitAt(sim, 'arty', 25, 15);
    const fa = create(sim, 'A', tanks, { type: 'hold' });
    const fs = create(sim, 'S', [art], { type: 'support', formationId: fa.id });
    // the enemy shooter stands 2 tiles from the tanks: shelling it would land on them
    const own = () => Object.values(sim.state.entities).filter((e) => e.side === 'player' && e.kind === 'unit');
    let aimed = 0;
    contactFor(sim, fa, { x: 40, y: 15.5 }, 20, () => {
      const o = live(sim, art)?.order;
      if (o?.type !== 'bombard') return;
      aimed++;
      for (const u of own()) expect(dist(u, o)).toBeGreaterThan(3);
    });
    expect(aimed).toBeGreaterThan(0);
    expect(dist(fs.goal!, { x: 40, y: 15.5 })).toBeGreaterThan(0.5); // pushed beyond the shooter
    // no clear point at all (own units all around) → no shelling, a note
    const ring = [unitAt(sim, 'tank', 50, 10), unitAt(sim, 'tank', 50, 20), unitAt(sim, 'tank', 45, 15), unitAt(sim, 'tank', 55, 15),
      unitAt(sim, 'tank', 47, 15), unitAt(sim, 'tank', 49, 15), unitAt(sim, 'tank', 51, 15), unitAt(sim, 'tank', 53, 15)];
    expect(ring.length).toBe(8);
    const fb = create(sim, 'B', [unitAt(sim, 'tank', 46, 15)], { type: 'hold' });
    const art2 = unitAt(sim, 'arty', 35, 22);
    const fs2 = create(sim, 'S2', [art2], { type: 'support', formationId: fb.id });
    contactFor(sim, fb, { x: 48, y: 15 }, 3);
    expect(live(sim, art2).order?.type).not.toBe('bombard');
    expect(fs2.note).toBe(NOTE_SUPPORT_CLEAR);
    // combat.ts: a member hit by a shooter that is gone — contact time only, the point is not the member's own spot
    const fc = create(sim, 'C', [unitAt(sim, 'tank', 10, 25)], { type: 'hold' });
    const m = live(sim, sim.state.entities[fc.unitIds[0]]);
    applyDamage(ctxOf(sim), m, 1, 'enemy', undefined);
    expect(fc.contactAt).toBe(sim.state.time);
    expect(fc.contact).toBeUndefined();
  });

  it('2: support guns stay behind the supported front (cover rule); a stale contact does not flip the follow point', () => {
    const sim = new Simulation(world25h((w) => { w.weapons![1].range = 10; }));
    const tanks = [unitAt(sim, 'tank', 30, 14), unitAt(sim, 'tank', 30, 16)];
    const art = unitAt(sim, 'arty', 10, 15);
    const fa = create(sim, 'A', tanks, { type: 'hold' });
    const fs = create(sim, 'S', [art], { type: 'support', formationId: fa.id });
    let maxX = 0;
    contactFor(sim, fa, { x: 47, y: 15 }, 40, () => { maxX = Math.max(maxX, live(sim, art).x); });
    // range 10: firing at x 47 would put it at x ~38 — 8 ahead of the tanks; it stops BOMBARD_COVER ahead of them at most
    expect(maxX).toBeLessThanOrEqual(30 + BOMBARD_COVER + 1.5);
    expect(maxX).toBeGreaterThan(25);
    expect(live(sim, art).order?.type).not.toBe('bombard');
    expect(fs.note).toBe(NOTE_BOMBARD_RANGE);
    // contact long over, its point behind the tanks (a straggler): the follow point lies towards the HQ, not ahead of them
    fa.contact = { x: 20, y: 15 };
    fa.contactAt = sim.state.time - 100;
    sim.run(3);
    expect(fs.goal).toBeDefined();
    expect(fs.goal!.x).toBeLessThan(30);
  });

  it('3: a straggler gun of an artillery-only bombard formation drives up to its core instead of standing at the base', () => {
    const sim = new Simulation(world25h());
    const front = [unitAt(sim, 'arty', 42, 14), unitAt(sim, 'arty', 42, 16), unitAt(sim, 'arty', 43, 15)];
    unitAt(sim, 'tank', 46, 15); // covers the front guns (not in the formation)
    const lag = unitAt(sim, 'arty', 4, 15);
    const f = create(sim, 'Guns', [...front, lag], { type: 'bombard', x: 60, y: 15 });
    sim.run(5);
    expect(front.every((g) => live(sim, g).order?.type === 'bombard')).toBe(true);
    expect(f.note).toBeUndefined(); // guns fire: no "out of reach" note for the formation
    sim.run(25);
    expect(live(sim, lag).x).toBeGreaterThan(20);
    // no covering unit anywhere: the straggler still joins the core (it used to hold at the base for good)
    const sim2 = new Simulation(world25h());
    const front2 = [unitAt(sim2, 'arty', 42, 14), unitAt(sim2, 'arty', 42, 16), unitAt(sim2, 'arty', 43, 15)];
    const lag2 = unitAt(sim2, 'arty', 4, 15);
    create(sim2, 'Guns', [...front2, lag2], { type: 'bombard', x: 60, y: 15 });
    sim2.run(30);
    expect(live(sim2, lag2).x).toBeGreaterThan(20);
    // the whole formation at the base, nobody covering it there: it drives up behind the own unit nearest the point
    const sim3 = new Simulation(world25h());
    const g3 = unitAt(sim3, 'arty', 4, 15);
    unitAt(sim3, 'tank', 40, 15);
    const f3 = create(sim3, 'Lone', [g3], { type: 'bombard', x: 70, y: 15 });
    sim3.run(30);
    expect(live(sim3, g3).x).toBeGreaterThan(20);
    expect(f3.note).toBe(NOTE_BOMBARD_RANGE); // nothing of it can fire yet
  });

  it('4: a gun with no shells is not re-ordered to bombard (no retreat / give-up loop)', () => {
    const sim = new Simulation(world25h((w) => {
      const a = w.units!.find((u) => u.id === 'arty')!;
      a.infiniteAmmo = false; a.ammoCapacity = 10;
    }));
    const dry = unitAt(sim, 'arty', 40, 14);
    const fed = unitAt(sim, 'arty', 40, 16);
    dry.ammo = {}; fed.ammo = { he: 10 };
    holdHere(dry, true);
    dry.retreatReason = 'ammo'; // a give-up hold (sustain), retried later by sustain itself
    dry.resupplyRetryAt = 1e9;
    unitAt(sim, 'tank', 44, 15);
    const f = create(sim, 'Guns', [dry, fed], { type: 'bombard', x: 55, y: 15 });
    const evs: GameEvent[] = [];
    for (let i = 0; i < Math.round(8 / (1 / sim.world.rules.tickRate)); i++) evs.push(...sim.step());
    expect(live(sim, fed).order?.type).toBe('bombard');
    expect(live(sim, dry).order?.type).toBe('hold');
    expect(ofType(evs, 'retreat').filter((r) => r.entityId === dry.id)).toEqual([]);
    expect(f.unitIds).toContain(dry.id);
  });

  it('5: a bombard nobody can see is noted (no spotter) and the formation is not "arrived"', () => {
    const sim = new Simulation(world25h((w) => { w.rules!.fog = 'vision'; }));
    const g = unitAt(sim, 'arty', 30, 15);
    unitAt(sim, 'tank', 33, 15);
    const f = create(sim, 'Guns', [g], { type: 'bombard', x: 45, y: 15 });
    sim.run(4);
    expect(live(sim, g).order?.type).not.toBe('bombard');
    expect(f.note).toBe(NOTE_NO_SPOTTER);
    expect(f.status).toBe('moving');
    expect(isKnownReason(NOTE_NO_SPOTTER)).toBe(true);
  });

  it('6: a hold task puts an aircraft on a player hold onto a system hold (it goes home instead of circling)', () => {
    const sim = new Simulation(world25h((w) => { w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 10, y: 20 }); }));
    const jet = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 40, y: 15 });
    holdHere(jet); // the player's hold: it would circle there
    create(sim, 'Air', [jet], { type: 'hold' });
    sim.run(2);
    const o = live(sim, jet).order;
    expect(o?.type).toBe('hold');
    expect(o?.type === 'hold' && o.system).toBe(true);
    sim.run(20);
    expect(dist(live(sim, jet), { x: 11, y: 21 })).toBeLessThan(3);
  });

  it('7: a formation aircraft waiting at a dry airfield flies to one with fuel', () => {
    const sim = new Simulation(world25h((w) => {
      w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 30, y: 14 }, { defId: 'airfield', side: 'player', x: 10, y: 24 });
    }));
    const [dryA, wetA] = byDef(sim, 'airfield');
    dryA.ammo = {}; wetA.ammo = { fuel: 200 };
    const jet = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 31, y: 15 });
    jet.fuel = 40;
    jet.state = 'rearming'; jet.retreatReason = 'fuel'; jet.rearmAtId = dryA.id;
    create(sim, 'Air', [jet], { type: 'hold' });
    sim.run(REARM_REBASE_WAIT - 3);
    expect(live(sim, jet).rearmAtId).toBe(dryA.id);
    sim.run(30);
    expect(live(sim, jet).fuel!).toBeGreaterThan(60);
    expect(dist(live(sim, jet), wetA)).toBeLessThan(4);
  });

  it('8: heavy (bulk-only) trucks in a supply formation are noted', () => {
    const sim = new Simulation(world25h());
    const fa = create(sim, 'A', [unitAt(sim, 'tank', 30, 15)], { type: 'hold' });
    const hauler = spawnUnit(ctxOf(sim), 'player', 'hauler', { x: 10, y: 15 });
    const fs = create(sim, 'Sup', [hauler], { type: 'supply', formationId: fa.id });
    sim.run(2);
    expect(fs.note).toBe(NOTE_BULK_TRUCKS);
    expect(isKnownReason(NOTE_BULK_TRUCKS)).toBe(true);
    expect(isKnownReason(NOTE_SUPPORT_CLEAR)).toBe(true);
    // a normal truck: no note
    const fs2 = create(sim, 'Sup2', [spawnUnit(ctxOf(sim), 'player', 'truck', { x: 10, y: 18 })], { type: 'supply', formationId: fa.id });
    sim.run(2);
    expect(fs2.note).toBeUndefined();
  });

  it('9: formationCentre is the core (stragglers ignored), pure, null for an empty formation', () => {
    const sim = new Simulation(world25h());
    const core = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => unitAt(sim, 'tank', 55 + (i % 4), 14 + (i >> 2) * 2));
    const lag = [unitAt(sim, 'tank', 5, 14), unitAt(sim, 'tank', 5, 16), unitAt(sim, 'tank', 6, 15)];
    const f = create(sim, 'A', [...core, ...lag]);
    const c = formationCentre(sim.state, f)!;
    expect(dist(c, { x: 56.5, y: 15 })).toBeLessThan(1.5);
    expect(formationCentre(sim.state, { ...f, unitIds: [] })).toBeNull();
  });
});

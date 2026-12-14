/*
 * Phase 25f: formation fixes after playtest pt-M (ARCHITECTURE.md "Фаза 25f", "25f — решения").
 * Open 80x30 grass world, RTS (rules.production), rules.formations on, fuel rule on (tanks and the jet burn fuel).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, Formation, FormationTask, GameEvent, TriggerCondition } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { isKnownReason } from '../src/i18n/reasons';
import { BOMBARD_COVER, NOTE_BOMBARD_RANGE, SUPPORT_FOLLOW } from '../src/core/formations';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 30;

function world25f(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25f' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'he', name: 'HE', damage: 10 }, { id: 'fuel', name: 'Fuel', damage: 0 }],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 20, minRange: 2, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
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
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['fuel'], storage: 2000, truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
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

function unitAt(sim: Simulation, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), 'player', defId, { x, y });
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
const trig = (sim: Simulation, when: TriggerCondition, then: { formationId: number; task: FormationTask }[]) =>
  rejected(cmd(sim, { type: 'addTrigger', side: 'player', trigger: { when, then } }));
const lastTrig = (sim: Simulation) => sim.state.triggers!.player[sim.state.triggers!.player.length - 1];
const mv = (x: number, y: number, onArrival: 'hold' | 'entrench' | 'clear' = 'hold'): FormationTask => ({ type: 'move', x, y, attack: true, onArrival });
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe('phase 25f', () => {
  it('1: dug-in formation members are topped up above the resupply threshold; ready 0.6 fires', () => {
    const sim = new Simulation(world25f((w) => { w.map!.structures!.push({ defId: 'factory', side: 'player', x: 20, y: 14 }); }));
    byDef(sim, 'factory')[0].ammo = { fuel: 1000 };
    const tanks = [unitAt(sim, 'tank', 30, 14), unitAt(sim, 'tank', 30, 16)];
    for (const t of tanks) t.fuel = 55;
    const f = create(sim, 'A', tanks, mv(30, 15, 'entrench'));
    const b = create(sim, 'B', [unitAt(sim, 'tank', 10, 25)]);
    expect(trig(sim, { type: 'ready', formationId: f.id, fraction: 0.6 }, [{ formationId: b.id, task: { type: 'hold' } }])).toEqual([]);
    const t = lastTrig(sim);
    sim.run(10);
    expect(tanks.every((e) => live(sim, e).order?.type === 'entrench')).toBe(true);
    sim.run(60);
    expect(tanks.every((e) => live(sim, e).fuel! >= 60)).toBe(true);
    expect(t.firedAt).toBeDefined();
  });

  it('2: the formation centre is its core — stragglers 50 tiles behind don\'t pull the support artillery back', () => {
    const sim = new Simulation(world25f());
    const core = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => unitAt(sim, 'tank', 55 + (i % 4), 14 + (i >> 2) * 2));
    const lag = [unitAt(sim, 'tank', 5, 14), unitAt(sim, 'tank', 5, 16), unitAt(sim, 'tank', 6, 15)];
    const art = unitAt(sim, 'arty', 50, 15);
    const fa = create(sim, 'A', [...core, ...lag], { type: 'hold' });
    const fs = create(sim, 'S', [art], { type: 'support', formationId: fa.id });
    sim.run(10);
    // the follow point is SUPPORT_FOLLOW from the eight (towards the HQ), not from the centroid of all eleven (~x 41)
    expect(fs.goal).toBeDefined();
    expect(dist(fs.goal!, { x: 56.5, y: 15 })).toBeLessThan(SUPPORT_FOLLOW + 2);
    expect(live(sim, art).x).toBeGreaterThan(45);
  });

  it('3: a forward depot doesn\'t pull the support point ahead — it lies behind, away from the move goal / towards the HQ', () => {
    const sim = new Simulation(world25f((w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 44, y: 14 }); }));
    const tank = unitAt(sim, 'tank', 34, 15), art = unitAt(sim, 'arty', 26, 15);
    const fa = create(sim, 'A', [tank], mv(70, 15));
    const fs = create(sim, 'S', [art], { type: 'support', formationId: fa.id });
    sim.run(3);
    expect(fs.goal).toBeDefined();
    expect(fs.goal!.x).toBeLessThan(live(sim, tank).x - SUPPORT_FOLLOW + 1.5); // behind (west), not towards the depot
    // holding next to the depot (no move goal, no contact): towards the HQ, not the depot
    const s2 = new Simulation(world25f((w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 44, y: 14 }); }));
    const t2 = unitAt(s2, 'tank', 40, 15), a2 = unitAt(s2, 'arty', 30, 15);
    const f2 = create(s2, 'A', [t2], { type: 'hold' });
    const g2 = create(s2, 'S', [a2], { type: 'support', formationId: f2.id });
    s2.run(2);
    expect(g2.goal!.x).toBeLessThan(40 - SUPPORT_FOLLOW * 0.8);
  });

  it('4: bombard — artillery doesn\'t drive ahead of its tank line; a target out of reach so gets a note', () => {
    const sim = new Simulation(world25f());
    const tanks = [unitAt(sim, 'tank', 40, 14), unitAt(sim, 'tank', 40, 16)];
    const guns = [unitAt(sim, 'arty', 30, 13), unitAt(sim, 'arty', 30, 15), unitAt(sim, 'arty', 30, 17)];
    const f = create(sim, 'F', [...tanks, ...guns], { type: 'bombard', x: 70, y: 15 });
    sim.run(30);
    for (const g of guns) expect(live(sim, g).x).toBeLessThan(40 + BOMBARD_COVER + 0.5);
    expect(Math.max(...guns.map((g) => live(sim, g).x))).toBeGreaterThan(40); // went up to the allowed line
    expect(f.note).toBe(NOTE_BOMBARD_RANGE);
    expect(isKnownReason(NOTE_BOMBARD_RANGE)).toBe(true);
    for (const t of tanks) expect(live(sim, t).order?.type).toBe('hold');
    // a target within reach from 3 tiles ahead of the tanks: the guns bombard it, no note
    cmd(sim, { type: 'setFormationTask', side: 'player', formationId: f.id, task: { type: 'bombard', x: 60, y: 15 } });
    sim.run(3);
    expect(f.note).toBeUndefined();
    for (const g of guns) expect(live(sim, g).order).toMatchObject({ type: 'bombard', x: 60, y: 15 });
  });

  it('6: a parked formation aircraft rebases to a nearer airfield with fuel once it is built', () => {
    const sim = new Simulation(world25f((w) => {
      w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 4, y: 26 });
    }));
    const af1 = byDef(sim, 'airfield')[0];
    af1.ammo = { fuel: 200 };
    const tank = unitAt(sim, 'tank', 60, 15);
    const jet = unitAt(sim, 'jet', 5, 27);
    const fa = create(sim, 'A', [tank], { type: 'hold' });
    create(sim, 'Air', [jet], { type: 'support', formationId: fa.id });
    sim.run(3);
    expect(dist(live(sim, jet), af1)).toBeLessThan(1);
    // a new airfield near the front is finished
    expect(rejected(cmd(sim, { type: 'build', side: 'player', defId: 'airfield', x: 50, y: 20 }))).toEqual([]);
    const af2 = byDef(sim, 'airfield').find((b) => b !== af1)!;
    expect(af2).toBeDefined();
    sim.run(2);
    expect(dist(live(sim, jet), af1)).toBeLessThan(1); // not finished yet: stays
    af2.buildRemaining = 0;
    af2.ammo = { fuel: 200 };
    sim.run(20);
    expect(dist(live(sim, jet), af2)).toBeLessThan(1);
    // it sorties from there
    fa.contactAt = sim.state.time; fa.contactSince = sim.state.time; fa.contact = { x: 62, y: 15 };
    sim.run(1.5);
    expect(live(sim, jet).order).toMatchObject({ type: 'move', attack: true });
  });

  it('7: a member taken out with removeIds stops the formation\'s move (holds where it is, free pace)', () => {
    const sim = new Simulation(world25f());
    const a = unitAt(sim, 'tank', 10, 14), b = unitAt(sim, 'tank', 10, 16), c = unitAt(sim, 'arty', 10, 18);
    const f = create(sim, 'A', [a, b, c], mv(70, 15));
    sim.run(3);
    expect(live(sim, a).order?.type).toBe('move');
    expect(live(sim, a).speedLimit).toBeDefined();
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, removeIds: [a.id] }))).toEqual([]);
    expect(live(sim, a).formation).toBeUndefined();
    expect(live(sim, a).order?.type).toBe('hold');
    expect(live(sim, a).speedLimit).toBeUndefined();
    const x = live(sim, a).x;
    sim.run(5);
    expect(Math.abs(live(sim, a).x - x)).toBeLessThan(1.5);
    expect(live(sim, b).x).toBeGreaterThan(x + 2); // the others go on
  });
});

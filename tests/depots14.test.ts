import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { ctxOf, runUntil } from './helpers/sim-helpers';

/*
 * Phase 14a: depots as consumers (14a.2), attack-order visibility (14a.3), resumeFuelFraction (14a.6).
 * Open 60x12 grass map (build anywhere), player HQ at the left, enemy HQ at the right; land trucks.
 */

const W = 60, H = 12;

function world14(mod: (w: WorldInput) => void = () => {}) {
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'depots14' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'he', name: 'HE', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground'] },
      { id: 'mortar', name: 'Mortar', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['he'], targets: ['ground'] },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'],
        ammoCapacity: 20, movement: 'ground', speed: 2, retreatAmmo: 0.3 },
      { id: 'scout', name: 'Scout', cost: 0, hp: 100, armorClass: 'light', detectionRange: 8, weapons: ['gun'],
        infiniteAmmo: true, movement: 'ground', speed: 0.01 },
      { id: 'ghost', name: 'Ghost', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: [],
        movement: 'ground', speed: 0.01, stealth: 0.9 },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', speed: 5, behavior: 'supply', cargo: 40 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'he', 'fuel'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, buildTime: 2 },
    ],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H,
      rows: Array.from({ length: H }, () => '.'.repeat(W)),
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      income: { player: 0, enemy: 0 }, winOnWavesCleared: false,
      logistics: { maxServiceDistance: 0 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string) =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === 'player');
const deliveries = (ev: GameEvent[]) =>
  ev.filter((e): e is Extract<GameEvent, { type: 'delivered' }> => e.type === 'delivered');
const order = (sim: Simulation, side: 'player' | 'enemy', ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side, ids, order: o });
const rejected = (ev: GameEvent[]) =>
  ev.filter((e): e is Extract<GameEvent, { type: 'commandRejected' }> => e.type === 'commandRejected').map((e) => e.reason);

/** Sim with a factory at (2, 4) stocked with `stock`, plus depots at the given tiles. */
function setup(stock: Record<string, number>, depots: [number, number][], mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world14((w) => {
    w.map!.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 4 });
    for (const [x, y] of depots) w.map!.structures!.push({ defId: 'depot', side: 'player', x, y });
    mod?.(w);
  }));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  const ds = depots.map(([x, y]) => byDef(sim, 'depot').find((d) => d.tile!.x === x && d.tile!.y === y)!);
  for (const d of ds) d.ammo = {};
  return { sim, ctx: ctxOf(sim), f, ds };
}

/** A full tank holding at (x, y): a user of AP near a depot, not a consumer itself. */
function tankAt(sim: Simulation, x: number, y: number, ammo = 20): Entity {
  const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x, y });
  t.ammo = { ap: ammo };
  holdHere(t, true); // stays put (no assault march); 18a: a system hold — retreats as before
  return t;
}

describe('14a.2 depot as consumer', () => {
  it('a depot requests only the types used near it; a depot with nobody around requests nothing', () => {
    const { sim, f, ds: [front, rear] } = setup({ ap: 300, he: 300 }, [[40, 4], [20, 9]]);
    tankAt(sim, 44.5, 5.5);
    const ev = runUntil(sim, 40, () => false);
    expect(front.ammo.ap ?? 0).toBeGreaterThanOrEqual(60); // stocked up to its share (100 / 1 type)
    expect(front.ammo.he ?? 0).toBe(0);
    expect(rear.ammo).toEqual({});
    expect(deliveries(ev).every((d) => d.toId === front.id)).toBe(true);
    expect(f.ammo.he).toBe(300);
  });

  it('units and towers come first: one truck serves the unit before the depot', () => {
    const { sim, ds: [depot] } = setup({ ap: 300 }, [[30, 4]], (w) => { w.rules!.retreat = { enabled: false }; });
    const t = tankAt(sim, 40.5, 5.5, 0); // dry, farther than the depot, 10 tiles from it
    order(sim, 'player', [t.id], { type: 'hold' });
    const ev = runUntil(sim, 60, (e) => deliveries(e).some((d) => d.toId === depot.id));
    const got = deliveries(ev).map((d) => d.toId);
    expect(got[0]).toBe(t.id);
    expect(got).toContain(depot.id);
  });

  it('no ping-pong: a depot never feeds another one from its own share; a rear depot (nobody near) may', () => {
    // Both depots have tanks near them: A full, B empty, the factory empty → B gets nothing from A.
    const a = setup({}, [[20, 4], [40, 4]]);
    tankAt(a.sim, 21.5, 7.5);
    tankAt(a.sim, 41.5, 7.5);
    a.ds[0].ammo = { ap: 100 };
    const evA = runUntil(a.sim, 40, () => false);
    expect(deliveries(evA)).toEqual([]);
    expect(a.ds[0].ammo.ap).toBe(100);
    expect(a.ds[1].ammo.ap ?? 0).toBe(0);

    // A rear depot with nobody near stocks the front one, never the other way round.
    const b = setup({}, [[20, 4], [40, 4]]);
    tankAt(b.sim, 41.5, 7.5);
    b.ds[0].ammo = { ap: 100 };
    const evB = runUntil(b.sim, 60, () => false);
    const to = deliveries(evB).map((d) => d.toId);
    expect(to.length).toBeGreaterThan(0);
    expect(to.every((id) => id === b.ds[1].id)).toBe(true);
    expect(b.ds[1].ammo.ap).toBeGreaterThanOrEqual(60);
    expect(b.ds[1].ammo.ap).toBeLessThanOrEqual(100);
  });

  it('is deterministic', () => {
    const run = () => {
      const { sim, ds } = setup({ ap: 300, he: 300 }, [[20, 4], [40, 4]]);
      tankAt(sim, 21.5, 7.5, 5);
      tankAt(sim, 41.5, 7.5);
      runUntil(sim, 30, () => false);
      return JSON.stringify(ds.map((d) => d.ammo)) + JSON.stringify(Object.values(sim.state.entities).map((e) => [e.id, e.x, e.y, e.ammo]));
    };
    expect(run()).toBe(run());
  });

  it('a newly built depot starts with startAmmo.builtStructures of its storage in the types used near it', () => {
    const { sim, ctx } = setup({}, [], (w) => { w.rules!.startAmmo = { builtStructures: 0.4 }; });
    tankAt(sim, 44.5, 5.5);
    const d = placeStructure(ctx, 'player', 'depot', 40, 4, false);
    expect(d.ammo).toEqual({});
    const ev = runUntil(sim, 5, (e) => e.some((x) => x.type === 'built' && x.entityId === d.id));
    expect(ev.some((x) => x.type === 'built' && x.entityId === d.id)).toBe(true);
    expect(d.ammo).toEqual({ ap: 40 });
  });

  it('a field depot near the front holds AP for tanks that rearm there (playtest repro)', () => {
    const { sim, ds: [depot] } = setup({ ap: 1000 }, [[40, 4]]);
    const tanks = [tankAt(sim, 45.5, 3.5, 5), tankAt(sim, 45.5, 7.5, 5), tankAt(sim, 46.5, 5.5, 5)];
    const ev = runUntil(sim, 120, () => false);
    expect(ev.filter((e) => e.type === 'retreat').length).toBeGreaterThanOrEqual(3);
    for (const t of tanks) expect(ev.some((e) => e.type === 'rearmed' && e.entityId === t.id)).toBe(true);
    expect(deliveries(ev).some((d) => d.toId === depot.id)).toBe(true);
    // the depot keeps a stock of AP afterwards (≥ the request threshold of its share)
    expect(depot.ammo.ap ?? 0).toBeGreaterThanOrEqual(60);
    expect(depot.ammo.he ?? 0).toBe(0);
  });
});

describe('14a.3 attack order visibility', () => {
  const hq = (sim: Simulation) => Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'hq')!;

  it('fog off: attacking the enemy HQ from 50 tiles stays an attack order', () => {
    const sim = new Simulation(world14());
    const t = tankAt(sim, 5.5, 5.5);
    order(sim, 'player', [t.id], { type: 'attack', targetId: hq(sim).id });
    expect(rejected(sim.step())).toEqual([]);
    expect(t.order).toMatchObject({ type: 'attack', targetId: hq(sim).id });
    runUntil(sim, 5, () => false);
    expect(t.order).toMatchObject({ type: 'attack' });
    expect(t.x).toBeGreaterThan(10);
  });

  it('fog on: a target in the side vision may be attacked from far and stays an attack while seen', () => {
    const sim = new Simulation(world14((w) => { w.rules!.fog = 'vision'; }));
    const target = hq(sim);
    const t = tankAt(sim, 5.5, 5.5);
    // not in vision → rejected
    order(sim, 'player', [t.id], { type: 'attack', targetId: target.id });
    expect(rejected(sim.step())).toEqual(['target is not visible']);
    // a scout watches the HQ (8 + 1 tiles of vision; far beyond its detection range of the tank)
    const s = spawnUnit(ctxOf(sim), 'player', 'scout', { x: W - 6.5, y: 5.5 });
    order(sim, 'player', [s.id], { type: 'hold' });
    order(sim, 'player', [t.id], { type: 'attack', targetId: target.id });
    expect(rejected(sim.step())).toEqual([]);
    runUntil(sim, 3, () => false);
    expect(t.order).toMatchObject({ type: 'attack', targetId: target.id });
    // the scout is gone: out of sight → attack-move to where it was seen
    removeEntity(ctxOf(sim), s.id);
    sim.step();
    expect(t.order).toMatchObject({ type: 'move', attack: true });
  });

  it('a stealthy target still needs detection, fog off too', () => {
    const sim = new Simulation(world14());
    const g = spawnUnit(ctxOf(sim), 'enemy', 'ghost', { x: 30.5, y: 5.5 });
    const t = tankAt(sim, 5.5, 5.5);
    order(sim, 'player', [t.id], { type: 'attack', targetId: g.id });
    expect(rejected(sim.step())).toEqual(['target is not visible']);
  });
});

describe('14a.6 resumeFuelFraction', () => {
  function fuelRun(resumeFuelFraction?: number) {
    const { sim, ds: [depot] } = setup({}, [[20, 4]], (w) => {
      w.rules!.fuel = { enabled: true, ammoType: 'fuel' };
      w.rules!.retreat = { resumeFraction: 0.9, ...(resumeFuelFraction !== undefined ? { resumeFuelFraction } : {}) };
      const tank = w.units!.find((u) => u.id === 'tank')!;
      tank.fuel = 100;
      tank.retreatFuel = 0.25;
      w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0;
    });
    depot.ammo = { fuel: 55 };
    const t = tankAt(sim, 21.5, 7.5);
    t.fuel = 20;
    const ev = runUntil(sim, 10, () => false);
    return { t, ev };
  }

  it('a fuel retreat ends at resumeFuelFraction (not resumeFraction)', () => {
    const { t, ev } = fuelRun(0.7);
    expect(ev.some((e) => e.type === 'retreat' && e.entityId === t.id)).toBe(true);
    expect(ev.some((e) => e.type === 'rearmed' && e.entityId === t.id)).toBe(true);
    expect(t.fuel).toBeGreaterThanOrEqual(70 - 1e-6);
    expect(t.fuel).toBeLessThan(75);
  });

  it('missing = resumeFraction', () => {
    const { t, ev } = fuelRun();
    expect(ev.some((e) => e.type === 'rearmed' && e.entityId === t.id)).toBe(false);
    expect(t.state).toBe('rearming');
  });
});

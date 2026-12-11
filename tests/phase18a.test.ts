/*
 * Phase 18a: fixes from the huge-map playtests A1 / B1 (ARCHITECTURE.md "18a — решения").
 * Open 80x16 grass map with a rock block, fuel + construction materials on, land trucks.
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { markDanger } from '../src/core/danger';
import { applyDamage } from '../src/core/combat';
import { SUPPLY_BLOCK_MAX, depotShares, depotUsedTypes } from '../src/core/logistics';
import { ctxOf, runUntil } from './helpers/sim-helpers';

const W = 80, H = 16;

function world18(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, (_, y) => [...'.'.repeat(W)].map((c, x) => (x >= 30 && x < 33 && y >= 12 ? '#' : c)).join(''));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase18a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'he', name: 'HE', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'mats', name: 'Materials', damage: 0 },
      { id: 'bullet', name: 'Bullet', damage: 5 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground'] },
      { id: 'rifle', name: 'Rifle', range: 3, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['ground'] },
      { id: 'how', name: 'Howitzer', range: 20, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
    ],
    towers: [
      { id: 'bunker', name: 'Bunker', cost: 50, hp: 200, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        buildTime: 10, crew: 1, materials: 100 },
    ],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 100, fuelUse: 1, retreatFuel: 0.25, retreatAmmo: 0.3, retreatHp: 0.3,
        abilities: ['entrench', 'camouflage'] },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.3 },
      { id: 'sapper', name: 'Sapper', cost: 0, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        movement: 'ground', mobility: 'foot', speed: 2, abilities: ['build', 'entrench'] },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 5, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'mats'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, buildTime: 2 },
    ],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' },
      { id: 'rock', char: '#', name: 'Rock', groundCost: null, buildable: false, color: '#666' },
    ],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 10000, enemy: 0 },
      fuel: { enabled: true, ammoType: 'fuel' },
      construction: { materials: true, materialsAmmoType: 'mats', repair: false },
      logistics: { maxServiceDistance: 0 },
      retreat: { maxWait: 5, resumeFraction: 0.9, resumeFuelFraction: 0.7 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string, side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const order = (sim: Simulation, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: o });
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);

/** A unit standing at (x, y) on a system hold (stays put, otherwise behaves normally). */
function unitAt(sim: Simulation, defId: string, x: number, y: number, side: 'player' | 'enemy' = 'player'): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  holdHere(e, true);
  return e;
}

/** A sim with a stocked factory at (2, 4) (its truck parked there) and optional depots. */
function setup(stock: Record<string, number>, depots: [number, number, Record<string, number>][] = [], mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world18((w) => {
    w.map!.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 4 });
    for (const [x, y] of depots) w.map!.structures!.push({ defId: 'depot', side: 'player', x, y });
    mod?.(w);
  }));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  const ds = depots.map(([x, y, st]) => {
    const d = byDef(sim, 'depot').find((e) => e.tile!.x === x && e.tile!.y === y)!;
    d.ammo = { ...st };
    return d;
  });
  sim.step(); // trucks appear on the first logistics tick
  return { sim, ctx: ctxOf(sim), f, ds };
}

// ---------------------------------------------------------------- 1. hold vs retreat

describe('18a.1 an explicit hold suppresses every retreat trigger', () => {
  it('ammo / fuel / hp triggers do not fire under a player hold; the unit stays and is topped up', () => {
    const { sim } = setup({});
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 40.5, y: 6.5 });
    order(sim, [t.id], { type: 'hold' });
    sim.step();
    t.ammo = {};
    t.fuel = 5;
    t.hp = 10;
    const ev = sim.run(3);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(t.state).toBe('idle');
    expect(t.x).toBe(40.5);
  });

  it('a hold given to a unit retreating (for fuel too) calls the retreat off and holds in place', () => {
    const { sim } = setup({ fuel: 500 });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 40.5, y: 6.5 });
    t.fuel = 20;
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.retreatReason).toBe('fuel');
    order(sim, [t.id], { type: 'hold' });
    expect(rejected(sim.step())).toEqual([]);
    const x = t.x;
    const ev = sim.run(3);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(t.state).toBe('idle');
    expect(t.x).toBeCloseTo(x, 6);
    // a truck comes to it (topsUp, urgent: holding low on an explicit order)
    runUntil(sim, 60, () => (t.fuel ?? 0) >= 99);
    expect(t.fuel).toBeGreaterThanOrEqual(99);
    expect(t.state).toBe('idle');
  });

  it('a system hold (game-issued) does not suppress triggers; aircraft on a player hold still go home for fuel', () => {
    const { sim } = setup({}, [], (w) => { w.buildings!.push({ id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 300,
      armorClass: 'light', detectionRange: 0, w: 2, h: 2 }); w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 6, y: 10 }); });
    const t = unitAt(sim, 'tank', 40.5, 6.5);
    t.ammo = {};
    expect(ofType(sim.run(0.2), 'retreat')).toHaveLength(1);
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 40.5, y: 2.5 });
    order(sim, [j.id], { type: 'hold' });
    sim.step();
    j.fuel = 10;
    j.ammo = {};
    const ev = sim.run(0.2);
    expect(ofType(ev, 'retreat').filter((r) => r.entityId === j.id).map((r) => r.reason)).toEqual(['fuel']);
  });
});

// ---------------------------------------------------------------- 2. where trucks load, where they wait

describe('18a.2 truck source choice and parking', () => {
  it('a full factory beats a nearly empty depot next to the consumer', () => {
    const { sim, f, ds: [d] } = setup({ fuel: 500 }, [[48, 4, { fuel: 6 }]]);
    const t = unitAt(sim, 'tank', 50.5, 7.5);
    t.fuel = 0;
    const truck = byDef(sim, 'truck')[0];
    sim.run(1);
    expect(truck.deliverToId).toBe(t.id);
    expect(truck.state).toBe('delivering');
    expect(truck.ammo.fuel).toBe(100);
    expect(d.ammo.fuel).toBe(6);
    expect(f.ammo.fuel).toBe(400);
  });

  it('a depot that can fill the load is used when it is on the way', () => {
    const { sim, ds: [d] } = setup({ fuel: 500 }, [[30, 4, { fuel: 100 }]]);
    const truck = byDef(sim, 'truck')[0];
    truck.x = 30.5; truck.y = 8.5; // somewhere near the depot, far from home
    const t = unitAt(sim, 'tank', 50.5, 7.5);
    t.fuel = 0;
    sim.run(1);
    expect(truck.deliverToId).toBe(t.id);
    expect(truck.goalId === d.id || truck.ammo.fuel === 100).toBe(true);
  });

  it('after a job far from home a truck waits at the nearest own source instead of driving home empty', () => {
    const { sim, ds: [d] } = setup({ fuel: 500 }, [[60, 4, {}]], (w) => { w.rules!.logistics = { maxServiceDistance: 0, topUpStructures: false }; });
    d.stockTarget = 0; // asks for nothing
    const t = unitAt(sim, 'tank', 70.5, 9.5);
    t.fuel = 0;
    const truck = byDef(sim, 'truck')[0];
    const ev = runUntil(sim, 40, (e) => e.some((x) => x.type === 'delivered' && x.toId === t.id));
    expect(ofType(ev, 'delivered').some((x) => x.toId === t.id)).toBe(true);
    sim.run(8);
    expect(truck.state).toBe('idle');
    expect(Math.hypot(truck.x - d.x, truck.y - d.y)).toBeLessThan(5);
    expect(truck.homeId).not.toBe(d.id);
  });
});

// ---------------------------------------------------------------- 3. priority

describe('18a.3 dry units first; maxConstructionShare', () => {
  it('a dry unit is served before an open construction site', () => {
    const { sim, ctx } = setup({ fuel: 500, mats: 500 });
    const site = placeStructure(ctx, 'player', 'bunker', 10, 10, false);
    const t = unitAt(sim, 'tank', 40.5, 6.5);
    t.fuel = 0;
    const truck = byDef(sim, 'truck')[0];
    sim.run(1);
    expect(truck.deliverToId).toBe(t.id);
    expect(site.materials ?? 0).toBe(0);
  });

  it('a truck driving to load materials is pulled to an urgent unit', () => {
    const { sim, ctx } = setup({ fuel: 500 }, [[40, 10, { mats: 100 }]]);
    const site = placeStructure(ctx, 'player', 'bunker', 50, 10, false);
    const truck = byDef(sim, 'truck')[0];
    sim.run(1);
    expect(truck.state).toBe('loading');
    expect(truck.deliverToId).toBe(site.id);
    const t = unitAt(sim, 'tank', 20.5, 2.5);
    t.fuel = 0;
    sim.run(1);
    expect(truck.deliverToId).toBe(t.id);
  });

  it('maxConstructionShare caps the trucks on materials jobs (default 1 = no cap)', () => {
    const run = (share?: number) => {
      const { sim, ctx } = setup({ mats: 1000 }, [], (w) => {
        w.buildings!.find((b) => b.id === 'factory')!.truckCount = 4;
        w.rules!.logistics = { maxServiceDistance: 0, ...(share !== undefined ? { maxConstructionShare: share } : {}) };
      });
      for (const x of [20, 30, 40, 50]) placeStructure(ctx, 'player', 'bunker', x, 10, false);
      sim.run(1);
      return byDef(sim, 'truck').filter((t) => t.deliverToId != null).length;
    };
    expect(run()).toBe(4);
    expect(run(0.5)).toBe(2);
    expect(run(0)).toBe(0);
  });
});

// ---------------------------------------------------------------- 4 / 6. stranded units, retreat destination

describe('18a.4 / 18a.6 stranded units and retreat destinations', () => {
  it('a unit that cannot reach its base on its fuel waits; a little fuel does not send it off; enough does', () => {
    const { sim } = setup({}, [], (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 60.5, y: 6.5 });
    t.fuel = 10;
    sim.run(0.5);
    expect(t.state).toBe('retreating');
    expect(t.strandedFuel).toBe(10);
    expect(t.x).toBe(60.5);
    t.fuel = 30; // a small delivery: still not enough for ~57 tiles
    sim.run(1);
    expect(t.x).toBe(60.5);
    expect(t.strandedFuel).toBe(30);
    t.fuel = 65; // enough to reach the factory, below the resume level (70)
    sim.run(2);
    expect(t.strandedFuel).toBeUndefined();
    expect(t.x).toBeLessThan(60);
    expect(t.state).toBe('retreating');
  });

  it('a stranded unit is topped up by a truck to its resume level and goes back to its order', () => {
    const { sim } = setup({ fuel: 500 });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 60.5, y: 6.5 });
    order(sim, [t.id], { type: 'move', x: 70.5, y: 6.5, attack: false });
    sim.step();
    t.fuel = 0;
    const ev = runUntil(sim, 60, (e) => e.some((x) => x.type === 'rearmed' && x.entityId === t.id));
    expect(ofType(ev, 'rearmed').some((x) => x.entityId === t.id)).toBe(true);
    expect(t.fuel).toBeGreaterThanOrEqual(70);
    expect(t.order).toMatchObject({ type: 'move' });
  });

  it('retreats to the nearest base that has the needed type, not to a nearer empty one', () => {
    const { sim, ds: [empty, full] } = setup({}, [[50, 4, { ap: 50 }], [30, 4, { fuel: 100 }]],
      (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 55.5, y: 6.5 });
    t.fuel = 24;
    sim.step();
    expect(t.retreatReason).toBe('fuel');
    expect(t.rearmAtId).toBe(full.id);
    expect(t.rearmAtId).not.toBe(empty.id);
  });

  it('a fuel retreat waiting at a base whose stock ran out does not give up and drive dry', () => {
    const { sim, ds: [d] } = setup({}, [[50, 4, { fuel: 30 }]], (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 54.5, y: 6.5 });
    order(sim, [t.id], { type: 'move', x: 70.5, y: 6.5, attack: false });
    sim.step();
    t.fuel = 20;
    runUntil(sim, 10, () => t.state === 'rearming');
    expect(t.state).toBe('rearming');
    const ev = sim.run(30); // maxWait 5
    expect(t.state).toBe('rearming');
    expect(t.rearmAtId).toBe(d.id);
    expect(ofType(ev, 'outOfFuel')).toEqual([]);
  });
});

// ---------------------------------------------------------------- 5. depot stock split

describe('18a.5 depot stock follows nearby demand', () => {
  it('shares are weighted by capacity; materials are never stocked', () => {
    const { sim, ctx, ds: [d] } = setup({}, [[40, 4, {}]]);
    for (const y of [3.5, 5.5, 7.5]) unitAt(sim, 'tank', 44.5, y);
    placeStructure(ctx, 'player', 'bunker', 38, 8, false); // an open site near the depot
    sim.step();
    expect(depotUsedTypes(ctxOf(sim), d)).toEqual(['ap', 'fuel']);
    const sh = depotShares(ctxOf(sim), d);
    expect(sh.fuel).toBeCloseTo(100 * 300 / 360, 6);
    expect(sh.ap).toBeCloseTo(100 * 60 / 360, 6);
  });

  it('the depot is filled by those shares (fuel first for tanks) and pushes only bring used types', () => {
    const { sim, ds: [d] } = setup({ ap: 400, fuel: 600, he: 300, mats: 300 }, [[40, 4, {}]]); // > 75 %: surplus pushes
    for (const y of [3.5, 5.5, 7.5]) unitAt(sim, 'tank', 44.5, y);
    runUntil(sim, 60, () => false);
    expect(d.ammo.fuel ?? 0).toBeGreaterThanOrEqual(0.6 * 100 * 300 / 360);
    expect(d.ammo.he ?? 0).toBe(0);
    expect(d.ammo.mats ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------- 7. danger vs materials for plans

describe('18a.7 danger marks do not block materials for a plan forever', () => {
  it('after SUPPLY_BLOCK_MAX a truck takes materials to a plan behind a mark', () => {
    const { sim, ctx } = setup({ mats: 500 }, [], (w) => {
      w.rules!.construction = { materials: true, materialsAmmoType: 'mats', repair: false, plans: { enabled: true } };
      w.rules!.logistics = { maxServiceDistance: 0, dangerMemory: 1000 };
    });
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 40, y: 6 });
    sim.step();
    const plan = byDef(sim, 'bunker')[0];
    expect(plan.planned).toBe(true);
    markDanger(ctx, 'player', 25.5, 5.5);
    markDanger(ctx, 'player', 25.5, 7.5);
    markDanger(ctx, 'player', 25.5, 3.5);
    markDanger(ctx, 'player', 25.5, 9.5);
    markDanger(ctx, 'player', 25.5, 1.5);
    markDanger(ctx, 'player', 25.5, 11.5);
    markDanger(ctx, 'player', 25.5, 13.5);
    const truck = byDef(sim, 'truck')[0];
    sim.run(2);
    expect(truck.deliverToId ?? null).toBeNull();
    expect(plan.supplyBlockedSince).toBeDefined();
    runUntil(sim, SUPPLY_BLOCK_MAX + 5, () => truck.deliverToId === plan.id);
    expect(truck.deliverToId).toBe(plan.id);
  });
});

// ---------------------------------------------------------------- 8. crews

describe('18a.8 crews', () => {
  const crewWorld = (mod?: (w: WorldInput) => void) => setup({}, [], (w) => {
    w.rules!.construction = { materials: false, crews: { enabled: true, guardAfter: false } };
    mod?.(w);
  });

  it('a builder released after construction (system hold) is recruited again; a player hold is not', () => {
    const { sim, ctx } = crewWorld();
    const b = unitAt(sim, 'sapper', 10.5, 10.5);
    const site = placeStructure(ctx, 'player', 'bunker', 12, 10, false);
    runUntil(sim, 30, () => site.buildRemaining <= 0);
    expect(site.buildRemaining).toBe(0);
    sim.step();
    expect(b.order).toMatchObject({ type: 'hold', system: true });
    const s2 = placeStructure(ctxOf(sim), 'player', 'bunker', 16, 10, false);
    sim.step();
    expect(b.buildingAt).toBe(s2.id);
    const p = unitAt(sim, 'sapper', 20.5, 3.5);
    order(sim, [p.id], { type: 'hold' });
    sim.step();
    placeStructure(ctxOf(sim), 'player', 'bunker', 22, 3, false);
    sim.step();
    expect(p.buildingAt).toBeUndefined();
  });

  it('a builder whose site disappears holds where it stands (no march on the enemy)', () => {
    const { sim, ctx } = crewWorld();
    const b = unitAt(sim, 'sapper', 10.5, 10.5);
    const site = placeStructure(ctx, 'player', 'bunker', 40, 10, false);
    sim.step();
    expect(b.buildingAt).toBe(site.id);
    sim.run(1);
    sim.enqueue({ type: 'sell', side: 'player', entityId: site.id });
    sim.step();
    sim.step();
    expect(b.buildingAt).toBeUndefined();
    expect(b.order).toMatchObject({ type: 'hold', system: true });
    const x = b.x;
    sim.run(3);
    expect(b.x).toBeCloseTo(x, 6);
  });

  it('recruitRadius limits the distance; a walk through a danger mark is skipped', () => {
    const { sim, ctx } = crewWorld((w) => { w.rules!.construction!.crews!.recruitRadius = 15; });
    const far = unitAt(sim, 'sapper', 10.5, 10.5);
    placeStructure(ctx, 'player', 'bunker', 40, 10, false);
    sim.step();
    expect(far.buildingAt).toBeUndefined();
    const near = unitAt(sim, 'sapper', 30.5, 2.5);
    markDanger(ctxOf(sim), 'player', 35.5, 6.5);
    sim.step();
    expect(near.buildingAt).toBeUndefined();
    const ok = unitAt(sim, 'sapper', 46.5, 10.5);
    sim.step();
    expect(ok.buildingAt).toBeDefined();
  });

  it('a free builder much closer replaces an auto-recruited one still walking there', () => {
    const { sim, ctx } = crewWorld();
    const far = unitAt(sim, 'sapper', 4.5, 10.5);
    const site = placeStructure(ctx, 'player', 'bunker', 50, 10, false);
    sim.step();
    expect(far.buildingAt).toBe(site.id);
    const near = unitAt(sim, 'sapper', 46.5, 10.5);
    sim.step();
    expect(near.buildingAt).toBe(site.id);
    expect(far.buildingAt).toBeUndefined();
    expect(far.order).toMatchObject({ type: 'hold', system: true });
    // a construct order is never swapped
    order(sim, [far.id], { type: 'construct', siteId: site.id });
    sim.step();
    const nearer = unitAt(sim, 'sapper', 48.5, 12.5);
    sim.run(0.2);
    expect(far.buildingAt).toBe(site.id);
    expect(nearer.buildingAt).toBeUndefined();
  });
});

// ---------------------------------------------------------------- 9 / 10 / 11

describe('18a.9 – 18a.11 move snapping, ambush spring, reasons', () => {
  it('a move onto an impassable tile snaps to the nearest passable one', () => {
    const { sim } = setup({});
    const t = unitAt(sim, 'tank', 26.5, 13.5);
    t.fuel = 100;
    order(sim, [t.id], { type: 'move', x: 31.5, y: 14.5, attack: false });
    sim.step();
    expect(t.order).toMatchObject({ type: 'move' });
    const o = t.order as { x: number; y: number };
    expect(o.x === 31.5 && o.y === 14.5).toBe(false);
    expect(o.x < 30 || o.x > 33 || o.y < 12).toBe(true);
    runUntil(sim, 20, () => (t.order as { arrived?: boolean }).arrived === true);
    expect(Math.hypot(t.x - o.x, t.y - o.y)).toBeLessThan(1e-6);
  });

  it('springOnDamage: a group still walking to its spot is not sprung by a hit; a dug-in one is', () => {
    const { sim } = setup({}, [], (w) => { w.rules!.orders = { springOnDamage: true, digInTime: 0.5 }; });
    const a = unitAt(sim, 'sapper', 10.5, 10.5);
    order(sim, [a.id], { type: 'ambush', x: 20.5, y: 10.5, trigger: {} });
    sim.step();
    const c1 = ctxOf(sim);
    applyDamage(c1, a, 1, 'enemy');
    expect(ofType(c1.events, 'ambushSprung')).toEqual([]);
    expect((a.order as { sprung: boolean }).sprung).toBe(false);
    runUntil(sim, 20, () => (a.order as { dug?: boolean }).dug === true);
    const c2 = ctxOf(sim);
    applyDamage(c2, a, 1, 'enemy');
    expect(ofType(c2.events, 'ambushSprung')).toHaveLength(1);
  });

  it('bombard with nobody seeing the point: "no spotter sees the target"; placement reasons are specific', () => {
    const { sim } = setup({});
    const a = unitAt(sim, 'arty', 10.5, 10.5);
    order(sim, [a.id], { type: 'bombard', x: 25.5, y: 10.5 });
    expect(rejected(sim.step())).toEqual(['no spotter sees the target']);
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 31, y: 13 });
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 2, y: 4 });
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 90, y: 4 });
    expect(rejected(sim.step())).toEqual(['terrain not buildable', 'occupied', 'point is outside the map']);
  });
});

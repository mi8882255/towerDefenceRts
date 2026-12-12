/*
 * Phase 23d: playtest fixes of the supply tools (ARCHITECTURE.md "23d — решения"): attached trucks load by the group's
 * deficits / swap junk / follow farther back / free the pool after ATTACH_AWAY_MAX; heavy truck small requests, batching
 * forward along links, no leftovers backwards; link chains repair themselves and keep a reserve; a high store in danger
 * loses its priority; units path out of impassable terrain; idle trucks drop leftovers.
 * Open 80x16 world (RTS features on: rules.production), road on row 5 — like phase23a.
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { removeEntity, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { ATTACH_AWAY_MAX, depotShares, groupLoad, linkReserve } from '../src/core/logistics';
import { computePath } from '../src/core/movement';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 16, ROAD_Y = 5;

function world23(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, (_, y) => (y === ROAD_Y ? '='.repeat(W) : '.'.repeat(W)));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase23d' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'fuel', name: 'Fuel', damage: 0 }],
    weapons: [{ id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground'] }],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 50, fuelUse: 1, retreatFuel: 0, retreatAmmo: 0 },
      { id: 'truck', name: 'Truck', cost: 10, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'road', mobility: 'wheeled', speed: 4, behavior: 'supply', cargo: 100 },
      { id: 'heavy', name: 'Heavy', cost: 10, hp: 100, armorClass: 'light', detectionRange: 0,
        movement: 'road', mobility: 'wheeled', speed: 2, roadSpeedMul: 1.5, behavior: 'supply', cargo: 250, roadOnly: true, bulkOnly: true },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel'], storage: 2000, truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0, w: 2, h: 2, storage: 200 },
    ],
    upgrades: [],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' },
      { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, color: '#999' },
      { id: 'water', char: '~', name: 'Water', groundCost: null, buildable: false, color: '#36c' },
    ],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 },
        { defId: 'factory', side: 'player', x: 2, y: 6 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 10000, enemy: 0 }, income: { player: 0, enemy: 0 }, winOnWavesCleared: false,
      production: { enabled: true }, fuel: { enabled: true, ammoType: 'fuel' },
      logistics: { maxServiceDistance: 0, attachments: true, supplyLinks: true, priorities: true },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === 'player');
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) => ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const cmd = (sim: Simulation, c: Command) => { sim.enqueue(c); return sim.step(); };
const trucks = (n: number) => (w: WorldInput) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = n; };

function unitAt(sim: Simulation, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), 'player', defId, { x, y });
  holdHere(e, true);
  return e;
}
function depotAt(sim: Simulation, x: number, y: number): Entity {
  sim.enqueue({ type: 'build', side: 'player', defId: 'depot', x, y });
  sim.step();
  return byDef(sim, 'depot').sort((a, b) => b.id - a.id)[0];
}
function setup(stock: Record<string, number>, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world23(mod));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  sim.step();
  return { sim, f, truck: byDef(sim, 'truck')[0] };
}
function heavyAt(sim: Simulation, f: Entity): Entity {
  const h = unitAt(sim, 'heavy', f.x, ROAD_Y + 0.5);
  h.homeId = f.id; delete h.order; h.state = 'idle';
  return h;
}

describe('23d.1 attached trucks', () => {
  it('a reserve load is split by what the group lacks (fuel only when only fuel is short); a full group by capacity', () => {
    const { sim } = setup({});
    const a = unitAt(sim, 'tank', 30.5, 8.5), b = unitAt(sim, 'tank', 31.5, 8.5);
    const ctx = ctxOf(sim);
    a.fuel = 10; b.fuel = 10; // ap full (20 / 20)
    expect(groupLoad(ctx, [a, b], { ap: 1000, fuel: 1000 }, 100)).toEqual({ fuel: 100 });
    expect(groupLoad(ctx, [a, b], { ap: 1000 }, 100)).toEqual({}); // no shells nobody lacks
    a.fuel = 50; b.fuel = 50;
    const full = groupLoad(ctx, [a, b], { ap: 1000, fuel: 1000 }, 100);
    expect(full.ap).toBeGreaterThan(20);
    expect(full.fuel).toBeGreaterThan(full.ap);
  });

  it('a truck full of shells its group does not lack swaps them for fuel at a source', () => {
    const { sim, f, truck } = setup({ fuel: 1000 });
    const a = unitAt(sim, 'tank', 30.5, 8.5), b = unitAt(sim, 'tank', 31.5, 8.5);
    a.fuel = 15; b.fuel = 15;
    truck.ammo = { ap: 80 };
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id, b.id] });
    sim.run(60);
    expect(truck.ammo.ap ?? 0).toBeLessThan(80);
    expect(f.ammo.ap ?? 0).toBeGreaterThan(0);
    expect(a.fuel! + b.fuel!).toBeGreaterThan(60);
  });

  it('waits farther behind its group (FOLLOW_DIST 8+)', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 });
    const a = unitAt(sim, 'tank', 50.5, 8.5), b = unitAt(sim, 'tank', 51.5, 9.5);
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id, b.id] });
    sim.run(50);
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const d = Math.hypot(truck.x - cx, truck.y - cy);
    expect(d).toBeGreaterThan(5.5);
    expect(d).toBeLessThan(13);
    expect(truck.x).toBeLessThan(cx);
  });

  it('the pool serves a normal need of a group whose attached truck has been away ≥ ATTACH_AWAY_MAX', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 }, trucks(2));
    const pool = byDef(sim, 'truck').find((t) => t.id !== truck.id)!;
    const a = unitAt(sim, 'tank', 20.5, 8.5); a.fuel = 20;
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id] });
    truck.x = 78.5; truck.y = ROAD_Y + 0.5; // far away, idle (whatever it picked up when attached is dropped)
    truck.state = 'idle'; truck.deliverToId = null; truck.goalId = null; delete truck.path; truck.ammo = {};
    truck.attachAwaySince = sim.state.time - ATTACH_AWAY_MAX - 1;
    let sent = false;
    for (let i = 0; i < 20 * 3 && !sent; i++) { sim.step(); sent = pool.deliverToId === a.id; }
    expect(sent).toBe(true);
  });
});

describe('23d.2 heavy truck', () => {
  it('takes a field-depot request smaller than a quarter of its cargo', () => {
    const { sim, f } = setup({ fuel: 2000, ap: 2000 }, trucks(0));
    const h = heavyAt(sim, f);
    const d = depotAt(sim, 40, 6);
    unitAt(sim, 'tank', 43.5, 9.5);
    sim.run(8);
    expect(d.buildRemaining).toBe(0);
    const sh = depotShares(ctxOf(sim), d);
    d.ammo = { fuel: Math.floor(0.55 * sh.fuel), ap: Math.floor(sh.ap ?? 0) };
    const room = sh.fuel - d.ammo.fuel;
    expect(room).toBeLessThan(62);
    const ev = sim.run(90);
    expect(ofType(ev, 'delivered').some((x) => x.truckId === h.id && x.toId === d.id)).toBe(true);
  });

  it('loads for a whole chain: delivers to A, then takes the rest forward to B — never back', () => {
    const { sim, f } = setup({ fuel: 4000, ap: 4000 }, trucks(0));
    const h = heavyAt(sim, f);
    const a = depotAt(sim, 30, 6), b = depotAt(sim, 60, 6);
    for (let i = 0; i < 3; i++) { const t = unitAt(sim, 'tank', 62.5 + i, 9.5); t.fuel = 50; }
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: f.id, toId: a.id });
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: b.id });
    sim.run(8);
    expect(b.buildRemaining).toBe(0);
    const shB = depotShares(ctxOf(sim), b);
    b.ammo = { fuel: Math.floor(0.75 * shB.fuel), ap: Math.floor(shB.ap ?? 0) }; // B short, but not asking
    a.ammo = {};
    const ev = sim.run(150);
    const to = ofType(ev, 'delivered').filter((x) => x.truckId === h.id).map((x) => x.toId);
    expect(to[0]).toBe(a.id);
    expect(to).toContain(b.id);
    expect(to.indexOf(b.id)).toBeGreaterThan(0);
    expect(b.ammo.fuel!).toBeGreaterThan(Math.floor(0.75 * shB.fuel));
  });
});

describe('23d.3 supply links', () => {
  it('a dead linked depot: its feeders now feed its target', () => {
    const { sim, f } = setup({});
    const a = depotAt(sim, 30, 6), b = depotAt(sim, 60, 6);
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: f.id, toId: a.id });
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: b.id });
    removeEntity(ctxOf(sim), a.id);
    expect(f.supplyLink).toBe(b.id);
  });

  it('a feeding depot keeps a reserve for its target from passing trucks serving normal needs', () => {
    const { sim } = setup({ ap: 1000 });
    const a = depotAt(sim, 30, 6), b = depotAt(sim, 60, 6);
    sim.run(8);
    for (let i = 0; i < 3; i++) { const t = unitAt(sim, 'tank', 62.5 + i, 9.5); t.fuel = 30; }
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: b.id });
    const r = linkReserve(ctxOf(sim), a);
    expect(r?.fuel ?? 0).toBeGreaterThan(10);
    a.ammo = { fuel: r!.fuel };
    b.ammo = { fuel: 200 }; // B full: no stock request for it now
    const t = unitAt(sim, 'tank', 33.5, 9.5); t.fuel = 20; // near A, low but not urgent
    sim.run(20);
    expect(a.ammo.fuel ?? 0).toBeGreaterThanOrEqual(r!.fuel - 1);
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: null });
    expect(linkReserve(ctxOf(sim), a)).toBeNull();
  });
});

describe('23d.4 priorities', () => {
  it('a high-priority store in danger (recently hit) loses its priority', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 });
    const dHigh = depotAt(sim, 12, 7), dNorm = depotAt(sim, 40, 7);
    sim.run(6);
    unitAt(sim, 'tank', 13.5, 10.5);
    unitAt(sim, 'tank', 41.5, 10.5);
    cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [dHigh.id], priority: 'high' });
    dHigh.lastDamagedAt = sim.state.time;
    for (let i = 0; i < 20 * 5 && truck.deliverToId == null; i++) sim.step();
    expect(truck.deliverToId).toBe(dNorm.id);
  });
});

describe('23d.5 impassable terrain', () => {
  it('a unit on water paths out; a goal on water moves to the nearest passable tile', () => {
    const sim = new Simulation(world23((w) => {
      w.map!.rows = w.map!.rows!.map((r, y) => (y >= 8 && y <= 12 ? r.slice(0, 20) + '~~~~~' + r.slice(25) : r));
    }));
    const t = unitAt(sim, 'tank', 22.5, 10.5);
    const ctx = ctxOf(sim);
    const p = computePath(ctx, t, { x: 40.5, y: 10.5 });
    expect(p).not.toBeNull();
    expect(p![p!.length - 1]).toEqual({ x: 40.5, y: 10.5 });
    const t2 = unitAt(sim, 'tank', 10.5, 10.5);
    const q = computePath(ctx, t2, { x: 22.5, y: 10.5 })!;
    const end = q[q.length - 1];
    expect(end.x < 20 || end.x > 25 || end.y < 8 || end.y > 13).toBe(true);
  });
});

describe('23d.6 leftovers', () => {
  it('an idle truck parked at a depot that does not take its cargo drops it at a factory', () => {
    const { sim, f, truck } = setup({});
    const d = depotAt(sim, 60, 6);
    cmd(sim, { type: 'setStockTypes', side: 'player', entityId: d.id, types: ['fuel'] });
    truck.x = 60.5; truck.y = ROAD_Y + 0.5;
    truck.ammo = { ap: 40 };
    sim.run(60);
    expect(truck.ammo.ap ?? 0).toBe(0);
    expect(f.ammo.ap ?? 0).toBeGreaterThanOrEqual(40);
  });
});

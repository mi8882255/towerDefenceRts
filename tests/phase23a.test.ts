/*
 * Phase 23a: player supply tools, each switchable (ARCHITECTURE.md "23a — решения"): attachTrucks, setSupplyLink,
 * heavy truck (roadOnly / bulkOnly), setSupplyPriority. Open 80x16 world (RTS features on: rules.production), road on row 5.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { depotShares, groupOf } from '../src/core/logistics';
import { pathMode } from '../src/core/terrain';
import { moveAlongPath } from '../src/core/movement';
import { isKnownReason } from '../src/i18n/reasons';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 16, ROAD_Y = 5;

function world23(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, (_, y) => (y === ROAD_Y ? '='.repeat(W) : '.'.repeat(W)));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase23a' },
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
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const cmd = (sim: Simulation, c: Command) => { sim.enqueue(c); return sim.step(); };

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
/** A sim whose factory holds `stock` (its truck parked), `mod` for the world. */
function setup(stock: Record<string, number>, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world23(mod));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  sim.step();
  return { sim, f, truck: byDef(sim, 'truck')[0] };
}
const rulesOff = (w: WorldInput) => { w.rules!.logistics = { maxServiceDistance: 0 }; };

describe('23a.1 attachTrucks', () => {
  it('rejects with the rule off, non-trucks, heavy trucks; every reason is localised', () => {
    const off = setup({}, rulesOff);
    const t0 = unitAt(off.sim, 'tank', 10.5, 7.5);
    expect(rejected(cmd(off.sim, { type: 'attachTrucks', side: 'player', truckIds: [off.truck.id], unitIds: [t0.id] }))).toEqual(['attachments disabled']);
    const { sim, truck } = setup({});
    const t = unitAt(sim, 'tank', 10.5, 7.5);
    const h = unitAt(sim, 'heavy', 6.5, 5.5);
    expect(rejected(cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [t.id], unitIds: [t.id] }))).toEqual(['not a supply truck']);
    expect(rejected(cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [h.id], unitIds: [t.id] }))).toEqual(['heavy trucks cannot be attached']);
    expect(rejected(cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [] }))).toEqual([]);
    expect(rejected(cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [truck.id] }))).toEqual(['no units to attach to']);
    for (const r of ['attachments disabled', 'not a supply truck', 'heavy trucks cannot be attached', 'no units to attach to', 'truck carries passengers',
      'no trucks', 'supply links disabled', 'not a storage', 'cannot link a storage to itself', 'supply link would make a cycle',
      'priorities disabled', 'invalid priority', 'cannot set priority here']) expect(isKnownReason(r)).toBe(true);
  });

  it('an attached truck serves only its group (a nearer thirsty tank outside it waits)', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 });
    const a = unitAt(sim, 'tank', 30.5, 8.5); a.fuel = 10;
    const b = unitAt(sim, 'tank', 12.5, 8.5); b.fuel = 10;
    expect(rejected(cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id] }))).toEqual([]);
    expect(truck.attachedTo).toEqual([a.id]);
    const ev = sim.run(40);
    const to = ofType(ev, 'delivered').map((d) => d.toId);
    expect(to).toContain(a.id);
    expect(to).not.toContain(b.id);
    expect(a.fuel!).toBeGreaterThan(40);
  });

  it('a pool truck leaves a non-urgent request of a unit with an attached truck to that truck', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 }, (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 2; });
    const pool = byDef(sim, 'truck').find((t) => t.id !== truck.id)!;
    const a = unitAt(sim, 'tank', 20.5, 8.5); a.fuel = 20;
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id] });
    const ev = sim.run(30);
    const del = ofType(ev, 'delivered').filter((d) => d.toId === a.id);
    expect(del.length).toBeGreaterThan(0);
    expect(del.every((d) => d.truckId === truck.id)).toBe(true);
    expect(pool.deliverToId ?? null).not.toBe(a.id);
  });

  it('dead ids are pruned; with none left the truck is back in the pool', () => {
    const { sim, truck } = setup({});
    const a = unitAt(sim, 'tank', 20.5, 8.5), b = unitAt(sim, 'tank', 21.5, 8.5);
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id, b.id] });
    a.hp = 0; delete sim.state.entities[a.id];
    sim.step();
    expect(truck.attachedTo).toEqual([b.id]);
    b.hp = 0; delete sim.state.entities[b.id];
    sim.step();
    expect(truck.attachedTo).toBeUndefined();
    expect(groupOf(ctxOf(sim), truck)).toBeNull();
  });

  it('when idle it follows the group, waiting a few tiles behind it (towards home), and loads a reserve for it', () => {
    const { sim, truck } = setup({ fuel: 1000, ap: 1000 });
    const a = unitAt(sim, 'tank', 50.5, 8.5), b = unitAt(sim, 'tank', 51.5, 9.5);
    cmd(sim, { type: 'attachTrucks', side: 'player', truckIds: [truck.id], unitIds: [a.id, b.id] });
    sim.run(40);
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const d = Math.hypot(truck.x - cx, truck.y - cy);
    expect(d).toBeGreaterThan(2.5);
    expect(d).toBeLessThan(9);
    expect(truck.x).toBeLessThan(cx); // behind: home is to the west
    expect((truck.ammo.fuel ?? 0) + (truck.ammo.ap ?? 0)).toBeGreaterThan(50); // reserve on board
    expect(truck.ammo.fuel ?? 0).toBeGreaterThan(0);
  });

  it('with the rule off an attachedTo field does nothing (the truck stays in the pool)', () => {
    const { sim, truck } = setup({ fuel: 1000 }, rulesOff);
    const a = unitAt(sim, 'tank', 50.5, 8.5);
    const b = unitAt(sim, 'tank', 12.5, 8.5); b.fuel = 10;
    truck.attachedTo = [a.id];
    const ev = sim.run(30);
    expect(ofType(ev, 'delivered').map((x) => x.toId)).toContain(b.id);
  });
});

describe('23a.2 setSupplyLink', () => {
  it('validates: rule off, not a storage, self, cycle; null unlinks', () => {
    const off = setup({}, rulesOff);
    const d0 = depotAt(off.sim, 30, 6);
    expect(rejected(cmd(off.sim, { type: 'setSupplyLink', side: 'player', fromId: byDef(off.sim, 'factory')[0].id, toId: d0.id }))).toEqual(['supply links disabled']);
    const { sim, f } = setup({});
    const a = depotAt(sim, 30, 6), b = depotAt(sim, 50, 6);
    const hq = byDef(sim, 'hq')[0];
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: hq.id, toId: a.id }))).toEqual(['not a storage']);
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: f.id }))).toEqual(['not a storage']);
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: a.id }))).toEqual(['cannot link a storage to itself']);
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: f.id, toId: a.id }))).toEqual([]);
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: b.id }))).toEqual([]);
    expect(rejected(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: b.id, toId: a.id }))).toEqual(['supply link would make a cycle']);
    expect(a.supplyLink).toBe(b.id);
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: null });
    expect(a.supplyLink).toBeUndefined();
  });

  it('A stocks for what B needs; B is restocked from A (short shuttles), not from the factory', () => {
    const { sim, f } = setup({ fuel: 2000 }, (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 2; });
    const a = depotAt(sim, 30, 6), b = depotAt(sim, 60, 6);
    for (let i = 0; i < 4; i++) { const t = unitAt(sim, 'tank', 62.5 + i, 9.5); t.ammo = { ap: 20 }; t.fuel = 50; }
    const ctx = ctxOf(sim);
    expect(depotShares(ctx, a)).toEqual({}); // nothing used near A
    cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: a.id, toId: b.id });
    expect(depotShares(ctxOf(sim), a).fuel ?? 0).toBeGreaterThan(50);
    const loadsForB = new Set<number>();
    for (let i = 0; i < 20 * 120; i++) {
      sim.step();
      for (const t of byDef(sim, 'truck')) if (t.state === 'loading' && t.deliverToId === b.id && t.goalId != null) loadsForB.add(t.goalId);
    }
    expect(b.ammo.fuel ?? 0).toBeGreaterThan(20);
    expect(loadsForB.has(a.id)).toBe(true);
    expect(loadsForB.has(f.id)).toBe(false);
  });
});

describe('23a.3 heavy truck (roadOnly, bulkOnly)', () => {
  it('roadOnly paths in the road mode; roadSpeedMul applies there', () => {
    expect(pathMode({ offRoad: true }, { movement: 'road', mobility: 'wheeled', roadOnly: true })).toBe('road');
    expect(pathMode({ offRoad: true }, { movement: 'road', mobility: 'wheeled' })).toBe('wheeled');
    const { sim } = setup({});
    const h = unitAt(sim, 'heavy', 10.5, 5.5);
    const ctx = ctxOf(sim);
    h.path = [{ x: 40.5, y: 5.5 }]; h.pathIndex = 0;
    const x0 = h.x;
    for (let i = 0; i < 40; i++) moveAlongPath(ctx, h, 2); // 2 s
    expect(h.x - x0).toBeGreaterThan(2 * 2 * 1.4); // 2 tiles/s × 1.5 on the road
  });

  it('never delivers to units; hauls factory → depot on roads only', () => {
    const { sim, f } = setup({ fuel: 2000, ap: 2000 }, (w) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; });
    const h = unitAt(sim, 'heavy', f.x, 5.5); h.homeId = f.id; delete h.order; h.state = 'idle';
    const tank = unitAt(sim, 'tank', 12.5, 8.5); tank.fuel = 5;
    const d = depotAt(sim, 40, 6);
    for (let i = 0; i < 3; i++) { const t = unitAt(sim, 'tank', 43.5 + i, 9.5); t.ammo = { ap: 20 }; t.fuel = 50; }
    let offRoad = 0;
    const ev: GameEvent[] = [];
    for (let i = 0; i < 20 * 90; i++) {
      ev.push(...sim.step());
      if (h.state !== 'idle' && Math.floor(h.y) !== ROAD_Y) offRoad++;
    }
    const to = ofType(ev, 'delivered').filter((x) => x.truckId === h.id).map((x) => x.toId);
    expect(to).toContain(d.id);
    expect(to).not.toContain(tank.id);
    expect(offRoad).toBe(0);
    expect(tank.fuel!).toBeLessThan(6);
  });
});

describe('23a.4 setSupplyPriority', () => {
  it('validates (rule off, bad priority, a truck); normal clears', () => {
    const off = setup({}, rulesOff);
    const t0 = unitAt(off.sim, 'tank', 10.5, 7.5);
    expect(rejected(cmd(off.sim, { type: 'setSupplyPriority', side: 'player', entityIds: [t0.id], priority: 'high' }))).toEqual(['priorities disabled']);
    const { sim, truck } = setup({});
    const t = unitAt(sim, 'tank', 10.5, 7.5);
    expect(rejected(cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [t.id], priority: 'top' as 'high' }))).toEqual(['invalid priority']);
    expect(rejected(cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [truck.id], priority: 'high' }))).toEqual(['cannot set priority here']);
    cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [t.id], priority: 'low' });
    expect(t.supplyPriority).toBe('low');
    cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [t.id], priority: 'normal' });
    expect(t.supplyPriority).toBeUndefined();
  });

  it('a high-priority unit is served before a nearer normal one; a low depot after a normal one', () => {
    const { sim, truck } = setup({ fuel: 1000 });
    const near = unitAt(sim, 'tank', 10.5, 8.5); near.fuel = 20;
    const far = unitAt(sim, 'tank', 40.5, 8.5); far.fuel = 20;
    cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [far.id], priority: 'high' });
    sim.run(1);
    expect(truck.deliverToId).toBe(far.id);

    const s2 = setup({ fuel: 1000, ap: 1000 });
    const dLow = depotAt(s2.sim, 12, 7), dNorm = depotAt(s2.sim, 40, 7);
    s2.sim.run(6); // built (no demand near yet: no requests)
    expect(s2.truck.deliverToId ?? null).toBeNull();
    unitAt(s2.sim, 'tank', 13.5, 10.5);
    unitAt(s2.sim, 'tank', 41.5, 10.5);
    cmd(s2.sim, { type: 'setSupplyPriority', side: 'player', entityIds: [dLow.id], priority: 'low' });
    for (let i = 0; i < 20 * 5 && s2.truck.deliverToId == null; i++) s2.sim.step();
    expect(s2.truck.deliverToId).toBe(dNorm.id);
  });
});

describe('23a.5 RTS worlds have the tools on and the heavy truck', () => {
  it('demo / huge duel', () => {
    for (const p of ['src/content/default-world.json', 'src/content/duel/02-huge.json']) {
      const w = JSON.parse(readFileSync(p, 'utf8'));
      expect(w.rules.logistics).toMatchObject({ attachments: true, supplyLinks: true, priorities: true });
      expect(w.units.find((u: { id: string }) => u.id === 'heavy_truck')).toMatchObject({ roadOnly: true, bulkOnly: true, behavior: 'supply' });
    }
  });
});

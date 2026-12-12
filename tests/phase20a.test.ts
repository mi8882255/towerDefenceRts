/*
 * Phase 20a: transports (UnitDef.passengers, embark / disembark) and road speed (UnitDef.roadSpeedMul) —
 * ARCHITECTURE.md "20a — решения". 80x16 map: grass with a road along row 8; RTS rules on (production, crews).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { computePath } from '../src/core/movement';
import { stateHash } from '../src/core/hash';
import { isKnownReason, localizeReason } from '../src/i18n/reasons';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 16, ROAD = 8;

function world20(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, (_, y) => (y === ROAD ? '='.repeat(W) : '.'.repeat(W)));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase20a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'mats', name: 'Materials', damage: 0, cost: 1 },
      { id: 'bullet', name: 'Bullet', damage: 5 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground'] },
      { id: 'rifle', name: 'Rifle', range: 3, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['ground'] },
    ],
    towers: [
      { id: 'bunker', name: 'Bunker', cost: 50, hp: 200, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        buildTime: 10, crew: 1, materials: 0 },
    ],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 50, fuelUse: 1 },
      { id: 'jeep', name: 'Jeep', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3,
        movement: 'ground', mobility: 'wheeled', speed: 1, roadSpeedMul: 2, fuel: 100, fuelUse: 1, retreatFuel: 0 },
      { id: 'sapper', name: 'Sapper', cost: 0, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        movement: 'ground', mobility: 'foot', speed: 4, abilities: ['build'] },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 5, behavior: 'supply', cargo: 100, passengers: 4, roadSpeedMul: 1.5 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'mats'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
    ],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1.2, moveCost: { foot: 1, wheeled: 1.1, tracked: 1.2 }, color: '#4a7' },
      { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, color: '#999' },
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
      income: { player: 0, enemy: 0 },
      winOnWavesCleared: false,
      production: { enabled: true },
      fuel: { enabled: true, ammoType: 'fuel' },
      construction: { materials: true, materialsAmmoType: 'mats', repair: false, crews: { enabled: true, recruit: true, recruitRadius: 45 }, plans: { enabled: true, maxPlans: 8 } },
      logistics: { maxServiceDistance: 0 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string, side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const cmd = (sim: Simulation, c: Command) => { sim.enqueue(c); return sim.step(); };

function unitAt(sim: Simulation, defId: string, x: number, y: number, side: 'player' | 'enemy' = 'player'): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  holdHere(e, true);
  return e;
}

/** A sim with a truck (no home) parked on the road at (20.5, 8.5) and `n` sappers near it. */
function setup(n = 2, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world20(mod));
  const truck = spawnUnit(ctxOf(sim), 'player', 'truck', { x: 20.5, y: ROAD + 0.5 });
  truck.state = 'idle';
  const men = Array.from({ length: n }, (_, i) => unitAt(sim, 'sapper', 16.5 + i, ROAD - 3.5));
  return { sim, truck, men };
}

// ---------------------------------------------------------------- road speed

describe('20a roadSpeedMul', () => {
  it('a land unit is roadSpeedMul times faster on road tiles; fuel per tile is unchanged', () => {
    const sim = new Simulation(world20());
    const j = unitAt(sim, 'jeep', 10.5, ROAD + 0.5);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [j.id], order: { type: 'move', x: 60.5, y: ROAD + 0.5, attack: false } });
    sim.run(5); // the first tick applies the command and moves
    expect(j.x - 10.5).toBeCloseTo(10, 6); // 1 tile/s × 2 for 5 s
    expect(100 - j.fuel!).toBeCloseTo(j.x - 10.5, 6);
  });

  it('off the road the multiplier does not apply', () => {
    const sim = new Simulation(world20());
    const j = unitAt(sim, 'jeep', 10.5, 2.5);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [j.id], order: { type: 'move', x: 20.5, y: 2.5, attack: false } });
    sim.run(5);
    expect(j.y).toBe(2.5);
    expect(j.x - 10.5).toBeCloseTo(5 / 1.1, 6); // 1 / 1.1 tiles/s
    expect(100 - j.fuel!).toBeCloseTo(5, 6); // × 1.1 per tile
  });

  it('pathing: a unit with roadSpeedMul > 1 takes a road detour a normal one does not', () => {
    const sim = new Simulation(world20((w) => { w.units!.push({ id: 'car', name: 'Car', cost: 0, hp: 10, armorClass: 'light', detectionRange: 1, movement: 'ground', mobility: 'wheeled', speed: 1 }); }));
    const ctx = ctxOf(sim);
    const j = unitAt(sim, 'jeep', 5.5, 2.5), c = unitAt(sim, 'car', 5.5, 2.5);
    const pj = computePath(ctx, j, { x: 35.5, y: 2.5 })!, pc = computePath(ctx, c, { x: 35.5, y: 2.5 })!;
    expect(Math.max(...pj.map((p) => p.y))).toBeGreaterThan(ROAD);
    expect(Math.max(...pc.map((p) => p.y))).toBeLessThan(ROAD);
  });
});

// ---------------------------------------------------------------- embark

describe('20a embark', () => {
  it('foot units walk to the transport and board it: off the map, in state.embarked, carrying lists them', () => {
    const { sim, truck, men } = setup(2);
    const ev = cmd(sim, { type: 'embark', side: 'player', unitIds: men.map((m) => m.id), transportId: truck.id });
    expect(rejected(ev)).toEqual([]);
    expect(truck.carrying).toEqual([]);
    expect(men.every((m) => m.boarding === truck.id && !m.order)).toBe(true);
    const all = sim.run(5);
    expect(ofType(all, 'embarked').map((e) => e.entityId).sort()).toEqual(men.map((m) => m.id).sort());
    expect(truck.carrying!.slice().sort()).toEqual(men.map((m) => m.id).sort());
    for (const m of men) {
      expect(sim.state.entities[m.id]).toBeUndefined();
      expect(sim.state.embarked![m.id]).toBe(m);
      expect(m.embarkedIn).toBe(truck.id);
      expect(m.boarding).toBeUndefined();
    }
  });

  it('rejects: not a transport, only foot units, transport full, not your entity', () => {
    const { sim, truck, men } = setup(5);
    const tank = unitAt(sim, 'tank', 30.5, 3.5);
    const foe = unitAt(sim, 'truck', 40.5, ROAD + 0.5, 'enemy');
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: tank.id }))).toEqual(['not a transport']);
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: [tank.id], transportId: truck.id }))).toEqual(['only foot units can board']);
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: foe.id }))).toEqual(['not your entity']);
    // 5 for 4 seats: the four lowest ids go
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: men.map((m) => m.id), transportId: truck.id }))).toEqual([]);
    expect(men.filter((m) => m.boarding === truck.id)).toHaveLength(4);
    expect(men[4].boarding).toBeUndefined();
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: [men[4].id], transportId: truck.id }))).toEqual(['transport full']);
    sim.run(5);
    expect(truck.carrying).toHaveLength(4);
    expect(rejected(cmd(sim, { type: 'embark', side: 'player', unitIds: [men[4].id], transportId: truck.id }))).toEqual(['transport full']);
  });

  it('another order drops boarding; with no boarder left the truck returns to logistics', () => {
    const { sim, truck, men } = setup(1);
    cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: truck.id });
    expect(truck.carrying).toEqual([]);
    cmd(sim, { type: 'orderUnits', side: 'player', ids: [men[0].id], order: { type: 'hold' } });
    expect(men[0].boarding).toBeUndefined();
    sim.step();
    expect(truck.carrying).toBeUndefined();
  });

  it('transport destroyed while they walk → the boarding order is dropped (system hold)', () => {
    const { sim, truck, men } = setup(1);
    cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: truck.id });
    truck.hp = 0;
    delete sim.state.entities[truck.id];
    sim.step();
    expect(men[0].boarding).toBeUndefined();
    expect(men[0].order).toMatchObject({ type: 'hold', system: true });
  });

  it('a loaded supply truck is taken out of logistics, keeps its cargo, and takes move orders', () => {
    const { sim, truck, men } = setup(1);
    truck.ammo = { ap: 30 };
    cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: truck.id });
    sim.run(3);
    expect(truck.carrying).toEqual([men[0].id]);
    expect(truck.ammo).toEqual({ ap: 30 });
    expect(rejected(cmd(sim, { type: 'orderUnits', side: 'player', ids: [truck.id], order: { type: 'move', x: 40.5, y: ROAD + 0.5, attack: false } }))).toEqual([]);
    sim.run(6);
    expect(truck.x).toBeCloseTo(40.5, 3);
    expect(men[0].x).toBeCloseTo(truck.x, 3); // the rider follows
    // other orders are not for trucks
    expect(rejected(cmd(sim, { type: 'orderUnits', side: 'player', ids: [truck.id], order: { type: 'entrench', x: 40.5, y: 3.5 } }))).toEqual(['no units to order']);
  });
});

// ---------------------------------------------------------------- disembark

describe('20a disembark', () => {
  it('passengers get off on distinct passable free tiles around the transport, holding (system); the truck goes back to logistics', () => {
    const { sim, truck, men } = setup(3);
    cmd(sim, { type: 'embark', side: 'player', unitIds: men.map((m) => m.id), transportId: truck.id });
    sim.run(5);
    expect(truck.carrying).toHaveLength(3);
    const ev = cmd(sim, { type: 'disembark', side: 'player', transportId: truck.id });
    expect(rejected(ev)).toEqual([]);
    expect(ofType(ev, 'disembarked')[0].unitIds).toHaveLength(3);
    const spots = new Set<string>();
    for (const m of men) {
      expect(sim.state.entities[m.id]).toBe(m);
      expect(m.embarkedIn).toBeUndefined();
      expect(m.order).toMatchObject({ type: 'hold', system: true });
      expect(Math.hypot(m.x - truck.x, m.y - truck.y)).toBeLessThanOrEqual(2 * Math.SQRT2 + 0.01);
      spots.add(`${Math.floor(m.x)},${Math.floor(m.y)}`);
    }
    expect(spots.size).toBe(3);
    expect(sim.state.embarked).toBeUndefined();
    sim.step();
    expect(truck.carrying).toBeUndefined();
    expect(rejected(cmd(sim, { type: 'disembark', side: 'player', transportId: truck.id }))).toEqual(['nobody aboard']);
  });

  it('a disembarked builder is recruitable again; an embarked one is not', () => {
    const { sim, truck, men } = setup(1);
    cmd(sim, { type: 'embark', side: 'player', unitIds: [men[0].id], transportId: truck.id });
    sim.run(3);
    expect(truck.carrying).toEqual([men[0].id]);
    const site = placeStructure(ctxOf(sim), 'player', 'bunker', 24, 3, false, true);
    sim.run(3);
    expect(men[0].buildingAt).toBeUndefined();
    expect(sim.state.entities[men[0].id]).toBeUndefined();
    cmd(sim, { type: 'disembark', side: 'player', transportId: truck.id });
    sim.run(2);
    expect(men[0].buildingAt).toBe(site.id);
  });
});

// ---------------------------------------------------------------- death, saves, classic worlds

describe('20a transport death, saves', () => {
  it('passengers die with their transport (destroyed, cause transport)', () => {
    const { sim, truck, men } = setup(2);
    cmd(sim, { type: 'embark', side: 'player', unitIds: men.map((m) => m.id), transportId: truck.id });
    sim.run(5);
    const foe = unitAt(sim, 'tank', truck.x + 2, truck.y, 'enemy');
    foe.ammo = { ap: 20 };
    const ev = sim.run(10);
    const dead = ofType(ev, 'destroyed');
    expect(dead.some((d) => d.entityId === truck.id)).toBe(true);
    expect(dead.filter((d) => d.cause === 'transport').map((d) => d.entityId).sort()).toEqual(men.map((m) => m.id).sort());
    expect(sim.state.embarked).toBeUndefined();
    // the enemy never shot at the riders
    expect(ofType(ev, 'damage').some((d) => men.some((m) => m.id === d.entityId))).toBe(false);
  });

  it('a save mid-ride resumes identically', () => {
    const { sim, truck, men } = setup(2);
    cmd(sim, { type: 'embark', side: 'player', unitIds: men.map((m) => m.id), transportId: truck.id });
    sim.run(1); // one aboard maybe, one walking
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [truck.id], order: { type: 'move', x: 50.5, y: ROAD + 0.5, attack: false } });
    sim.run(2);
    const copy = Simulation.fromState(sim.world, JSON.parse(JSON.stringify(sim.state)));
    for (const s of [sim, copy]) {
      s.run(4);
      s.enqueue({ type: 'disembark', side: 'player', transportId: truck.id });
      s.run(3);
    }
    expect(stateHash(copy.state)).toBe(stateHash(sim.state));
  });

  it('a world without passengers never reserves trucks nor creates state.embarked', () => {
    const sim = new Simulation(world20((w) => { for (const u of w.units!) delete (u as { passengers?: number }).passengers; }));
    placeStructure(ctxOf(sim), 'player', 'factory', 4, 4, true);
    sim.run(5);
    expect(sim.state.embarked).toBeUndefined();
    expect(byDef(sim, 'truck').every((t) => t.carrying === undefined)).toBe(true);
    const s = byDef(sim, 'sapper');
    expect(s).toHaveLength(0);
  });

  it('new reasons are localised', () => {
    for (const r of ['not a transport', 'transport full', 'only foot units can board', 'nobody aboard']) {
      expect(isKnownReason(r)).toBe(true);
      expect(localizeReason(r, 'ru')).not.toBe(r);
    }
  });
});

import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Entity, GameEvent } from '../src/core/types';
import { removeEntity } from '../src/core/economy';
import { quietWorld, ctxOf, runUntil } from './helpers/sim-helpers';

/*
 * Tiny map (16x10), road along row 5. Player zone x<8, enemy zone x>=8.
 *     0123456789012345
 *  2  ....#.....~~....
 *  5  ================
 *  7  ......##........
 */

interface Opts {
  structures?: { defId: string; side: 'player' | 'enemy'; x: number; y: number }[];
  truckUnit?: string;
  truckCount?: number;
  storage?: number;
  money?: number;
  mod?: (w: WorldInput) => void;
}

function logiWorld(o: Opts = {}) {
  return quietWorld((w) => {
    w.rules = { ...w.rules, startMoney: { player: o.money ?? 500, enemy: 0 } };
    w.ammoTypes = [{ id: 'bullet', name: 'Bullet', damage: 10, cost: 1 }];
    w.units!.push(
      { id: 'truck', name: 'Truck', cost: 0, hp: 10, armorClass: 'light', detectionRange: 0,
        movement: 'road', speed: 4, behavior: 'supply', cargo: 40 },
      { id: 'heli', name: 'Heli', cost: 0, hp: 10, armorClass: 'light', detectionRange: 0,
        movement: 'air', speed: 4, behavior: 'supply', cargo: 40 },
    );
    w.buildings!.push(
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 200, hp: 100, armorClass: 'light',
        detectionRange: 0, w: 2, h: 2, productionRate: 10, produces: ['bullet'], storage: o.storage ?? 100,
        truckUnit: o.truckUnit ?? 'truck', truckCount: o.truckCount ?? 1, truckRebuildTime: 5 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 100, hp: 100, armorClass: 'light',
        detectionRange: 0, w: 2, h: 2, storage: 100 },
    );
    w.map!.structures!.push(...(o.structures ?? []));
    o.mod?.(w);
  });
}

function byDef(sim: Simulation, defId: string, side: 'player' | 'enemy' = 'player'): Entity[] {
  return Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
}
function one(sim: Simulation, defId: string, side: 'player' | 'enemy' = 'player'): Entity {
  const [e] = byDef(sim, defId, side);
  if (!e) throw new Error(`no ${defId}`);
  return e;
}
const deliveredTo = (ev: GameEvent[], id: number) =>
  ev.filter((e): e is Extract<GameEvent, { type: 'delivered' }> => e.type === 'delivered' && e.toId === id);

describe('factory production', () => {
  it('produces rounds and pays for them', () => {
    const sim = new Simulation(logiWorld({ truckCount: 0, structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }] }));
    sim.run(2);
    const f = one(sim, 'factory');
    expect(f.ammo.bullet).toBe(20);
    expect(sim.state.sides.player.money).toBeCloseTo(480);
  });

  it('stops producing when money runs out (never negative)', () => {
    const sim = new Simulation(logiWorld({ truckCount: 0, money: 5, structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }] }));
    sim.run(5);
    expect(one(sim, 'factory').ammo.bullet).toBe(5);
    expect(sim.state.sides.player.money).toBeGreaterThanOrEqual(0);
    expect(sim.state.sides.player.money).toBeCloseTo(0);
  });

  it('is capped by storage', () => {
    const sim = new Simulation(logiWorld({ truckCount: 0, storage: 15, structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }] }));
    sim.run(5);
    expect(one(sim, 'factory').ammo.bullet).toBe(15);
    expect(sim.state.sides.player.money).toBeCloseTo(485);
  });

  it('production rate upgrades apply', () => {
    const sim = new Simulation(logiWorld({
      truckCount: 0, structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }],
      mod: (w) => {
        w.upgrades = [{ id: 'fast', name: 'Fast', cost: 0, scope: 'global', appliesTo: { kind: 'building', ids: ['factory'] },
          effects: [{ type: 'stat', stat: 'productionRate', op: 'mul', value: 2 }] }];
      },
    }));
    sim.state.sides.player.researched.push('fast');
    sim.run(1);
    expect(one(sim, 'factory').ammo.bullet).toBe(20);
  });
});

describe('trucks', () => {
  it('spawns the truck on the road next to the factory and rebuilds it after death', () => {
    const sim = new Simulation(logiWorld({ structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }] }));
    sim.step();
    const f = one(sim, 'factory');
    expect(f.trucks).toHaveLength(1);
    const t = sim.state.entities[f.trucks![0]];
    expect(t.defId).toBe('truck');
    expect(Math.floor(t.y)).toBe(5); // road row
    expect(t.homeId).toBe(f.id);

    removeEntity(ctxOf(sim), t.id);
    expect(f.trucks).toHaveLength(0);
    sim.run(4.8);
    expect(byDef(sim, 'truck')).toHaveLength(0);
    sim.run(0.4);
    expect(byDef(sim, 'truck')).toHaveLength(1);
    expect(f.trucks).toHaveLength(1);
  });

  it('spawns trucks when a built factory completes', () => {
    const sim = new Simulation(logiWorld());
    sim.enqueue({ type: 'build', side: 'player', defId: 'factory', x: 2, y: 6 });
    sim.run(1);
    expect(byDef(sim, 'truck')).toHaveLength(0);
    sim.run(5); // default buildTime 5
    expect(byDef(sim, 'truck')).toHaveLength(1);
  });

  it('delivers to a low-ammo tower near the road', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }, { defId: 'mg', side: 'player', x: 6, y: 3 }],
    }));
    const tower = one(sim, 'mg');
    tower.ammo = { bullet: 5 };
    one(sim, 'factory').ammo = { bullet: 100 };
    const ev = runUntil(sim, 20, (e) => deliveredTo(e, tower.id).length > 0);
    const d = deliveredTo(ev, tower.id);
    expect(d).toHaveLength(1);
    expect(d[0].rounds).toBe(40); // full cargo fits (free capacity 45)
    expect(tower.ammo.bullet).toBe(45);
    // truck goes home and is idle there again eventually
    sim.run(10);
    const t = one(sim, 'truck');
    expect(t.state).toBe('idle');
  });

  it('does not serve a tower farther than SUPPLY_RADIUS from any road; an air supply unit does', () => {
    const structures = [{ defId: 'factory', side: 'player' as const, x: 2, y: 6 }, { defId: 'mg', side: 'player' as const, x: 3, y: 9 }];
    const road = new Simulation(logiWorld({ structures }));
    one(road, 'mg').ammo = { bullet: 5 };
    one(road, 'factory').ammo = { bullet: 100 };
    const ev = road.run(20);
    expect(deliveredTo(ev, one(road, 'mg').id)).toHaveLength(0);
    expect(one(road, 'mg').ammo.bullet).toBe(5);

    const air = new Simulation(logiWorld({ structures, truckUnit: 'heli' }));
    one(air, 'mg').ammo = { bullet: 5 };
    one(air, 'factory').ammo = { bullet: 100 };
    const ev2 = air.run(20);
    expect(deliveredTo(ev2, one(air, 'mg').id).length).toBeGreaterThan(0);
    expect(one(air, 'mg').ammo.bullet).toBeGreaterThan(5);
  });

  it('truck killed en route: no ammo arrives, replacement comes after the rebuild time', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'player', x: 0, y: 6 }, { defId: 'mg', side: 'player', x: 7, y: 3 }],
    }));
    const tower = one(sim, 'mg');
    const f = one(sim, 'factory');
    tower.ammo = { bullet: 5 };
    f.ammo = { bullet: 100 };
    runUntil(sim, 5, () => byDef(sim, 'truck')[0]?.state === 'delivering');
    const truck = one(sim, 'truck');
    expect(truck.state).toBe('delivering');
    expect(truck.ammo.bullet).toBe(40);
    expect(f.ammo.bullet).toBe(60);
    removeEntity(ctxOf(sim), truck.id); // cargo is lost with it

    const ev = sim.run(4.5);
    expect(deliveredTo(ev, tower.id)).toHaveLength(0);
    expect(tower.ammo.bullet).toBe(5);
    expect(byDef(sim, 'truck')).toHaveLength(0);

    const ev2 = runUntil(sim, 15, (e) => deliveredTo(e, tower.id).length > 0);
    expect(byDef(sim, 'truck')).toHaveLength(1);
    expect(deliveredTo(ev2, tower.id)).toHaveLength(1);
    expect(tower.ammo.bullet).toBe(45);
  });

  it('pushes factory surplus to an emptier depot', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'player', x: 0, y: 6 }, { defId: 'depot', side: 'player', x: 6, y: 2 }],
    }));
    const f = one(sim, 'factory');
    const depot = one(sim, 'depot');
    f.producing = null;
    f.ammo = { bullet: 90 };
    const ev = runUntil(sim, 20, (e) => deliveredTo(e, depot.id).length > 0);
    expect(deliveredTo(ev, depot.id)).toHaveLength(1);
    expect(depot.ammo.bullet).toBe(40);
    expect(f.ammo.bullet).toBe(50);
    // below 75% now: no further push
    const ev2 = sim.run(20);
    expect(deliveredTo(ev2, depot.id)).toHaveLength(0);
  });

  it('loads at a depot closer to the consumer than the factory', () => {
    const sim = new Simulation(logiWorld({
      structures: [
        { defId: 'factory', side: 'player', x: 0, y: 6 },
        { defId: 'depot', side: 'player', x: 6, y: 2 },
        { defId: 'mg', side: 'player', x: 6, y: 6 },
      ],
    }));
    const f = one(sim, 'factory');
    f.producing = null;
    f.ammo = { bullet: 10 };
    one(sim, 'depot').ammo = { bullet: 50 };
    const tower = one(sim, 'mg');
    tower.ammo = { bullet: 5 };
    runUntil(sim, 20, (e) => deliveredTo(e, tower.id).length > 0);
    expect(tower.ammo.bullet).toBe(45);
    expect(one(sim, 'depot').ammo.bullet).toBe(10);
    expect(f.ammo.bullet).toBe(10);
  });

  it('enemy factories supply enemy towers (symmetry)', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'enemy', x: 10, y: 6 }, { defId: 'mg', side: 'enemy', x: 12, y: 3 }],
    }));
    const tower = one(sim, 'mg', 'enemy');
    tower.ammo = { bullet: 5 };
    one(sim, 'factory', 'enemy').ammo = { bullet: 100 };
    const ev = runUntil(sim, 20, (e) => deliveredTo(e, tower.id).length > 0);
    expect(deliveredTo(ev, tower.id)).toHaveLength(1);
    expect(one(sim, 'truck', 'enemy').side).toBe('enemy');
    expect(tower.ammo.bullet).toBe(45);
  });

  it('supplies a moving unit that carries ammo', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }],
      mod: (w) => {
        w.units!.push({ id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 4,
          weapons: ['rifle'], ammoCapacity: 20, movement: 'road', speed: 0.3 });
      },
    }));
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', spawnId: 'p1' });
    sim.step();
    const tank = one(sim, 'tank');
    tank.ammo = { bullet: 2 };
    one(sim, 'factory').ammo = { bullet: 100 };
    const ev = runUntil(sim, 20, (e) => deliveredTo(e, tank.id).length > 0);
    expect(deliveredTo(ev, tank.id)).toHaveLength(1);
    expect(tank.ammo.bullet).toBe(20);
    // leftover cargo goes back to storage
    sim.run(10);
    expect(one(sim, 'factory').ammo.bullet).toBeGreaterThanOrEqual(100 - 18);
  });

  it('supply units are valid combat targets', () => {
    const sim = new Simulation(logiWorld({
      structures: [{ defId: 'factory', side: 'player', x: 2, y: 6 }, { defId: 'mg', side: 'enemy', x: 8, y: 4 }],
    }));
    sim.step();
    const truck = one(sim, 'truck');
    truck.x = 7.5; truck.y = 5.5; // next to the enemy tower
    const ev = sim.run(3);
    expect(ev.some((e) => e.type === 'shot' && e.sourceId === one(sim, 'mg', 'enemy').id)).toBe(true);
  });
});

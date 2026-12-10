/**
 * Phase 8a: fuel, retreat / rearm, launch buildings, squads (src/core/sustain.ts + hooks).
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { validateWorld } from '../src/core/validate';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';
import { tinyWorldInput } from './helpers/tiny-world';

/** Tiny world + fuel / shells, a tank, a jet (launched from an airfield), trucks, factory, depot, airfield. */
function addSustainDefs(w: WorldInput): void {
  w.ammoTypes.push(
    { id: 'shell', name: 'Shell', damage: 5 },
    { id: 'fuel', name: 'Fuel', damage: 0 },
  );
  w.weapons.push({
    id: 'cannon', name: 'Cannon', range: 3, reloadTime: 0.5, accuracy: 0.9, ammoTypes: ['shell'], targets: ['ground'],
  });
  w.units.push(
    { id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['cannon'],
      ammoCapacity: 10, movement: 'road', speed: 1, bounty: 20, fuel: 20, fuelUse: 1 },
    { id: 'jet', name: 'Jet', cost: 80, hp: 50, armorClass: 'light', detectionRange: 3, weapons: ['cannon'],
      ammoCapacity: 10, movement: 'air', speed: 2, bounty: 30, fuel: 30, fuelUse: 1, requiresBuilding: 'airfield' },
    { id: 'truck', name: 'Truck', cost: 0, hp: 30, armorClass: 'light', detectionRange: 0,
      movement: 'road', speed: 3, behavior: 'supply', cargo: 50 },
  );
  w.buildings.push(
    { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, produces: ['shell', 'fuel'], storage: 200, truckUnit: 'truck', truckCount: 1 },
    { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, storage: 200, rearmRate: 20 },
    { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 2, h: 2, storage: 100, rearmRate: 20 },
  );
}

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    addSustainDefs(w);
    mod(w);
  });
}

const fuelOn = (w: WorldInput) => { w.rules!.fuel = { enabled: true, ammoType: 'fuel' }; };
const retreatOff = (w: WorldInput) => { w.rules!.retreat = { enabled: false }; };
const rounds = (e: Entity) => Object.values(e.ammo).reduce((a, b) => a + b, 0);
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);

describe('fuel', () => {
  it('is only tracked when rules.fuel is on', () => {
    const off = new Simulation(world());
    expect(spawnUnit(ctxOf(off), 'player', 'tank', { x: 2.5, y: 5.5 }).fuel).toBeUndefined();
    const on = new Simulation(world(fuelOn));
    expect(spawnUnit(ctxOf(on), 'player', 'tank', { x: 2.5, y: 5.5 }).fuel).toBe(20);
    expect(spawnUnit(ctxOf(on), 'player', 'truck', { x: 2.5, y: 5.5 }).fuel).toBeUndefined();
  });

  it('burns fuelUse per tile actually moved', () => {
    const sim = new Simulation(world((w) => { fuelOn(w); retreatOff(w); }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 2.5, y: 5.5 });
    sim.run(3);
    const moved = t.x - 2.5;
    expect(moved).toBeGreaterThan(2.5);
    expect(t.fuel).toBeCloseTo(20 - moved, 6);
  });

  it('a ground unit out of fuel stops (one outOfFuel event) until a truck refuels it', () => {
    const sim = new Simulation(world((w) => { fuelOn(w); retreatOff(w); }));
    const ctx = ctxOf(sim);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 2.5, y: 5.5 });
    t.fuel = 3;
    const ev = sim.run(6);
    expect(t.fuel).toBe(0);
    expect(t.x).toBeCloseTo(5.5, 6);
    expect(ofType(ev, 'outOfFuel')).toEqual([{ type: 'outOfFuel', entityId: t.id }]);
    expect(ofType(sim.run(3), 'outOfFuel')).toEqual([]);
    expect(t.x).toBeCloseTo(5.5, 6);

    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    sim.defs.buildings.get(f.defId)!.productionRate = 0; // production off (null = automatic since 9a)
    f.ammo = { fuel: 100 };
    const ev2 = runUntil(sim, 20, (e) => e.some((x) => x.type === 'delivered'));
    const d = ofType(ev2, 'delivered');
    expect(d).toHaveLength(1);
    expect(d[0].toId).toBe(t.id);
    expect(t.fuel).toBeGreaterThan(10);
    expect(t.ammo.fuel).toBeUndefined(); // fuel goes into the tank, not the ammo store
    const x = t.x;
    sim.run(1);
    expect(t.x).toBeGreaterThan(x);
  });

  it('air units crash when the tank runs dry (no bounty)', () => {
    const sim = new Simulation(world((w) => { fuelOn(w); retreatOff(w); }));
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 2.5, y: 2.5 });
    j.fuel = 2;
    const money = sim.state.sides.enemy.money;
    const ev = sim.run(3);
    const d = ofType(ev, 'destroyed');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ entityId: j.id, cause: 'fuel' });
    expect(sim.state.entities[j.id]).toBeUndefined();
    expect(sim.state.sides.enemy.money).toBe(money);
  });

  it('a unit low on fuel retreats and refuels at a depot', () => {
    const sim = new Simulation(world(fuelOn));
    const ctx = ctxOf(sim);
    const dep = placeStructure(ctx, 'player', 'depot', 4, 6, true);
    dep.ammo = { fuel: 100 };
    const t = spawnUnit(ctx, 'player', 'tank', { x: 9.5, y: 5.5 });
    t.fuel = 6;
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'retreat')[0]).toEqual({ type: 'retreat', entityId: t.id, reason: 'fuel' });
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    expect(t.fuel!).toBeGreaterThanOrEqual(18 - 1e-6);
    expect(t.state).toBe('moving');
    expect(t.retreatReason).toBeUndefined();
  });
});

describe('retreat and rearm', () => {
  it('a dry unit retreats to the nearest depot, rearms there and returns to battle', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const dep = placeStructure(ctx, 'player', 'depot', 4, 6, true);
    dep.ammo = { shell: 100 };
    const t = spawnUnit(ctx, 'player', 'tank', { x: 10.5, y: 5.5 });
    t.ammo = {};
    let ev = sim.run(0.1);
    expect(ofType(ev, 'retreat')).toEqual([{ type: 'retreat', entityId: t.id, reason: 'ammo' }]);
    expect(t.state).toBe('retreating');
    expect(t.rearmAtId).toBe(dep.id);
    ev = runUntil(sim, 30, () => t.state === 'rearming');
    expect(t.state).toBe('rearming');
    expect(t.x).toBeLessThan(8.5);
    ev = runUntil(sim, 10, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'rearmed')).toEqual([{ type: 'rearmed', entityId: t.id }]);
    expect(rounds(t)).toBeGreaterThanOrEqual(9 - 1e-6);
    expect(rounds(dep)).toBeCloseTo(100 - rounds(t), 6);
    expect(t.state).toBe('moving');
    const x = t.x;
    sim.run(1);
    expect(t.x).toBeGreaterThan(x); // back toward the enemy
  });

  it('retreats to its HQ when there is no factory / depot', () => {
    const sim = new Simulation(world());
    const hq = Object.values(sim.state.entities).find((e) => e.defId === 'hq' && e.side === 'player')!;
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 10.5, y: 5.5 });
    t.ammo = {};
    sim.run(0.1);
    expect(t.rearmAtId).toBe(hq.id);
    runUntil(sim, 20, () => t.state === 'rearming');
    expect(t.state).toBe('rearming');
  });

  it('air units return to the airfield and rearm from its storage', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const af = placeStructure(ctx, 'player', 'airfield', 2, 0, true);
    af.ammo = { shell: 50 };
    const j = spawnUnit(ctx, 'player', 'jet', { x: 12.5, y: 2.5 });
    j.ammo = {};
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'retreat')[0]).toMatchObject({ entityId: j.id, reason: 'ammo' });
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    expect(rounds(j)).toBeGreaterThanOrEqual(9 - 1e-6);
    expect(af.ammo.shell).toBeCloseTo(50 - rounds(j), 6);
  });

  it('with no base, the unit leaves the map at an own spawn point (no bounty)', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const j = spawnUnit(ctx, 'enemy', 'jet', { x: 6.5, y: 2.5 }); // enemy has no airfield
    j.ammo = {};
    const money = sim.state.sides.player.money;
    const ev = runUntil(sim, 20, (e) => e.some((x) => x.type === 'departed'));
    expect(ofType(ev, 'retreat')).toHaveLength(1);
    expect(j.rearmAtId).toBeNull();
    expect(ofType(ev, 'departed')).toEqual([{ type: 'departed', entityId: j.id, defId: 'jet', side: 'enemy' }]);
    expect(sim.state.entities[j.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(money);
    expect(ofType(ev, 'destroyed')).toEqual([]);
  });

  it('13d: dry at a base after maxWait → keeps waiting (no leaving the map while the side has a base)', () => {
    const sim = new Simulation(world((w) => { w.rules!.retreat = { maxWait: 2 }; }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 5.5 });
    t.ammo = {};
    runUntil(sim, 20, () => t.state === 'rearming');
    expect(t.state).toBe('rearming'); // at the HQ, which has no storage and no trucks
    let ev = sim.run(1.5);
    expect(t.state).toBe('rearming');
    expect(t.rearmIdle!).toBeGreaterThan(1);
    ev = runUntil(sim, 10, (e) => e.some((x) => x.type === 'departed'));
    expect(ofType(ev, 'departed')).toHaveLength(0);
    expect(sim.state.entities[t.id]).toBe(t);
    expect(t.state).toBe('rearming');
  });

  it('gives up after maxWait with some ammo left → back to battle without bouncing', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.retreat = { maxWait: 2 };
      w.units.find((u) => u.id === 'tank')!.retreatAmmo = 0.5;
    }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 5.5 });
    t.ammo = { shell: 3 };
    runUntil(sim, 20, () => t.state === 'rearming');
    const ev = sim.run(3);
    expect(t.state).toBe('moving');
    expect(t.retreatReason).toBe('ammo'); // suppressed trigger
    const ev2 = sim.run(3);
    expect(ofType([...ev, ...ev2], 'retreat')).toEqual([]);
    expect(t.state).toBe('moving');
  });

  it('an aircraft short of fuel at an airfield with no fuel (and no truck) stays grounded after maxWait', () => {
    const sim = new Simulation(world((w) => { fuelOn(w); w.rules!.retreat = { maxWait: 2 }; }));
    const ctx = ctxOf(sim);
    const af = placeStructure(ctx, 'player', 'airfield', 2, 0, true);
    af.ammo = {}; // nothing to hand over; the player has no factory → no truck
    const j = spawnUnit(ctx, 'player', 'jet', { x: 9.5, y: 1.5 });
    j.ammo = { shell: 10 }; // full of ammo: the "has ammo → back to battle" give-up branch would apply
    j.fuel = 7; // retreatFuel 0.25 × 30 = 7.5
    const ev = runUntil(sim, 20, () => j.state === 'rearming');
    expect(ofType(ev, 'retreat')[0]).toMatchObject({ entityId: j.id, reason: 'fuel' });
    expect(j.state).toBe('rearming');
    const fuel = j.fuel!;
    const ev2 = sim.run(10); // well past maxWait
    expect(sim.state.entities[j.id]).toBe(j);
    expect(j.state).toBe('rearming');
    expect(j.rearmAtId).toBe(af.id);
    expect(j.rearmIdle!).toBeGreaterThanOrEqual(2 - 1e-6);
    expect(j.fuel).toBe(fuel); // grounded: burns nothing
    expect(ofType(ev2, 'destroyed')).toEqual([]);
    expect(ofType(ev2, 'departed')).toEqual([]);
    // fuel arriving later lets it rearm and take off
    af.ammo = { fuel: 100 };
    const ev3 = runUntil(sim, 10, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev3, 'rearmed')).toHaveLength(1);
    expect(j.fuel!).toBeGreaterThanOrEqual(0.9 * 30 - 1e-6);
  });

  it('retreats on low hp, heals at the base and returns', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.retreat = { baseRepairRate: 0.25 };
      w.units.find((u) => u.id === 'tank')!.retreatHp = 0.5;
    }));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'depot', 4, 6, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 10.5, y: 5.5 });
    t.hp = 30;
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'retreat')[0]).toMatchObject({ reason: 'hp' });
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    expect(t.hp).toBeGreaterThan(50);
    expect(t.state).toBe('moving');
  });

  it('nothing changes with rules.retreat off', () => {
    const sim = new Simulation(world(retreatOff));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 10.5, y: 5.5 });
    t.ammo = {};
    const ev = sim.run(2);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(t.state).not.toBe('retreating');
  });

  it('the base being lost sends the unit to the next one', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const near = placeStructure(ctx, 'player', 'depot', 6, 6, true);
    const far = placeStructure(ctx, 'player', 'depot', 3, 6, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 12.5, y: 5.5 });
    t.ammo = {};
    sim.run(0.1);
    expect(t.rearmAtId).toBe(near.id);
    sim.enqueue({ type: 'sell', side: 'player', entityId: near.id });
    sim.run(0.1);
    expect(t.rearmAtId).toBe(far.id);
    expect(t.state).toBe('retreating');
  });
});

describe('factory surplus to airfields', () => {
  it('pushes surplus to an airfield with storage', () => {
    const sim = new Simulation(world(fuelOn)); // 13d: an airfield takes only its aircraft's types + fuel (rules.fuel)
    const ctx = ctxOf(sim);
    const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
    sim.defs.buildings.get(f.defId)!.productionRate = 0; // production off (null = automatic since 9a)
    f.ammo = { fuel: 190 };
    const af = placeStructure(ctx, 'player', 'airfield', 5, 6, true);
    const ev = runUntil(sim, 20, (e) => e.some((x) => x.type === 'delivered'));
    expect(ofType(ev, 'delivered')[0]).toMatchObject({ toId: af.id, rounds: 50 });
    expect(af.ammo.fuel).toBe(50);
  });
});

describe('launch buildings (requiresBuilding)', () => {
  it('launches from an own completed building, rejects otherwise', () => {
    const sim = new Simulation(world((w) => { w.rules!.startMoney = { player: 1000, enemy: 0 }; }));
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'jet' });
    let ev = sim.step();
    expect(ofType(ev, 'commandRejected')[0].reason).toMatch(/requires Airfield/);
    const ctx = ctxOf(sim);
    const a1 = placeStructure(ctx, 'player', 'airfield', 2, 0, true);
    const a2 = placeStructure(ctx, 'player', 'airfield', 5, 7, true);
    const building = placeStructure(ctx, 'player', 'airfield', 2, 7, false);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'jet' });
    ev = sim.step();
    const id1 = ofType(ev, 'spawned')[0].entityId;
    const near = (id: number, b: Entity) => Math.hypot(sim.state.entities[id].x - b.x, sim.state.entities[id].y - b.y);
    expect(near(id1, a1)).toBeLessThanOrEqual(0.1 + 1e-9); // launched at the centre, then one tick of flight
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'jet', fromId: a2.id });
    ev = sim.step();
    const id2 = ofType(ev, 'spawned')[0].entityId;
    expect(near(id2, a2)).toBeLessThanOrEqual(0.1 + 1e-9);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'jet', fromId: building.id });
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'jet', fromId: a1.id });
    ev = sim.step();
    expect(ofType(ev, 'commandRejected').map((r) => r.reason)).toEqual(['invalid launch building', 'invalid launch building']);
    expect(sim.state.sides.player.money).toBe(1000 - 160);
    // ordinary units still need a spawn point
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank' });
    expect(ofType(sim.step(), 'commandRejected')[0].reason).toBe('unknown spawn');
  });

  it('waves ignore requiresBuilding', () => {
    const sim = new Simulation(world((w) => {
      w.waves = [{ at: 0, side: 'enemy', spawnId: 'e1', groups: [{ unitId: 'jet', count: 1 }] }];
    }));
    const ev = sim.run(0.1);
    expect(ofType(ev, 'spawned')).toHaveLength(1);
  });

  it('validation: requiresBuilding must name a building', () => {
    const w = tinyWorldInput();
    addSustainDefs(w);
    w.units.find((u) => u.id === 'jet')!.requiresBuilding = 'tank';
    expect(validateWorld(w).errors).toEqual(["units[5].requiresBuilding: 'tank' is not a building (it is in units)".replace('[5]', `[${w.units.findIndex((u) => u.id === 'jet')}]`)]);
  });

  it('validation: fuel needs an ammo type produced by a factory', () => {
    const w = tinyWorldInput();
    addSustainDefs(w);
    w.rules = { fuel: { enabled: true } };
    expect(validateWorld(w).errors).toEqual(['rules.fuel.ammoType: required when rules.fuel.enabled is on']);
    w.rules = { fuel: { enabled: true, ammoType: 'bullet' } };
    expect(validateWorld(w).errors).toEqual(["rules.fuel.ammoType: no factory produces 'bullet'"]);
    w.rules = { fuel: { enabled: true, ammoType: 'fuel' } };
    expect(validateWorld(w).errors).toEqual([]);
  });
});

describe('squads (rally points)', () => {
  const squadWorld = (maxHolding = 2) => world((w) => {
    w.rules!.squads = { enabled: true, maxHolding };
    w.rules!.startMoney = { player: 1000, enemy: 0 };
  });

  it('commands are rejected while squads are off', () => {
    const sim = new Simulation(world());
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 5, y: 5 } });
    sim.enqueue({ type: 'releaseSquad', side: 'player' });
    const r = ofType(sim.step(), 'commandRejected');
    expect(r.map((x) => x.reason)).toEqual(['squads are disabled', 'squads are disabled']);
    expect(sim.state.sides.player.rally).toBeUndefined();
  });

  it('units gather at the rally point up to maxHolding, release sends them in', () => {
    const sim = new Simulation(squadWorld(2));
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 5.5, y: 5.5 } });
    for (let i = 0; i < 3; i++) sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'soldier', spawnId: 'p1' });
    const ids = ofType(sim.step(), 'spawned').map((e) => e.entityId);
    const us = ids.map((id) => sim.state.entities[id]);
    expect(us.map((u) => u.state)).toEqual(['holding', 'holding', 'moving']);
    sim.run(10);
    expect(us[0].state).toBe('holding');
    expect(us[0].x).toBeCloseTo(5.5, 6);
    expect(us[1].x).toBeCloseTo(5.5, 6);
    expect(us[2].x).toBeGreaterThan(8); // marched on
    sim.enqueue({ type: 'releaseSquad', side: 'player' });
    sim.run(2);
    expect(us[0].state).not.toBe('holding');
    expect(us[0].x).toBeGreaterThan(6.5);
  });

  it('a new rally point redirects holding units; out-of-map points are rejected', () => {
    const sim = new Simulation(squadWorld());
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 5.5, y: 5.5 } });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'soldier', spawnId: 'p1' });
    const id = ofType(sim.step(), 'spawned')[0].entityId;
    sim.run(6);
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 2.5, y: 5.5 } });
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 99, y: 5 } });
    expect(ofType(sim.step(), 'commandRejected')[0].reason).toBe('point is outside the map');
    sim.run(5);
    expect(sim.state.entities[id].x).toBeCloseTo(2.5, 6);
  });
});

describe('outcome and saves', () => {
  it('retreating enemy units do not block the waves-cleared win', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.winOnWavesCleared = true;
      w.units.push({ ...structuredClone(w.units.find((u) => u.id === 'tank')!), id: 'coward', retreatHp: 1 });
      w.waves = [{ at: 0.5, side: 'enemy', spawnId: 'e1', groups: [{ unitId: 'coward', count: 1 }] }];
    }));
    const ev = sim.run(2);
    expect(ofType(ev, 'retreat')).toHaveLength(1);
    expect(sim.state.outcome).toBe('won');
  });

  it('save / load mid-retreat continues identically', () => {
    const w = world((x) => {
      fuelOn(x);
      x.rules!.retreat = { baseRepairRate: 0.1 };
      x.units.find((u) => u.id === 'tank')!.retreatHp = 0.5;
      x.rules!.squads = { enabled: true };
    });
    const a = new Simulation(w, 5);
    const ctx = ctxOf(a);
    const dep = placeStructure(ctx, 'player', 'depot', 4, 6, true);
    dep.ammo = { shell: 30, fuel: 30 };
    const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
    f.ammo = { shell: 50, fuel: 50 };
    const t1 = spawnUnit(ctx, 'player', 'tank', { x: 10.5, y: 5.5 });
    t1.ammo = {};
    const t2 = spawnUnit(ctx, 'player', 'tank', { x: 12.5, y: 5.5 });
    t2.hp = 20;
    t2.fuel = 8;
    a.state.sides.player.rally = { x: 6.5, y: 5.5 };
    a.run(2);
    expect(t1.state).toBe('retreating');
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(w, saved);
    const evA = a.run(30);
    const evB = b.run(30);
    expect(evA.some((e) => e.type === 'rearmed')).toBe(true);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

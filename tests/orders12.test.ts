/**
 * Phase 12b / 12c.1: move / attack-move / hold / resupply orders, spawnUnit.hold, the command queue,
 * supplyBlocked, reserves topped up to full, auto production of used types, stranded retreats.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { outOfBattle } from '../src/core/sustain';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';

function addDefs(w: WorldInput): void {
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 5 }, { id: 'fuel', name: 'Fuel', damage: 0 });
  w.weapons.push({ id: 'cannon', name: 'Cannon', range: 3, reloadTime: 0.5, accuracy: 0.9, ammoTypes: ['shell'], targets: ['ground'] });
  w.towers.push({ id: 'wall', name: 'Wall', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 0 });
  w.units.push(
    { id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['cannon'],
      ammoCapacity: 10, movement: 'ground', speed: 1, fuel: 20, fuelUse: 1, abilities: ['entrench'] },
    { id: 'itank', name: 'Inf tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['cannon'],
      infiniteAmmo: true, movement: 'ground', speed: 1 },
    { id: 'truck', name: 'Truck', cost: 0, hp: 30, armorClass: 'light', detectionRange: 0,
      movement: 'ground', speed: 3, behavior: 'supply', cargo: 50 },
  );
  w.buildings.push(
    { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, produces: ['shell', 'fuel'], productionRate: 0, storage: 200, rearmRate: 20 },
    { id: 'tfactory', name: 'Truck factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, produces: ['shell', 'fuel', 'bullet'], productionRate: 0, storage: 300, truckUnit: 'truck', truckCount: 1 },
    { id: 'mfactory', name: 'Mixed factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, produces: ['shell', 'fuel', 'bullet'], productionRate: 10, storage: 90 },
  );
}

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => { addDefs(w); w.rules!.startMoney = { player: 0, enemy: 0 }; mod(w); });
}

const fuelOn = (w: WorldInput) => { w.rules!.fuel = { enabled: true, ammoType: 'fuel' }; };
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const order = (sim: Simulation, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: o });
const rounds = (e: Entity) => Object.values(e.ammo).reduce((a, b) => a + b, 0);
const byDef = (sim: Simulation, id: string) => Object.values(sim.state.entities).filter((e) => e.defId === id);

describe('move / attack-move / hold', () => {
  // An enemy wall (no weapons) at tile (8, 9) next to the lane y = 8.5.
  const lane = () => world((w) => { w.map.structures!.push({ defId: 'wall', side: 'enemy', x: 8, y: 9 }); });

  it('plain move does not stop for enemies, fires at what is in range, then holds at the spot', () => {
    const sim = new Simulation(lane());
    const t = spawnUnit(ctxOf(sim), 'player', 'itank', { x: 2.5, y: 8.5 });
    order(sim, [t.id], { type: 'move', x: 12.5, y: 8.5, attack: false });
    const ev = sim.run(11);
    expect(t.x).toBeCloseTo(12.5, 6);
    expect(t.y).toBeCloseTo(8.5, 6);
    expect(t.order).toMatchObject({ type: 'move', arrived: true });
    expect(t.state).toBe('idle');
    expect(ofType(ev, 'shot').some((s) => s.sourceId === t.id)).toBe(true);
    sim.run(5); // holds: does not march on to the enemy HQ
    expect(t.x).toBeCloseTo(12.5, 6);
    expect(t.y).toBeCloseTo(8.5, 6);
  });

  it('attack-move stops to fight the enemies it meets', () => {
    const sim = new Simulation(lane());
    const t = spawnUnit(ctxOf(sim), 'player', 'itank', { x: 2.5, y: 8.5 });
    order(sim, [t.id], { type: 'move', x: 12.5, y: 8.5, attack: true });
    sim.run(11);
    expect(t.state).toBe('engaging');
    expect(t.x).toBeLessThan(6);
    expect(t.x).toBeGreaterThan(5.5);
    expect(t.order).toMatchObject({ type: 'move', arrived: false });
  });

  it('hold: stays where it stands instead of marching to the enemy HQ', () => {
    const sim = new Simulation(world());
    const t = spawnUnit(ctxOf(sim), 'player', 'itank', { x: 3.5, y: 8.5 });
    order(sim, [t.id], { type: 'hold' });
    sim.run(5);
    expect(t.order).toEqual({ type: 'hold', x: 3.5, y: 8.5 });
    expect(t.x).toBe(3.5);
    expect(t.state).toBe('idle');
  });

  it('rejects a point off the map and units retreating for fuel (13d: other retreats are called off)', () => {
    const sim = new Simulation(world(fuelOn));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 3.5, y: 8.5 });
    order(sim, [t.id], { type: 'move', x: 99, y: 3, attack: false });
    expect(ofType(sim.step(), 'commandRejected')[0]?.reason).toBe('point is outside the map');
    t.fuel = 1; // low fuel → retreats for fuel
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.retreatReason).toBe('fuel');
    // 19a: a move calls a fuel retreat off too; only a retreating unit with an empty tank is refused ('out of fuel')
    t.fuel = 0;
    order(sim, [t.id], { type: 'move', x: 5.5, y: 8.5, attack: false });
    expect(ofType(sim.step(), 'commandRejected')[0]?.reason).toBe('out of fuel');
    // 18a: an explicit hold is taken even by a fuel retreat — it stays and waits for trucks
    order(sim, [t.id], { type: 'hold' });
    expect(ofType(sim.step(), 'commandRejected')).toEqual([]);
    expect(t.state).toBe('idle');
    expect(t.order).toMatchObject({ type: 'hold' });
  });

  it('spawnUnit.hold: the new unit holds where it appears', () => {
    const sim = new Simulation(world((w) => { w.rules!.startMoney = { player: 500, enemy: 0 }; }));
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'itank', spawnId: 'p1', hold: true });
    sim.run(3);
    const [t] = byDef(sim, 'itank');
    expect(t.order).toEqual({ type: 'hold', x: 0.5, y: 5.5, system: true }); // 18a: a game-issued hold
    expect(t.x).toBe(0.5);
    expect(t.y).toBe(5.5);
  });
});

describe('resupply order', () => {
  const base = (mod: (w: WorldInput) => void = () => {}) => world((w) => {
    fuelOn(w);
    w.map.structures!.push({ defId: 'factory', side: 'player', x: 1, y: 8 });
    mod(w);
  });
  const stock = (sim: Simulation) => { byDef(sim, 'factory')[0].ammo = { shell: 100, fuel: 100 }; };

  it('goes to the base, refills to 100 %, then comes back to its hold spot', () => {
    const sim = new Simulation(base());
    stock(sim);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 8.5 });
    t.ammo = { shell: 3 };
    t.fuel = 10;
    order(sim, [t.id], { type: 'hold' });
    sim.step();
    order(sim, [t.id], { type: 'resupply' });
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.retreatReason).toBe('order');
    const ev = runUntil(sim, 20, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(rounds(t)).toBeCloseTo(10, 6); // full, not just resumeFraction
    expect(t.fuel).toBeCloseTo(20 - 0.05, 6); // full, minus the first tick back (movement runs after sustain)
    expect(t.retreatReason).toBeUndefined();
    sim.run(8);
    expect(t.order).toEqual({ type: 'hold', x: 8.5, y: 8.5 });
    expect(t.x).toBeCloseTo(8.5, 6);
    expect(t.y).toBeCloseTo(8.5, 6);
    expect(t.state).toBe('idle');
  });

  it('an order-less unit comes back to where it stood and holds there; no base → rejected', () => {
    const sim = new Simulation(base());
    stock(sim);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 8.5 });
    t.ammo = { shell: 4 };
    order(sim, [t.id], { type: 'resupply' });
    runUntil(sim, 20, (e) => e.some((x) => x.type === 'rearmed'));
    expect(rounds(t)).toBeCloseTo(10, 6);
    sim.run(8);
    expect(t.order).toMatchObject({ type: 'move', x: 8.5, y: 8.5, attack: true, arrived: true });
    expect(t.x).toBeCloseTo(8.5, 6);

    const none = new Simulation(world()); // only the HQ: still a base for ground units
    const u = spawnUnit(ctxOf(none), 'enemy', 'tank', { x: 8.5, y: 8.5 });
    none.state.entities = Object.fromEntries(Object.entries(none.state.entities).filter(([, e]) => e.kind === 'unit'));
    none.enqueue({ type: 'orderUnits', side: 'enemy', ids: [u.id], order: { type: 'resupply' } });
    expect(ofType(none.step(), 'commandRejected')[0]?.reason).toBe('cannot resupply');
  });

  it('works with rules.retreat off; a move order calls the trip off', () => {
    const sim = new Simulation(base((w) => { w.rules!.retreat = { enabled: false }; }));
    stock(sim);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 8.5 });
    t.ammo = { shell: 2 };
    order(sim, [t.id], { type: 'resupply' });
    sim.run(2);
    expect(t.state).toBe('retreating');
    expect(t.x).toBeLessThan(8);
    order(sim, [t.id], { type: 'move', x: 9.5, y: 8.5, attack: false });
    sim.step();
    expect(t.retreatReason).toBeUndefined();
    expect(t.state).toBe('moving');
  });
});

describe('command queue', () => {
  const build = (x: number, y = 0): Command => ({ type: 'build', side: 'player', defId: 'mg', x, y });
  const q = (sim: Simulation, cmd: Command) => sim.enqueue({ type: 'queue', side: 'player', cmd });

  it('waits for money, then runs in order, one per tick', () => {
    const sim = new Simulation(world());
    q(sim, build(5));
    q(sim, build(6));
    sim.run(1);
    expect(sim.state.sides.player.queue).toHaveLength(2);
    expect(byDef(sim, 'mg')).toHaveLength(0);
    sim.state.sides.player.money = 250;
    sim.step();
    expect(byDef(sim, 'mg').map((e) => e.tile!.x)).toEqual([5]);
    sim.step();
    expect(byDef(sim, 'mg').map((e) => e.tile!.x)).toEqual([5, 6]);
    expect(sim.state.sides.player.queue).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(50);
  });

  it('unqueue removes by index; a rejection for another reason drops the entry', () => {
    const sim = new Simulation(world());
    q(sim, build(5));
    q(sim, build(4, 1)); // rock: cannot place
    q(sim, build(6));
    q(sim, build(7));
    sim.enqueue({ type: 'unqueue', side: 'player', index: 0 });
    sim.step();
    expect(sim.state.sides.player.queue!.map((c) => (c as { x: number }).x)).toEqual([4, 6, 7]);
    sim.enqueue({ type: 'unqueue', side: 'player', index: 7 });
    expect(ofType(sim.step(), 'commandRejected')[0]?.reason).toBe('invalid queue index');
    sim.state.sides.player.money = 1000;
    const ev = sim.step();
    expect(ofType(ev, 'commandRejected').map((r) => r.reason)).toEqual(['terrain not buildable']); // 18a: specific reason
    expect(byDef(sim, 'mg').map((e) => e.tile!.x)).toEqual([6]); // the next one ran in the same tick
    expect(sim.state.sides.player.queue!.map((c) => (c as { x: number }).x)).toEqual([7]);
  });

  it('holds at most 10, only queueable commands of the side, and respects roles', () => {
    const sim = new Simulation(world((w) => { w.rules!.roles = { player: 'structures', enemy: 'full' }; }));
    for (let i = 0; i < 10; i++) q(sim, build(5));
    q(sim, build(6));
    expect(ofType(sim.step(), 'commandRejected').map((r) => r.reason)).toEqual(['queue is full']);
    expect(sim.state.sides.player.queue).toHaveLength(10);
    sim.state.sides.player.queue = [];
    q(sim, { type: 'spawnUnit', side: 'player', unitId: 'itank', spawnId: 'p1' });
    q(sim, { type: 'sell', side: 'player', entityId: 1 });
    q(sim, { type: 'build', side: 'enemy', defId: 'mg', x: 9, y: 0 });
    expect(ofType(sim.step(), 'commandRejected').map((r) => r.reason))
      .toEqual(['role', 'cannot queue this command', 'not your command']);
  });

  it('save / load keeps the queue and continues identically', () => {
    const sim = new Simulation(world((w) => { w.rules!.income = { player: 30, enemy: 0 }; }));
    q(sim, build(5));
    q(sim, build(6));
    sim.run(4); // 120 money: first built at ~3.3 s
    expect(sim.state.sides.player.queue).toHaveLength(1);
    const saved = JSON.parse(JSON.stringify(sim.state)) as GameState;
    const copy = Simulation.fromState(sim.world, saved);
    sim.run(5);
    copy.run(5);
    expect(byDef(sim, 'mg')).toHaveLength(2);
    expect(JSON.stringify(copy.state)).toBe(JSON.stringify(sim.state));
  });
});

describe('logistics (phase 12)', () => {
  const supplied = (mod: (w: WorldInput) => void = () => {}) => world((w) => {
    w.map.structures!.push({ defId: 'tfactory', side: 'player', x: 1, y: 8 });
    mod(w);
  });
  const stock = (sim: Simulation) => { byDef(sim, 'tfactory')[0].ammo = { shell: 100, bullet: 100 }; };

  it('supplyBlocked: set while danger closes every route, cleared once a truck goes', () => {
    const sim = new Simulation(supplied());
    stock(sim);
    const mg = placeStructure(ctxOf(sim), 'player', 'mg', 7, 9, true);
    mg.ammo = {};
    // 13d: a remembered spot inside the own base no longer blocks short runs — use a visible enemy tower (dry, so it can't fire)
    const foe = placeStructure(ctxOf(sim), 'enemy', 'mg', 10, 9, true);
    foe.ammo = {};
    sim.run(3);
    expect(mg.supplyBlocked).toBe(true);
    expect(byDef(sim, 'truck')[0].deliverToId ?? null).toBeNull();
    removeEntity(ctxOf(sim), foe.id);
    sim.run(1);
    expect(mg.supplyBlocked).toBeUndefined();
    const ev = runUntil(sim, 15, (e) => e.some((x) => x.type === 'delivered'));
    expect(ofType(ev, 'delivered')[0]?.toId).toBe(mg.id);
  });

  it('units on hold are topped up to full; other units only at the resupply threshold', () => {
    const sim = new Simulation(supplied());
    stock(sim);
    const ctx = ctxOf(sim);
    const held = spawnUnit(ctx, 'player', 'tank', { x: 5.5, y: 8.5 });
    const dug = spawnUnit(ctx, 'player', 'tank', { x: 5.5, y: 1.5 });
    held.ammo = { shell: 8 };
    dug.ammo = { shell: 8 };
    order(sim, [held.id], { type: 'hold' });
    order(sim, [dug.id], { type: 'entrench', x: 5.5, y: 1.5 });
    const ev = runUntil(sim, 20, (e) => e.some((x) => x.type === 'delivered'));
    expect(ofType(ev, 'delivered').map((d) => d.toId)).toEqual([held.id]);
    expect(rounds(held)).toBe(10);
    sim.run(10);
    expect(rounds(dug)).toBe(8);
  });

  it('auto production: base share only for the types the side uses', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.startMoney = { player: 1000, enemy: 0 };
      w.map.structures!.push({ defId: 'mg', side: 'player', x: 6, y: 1 }); // bullets only; fuel rule off
    }));
    const f = placeStructure(ctxOf(sim), 'player', 'mfactory', 2, 6, true);
    sim.run(3);
    expect(f.ammo).toEqual({ bullet: 30 });
  });
});

describe('12c.1: stranded retreat', () => {
  it('a dry unit that cannot reach its base waits where it stands (18a: stranded, no give-up) and stays out of battle', () => {
    const sim = new Simulation(world((w) => {
      fuelOn(w);
      w.rules!.retreat = { maxWait: 5 };
      w.map.structures!.push({ defId: 'factory', side: 'player', x: 1, y: 8 });
    }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 12.5, y: 8.5 });
    t.ammo = {};
    t.fuel = 1;
    let ev = sim.run(3);
    expect(ofType(ev, 'retreat')).toHaveLength(1);
    expect(t.state).toBe('retreating');
    // 18a: it would run dry on the way, so it doesn't drive at all — it waits for a truck
    expect(t.fuel).toBe(1);
    expect(t.strandedFuel).toBe(1);
    expect(t.x).toBe(12.5);
    expect(outOfBattle(t)).toBe(true);
    ev = sim.run(25);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(t.state).toBe('retreating');
    expect(t.order).toBeUndefined();
  });
});

describe('save / load mid-move', () => {
  it('continues identically', () => {
    const sim = new Simulation(world((w) => { w.map.structures!.push({ defId: 'wall', side: 'enemy', x: 8, y: 9 }); }));
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'player', 'itank', { x: 2.5, y: 8.5 });
    const b = spawnUnit(ctx, 'player', 'itank', { x: 2.5, y: 0.5 });
    order(sim, [a.id], { type: 'move', x: 12.5, y: 8.5, attack: true });
    order(sim, [b.id], { type: 'move', x: 12.5, y: 0.5, attack: false });
    sim.run(2.5);
    const copy = Simulation.fromState(sim.world, JSON.parse(JSON.stringify(sim.state)) as GameState);
    sim.run(10);
    copy.run(10);
    expect(JSON.stringify(copy.state)).toBe(JSON.stringify(sim.state));
    expect(b.order).toMatchObject({ arrived: true });
  });
});

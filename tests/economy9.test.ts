/**
 * Phase 9a: automatic production, repair for money, income buildings / resource deposits, fuelPerShot.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { applyDamage } from '../src/core/combat';
import { canPlace } from '../src/core/grid';
import { validateWorld } from '../src/core/validate';
import { ctxOf, quietWorld } from './helpers/sim-helpers';
import { tinyWorldInput } from './helpers/tiny-world';

/*
 * Tiny map + ore deposits on row 8 at x = 2, 3 (player zone) and x = 12 (enemy zone).
 */
function addDefs(w: WorldInput): void {
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 5 }, { id: 'fuel', name: 'Fuel', damage: 0 });
  w.ammoTypes[0].cost = 0;
  w.terrainTypes.push({ id: 'ore', char: 'o', name: 'Ore', groundCost: 1, resource: true, color: '#a84' });
  w.map.rows[8] = '..oo........o...';
  w.weapons.push({ id: 'cannon', name: 'Cannon', range: 3, reloadTime: 0.5, accuracy: 0.9, ammoTypes: ['shell'], targets: ['ground'] });
  w.towers.push({ id: 'gun', name: 'Gun', cost: 100, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['cannon'], ammoCapacity: 50 },
    { id: 'wall', name: 'Wall', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 0 });
  w.units.push({ id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['cannon'],
    ammoCapacity: 100, movement: 'ground', speed: 1, fuel: 10, fuelUse: 0, fuelPerShot: 4 });
  w.buildings.push(
    { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, produces: ['bullet', 'shell', 'fuel'], productionRate: 10, storage: 90 },
    { id: 'mine', name: 'Mine', kind: 'extractor', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0,
      w: 2, h: 1, income: 3, needsResource: true, buildTime: 2 },
  );
}

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => { addDefs(w); w.rules!.startMoney = { player: 500, enemy: 0 }; mod(w); });
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const byDef = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId);

/** Phase 12: full player towers that use bullets and shells (the base share goes only to used types; fuel is off). */
const users = (w: WorldInput) => {
  w.map.structures!.push({ defId: 'mg', side: 'player', x: 6, y: 1 }, { defId: 'gun', side: 'player', x: 6, y: 2 });
};

describe('automatic production', () => {
  it('factories start automatic and split evenly without demand (used types only)', () => {
    const sim = new Simulation(world(users));
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    expect(f.producing).toBeNull();
    sim.run(3); // 30 rounds
    expect(f.ammo).toEqual({ bullet: 15, shell: 15 });
    sim.run(10); // storage 90 full: stops; nobody uses fuel → none made
    expect(f.ammo).toEqual({ bullet: 45, shell: 45 });
  });

  it('phase 12: nothing is made when the side uses none of the types and nobody asks', () => {
    const sim = new Simulation(world());
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    sim.run(3);
    expect(f.ammo).toEqual({});
  });

  it('follows the demand of the side consumers', () => {
    const sim = new Simulation(world((w) => {
      w.map.structures!.push({ defId: 'gun', side: 'player', x: 4, y: 3 }, { defId: 'gun', side: 'player', x: 5, y: 3 },
        { defId: 'gun', side: 'enemy', x: 10, y: 3 }); // the enemy's needs don't count
    }));
    for (const g of byDef(sim, 'gun')) g.ammo = {};
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    // targets: shell 30 + 2 × 50 = 130, bullet 30, fuel 30 → shells until the deficits even out
    sim.run(2);
    expect(f.ammo).toEqual({ shell: 20 });
    sim.run(10);
    // full: 90 split around the targets (shell 130 - s = 30 - b): s = b + 100 → all 90 shells
    expect(f.ammo).toEqual({ shell: 90 });
  });

  it('pin / unpin with setProduction; unknown types are rejected', () => {
    const sim = new Simulation(world(users));
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    sim.enqueue({ type: 'setProduction', side: 'player', entityId: f.id, ammoTypeId: 'fuel' });
    sim.run(2);
    expect(f.producing).toBe('fuel');
    expect(f.ammo).toEqual({ fuel: 20 });
    sim.enqueue({ type: 'setProduction', side: 'player', entityId: f.id, ammoTypeId: null });
    sim.run(3);
    expect(f.producing).toBeNull();
    // auto evens out: bullets and shells catch up with fuel first
    expect(f.ammo).toEqual({ bullet: 15, shell: 15, fuel: 20 });
    sim.enqueue({ type: 'setProduction', side: 'player', entityId: f.id, ammoTypeId: 'nope' });
    expect(ofType(sim.step(), 'commandRejected')[0]?.reason).toBe('factory cannot produce this ammo');
  });

  it('a broke side stops (no negative money), cost is paid per round', () => {
    const sim = new Simulation(world((w) => {
      for (const a of w.ammoTypes) a.cost = 1;
      w.rules!.startMoney = { player: 7, enemy: 0 };
      users(w);
    }));
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    sim.run(3);
    expect(Object.values(f.ammo).reduce((a, b) => a + b, 0)).toBe(7);
    expect(sim.state.sides.player.money).toBeCloseTo(0, 9);
  });
});

describe('repair for money', () => {
  const repairWorld = (mod: (w: WorldInput) => void = () => {}) => world((w) => {
    w.rules!.repair = { enabled: true, delay: 5, rate: 0.1, costPerHp: 1 };
    w.map.structures!.push({ defId: 'gun', side: 'player', x: 4, y: 3 });
    mod(w);
  });

  it('waits `delay` s after damage, then heals rate × max hp per s for costPerHp per hp, one event', () => {
    const sim = new Simulation(repairWorld());
    const gun = byDef(sim, 'gun')[0];
    applyDamage(ctxOf(sim), gun, 50, 'enemy');
    expect(gun.lastDamagedAt).toBe(0);
    let ev = sim.run(4.9);
    expect(gun.hp).toBe(50);
    expect(sim.state.sides.player.money).toBe(500);
    ev = sim.run(2.1); // 7 s: 2 s of repair
    expect(gun.hp).toBeCloseTo(70, 6);
    expect(sim.state.sides.player.money).toBeCloseTo(480, 6);
    expect(ofType(ev, 'repaired')).toEqual([]);
    ev = sim.run(5);
    expect(gun.hp).toBe(100);
    expect(sim.state.sides.player.money).toBeCloseTo(450, 6);
    const rep = ofType(ev, 'repaired');
    expect(rep).toHaveLength(1);
    expect(rep[0].hp).toBeCloseTo(50, 6);
    expect(gun.repairedHp).toBeUndefined();
  });

  it('new damage restarts the delay and closes the batch', () => {
    const sim = new Simulation(repairWorld());
    const gun = byDef(sim, 'gun')[0];
    applyDamage(ctxOf(sim), gun, 50, 'enemy');
    sim.run(7); // ~20 hp repaired
    applyDamage(ctxOf(sim), gun, 10, 'enemy');
    const hp = gun.hp;
    const ev = sim.run(4);
    expect(ofType(ev, 'repaired')).toHaveLength(1);
    expect(ofType(ev, 'repaired')[0].hp).toBeCloseTo(20, 1);
    expect(gun.hp).toBe(hp);
  });

  it('pauses without money and resumes when there is some', () => {
    const sim = new Simulation(repairWorld((w) => { w.rules!.startMoney = { player: 0, enemy: 0 }; }));
    const gun = byDef(sim, 'gun')[0];
    applyDamage(ctxOf(sim), gun, 50, 'enemy');
    sim.run(10);
    expect(gun.hp).toBe(50);
    sim.state.sides.player.money = 5;
    sim.run(1);
    expect(gun.hp).toBeCloseTo(55, 6);
    expect(sim.state.sides.player.money).toBeCloseTo(0, 6);
    sim.state.sides.player.money = 100;
    const ev = sim.run(5);
    expect(gun.hp).toBe(100);
    expect(ofType(ev, 'repaired')[0].hp).toBeCloseTo(50, 6); // one batch across the pause
  });

  it('only completed structures; off with rules.repair.enabled = false', () => {
    const sim = new Simulation(repairWorld());
    const site = placeStructure(ctxOf(sim), 'player', 'mine', 5, 8, false); // buildTime 2
    site.hp = 1;
    sim.run(1.5);
    // the build itself adds hp, repair does not (money unchanged)
    expect(site.buildRemaining).toBeGreaterThan(0);
    expect(sim.state.sides.player.money).toBe(500);
    sim.run(1); // completed damaged (never hit: no delay): repair for money starts
    expect(site.buildRemaining).toBe(0);
    expect(sim.state.sides.player.money).toBeLessThan(500);
    const off = new Simulation(repairWorld((w) => { w.rules!.repair = { enabled: false }; }));
    const gun = byDef(off, 'gun')[0];
    applyDamage(ctxOf(off), gun, 50, 'enemy');
    off.run(20);
    expect(gun.hp).toBe(50);
  });

  it('materials repair takes precedence when construction.materials && construction.repair', () => {
    const mats = (repair: boolean) => repairWorld((w) => {
      w.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0 });
      w.buildings!.find((b) => b.id === 'factory')!.produces!.push('mats');
      w.rules!.construction = { materials: true, materialsAmmoType: 'mats', repair };
    });
    const sim = new Simulation(mats(true));
    const gun = byDef(sim, 'gun')[0];
    applyDamage(ctxOf(sim), gun, 50, 'enemy');
    sim.run(10);
    expect(gun.hp).toBe(50); // no materials delivered, no money repair
    expect(sim.state.sides.player.money).toBe(500);
    const sim2 = new Simulation(mats(false));
    const gun2 = byDef(sim2, 'gun')[0];
    applyDamage(ctxOf(sim2), gun2, 50, 'enemy');
    sim2.run(10);
    expect(gun2.hp).toBeGreaterThan(50);
  });
});

describe('income buildings and resource deposits', () => {
  it('a completed building earns income per second', () => {
    const sim = new Simulation(world((w) => { w.map.structures!.push({ defId: 'mine', side: 'player', x: 2, y: 8 }); }));
    sim.run(10);
    expect(sim.state.sides.player.money).toBeCloseTo(530, 6);
  });

  it('earns nothing while under construction', () => {
    const sim = new Simulation(world());
    sim.enqueue({ type: 'build', side: 'player', defId: 'mine', x: 3, y: 8 }); // covers (3,8) ore + (4,8)
    sim.run(1);
    expect(byDef(sim, 'mine')).toHaveLength(1);
    expect(sim.state.sides.player.money).toBeCloseTo(450, 6);
    sim.run(3); // built at 2 s, then ~2 s of income
    expect(sim.state.sides.player.money).toBeGreaterThan(455);
    expect(sim.state.sides.player.money).toBeLessThan(457);
  });

  it('needsResource: the footprint must cover a deposit tile (build commands, wave builds, canPlace)', () => {
    const sim = new Simulation(world((w) => {
      w.waves = [{ at: 0, spawnId: 'e1', side: 'enemy', groups: [], builds: [{ defId: 'mine', x: 9, y: 8 }, { defId: 'mine', x: 11, y: 8 }] }];
    }));
    expect(canPlace(sim.grid, sim.defs, sim.world, 'player', 5, 8, 2, 1, 'mine')).toBe(false);
    expect(canPlace(sim.grid, sim.defs, sim.world, 'player', 5, 8, 2, 1)).toBe(true); // no def: plain check
    expect(canPlace(sim.grid, sim.defs, sim.world, 'player', 5, 8, 2, 1, 'gun')).toBe(true);
    expect(canPlace(sim.grid, sim.defs, sim.world, 'player', 1, 8, 2, 1, 'mine')).toBe(true);
    sim.enqueue({ type: 'build', side: 'player', defId: 'mine', x: 5, y: 8 });
    const ev = sim.step();
    const rej = ofType(ev, 'commandRejected');
    expect(rej.map((r) => r.reason)).toEqual(['no resource deposit here', 'cannot place here']); // 18a: specific reason (waves keep the old one)
    expect(rej[1].command).toMatchObject({ type: 'build', side: 'enemy', x: 9 });
    const mines = byDef(sim, 'mine');
    expect(mines.map((m) => [m.side, m.tile!.x])).toEqual([['enemy', 11]]);
  });

  it('validation: a pre-placed needsResource building off a deposit is an error', () => {
    const bad = tinyWorldInput();
    addDefs(bad);
    bad.map.structures!.push({ defId: 'mine', side: 'player', x: 4, y: 8 });
    const r = validateWorld(bad);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/map\.structures\[2\].*resource/);
    const good = tinyWorldInput();
    addDefs(good);
    good.map.structures!.push({ defId: 'mine', side: 'player', x: 1, y: 8 });
    expect(validateWorld(good).errors).toEqual([]);
  });
});

describe('fuelPerShot', () => {
  const fuelWorld = (on: boolean) => world((w) => {
    if (on) w.rules!.fuel = { enabled: true, ammoType: 'fuel' };
    w.rules!.retreat = { enabled: false };
    w.map.structures!.push({ defId: 'wall', side: 'enemy', x: 10, y: 3 });
  });
  const shotsOf = (ev: GameEvent[], u: Entity) => ofType(ev, 'shot').filter((s) => s.sourceId === u.id).length;

  it('each shot burns fuel; without enough fuel the unit holds fire', () => {
    const sim = new Simulation(fuelWorld(true));
    const tank = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 3.5 });
    tank.angle = 0; tank.weapons[0].angle = 0;
    let ev = sim.run(5);
    expect(shotsOf(ev, tank)).toBe(2);
    expect(tank.fuel).toBeCloseTo(2, 9);
    expect(ofType(ev, 'outOfFuel')).toEqual([]);
    tank.fuel = 4;
    ev = sim.run(3);
    expect(shotsOf(ev, tank)).toBe(1);
    expect(tank.fuel).toBe(0);
    expect(ofType(ev, 'outOfFuel')).toEqual([{ type: 'outOfFuel', entityId: tank.id }]);
  });

  it('ignored with rules.fuel off', () => {
    const sim = new Simulation(fuelWorld(false));
    const tank = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 3.5 });
    expect(tank.fuel).toBeUndefined();
    expect(shotsOf(sim.run(5), tank)).toBeGreaterThan(5);
  });
});

describe('starting ammo and top-up (9a+)', () => {
  it('rules.startAmmo sets the starting fill of placed / built structures and units', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.startAmmo = { builtStructures: 0.2, placedStructures: 0.6, units: 0.3 };
      w.map.structures!.push({ defId: 'gun', side: 'player', x: 4, y: 3 });
    }));
    expect(byDef(sim, 'gun')[0].ammo).toEqual({ shell: 30 });
    sim.enqueue({ type: 'build', side: 'player', defId: 'gun', x: 6, y: 3 });
    sim.step();
    expect(byDef(sim, 'gun')[1].ammo).toEqual({ shell: 10 });
    expect(spawnUnit(ctxOf(sim), 'player', 'tank', { x: 2.5, y: 5.5 }).ammo).toEqual({ shell: 30 });
  });

  const topUpWorld = (on: boolean) => world((w) => {
    w.rules!.startAmmo = { placedStructures: 0.8 };
    w.rules!.logistics = { topUpStructures: on };
    w.units.push({ id: 'truck', name: 'Truck', cost: 0, hp: 30, armorClass: 'light', detectionRange: 0,
      movement: 'road', speed: 3, behavior: 'supply', cargo: 20 });
    Object.assign(w.buildings!.find((b) => b.id === 'factory')!, { truckUnit: 'truck', truckCount: 1 });
    w.map.structures!.push({ defId: 'gun', side: 'player', x: 4, y: 3 }, { defId: 'factory', side: 'player', x: 2, y: 6 });
  });

  it('idle trucks fill own armed structures above the resupply threshold up to full', () => {
    const sim = new Simulation(topUpWorld(true));
    const gun = byDef(sim, 'gun')[0];
    expect(gun.ammo).toEqual({ shell: 40 }); // 80%: no real request
    const ev = sim.run(20);
    expect(ofType(ev, 'delivered').filter((d) => d.toId === gun.id).length).toBeGreaterThan(0);
    expect(gun.ammo.shell).toBe(50);
  });

  it('off: no top-up', () => {
    const sim = new Simulation(topUpWorld(false));
    const gun = byDef(sim, 'gun')[0];
    expect(ofType(sim.run(20), 'delivered')).toEqual([]);
    expect(gun.ammo).toEqual({ shell: 40 });
  });
});

describe('save / load', () => {
  it('round trip is exact with auto production, repair and income in progress', () => {
    const w = world((x) => {
      x.rules!.repair = { enabled: true, delay: 1, rate: 0.05, costPerHp: 0.5 };
      x.map.structures!.push({ defId: 'gun', side: 'player', x: 4, y: 3 }, { defId: 'mine', side: 'player', x: 2, y: 8 },
        { defId: 'factory', side: 'player', x: 6, y: 6 });
    });
    const a = new Simulation(w, 3);
    const gun = byDef(a, 'gun')[0];
    gun.ammo = {};
    applyDamage(ctxOf(a), gun, 60, 'enemy');
    a.run(3);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(w, saved);
    const evA = a.run(10);
    const evB = b.run(10);
    expect(evA.length).toBeGreaterThan(0);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

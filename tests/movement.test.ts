import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { isRoad } from '../src/core/grid';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';
import type { WorldInput } from '../src/core/schema';

function movers(w: WorldInput): void {
  const base = { cost: 0, hp: 100, armorClass: 'light', detectionRange: 4, speed: 2 } as const;
  w.units.push(
    { ...base, id: 'truckish', name: 'Road', movement: 'road' },
    { ...base, id: 'jeep', name: 'Ground', movement: 'ground' },
    { ...base, id: 'jet', name: 'Air', movement: 'air' },
    { ...base, id: 'digger', name: 'Entrench', movement: 'road', weapons: ['rifle'], infiniteAmmo: true, behavior: 'entrench' },
  );
  w.towers.push({ id: 'post', name: 'Post', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0 });
}

describe('movement', () => {
  it('legacy (offRoad false): road unit follows the road to the enemy HQ', () => {
    const sim = new Simulation(quietWorld((w) => { movers(w); w.rules!.offRoad = false; }));
    const u = spawnUnit(ctxOf(sim), 'enemy', 'truckish', { x: 15.5, y: 5.5 });
    for (let i = 0; i < 20 * 15; i++) {
      sim.step();
      expect(isRoad(sim.grid, sim.defs, u.x, u.y)).toBe(true);
    }
    expect(u.x).toBeLessThan(2.5);
    expect(u.y).toBe(5.5);
    expect(u.state).toBe('idle');
  });

  it('ground unit takes the cross-country shortcut', () => {
    const sim = new Simulation(quietWorld(movers));
    const u = spawnUnit(ctxOf(sim), 'enemy', 'jeep', { x: 12.5, y: 1.5 });
    let maxY = 0;
    for (let i = 0; i < 20 * 10; i++) { sim.step(); maxY = Math.max(maxY, u.y); }
    expect(maxY).toBeLessThan(5); // never went down to the road (row 5)
    // ended at the player HQ (tiles 0..1 x 3..4)
    expect(u.x).toBeLessThan(2.5);
    expect(u.y).toBeGreaterThan(2.5);
  });

  it('ground unit repaths around a newly built structure', () => {
    const sim = new Simulation(quietWorld(movers));
    const ctx = ctxOf(sim);
    const u = spawnUnit(ctx, 'enemy', 'jeep', { x: 7.5, y: 3.5 });
    sim.step();
    placeStructure(ctx, 'player', 'post', 6, 3, false);
    for (let i = 0; i < 20 * 6; i++) {
      sim.step();
      expect(sim.grid.occupancy[Math.floor(u.y) * sim.grid.width + Math.floor(u.x)] === 0 ||
        Math.floor(u.x) <= 1).toBe(true);
    }
    expect(u.x).toBeLessThan(2.5);
  });

  it('air unit flies straight and keeps flying past the goal', () => {
    const sim = new Simulation(quietWorld(movers));
    const u = spawnUnit(ctxOf(sim), 'enemy', 'jet', { x: 15.5, y: 9.5 });
    const goal = { x: 1, y: 4 }; // player HQ centre
    const dx = goal.x - 15.5, dy = goal.y - 9.5, len = Math.hypot(dx, dy);
    const ticks = Math.floor((len / 2) * 20) - 1;
    for (let i = 0; i < ticks; i++) {
      sim.step();
      const cross = Math.abs((u.x - 15.5) * dy - (u.y - 9.5) * dx) / len;
      expect(cross).toBeLessThan(1e-6);
    }
    const seen = new Set<string>();
    for (let i = 0; i < 20 * 10; i++) { sim.step(); seen.add(`${u.x.toFixed(1)},${u.y.toFixed(1)}`); }
    expect(seen.size).toBeGreaterThan(50); // still moving, not parked
    expect(u.state).toBe('moving');
  });

  it('entrench unit digs in when it engages a structure', () => {
    const sim = new Simulation(quietWorld(movers));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'post', 8, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'digger', { x: 15.5, y: 5.5 });
    sim.run(6);
    expect(u.state).toBe('entrenched');
    const x = u.x;
    sim.run(3);
    expect(u.x).toBe(x);
  });
});

describe('entrenchment release', () => {
  function diggerWorld(mod: (w: WorldInput) => void = () => {}) {
    return quietWorld((w) => {
      movers(w);
      w.units.push(
        { id: 'dry', name: 'Dry digger', cost: 0, hp: 100, armorClass: 'light', detectionRange: 4, speed: 2,
          movement: 'road', weapons: ['rifle'], ammoCapacity: 3, behavior: 'entrench' },
        { id: 'truck', name: 'Truck', cost: 0, hp: 10, armorClass: 'light', detectionRange: 0,
          movement: 'road', speed: 0.05, behavior: 'supply', cargo: 40 },
      );
      mod(w);
    });
  }

  it('digs out after entrenchReleaseTime without a target and moves on', () => {
    const sim = new Simulation(diggerWorld());
    const ctx = ctxOf(sim);
    const post = placeStructure(ctx, 'player', 'post', 8, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'digger', { x: 15.5, y: 5.5 });
    sim.run(6);
    expect(u.state).toBe('entrenched');
    removeEntity(ctx, post.id);
    sim.run(5.5);
    expect(u.state).toBe('entrenched'); // default release time 6 s
    const x = u.x;
    sim.run(1);
    expect(u.state).toBe('moving');
    expect(u.entrenchIdle).toBeUndefined();
    expect(u.x).toBeLessThan(x);
  });

  it('digs in again at the next structure', () => {
    const sim = new Simulation(diggerWorld((w) => { w.units.find((x) => x.id === 'digger')!.entrenchReleaseTime = 1; }));
    const ctx = ctxOf(sim);
    const first = placeStructure(ctx, 'player', 'post', 10, 4, true);
    placeStructure(ctx, 'player', 'post', 4, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'digger', { x: 15.5, y: 5.5 });
    sim.run(4);
    expect(u.state).toBe('entrenched');
    const x1 = u.x;
    removeEntity(ctx, first.id);
    sim.run(6);
    expect(u.state).toBe('entrenched');
    expect(u.x).toBeLessThan(x1 - 3);
  });

  const rounds = (e: { ammo: Record<string, number> }) => Object.values(e.ammo).reduce((a, b) => a + b, 0);

  // Phase 7 behaviour of dry entrenched units, without phase 8 retreat (which would pull them back).
  const noRetreat = (w: WorldInput) => { w.rules!.retreat = { enabled: false }; };

  it('digs out when out of ammo and no truck is coming', () => {
    const sim = new Simulation(diggerWorld(noRetreat));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'post', 8, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'dry', { x: 15.5, y: 5.5 });
    runUntil(sim, 10, () => rounds(u) === 0);
    expect(rounds(u)).toBe(0);
    expect(u.state).toBe('entrenched');
    sim.run(5.5);
    expect(u.state).toBe('entrenched');
    sim.run(1);
    expect(u.state).toBe('moving');
  });

  it('stays dug in while dry if an own truck is on its way', () => {
    const sim = new Simulation(diggerWorld(noRetreat));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'post', 8, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'dry', { x: 15.5, y: 5.5 });
    runUntil(sim, 10, () => u.state === 'entrenched');
    const t = spawnUnit(ctx, 'enemy', 'truck', { x: 15.5, y: 5.5 });
    t.ammo = { bullet: 40 };
    t.state = 'delivering';
    t.deliverToId = u.id;
    sim.run(15);
    expect(rounds(u)).toBe(0);
    expect(t.deliverToId).toBe(u.id);
    expect(u.state).toBe('entrenched');
  });
});

import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import type { WorldInput } from '../src/core/schema';
import type { GameEvent } from '../src/core/types';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';

/** Adds a weaponless, slow dummy unit and a weaponless dummy tower. */
function withDummies(w: WorldInput): void {
  w.units.push(
    { id: 'dummy', name: 'Dummy', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0, movement: 'road', speed: 0.0001 },
    { id: 'ghost', name: 'Ghost', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0, movement: 'road', speed: 0.0001, stealth: 0.7 },
    { id: 'plane', name: 'Plane', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0, movement: 'air', speed: 0.0001 },
  );
  w.towers.push({ id: 'post', name: 'Post', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0 });
}

const shotsBy = (ev: GameEvent[], id: number) => ev.filter((e) => e.type === 'shot' && e.sourceId === id);

describe('combat', () => {
  it('tower kills an approaching unit and gets the bounty', () => {
    const sim = new Simulation(quietWorld());
    const ctx = ctxOf(sim);
    const tower = placeStructure(ctx, 'player', 'mg', 6, 4, true);
    const u = spawnUnit(ctx, 'enemy', 'soldier', { x: 15.5, y: 5.5 });
    const money = sim.state.sides.player.money;
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'destroyed'));
    const d = ev.find((e) => e.type === 'destroyed');
    expect(d).toMatchObject({ entityId: u.id, side: 'enemy', kind: 'unit' });
    expect(sim.state.entities[u.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(money + 5);
    expect(shotsBy(ev, tower.id).length).toBeGreaterThan(0);
    expect(tower.ammo.bullet).toBeLessThan(50);
    expect(ev.some((e) => e.type === 'damage' && e.entityId === u.id)).toBe(true);
  });

  it('does not fire without ammo and reports outOfAmmo once', () => {
    const sim = new Simulation(quietWorld(withDummies));
    const ctx = ctxOf(sim);
    const tower = placeStructure(ctx, 'player', 'mg', 6, 4, true);
    tower.ammo = {};
    spawnUnit(ctx, 'enemy', 'dummy', { x: 8.5, y: 5.5 });
    const ev = sim.run(5);
    expect(shotsBy(ev, tower.id)).toHaveLength(0);
    expect(ev.filter((e) => e.type === 'outOfAmmo' && e.entityId === tower.id)).toHaveLength(1);
  });

  it('turret must rotate before firing', () => {
    const sim = new Simulation(quietWorld((w) => { withDummies(w); w.towers[0].turnRate = 10; }));
    const ctx = ctxOf(sim);
    const tower = placeStructure(ctx, 'player', 'mg', 3, 1, true);
    tower.weapons[0].angle = 180;
    placeStructure(ctx, 'enemy', 'post', 6, 1, true); // due east
    const ev = runUntil(sim, 30, (e) => shotsBy(e, tower.id).length > 0);
    const firstShotTime = sim.state.time;
    expect(shotsBy(ev, tower.id)).toHaveLength(1);
    // needs to turn 175° at 10°/s
    expect(firstShotTime).toBeGreaterThan(17);
    expect(firstShotTime).toBeLessThan(18.5);
  });

  it('stealth unit is invisible to a low detection-accuracy tower', () => {
    for (const [acc, expectShots] of [[0.5, false], [0.8, true]] as const) {
      const sim = new Simulation(quietWorld((w) => { withDummies(w); w.towers[0].detectionAccuracy = acc; }));
      const ctx = ctxOf(sim);
      const tower = placeStructure(ctx, 'player', 'mg', 6, 4, true);
      spawnUnit(ctx, 'enemy', 'ghost', { x: 8.5, y: 5.5 });
      const ev = sim.run(3);
      expect(shotsBy(ev, tower.id).length > 0).toBe(expectShots);
    }
  });

  it('air unit is ignored by ground-only weapons', () => {
    for (const [targets, expectShots] of [[['ground'], false], [['ground', 'air'], true]] as const) {
      const sim = new Simulation(quietWorld((w) => { withDummies(w); w.weapons[0].targets = [...targets]; }));
      const ctx = ctxOf(sim);
      const tower = placeStructure(ctx, 'player', 'mg', 6, 2, true);
      const plane = spawnUnit(ctx, 'enemy', 'plane', { x: 8.5, y: 2.5 });
      expect(plane.layer).toBe('air');
      const ev = sim.run(3);
      expect(shotsBy(ev, tower.id).length > 0).toBe(expectShots);
    }
  });

  it('splash damages nearby enemies on the same layer with linear falloff', () => {
    const sim = new Simulation(quietWorld((w) => {
      withDummies(w);
      w.ammoTypes[0].splashRadius = 2;
      w.rules!.offRoad = false; // 12f: the creeping dummies keep the legacy road path (their tiny drift decides the target)
      w.weapons[0].accuracy = 1;
      w.towers[0].detectionAccuracy = 1;
    }));
    const ctx = ctxOf(sim);
    const tower = placeStructure(ctx, 'player', 'mg', 3, 1, true);
    tower.weapons[0].angle = 0;
    const a = spawnUnit(ctx, 'enemy', 'dummy', { x: 6.5, y: 1.5 });     // nearest -> target
    const b = spawnUnit(ctx, 'enemy', 'dummy', { x: 7.5, y: 1.5 });     // 1 tile from A
    const far = spawnUnit(ctx, 'enemy', 'dummy', { x: 9, y: 1.5 });     // 2.5 tiles: outside
    const air = spawnUnit(ctx, 'enemy', 'plane', { x: 6.5, y: 2 });     // other layer
    const ally = spawnUnit(ctx, 'player', 'dummy', { x: 6.5, y: 2.5 }); // same side
    const ev = runUntil(sim, 3, (e) => shotsBy(e, tower.id).length > 0);
    const shot = shotsBy(ev, tower.id)[0];
    expect(shot).toMatchObject({ hit: true, ammoTypeId: 'bullet' });
    const dmg = (id: number) => ev.filter((e) => e.type === 'damage' && e.entityId === id)
      .reduce((s, e) => s + (e.type === 'damage' ? e.amount : 0), 0);
    // A is nearest to the tower (x=3.5): direct hit; B gets half (1 of 2 tiles).
    expect(dmg(a.id)).toBeCloseTo(10);
    expect(dmg(b.id)).toBeCloseTo(5);
    expect(dmg(far.id)).toBe(0);
    expect(dmg(air.id)).toBe(0);
    expect(dmg(ally.id)).toBe(0);
  });
});

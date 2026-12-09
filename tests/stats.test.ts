import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { entityStat, entityWeapons, isUnlocked, weaponAmmoTypes, weaponStat, weaponTargets } from '../src/core/stats';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

const world = quietWorld((w) => {
  w.ammoTypes.push({ id: 'flak', name: 'Flak', damage: 5 });
  w.weapons.push({ id: 'aa', name: 'AA', range: 6, reloadTime: 1, accuracy: 0.5, ammoTypes: ['flak'], targets: ['air'] });
  w.towers[0].upgrades = ['l_range'];
  w.towers.push({ id: 'big', name: 'Big', cost: 500, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['rifle'], locked: true });
  w.upgrades = [
    { id: 'g_mul', name: 'g', cost: 0, scope: 'global', appliesTo: { kind: 'tower' }, effects: [{ type: 'stat', stat: 'range', op: 'mul', value: 2 }] },
    { id: 'g_add', name: 'g', cost: 0, scope: 'global', appliesTo: { kind: 'tower', ids: ['mg'] }, effects: [{ type: 'stat', stat: 'range', op: 'add', value: 1 }] },
    { id: 'g_other', name: 'g', cost: 0, scope: 'global', appliesTo: { kind: 'tower', ids: ['big'] }, effects: [{ type: 'stat', stat: 'range', op: 'add', value: 100 }] },
    { id: 'l_range', name: 'l', cost: 0, scope: 'local', appliesTo: { kind: 'tower' }, effects: [{ type: 'stat', stat: 'range', op: 'add', value: 1 }] },
    { id: 'g_acc', name: 'g', cost: 0, scope: 'global', effects: [{ type: 'stat', stat: 'accuracy', op: 'mul', value: 2 }] },
    { id: 'g_aa', name: 'g', cost: 0, scope: 'global', appliesTo: { kind: 'tower' }, effects: [{ type: 'addWeapon', weaponId: 'aa' }, { type: 'addTargetLayer', layer: 'air' }, { type: 'addAmmoType', ammoTypeId: 'flak' }] },
    { id: 'g_unlock', name: 'g', cost: 0, scope: 'global', effects: [{ type: 'unlock', defId: 'big' }] },
  ];
});

describe('stats', () => {
  it('applies all adds before muls, regardless of order; local + global', () => {
    const sim = new Simulation(world);
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'mg', 5, 0, true);
    expect(weaponStat(ctx, t, 'rifle', 'range')).toBe(4);
    sim.state.sides.player.researched.push('g_mul', 'g_add');
    expect(weaponStat(ctx, t, 'rifle', 'range')).toBe(10);
    t.upgrades.push('l_range');
    expect(weaponStat(ctx, t, 'rifle', 'range')).toBe(12);
  });

  it('filters by appliesTo kind and ids, and by side', () => {
    const sim = new Simulation(world);
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'mg', 5, 0, true);
    const u = spawnUnit(ctx, 'player', 'soldier', { x: 3, y: 5.5 });
    const et = placeStructure(ctx, 'enemy', 'mg', 10, 0, true);
    sim.state.sides.player.researched.push('g_add', 'g_other');
    expect(weaponStat(ctx, t, 'rifle', 'range')).toBe(5); // g_other is for 'big' only
    expect(weaponStat(ctx, u, 'rifle', 'range')).toBe(4); // tower-only upgrade
    expect(weaponStat(ctx, et, 'rifle', 'range')).toBe(4); // other side
    expect(entityStat(ctx, t, 'hp')).toBe(100);
  });

  it('clamps probabilities', () => {
    const sim = new Simulation(world);
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'mg', 5, 0, true);
    sim.state.sides.player.researched.push('g_acc');
    expect(weaponStat(ctx, t, 'rifle', 'accuracy')).toBe(1);
  });

  it('addWeapon / addTargetLayer / addAmmoType', () => {
    const sim = new Simulation(world);
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'mg', 5, 0, true);
    expect(entityWeapons(ctx, t)).toEqual(['rifle']);
    expect(weaponTargets(ctx, t, 'rifle')).toEqual(['ground']);
    sim.state.sides.player.researched.push('g_aa');
    expect(entityWeapons(ctx, t)).toEqual(['rifle', 'aa']);
    expect(weaponTargets(ctx, t, 'rifle')).toEqual(['ground', 'air']);
    expect(weaponAmmoTypes(ctx, t, 'rifle')).toEqual(['bullet', 'flak']);
    sim.step(); // combat syncs weapon states
    expect(t.weapons.map((w) => w.weaponId)).toEqual(['rifle', 'aa']);
  });

  it('isUnlocked', () => {
    const sim = new Simulation(world);
    const ctx = ctxOf(sim);
    expect(isUnlocked(ctx, 'player', 'mg')).toBe(true);
    expect(isUnlocked(ctx, 'player', 'big')).toBe(false);
    sim.state.sides.player.researched.push('g_unlock');
    expect(isUnlocked(ctx, 'player', 'big')).toBe(true);
    expect(isUnlocked(ctx, 'enemy', 'big')).toBe(false);
  });
});

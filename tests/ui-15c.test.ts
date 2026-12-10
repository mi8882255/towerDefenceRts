/** Phase 15c: UI helpers for artillery orders (selection, bombard preview info, commands, watch radius, upgrade notes). */
import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { spawnUnit, placeStructure } from '../src/core/economy';
import { WorldSchema } from '../src/core/schema';
import { tinyWorldInput } from './helpers/tiny-world';
import { ctxOf } from './helpers/sim-helpers';
import { artilleryEffectNote, artilleryOf, bombardInfo, fireCommands, gunRange, watchRadius } from '../src/ui/orders';

function world() {
  const w = tinyWorldInput();
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
  w.map.width = 40; w.map.height = 15;
  w.map.rows = Array.from({ length: 15 }, () => '.'.repeat(40));
  w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 7.5 }, { id: 'e1', side: 'enemy', x: 39.5, y: 7.5 }];
  w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: 38, y: 13 }];
  w.map.buildZones = [{ side: 'player', rect: { x: 0, y: 0, w: 20, h: 15 } }, { side: 'enemy', rect: { x: 20, y: 0, w: 20, h: 15 } }];
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 50, splashRadius: 1.5 });
  w.weapons.push({ id: 'howitzer', name: 'Howitzer', range: 15, minRange: 4, reloadTime: 0.5, projectileSpeed: 0, accuracy: 0.5,
    ammoTypes: ['shell'], targets: ['ground'], fireArc: 360, indirect: true, scatter: 2, friendlyFire: true });
  w.units.push({ id: 'arty', name: 'Arty', cost: 400, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['howitzer'], infiniteAmmo: true, movement: 'ground', speed: 1 },
    { id: 'scout', name: 'Scout', cost: 10, hp: 100, armorClass: 'light', detectionRange: 8, weapons: [], movement: 'ground', speed: 2 });
  w.towers.push({ id: 'battery', name: 'Battery', cost: 500, hp: 300, armorClass: 'light', detectionRange: 3, weapons: ['howitzer'], infiniteAmmo: true, turnRate: 3600 });
  return WorldSchema.parse(w);
}

describe('15c artillery UI helpers', () => {
  const sim = new Simulation(world(), 1);
  const ctx = ctxOf(sim);
  const a = spawnUnit(ctx, 'player', 'arty', { x: 5, y: 7 });
  const sc = spawnUnit(ctx, 'player', 'scout', { x: 5, y: 8 });
  const bat = placeStructure(ctx, 'player', 'battery', 6, 3, true)!;

  it('artilleryOf picks indirect units and towers only', () => {
    expect(artilleryOf(ctx, 'player', [a.id, sc.id, bat.id]).map((e) => e.id).sort()).toEqual([a.id, bat.id].sort());
    expect(artilleryOf(ctx, 'enemy', [a.id])).toEqual([]);
    expect(artilleryOf(ctx, null, [a.id])).toEqual([]);
    expect(gunRange(ctx, a)).toEqual({ minRange: 4, range: 15 });
  });

  it('bombardInfo: dead zone / out of range / blind without blindFire', () => {
    expect(bombardInfo(ctx, [a], 6, 7).firing).toBe(0); // inside minRange
    expect(bombardInfo(ctx, [a], 39, 7).inRange).toBe(0);
    const blind = bombardInfo(ctx, [a], 18, 7);
    expect(blind.blind).toBe(true);
    expect(blind.noBlindFire).toBe(true);
    expect(blind.firing).toBe(0);
    const spotted = bombardInfo(ctx, [a], 12, 8); // the scout at (5,8) sees 8 tiles
    expect(spotted.firing).toBe(1);
    expect(spotted.scatter).toBeCloseTo(2 * sim.world.rules.artillery.spotterScatterMul);
  });

  it('commands: units get orderUnits, towers setFireTarget; watch radius is clamped', () => {
    const c = fireCommands('player', [a, bat], 10, 7, null);
    expect(c).toEqual([
      { type: 'orderUnits', side: 'player', ids: [a.id], order: { type: 'bombard', x: 10, y: 7 } },
      { type: 'setFireTarget', side: 'player', entityId: bat.id, point: { x: 10, y: 7 } },
    ]);
    const w = fireCommands('player', [a, bat], 10, 7, 3);
    expect(w[1]).toMatchObject({ type: 'setFireTarget', watchRadius: 3 });
    expect(watchRadius({ x: 0, y: 0 }, { x: 9, y: 0 }, 4)).toBe(4);
    expect(watchRadius({ x: 0, y: 0 }, { x: 0.1, y: 0 }, 4)).toBe(1);
  });

  it('upgrade notes mention blind fire / scatter', () => {
    expect(artilleryEffectNote({ effects: [{ type: 'grantAbility', ability: 'blindFire' }] })).toMatch(/blind/i);
    expect(artilleryEffectNote({ effects: [{ type: 'stat', stat: 'scatter', op: 'mul', value: 0.7 }] })).toMatch(/0\.7/);
    expect(artilleryEffectNote({ effects: [] })).toBe('');
  });
});

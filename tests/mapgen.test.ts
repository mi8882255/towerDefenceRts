import { describe, expect, it } from 'vitest';
import defaultJson from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import type { World } from '../src/core/schema';
import { checkSymmetry, generateWorld, generateWorldDetailed, normalizeOptions, type MapGenOptions } from '../src/mapgen';
import { terrainRoles } from '../src/mapgen/terrain';
import duelJson from '../src/content/duel/01-crossroads.json';
import { Simulation } from '../src/core/sim';
import { findPath } from '../src/core/pathfinding';
import { terrainCost } from '../src/core/terrain';

const base = (() => { const r = validateWorld(defaultJson); if (!r.world) throw new Error(r.errors.join('\n')); return r.world; })();

function roadReach(w: World, from: [number, number], to: [number, number]): boolean {
  const { width: W, height: H, rows } = w.map;
  const road = new Set(w.terrainTypes.filter((t) => t.isRoad).map((t) => t.char));
  const seen = new Set<number>([from[1] * W + from[0]]);
  const q = [from];
  while (q.length) {
    const [x, y] = q.pop()!;
    if (x === to[0] && y === to[1]) return true;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H || seen.has(ny * W + nx) || !road.has(rows[ny][nx])) continue;
      seen.add(ny * W + nx);
      q.push([nx, ny]);
    }
  }
  return false;
}

const combos: Partial<MapGenOptions>[] = [];
for (const symmetry of ['mirror', 'rotate'] as const) {
  for (const lanes of [1, 2, 3, 4]) {
    for (const rivers of [false, true]) {
      combos.push({ seed: lanes * 7 + (rivers ? 1 : 0), symmetry, lanes, rivers, bridges: rivers ? lanes % 3 : 0, width: [32, 64, 96][lanes % 3], height: [20, 36, 60][(lanes + 1) % 3], obstacles: rivers ? 0.9 : 0.3 });
    }
  }
}

describe('mapgen', () => {
  it('is deterministic by seed', () => {
    const a = generateWorld(base, { seed: 42 });
    const b = generateWorld(base, { seed: 42 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(generateWorld(base, { seed: 43 }))).not.toBe(JSON.stringify(a));
  });

  it('normalizes options (clamps, odd height)', () => {
    const o = normalizeOptions({ width: 999, height: 20, lanes: 9, obstacles: -1, symmetry: 'rotate' });
    expect(o.width).toBe(160);
    expect(o.height % 2).toBe(1);
    expect(o.lanes).toBe(4);
    expect(o.obstacles).toBe(0);
  });

  it.each(combos.map((c) => [JSON.stringify(c), c] as const))('valid, symmetric, connected: %s', (_n, c) => {
    const { world, info } = generateWorldDetailed(base, c);
    expect(validateWorld(JSON.parse(JSON.stringify(world))).ok).toBe(true);
    const o = info.options;
    expect(checkSymmetry(world, o.symmetry)).toEqual([]);
    const W = world.map.width;
    // every lane row is a continuous road (bridges over water) between the hubs; the HQs' doors are joined
    for (const y of info.laneYs) {
      for (let x = info.hubX; x <= W - 1 - info.hubX; x++) {
        const t = world.terrainTypes.find((tt) => tt.char === world.map.rows[y][x])!;
        expect(t.isRoad).toBe(true);
      }
      expect(roadReach(world, [5, info.centerY], [W - 6, info.centerY])).toBe(true);
    }
    // ground path from the own HQ door to the enemy HQ
    const sim = new Simulation(world, 1);
    const hq = world.map.structures.filter((s) => sim.defs.buildings.get(s.defId)?.kind === 'hq');
    expect(hq).toHaveLength(2);
    expect(findPath(sim.grid, sim.defs, 'ground', { x: 5.5, y: info.centerY + 0.5 }, { x: hq[1].x + 1.5, y: hq[1].y + 1.5 })).not.toBeNull();
    // every mobility reaches the enemy HQ, and nothing spawns on a tile impassable for it
    for (const m of ['foot', 'wheeled', 'tracked'] as const) {
      expect(findPath(sim.grid, sim.defs, m, { x: 5.5, y: info.centerY + 0.5 }, { x: hq[1].x + 1.5, y: hq[1].y + 1.5 }), m).not.toBeNull();
      for (const sp of world.map.spawns) expect(terrainCost(sim.defs, m, sim.grid.terrain[Math.floor(sp.y) * W + Math.floor(sp.x)]), `${sp.id} ${m}`).not.toBeNull();
    }
    // both sides: same set of structure defs
    const defs = (side: string) => world.map.structures.filter((s) => s.side === side).map((s) => s.defId).sort();
    expect(defs('player')).toEqual(defs('enemy'));
    expect(defs('player')).toContain('hq');
    expect(world.rules.startMoney.player).toBe(world.rules.startMoney.enemy);
    expect(world.ai.enemy).toBe('scripted');
    expect(world.rules.winOnWavesCleared).toBe(false);
  });

  it('mirrored waves: identical groups from both sides; none = no waves', () => {
    const w = generateWorld(base, { seed: 3, lanes: 3, waves: 'mirrored' });
    const p = w.waves.filter((x) => x.side === 'player');
    const e = w.waves.filter((x) => x.side === 'enemy');
    expect(p.length).toBeGreaterThan(5);
    expect(p.map((x) => [x.at, x.groups])).toEqual(e.map((x) => [x.at, x.groups]));
    expect(p.every((x) => x.spawnId.startsWith('p_'))).toBe(true);
    expect(generateWorld(base, { seed: 3, waves: 'none' }).waves.filter((x) => x.at > 0)).toEqual([]); // (at 0: the starting builders)
  });

  it('picks terrain roles and defs by properties (renamed ids still work)', () => {
    const roles = terrainRoles(base.terrainTypes);
    expect(roles.water).toBe('~');
    expect(roles.rock).toBe('#');
    expect(roles.swamp).toBe('s');
    expect(roles.ford).toBe('w');
    expect(roles.bridge).not.toBe(roles.road);
    const renamed = JSON.parse(JSON.stringify(base).replaceAll('"id":"hq"', '"id":"main_base"').replaceAll('"id":"barracks"', '"id":"troop_camp"')
      .replaceAll('"requiresBuilding":"barracks"', '"requiresBuilding":"troop_camp"')) as World;
    const w = generateWorld(renamed, { seed: 9 });
    expect(w.map.structures.some((s) => s.defId === 'main_base')).toBe(true);
    expect(w.map.structures.some((s) => s.defId === 'troop_camp')).toBe(true);
  });

  it('a free extractor stands on a deposit on each side', () => {
    const w = generateWorld(base, { seed: 11, deposits: 3 });
    const ex = w.map.structures.filter((s) => s.defId === 'extractor');
    expect(ex.map((s) => s.side).sort()).toEqual(['enemy', 'player']);
    expect(w.map.buildZones).toEqual([]); // 13e: crews → build anywhere
    expect(generateWorld({ ...base, rules: { ...base.rules, construction: { ...base.rules.construction, crews: { ...base.rules.construction.crews, enabled: false } } } }, { seed: 11, deposits: 3 })
      .map.buildZones.length).toBeGreaterThanOrEqual(2); // without crews: zones as before
  });

  it('13e: starting builders (two tower sites + 4 builder infantry per side, mirrored), waveScale scales the waves, ambush towers are never picked', () => {
    const w = generateWorld(base, { seed: 5 });
    const starts = w.waves.filter((x) => x.at === 0);
    expect(starts.map((x) => x.side).sort()).toEqual(['enemy', 'player']);
    for (const s of starts) { expect(s.builds.length).toBe(2); expect(s.groups[0].count).toBe(4); expect(s.spawnId).toBe(s.side === 'player' ? 'p_main' : 'e_main'); }
    const [p, e] = [starts.find((x) => x.side === 'player')!, starts.find((x) => x.side === 'enemy')!];
    expect(e.builds.map((b) => [b.defId, b.x, b.y])).toEqual(p.builds.map((b) => [b.defId, w.map.width - 1 - b.x, b.y]));
    for (const b of p.builds) expect(w.towers.find((t) => t.id === b.defId)!.camouflage).toBe(false);
    const sum = (x: World) => x.waves.filter((v) => v.at > 0).reduce((a, v) => a + v.groups.reduce((c, g) => c + g.count, 0), 0);
    const full = sum(w), small = sum(generateWorld(base, { seed: 5, waveScale: 0.4 }));
    expect(small).toBeLessThan(full * 0.5);
    expect(small).toBeGreaterThan(0);
    expect(JSON.stringify(generateWorld(base, { seed: 5, waveScale: 1 }))).toBe(JSON.stringify(w));
    expect(normalizeOptions({ waveScale: 9 }).waveScale).toBe(3);
    expect(normalizeOptions({}).waveScale).toBe(1);
  });

  it('many seeds: always valid and symmetric', () => {
    for (let seed = 100; seed < 130; seed++) {
      const symmetry = seed % 2 ? 'mirror' : 'rotate';
      const { world, info } = generateWorldDetailed(base, { seed, symmetry, lanes: 1 + (seed % 4), width: 40 + (seed % 5) * 12, height: 24 + (seed % 7) * 8, obstacles: 1, bridges: 4 });
      expect(info.attempts, `seed ${seed}`).toBeLessThanOrEqual(8);
      expect(checkSymmetry(world, symmetry), `seed ${seed}`).toEqual([]);
    }
  });

  it('mountains / swamps / fords by options; sizes up to 160x100 keep every guarantee', () => {
    const { world, info } = generateWorldDetailed(base, { seed: 5, width: 160, height: 100, lanes: 4, mountains: 1, swamps: 1, obstacles: 1, bridges: 3 });
    expect(info.options.height).toBe(99);
    expect(info.attempts).toBeLessThanOrEqual(8);
    const rows = world.map.rows.join('');
    for (const ch of ['#', 's', 'w']) expect(rows.includes(ch), ch).toBe(true);
    const bare = generateWorld(base, { seed: 5, mountains: 0, swamps: 0, obstacles: 0, bridges: 0 }).map.rows.join('');
    expect(bare.includes('#') || bare.includes('s') || bare.includes('w')).toBe(false);
  });

  it('the duel map is valid, symmetric and generated from fixed options', () => {
    const r = validateWorld(duelJson);
    expect(r.errors).toEqual([]);
    expect(checkSymmetry(r.world!, 'mirror')).toEqual([]);
    expect(r.world!.meta.loc.ru?.name).toBeTruthy();
    expect(r.world!.meta.loc.uk?.briefing).toBeTruthy();
    expect(r.world!.ai.enemy).toBe('scripted');
  });
});

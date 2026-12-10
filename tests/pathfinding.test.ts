import { describe, expect, it } from 'vitest';
import { buildDefIndex } from '../src/core/defs';
import { createGrid, groundCost, occupy } from '../src/core/grid';
import { findPath, nearestRoadTile } from '../src/core/pathfinding';
import type { Vec2 } from '../src/core/types';
import { tinyWorld, tinyWorldInput } from './helpers/tiny-world';
import { validateWorld } from '../src/core/validate';

function setup(rows?: string[]) {
  const input = tinyWorldInput();
  if (rows) {
    input.map.rows = rows;
    input.map.structures = [];
  }
  const r = validateWorld(input);
  if (!r.ok) throw new Error(r.errors.join('\n'));
  const world = r.world!;
  const defs = buildDefIndex(world);
  const grid = createGrid(world, defs);
  return { world, defs, grid };
}

const tile = (p: Vec2) => `${Math.floor(p.x)},${Math.floor(p.y)}`;

/**
 * Each step moves to an adjacent (8-neighbour) tile. The final exact point may lie on a tile border
 * (a footprint centre, approached from the near side): it is at most 1.5 tiles per axis from the last centre.
 */
function expectContiguous(path: Vec2[], from: Vec2) {
  let prev = from;
  path.forEach((p, i) => {
    if (i === path.length - 1 && (Number.isInteger(p.x) || Number.isInteger(p.y))) {
      expect(Math.abs(p.x - prev.x)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(p.y - prev.y)).toBeLessThanOrEqual(1.5);
      return;
    }
    expect(Math.abs(Math.floor(p.x) - Math.floor(prev.x))).toBeLessThanOrEqual(1);
    expect(Math.abs(Math.floor(p.y) - Math.floor(prev.y))).toBeLessThanOrEqual(1);
    prev = p;
  });
}

describe('nearestRoadTile', () => {
  it('snaps to the closest road tile centre', () => {
    const { defs, grid } = setup();
    expect(nearestRoadTile(grid, defs, { x: 3.2, y: 5.7 })).toEqual({ x: 3.5, y: 5.5 });
    expect(nearestRoadTile(grid, defs, { x: 3.2, y: 1.1 })).toEqual({ x: 3.5, y: 5.5 });
    expect(nearestRoadTile(grid, defs, { x: 12.9, y: 9.9 })).toEqual({ x: 12.5, y: 5.5 });
  });

  it('returns null if there is no road', () => {
    const rows = tinyWorldInput().map.rows.map((r) => r.replace(/=/g, '.'));
    const { defs, grid } = setup(rows);
    expect(nearestRoadTile(grid, defs, { x: 3, y: 3 })).toBeNull();
  });
});

describe('findPath', () => {
  it('air goes straight', () => {
    const { defs, grid } = setup();
    expect(findPath(grid, defs, 'air', { x: 0, y: 0 }, { x: 9.3, y: 4.1 })).toEqual([{ x: 9.3, y: 4.1 }]);
  });

  it('road follows the road and ends at to', () => {
    const { defs, grid } = setup();
    const from = { x: 0.5, y: 5.5 };
    const to = { x: 15, y: 7 }; // enemy HQ centre, off-road
    const p = findPath(grid, defs, 'road', from, to)!;
    expect(p).not.toBeNull();
    expect(p[p.length - 1]).toEqual(to);
    const roadPart = p.slice(0, -1);
    // `to` lies on a tile corner: its tile is taken on the mover's side (14,6), whose nearest road tile is (14,5)
    expect(roadPart.length).toBe(14); // tiles 1..14 of row 5
    for (const q of roadPart) expect(q.y).toBe(5.5);
    expect(roadPart[roadPart.length - 1]).toEqual({ x: 14.5, y: 5.5 });
  });

  it('road snaps an off-road start onto the road', () => {
    const { defs, grid } = setup();
    const p = findPath(grid, defs, 'road', { x: 3.5, y: 1.5 }, { x: 6.5, y: 5.5 })!;
    expect(p[0]).toEqual({ x: 3.5, y: 5.5 });
    expect(p[p.length - 1]).toEqual({ x: 6.5, y: 5.5 });
    expect(p.length).toBe(4);
  });

  it('road returns null when the road is cut', () => {
    const { defs, grid } = setup();
    occupy(grid, 99, 8, 5, 1, 1);
    expect(findPath(grid, defs, 'road', { x: 0.5, y: 5.5 }, { x: 15.5, y: 5.5 })).toBeNull();
    expect(findPath(grid, defs, 'road', { x: 0.5, y: 5.5 }, { x: 6.5, y: 5.5 })).not.toBeNull();
  });

  it('ground goes around obstacles without cutting corners', () => {
    const rows = [
      '................',
      '................',
      '.....#..........',
      '.....#..........',
      '.....#..........',
      '.....#..........',
      '.....#..........',
      '.....#..........',
      '.....#..........',
      '.....#..........',
    ];
    const { defs, grid } = setup(rows);
    const from = { x: 2.5, y: 8.5 };
    const to = { x: 8.5, y: 8.5 };
    const p = findPath(grid, defs, 'ground', from, to)!;
    expect(p).not.toBeNull();
    expect(p[p.length - 1]).toEqual(to);
    expectContiguous(p, from);
    for (const q of p) expect(groundCost(grid, defs, q.x, q.y)).not.toBeNull();
    // must pass over the wall top at row <= 1
    expect(Math.min(...p.map((q) => q.y))).toBeLessThan(2);
    // no diagonal step past the wall's top corner (5,2): (4,1)->(5,... ) etc.
    let prev = from;
    for (const q of p) {
      const dx = Math.floor(q.x) - Math.floor(prev.x), dy = Math.floor(q.y) - Math.floor(prev.y);
      if (dx !== 0 && dy !== 0) {
        expect(groundCost(grid, defs, Math.floor(prev.x) + dx, Math.floor(prev.y))).not.toBeNull();
        expect(groundCost(grid, defs, Math.floor(prev.x), Math.floor(prev.y) + dy)).not.toBeNull();
      }
      prev = q;
    }
  });

  it('ground prefers cheap terrain', () => {
    const input = tinyWorldInput();
    input.terrainTypes.push({ id: 'mud', char: 'm', name: 'Mud', groundCost: 10, color: '#753' });
    input.map.rows = [
      '................',
      '................',
      '................',
      '...mmmmmmmmm....',
      '...mmmmmmmmm....',
      '...mmmmmmmmm....',
      '...mmmmmmmmm....',
      '...mmmmmmmmm....',
      '................',
      '................',
    ];
    input.map.structures = [];
    const world = validateWorld(input).world!;
    const defs = buildDefIndex(world);
    const grid = createGrid(world, defs);
    const p = findPath(grid, defs, 'ground', { x: 1.5, y: 5.5 }, { x: 14.5, y: 5.5 })!;
    expect(p.some((q) => q.y < 3 || q.y >= 8)).toBe(true);
    expect(p.filter((q) => grid.terrain[Math.floor(q.y) * 16 + Math.floor(q.x)] === 4)).toEqual([]);
  });

  it('ground can enter an occupied goal (enemy HQ) but not other structures', () => {
    const { defs, grid } = setup(); // HQs not occupied by createGrid; occupy manually
    occupy(grid, 1, 0, 3, 2, 2);
    occupy(grid, 2, 14, 6, 2, 2);
    occupy(grid, 3, 12, 0, 1, 9); // a wall of structures, gap only at y=9
    const from = { x: 2.5, y: 3.5 };
    const to = { x: 15, y: 7 };
    const p = findPath(grid, defs, 'ground', from, to)!;
    expect(p).not.toBeNull();
    expect(p[p.length - 1]).toEqual(to);
    expectContiguous(p, from);
    expect(p.some((q) => tile(q) === '12,9')).toBe(true);
    for (const q of p.slice(0, -1)) {
      const occ = grid.occupancy[Math.floor(q.y) * 16 + Math.floor(q.x)];
      expect(occ === 0 || occ === 2).toBe(true);
    }
  });

  it('ground may start inside an occupied / impassable tile', () => {
    const { defs, grid } = setup();
    occupy(grid, 1, 0, 3, 2, 2);
    const p = findPath(grid, defs, 'ground', { x: 1, y: 4 }, { x: 5.5, y: 8.5 });
    expect(p).not.toBeNull();
  });

  it('ground returns null when enclosed', () => {
    const rows = [
      '................',
      '..###...........',
      '..#.#...........',
      '..###...........',
      '................',
      '================',
      '................',
      '................',
      '................',
      '................',
    ];
    const { defs, grid } = setup(rows);
    expect(findPath(grid, defs, 'ground', { x: 3.5, y: 2.5 }, { x: 10.5, y: 8.5 })).toBeNull();
    expect(findPath(grid, defs, 'ground', { x: 10.5, y: 8.5 }, { x: 3.5, y: 2.5 })).toBeNull();
  });

  it('same tile returns [to]', () => {
    const { defs, grid } = setup();
    expect(findPath(grid, defs, 'ground', { x: 3.1, y: 3.1 }, { x: 3.9, y: 3.2 })).toEqual([{ x: 3.9, y: 3.2 }]);
    expect(findPath(grid, defs, 'road', { x: 3.5, y: 5.5 }, { x: 3.5, y: 5.5 })).toEqual([{ x: 3.5, y: 5.5 }]);
  });

  it('cache returns copies and invalidates on grid.version', () => {
    const { defs, grid } = setup();
    const from = { x: 0.5, y: 5.5 }, to = { x: 15.5, y: 5.5 };
    const a = findPath(grid, defs, 'road', from, to)!;
    a[0].x = 999;
    a.push({ x: -1, y: -1 });
    const b = findPath(grid, defs, 'road', from, to)!;
    expect(b[0]).toEqual({ x: 1.5, y: 5.5 });
    expect(b[b.length - 1]).toEqual(to);
    expect(b).not.toBe(a);
    occupy(grid, 5, 7, 5, 1, 1);
    expect(findPath(grid, defs, 'road', from, to)).toBeNull();
  });

  it('separate grids do not share cache entries', () => {
    const g1 = setup();
    const g2 = setup();
    occupy(g2.grid, 9, 7, 5, 1, 1);
    occupy(g1.grid, 9, 3, 3, 1, 1); // same version, different blockage
    const from = { x: 0.5, y: 5.5 }, to = { x: 15.5, y: 5.5 };
    expect(findPath(g1.grid, g1.defs, 'road', from, to)).not.toBeNull();
    expect(findPath(g2.grid, g2.defs, 'road', from, to)).toBeNull();
  });

  it('handles a large open map quickly', () => {
    const input = tinyWorldInput();
    const W = 200, H = 200;
    input.map.width = W; input.map.height = H;
    input.map.rows = Array.from({ length: H }, (_, y) =>
      Array.from({ length: W }, (_, x) => (x % 20 === 10 && y < H - 2 ? '#' : '.')).join(''));
    input.map.buildZones = [];
    const world = validateWorld(input).world!;
    const defs = buildDefIndex(world);
    const grid = createGrid(world, defs);
    const t0 = performance.now();
    const p = findPath(grid, defs, 'ground', { x: 0.5, y: 0.5 }, { x: 199.5, y: 0.5 });
    expect(p).not.toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

it('tinyWorld helper parses', () => {
  expect(tinyWorld().map.width).toBe(16);
});

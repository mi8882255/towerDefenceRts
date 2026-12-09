import { describe, expect, it } from 'vitest';
import { buildDefIndex } from '../src/core/defs';
import {
  canPlace, createGrid, groundCost, inBounds, isRoad, occupy, release, terrainAt,
} from '../src/core/grid';
import { tinyWorld } from './helpers/tiny-world';

function setup() {
  const world = tinyWorld();
  const defs = buildDefIndex(world);
  const grid = createGrid(world, defs);
  return { world, defs, grid };
}

describe('grid', () => {
  it('builds terrain from rows', () => {
    const { defs, grid } = setup();
    expect(grid.width).toBe(16);
    expect(grid.height).toBe(10);
    expect(grid.version).toBe(0);
    expect(terrainAt(grid, defs, 4, 1).id).toBe('rock');
    expect(terrainAt(grid, defs, 10.7, 2.2).id).toBe('water');
    expect(terrainAt(grid, defs, 0, 0).id).toBe('grass');
    expect(() => terrainAt(grid, defs, 16, 0)).toThrow();
  });

  it('inBounds', () => {
    const { grid } = setup();
    expect(inBounds(grid, 0, 0)).toBe(true);
    expect(inBounds(grid, 15, 9)).toBe(true);
    expect(inBounds(grid, 16, 9)).toBe(false);
    expect(inBounds(grid, -1, 0)).toBe(false);
  });

  it('isRoad / groundCost', () => {
    const { defs, grid } = setup();
    expect(isRoad(grid, defs, 3, 5)).toBe(true);
    expect(isRoad(grid, defs, 3, 4)).toBe(false);
    expect(isRoad(grid, defs, -1, 5)).toBe(false);
    expect(groundCost(grid, defs, 0, 0)).toBe(1);
    expect(groundCost(grid, defs, 4, 1)).toBeNull();
    expect(groundCost(grid, defs, 10, 2)).toBeNull();
    expect(groundCost(grid, defs, 99, 2)).toBeNull();
  });

  it('occupy / release bump version and block tiles', () => {
    const { defs, grid } = setup();
    occupy(grid, 7, 2, 2, 2, 2);
    expect(grid.version).toBe(1);
    expect(groundCost(grid, defs, 3, 3)).toBeNull();
    expect(grid.occupancy[3 * 16 + 3]).toBe(7);
    release(grid, 7);
    expect(grid.version).toBe(2);
    expect(groundCost(grid, defs, 3, 3)).toBe(1);
  });

  it('canPlace checks bounds, terrain, road, occupancy, build zones', () => {
    const { world, defs, grid } = setup();
    expect(canPlace(grid, defs, world, 'player', 2, 1, 2, 2)).toBe(true);
    expect(canPlace(grid, defs, world, 'player', 3, 1, 2, 2)).toBe(false); // rock at (4,1)
    expect(canPlace(grid, defs, world, 'player', 2, 4, 1, 2)).toBe(false); // road
    expect(canPlace(grid, defs, world, 'player', 15, 9, 2, 1)).toBe(false); // out of bounds
    expect(canPlace(grid, defs, world, 'player', -1, 0, 1, 1)).toBe(false);
    expect(canPlace(grid, defs, world, 'player', 7, 0, 2, 1)).toBe(false); // crosses into enemy zone
    expect(canPlace(grid, defs, world, 'enemy', 8, 0, 2, 1)).toBe(true);
    expect(canPlace(grid, defs, world, 'enemy', 2, 1, 1, 1)).toBe(false);
    occupy(grid, 1, 2, 1, 1, 1);
    expect(canPlace(grid, defs, world, 'player', 2, 1, 2, 2)).toBe(false);
  });

  it('canPlace without zones for a side allows anywhere buildable', () => {
    const { world, defs, grid } = setup();
    world.map.buildZones = world.map.buildZones.filter((z) => z.side !== 'enemy');
    expect(canPlace(grid, defs, world, 'enemy', 2, 1, 1, 1)).toBe(true);
  });
});

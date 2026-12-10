/**
 * Tile grid: terrain lookup, structure occupancy and build checks.
 * Coordinates passed in are tile coordinates; floats are floored to the containing tile.
 */
import type { Side, TerrainTypeDef, World } from './schema';
import type { DefIndex, EntityId, Grid } from './types';

/**
 * Grid of the world map. Phase 16: `edits` (GameState.terrainEdits — finished terrain works) are applied over the map.
 */
export function createGrid(world: World, defs: DefIndex, edits?: Record<number, string>): Grid {
  const { width, height } = world.map;
  return { width, height, terrain: baseTerrain(world, defs, edits), occupancy: new Int32Array(width * height), version: 0 };
}

/** Terrain indices of the world map with terrain edits (tile index → terrain id; unknown ids / tiles ignored) applied. */
function baseTerrain(world: World, defs: DefIndex, edits?: Record<number, string>): Uint8Array {
  const { width, height, rows } = world.map;
  const terrain = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = rows[y] ?? '';
    for (let x = 0; x < width; x++) {
      // Unknown chars are rejected by validateWorld; fall back to terrain 0 defensively.
      terrain[y * width + x] = defs.terrainByChar.get(row[x] ?? '') ?? 0;
    }
  }
  if (edits) {
    for (const [k, id] of Object.entries(edits)) {
      const i = Number(k);
      const t = terrainIndex(defs, id);
      if (Number.isInteger(i) && i >= 0 && i < terrain.length && t >= 0) terrain[i] = t;
    }
  }
  return terrain;
}

/** Index of terrain type `id` in defs.terrainTypes, -1 if unknown. */
export function terrainIndex(defs: DefIndex, id: string): number {
  return defs.terrainTypes.findIndex((t) => t.id === id);
}

/**
 * Phase 16: resets grid.terrain to the world map plus `edits` (load / restart). The array is replaced, not
 * mutated, so caches keyed on its identity (pathfinding terrain costs, renderers) see the change.
 */
export function resetTerrain(grid: Grid, world: World, defs: DefIndex, edits?: Record<number, string>): void {
  grid.terrain = baseTerrain(world, defs, edits);
}

/**
 * Phase 16: sets the w×h tiles at (x, y) to terrain `id` (a finished terrain work): new terrain array (see
 * resetTerrain), grid.version++ (paths are recomputed). Returns the changed tile indices.
 */
export function setTerrain(grid: Grid, defs: DefIndex, x: number, y: number, w: number, h: number, id: string): number[] {
  const t = terrainIndex(defs, id);
  if (t < 0) return [];
  const terrain = grid.terrain.slice();
  const out: number[] = [];
  for (let ty = Math.max(0, y); ty < Math.min(grid.height, y + h); ty++) {
    for (let tx = Math.max(0, x); tx < Math.min(grid.width, x + w); tx++) {
      const i = ty * grid.width + tx;
      terrain[i] = t;
      out.push(i);
    }
  }
  grid.terrain = terrain;
  grid.version++;
  return out;
}

export function inBounds(grid: Grid, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < grid.width && y < grid.height;
}

/** Terrain of the tile containing (x, y). Throws if out of bounds — check inBounds first. */
export function terrainAt(grid: Grid, defs: DefIndex, x: number, y: number): TerrainTypeDef {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (!inBounds(grid, tx, ty)) throw new RangeError(`terrainAt: (${x}, ${y}) out of bounds`);
  return defs.terrainTypes[grid.terrain[ty * grid.width + tx]];
}

/** Road tile (by terrain). Out of bounds = false. Occupancy is not considered. */
export function isRoad(grid: Grid, defs: DefIndex, x: number, y: number): boolean {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (!inBounds(grid, tx, ty)) return false;
  return defs.terrainTypes[grid.terrain[ty * grid.width + tx]].isRoad;
}

/** Ground movement cost of the tile; null = impassable (terrain, structure, or out of bounds). */
export function groundCost(grid: Grid, defs: DefIndex, x: number, y: number): number | null {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (!inBounds(grid, tx, ty)) return null;
  const i = ty * grid.width + tx;
  if (grid.occupancy[i] !== 0) return null;
  return defs.terrainTypes[grid.terrain[i]].groundCost;
}

/**
 * Can `side` place a w×h structure with top-left tile (x, y)?
 * Whole footprint must be in bounds, buildable, non-road and free (phase 16: a terrain work — `defId` of a
 * building of kind 'terrain' — instead needs every tile's terrain in terrainWork.from; buildable / road ignored;
 * other terrain works are not in the grid: economy.terrainWorkAt). If the map has any
 * buildZones for this side, every footprint tile must lie inside one of them
 * (zones may be combined to cover a footprint).
 * With `defId` of a building that `needsResource` (phase 9), the footprint must also cover at
 * least one resource-deposit tile (terrain `resource`).
 */
export function canPlace(
  grid: Grid, defs: DefIndex, world: World, side: Side,
  x: number, y: number, w: number, h: number, defId?: string,
): boolean {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
  if (!inBounds(grid, x, y) || !inBounds(grid, x + w - 1, y + h - 1)) return false;
  const zones = world.map.buildZones.filter((z) => z.side === side).map((z) => z.rect);
  const bdef = defId !== undefined ? defs.buildings.get(defId) : undefined;
  const work = bdef?.kind === 'terrain' ? bdef.terrainWork : undefined;
  if (bdef?.kind === 'terrain' && !work) return false;
  for (let ty = y; ty < y + h; ty++) {
    for (let tx = x; tx < x + w; tx++) {
      const i = ty * grid.width + tx;
      if (grid.occupancy[i] !== 0) return false;
      const t = defs.terrainTypes[grid.terrain[i]];
      if (work) { if (!work.from.includes(t.id)) return false; }
      else if (!t.buildable || t.isRoad) return false;
      if (zones.length > 0 &&
          !zones.some((r) => tx >= r.x && tx < r.x + r.w && ty >= r.y && ty < r.y + r.h)) {
        return false;
      }
    }
  }
  if (defId !== undefined && defs.buildings.get(defId)?.needsResource && !coversResource(grid, defs, x, y, w, h)) {
    return false;
  }
  return true;
}

/** The w×h footprint at (x, y) covers at least one in-bounds resource-deposit tile. */
export function coversResource(grid: Grid, defs: DefIndex, x: number, y: number, w: number, h: number): boolean {
  for (let ty = Math.max(0, y); ty < Math.min(grid.height, y + h); ty++) {
    for (let tx = Math.max(0, x); tx < Math.min(grid.width, x + w); tx++) {
      if (defs.terrainTypes[grid.terrain[ty * grid.width + tx]].resource) return true;
    }
  }
  return false;
}

/** Marks the footprint as occupied by entityId (clipped to the map). */
export function occupy(grid: Grid, entityId: EntityId, x: number, y: number, w: number, h: number): void {
  for (let ty = Math.max(0, y); ty < Math.min(grid.height, y + h); ty++) {
    for (let tx = Math.max(0, x); tx < Math.min(grid.width, x + w); tx++) {
      grid.occupancy[ty * grid.width + tx] = entityId;
    }
  }
  grid.version++;
}

/** Frees every tile occupied by entityId. */
export function release(grid: Grid, entityId: EntityId): void {
  const occ = grid.occupancy;
  for (let i = 0; i < occ.length; i++) if (occ[i] === entityId) occ[i] = 0;
  grid.version++;
}

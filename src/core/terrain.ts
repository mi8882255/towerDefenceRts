/**
 * Terrain and mobility (ARCHITECTURE.md "Фаза 12" → 12a, 12f).
 *
 * A land unit crosses terrain by its mobility (foot / wheeled / tracked; missing on the def = road → wheeled,
 * ground → tracked). Tile cost = terrainTypes[].moveCost[mobility]: a time and fuel multiplier (1 = road speed,
 * 2 = half speed and double fuel per tile, null = impassable). A missing column = 1 on road tiles, else the
 * legacy groundCost. Structures are impassable.
 *
 * Path modes: a mobility, 'air' (straight line), or the legacy (rules.offRoad = false, classic tower defense)
 * modes 'road' (road tiles only, cost 1) and 'ground' (groundCost). Legacy modes and air don't scale speed / fuel.
 */
import type { Mobility, RulesDef, UnitDef } from './schema';
import type { DefIndex, Grid, Vec2 } from './types';

export type PathMode = Mobility | 'air' | 'road' | 'ground';

const MOBILITIES: readonly Mobility[] = ['foot', 'wheeled', 'tracked'];

/** The unit's mobility: def.mobility, else road → wheeled, ground → tracked; air units → 'air'. */
export function unitMobility(def: Pick<UnitDef, 'movement' | 'mobility'>): Mobility | 'air' {
  if (def.movement === 'air') return 'air';
  return def.mobility ?? (def.movement === 'road' ? 'wheeled' : 'tracked');
}

/**
 * How the unit paths under the world rules: offRoad (default) → its mobility; off → the legacy movement mode.
 * Phase 23: a roadOnly land unit (heavy truck) always paths in the 'road' mode (road tiles only, no off-road).
 */
export function pathMode(rules: Pick<RulesDef, 'offRoad'>, def: Pick<UnitDef, 'movement' | 'mobility'> & { roadOnly?: boolean }): PathMode {
  if (def.movement === 'air') return 'air';
  if (def.roadOnly) return 'road';
  return rules.offRoad === false ? def.movement : unitMobility(def);
}

/** Mode whose tile cost scales speed and fuel (a mobility); legacy modes and air move at full speed everywhere. */
export function scalesWithTerrain(mode: PathMode): mode is Mobility {
  return (MOBILITIES as readonly string[]).includes(mode);
}

/** Cost of terrain type index `t` for the mode, ignoring structures; null = impassable. */
export function terrainCost(defs: DefIndex, mode: PathMode, t: number): number | null {
  const tt = defs.terrainTypes[t];
  if (!tt) return null;
  switch (mode) {
    case 'air': return 1;
    case 'road': return tt.isRoad ? 1 : null;
    case 'ground': return tt.groundCost;
    default: {
      const c = tt.moveCost?.[mode];
      if (c !== undefined) return c;
      return tt.isRoad ? 1 : tt.groundCost;
    }
  }
}

/** Cost of tile (x, y) for the mode; null = impassable (terrain, structure, or out of bounds). */
export function tileCost(grid: Grid, defs: DefIndex, mode: PathMode, x: number, y: number): number | null {
  const tx = Math.floor(x), ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= grid.width || ty >= grid.height) return null;
  const i = ty * grid.width + tx;
  if (grid.occupancy[i] !== 0) return null;
  return terrainCost(defs, mode, grid.terrain[i]);
}

/** Smallest passable terrain cost of the mode (a lower bound for heuristics); 1 if nothing is passable. */
export function minTerrainCost(defs: DefIndex, mode: PathMode): number {
  let m = Infinity;
  for (let t = 0; t < defs.terrainTypes.length; t++) {
    const c = terrainCost(defs, mode, t);
    if (c !== null && c < m) m = c;
  }
  return Number.isFinite(m) ? m : 1;
}

/**
 * Speed / fuel multiplier where a mover of this mode stands: the terrain cost ignoring structures (a unit may be
 * inside its goal's or launch building's footprint); impassable terrain or out of bounds = 1. Always 1 for legacy
 * modes and air.
 */
export function moveCostAt(grid: Grid, defs: DefIndex, mode: PathMode, x: number, y: number): number {
  if (!scalesWithTerrain(mode)) return 1;
  const tx = Math.floor(x), ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= grid.width || ty >= grid.height) return 1;
  return terrainCost(defs, mode, grid.terrain[ty * grid.width + tx]) ?? 1;
}

/**
 * Time cost of a route from `from` through the path points (tiles at road speed): each segment's length × the
 * cost of the tile it ends in (terrain only, so a goal inside a footprint still counts). Legacy modes / air: length.
 */
export function routeCost(grid: Grid, defs: DefIndex, mode: PathMode, from: Vec2, path: Vec2[]): number {
  let n = 0, px = from.x, py = from.y;
  for (const q of path) {
    n += Math.hypot(q.x - px, q.y - py) * moveCostAt(grid, defs, mode, q.x, q.y);
    px = q.x; py = q.y;
  }
  return n;
}

/**
 * Centre of the free tile passable for the mode nearest (Euclidean, to tile centre) to p, or null. Ties: smaller y,
 * then smaller |dx| (the nearestRoadTile rule, mirror-safe for left/right mirrored maps).
 */
export function nearestPassableTile(grid: Grid, defs: DefIndex, mode: PathMode, p: Vec2): Vec2 | null {
  const cx = Math.min(grid.width - 1, Math.max(0, Math.floor(p.x)));
  const cy = Math.min(grid.height - 1, Math.max(0, Math.floor(p.y)));
  const maxR = Math.max(grid.width, grid.height);
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (let r = 0; r <= maxR; r++) {
    if (best && r - 0.5 > Math.sqrt(bestD)) break;
    for (let y = cy - r; y <= cy + r; y++) {
      if (y < 0 || y >= grid.height) continue;
      const edgeRow = y === cy - r || y === cy + r;
      for (let x = cx - r; x <= cx + r; x += edgeRow || r === 0 ? 1 : 2 * r) {
        if (x < 0 || x >= grid.width) continue;
        if (tileCost(grid, defs, mode, x, y) === null) continue;
        const dx = x + 0.5 - p.x, dy = y + 0.5 - p.y;
        const d = dx * dx + dy * dy;
        const tie = best !== null && Math.abs(d - bestD) < 1e-9 &&
          (y + 0.5 < best.y || (y + 0.5 === best.y && Math.abs(dx) < Math.abs(best.x - p.x)));
        if (d < bestD - 1e-9 || tie) { bestD = d; best = { x: x + 0.5, y: y + 0.5 }; }
      }
    }
  }
  return best;
}

/**
 * Phase 12e: terrain info for the hover tooltip and the help card (pure, no DOM).
 * Costs come from core/terrain.ts: a multiplier of time and fuel per tile (1 = road speed), null = impassable.
 */
import type { Mobility } from '../core/schema';
import { terrainCost } from '../core/terrain';
import type { DefIndex, Grid } from '../core/types';
import { camoQuality, type CamoQuality } from './terrain-work';

export const MOBILITIES: readonly Mobility[] = ['foot', 'wheeled', 'tracked'];

export interface TerrainInfo {
  index: number;
  /** terrain type def (name / loc for locName) */
  def: DefIndex['terrainTypes'][number];
  costs: Record<Mobility, number | null>;
  /** phase 16: camouflage quality from camoRevealMul (null = impossible, <1 good, >1 poor) */
  camo: CamoQuality;
  camoMul: number | null;
}

/** Terrain type index under a world point, or null outside the map. */
export function terrainIndexAt(grid: Grid, x: number, y: number): number | null {
  const tx = Math.floor(x), ty = Math.floor(y);
  if (!(tx >= 0 && ty >= 0 && tx < grid.width && ty < grid.height)) return null;
  return grid.terrain[ty * grid.width + tx];
}

export function terrainInfo(defs: DefIndex, index: number): TerrainInfo | null {
  const def = defs.terrainTypes[index];
  if (!def) return null;
  return {
    index, def,
    camo: camoQuality(def), camoMul: def.camoRevealMul === undefined ? 1 : def.camoRevealMul,
    costs: { foot: terrainCost(defs, 'foot', index), wheeled: terrainCost(defs, 'wheeled', index), tracked: terrainCost(defs, 'tracked', index) },
  };
}

/** "×1", "×2.5", or "✗" (impassable). */
export function formatCost(c: number | null): string {
  return c === null ? '✗' : `×${Math.round(c * 100) / 100}`;
}

/** Cost of every terrain type for one mobility (help card: where the unit goes slowly / cannot go). */
export function mobilityTerrainCosts(defs: DefIndex, mobility: Mobility): { id: string; def: TerrainInfo['def']; cost: number | null }[] {
  return defs.terrainTypes.map((def, i) => ({ id: def.id, def, cost: terrainCost(defs, mobility, i) }));
}

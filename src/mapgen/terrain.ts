/**
 * Terrain roles of a world, found by the properties of its terrain types (never by id):
 *   grass  — buildable, not a road, not a deposit, the cheapest ground cost;
 *   forest — buildable, passable, costlier than grass;
 *   road / bridge — isRoad (the cheapest one is the road; another isRoad type, if any, is the bridge);
 *   water / rock — impassable for ground units (the bluish one is water);
 *   ore    — resource deposit.
 */
import type { TerrainTypeDef } from '../core/schema';

export interface TerrainRoles {
  grass: string;
  forest?: string;
  road: string;
  bridge: string;
  water?: string;
  rock?: string;
  ore?: string;
}

function isBluish(color: string): boolean {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return false;
  const [r, g, b] = [1, 2, 3].map((i) => parseInt(m[i], 16));
  return b > r + 20 && b >= g;
}

export function terrainRoles(types: readonly TerrainTypeDef[]): TerrainRoles {
  const passable = types.filter((t) => t.groundCost !== null);
  const plain = passable.filter((t) => t.buildable && !t.isRoad && !t.resource);
  const grass = [...plain].sort((a, b) => a.groundCost! - b.groundCost!)[0];
  if (!grass) throw new Error('mapgen: the world has no plain buildable terrain (grass)');
  const forest = [...plain].filter((t) => t !== grass && t.groundCost! > grass.groundCost!).sort((a, b) => a.groundCost! - b.groundCost!)[0];
  const roads = passable.filter((t) => t.isRoad).sort((a, b) => a.groundCost! - b.groundCost!);
  if (!roads.length) throw new Error('mapgen: the world has no road terrain');
  const blocked = types.filter((t) => t.groundCost === null && !t.isRoad);
  let water: TerrainTypeDef | undefined = blocked.find((t) => isBluish(t.color));
  let rock: TerrainTypeDef | undefined = blocked.find((t) => t !== water);
  if (!water && blocked.length > 1) { water = blocked[0]; rock = blocked[1]; }
  const ore = types.find((t) => t.resource && t.groundCost !== null);
  return {
    grass: grass.char, forest: forest?.char, road: roads[0].char, bridge: (roads[1] ?? roads[0]).char,
    water: water?.char, rock: rock?.char, ore: ore?.char,
  };
}

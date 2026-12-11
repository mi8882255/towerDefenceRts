/**
 * Terrain roles of a world, found by the properties of its terrain types (never by id). Phase 12d: a type's cost per
 * mobility is moveCost[m], else 1 on roads, else groundCost; a type is "passable" for a mobility when that cost is not null.
 *   grass    — buildable, not a road, not a deposit, passable for all mobilities, the cheapest;
 *   forest   — buildable, passable for all, costlier than grass (with camoRevealMul < 1 when there are several such types);
 *   sand     — another buildable, passable, costlier type that does not hide camouflage (phase 17b);
 *   road / bridge — isRoad (the cheapest one is the road; another isRoad type, if any, is the bridge);
 *   water    — impassable for every mobility (the bluish one);
 *   rock     — mountains: not passable for vehicles (wheeled, tracked), foot may cross slowly (or nobody, in older worlds);
 *   swamp    — passable for tracked (and foot) but not for wheeled; not bluish;
 *   ford     — bluish and passable for some mobility (shallows: foot / tracked cross, wheels do not);
 *   ore      — resource deposit.
 */
import type { Mobility, TerrainTypeDef } from '../core/schema';

export interface TerrainRoles {
  grass: string;
  forest?: string;
  /** phase 17b: a second plain buildable terrain without the forest's camouflage (sand); painted only by the large layout */
  sand?: string;
  road: string;
  bridge: string;
  water?: string;
  rock?: string;
  swamp?: string;
  ford?: string;
  ore?: string;
}

const MOBS: readonly Mobility[] = ['foot', 'wheeled', 'tracked'];

/** Cost of the terrain type for the mobility (null = impassable). */
export function costOf(t: TerrainTypeDef, m: Mobility): number | null {
  const c = t.moveCost?.[m];
  if (c !== undefined) return c;
  return t.isRoad ? 1 : t.groundCost;
}

function isBluish(color: string): boolean {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return false;
  const [r, g, b] = [1, 2, 3].map((i) => parseInt(m[i], 16));
  return b > r + 20 && b >= g;
}

export function terrainRoles(types: readonly TerrainTypeDef[]): TerrainRoles {
  const costs = (t: TerrainTypeDef) => MOBS.map((m) => costOf(t, m));
  const allPass = (t: TerrainTypeDef) => costs(t).every((c) => c !== null);
  const nonePass = (t: TerrainTypeDef) => costs(t).every((c) => c === null);
  const sum = (t: TerrainTypeDef) => costs(t).reduce<number>((a, c) => a + (c ?? 0), 0);
  const passable = types.filter(allPass);
  const plain = passable.filter((t) => t.buildable && !t.isRoad && !t.resource);
  const grass = [...plain].sort((a, b) => sum(a) - sum(b))[0];
  if (!grass) throw new Error('mapgen: the world has no plain buildable terrain (grass)');
  const costlier = [...plain].filter((t) => t !== grass && sum(t) > sum(grass)).sort((a, b) => sum(a) - sum(b));
  // forest: the one that hides camouflage (camoRevealMul < 1); else the cheapest costlier type. Sand: the next one (never hides)
  const forest = costlier.find((t) => (t.camoRevealMul ?? 1) < 1) ?? costlier[0];
  const sand = costlier.find((t) => t !== forest && (t.camoRevealMul ?? 1) >= 1);
  const roads = passable.filter((t) => t.isRoad).sort((a, b) => sum(a) - sum(b));
  if (!roads.length) throw new Error('mapgen: the world has no road terrain');
  const others = types.filter((t) => !t.isRoad && !allPass(t));
  const blocked = others.filter(nonePass);
  const partial = others.filter((t) => !nonePass(t));
  let water: TerrainTypeDef | undefined = blocked.find((t) => isBluish(t.color));
  let rock: TerrainTypeDef | undefined = blocked.find((t) => t !== water);
  if (!water && blocked.length > 1) { water = blocked[0]; rock = blocked[1]; }
  const ford = partial.find((t) => isBluish(t.color));
  const swamp = partial.find((t) => t !== ford && costOf(t, 'tracked') !== null && costOf(t, 'wheeled') === null);
  const mountain = partial.find((t) => t !== ford && t !== swamp && costOf(t, 'wheeled') === null && costOf(t, 'tracked') === null);
  rock = mountain ?? rock;
  const ore = types.find((t) => t.resource && allPass(t));
  return {
    grass: grass.char, forest: forest?.char, sand: sand?.char, road: roads[0].char, bridge: (roads[1] ?? roads[0]).char,
    water: water?.char, rock: rock?.char, swamp: swamp?.char, ford: ford?.char, ore: ore?.char,
  };
}

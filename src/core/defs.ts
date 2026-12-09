/** Id-indexed lookup maps built once from the World arrays. */
import type { World } from './schema';
import type { DefIndex } from './types';

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const m = new Map<string, T>();
  for (const it of items) m.set(it.id, it);
  return m;
}

export function buildDefIndex(world: World): DefIndex {
  const terrainByChar = new Map<string, number>();
  world.terrainTypes.forEach((t, i) => terrainByChar.set(t.char, i));
  return {
    armorClasses: byId(world.armorClasses),
    ammoTypes: byId(world.ammoTypes),
    weapons: byId(world.weapons),
    towers: byId(world.towers),
    units: byId(world.units),
    buildings: byId(world.buildings),
    upgrades: byId(world.upgrades),
    terrainTypes: world.terrainTypes,
    terrainByChar,
  };
}

/** Footprint of a structure def in tiles. Towers are always 1x1; buildings use w/h. */
export function footprint(defs: DefIndex, defId: string): { w: number; h: number } | null {
  if (defs.towers.has(defId)) return { w: 1, h: 1 };
  const b = defs.buildings.get(defId);
  return b ? { w: b.w, h: b.h } : null;
}

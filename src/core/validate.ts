/**
 * World validation: zod schema parse + cross-reference checks.
 * All errors are human-readable strings prefixed with a JSON-ish path,
 * e.g. "weapons[2].ammoTypes[0]: unknown ammo type 'x'".
 */
import { WorldSchema, type World } from './schema';

export interface ValidationResult { ok: boolean; world?: World; errors: string[] }

/** Formats a zod/our path as `a.b[2].c`. */
function fmtPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += out ? `.${String(p)}` : String(p);
  }
  return out || '(root)';
}

export function validateWorld(json: unknown): ValidationResult {
  const parsed = WorldSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${fmtPath(i.path)}: ${i.message}`),
    };
  }
  const world = parsed.data;
  const errors = crossCheck(world);
  return errors.length ? { ok: false, errors } : { ok: true, world, errors: [] };
}

function crossCheck(w: World): string[] {
  const errors: string[] = [];
  const err = (path: string, msg: string) => errors.push(`${path}: ${msg}`);

  // ---- unique ids per collection
  const idSet = (name: string, items: readonly { id: string }[]): Set<string> => {
    const s = new Set<string>();
    items.forEach((it, i) => {
      if (s.has(it.id)) err(`${name}[${i}].id`, `duplicate id '${it.id}'`);
      s.add(it.id);
    });
    return s;
  };
  const armor = idSet('armorClasses', w.armorClasses);
  const ammo = idSet('ammoTypes', w.ammoTypes);
  const weapons = idSet('weapons', w.weapons);
  const towers = idSet('towers', w.towers);
  const units = idSet('units', w.units);
  const buildings = idSet('buildings', w.buildings);
  const upgrades = idSet('upgrades', w.upgrades);
  const terrains = idSet('terrainTypes', w.terrainTypes);
  const spawns = idSet('map.spawns', w.map.spawns);

  // Tower/unit/building ids share a namespace for structure defIds and unlock effects,
  // so a collision between collections would be ambiguous.
  const defOwner = new Map<string, string>();
  for (const [name, set] of [['towers', towers], ['units', units], ['buildings', buildings]] as const) {
    for (const id of set) {
      const prev = defOwner.get(id);
      if (prev) err(name, `id '${id}' is also used in ${prev}`);
      else defOwner.set(id, name);
    }
  }

  // ---- terrain
  const chars = new Set<string>();
  w.terrainTypes.forEach((t, i) => {
    if (chars.has(t.char)) err(`terrainTypes[${i}].char`, `duplicate terrain char '${t.char}'`);
    chars.add(t.char);
  });
  // Grid.terrain is a Uint8Array of terrain indices.
  if (w.terrainTypes.length > 256) err('terrainTypes', 'at most 256 terrain types are supported');

  // ---- defs
  w.ammoTypes.forEach((a, i) => {
    for (const k of Object.keys(a.vsArmor)) {
      if (!armor.has(k)) err(`ammoTypes[${i}].vsArmor.${k}`, `unknown armor class '${k}'`);
    }
  });
  w.weapons.forEach((wp, i) => {
    wp.ammoTypes.forEach((a, j) => {
      if (!ammo.has(a)) err(`weapons[${i}].ammoTypes[${j}]`, `unknown ammo type '${a}'`);
    });
    if (wp.minRange > wp.range) err(`weapons[${i}].minRange`, `minRange ${wp.minRange} > range ${wp.range}`);
  });

  const checkCombatant = (
    name: string,
    defs: readonly { armorClass: string; weapons: string[]; upgrades?: string[] }[],
  ) => {
    defs.forEach((d, i) => {
      if (!armor.has(d.armorClass)) err(`${name}[${i}].armorClass`, `unknown armor class '${d.armorClass}'`);
      d.weapons.forEach((x, j) => {
        if (!weapons.has(x)) err(`${name}[${i}].weapons[${j}]`, `unknown weapon '${x}'`);
      });
      d.upgrades?.forEach((x, j) => {
        if (!upgrades.has(x)) err(`${name}[${i}].upgrades[${j}]`, `unknown upgrade '${x}'`);
      });
    });
  };
  checkCombatant('towers', w.towers);
  checkCombatant('units', w.units);
  checkCombatant('buildings', w.buildings);

  w.buildings.forEach((b, i) => {
    b.produces.forEach((a, j) => {
      if (!ammo.has(a)) err(`buildings[${i}].produces[${j}]`, `unknown ammo type '${a}'`);
    });
    if (b.truckUnit !== undefined && !units.has(b.truckUnit)) {
      err(`buildings[${i}].truckUnit`, `unknown unit '${b.truckUnit}'`);
    }
    // phase 16: terrain works
    if (b.kind === 'terrain' && !b.terrainWork) err(`buildings[${i}].terrainWork`, "required for kind 'terrain'");
    if (b.terrainWork) {
      if (b.kind !== 'terrain') err(`buildings[${i}].terrainWork`, "only allowed for kind 'terrain'");
      if (!terrains.has(b.terrainWork.to)) err(`buildings[${i}].terrainWork.to`, `unknown terrain type '${b.terrainWork.to}'`);
      b.terrainWork.from.forEach((t, j) => {
        if (!terrains.has(t)) err(`buildings[${i}].terrainWork.from[${j}]`, `unknown terrain type '${t}'`);
      });
    }
    if (b.engineerUnit !== undefined) {
      const u = w.units.find((x) => x.id === b.engineerUnit);
      if (!u) err(`buildings[${i}].engineerUnit`, `unknown unit '${b.engineerUnit}'`);
      else if (u.behavior !== 'engineer') err(`buildings[${i}].engineerUnit`, `unit '${b.engineerUnit}' is not an engineer (behavior must be 'engineer')`);
    }
  });

  // ---- construction rules
  const cr = w.rules.construction;
  if (cr.materialsAmmoType !== undefined && !ammo.has(cr.materialsAmmoType)) {
    err('rules.construction.materialsAmmoType', `unknown ammo type '${cr.materialsAmmoType}'`);
  } else if (cr.materials) {
    if (cr.materialsAmmoType === undefined) {
      err('rules.construction.materialsAmmoType', 'required when rules.construction.materials is on');
    } else if (!w.buildings.some((b) => b.kind === 'factory' && b.produces.includes(cr.materialsAmmoType!))) {
      err('rules.construction.materialsAmmoType', `no factory produces '${cr.materialsAmmoType}'`);
    }
  }

  // ---- fuel rules (phase 8)
  const fr = w.rules.fuel;
  if (fr.ammoType !== undefined && !ammo.has(fr.ammoType)) {
    err('rules.fuel.ammoType', `unknown ammo type '${fr.ammoType}'`);
  } else if (fr.enabled) {
    if (fr.ammoType === undefined) {
      err('rules.fuel.ammoType', 'required when rules.fuel.enabled is on');
    } else if (!w.buildings.some((b) => b.kind === 'factory' && b.produces.includes(fr.ammoType!))) {
      err('rules.fuel.ammoType', `no factory produces '${fr.ammoType}'`);
    }
  }

  // ---- launch buildings (phase 8)
  w.units.forEach((u, i) => {
    if (u.requiresBuilding === undefined || buildings.has(u.requiresBuilding)) return;
    const other = defOwner.get(u.requiresBuilding);
    err(`units[${i}].requiresBuilding`, other
      ? `'${u.requiresBuilding}' is not a building (it is in ${other})`
      : `unknown building '${u.requiresBuilding}'`);
  });

  // ---- upgrades
  const kindSets = { tower: towers, unit: units, building: buildings } as const;
  w.upgrades.forEach((u, i) => {
    const p = `upgrades[${i}]`;
    u.requires.forEach((r, j) => {
      if (!upgrades.has(r)) err(`${p}.requires[${j}]`, `unknown upgrade '${r}'`);
      else if (r === u.id) err(`${p}.requires[${j}]`, `upgrade requires itself`);
    });
    u.appliesTo.ids.forEach((id, j) => {
      const k = u.appliesTo.kind;
      const ok = k === 'any' ? defOwner.has(id) : kindSets[k].has(id);
      if (!ok) err(`${p}.appliesTo.ids[${j}]`, `unknown ${k === 'any' ? 'def' : k} '${id}'`);
    });
    u.effects.forEach((e, j) => {
      const ep = `${p}.effects[${j}]`;
      switch (e.type) {
        case 'addWeapon':
          if (!weapons.has(e.weaponId)) err(`${ep}.weaponId`, `unknown weapon '${e.weaponId}'`);
          break;
        case 'addAmmoType':
          if (!ammo.has(e.ammoTypeId)) err(`${ep}.ammoTypeId`, `unknown ammo type '${e.ammoTypeId}'`);
          break;
        case 'unlock':
          if (!defOwner.has(e.defId)) err(`${ep}.defId`, `unknown tower/unit/building '${e.defId}'`);
          if (u.scope !== 'global') err(`${ep}`, `unlock effects are only allowed in global upgrades`);
          break;
        default:
          break;
      }
    });
  });

  // ---- map
  const m = w.map;
  if (m.rows.length !== m.height) err('map.rows', `expected ${m.height} rows, got ${m.rows.length}`);
  m.rows.forEach((row, y) => {
    if (row.length !== m.width) err(`map.rows[${y}]`, `expected ${m.width} chars, got ${row.length}`);
    const bad = new Set<string>();
    for (const c of row) if (!chars.has(c)) bad.add(c);
    for (const c of bad) err(`map.rows[${y}]`, `unknown terrain char '${c}'`);
  });
  const inMap = (x: number, y: number, wd: number, ht: number) =>
    x >= 0 && y >= 0 && x + wd <= m.width && y + ht <= m.height;

  m.spawns.forEach((s, i) => {
    if (!(s.x < m.width && s.y < m.height)) err(`map.spawns[${i}]`, `(${s.x}, ${s.y}) is out of map bounds`);
  });

  // Structures: def must exist, footprint in bounds, no overlaps between pre-placed structures.
  const taken = new Map<number, number>(); // tile index -> structure index
  m.structures.forEach((s, i) => {
    const p = `map.structures[${i}]`;
    const b = w.buildings.find((d) => d.id === s.defId);
    const isTower = towers.has(s.defId);
    if (!b && !isTower) {
      err(`${p}.defId`, `unknown tower/building '${s.defId}'`);
      return;
    }
    const fw = b ? b.w : 1;
    const fh = b ? b.h : 1;
    if (b?.kind === 'terrain') {
      err(`${p}.defId`, `'${s.defId}' is a terrain work: it cannot be pre-placed (edit the map instead)`);
      return;
    }
    if (!inMap(s.x, s.y, fw, fh)) {
      err(p, `footprint ${fw}x${fh} at (${s.x}, ${s.y}) is out of map bounds`);
      return;
    }
    // phase 9: a needsResource building must cover at least one resource-deposit tile.
    if (b?.needsResource && m.rows.length === m.height) {
      let found = false;
      for (let y = s.y; y < s.y + fh && !found; y++) {
        for (let x = s.x; x < s.x + fw && !found; x++) {
          if (w.terrainTypes.find((t) => t.char === m.rows[y]?.[x])?.resource) found = true;
        }
      }
      if (!found) err(p, `'${s.defId}' needs a resource deposit: its footprint at (${s.x}, ${s.y}) covers no resource tile`);
    }
    for (let y = s.y; y < s.y + fh; y++) {
      for (let x = s.x; x < s.x + fw; x++) {
        const k = y * m.width + x;
        const other = taken.get(k);
        if (other !== undefined) {
          err(p, `overlaps map.structures[${other}] at (${x}, ${y})`);
          return;
        }
        taken.set(k, i);
      }
    }
  });

  m.buildZones.forEach((z, i) => {
    const r = z.rect;
    if (!inMap(r.x, r.y, r.w, r.h)) err(`map.buildZones[${i}].rect`, `rect is out of map bounds`);
  });

  // ---- waves
  w.waves.forEach((wv, i) => {
    if (!spawns.has(wv.spawnId)) err(`waves[${i}].spawnId`, `unknown spawn '${wv.spawnId}'`);
    if (!wv.groups.length && !wv.builds.length) err(`waves[${i}]`, 'a wave needs at least one unit group or build');
    wv.groups.forEach((g, j) => {
      if (!units.has(g.unitId)) err(`waves[${i}].groups[${j}].unitId`, `unknown unit '${g.unitId}'`);
    });
    wv.builds.forEach((b, j) => {
      const p = `waves[${i}].builds[${j}]`;
      const bd = w.buildings.find((d) => d.id === b.defId);
      if (!bd && !towers.has(b.defId)) { err(`${p}.defId`, `unknown tower/building '${b.defId}'`); return; }
      const fw = bd ? bd.w : 1;
      const fh = bd ? bd.h : 1;
      if (!inMap(b.x, b.y, fw, fh)) err(p, `footprint ${fw}x${fh} at (${b.x}, ${b.y}) is out of map bounds`);
    });
  });

  return errors;
}

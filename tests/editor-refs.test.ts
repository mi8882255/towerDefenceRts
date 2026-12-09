import { describe, it, expect } from 'vitest';
import defaultWorld from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import {
  blankAt, blankItem, duplicateItem, findReferences, idFieldCollection, refOptions, refTargets,
  renameId, uniqueId, type Collection,
} from '../src/editor/refs';
import { schemaAt, setAt, worldJsonSchema, blankFromSchema, fmtPath } from '../src/editor/json-schema';

const fresh = (): any => structuredClone(defaultWorld);

describe('ref map', () => {
  it('resolves reference targets by path', () => {
    const w = fresh();
    expect(refTargets(w, ['towers', 0, 'armorClass'])).toEqual(['armorClasses']);
    expect(refTargets(w, ['units', 2, 'weapons', 1])).toEqual(['weapons']);
    expect(refTargets(w, ['weapons', 0, 'ammoTypes', 0])).toEqual(['ammoTypes']);
    expect(refTargets(w, ['ammoTypes', 0, 'vsArmor', 'heavy'], true)).toEqual(['armorClasses']);
    expect(refTargets(w, ['ammoTypes', 0, 'vsArmor', 'heavy'])).toBeNull();
    expect(refTargets(w, ['buildings', 0, 'truckUnit'])).toEqual(['units']);
    expect(refTargets(w, ['waves', 0, 'spawnId'])).toEqual(['spawns']);
    expect(refTargets(w, ['waves', 0, 'groups', 0, 'unitId'])).toEqual(['units']);
    expect(refTargets(w, ['upgrades', 0, 'effects', 0, 'defId'])).toEqual(['towers', 'units', 'buildings']);
    expect(refTargets(w, ['towers', 0, 'name'])).toBeNull();
    // appliesTo.ids depends on appliesTo.kind
    w.upgrades[0].appliesTo = { kind: 'unit', ids: ['x'] };
    expect(refTargets(w, ['upgrades', 0, 'appliesTo', 'ids', 0])).toEqual(['units']);
    w.upgrades[0].appliesTo = { kind: 'any', ids: ['x'] };
    expect(refTargets(w, ['upgrades', 0, 'appliesTo', 'ids', 0])).toEqual(['towers', 'units', 'buildings']);
    expect(refOptions(w, ['waves', 0, 'spawnId'])!.map((o) => o.id)).toEqual(w.map.spawns.map((s: any) => s.id));
  });

  it('every id string referenced in the default world resolves (cross-check consistency)', () => {
    expect(validateWorld(fresh()).ok).toBe(true);
  });
});

describe('rename', () => {
  it('renaming a weapon id updates towers/units/buildings/upgrades refs and stays valid', () => {
    const w = fresh();
    w.upgrades.push({
      id: 'up_test', name: 'T', cost: 1, scope: 'global',
      effects: [{ type: 'addWeapon', weaponId: w.weapons[0].id }],
    });
    const oldId: string = w.weapons[0].id;
    const before = findReferences(w, 'weapons', oldId);
    expect(before.length).toBeGreaterThan(1);
    const kinds = new Set(before.map((h) => h.path[0]));
    expect(kinds.has('upgrades')).toBe(true);

    const n = renameId(w, 'weapons', oldId, 'renamed_gun');
    expect(n).toBe(before.length);
    expect(w.weapons[0].id).toBe('renamed_gun');
    expect(findReferences(w, 'weapons', oldId)).toEqual([]);
    expect(findReferences(w, 'weapons', 'renamed_gun').length).toBe(before.length);
    expect(w.upgrades.at(-1).effects[0].weaponId).toBe('renamed_gun');
    const r = validateWorld(w);
    expect(r.errors).toEqual([]);
  });

  it('renames record keys (vsArmor) preserving order, and spawn ids in waves', () => {
    const w = fresh();
    const ammo = w.ammoTypes.find((a: any) => Object.keys(a.vsArmor ?? {}).length > 1);
    expect(ammo).toBeTruthy();
    const keys = Object.keys(ammo.vsArmor);
    const armorId = keys[0];
    renameId(w, 'armorClasses', armorId, 'armor_x');
    expect(Object.keys(ammo.vsArmor)).toEqual(['armor_x', ...keys.slice(1)]);

    const spawnId = w.waves[0].spawnId;
    renameId(w, 'spawns', spawnId, 'sp_new');
    expect(w.waves[0].spawnId).toBe('sp_new');
    expect(w.map.spawns.some((s: any) => s.id === 'sp_new')).toBe(true);
    expect(validateWorld(w).errors).toEqual([]);
  });

  it('can rename without touching references', () => {
    const w = fresh();
    const oldId = w.weapons[0].id;
    expect(renameId(w, 'weapons', oldId, 'zzz', false)).toBe(0);
    expect(findReferences(w, 'weapons', oldId).length).toBeGreaterThan(0);
    expect(validateWorld(w).ok).toBe(false);
  });
});

describe('reference finder', () => {
  it('lists usages of a unit across waves and buildings', () => {
    const w = fresh();
    const unitId = w.waves[0].groups[0].unitId;
    const hits = findReferences(w, 'units', unitId);
    expect(hits.some((h) => fmtPath(h.path) === 'waves[0].groups[0].unitId')).toBe(true);
    for (const h of hits) expect(h.value).toBe(unitId);
  });

  it('lists vsArmor keys as armor class usages', () => {
    const w = fresh();
    const i = w.ammoTypes.findIndex((a: any) => Object.keys(a.vsArmor ?? {}).length);
    const key = Object.keys(w.ammoTypes[i].vsArmor)[0];
    const hits = findReferences(w, 'armorClasses', key);
    expect(hits.some((h) => h.key && fmtPath(h.path) === `ammoTypes[${i}].vsArmor.${key}`)).toBe(true);
  });

  it('returns nothing for an unused id', () => {
    expect(findReferences(fresh(), 'weapons', 'nope')).toEqual([]);
  });
});

describe('blank items', () => {
  const colls: Collection[] = ['armorClasses', 'ammoTypes', 'weapons', 'towers', 'units', 'buildings', 'upgrades', 'terrainTypes'];

  it.each(colls)('blank %s keeps the default world valid', (coll) => {
    const w = fresh();
    const item = blankItem(w, coll);
    const arr = coll === 'upgrades' ? (w.upgrades ??= []) : w[coll];
    arr.push(item);
    expect(validateWorld(w).errors).toEqual([]);
    // a second one gets a different id
    const item2 = blankItem(w, coll);
    expect(item2.id).not.toBe(item.id);
    arr.push(item2);
    expect(validateWorld(w).errors).toEqual([]);
  });

  it.each(colls)('duplicated %s gets a unique id and stays valid', (coll) => {
    const w = fresh();
    const copy = duplicateItem(w, coll, 0)!;
    expect(copy.id).not.toBe(w[coll][0].id);
    w[coll].push(copy);
    expect(validateWorld(w).errors).toEqual([]);
  });

  it('blank wave and blank upgrade effect validate', () => {
    const w = fresh();
    w.waves.push(blankAt(w, ['waves', w.waves.length]));
    w.upgrades[0].effects.push(blankAt(w, ['upgrades', 0, 'effects', 1]));
    expect(validateWorld(w).errors).toEqual([]);
  });

  it('uniqueId respects the shared tower/unit/building namespace', () => {
    const w = fresh();
    const unitId = w.units[0].id;
    expect(uniqueId(w, 'towers', unitId)).not.toBe(unitId);
    expect(uniqueId(w, 'weapons', 'fresh_id')).toBe('fresh_id');
  });

  it('idFieldCollection recognises item id fields only', () => {
    expect(idFieldCollection(['weapons', 2, 'id'])).toBe('weapons');
    expect(idFieldCollection(['map', 'spawns', 0, 'id'])).toBe('spawns');
    expect(idFieldCollection(['weapons', 2, 'name'])).toBeNull();
    expect(idFieldCollection(['upgrades', 0, 'effects', 0, 'id'])).toBeNull();
  });
});

describe('json-schema helpers', () => {
  it('schemaAt descends into unions by the current value', () => {
    const root = worldJsonSchema();
    const w = fresh();
    w.upgrades[0].effects[0] = { type: 'addWeapon', weaponId: 'x' };
    expect(schemaAt(root, ['upgrades', 0, 'effects', 0, 'weaponId'], w)?.type).toBe('string');
    expect(schemaAt(root, ['terrainTypes', 0, 'groundCost'], w)).toBeTruthy();
    expect(schemaAt(root, ['ammoTypes', 0, 'vsArmor', 'anything'], w)?.type).toBe('number');
  });

  it('setAt creates missing containers from defaults and deletes keys', () => {
    const root = worldJsonSchema();
    const w: any = { };
    setAt(w, ['rules', 'startMoney', 'player'], 999, (p) => schemaAt(root, p)?.default);
    expect(w.rules.startMoney).toEqual({ player: 999, enemy: 0 });
    setAt(w, ['rules', 'startMoney'], undefined);
    expect(w.rules.startMoney).toBeUndefined();
  });

  it('a blank world from the schema has every required top-level key', () => {
    const b: any = blankFromSchema(worldJsonSchema());
    for (const k of ['formatVersion', 'meta', 'armorClasses', 'ammoTypes', 'weapons', 'map']) expect(b).toHaveProperty(k);
  });
});

import type { World } from '../../src/core/schema';

/** Every id the world refers to, by collection (what validateWorld resolves, spelled out). */
export function references(w: World): { coll: 'towers' | 'units' | 'buildings' | 'weapons' | 'ammoTypes' | 'upgrades' | 'structures'; id: string; at: string }[] {
  const out: ReturnType<typeof references> = [];
  w.waves.forEach((wv, i) => {
    wv.groups.forEach((g) => out.push({ coll: 'units', id: g.unitId, at: `waves[${i}]` }));
    wv.builds.forEach((b) => out.push({ coll: 'structures', id: b.defId, at: `waves[${i}].builds` }));
  });
  w.map.structures.forEach((s, i) => out.push({ coll: 'structures', id: s.defId, at: `map.structures[${i}]` }));
  for (const d of [...w.towers, ...w.units, ...w.buildings]) {
    d.weapons.forEach((id) => out.push({ coll: 'weapons', id, at: d.id }));
    ('upgrades' in d ? d.upgrades : []).forEach((id) => out.push({ coll: 'upgrades', id, at: d.id }));
  }
  for (const u of w.units) if (u.requiresBuilding) out.push({ coll: 'buildings', id: u.requiresBuilding, at: u.id });
  for (const b of w.buildings) {
    if (b.truckUnit) out.push({ coll: 'units', id: b.truckUnit, at: b.id });
    b.produces.forEach((id) => out.push({ coll: 'ammoTypes', id, at: b.id }));
  }
  for (const wp of w.weapons) wp.ammoTypes.forEach((id) => out.push({ coll: 'ammoTypes', id, at: wp.id }));
  for (const up of w.upgrades) {
    up.requires.forEach((id) => out.push({ coll: 'upgrades', id, at: up.id }));
    for (const f of up.effects) {
      if (f.type === 'addWeapon') out.push({ coll: 'weapons', id: f.weaponId, at: up.id });
      if (f.type === 'addAmmoType') out.push({ coll: 'ammoTypes', id: f.ammoTypeId, at: up.id });
      if (f.type === 'unlock') out.push({ coll: 'structures', id: f.defId, at: up.id }); // (or a unit: checked below)
    }
  }
  if (w.rules.fuel.enabled && w.rules.fuel.ammoType) out.push({ coll: 'ammoTypes', id: w.rules.fuel.ammoType, at: 'rules.fuel' });
  return out;
}

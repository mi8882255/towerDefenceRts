// Phase 13e: the RTS overlay. RTS worlds (demo, duel/mapgen via the demo, arcade 06/09/10) play with construction crews, materials
// delivered by trucks and timed unit production; tower-defense worlds keep the old instant numbers. The base defs stay in
// tools/demo-defs.json (TD values); this module re-times them for RTS worlds. Pure functions, no I/O (except the DEFS lookup for the ammo type).

/** [buildTime s, crew, materials] — materials are trucks' loads of 100 */
export const RTS_STRUCTURES = {
  mg_nest: [30, 2, 100], cannon_tower: [60, 2, 200], flak_tower: [40, 2, 150], missile_tower: [90, 2, 300],
  ammo_factory: [90, 4, 300], munitions_plant: [90, 3, 300], refinery: [90, 3, 300], depot: [60, 3, 200], barracks: [60, 3, 250],
  airfield: [120, 4, 400], extractor: [50, 2, 200], lab: [80, 3, 300],
};
/** produceTime, seconds */
export const RTS_PRODUCE = {
  infantry: 2.5, buggy: 12, apc: 15, supply_truck: 10, tank: 28, attack_plane: 45, bomber: 45, stealth_drone: 45, supply_heli: 30,
};

/** Re-times towers / buildings / units of a defs object ({ towers, buildings, units, ammoTypes }) in place. Idempotent. */
export function rtsDefs(defs, materialsAmmo) {
  for (const coll of ['towers', 'buildings']) for (const d of defs[coll]) {
    const t = RTS_STRUCTURES[d.id];
    if (t) [d.buildTime, d.crew, d.materials] = t;
  }
  for (const u of defs.units) {
    if (RTS_PRODUCE[u.id] !== undefined) u.produceTime = RTS_PRODUCE[u.id];
    if (u.id === 'infantry' && !(u.abilities ?? []).includes('build')) u.abilities = [...(u.abilities ?? []), 'build'];
  }
  if (materialsAmmo && !defs.ammoTypes.some((a) => a.id === 'materials')) defs.ammoTypes.push(structuredClone(materialsAmmo));
  for (const b of defs.buildings) if (b.kind === 'factory' && !b.produces.includes('materials')) b.produces.push('materials');
  return defs;
}

/** Rules of an RTS world: crews + materials + timed production, structures may stand anywhere (the caller empties buildZones). */
export function rtsRules(rules) {
  rules.construction = {
    ...(rules.construction ?? {}), materials: true, materialsAmmoType: 'materials', repair: false,
    crews: { enabled: true, recruit: true, guardAfter: true },
  };
  rules.production = { enabled: true, maxQueue: 20 };
  return rules;
}

/**
 * Starting builders of a side: a free wave at t = 0 that starts `sites` ([defId, x, y]) and spawns `count` builder infantry;
 * the free builders are recruited by the sites and stay as their guards afterwards.
 */
export function startBuildersWave(side, spawnId, builderId, count, sites) {
  return {
    at: 0, side, spawnId, groups: [{ unitId: builderId, count, interval: 0.5 }],
    builds: sites.map(([defId, x, y]) => ({ defId, x, y })),
  };
}

/** Scales the unit counts of waves (groups that round to 0 vanish; waves that become empty and have no builds are dropped). Scale 1 = unchanged. */
export function scaleWaves(waves, scale) {
  if (scale === 1) return waves;
  return waves.map((w) => ({ ...w, groups: w.groups.map((g) => ({ ...g, count: Math.round(g.count * scale) })).filter((g) => g.count > 0) }))
    .filter((w) => w.groups.length || w.builds?.length);
}

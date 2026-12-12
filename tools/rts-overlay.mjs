// Phase 13e: the RTS overlay. RTS worlds (demo, duel/mapgen via the demo, arcade 06/09/10) play with construction crews, materials
// delivered by trucks and timed unit production; tower-defense worlds keep the old instant numbers. The base defs stay in
// tools/demo-defs.json (TD values); this module re-times them for RTS worlds. Pure functions, no I/O (except the DEFS lookup for the ammo type).

/** [buildTime s, crew, materials] — materials are trucks' loads of 100 */
export const RTS_STRUCTURES = {
  mg_nest: [30, 2, 100], cannon_tower: [60, 2, 200], flak_tower: [40, 2, 150], missile_tower: [90, 2, 300],
  ammo_factory: [90, 4, 300], munitions_plant: [90, 3, 300], refinery: [90, 3, 300], depot: [60, 3, 200], barracks: [60, 3, 250],
  airfield: [120, 4, 400], extractor: [50, 2, 200], lab: [80, 3, 300],
  artillery_battery: [100, 3, 400],
};
/** produceTime, seconds */
export const RTS_PRODUCE = {
  infantry: 2.5, buggy: 12, apc: 15, supply_truck: 10, tank: 28, attack_plane: 45, bomber: 45, stealth_drone: 45, supply_heli: 30, howitzer: 40,
};

/** Phase 14b: factory throughput (rounds / fuel per second) of RTS worlds — delivery, not production, should be the limit. TD values: 4 / 3 / 2 */
export const RTS_RATES = { ammo_factory: 6, refinery: 5, munitions_plant: 3 };
/** Phase 14b: the production research of RTS worlds (replaces the single TD research_fast_factory). Defined in demo-defs.json. */
export const RTS_FAST_RESEARCH = ['research_fast_production_1', 'research_fast_production_2'];

/** Phase 15d: detectionRange multiplier of hidden (camouflaged) units / structures in RTS worlds (rules.orders.camoDetectionMul) */
export const RTS_CAMO_DETECTION_MUL = 0.8;

/** Phase 16c: terrain camouflage of RTS worlds (TerrainType.camoRevealMul): forest hides well, sand / mud badly, roads and bridges not at all */
export const RTS_CAMO_MUL = { forest: 0.4, sand: 1.6, road: null, bridge: null };

/** Phase 16c: the sand terrain type RTS worlds add (cost between grass and forest; not in the TD palette, so TD worlds stay byte-identical) */
export const SAND_TYPE = {
  id: 'sand', char: 'd', name: 'Sand', groundCost: 1.4,
  loc: { ru: { name: 'Песок' }, uk: { name: 'Пісок' } },
  moveCost: { foot: 1.5, wheeled: 2.4, tracked: 1.8 }, isRoad: false, buildable: true, color: '#c8b36a',
};

/** Terrain works (phase 16): road laying and forest clearing, buildable by the player in RTS worlds (not locked) */
export const TERRAIN_WORKS = [
  {
    id: 'road_work', name: 'Road works', kind: 'terrain', cost: 10, hp: 50, armorClass: 'structure', detectionRange: 0, weapons: [],
    w: 1, h: 1, buildTime: 20, crew: 2, materials: 20, color: '#8a7a5c',
    terrainWork: { to: 'road', from: ['grass', 'sand', 'forest'] },
    description: 'Lays one road tile over grass, sand or forest. Slow, cheap, needs builders and a little material. Roads cannot hide camouflaged units and let trucks and vehicles move fast.',
    loc: { ru: { name: 'Прокладка дороги', description: 'Превращает одну клетку травы, песка или леса в дорогу. Медленно и дёшево, нужны строители и немного материалов. На дороге нельзя замаскироваться, зато по ней быстро едет техника.' },
      uk: { name: 'Прокладання дороги', description: 'Перетворює одну клітинку трави, піску або лісу на дорогу. Повільно й дешево, потрібні будівельники та трохи матеріалів. На дорозі не замаскуватися, зате по ній швидко їде техніка.' } },
  },
  {
    id: 'clear_forest', name: 'Clear forest', kind: 'terrain', cost: 5, hp: 50, armorClass: 'structure', detectionRange: 0, weapons: [],
    w: 1, h: 1, buildTime: 15, crew: 2, materials: 0, color: '#6b8a3a',
    terrainWork: { to: 'grass', from: ['forest'] },
    description: 'Fells one forest tile into grass: no more cover for ambushes, easier to cross. Builders only, no materials.',
    loc: { ru: { name: 'Вырубка леса', description: 'Вырубает одну клетку леса в траву: больше нет укрытия для засад, проходить легче. Нужны только строители, материалы не нужны.' },
      uk: { name: 'Вирубка лісу', description: 'Вирубує одну клітинку лісу в траву: немає більше укриття для засідок, проходити легше. Потрібні лише будівельники, матеріали не потрібні.' } },
  },
];

/** Observer: cheap unarmed scout that digs in and hides; sees camouflaged units (high detectionAccuracy) */
export const OBSERVER_UNIT = {
  id: 'observer', name: 'Observer', cost: 120, hp: 40, armorClass: 'infantry', turnRate: 180, detectionRange: 6, detectionAccuracy: 0.9,
  weapons: [], movement: 'road', mobility: 'foot', speed: 0.55, behavior: 'assault', bounty: 20, radius: 0.25, color: '#e0d8a0',
  requiresBuilding: 'barracks', produceTime: 8, abilities: ['entrench', 'camouflage'],
  description: 'Unarmed scout with sharp eyes: sees camouflaged units from afar and spots for artillery. Digs in and hides; keep it out of sight and out of the fight.',
  loc: { ru: { name: 'Наблюдатель', description: 'Безоружный разведчик с острым зрением: видит замаскированных с большого расстояния и корректирует артиллерию. Окапывается и прячется; держите его вне боя.' },
    uk: { name: 'Спостерігач', description: 'Беззбройний розвідник із гострим зором: бачить замаскованих здалеку та коригує артилерію. Окопується й ховається; тримайте його поза боєм.' } },
};

/** Phase 20a: mobile anti-air of RTS worlds — both weaker than the flak tower (shorter range, less dps); tuned by tests/phase20a-aa.test.ts
 *  (2 of a kind vs 1 attack plane ≈ 50 % kills, ~half the pair's ammo spent; 1 alone mostly loses) */
export const SPAA_GUN = {
  id: 'spaa_gun', name: 'SPAA Gun', range: 5, reloadTime: 0.8, projectileSpeed: 30, accuracy: 0.75, ammoPerShot: 1, ammoTypes: ['aa_flak'],
  targets: ['air'], fireArc: 360, loc: { ru: { name: 'Зенитная установка' }, uk: { name: 'Зенітна установка' } },
};
export const MANPADS_LAUNCHER = {
  id: 'manpads_launcher', name: 'MANPADS', range: 4, reloadTime: 2, projectileSpeed: 12, accuracy: 0.85, ammoPerShot: 1, ammoTypes: ['missiles'],
  targets: ['air'], fireArc: 360, loc: { ru: { name: 'ПЗРК' }, uk: { name: 'ПЗРК' } },
};
export const SPAA_UNIT = {
  id: 'spaa', name: 'SPAA', cost: 220, hp: 300, armorClass: 'light', turnRate: 90, detectionRange: 6, detectionAccuracy: 0.6,
  weapons: ['spaa_gun'], ammoCapacity: 20, movement: 'road', mobility: 'tracked', speed: 1, behavior: 'assault', bounty: 40, radius: 0.45,
  color: '#5f7f9f', requiresBuilding: 'barracks', produceTime: 25, fuel: 120, fuelUse: 1, retreatAmmo: 0.1, retreatFuel: 0.2, abilities: ['entrench'],
  description: 'Self-propelled anti-aircraft gun: escorts columns against planes and drones. Weaker than a flak tower (shorter range, slower fire) and useless against ground targets. Needs flak shells and fuel from trucks.',
  loc: { ru: { name: 'Зенитная самоходка', description: 'Самоходная зенитная установка: прикрывает колонны от самолётов и дронов. Слабее зенитной башни (меньше дальность, реже стреляет), по наземным целям не стреляет. Нужны зенитные снаряды и топливо от грузовиков.' },
    uk: { name: 'Зенітна самохідка', description: 'Самохідна зенітна установка: прикриває колони від літаків і дронів. Слабша за зенітну вежу (менша дальність, рідше стріляє), по наземних цілях не стріляє. Потрібні зенітні снаряди й пальне від вантажівок.' } },
};
export const MANPADS_UNIT = {
  id: 'manpads', name: 'MANPADS Infantry', cost: 80, hp: 90, armorClass: 'infantry', turnRate: 180, detectionRange: 5, detectionAccuracy: 0.6,
  weapons: ['manpads_launcher'], ammoCapacity: 6, movement: 'road', mobility: 'foot', speed: 0.5, behavior: 'assault', bounty: 15, radius: 0.25,
  color: '#b8c48c', requiresBuilding: 'barracks', produceTime: 6, retreatAmmo: 0, abilities: ['entrench', 'camouflage'],
  description: 'Infantry with shoulder-fired anti-aircraft missiles: a few shots, then it needs a truck with missiles. Digs in and hides, so it can ambush aircraft from a forest. Cannot hit ground targets.',
  loc: { ru: { name: 'Пехота с ПЗРК', description: 'Пехота с переносными зенитными ракетами: несколько выстрелов, потом нужен грузовик с ракетами. Окапывается и маскируется — может устроить засаду авиации из леса. По наземным целям не стреляет.' },
    uk: { name: 'Піхота з ПЗРК', description: 'Піхота з переносними зенітними ракетами: кілька пострілів, потім потрібна вантажівка з ракетами. Окопується й маскується — може влаштувати засідку авіації з лісу. По наземних цілях не стріляє.' } },
};
/** Phase 20a: flak tower of RTS worlds keeps its range 6 but has less ammo, fires slower and less accurately */
export const RTS_FLAK = { ammoCapacity: 120, reloadTime: 0.6, accuracy: 0.65 };
/** Phase 20a: the supply truck carries 4 foot units, is faster on roads and more fragile */
export const RTS_TRUCK = { passengers: 4, roadSpeedMul: 1.5, hp: 90 };

/**
 * Phase 23: heavy truck of RTS worlds — 2.5x the cargo of a supply truck, slow, roads only (roadOnly), hauls only between storages
 * (bulkOnly: factory / depot → depot / airfield restock, supply-link shuttles). Bought at any own factory (spawnUnit fromId: the
 * munitions plant, the refinery, the ammo factory — the existing "truck from a factory" path), which becomes its home.
 */
export const HEAVY_TRUCK = {
  id: 'heavy_truck', name: 'Heavy Truck', cost: 180, hp: 140, armorClass: 'light', turnRate: 90, detectionRange: 3, detectionAccuracy: 0.4,
  movement: 'road', mobility: 'wheeled', speed: 0.9, roadSpeedMul: 1.2, roadOnly: true, bulkOnly: true, behavior: 'supply', cargo: 250,
  bounty: 30, radius: 0.5, color: '#8c7a3c', produceTime: 20,
  description: 'Big slow truck for the rear: carries two and a half supply-truck loads, but only along roads and only between storages (factory to depot, depot to depot or airfield). Never drives up to units or construction sites. Bought at a factory.',
  loc: { ru: { name: 'Тяжёлый грузовик', description: 'Большой медленный грузовик для тыла: везёт в два с половиной раза больше обычного, но только по дорогам и только между хранилищами (завод → склад, склад → склад или аэродром). К юнитам и стройкам не ездит. Покупается на заводе.' },
    uk: { name: 'Важка вантажівка', description: 'Велика повільна вантажівка для тилу: везе у два з половиною рази більше за звичайну, але лише дорогами й лише між сховищами (завод → склад, склад → склад або аеродром). До юнітів і будов не їздить. Купується на заводі.' } },
};

/** Adds the RTS terrain palette changes (camo multipliers, sand) to a terrainTypes list; returns a new list. Idempotent. */
export function rtsTerrainTypes(types) {
  const out = structuredClone(types);
  for (const t of out) if (Object.hasOwn(RTS_CAMO_MUL, t.id)) t.camoRevealMul = RTS_CAMO_MUL[t.id];
  if (!out.some((t) => t.id === 'sand')) { const s = structuredClone(SAND_TYPE); s.camoRevealMul = RTS_CAMO_MUL.sand; out.push(s); }
  return out;
}

/** Adds the terrain works (and the observer, when there is a barracks) to a defs object ({ buildings, units }) of an RTS world. Idempotent. */
export function rtsExtraDefs(defs) {
  for (const w of TERRAIN_WORKS) if (!defs.buildings.some((b) => b.id === w.id)) defs.buildings.push(structuredClone(w));
  if (defs.buildings.some((b) => b.kind === 'barracks') && !defs.units.some((u) => u.id === 'observer')) defs.units.push(structuredClone(OBSERVER_UNIT));
  // phase 23: the heavy truck, wherever supply trucks and a factory exist
  if (defs.units.some((u) => u.id === 'supply_truck') && defs.buildings.some((b) => b.kind === 'factory') && !defs.units.some((u) => u.id === HEAVY_TRUCK.id)) {
    defs.units.push(structuredClone(HEAVY_TRUCK));
  }
  // phase 20a: mobile AA (barracks + its ammo made by a factory of the world); weapons travel with them
  if (defs.weapons && defs.buildings.some((b) => b.kind === 'barracks')) {
    const made = (a) => defs.ammoTypes.some((t) => t.id === a) && defs.buildings.some((b) => (b.produces ?? []).includes(a));
    for (const [u, w] of [[SPAA_UNIT, SPAA_GUN], [MANPADS_UNIT, MANPADS_LAUNCHER]]) {
      if (!made(w.ammoTypes[0])) continue;
      if (!defs.weapons.some((x) => x.id === w.id)) defs.weapons.push(structuredClone(w));
      if (!defs.units.some((x) => x.id === u.id)) defs.units.push(structuredClone(u));
    }
  }
  return defs;
}

/** Phase 17d: the field depot of RTS worlds — fast and fragile (trucks may be homed there), fortified by a local upgrade */
export const FIELD_DEPOT_RTS = { hp: 120, storage: 200, buildTime: 25, crew: 2, materials: 60, truckUnit: 'supply_truck', truckCount: 0, maxExtraTrucks: 2, truckRebuildTime: 12 };
export const FORTIFY_UPGRADE = {
  id: 'fortify_depot', name: 'Fortify', scope: 'local', cost: 80, researchTime: 0, upgradeTime: 60, materials: 200,
  appliesTo: { kind: 'building', ids: ['field_depot'] },
  effects: [{ type: 'stat', stat: 'hp', op: 'mul', value: 3 }, { type: 'stat', stat: 'storage', op: 'mul', value: 2 }],
  description: 'Reinforces the depot: three times the hit points and twice the storage. Takes a minute and needs a load or two of materials.',
  loc: { ru: { name: 'Укрепление', description: 'Укрепляет склад: втрое больше прочности и вдвое больше места. Занимает минуту, нужен подвоз материалов.' },
    uk: { name: 'Зміцнення', description: 'Зміцнює склад: втричі більше міцності та вдвічі більше місця. Займає хвилину, потрібен підвіз матеріалів.' } },
};
/** Phase 17d: extra trucks that may be bought per factory / barracks slots */
export const RTS_MAX_EXTRA_TRUCKS = 5;
export const RTS_BARRACKS_SLOTS = 2;

/** Re-times towers / buildings / units of a defs object ({ towers, buildings, units, ammoTypes }) in place. Idempotent. */
export function rtsDefs(defs, materialsAmmo, all) {
  for (const coll of ['towers', 'buildings']) for (const d of defs[coll]) {
    const t = RTS_STRUCTURES[d.id];
    if (t) [d.buildTime, d.crew, d.materials] = t;
    if (RTS_RATES[d.id] !== undefined) d.productionRate = RTS_RATES[d.id];
  }
  // the TD research_fast_factory (+50 % ammo factories) is replaced by the I/II pair (taken from `all` = the full upgrade list, when given)
  if (all && defs.upgrades.some((u) => u.id === 'research_fast_factory')) {
    defs.upgrades = defs.upgrades.filter((u) => u.id !== 'research_fast_factory');
    for (const id of RTS_FAST_RESEARCH) if (!defs.upgrades.some((u) => u.id === id)) defs.upgrades.push(structuredClone(all.find((u) => u.id === id)));
  }
  for (const u of defs.units) {
    if (u.id === 'supply_truck') Object.assign(u, RTS_TRUCK); // phase 20a
    if (RTS_PRODUCE[u.id] !== undefined) u.produceTime = RTS_PRODUCE[u.id];
    if (u.id === 'infantry' && !(u.abilities ?? []).includes('build')) u.abilities = [...(u.abilities ?? []), 'build'];
  }
  // phase 20a: flak tower — less ammo, slower and less accurate fire (range 6 stays); flak_gun is only the tower's weapon
  for (const t of defs.towers) if (t.id === 'flak_tower') t.ammoCapacity = RTS_FLAK.ammoCapacity;
  for (const w of defs.weapons ?? []) if (w.id === 'flak_gun') { w.reloadTime = RTS_FLAK.reloadTime; w.accuracy = RTS_FLAK.accuracy; }
  // phase 15b: artillery shells are made only at the shell works (no other factory type lists them)
  if (defs.ammoTypes.some((a) => a.id === 'artillery_shells')) {
    for (const b of defs.buildings) if (b.id === 'munitions_plant' && !b.produces.includes('artillery_shells')) b.produces.push('artillery_shells');
  }
  // phase 17d: field depot fast + fragile (with its own trucks), fortified by a local upgrade; bought trucks for factories; two barracks slots
  for (const b of defs.buildings) {
    if (b.id === 'field_depot') { Object.assign(b, FIELD_DEPOT_RTS); b.upgrades = [...new Set([...(b.upgrades ?? []), FORTIFY_UPGRADE.id])]; }
    if (b.kind === 'factory' && b.truckUnit) b.maxExtraTrucks = RTS_MAX_EXTRA_TRUCKS;
    if (b.kind === 'barracks') b.productionSlots = RTS_BARRACKS_SLOTS;
  }
  if (defs.buildings.some((b) => b.id === 'field_depot') && !defs.upgrades.some((u) => u.id === FORTIFY_UPGRADE.id)) defs.upgrades.push(structuredClone(FORTIFY_UPGRADE));
  if (materialsAmmo && !defs.ammoTypes.some((a) => a.id === 'materials')) defs.ammoTypes.push(structuredClone(materialsAmmo));
  for (const b of defs.buildings) if (b.kind === 'factory' && !b.produces.includes('materials')) b.produces.push('materials');
  return defs;
}

/** Rules of an RTS world: crews + materials + timed production, structures may stand anywhere (the caller empties buildZones). */
export function rtsRules(rules) {
  rules.construction = {
    ...(rules.construction ?? {}), materials: true, materialsAmmoType: 'materials', repair: false,
    crews: { enabled: true, recruit: true, guardAfter: true, recruitRadius: 45 },
  };
  rules.construction.plans = { enabled: true, maxPlans: 8 }; // phase 20a: 4 → 8
  rules.construction.guardKeepBuilders = 2;
  // phase 16c: terrain camouflage, field construction, trucks for building materials, artillery friendly fire
  rules.construction.camoDenyRadius = 3;
  rules.construction.guardMaxNonCombat = 1;
  // phase 23: the player's supply tools are on (sim-probe --rules-off switches them off for A/B runs)
  rules.logistics = { ...(rules.logistics ?? {}), constructionTrucks: 1, maxConstructionShare: 0.5, attachments: true, supplyLinks: true, priorities: true };
  rules.artillery = { ...(rules.artillery ?? {}), spotterScatterMul: 1.2, friendlyDugInMul: 0.3, autoTargetClearance: 3, clearanceIgnoresDugIn: true };
  if (rules.retreat) rules.retreat.resumeFuelFraction = 0.7;
  rules.production = { enabled: true, maxQueue: 20 };
  // phase 15d: hiding costs vision in RTS worlds
  rules.orders = { ...(rules.orders ?? {}), camoDetectionMul: RTS_CAMO_DETECTION_MUL, camoRevealRange: 2.5, entrenchCamo: true, springOnDamage: true };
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

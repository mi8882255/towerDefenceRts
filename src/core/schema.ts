/**
 * World configuration schema — THE contract of the project.
 * Everything that is editable / exportable lives here. A "world" JSON file
 * (map + all definitions + waves) must validate against `WorldSchema`.
 *
 * Units of measure:
 *   distance  — tiles (float; tile (x,y) covers [x, x+1) × [y, y+1), centre at x+0.5)
 *   time      — seconds
 *   angles    — degrees (turn rates in deg/s)
 *   chances   — 0..1
 */
import { z } from 'zod';

export const FORMAT_VERSION = 1;

const Id = z.string().min(1).regex(/^[a-zA-Z0-9_\-]+$/, 'id: letters, digits, _ and - only');
const Prob = z.number().min(0).max(1);
const Pos = z.number().nonnegative();

/**
 * Target of an id reference (metadata only, no runtime effect). The editor (src/editor/refs.ts)
 * reads `ref` from the JSON Schema to offer pickers, find usages and rename ids.
 *   structures — tower or building def id;  anyDef — tower, unit or building def id.
 * Every new field that holds the id of something else MUST use Ref(...)
 * (tests/editor-refs.test.ts fails on an unmarked id field).
 */
export type RefTarget =
  | 'armorClasses' | 'ammoTypes' | 'weapons' | 'towers' | 'units' | 'buildings'
  | 'structures' | 'anyDef' | 'upgrades' | 'spawns' | 'terrainTypes';
/** An `Id` that refers to an item of another collection. */
const Ref = (to: RefTarget) => Id.meta({ ref: to });

export const SideSchema = z.enum(['player', 'enemy']);
export type Side = z.infer<typeof SideSchema>;

/** Movement layer an entity lives in. Weapons declare which layers they can hit. */
export const LayerSchema = z.enum(['ground', 'air']);
export type Layer = z.infer<typeof LayerSchema>;

/**
 * road   — only moves over road tiles (infantry columns, trucks, tanks)
 * ground — any passable terrain, cost-weighted (all-terrain vehicles)
 * air    — straight line, ignores terrain and structures
 */
export const MovementSchema = z.enum(['road', 'ground', 'air']);
export type Movement = z.infer<typeof MovementSchema>;

/**
 * Phase 12: how a land unit crosses terrain (terrainTypes[].moveCost). Missing on a unit = derived from movement:
 * road → wheeled, ground → tracked (air units ignore terrain).
 */
export const MobilitySchema = z.enum(['foot', 'wheeled', 'tracked']);
export type Mobility = z.infer<typeof MobilitySchema>;
const MoveCost = z.number().positive().nullable();

// ---------------------------------------------------------------- defs

/** Per-language overrides of display texts, keyed by UI language code (en, ru, uk, ...). */
const LocSchema = z.record(z.string(), z.object({
  name: z.string().optional().describe('Translated display name'),
  description: z.string().optional().describe('Translated help text'),
})).default({}).describe('Translations by UI language code (en / ru / uk): name, description');

export const ArmorClassSchema = z.object({
  id: Id.describe('Unique armor class id (referenced by armorClass fields and ammo vsArmor keys)'),
  name: z.string().describe('Display name'),
  loc: LocSchema,
});
export type ArmorClassDef = z.infer<typeof ArmorClassSchema>;

export const AmmoTypeSchema = z.object({
  id: Id.describe('Unique ammo type id'),
  name: z.string().describe('Display name'),
  damage: z.number().nonnegative().describe('Damage per hit, before armor and weapon multipliers'),
  /** armorClassId -> damage multiplier; missing = 1 */
  vsArmor: z.record(z.string().meta({ ref: 'armorClasses' }), z.number().nonnegative()).default({})
    .describe('Armor class id → damage multiplier; a missing class = 1'),
  splashRadius: z.number().nonnegative().default(0).describe('Area damage radius, tiles; 0 = single target'),
  /** money per round produced at a factory */
  cost: z.number().nonnegative().default(0).describe('Money per round produced at a factory'),
  productionWork: z.number().positive().default(1).describe('Phase 15: factory work per round (a factory makes productionRate work/s); e.g. 4 = artillery shells come 4× slower'),
  color: z.string().default('#ffcc00').describe('Projectile / tracer color (#rrggbb)'),
  loc: LocSchema,
});
export type AmmoTypeDef = z.infer<typeof AmmoTypeSchema>;

export const WeaponSchema = z.object({
  id: Id.describe('Unique weapon id'),
  name: z.string().describe('Display name'),
  range: z.number().positive().describe('Maximum firing range, tiles'),
  minRange: z.number().nonnegative().default(0).describe('Cannot fire at targets closer than this, tiles'),
  /** seconds between shots */
  reloadTime: z.number().positive().describe('Seconds between shots'),
  /** tiles/s; 0 = instant hit (hitscan) */
  projectileSpeed: z.number().nonnegative().default(0).describe('Projectile speed, tiles/s; 0 = instant hit (hitscan)'),
  /** base hit chance before detection / evasion modifiers */
  accuracy: Prob.describe('Base hit chance 0..1, before detection / evasion modifiers'),
  /** rounds consumed per shot */
  ammoPerShot: z.number().int().nonnegative().default(1).describe('Rounds consumed per shot'),
  /** ammo types this weapon can fire, in preference order */
  ammoTypes: z.array(Ref('ammoTypes')).min(1).describe('Ammo types this weapon can fire, in preference order'),
  /** layers it can engage */
  targets: z.array(LayerSchema).min(1).describe('Movement layers it can engage (ground / air)'),
  damageMul: z.number().nonnegative().default(1).describe('Multiplier applied to the ammo damage'),
  /** weapon can fire only if turret is within this many degrees of target bearing */
  fireArc: z.number().positive().default(5).describe('Fires only if the turret is within this many degrees of the target bearing'),
  // ---- phase 15: artillery
  indirect: z.boolean().default(false).describe('Phase 15: indirect fire — may engage targets any own entity detects (spotters), not only what it sees itself; shells land with scatter instead of a hit roll'),
  scatter: z.number().nonnegative().default(0).describe('Phase 15 (indirect): shell lands uniformly within this radius (tiles) of the aim point; × rules.artillery multipliers when spotted by others / blind'),
  friendlyFire: z.boolean().default(false).describe('Phase 15: splash also damages own entities (e.g. artillery)'),
  loc: LocSchema,
});
export type WeaponDef = z.infer<typeof WeaponSchema>;

/** Shared combat stats for anything that can shoot / be shot. */
const CombatantBase = {
  id: Id.describe('Unique id, shared namespace for towers, units and buildings'),
  name: z.string().describe('Display name'),
  cost: z.number().nonnegative().describe('Price in money'),
  hp: z.number().positive().describe('Hit points'),
  armorClass: Ref('armorClasses').describe('Armor class (ammo vsArmor multipliers apply to it)'),
  /** turret rotation speed, deg/s */
  turnRate: z.number().positive().default(90).describe('Turret rotation speed, deg/s'),
  detectionRange: z.number().nonnegative().describe('How far it sees targets, tiles'),
  /** 0..1: reveals targets with stealth <= detectionAccuracy, also improves hit chance */
  detectionAccuracy: Prob.default(0.5).describe('0..1: reveals targets with stealth <= this value, also improves hit chance'),
  weapons: z.array(Ref('weapons')).default([]).describe('Weapons it carries'),
  /** total rounds the entity can store (all ammo types together); 0 = carries no ammo */
  ammoCapacity: z.number().int().nonnegative().default(0).describe('Total rounds it can store (all ammo types together); 0 = carries no ammo'),
  /** if true, weapons never run dry (e.g. infantry rifles); ammo logic skipped */
  infiniteAmmo: z.boolean().default(false).describe('Weapons never run dry (e.g. infantry rifles); ammo logic skipped'),
  color: z.string().default('#888888').describe('Draw color (#rrggbb)'),
  description: z.string().default('').describe('Help text: role, strengths, counters (shown in the in-game unit help)'),
  /** translations of name / description by UI language code (en, ru, uk, ...); missing = name / description */
  loc: LocSchema,
};

export const TowerSchema = z.object({
  ...CombatantBase,
  buildTime: z.number().nonnegative().default(3).describe('Construction time, seconds (with rules.construction.crews: at the full crew)'),
  crew: z.number().int().positive().default(2).describe('Phase 13: builders for the full build speed when rules.construction.crews.enabled (fewer = proportionally slower)'),
  camouflage: z.boolean().default(false).describe('Phase 13: hidden from the enemy (stealth rules.orders.camoStealth) unless revealed by firing (revealTime) or an enemy within rules.construction.camoRevealRange'),
  /** construction materials needed (rules.construction.materials); 0 = none */
  materials: z.number().int().nonnegative().default(0).describe('Construction materials needed when rules.construction.materials is on (e.g. 300 = three 100-cargo trucks); 0 = none'),
  /** upgrades that may be bought for an individual tower */
  upgrades: z.array(Ref('upgrades')).default([]).describe('Local upgrades that may be bought for an individual tower'),
  /** must be unlocked by a global upgrade before it can be built */
  locked: z.boolean().default(false).describe('Must be unlocked by a global upgrade before it can be built'),
});
export type TowerDef = z.infer<typeof TowerSchema>;

/** Phase 9: player orders a unit may take (see rules.orders). */
export const UnitAbilitySchema = z.enum(['entrench', 'camouflage', 'repair', 'build', 'blindFire']);
export type UnitAbility = z.infer<typeof UnitAbilitySchema>;

export const UnitBehaviorSchema = z.enum([
  'assault',  // move toward enemy HQ, engage what is in range while moving/stopped
  'entrench', // like assault, but once it engages a structure it digs in: stops for good, gains armor
  'raider',   // prefers logistics targets (trucks, factories, depots)
  'supply',   // logistics truck, driven by the logistics system, never attacks
  'engineer', // builds structures (rules.construction.requireEngineers), driven by the construction system, never attacks
]);
export type UnitBehavior = z.infer<typeof UnitBehaviorSchema>;

export const UnitSchema = z.object({
  ...CombatantBase,
  movement: MovementSchema.describe('air = flies in a straight line; road / ground = land unit (since phase 12 both may leave roads; how well is set by mobility and terrain moveCost)'),
  mobility: MobilitySchema.optional().describe('Land units: foot / wheeled / tracked — picks the terrain moveCost column. Missing = road → wheeled, ground → tracked'),
  /** tiles/s */
  speed: z.number().positive().describe('Movement speed, tiles/s'),
  /** 0..1, subtracted from attacker hit chance */
  evasion: Prob.default(0).describe('0..1, subtracted from the attacker hit chance'),
  /** 0..1, hidden from observers whose detectionAccuracy < stealth */
  stealth: Prob.default(0).describe('0..1, hidden from observers whose detectionAccuracy < stealth'),
  behavior: UnitBehaviorSchema.default('assault').describe('assault = push to enemy HQ; entrench = dig in at the first structure; raider = hunt logistics; supply = ammo truck; engineer = builds structures'),
  /** money for killing it */
  bounty: z.number().nonnegative().default(0).describe('Money paid for killing it'),
  /** rounds a supply unit can carry */
  cargo: z.number().int().nonnegative().default(0).describe('Rounds a supply unit can carry'),
  /** collision / draw radius, tiles */
  radius: z.number().positive().default(0.3).describe('Collision / draw radius, tiles'),
  /** damage multiplier received while entrenched */
  entrenchedDamageTaken: z.number().nonnegative().default(0.6).describe('Damage multiplier received while entrenched'),
  /** entrenched units dig out after this long without a target (or dry with no truck coming) */
  entrenchReleaseTime: z.number().nonnegative().default(6).describe('Seconds an entrenched unit stays dug in with no valid target, or with every weapon out of ammo and no own truck coming, before it moves on (it may dig in again at the next structure)'),
  locked: z.boolean().default(false).describe('Must be unlocked by a global upgrade before it can be trained / sent'),
  // ---- phase 8: fuel, retreat, launch building
  /** fuel capacity (rules.fuel); 0 = needs no fuel */
  fuel: z.number().nonnegative().default(0).describe('Fuel capacity in fuel units, used when rules.fuel.enabled; 0 = needs no fuel'),
  fuelUse: z.number().nonnegative().default(1).describe('Fuel units burned per tile travelled (air units are always flying, so they burn fuel all the time)'),
  retreatAmmo: Prob.nullable().default(0).describe('Retreat to rearm when total ammo <= this fraction of ammoCapacity (0 = only when every weapon is dry; none = never). Ignored with infiniteAmmo'),
  retreatFuel: Prob.default(0.25).describe('Retreat to refuel when fuel <= this fraction of capacity (air units also turn back when only the fuel to get home, +25%, is left)'),
  retreatHp: Prob.nullable().default(null).describe('Retreat when hp <= this fraction of max hp (none = fight to the end); retreated units heal at a base at rules.retreat.baseRepairRate'),
  fuelPerShot: z.number().nonnegative().default(0).describe('Fuel units burned per shot fired (rules.fuel)'),
  abilities: z.array(UnitAbilitySchema).default([]).describe('Orders it can take without research: entrench = dig in on order (ambush); camouflage = hide while dug in, fire on a trigger; repair = as a guard, repairs its structure; build = construction crew member (rules.construction.crews); blindFire = may bombard a point it cannot see (rules.artillery). Global upgrades can grant them (grantAbility)'),
  requiresBuilding: Ref('buildings').optional().describe('Units sent by a side (not waves) must be launched from a completed own building of this def, e.g. an airfield, and appear next to it'),
  produceTime: z.number().nonnegative().default(0).describe('Phase 13: seconds to produce one at its launch site when rules.production.enabled (paid up front; one at a time per site); 0 = instant'),
  // ---- phase 20: transport, road speed
  passengers: z.number().int().nonnegative().default(0).describe('Phase 20: foot units (mobility foot / infantry) it can carry (embark / disembark commands); passengers die with it. 0 = no transport'),
  roadSpeedMul: z.number().positive().default(1).describe('Phase 20: speed multiplier while on a road tile (land units)'),
  roadOnly: z.boolean().default(false).describe('Phase 23: land unit that can only drive on road tiles (e.g. heavy truck)'),
  bulkOnly: z.boolean().default(false).describe('Phase 23: supply unit that only hauls between storages (factory → depot, depot → depot), never delivers to units or sites'),
});
export type UnitDef = z.infer<typeof UnitSchema>;

export const BuildingKindSchema = z.enum([
  'hq',      // losing it = defeat
  'factory', // produces ammo, owns supply trucks
  'depot',   // stores ammo, trucks can reload here (forward base)
  'barracks',// spawn point for allied ground units
  'airfield',// spawn point for allied air units
  'lab',     // required to research global upgrades (optional)
  'extractor', // earns money (income); usually must stand on a resource deposit
  'terrain', // phase 16: terrain work (road laying, forest clearing): a plan / site like any structure; when finished it vanishes and its tiles become terrainWork.to
]);
export type BuildingKind = z.infer<typeof BuildingKindSchema>;

export const BuildingSchema = z.object({
  ...CombatantBase,
  kind: BuildingKindSchema.describe('hq = losing it is defeat; factory = makes ammo, owns trucks; depot = ammo storage; barracks / airfield = unit spawn; lab = research; extractor = earns money'),
  income: z.number().nonnegative().default(0).describe('Money per second it earns while completed (any building kind; extractors are meant for it)'),
  needsResource: z.boolean().default(false).describe('Can only be built so that its footprint covers at least one resource deposit tile (terrain with resource)'),
  /** footprint in tiles */
  w: z.number().int().positive().default(2).describe('Footprint width, tiles'),
  h: z.number().int().positive().default(2).describe('Footprint height, tiles'),
  buildTime: z.number().nonnegative().default(5).describe('Construction time, seconds (with rules.construction.crews: at the full crew)'),
  crew: z.number().int().positive().default(2).describe('Phase 13: builders for the full build speed when rules.construction.crews.enabled (fewer = proportionally slower)'),
  camouflage: z.boolean().default(false).describe('Phase 13: hidden from the enemy unless revealed by firing or an enemy within rules.construction.camoRevealRange (e.g. a hidden field depot)'),
  terrainWork: z.object({
    to: Ref('terrainTypes').describe('Terrain the footprint tiles become when the work is finished'),
    from: z.array(Ref('terrainTypes')).min(1).describe('Terrain the work may be placed on (every footprint tile); the buildable flag of terrain is ignored for terrain works'),
  }).optional().describe("Phase 16, kind 'terrain' only (required there): the terrain change it makes. A terrain work site does not block movement, is never camouflaged, has no weapons and is not targeted by auto-fire"),
  /** construction materials needed (rules.construction.materials); 0 = none */
  materials: z.number().int().nonnegative().default(0).describe('Construction materials needed when rules.construction.materials is on (e.g. 300 = three 100-cargo trucks); 0 = none'),
  /** factory: rounds per second produced */
  productionRate: z.number().nonnegative().default(0).describe('Factory: rounds produced per second'),
  /** factory: ammo types it can be set to produce */
  produces: z.array(Ref('ammoTypes')).default([]).describe('Factory: ammo types it can be set to produce'),
  /** factory/depot: max stored rounds */
  storage: z.number().int().nonnegative().default(0).describe('Factory / depot: max stored rounds'),
  /** factory: unit def id of its supply truck, and how many it keeps alive */
  truckUnit: Ref('units').optional().describe('Factory: unit def of its supply truck'),
  truckCount: z.number().int().nonnegative().default(0).describe('Factory: how many supply trucks it keeps alive'),
  /** seconds to rebuild a lost truck */
  truckRebuildTime: z.number().nonnegative().default(10).describe('Seconds to rebuild a lost truck'),
  maxExtraTrucks: z.number().int().nonnegative().default(0).describe('Phase 17: extra trucks the side may buy for this building (command addTruck; needs truckUnit; price = truck unit cost; made in truckRebuildTime); 0 = none'),
  productionSlots: z.number().int().positive().default(1).describe('Phase 17: units this launch site (barracks / airfield) produces at the same time (rules.production)'),
  /** factory/depot/airfield: rounds (and fuel units) per second handed over to retreated units next to it */
  rearmRate: z.number().nonnegative().default(20).describe('Factory / depot / airfield: rounds and fuel units per second handed from its storage to own retreated units next to it'),
  /** hq/barracks: engineers it keeps alive (rules.construction.requireEngineers) */
  engineerUnit: Ref('units').optional().describe('HQ / barracks: unit def of its engineers (used when rules.construction.requireEngineers)'),
  engineerCount: z.number().int().nonnegative().default(0).describe('HQ / barracks: how many engineers it keeps alive'),
  engineerRebuildTime: z.number().nonnegative().default(15).describe('Seconds to replace a lost engineer'),
  upgrades: z.array(Ref('upgrades')).default([]).describe('Local upgrades that may be bought for an individual building'),
  locked: z.boolean().default(false).describe('Must be unlocked by a global upgrade before it can be built'),
});
export type BuildingDef = z.infer<typeof BuildingSchema>;

// ---------------------------------------------------------------- upgrades

export const StatNameSchema = z.enum([
  'hp', 'turnRate', 'detectionRange', 'detectionAccuracy', 'ammoCapacity',
  'speed', 'evasion', 'stealth', 'cargo',
  'productionRate', 'storage',
  // weapon stats (applied to every weapon of the affected entity)
  'range', 'reloadTime', 'accuracy', 'damageMul', 'projectileSpeed', 'scatter',
]);
export type StatName = z.infer<typeof StatNameSchema>;

export const UpgradeEffectSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stat'),
    stat: StatNameSchema.describe('Stat to modify (weapon stats apply to every weapon of the entity)'),
    op: z.enum(['add', 'mul']).describe('add = stat + value; mul = stat × value'),
    value: z.number().describe('Amount added or multiplier'),
  }),
  /** "типы оружия": adds a weapon to affected entities */
  z.object({ type: z.literal('addWeapon'), weaponId: Ref('weapons').describe('Weapon added to affected entities') }),
  /** "типы целей": all weapons of affected entities may also target this layer */
  z.object({ type: z.literal('addTargetLayer'), layer: LayerSchema.describe('All weapons of affected entities may also target this layer') }),
  /** lets weapons of affected entities also use this ammo type */
  z.object({ type: z.literal('addAmmoType'), ammoTypeId: Ref('ammoTypes').describe('Ammo type the weapons of affected entities may also use') }),
  /** global only: makes a locked tower/unit/building def available */
  z.object({ type: z.literal('unlock'), defId: Ref('anyDef').describe('Locked tower / unit / building made available (global upgrades only)') }),
  /** phase 9: affected units may take this order (e.g. camouflage researched) */
  z.object({ type: z.literal('grantAbility'), ability: UnitAbilitySchema.describe('Order affected units may take') }),
]);
export type UpgradeEffect = z.infer<typeof UpgradeEffectSchema>;

export const UpgradeSchema = z.object({
  id: Id.describe('Unique upgrade id'),
  name: z.string().describe('Display name'),
  description: z.string().default('').describe('Text shown to the player'),
  loc: LocSchema,
  cost: z.number().nonnegative().describe('Price in money'),
  /** seconds */
  researchTime: z.number().nonnegative().default(0).describe('Research time, seconds'),
  upgradeTime: z.number().nonnegative().default(0).describe('Phase 17, local upgrades: seconds the upgrade takes on the entity after purchase (0 = instant); effects apply when it finishes'),
  materials: z.number().int().nonnegative().default(0).describe('Phase 17, local upgrades: construction materials that must be delivered by trucks (rules.construction.materials) before / while the upgrade progresses; 0 = none'),
  /** global = researched once per side, affects all matching entities; local = bought per entity */
  scope: z.enum(['global', 'local']).describe('global = researched once per side, affects all matching entities; local = bought per entity'),
  requires: z.array(Ref('upgrades')).default([]).describe('Upgrades that must be researched first'),
  /** which defs are affected. Empty ids = all entities of that kind. */
  appliesTo: z.object({
    kind: z.enum(['tower', 'unit', 'building', 'any']).describe('Kind of defs affected'),
    // the editor narrows this by `kind` (see refs.ts)
    ids: z.array(Ref('anyDef')).default([]).describe('Affected def ids of that kind; empty = all entities of that kind'),
  }).default({ kind: 'any', ids: [] }).describe('Which defs are affected'),
  effects: z.array(UpgradeEffectSchema).min(1).describe('What the upgrade does'),
});
export type UpgradeDef = z.infer<typeof UpgradeSchema>;

// ---------------------------------------------------------------- map

export const TerrainTypeSchema = z.object({
  id: Id.describe('Unique terrain type id'),
  /** single char used in map.rows */
  char: z.string().length(1).describe('Single char used in map.rows (renaming it rewrites the map)'),
  name: z.string().describe('Display name'),
  /** cost multiplier for 'ground' movement; null = impassable for ground units */
  groundCost: z.number().positive().nullable().describe("Legacy cost multiplier for land movement, used when moveCost is missing; none = impassable"),
  moveCost: z.object({
    foot: MoveCost.optional(), wheeled: MoveCost.optional(), tracked: MoveCost.optional(),
  }).optional().describe('Phase 12: time / fuel multiplier per mobility (1 = like a road; 2 = half speed, double fuel per tile; none = impassable). A missing column = 1 on roads, else groundCost'),
  /** 'road' movers may only use tiles with isRoad */
  isRoad: z.boolean().default(false).describe("'road' movers may only use tiles with isRoad"),
  buildable: z.boolean().default(true).describe('Structures may be built on it'),
  resource: z.boolean().default(false).describe('Resource deposit: buildings with needsResource must cover at least one such tile'),
  camoRevealMul: z.number().nonnegative().nullable().optional().describe('Phase 16: multiplier of the camouflage reveal range (rules.construction.camoRevealRange, rules.orders.camoRevealRange) for a camouflaged entity standing here (centre tile); none = camouflage does not work here (e.g. roads); missing = 1 (forest e.g. 0.4, sand 1.6)'),
  color: z.string().describe('Map color (#rrggbb)'),
  loc: LocSchema,
});
export type TerrainTypeDef = z.infer<typeof TerrainTypeSchema>;

export const SpawnPointSchema = z.object({
  id: Id.describe('Unique spawn point id (referenced by waves)'),
  side: SideSchema.describe('Side whose units appear here'),
  x: Pos.describe('Position, tiles (tile centre = n + 0.5)'),
  y: Pos.describe('Position, tiles (tile centre = n + 0.5)'),
});
export type SpawnPoint = z.infer<typeof SpawnPointSchema>;

/** Structure pre-placed on the map (HQs, enemy towers, starting factory...) */
export const PlacedStructureSchema = z.object({
  defId: Ref('structures').describe('Tower or building def'), // tower or building def id
  side: SideSchema.describe('Owner side'),
  /** top-left tile */
  x: z.number().int().nonnegative().describe('Top-left tile x'),
  y: z.number().int().nonnegative().describe('Top-left tile y'),
});
export type PlacedStructure = z.infer<typeof PlacedStructureSchema>;

export const RectSchema = z.object({
  x: z.number().int().nonnegative().describe('Left tile'),
  y: z.number().int().nonnegative().describe('Top tile'),
  w: z.number().int().positive().describe('Width, tiles'),
  h: z.number().int().positive().describe('Height, tiles'),
});

export const MapSchema = z.object({
  width: z.number().int().min(8).max(512).describe('Map width, tiles'),
  height: z.number().int().min(8).max(512).describe('Map height, tiles'),
  /** height strings of width chars each; chars refer to terrainTypes[].char */
  rows: z.array(z.string()).describe('`height` strings of `width` chars each; chars refer to terrainTypes[].char'),
  spawns: z.array(SpawnPointSchema).describe('Spawn points for waves and allied units'),
  structures: z.array(PlacedStructureSchema).default([]).describe('Structures pre-placed on the map'),
  /** where each side may build; empty = anywhere buildable */
  buildZones: z.array(z.object({
    side: SideSchema.describe('Side allowed to build in the zone'),
    rect: RectSchema.describe('Zone rectangle, tiles'),
  })).default([]).describe('Where each side may build; none for a side = anywhere buildable'),
});
export type MapDef = z.infer<typeof MapSchema>;

// ---------------------------------------------------------------- waves & rules

export const WaveSchema = z.object({
  /** seconds from game start */
  at: z.number().nonnegative().describe('Start time, seconds from game start'),
  side: SideSchema.default('enemy').describe('Side the wave units belong to'),
  spawnId: Ref('spawns').describe('Spawn point the units appear at'),
  groups: z.array(z.object({
    unitId: Ref('units').describe('Unit def to spawn'),
    count: z.number().int().positive().describe('Number of units'),
    /** seconds between consecutive spawns of this group */
    interval: z.number().nonnegative().default(1).describe('Seconds between consecutive spawns of this group'),
  })).default([]).describe('Unit groups, spawned in parallel'),
  /** scripted construction by the wave's side at wave time (free, instant start of construction) */
  builds: z.array(z.object({
    defId: Ref('structures').describe('Tower or building def to build'),
    x: z.number().int().nonnegative().describe('Top-left tile x'),
    y: z.number().int().nonnegative().describe('Top-left tile y'),
  })).default([]).describe('Structures the wave side starts building at wave time (free); skipped if the spot is blocked'),
});
export type WaveDef = z.infer<typeof WaveSchema>;

export const ConstructionRulesSchema = z.object({
  hpStartFraction: Prob.default(0.1).describe('0..1: hp of a structure when construction starts; grows linearly to full (1 = full hp at once)'),
  materials: z.boolean().default(false).describe('Structures need construction materials delivered by trucks (def.materials)'),
  materialsAmmoType: Ref('ammoTypes').optional().describe('Ammo type used as construction materials (factories produce it, trucks carry it)'),
  repair: z.boolean().default(true).describe('With materials on: damaged structures request materials and get repaired'),
  repairHpPerMaterial: z.number().nonnegative().default(5).describe('Hp restored per unit of materials'),
  requireEngineers: z.boolean().default(false).describe('Construction only progresses while an engineer unit is next to the structure'),
  crews: z.object({
    enabled: z.boolean().default(false).describe('Phase 13: construction progresses only while builders (units with the build ability) work at the site; speed = min(builders, crew) / crew'),
    recruit: z.boolean().default(true).describe('Idle own builders (no order, not guarding) are sent to new sites automatically, nearest first, up to the crew size'),
    guardAfter: z.boolean().default(true).describe('Builders become the guard detachment of the finished structure (up to rules.guards.maxPerStructure), the rest go back to idle'),
    recruitRadius: z.number().positive().optional().describe('Phase 18: recruit only takes free builders within this straight-line distance (tiles) of the site; missing = any distance'),
  }).default({ enabled: false, recruit: true, guardAfter: true }).describe('Construction crews (phase 13)'),
  camoRevealRange: z.number().nonnegative().default(3).describe('Phase 13: an enemy unit within this many tiles sees a camouflaged structure'),
  plans: z.object({
    enabled: z.boolean().default(false).describe('Phase 14: a build order only marks a plan (no hp, not targetable, hidden from the enemy, does not block movement); construction starts when a builder is at the site and (with materials) the first materials arrived; money is charged at plan time and fully refunded if the plan is cancelled (sell) or cannot start'),
    maxPlans: z.number().int().positive().default(4).describe('Max not-yet-started plans per side (anti-spam)'),
  }).default({ enabled: false, maxPlans: 4 }).describe('Construction plans (phase 14)'),
  guardKeepBuilders: z.number().int().nonnegative().default(1).describe('Phase 14: with crews.guardAfter, at least this many builders of the crew stay free (not turned into guards)'),
  guardMaxNonCombat: z.number().int().nonnegative().optional().describe('Phase 16: with crews.guardAfter, at most this many builders become guards of a finished structure without weapons (extractor, depot, lab, ...); missing = rules.guards.maxPerStructure'),
  camoDenyRadius: z.number().nonnegative().default(0).describe('Phase 16: camouflage (units and structures) does not work within this many tiles (edge distance) of a completed enemy structure; 0 = off'),
  maxTerrainPlans: z.number().int().nonnegative().default(16).describe("Phase 16: max not-yet-started terrain-work plans (kind 'terrain') per side; they do not count toward plans.maxPlans"),
});
export type ConstructionRules = z.infer<typeof ConstructionRulesSchema>;

export const LogisticsRulesSchema = z.object({
  maxServiceDistance: z.number().nonnegative().default(25).describe('Road / ground trucks only serve consumers within this path length (tiles) of a supply source (home factory or own depot); 0 = unlimited. Air supply ignores it'),
  dangerMemory: z.number().nonnegative().default(45).describe('Seconds a side remembers the place where one of its supply units was destroyed or badly damaged (dangerHpFraction); trucks avoid routes through it. 0 = off'),
  dangerHpFraction: Prob.default(0.5).describe('0..1: a hit marks a danger spot when it leaves the supply unit at or below this fraction of its max hp (1 = any damage, 0 = only when destroyed)'),
  dangerRadius: z.number().nonnegative().default(3).describe('Radius of a remembered danger spot, tiles'),
  topUpStructures: z.boolean().default(true).describe('Idle trucks keep filling own towers / buildings with weapons up to full ammo capacity (lowest priority, after every real request), so stationary defenses stockpile over time'),
  constructionTrucks: z.number().int().nonnegative().default(0).describe('Phase 16: per side, at least this many trucks (if the side has them) serve construction materials requests first whenever any exist, so a site is not starved by resupply; 0 = no reservation'),
  avoidVisibleThreats: z.boolean().default(true).describe('Trucks also avoid routes within weapon range of enemy towers / entrenched units currently seen by any own entity'),
  maxConstructionShare: Prob.default(1).describe('Phase 18: 0..1, at most this fraction (rounded up) of a side\'s trucks may be on construction / repair materials jobs at once, so fuel and ammo are not starved by open sites (trucks reserved by constructionTrucks are not limited); 1 = no limit'),
  // ---- phase 23: player supply tools (each switchable for A/B)
  attachments: z.boolean().default(false).describe('Phase 23: trucks can be attached to a group of units (attachTrucks): they follow it and serve it first'),
  supplyLinks: z.boolean().default(false).describe('Phase 23: a storage can be set to feed another storage (setSupplyLink): trucks shuttle along the link'),
  priorities: z.boolean().default(false).describe('Phase 23: storages / units can get a supply priority (setSupplyPriority)'),
});
export type LogisticsRules = z.infer<typeof LogisticsRulesSchema>;

export const FuelRulesSchema = z.object({
  enabled: z.boolean().default(false).describe('Units with fuel > 0 burn fuel while moving; trucks deliver it; out of fuel = ground units stop, air units crash'),
  ammoType: Ref('ammoTypes').optional().describe('Ammo type used as fuel (factories produce it, trucks carry it, stores keep it)'),
});
export type FuelRules = z.infer<typeof FuelRulesSchema>;

export const RetreatRulesSchema = z.object({
  enabled: z.boolean().default(true).describe('Units retreat to rearm / refuel / repair by their retreatAmmo / retreatFuel / retreatHp thresholds'),
  resumeFraction: Prob.default(0.9).describe('A retreated unit returns to battle when ammo and fuel are back to this fraction of capacity (and hp above its retreatHp)'),
  resumeFuelFraction: Prob.optional().describe('Phase 14: fuel fraction needed to return to battle; missing = resumeFraction'),
  maxWait: z.number().nonnegative().default(30).describe('Seconds a unit waits at a base without receiving anything (and with no truck coming) before giving up: it goes back to battle if it has ammo, otherwise leaves the map at an own spawn point'),
  baseRepairRate: z.number().nonnegative().default(0).describe('Fraction of max hp per second a retreated unit heals at a base (0 = no healing)'),
});
export type RetreatRules = z.infer<typeof RetreatRulesSchema>;

export const SquadRulesSchema = z.object({
  enabled: z.boolean().default(false).describe('Rally points: units a side sends gather at its rally point and wait for the attack order'),
  maxHolding: z.number().int().nonnegative().default(20).describe('At most this many units wait at a rally point; more go straight into battle'),
});
export type SquadRules = z.infer<typeof SquadRulesSchema>;

export const RepairRulesSchema = z.object({
  enabled: z.boolean().default(true).describe('Damaged completed structures repair themselves for money (when rules.construction.materials is on, repair uses delivered materials instead)'),
  delay: z.number().nonnegative().default(5).describe('Seconds without taking damage before repair starts'),
  rate: z.number().nonnegative().default(0.03).describe('Fraction of max hp restored per second'),
  costPerHp: z.number().nonnegative().default(0.2).describe('Money per hp restored; repair pauses while the side cannot pay'),
});
export type RepairRules = z.infer<typeof RepairRulesSchema>;

export const OrdersRulesSchema = z.object({
  entrenchRadius: z.number().nonnegative().default(4).describe('An entrench / ambush order may move the unit at most this far from where it stands, tiles'),
  digInTime: z.number().nonnegative().default(3).describe('Seconds to dig in after reaching the spot'),
  camoStealth: Prob.default(0.85).describe('Stealth of a dug-in camouflaged unit (seen only by observers with detectionAccuracy >= this)'),
  revealTime: z.number().nonnegative().default(4).describe('Seconds a camouflaged unit stays revealed after firing'),
  camoDetectionMul: z.number().positive().default(1).describe('Phase 15: detectionRange multiplier of hidden (camouflaged, not revealed) units and structures — camouflage costs vision'),
  entrenchCamo: z.boolean().default(false).describe('Phase 17: a unit with the camouflage ability is also camouflaged when dug in on an entrench order (not only ambush); it still fires freely and is revealed for revealTime by firing'),
  springOnDamage: z.boolean().default(false).describe('Phase 17: an un-sprung ambush group springs when any member takes damage from the enemy'),
  camoRevealRange: z.number().nonnegative().default(0).describe('Phase 16: an enemy unit within this many tiles (× terrain camoRevealMul) sees a dug-in camouflaged unit (revealed like by firing, for that tick); 0 = off (only detection accuracy / firing reveal it, as before)'),
});
export type OrdersRules = z.infer<typeof OrdersRulesSchema>;

export const GuardRulesSchema = z.object({
  enabled: z.boolean().default(true).describe('Units can be assigned to guard an own structure (requested from it or ordered)'),
  maxPerStructure: z.number().int().nonnegative().default(6).describe('At most this many guards per structure'),
  repairRate: z.number().nonnegative().default(0.01).describe('Fraction of max hp per second each guard standing next to its damaged structure repairs (paid at rules.repair.costPerHp; works even during the repair delay)'),
});
export type GuardRules = z.infer<typeof GuardRulesSchema>;

export const RoleSchema = z.enum(['full', 'structures', 'units']);
export type Role = z.infer<typeof RoleSchema>;
export const FogSchema = z.enum(['off', 'territory', 'vision']);
export type Fog = z.infer<typeof FogSchema>;

export const RulesSchema = z.object({
  tickRate: z.number().int().min(5).max(120).default(20).describe('Simulation ticks per second'),
  startMoney: z.object({ player: z.number(), enemy: z.number() }).default({ player: 500, enemy: 0 }).describe('Money each side starts with'),
  /** money per second */
  income: z.object({ player: z.number(), enemy: z.number() }).default({ player: 2, enemy: 0 }).describe('Passive income, money per second'),
  /** fraction of cost refunded on sell */
  sellRefund: Prob.default(0.5).describe('Fraction 0..1 of the cost refunded on sell'),
  /** a tower/unit requests resupply when ammo <= threshold * capacity (and it has free room) */
  resupplyThreshold: Prob.default(0.5).describe('0..1: a tower / unit requests resupply when ammo <= threshold × capacity (and it has room left)'),
  /** win when all waves are spent and no enemy units remain (in addition to destroying enemy HQ) */
  winOnWavesCleared: z.boolean().default(true).describe('Also win when all waves are spent and no enemy units remain (besides destroying the enemy HQ)'),
  startAmmo: z.object({
    builtStructures: Prob.default(0.5).describe('Fraction of ammo capacity a newly built tower / building gets'),
    placedStructures: Prob.default(1).describe('Fraction of ammo capacity of structures pre-placed on the map'),
    units: Prob.default(1).describe('Fraction of ammo capacity a new unit gets'),
  }).default({ builtStructures: 0.5, placedStructures: 1, units: 1 }).describe('Starting ammo'),
  construction: ConstructionRulesSchema.default(ConstructionRulesSchema.parse({})).describe('Construction / repair rules'),
  logistics: LogisticsRulesSchema.default(LogisticsRulesSchema.parse({})).describe('Supply truck service range and danger avoidance'),
  fuel: FuelRulesSchema.default(FuelRulesSchema.parse({})).describe('Fuel for units'),
  retreat: RetreatRulesSchema.default(RetreatRulesSchema.parse({})).describe('Retreat to rearm / refuel / repair'),
  squads: SquadRulesSchema.default(SquadRulesSchema.parse({})).describe('Rally points for units a side sends (off by default)'),
  repair: RepairRulesSchema.default(RepairRulesSchema.parse({})).describe('Self-repair of structures for money'),
  orders: OrdersRulesSchema.default(OrdersRulesSchema.parse({})).describe('Unit orders: speed limit, entrench, ambush'),
  artillery: z.object({
    ownSightScatterMul: z.number().positive().default(1).describe('Scatter multiplier when the firing entity sees the target itself'),
    spotterScatterMul: z.number().positive().default(1.5).describe('Scatter multiplier when the target is seen only by other own entities (spotters)'),
    blindScatterMul: z.number().positive().default(3).describe('Scatter multiplier for bombarding a point nobody sees (needs the blindFire ability)'),
    autoTarget: z.boolean().default(true).describe('Indirect weapons pick spotted targets on their own; false = only on bombard orders and what they see themselves'),
    maxWatchRadius: z.number().positive().default(4).describe('Phase 15: max radius of a watch zone (fire only at enemies detected inside it)'),
    friendlyDugInMul: Prob.default(1).describe('Phase 16: friendly-fire damage multiplier for own units dug in (entrench / ambush, dug) and own structures; 1 = full'),
    clearanceIgnoresDugIn: z.boolean().default(false).describe('Phase 17: autoTargetClearance does not count own dug-in units (spotters in a watch zone; they take friendlyDugInMul damage anyway)'),
    autoTargetClearance: z.number().nonnegative().default(0).describe('Phase 16: automatic targeting (incl. watch zones) skips a target with an own entity within this many tiles of it (friendlyFire weapons only); bombard orders ignore it; 0 = off'),
  }).default({ ownSightScatterMul: 1, spotterScatterMul: 1.5, blindScatterMul: 3, autoTarget: true, maxWatchRadius: 4, friendlyDugInMul: 1, autoTargetClearance: 0, clearanceIgnoresDugIn: false }).describe('Artillery / indirect fire (phase 15)'),
  guards: GuardRulesSchema.default(GuardRulesSchema.parse({})).describe('Guard detachments of structures'),
  production: z.object({
    enabled: z.boolean().default(false).describe('Phase 13: units take produceTime to make; each launch site (building or spawn point) makes one at a time, in order'),
    maxQueue: z.number().int().positive().default(20).describe('Max units waiting in production per side'),
  }).default({ enabled: false, maxQueue: 20 }).describe('Timed unit production (phase 13)'),
  // ---- phase 10
  offRoad: z.boolean().default(true).describe("Phase 12: land units may leave roads (terrain moveCost). Off = classic tower-defense pathing: units with movement 'road' stay on road tiles"),
  infiniteAmmo: z.boolean().default(false).describe('Simple mode: every weapon never runs dry (ammo logistics and the fuel rule are ignored)'),
  roles: z.object({
    player: RoleSchema.default('full'),
    enemy: RoleSchema.default('full'),
  }).default({ player: 'full', enemy: 'full' }).describe('What each side may do: full; structures = build / sell / upgrade / research, never send units; units = send units / give orders / research, never build'),
  fog: FogSchema.default('off').describe('Fog of war for human players: off; territory = own build zones fully visible, elsewhere only what own entities see; vision = only what own entities see (+1 tile)'),
  // ---- phase 24
  planning: z.object({
    enabled: z.boolean().default(false).describe('Phase 24: planning pauses (pause command): the game clock stops, both sides may still give orders / place plans'),
    budget: z.number().nonnegative().default(600).describe('Seconds of planning pause each side may spend per game (drains while that side holds the pause); 0 = no budget pauses'),
    requestSeconds: z.number().positive().default(300).describe('Length of an agreed extra pause (pauseRequest + accept, free of budget); each agreed extension adds this much'),
  }).default({ enabled: false, budget: 600, requestSeconds: 300 }).describe('Planning pauses (phase 24, RTS)'),
  formations: z.object({
    enabled: z.boolean().default(false).describe('Phase 25: formations (named unit groups with a task) and operation triggers'),
    maxFormations: z.number().int().positive().default(20).describe('Max formations per side'),
    maxTriggers: z.number().int().positive().default(40).describe('Max operation triggers per side'),
  }).default({ enabled: false, maxFormations: 20, maxTriggers: 40 }).describe('Formations and operations (phase 25, RTS)'),
  limit: z.object({
    time: z.number().nonnegative().default(0).describe('Phase 24: game length limit in seconds of game time; 0 = none'),
    onTime: z.enum(['score', 'draw']).default('score').describe('What the time limit gives: score = higher score wins (equal = draw); draw'),
  }).default({ time: 0, onTime: 'score' }).describe('Game time limit and score verdict (phase 24)'),
});
export type RulesDef = z.infer<typeof RulesSchema>;

/** Computer opponent settings stored in the world. Endpoint / model / key are app settings, never in the world file. */
export const AiConfigSchema = z.object({
  enemy: z.enum(['none', 'scripted', 'llm']).default('none').describe('Enemy controller: none = waves only; scripted = rule-based AI; llm = language-model AI (falls back to scripted)'),
  thinkInterval: z.number().min(1).default(10).describe('Seconds between AI decisions'),
  personality: z.string().default('').describe('Flavor for the LLM commander (tone of its chat messages, play style)'),
});
export type AiConfig = z.infer<typeof AiConfigSchema>;

export const WorldSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION).describe('World file format version'),
  meta: z.object({
    name: z.string().describe('World name'),
    author: z.string().default('').describe('Author'),
    description: z.string().default('').describe('Short description'),
    briefing: z.string().default('').describe('Shown to the player when the game starts (arcade levels: what this level teaches)'),
    loc: z.record(z.string(), z.object({
      name: z.string().optional(), description: z.string().optional(), briefing: z.string().optional(),
    })).default({}).describe('Translations by UI language code (en / ru / uk): name, description, briefing'),
  }),
  rules: RulesSchema.default(RulesSchema.parse({})),
  armorClasses: z.array(ArmorClassSchema).min(1),
  ammoTypes: z.array(AmmoTypeSchema).min(1),
  weapons: z.array(WeaponSchema),
  towers: z.array(TowerSchema),
  units: z.array(UnitSchema),
  buildings: z.array(BuildingSchema),
  upgrades: z.array(UpgradeSchema).default([]),
  terrainTypes: z.array(TerrainTypeSchema).min(1),
  map: MapSchema,
  waves: z.array(WaveSchema).default([]),
  ai: AiConfigSchema.default(AiConfigSchema.parse({})).describe('Computer opponent'),
});
/** Parsed (defaults applied) world. */
export type World = z.infer<typeof WorldSchema>;
/** Raw JSON as written in a file (defaults optional). */
export type WorldInput = z.input<typeof WorldSchema>;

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

// ---------------------------------------------------------------- defs

export const ArmorClassSchema = z.object({
  id: Id,
  name: z.string(),
});
export type ArmorClassDef = z.infer<typeof ArmorClassSchema>;

export const AmmoTypeSchema = z.object({
  id: Id,
  name: z.string(),
  damage: z.number().nonnegative(),
  /** armorClassId -> damage multiplier; missing = 1 */
  vsArmor: z.record(z.string(), z.number().nonnegative()).default({}),
  splashRadius: z.number().nonnegative().default(0),
  /** money per round produced at a factory */
  cost: z.number().nonnegative().default(0),
  color: z.string().default('#ffcc00'),
});
export type AmmoTypeDef = z.infer<typeof AmmoTypeSchema>;

export const WeaponSchema = z.object({
  id: Id,
  name: z.string(),
  range: z.number().positive(),
  minRange: z.number().nonnegative().default(0),
  /** seconds between shots */
  reloadTime: z.number().positive(),
  /** tiles/s; 0 = instant hit (hitscan) */
  projectileSpeed: z.number().nonnegative().default(0),
  /** base hit chance before detection / evasion modifiers */
  accuracy: Prob,
  /** rounds consumed per shot */
  ammoPerShot: z.number().int().nonnegative().default(1),
  /** ammo types this weapon can fire, in preference order */
  ammoTypes: z.array(Id).min(1),
  /** layers it can engage */
  targets: z.array(LayerSchema).min(1),
  damageMul: z.number().nonnegative().default(1),
  /** weapon can fire only if turret is within this many degrees of target bearing */
  fireArc: z.number().positive().default(5),
});
export type WeaponDef = z.infer<typeof WeaponSchema>;

/** Shared combat stats for anything that can shoot / be shot. */
const CombatantBase = {
  id: Id,
  name: z.string(),
  cost: z.number().nonnegative(),
  hp: z.number().positive(),
  armorClass: Id,
  /** turret rotation speed, deg/s */
  turnRate: z.number().positive().default(90),
  detectionRange: z.number().nonnegative(),
  /** 0..1: reveals targets with stealth <= detectionAccuracy, also improves hit chance */
  detectionAccuracy: Prob.default(0.5),
  weapons: z.array(Id).default([]),
  /** total rounds the entity can store (all ammo types together); 0 = carries no ammo */
  ammoCapacity: z.number().int().nonnegative().default(0),
  /** if true, weapons never run dry (e.g. infantry rifles); ammo logic skipped */
  infiniteAmmo: z.boolean().default(false),
  color: z.string().default('#888888'),
};

export const TowerSchema = z.object({
  ...CombatantBase,
  buildTime: z.number().nonnegative().default(3),
  /** upgrades that may be bought for an individual tower */
  upgrades: z.array(Id).default([]),
  /** must be unlocked by a global upgrade before it can be built */
  locked: z.boolean().default(false),
});
export type TowerDef = z.infer<typeof TowerSchema>;

export const UnitBehaviorSchema = z.enum([
  'assault',  // move toward enemy HQ, engage what is in range while moving/stopped
  'entrench', // like assault, but once it engages a structure it digs in: stops for good, gains armor
  'raider',   // prefers logistics targets (trucks, factories, depots)
  'supply',   // logistics truck, driven by the logistics system, never attacks
]);
export type UnitBehavior = z.infer<typeof UnitBehaviorSchema>;

export const UnitSchema = z.object({
  ...CombatantBase,
  movement: MovementSchema,
  /** tiles/s */
  speed: z.number().positive(),
  /** 0..1, subtracted from attacker hit chance */
  evasion: Prob.default(0),
  /** 0..1, hidden from observers whose detectionAccuracy < stealth */
  stealth: Prob.default(0),
  behavior: UnitBehaviorSchema.default('assault'),
  /** money for killing it */
  bounty: z.number().nonnegative().default(0),
  /** rounds a supply unit can carry */
  cargo: z.number().int().nonnegative().default(0),
  /** collision / draw radius, tiles */
  radius: z.number().positive().default(0.3),
  /** damage multiplier received while entrenched */
  entrenchedDamageTaken: z.number().nonnegative().default(0.6),
  locked: z.boolean().default(false),
});
export type UnitDef = z.infer<typeof UnitSchema>;

export const BuildingKindSchema = z.enum([
  'hq',      // losing it = defeat
  'factory', // produces ammo, owns supply trucks
  'depot',   // stores ammo, trucks can reload here (forward base)
  'barracks',// spawn point for allied ground units
  'airfield',// spawn point for allied air units
  'lab',     // required to research global upgrades (optional)
]);
export type BuildingKind = z.infer<typeof BuildingKindSchema>;

export const BuildingSchema = z.object({
  ...CombatantBase,
  kind: BuildingKindSchema,
  /** footprint in tiles */
  w: z.number().int().positive().default(2),
  h: z.number().int().positive().default(2),
  buildTime: z.number().nonnegative().default(5),
  /** factory: rounds per second produced */
  productionRate: z.number().nonnegative().default(0),
  /** factory: ammo types it can be set to produce */
  produces: z.array(Id).default([]),
  /** factory/depot: max stored rounds */
  storage: z.number().int().nonnegative().default(0),
  /** factory: unit def id of its supply truck, and how many it keeps alive */
  truckUnit: Id.optional(),
  truckCount: z.number().int().nonnegative().default(0),
  /** seconds to rebuild a lost truck */
  truckRebuildTime: z.number().nonnegative().default(10),
  upgrades: z.array(Id).default([]),
  locked: z.boolean().default(false),
});
export type BuildingDef = z.infer<typeof BuildingSchema>;

// ---------------------------------------------------------------- upgrades

export const StatNameSchema = z.enum([
  'hp', 'turnRate', 'detectionRange', 'detectionAccuracy', 'ammoCapacity',
  'speed', 'evasion', 'stealth', 'cargo',
  'productionRate', 'storage',
  // weapon stats (applied to every weapon of the affected entity)
  'range', 'reloadTime', 'accuracy', 'damageMul', 'projectileSpeed',
]);
export type StatName = z.infer<typeof StatNameSchema>;

export const UpgradeEffectSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stat'), stat: StatNameSchema, op: z.enum(['add', 'mul']), value: z.number() }),
  /** "типы оружия": adds a weapon to affected entities */
  z.object({ type: z.literal('addWeapon'), weaponId: Id }),
  /** "типы целей": all weapons of affected entities may also target this layer */
  z.object({ type: z.literal('addTargetLayer'), layer: LayerSchema }),
  /** lets weapons of affected entities also use this ammo type */
  z.object({ type: z.literal('addAmmoType'), ammoTypeId: Id }),
  /** global only: makes a locked tower/unit/building def available */
  z.object({ type: z.literal('unlock'), defId: Id }),
]);
export type UpgradeEffect = z.infer<typeof UpgradeEffectSchema>;

export const UpgradeSchema = z.object({
  id: Id,
  name: z.string(),
  description: z.string().default(''),
  cost: z.number().nonnegative(),
  /** seconds */
  researchTime: z.number().nonnegative().default(0),
  /** global = researched once per side, affects all matching entities; local = bought per entity */
  scope: z.enum(['global', 'local']),
  requires: z.array(Id).default([]),
  /** which defs are affected. Empty ids = all entities of that kind. */
  appliesTo: z.object({
    kind: z.enum(['tower', 'unit', 'building', 'any']),
    ids: z.array(Id).default([]),
  }).default({ kind: 'any', ids: [] }),
  effects: z.array(UpgradeEffectSchema).min(1),
});
export type UpgradeDef = z.infer<typeof UpgradeSchema>;

// ---------------------------------------------------------------- map

export const TerrainTypeSchema = z.object({
  id: Id,
  /** single char used in map.rows */
  char: z.string().length(1),
  name: z.string(),
  /** cost multiplier for 'ground' movement; null = impassable for ground units */
  groundCost: z.number().positive().nullable(),
  /** 'road' movers may only use tiles with isRoad */
  isRoad: z.boolean().default(false),
  buildable: z.boolean().default(true),
  color: z.string(),
});
export type TerrainTypeDef = z.infer<typeof TerrainTypeSchema>;

export const SpawnPointSchema = z.object({
  id: Id,
  side: SideSchema,
  x: Pos,
  y: Pos,
});
export type SpawnPoint = z.infer<typeof SpawnPointSchema>;

/** Structure pre-placed on the map (HQs, enemy towers, starting factory...) */
export const PlacedStructureSchema = z.object({
  defId: Id, // tower or building def id
  side: SideSchema,
  /** top-left tile */
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
});
export type PlacedStructure = z.infer<typeof PlacedStructureSchema>;

export const RectSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
});

export const MapSchema = z.object({
  width: z.number().int().min(8).max(512),
  height: z.number().int().min(8).max(512),
  /** height strings of width chars each; chars refer to terrainTypes[].char */
  rows: z.array(z.string()),
  spawns: z.array(SpawnPointSchema),
  structures: z.array(PlacedStructureSchema).default([]),
  /** where each side may build; empty = anywhere buildable */
  buildZones: z.array(z.object({ side: SideSchema, rect: RectSchema })).default([]),
});
export type MapDef = z.infer<typeof MapSchema>;

// ---------------------------------------------------------------- waves & rules

export const WaveSchema = z.object({
  /** seconds from game start */
  at: z.number().nonnegative(),
  side: SideSchema.default('enemy'),
  spawnId: Id,
  groups: z.array(z.object({
    unitId: Id,
    count: z.number().int().positive(),
    /** seconds between consecutive spawns of this group */
    interval: z.number().nonnegative().default(1),
  })).min(1),
});
export type WaveDef = z.infer<typeof WaveSchema>;

export const RulesSchema = z.object({
  tickRate: z.number().int().min(5).max(120).default(20),
  startMoney: z.object({ player: z.number(), enemy: z.number() }).default({ player: 500, enemy: 0 }),
  /** money per second */
  income: z.object({ player: z.number(), enemy: z.number() }).default({ player: 2, enemy: 0 }),
  /** fraction of cost refunded on sell */
  sellRefund: Prob.default(0.5),
  /** a tower requests resupply when ammo < threshold * capacity */
  resupplyThreshold: Prob.default(0.5),
  /** win when all waves are spent and no enemy units remain (in addition to destroying enemy HQ) */
  winOnWavesCleared: z.boolean().default(true),
});
export type RulesDef = z.infer<typeof RulesSchema>;

export const WorldSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  meta: z.object({
    name: z.string(),
    author: z.string().default(''),
    description: z.string().default(''),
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
});
/** Parsed (defaults applied) world. */
export type World = z.infer<typeof WorldSchema>;
/** Raw JSON as written in a file (defaults optional). */
export type WorldInput = z.input<typeof WorldSchema>;

/**
 * Enemy AI contracts (phase 6b). The AI lives outside the deterministic core: it reads a compact,
 * JSON-serialisable summary of the game (`AiView`) and answers with ordinary `Command`s that the
 * game loop enqueues into the simulation. The view also goes verbatim into an LLM prompt, so it
 * is kept small (a few KB): numbers are rounded, lists are capped, ids are used instead of objects.
 */
import type { BuildingKind, Movement, Side, UnitBehavior, World } from '../core/schema';
import type { Command, DefIndex, GameState, Grid } from '../core/types';

/** What the AI modules need from a simulation (read-only). `Simulation` and the UI's SimLike satisfy it. */
export interface AiSimRef {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  readonly state: GameState;
}

/** Damage per second against armor classes (best ammo, accuracy included); only non-zero entries. */
export type Dps = Record<string, number>;

/** One of my towers / buildings. */
export interface AiStructure {
  id: number;
  def: string;
  /** centre, tiles (rounded) */
  x: number;
  y: number;
  /** hp, % of max; missing = 100 (undamaged) */
  hp?: number;
  /** ammo, % of capacity (only for structures that store ammo for their weapons) */
  ammo?: number;
  /** under construction */
  building?: true;
  /** under construction: % built; with rules.construction.crews also "builders at the site/crew", e.g. "1/3" */
  done?: number;
  crew?: string;
  /** phase 14a: only a construction plan (not started; hp left out): waits for "builder" / "materials" / "units" off its footprint */
  plan?: string[];
  /** an opponent weapon is aiming at it */
  attacked?: true;
  /** factory: ammo type in production (null = off) and stock, % of storage */
  producing?: string | null;
  stock?: number;
  /** local upgrades already bought */
  ups?: string[];
  /** phase 17d: extra trucks bought here (addTruck), a local upgrade in progress, the depot stock target (fraction) when set */
  xt?: number;
  upg?: true;
  tgt?: number;
  /** phase 23c: supply link target id (setSupplyLink), supply priority (h high / l low), distance to the nearest road (storages, heavy trucks in the world) */
  ln?: number;
  pr?: 'h' | 'l';
  rd?: number;
}

/** A cluster of visible opponent units. */
export interface AiEnemyGroup {
  x: number;
  y: number;
  n: number;
  /** unit def id -> count */
  types: Record<string, number>;
  air?: true;
  /** inside my build zone (or nearer to my HQ than to theirs when the map has no zones) */
  near?: true;
}

/** Free 1x1 tile for a tower; `s` = how much opponent traffic it covers, `d` = distance to my HQ. */
export interface AiSpot { x: number; y: number; s: number; d: number }

export interface AiTowerInfo {
  id: string; cost: number; hp: number; range: number; dps: Dps;
  /** phase 13: hidden from the opponent until it fires / an enemy comes close (an ambush nest) */
  camo?: true;
  /** phase 13 (rules.construction.crews): builders for the full build speed */
  crew?: number;
  /** phase 15: indirect-fire (artillery) weapon: [range, minRange, scatter] (fires at spotted targets / setFireTarget) */
  ind?: [number, number, number];
}

export interface AiBuildingInfo {
  id: string; cost: number; kind: BuildingKind; w: number; h: number;
  produces?: string[];
  /** money/s it earns while standing (extractors) */
  income?: number;
  /** must cover a resource deposit tile: build it only on spots.resource */
  res?: true;
  /** phase 13: hidden from the opponent (a cache) */
  camo?: true;
  /** phase 13 (rules.construction.crews): builders for the full build speed */
  crew?: number;
  /** phase 17d: extra trucks that may be bought for it (addTruck); units a launch building makes at once (productionSlots > 1) */
  xt?: number;
  sl?: number;
}

/** One of my ground combat units for the scripted army plan (not sent to the LLM): ids for orderUnits. */
export interface AiArmyUnit {
  id: number; def: string; x: number; y: number;
  /** waiting: state holding at the rally point, or under an entrench order (dug in or on its way) */
  held?: true;
  /** retreating / rearming (sustain): leave it alone */
  away?: true;
  /** standing order: h hold, m move, a attack-move, e entrench / ambush, g guard, t attack a target, c nothing special (missing = none: default advance) */
  o?: 'h' | 'm' | 'a' | 'e' | 'g' | 't';
  /** phase 13: can build (construction crew member); `at` = the site it works on (buildingAt) */
  bld?: true;
  at?: number;
  /** move / attack-move order: it has reached its point */
  arr?: true;
  /** low on ammo or fuel (ammo <= 25 %, fuel <= 30 %): a resupply order is due */
  lw?: true;
  /** phase 14c (rules.fuel): fuel left, in fuel units */
  f?: number;
  /** phase 22c: an opponent weapon is aimed at it right now (even from out of sight: artillery) */
  hit?: true;
}

/**
 * An attack lane from my HQ to the opponent HQ (phase 12e), cheapest first: `w` = one waypoint to attack-move through
 * (missing = the direct route), `c` = route cost (time at road speed), `t` = cost of the visible opponent towers
 * covering it (missing = none seen).
 */
export interface AiLane { w?: [number, number]; c: number; t?: number }

/** A group of my own combat units (for orderUnits): centre and unit ids. */
export interface AiSquad { x: number; y: number; ids: number[]; types: Record<string, number>; dug?: number }

export interface AiUnitInfo {
  id: string; cost: number; hp: number; speed: number; move: Movement; role: UnitBehavior;
  armor: string; dps: Dps;
  /** orders it can take (entrench, camouflage), research included */
  ab?: string[];
  /** fuel tank (rules.fuel on and the unit burns fuel) */
  fuel?: number;
  /** phase 14c: fuel burned per tile */
  fu?: number;
  /** building def it must be launched from (def.requiresBuilding): spawnUnit fromId = one of launch[needs] */
  needs?: string;
  /** phase 13 (rules.production): seconds to produce one */
  pt?: number;
  /** phase 15: indirect-fire (artillery) weapon: [range, minRange, scatter] (fires at spotted targets / orderUnits bombard) */
  ind?: [number, number, number];
  /** phase 22c: preferred (first) ammo type of each of its weapons; inf = moves on foot */
  am?: string[]; inf?: true;
  /** phase 20c (RTS): a foot unit (infantry; rides trucks, digs in) */
  foot?: true;
}

/** rules.fuel summary for my side (present only when fuel is on). */
export interface AiFuelInfo {
  /** ammo type used as fuel (factories producing it = refineries) */
  type: string;
  /** my units with a fuel tank; how many are low (at / below resupply threshold) and dry */
  units: number;
  low: number;
  dry: number;
  /** fuel kept in my factories / depots / airfields */
  stock: number;
  /** my finished factories currently producing fuel; factories (also unfinished) that can make it */
  making: number;
  makers: number;
}

export interface AiResearchInfo {
  id: string; cost: number;
  /** short effect summary, e.g. "unlock missile_tower", "cannon_tower: +target air", "all towers: accuracy x1.15" */
  what: string;
  /** 12c.4: present (true) only when it can't be started yet for lack of a finished own lab — build one first */
  needsLab?: true;
}

export interface AiLocalUpgradeInfo {
  id: string; cost: number; what: string;
  /** structure def ids that can buy it */
  for: string[];
}

/** phase 20c: my supply truck. idle = no delivery and not moving; res = reserved as a transport (carrying set); riders = boarded ids; cargo = rounds in the bed */
export interface AiTruck { id: number; x: number; y: number; idle: boolean; res: boolean; riders: number[]; cargo: number; seats: number }

/** phase 23c: my ground supply truck for the supply tools. h = heavy (bulkOnly, roadOnly); a = attached to this many units; res = carries passengers; c = cargo, % of its bed */
export interface AiLogiTruck { id: number; x: number; y: number; c: number; h?: true; a?: number; res?: true }

export interface AiView {
  side: Side;
  /** game time, s */
  time: number;
  money: number;
  /** income, money/s: passive + my standing income buildings */
  income: number;
  /** HQ centres */
  hq: { x: number; y: number } | null;
  enemyHq: { x: number; y: number } | null;
  /** armor class ids worn by aircraft (dps against them = anti-air) */
  airArmor: string[];
  mine: {
    structures: AiStructure[];
    /** my units by def id (supply trucks / engineers excluded) */
    units: Record<string, number>;
    /** my ground combat units in up to 3 groups (up to 6 ids each) (ids for orderUnits; dug = how many are dug in) */
    squads: AiSquad[];
    /** every ground combat unit of mine that is not retreating (scripted AI only; left out of LLM prompts), up to 60 */
    army?: AiArmyUnit[];
    /** phase 20c (transports enabled): my ground supply trucks [up to 24]; aboard = ids of my units riding in a transport */
    trucks?: AiTruck[];
    aboard?: number[];
  };
  enemy: {
    /** visible opponent units by def id (supply excluded; undetected stealth units are hidden) */
    units: Record<string, number>;
    /** same, by armor class */
    byArmor: Record<string, number>;
    /** visible aircraft */
    air: number;
    /** phase 21b: entity ids of the visible aircraft (the AI counts distinct aircraft, not repeat sightings) */
    airIds?: number[];
    /** up to 6 biggest clusters */
    groups: AiEnemyGroup[];
    /** opponent towers by def id */
    towers: Record<string, number>;
    /** opponent structures able to shoot aircraft */
    antiAir: number;
    /** visible opponent structures (buildings + towers) and the opponent HQ's hp %, if visible */
    structs: number;
    hqHp?: number;
    /** phase 13: visible supply units [id, x, y] (up to 6) */
    trucks?: [number, number, number][];
    /** their def ids (an ambush trigger) */
    truckDefs?: string[];
    /** phase 13: visible finished opponent towers [x, y, range] (up to 8) */
    tpos?: [number, number, number][];
    /** phase 13: visible opponent non-tower buildings (up to 6): hq, factory, depot... first; k = building kind */
    bldgs?: { id: number; def: string; x: number; y: number; k: string }[];
  };
  spots: {
    /** best 1x1 tower tiles by covered opponent traffic (all reachable by supply trucks) */
    tower: AiSpot[];
    /** free 1x1 tiles near my HQ (good for anti-air) */
    base: AiSpot[];
    /** free top-left tiles for each building footprint, near my HQ and a road (off resource deposits) */
    building: { w: number; h: number; at: [number, number][] }[];
    /** free top-left tiles over resource deposits for each building with res (extractors), nearest to my HQ first */
    resource: { def: string; at: [number, number][] }[];
    /** phase 13 (build anywhere): per field depot / camouflaged building def: free top-left tiles next to route points [x, y, k] (k = index in `route`) */
    field?: { def: string; at: [number, number, number][] }[];
    /** phase 13: free 1x1 tiles off the road next to route points for camouflaged towers (ambush nests) [x, y, k] */
    nest?: { def: string; at: [number, number, number][] }[];
    /** phase 18c: places next to route points for a forward base (barracks / fuel factory / ammo factory), same shape as `field`; long routes only */
    fwd?: { def: string; at: [number, number, number][] }[];
  };
  /** phase 13: the direct route from my HQ to the opponent HQ, sampled every ~8 tiles (build anywhere only) */
  route?: [number, number][];
  /** phase 17d: per attack lane (same order as `lanes`; [0] = the route above): its route points and field depot places */
  alts?: { route: [number, number][]; field?: { def: string; at: [number, number, number][] }[] }[];
  /** phase 13 rules: crews = construction needs builders; prod = units are produced over time (maxQueue); plans = maxPlans (builds only mark plans) */
  rts?: { crews?: true; prod?: number; plans?: number };
  /** phase 14c: the supply truck I can buy (cheapest ground one) and how many trucks I have */
  truck?: { id: string; cost: number; n: number };
  towers: AiTowerInfo[];
  buildings: AiBuildingInfo[];
  units: AiUnitInfo[];
  /** global upgrades researchable now (requirements met, not done / in progress) */
  research: AiResearchInfo[];
  researching: string[];
  /** research requires a lab building, and whether I have a finished one */
  needsLab: boolean;
  hasLab: boolean;
  localUpgrades: AiLocalUpgradeInfo[];
  /** ammo type -> how many "magazines" my structures/units are missing (higher = more urgent) */
  ammoNeed: Record<string, number>;
  /** my spawn point ids (for spawnUnit of units without `needs`) */
  spawns: string[];
  /** building def named by some unit's `needs` -> my finished buildings of it (spawnUnit fromId); [] = none */
  launch: Record<string, number[]>;
  /** attack lanes to the opponent HQ for the army mode (rules.offRoad on; empty = just march by default) */
  lanes?: AiLane[];
  /** my command queue (phase 12b), e.g. "build:cannon_tower:12:5", "research:x", "unit:tank" */
  queue?: string[];
  /** phase 13b units in production (rules.production): "unit@site:seconds left", e.g. "tank@12:8" (site = building id or spawn id) */
  production?: string[];
  /** rules.squads on: unit cap at the rally point and whether my rally point is set (scripted AI only) */
  rally?: { max: number; set: boolean };
  /** rules.fuel on: my fuel situation */
  fuel?: AiFuelInfo;
  /** phase 23c (RTS, scripted AI only): which supply tools the rules allow, the heavy truck def (n = mine alive), my ground trucks */
  logi?: { att?: true; links?: true; prio?: true; heavy?: { id: string; cost: number; n: number }; trucks: AiLogiTruck[] };
  /** phase 25c (rules.formations.enabled): my formations (ids = living members) and the limits; triggers = how many I have */
  forms?: { max: number; maxTriggers: number; triggers: number; list: { id: number; name: string; ids: number[]; task: string | null; status: string }[] };
  /** phase 10b rules.roles (absent = full): structures = never spawnUnit / orderUnits; units = never build */
  role?: 'structures' | 'units';
  /** phase 10b rules.infiniteAmmo: ammo and fuel never run out (ammoNeed / fuel / factories don't matter) */
  infiniteAmmo?: true;
}

export interface AiDecision {
  commands: Command[];
  /** short chat message to the opponent */
  say?: string;
  /** diagnostics for the UI (not part of the decision) */
  meta?: {
    source: 'scripted' | 'llm' | 'fallback';
    /** commands dropped by validation, with reasons */
    dropped?: string[];
    /** why the LLM failed (fallback used) */
    error?: string;
    latencyMs?: number;
  };
}

export interface AiController {
  think(view: AiView): Promise<AiDecision>;
}

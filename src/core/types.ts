/**
 * Runtime contracts of the simulation. Pure data — no DOM, no classes with hidden state.
 * GameState must be JSON-serialisable (save games / replays / desync checks later).
 */
import type { Layer, Side, World } from './schema';

export type EntityId = number;

export interface Vec2 { x: number; y: number }

export type EntityKind = 'unit' | 'tower' | 'building';

export interface WeaponState {
  weaponId: string;
  /** turret heading, degrees, 0 = +x, 90 = +y (screen down) */
  angle: number;
  /** seconds until it may fire again */
  cooldown: number;
  targetId: EntityId | null;
}

export type UnitState =
  | 'moving'      // following path
  | 'engaging'    // stopped, shooting
  | 'entrenched'  // dug in for good
  | 'loading'     // supply: taking ammo at factory/depot
  | 'delivering'  // supply: driving to a consumer
  | 'unloading'   // supply: handing over ammo
  | 'returning'   // supply: back to home factory
  | 'building'    // engineer: constructing a structure
  | 'retreating'  // going back to a base to rearm / refuel / repair (retreatReason), or to a spawn point to leave
  | 'rearming'    // at a base, taking ammo / fuel / hp (rearmAtId)
  | 'holding'     // waiting at the side's rally point (rules.squads)
  | 'idle';

export interface Entity {
  id: EntityId;
  kind: EntityKind;
  defId: string;
  side: Side;
  /** centre position, tiles */
  x: number;
  y: number;
  /** air units are 'air', everything else 'ground' */
  layer: Layer;
  hp: number;
  /** body heading, degrees (units) */
  angle: number;
  weapons: WeaponState[];
  /** ammoTypeId -> rounds stored */
  ammo: Record<string, number>;
  /** phase 17: a timed local upgrade in progress (UpgradeDef.upgradeTime / materials); added to `upgrades` when done; one at a time */
  upgrading?: { upgradeId: string; remaining: number; materialsNeeded: number };
  /** phase 17: depot stock target as a fraction 0..1 of storage (setStockTarget); trucks fill it only up to this level; missing = default fill level */
  stockTarget?: number;
  /** phase 22: ammo types (fuel type included) this storage keeps; missing/null = every used type (demand-weighted) */
  stockTypes?: string[];
  /** phase 25 (rules.formations.enabled): id of the own formation this unit belongs to (at most one) */
  formation?: number;
  /** 25e: barracks / airfield — units it launches join this own formation (setJoinFormation) */
  joinFormation?: number;
  /** phase 23: a truck attached to these own units (attachTrucks): follows them, serves them first */
  attachedTo?: EntityId[];
  /** 23d: since when an attached truck is away from its group (loading / far); pool trucks serve the group after ATTACH_AWAY_MAX s */
  attachAwaySince?: number;
  /** phase 23: this storage feeds that storage (setSupplyLink) */
  supplyLink?: EntityId;
  /** phase 23: supply priority of a storage or unit (missing = normal) */
  supplyPriority?: 'high' | 'low';
  /** phase 17: extra trucks bought for this building (addTruck), on top of def.truckCount */
  extraTrucks?: number;
  /** local upgrades bought for this entity */
  upgrades: string[];
  /** >0 while under construction (structures) — inactive until 0 */
  buildRemaining: number;

  // ---- structures
  /** top-left tile + footprint, structures only */
  tile?: { x: number; y: number; w: number; h: number };

  // ---- units
  state?: UnitState;
  path?: Vec2[];
  pathIndex?: number;
  /** supply trucks: home factory, current delivery target */
  homeId?: EntityId;
  deliverToId?: EntityId | null;

  // ---- factories
  /** phase 9: null/undefined = automatic (all `produces` types, split by demand); an id = only that type */
  producing?: string | null;
  /** fractional production accumulator */
  productionProgress?: number;
  /** truck ids owned by this factory */
  trucks?: EntityId[];
  /** seconds until next truck is rebuilt */
  truckRebuild?: number;

  // ---- construction (phase 6)
  /** structures: delivered, not yet consumed construction/repair materials */
  materials?: number;
  /** hq/barracks: engineer ids it owns; seconds until the next one is replaced */
  engineers?: EntityId[];
  engineerRebuild?: number;
  /** current construction stall reason (event sent once per stall) */
  stalled?: 'materials' | 'engineer';
  /** hp restored in the current repair batch, reported in one 'repaired' event */
  repairedHp?: number;

  // ---- serialisable bookkeeping (must live here, not in module-level WeakMaps, so saves are exact)
  /** weapon indices that already emitted 'outOfAmmo' since their last shot */
  outOfAmmoReported?: number[];
  /** grid.version the current path was computed for */
  pathVersion?: number;
  /** entity id the unit is navigating to */
  goalId?: EntityId | null;
  /** state.time after which an unreachable path may be retried */
  repathAt?: number;
  /** entrenched units: seconds dug in without a target / dry without a truck coming (entrenchReleaseTime) */
  entrenchIdle?: number;

  // ---- phase 8
  /** fuel units left (rules.fuel; units with def.fuel > 0) */
  fuel?: number;
  /** why the unit is retreating / rearming */
  retreatReason?: 'ammo' | 'fuel' | 'hp' | 'order';
  /** base (factory / depot / airfield / hq) it retreats to or rearms at; null = heading to a spawn point to leave the map */
  rearmAtId?: EntityId | null;
  /** seconds at the base without receiving anything and no truck coming (rules.retreat.maxWait) */
  rearmIdle?: number;
  /** phase 12: logistics wants to serve this consumer but every route is blocked by danger (UI indicator) */
  supplyBlocked?: boolean;

  // ---- phase 9
  /** structures: state.time of the last damage taken (repair delay) */
  lastDamagedAt?: number;
  /** units: ordered max speed, tiles/s (<= def speed); missing = full speed */
  speedLimit?: number;
  /** units: standing order. entrench = dig in at (x, y) and stay; ambush = same + camouflage (if able) + hold fire until trigger */
  order?: UnitOrder;
  /** ambush units / camouflaged structures (13c): seconds left of being revealed (after firing; structures also while an enemy unit is near) */
  revealed?: number;
  /** units: own structure it guards (rules.guards) */
  guardOf?: EntityId;

  // ---- phase 13
  /** units: construction site it works on as a crew member (rules.construction.crews) */
  buildingAt?: EntityId;

  // ---- phase 14
  /** structures: only a construction plan (rules.construction.plans) — no hp, not targetable, hidden from the enemy, not blocking */
  planned?: boolean;
  /** phase 15: towers — point its indirect weapons bombard (setFireTarget); missing = automatic */
  fireTarget?: Vec2;
  /** phase 15: towers — with fireTarget: watch zone radius (fire only at enemies detected inside) instead of bombarding the point */
  fireWatchRadius?: number;
  /** phase 16: barracks / airfield — units it launches (production or spawnUnit, not guards / hold) get a move order to this point; missing = old behaviour (march off / side rally) */
  rallyPoint?: Vec2;
  /** phase 20: ids of the foot units this transport carries (in boarding order) */
  carrying?: EntityId[];
  /** phase 20: this unit rides inside that transport (off the map: not targetable, not simulated; follows it) */
  embarkedIn?: EntityId;
  /** 20a: foot unit walking to this own transport to board it (embark command); any other order / guard / crew drops it.
   *  A transport with `carrying` set (also `[]` = reserved: boarders on their way) is out of logistics and takes move / hold orders */
  boarding?: EntityId;
  /** 13d: units speed-limited by one matchSpeed command (id from state.nextId, tick it was given); released when no slow member is left */
  speedGroup?: { id: number; tick: number };
  /** 13d: state.time when danger first kept supply from this consumer (cleared when it needs nothing); after a while trucks go anyway */
  supplyBlockedSince?: number;
  /** 25h: state.time since when this stock airfield has been starving (a kept type below AIR_STARVE_FILL of its share; logistics) */
  airStarvedSince?: number;

  // ---- phase 18a
  /** 18a: a retreating ground unit that can't reach its base on the fuel it has (or ran dry on the way) waits here for a truck:
   *  fuel it had at the last reachability check (re-checked only when it got more); resumes at the resume levels */
  strandedFuel?: number;
  /** 18a: crew member assigned by recruit (not by a construct order) — may be swapped for a closer free builder while walking */
  crewAuto?: boolean;
  /** 19a: sites / plans — state.time since when no free builder was within rules.construction.crews.recruitRadius (empty crew);
   *  after CREW_FAR_WAIT s the nearest free builder at any distance is recruited */
  crewWaitSince?: number;

  // ---- phase 21a
  /** 21a: unit on a give-up hold (system hold, retreatReason kept) — state.time of its next resupply retry (sustain.GIVEUP_RETRY) */
  resupplyRetryAt?: number;
  /** 21a: state.time the unit stranded (strandedFuel set) — RTS: it stops waiting after sustain.STRAND_MAX_MUL × maxWait */
  strandedSince?: number;
  /** 21a (RTS, crews): state.time a site or one of its crew members last took enemy damage — the crew pulls back for
   *  construction.CREW_FIRE_PAUSE s (set on the site / the builder) */
  crewHitAt?: number;
  /** 21a: sites — where the crew waits while the site is under fire (set when the pause starts, dropped when it ends) */
  crewFallback?: Vec2;

  // ---- phase 22a
  /** 22a (RTS, ground): where a retreat with an attack / attack-move order started — after rearming, an attack too far to
   *  resume (sustain.RESUME_ATTACK_MAX) becomes a move back here (the unit holds at the regroup point) */
  regroupAt?: Vec2;
  /** 22a (RTS): structures — state.time of the last `structureAttacked` event (throttled, combat.ATTACKED_EVENT_GAP) */
  attackedAt?: number;
}

/** Which enemies spring an ambush: matching visible enemies in weapon range >= minCount. Empty filters = any enemy. */
export interface AmbushTrigger {
  armorClasses?: string[];
  unitIds?: string[];
  minCount?: number;
}

export type UnitOrder =
  | { type: 'entrench'; x: number; y: number; dug: boolean; digLeft: number }
  /** phase 12: move (attack = attack-move) to (x, y), then hold there (arrived) */
  | { type: 'move'; x: number; y: number; attack: boolean; arrived: boolean; /** phase 17: given by a building rally point (builders on it may still be recruited for construction) */ rally?: boolean;
      /** 19a: given to a builder from the free pool / a crew (no order, system hold, rally move, crew member): once arrived it may be recruited again */ crew?: boolean }
  | { type: 'hold'; x: number; y: number; /** 18a: given by the game (spawn hold, released crew, stranded, attack target gone), not by
     *  the player — an explicit (player) hold suppresses every retreat trigger and keeps builders out of recruiting; a system one doesn't */ system?: boolean }
  /** phase 15: keep firing indirect weapons at (x, y) */
  | { type: 'bombard'; x: number; y: number; /** 19a: where it stood when a retreat interrupted it — drives back there first */ at?: Vec2 }
  /** phase 15: hold; indirect weapons fire only at enemies detected inside the circle */
  | { type: 'watch'; x: number; y: number; radius: number; /** 19a: as bombard.at */ at?: Vec2 }
  /** phase 13: attack this enemy entity (path to it, fire at it first, fight others only in self-defence); then hold where it died */
  | { type: 'attack'; targetId: EntityId }
  /** group = units ordered together spring together; sprung = fire freely (stays dug in) */
  | { type: 'ambush'; x: number; y: number; dug: boolean; digLeft: number; trigger: AmbushTrigger; group: number; sprung: boolean };

/** A remembered danger spot of one side (a supply unit was hit there), see rules.logistics. */
export interface DangerMark {
  x: number;
  y: number;
  /** state.time when the mark expires */
  until: number;
}

export interface Projectile {
  id: number;
  side: Side;
  ammoTypeId: string;
  weaponId: string;
  sourceId: EntityId;
  x: number; y: number;
  /** impact point */
  tx: number; ty: number;
  speed: number;
  /** pre-rolled at fire time; if true damage goes to targetId (plus splash) */
  hit: boolean;
  targetId: EntityId | null;
  damage: number;
  /** layer of the original target, used for splash after the target is gone */
  layer: Layer;
}

export interface Research {
  upgradeId: string;
  remaining: number;
}

export interface SideState {
  money: number;
  /** completed global upgrades */
  researched: string[];
  researching: Research[];
  /** phase 12: commands waiting for money (build / research / spawnUnit / upgradeEntity), run in order when affordable; max 10 */
  queue?: Command[];
  /** rules.squads: where newly sent units gather; null/missing = no rally point */
  rally?: Vec2 | null;
  /** phase 13 (rules.production): units paid for and being made; each launch site works on its first item only */
  production?: ProductionItem[];
}

/** A unit in production (rules.production). site = launch building id (as string) or spawn point id. */
export interface ProductionItem {
  unitId: string;
  site: string;
  /** seconds left; counts down only for the first item of its site */
  left: number;
  spawnId?: string;
  fromId?: EntityId;
  guardId?: EntityId;
  hold?: boolean;
  /** 21a: spawnUnit.march — the old behaviour without a rally point (goes to its behaviour instead of a system hold) */
  march?: boolean;
}

/** 'draw' (phase 24): only from a score / time-limit ending with equal scores or limit.onTime 'draw' */
export type Outcome = 'playing' | 'won' | 'lost' | 'draw';

/** Phase 24: a running planning pause. While set, step() applies commands but runs no system and does not advance
 *  tick / time; pausedFrames counts the frames instead (lockstep frame = tick + pausedFrames).
 *  kind: budget = a side's own pause (drains budget of every side that is not ready); request = an agreed pause
 *  (free, ends at `left` = 0 unless extended); resume = a loaded "continue later" game (free, no timer). */
export interface PauseState {
  kind: 'budget' | 'request' | 'resume';
  by?: Side;
  /** sides that agreed to go on; the pause ends when both are ready (a side with no budget left counts as ready in a budget pause) */
  ready: Record<Side, boolean>;
  /** request pause: seconds left (real frames / tickRate); missing for budget / resume */
  left?: number;
  /** a pending extension request (request pause) */
  extendBy?: Side;
}

/** Phase 25: what a formation does. Ground formations move together (speed of the slowest member, matchSpeed). */
export type FormationTask =
  /** go to (x, y); attack = fight on the way (attack-move), false = avoid contact: return fire only, keep going.
   *  onArrival: hold (stand and fight), entrench (dig in), clear (attack-move sweep of `radius` around the point, then entrench) */
  | { type: 'move'; x: number; y: number; attack: boolean; onArrival: 'hold' | 'entrench' | 'clear'; radius?: number }
  /** stay near another own formation and fight what attacks it (escort / cover) */
  | { type: 'escort'; formationId: number }
  /** supply trucks of this formation serve that formation first (attachTrucks to its current members, kept in step with membership) */
  | { type: 'supply'; formationId: number }
  /** artillery / air: hit what that formation is in contact with (artillery: bombard the contact point while in range; aircraft: attack-move there, then home) */
  /** 25e: followDist — indirect-fire members without a contact to hit stay this many tiles behind the target formation (default SUPPORT_FOLLOW); aircraft sortie only if the contact point is within their fuel range */
  | { type: 'support'; formationId: number; followDist?: number }
  /** 25e: indirect-fire members bombard the point (others hold) — a fire mission without leaving the formation */
  | { type: 'bombard'; x: number; y: number }
  /** hold where they are */
  | { type: 'hold' };

/** Phase 25: when a trigger fires. */
export type TriggerCondition =
  /** the formation finished its move (all alive ground members within ARRIVE_RADIUS of the goal, or its task is done) */
  /** 25e: x / y = the goal this trigger was written for (fires only when the formation arrived THERE; the UI / plan tools fill it from the
   *  formation's move task at creation); minFraction = share of current members (retreating / rearming / far ones count as absent) that must be within ARRIVE_RADIUS (default 0.7) */
  | { type: 'arrived'; formationId: number; x?: number; y?: number; minFraction?: number }
  /** 25e: every alive member has fuel and ammo ≥ fraction of capacity and none is retreating / rearming (ready for the next stage) */
  | { type: 'ready'; formationId: number; fraction: number }
  /** 25e: average fuel or ammo of the members below fraction */
  | { type: 'supplyLow'; formationId: number; fraction: number }
  /** a member of the formation fired or was hit by an enemy */
  | { type: 'contact'; formationId: number }
  /** the formation lost at least this fraction of its members (by count, from when the trigger was added) */
  | { type: 'losses'; formationId: number; fraction: number }
  /** game time reached `at` seconds */
  | { type: 'time'; at: number }
  /** an own entity sees an enemy unit inside the circle */
  | { type: 'enemyNear'; x: number; y: number; radius: number };

/** Phase 25: a conditional operation step — when `when` holds, give each listed formation its task (once). */
export interface Trigger {
  id: number;
  /** player-visible name (e.g. "artillery after Alpha") */
  name?: string;
  when: TriggerCondition;
  then: { formationId: number; task: FormationTask }[];
  /** set when it fired (kept for the UI / plan view; fired triggers never fire again) */
  firedAt?: number;
  /** 25a (core bookkeeping): state.time when added (a contact before that doesn't fire it) */
  addedAt?: number;
  /** 25a: `losses` — the formation's members when the trigger was added (losses = how many of them died); 25g: members that join later are added */
  base?: EntityId[];
}

/** Phase 25: a named group of own units ("Alpha"). Members that die drop out; empty formations stay until disbanded. */
export interface Formation {
  id: number;
  name: string;
  unitIds: EntityId[];
  task: FormationTask | null;
  /** derived each tick by the core: idle (no task) / moving / arrived / engaged (contact within CONTACT_MEMORY s) / empty.
   *  25e: move — arrived only while ≥ ARRIVE_FRACTION of the current members are at the goal; escort / support / supply / bombard — arrived
   *  ("in position") unless a member is driving; engaged only for contacts of members within CONTACT_RADIUS of the formation's centre */
  status: 'idle' | 'moving' | 'arrived' | 'engaged' | 'empty';
  /** state.time of the last contact of any member */
  contactAt?: number;
  /** 25a (core bookkeeping, not for the UI to set): where the last contact was (the enemy shooter / the target) — support aims there */
  contact?: Vec2;
  /** 25a: move task progress — leg 0 = the move itself, 1.. = sweep legs of onArrival 'clear'; done = onArrival applied */
  leg?: number;
  done?: boolean;
  /** 25a: escort / support — the point last ordered (re-issued when it drifts) */
  goal?: Vec2;
  /** 25a: state.time of the last order batch (re-issue throttle) */
  issuedAt?: number;
  /** 25e (core bookkeeping): state.time the current contact episode began (a contact after > CONTACT_MEMORY s of quiet starts a new one) */
  contactSince?: number;
  /** 25e: why the task can't be carried out right now (a reason key, i18n/reasons.ts localizeReason), e.g. aircraft can't reach the support point */
  note?: string;
}

/** Phase 24: running score tally (only kept when rules.planning.enabled or rules.limit.time > 0). */
export interface ScoreTally {
  /** cost of enemy entities this side destroyed (units: def cost; structures: def cost incl. bought upgrades) */
  killed: number;
  /** cost of own entities lost */
  lost: number;
}

/** Phase 24: score breakdown (core/score.ts scoreOf) — total = killed + ASSET_WEIGHT × assets. */
export interface ScoreBreakdown {
  killed: number;
  lost: number;
  /** cost of own living, finished entities (no plans / open sites) */
  assets: number;
  total: number;
}

export interface GameState {
  tick: number;
  /** seconds */
  time: number;
  nextId: number;
  rngState: number;
  entities: Record<EntityId, Entity>;
  projectiles: Projectile[];
  sides: Record<Side, SideState>;
  /** per wave index: how many units of each group already spawned */
  waveProgress: { spawned: number[] }[];
  outcome: Outcome;
  /** Grid.version at save time, so units' pathVersion stays meaningful after load */
  gridVersion?: number;
  /** per side: remembered danger spots for truck routing (logistics); missing = none */
  danger?: Record<Side, DangerMark[]>;
  /** phase 16: finished terrain works — tile index (y * width + x) -> terrain type id; applied over World.map by the grid (load / restart too); missing = none */
  terrainEdits?: Record<number, string>;
  /** 20a: units riding in a transport (Entity.embarkedIn), kept out of `entities` so no system sees them (not targetable,
   *  no vision, not simulated); back into `entities` on disembark, removed (destroyed) with the transport; missing = none */
  embarked?: Record<EntityId, Entity>;
  /** phase 24: running planning pause (missing = running) */
  pause?: PauseState;
  /** phase 24: frames stepped while paused (lockstep frame index = tick + pausedFrames); missing = 0 */
  pausedFrames?: number;
  /** phase 24: planning budget left per side, seconds (missing = rules.planning.budget) */
  pauseBudget?: Record<Side, number>;
  /** phase 24: pending agreed-pause request (pauseRequest) by this side, waiting for the other's accept */
  pauseRequest?: Side;
  /** phase 24: sides that asked to end the game by score now ("Enough"); ends when both did */
  endRequest?: Side[];
  /** phase 24: score tally per side (see ScoreTally) */
  score?: Record<Side, ScoreTally>;
  /** phase 25: formations and operation triggers per side (rules.formations.enabled); ids from state.nextId; missing = none */
  formations?: Record<Side, Formation[]>;
  triggers?: Record<Side, Trigger[]>;
  /** phase 24: how the game ended when not by HQ / waves: 'time' (limit), 'agreed' (endRequest by both) */
  endedBy?: 'time' | 'agreed';
}

// ---------------------------------------------------------------- commands (UI -> sim)

export type Command =
  | { type: 'build'; side: Side; defId: string; x: number; y: number }   // top-left tile
  | { type: 'sell'; side: Side; entityId: EntityId }
  | { type: 'upgradeEntity'; side: Side; entityId: EntityId; upgradeId: string }
  /** phase 17: buy one more truck for an own building with truckUnit (≤ def.maxExtraTrucks) */
  | { type: 'addTruck'; side: Side; entityId: EntityId }
  /** phase 17: set how full an own depot is kept (fraction 0..1 of storage; null = default) */
  | { type: 'setStockTarget'; side: Side; entityId: EntityId; fraction: number | null }
  /** phase 22: choose which ammo types a depot / airfield keeps (null = automatic) */
  | { type: 'setStockTypes'; side: Side; entityId: EntityId; types: string[] | null }
  /** phase 23 (rules.logistics.attachments): attach trucks to a group of own units (null / [] = detach) */
  | { type: 'attachTrucks'; side: Side; truckIds: EntityId[]; unitIds: EntityId[] | null }
  /** phase 23 (rules.logistics.supplyLinks): storage fromId feeds storage toId (null = unlink) */
  | { type: 'setSupplyLink'; side: Side; fromId: EntityId; toId: EntityId | null }
  /** phase 23 (rules.logistics.priorities): supply priority for storages / units */
  | { type: 'setSupplyPriority'; side: Side; entityIds: EntityId[]; priority: 'high' | 'normal' | 'low' }
  /** phase 20: foot units walk to the transport and board it (up to def.passengers) */
  | { type: 'embark'; side: Side; unitIds: EntityId[]; transportId: EntityId }
  /** phase 20: everyone aboard gets off around the transport (it must be stopped on a passable tile) */
  | { type: 'disembark'; side: Side; transportId: EntityId }
  /** phase 25 (rules.formations.enabled): make a formation of own units (they leave any other formation); name ≤ 24 chars */
  | { type: 'createFormation'; side: Side; name: string; unitIds: EntityId[]; task?: FormationTask | null }
  /** phase 25: replace the members (units leave other formations) / rename; disband = remove it (members keep their current orders) */
  | { type: 'editFormation'; side: Side; formationId: number; unitIds?: EntityId[]; name?: string;
      /** 25e: add / remove members without listing all (applied after unitIds) */ addIds?: EntityId[]; removeIds?: EntityId[] }
  /** 25e: units launched from this own barracks / airfield join the formation (null = stop) */
  | { type: 'setJoinFormation'; side: Side; buildingId: EntityId; formationId: number | null }
  | { type: 'disbandFormation'; side: Side; formationId: number }
  /** phase 25: give the formation a task now (null = drop it; members go back to their behaviour) */
  | { type: 'setFormationTask'; side: Side; formationId: number; task: FormationTask | null }
  /** phase 25: add an operation trigger (id assigned by the core) / remove one */
  | { type: 'addTrigger'; side: Side; trigger: Omit<Trigger, 'id' | 'firedAt'> }
  | { type: 'removeTrigger'; side: Side; triggerId: number }
  /** phase 24 (rules.planning.enabled): start a budget pause (needs budget left, no pause running) / say ready to go on (any pause) / take back ready (budget pause: spends own budget) */
  | { type: 'pause'; side: Side; action: 'start' | 'ready' | 'unready' }
  /** phase 24: ask for an agreed extra pause (or, during a request pause, an extension); 'accept' / 'decline' answer the other side's request */
  | { type: 'pauseRequest'; side: Side; action: 'ask' | 'accept' | 'decline' }
  /** phase 24: ask to end the game now with a score verdict ("Enough"); 'cancel' takes it back. Ends when both sides asked (the AI agrees at once). */
  | { type: 'endByScore'; side: Side; action: 'ask' | 'cancel' }
  | { type: 'research'; side: Side; upgradeId: string }
  /** spawnId for ordinary units; units with def.requiresBuilding launch from fromId (or the side's first such building) */
  /** hold: the new unit gets a hold order where it appears instead of marching off (phase 12) */
  | { type: 'spawnUnit'; side: Side; unitId: string; spawnId?: string; fromId?: EntityId; guardId?: EntityId; hold?: boolean;
      /** 21a (RTS): with no hold / guard / rally the unit gets a system hold at its launch point; march = the old behaviour (goes to its behaviour, e.g. the assault march) */ march?: boolean }
  /** phase 12 build/research queue: enqueue a build / research / spawnUnit / upgradeEntity to run when affordable; unqueue by index */
  | { type: 'queue'; side: Side; cmd: Command }
  | { type: 'unqueue'; side: Side; index: number }
  /** phase 13: cancel a unit in production (index in SideState.production), full refund */
  | { type: 'cancelProduction'; side: Side; index: number }
  /** phase 15: a tower with an indirect weapon fires at point (x, y); null = back to automatic targeting */
  | { type: 'setFireTarget'; side: Side; entityId: EntityId; point: Vec2 | null; watchRadius?: number }
  /** rules.squads: set (point) or clear (null) the side's rally point */
  | { type: 'setRally'; side: Side; point: Vec2 | null }
  /** phase 16: per-building rally point of an own barracks / airfield (any point on the map; null = clear) */
  | { type: 'setBuildingRally'; side: Side; entityId: EntityId; point: Vec2 | null }
  /** rules.squads: every unit holding at the rally point attacks */
  | { type: 'releaseSquad'; side: Side }
  /** ammoTypeId null = automatic production of all the factory's types (default) */
  | { type: 'setProduction'; side: Side; entityId: EntityId; ammoTypeId: string | null }
  /** phase 9 unit orders (own non-supply / non-engineer units). speed: limit null = full speed.
   *  entrench / ambush: drive to the spot and dig in there (13d: no longer clamped to entrenchRadius). resume: drop the order, back to its behavior. */
  | { type: 'orderUnits'; side: Side; ids: EntityId[]; order:
      | { type: 'speed'; limit: number | null }
      | { type: 'matchSpeed' }
      | { type: 'entrench'; x: number; y: number }
      | { type: 'ambush'; x: number; y: number; trigger: AmbushTrigger }
      | { type: 'guard'; targetId: EntityId }
      /** phase 12: go to (x, y); attack = engage enemies met on the way (attack-move), else only return fire while moving. Then hold there. */
      | { type: 'move'; x: number; y: number; attack: boolean }
      /** phase 12: stay where it is, fight what comes in range */
      | { type: 'hold' }
      /** phase 12: go to the nearest base, refill ammo + fuel (+ heal) to full, then come back to the previous order / spot */
      | { type: 'resupply' }
      /** phase 13: attack a specific visible enemy entity */
      | { type: 'attack'; targetId: EntityId }
      /** phase 15: indirect weapons fire at point (x, y) until ordered otherwise (blind fire needs the blindFire ability); other units ignore */
      | { type: 'bombard'; x: number; y: number }
      /** phase 15: indirect weapons fire only at enemies detected inside the circle (x, y, radius ≤ rules.artillery.maxWatchRadius); spotting never reveals a camouflaged spotter */
      | { type: 'watch'; x: number; y: number; radius: number }
      /** phase 13: builders join the crew of an own construction site */
      | { type: 'construct'; siteId: EntityId }
      | { type: 'resume' } };

// ---------------------------------------------------------------- events (sim -> render/UI), per tick

export type GameEvent =
  | { type: 'shot'; sourceId: EntityId; weaponId: string; ammoTypeId?: string; x: number; y: number; tx: number; ty: number; hit: boolean }
  | { type: 'impact'; x: number; y: number; radius: number; ammoTypeId: string }
  | { type: 'damage'; entityId: EntityId; amount: number }
  | { type: 'destroyed'; entityId: EntityId; defId: string; kind: EntityKind; side: Side; x: number; y: number; /** 20a: 'transport' = a passenger killed with its transport */ cause?: 'fuel' | 'transport' }
  | { type: 'spawned'; entityId: EntityId }
  | { type: 'built'; entityId: EntityId }
  | { type: 'researched'; side: Side; upgradeId: string }
  /** phase 17: a timed local upgrade (UpgradeDef.upgradeTime / materials) finished on the entity */
  | { type: 'upgraded'; entityId: EntityId; upgradeId: string }
  | { type: 'commandRejected'; command: Command; reason: string }
  | { type: 'outOfAmmo'; entityId: EntityId }
  | { type: 'delivered'; truckId: EntityId; toId: EntityId; rounds: number }
  | { type: 'repaired'; entityId: EntityId; hp: number }
  | { type: 'constructionStalled'; entityId: EntityId; reason: 'materials' | 'engineer' }
  /** phase 14: a plan became a real construction site (rules.construction.plans) */
  | { type: 'constructionStarted'; entityId: EntityId }
  | { type: 'retreat'; entityId: EntityId; reason: 'ammo' | 'fuel' | 'hp' }
  /** 22a (RTS): an own structure took enemy damage — at most once per structure per combat.ATTACKED_EVENT_GAP s (UI: "HQ under attack") */
  | { type: 'structureAttacked'; entityId: EntityId; defId: string; side: Side; x: number; y: number }
  | { type: 'rearmed'; entityId: EntityId }
  | { type: 'departed'; entityId: EntityId; defId: string; side: Side }
  | { type: 'outOfFuel'; entityId: EntityId }
  | { type: 'ambushSprung'; side: Side; group: number; x: number; y: number }
  | { type: 'outcome'; outcome: Outcome }
  /** phase 24: a pause began / ended; pauseAsked: the other side asked for an agreed pause (or an extension) or to end by score */
  | { type: 'paused'; kind: PauseState['kind']; by?: Side }
  | { type: 'resumed' }
  /** phase 25: a trigger fired / a formation arrived or made contact (UI log) */
  /** 25g: `overrides` — triggers that fired earlier in the same tick whose task for a formation this one replaced */
  | { type: 'triggerFired'; side: Side; triggerId: number; overrides?: number[] }
  | { type: 'formationStatus'; side: Side; formationId: number; status: Formation['status'] }
  | { type: 'pauseAsked'; side: Side; what: 'pause' | 'extend' | 'end' }
  /** 20a: a unit boarded a transport (it left `entities` for `state.embarked`) */
  | { type: 'embarked'; entityId: EntityId; transportId: EntityId }
  /** 20a: these passengers got off the transport (back in `entities`, holding where they stand) */
  | { type: 'disembarked'; transportId: EntityId; unitIds: EntityId[] };

// ---------------------------------------------------------------- module interfaces

/** Static map data derived from World.map (src/core/grid.ts). */
export interface Grid {
  width: number;
  height: number;
  /** index = y * width + x -> terrainTypes index */
  terrain: Uint8Array;
  /** structure entity id occupying the tile, 0 = free */
  occupancy: Int32Array;
  /** bumped whenever occupancy or terrain (phase 16 terrain works) changes; pathfinding caches key on it */
  version: number;
}

/** Per-tick context passed to every system. */
export interface SimContext {
  world: World;
  /** id-indexed lookup maps built once from world arrays */
  defs: DefIndex;
  grid: Grid;
  state: GameState;
  dt: number;
  events: GameEvent[];
  rng: () => number;
}

export interface DefIndex {
  armorClasses: Map<string, World['armorClasses'][number]>;
  ammoTypes: Map<string, World['ammoTypes'][number]>;
  weapons: Map<string, World['weapons'][number]>;
  towers: Map<string, World['towers'][number]>;
  units: Map<string, World['units'][number]>;
  buildings: Map<string, World['buildings'][number]>;
  upgrades: Map<string, World['upgrades'][number]>;
  terrainTypes: World['terrainTypes'];
  /** terrain char -> index into terrainTypes */
  terrainByChar: Map<string, number>;
}

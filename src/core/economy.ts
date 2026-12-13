/**
 * Economy: income, research, player/AI commands, entity creation/removal
 * (construction progress: construction.ts).
 * Phase 13b (rules.production): spawnUnit of a unit with produceTime > 0 pays up front and adds a ProductionItem
 * to SideState.production (≤ maxQueue); each launch site (building id / spawn id) counts down its first item
 * only; at 0 the unit appears (spawnUnit.hold / guardId as an instant spawn). Site gone → its items are
 * refunded; cancelProduction refunds. updateProduction runs from sim.step after the queues (coinSide order).
 * Phase 17: a launch building works on its first productionSlots items at once; an item whose building is gone or
 * unfinished moves to a completed own building of that def (else: gone → refund, unfinished → waits). Timed local
 * upgrades (upgradeTime / materials → Entity.upgrading, upgradeStep), addTruck, setStockTarget.
 */
import type { Role, Side } from './schema';
import type { Command, Entity, EntityId, ProductionItem, SimContext, Vec2, WeaponState } from './types';
import { footprint } from './defs';
import { canPlace, occupy, release, setTerrain } from './grid';
import { entityStat, entityWeapons, fuelRuleOn, getDef, hasInfiniteAmmo, isTerrainWork, isUnlocked, rtsRules, weaponAmmoTypes } from './stats';
import { startingHp } from './construction';
import { nearestRoadTile } from './pathfinding';
import { GOAL_SNAP_MAX, blockedTerrain, unitPathMode } from './movement';
import { nearestPassableTile } from './terrain';
import { applyOrderCommand, assignGuard, fireTargetCommand, guardRequestError, holdHere, sendToRally } from './orders';
import { disembarkCommand, embarkCommand, killPassengers } from './transport';
import { attachTrucksCommand, stockableTypes, supplyLinkCommand, supplyPriorityCommand } from './logistics';
import { endByScoreCommand, pauseCommand, pauseRequestCommand } from './planning';
import { detachOrdered, formationCommand, joinLaunched } from './formations';

const EPS = 1e-9;
/** Phase 12: most commands a side may have waiting in its queue. */
export const QUEUE_MAX = 10;
/** Phase 12: commands that may be queued (they wait for money). */
const QUEUEABLE: ReadonlySet<string> = new Set(['build', 'research', 'spawnUnit', 'upgradeEntity', 'addTruck']);

function allocId(ctx: SimContext): EntityId {
  return ctx.state.nextId++;
}

/** Keeps e.weapons in sync with entityWeapons (upgrades may add weapons). Preserves state by index. */
export function syncWeaponStates(ctx: SimContext, e: Entity): void {
  const ids = entityWeapons(ctx, e);
  if (ids.length === e.weapons.length && ids.every((id, i) => e.weapons[i].weaponId === id)) return;
  const old = e.weapons;
  e.weapons = ids.map((weaponId, i): WeaponState =>
    old[i]?.weaponId === weaponId ? old[i] : { weaponId, angle: e.angle, cooldown: 0, targetId: null });
}

/**
 * Fills ammo to `fraction` of capacity, split evenly between the distinct first ammo types
 * of the entity's weapons. Infinite-ammo / zero-capacity entities get nothing.
 */
function initialAmmo(ctx: SimContext, e: Entity, fraction: number): Record<string, number> {
  const cap = Math.floor(entityStat(ctx, e, 'ammoCapacity'));
  if (hasInfiniteAmmo(ctx, e) || cap <= 0) return {};
  const types: string[] = [];
  for (const w of entityWeapons(ctx, e)) {
    const t = weaponAmmoTypes(ctx, e, w)[0];
    if (t && !types.includes(t)) types.push(t);
  }
  const out: Record<string, number> = {};
  if (!types.length) return out;
  const each = Math.floor((cap * fraction) / types.length);
  for (const t of types) out[t] = each;
  return out;
}

export function spawnUnit(ctx: SimContext, side: Side, unitId: string, at: Vec2): Entity {
  const def = ctx.defs.units.get(unitId);
  if (!def) throw new Error(`spawnUnit: unknown unit '${unitId}'`);
  const angle = side === 'enemy' ? 180 : 0;
  const e: Entity = {
    id: allocId(ctx), kind: 'unit', defId: unitId, side,
    x: at.x, y: at.y, layer: def.movement === 'air' ? 'air' : 'ground',
    hp: 0, angle, weapons: [], ammo: {}, upgrades: [], buildRemaining: 0,
    state: 'moving', pathIndex: 0,
  };
  e.hp = entityStat(ctx, e, 'hp');
  syncWeaponStates(ctx, e);
  e.ammo = initialAmmo(ctx, e, ctx.world.rules.startAmmo.units);
  // rules.fuel: combat units with a fuel tank start full (trucks / engineers never need fuel).
  if (fuelRuleOn(ctx.world.rules) && def.fuel > 0 && def.behavior !== 'supply' && def.behavior !== 'engineer') {
    e.fuel = def.fuel;
  }
  ctx.state.entities[e.id] = e;
  ctx.events.push({ type: 'spawned', entityId: e.id });
  return e;
}

/** Own living building (a plan or a site under construction included), not necessarily completed. */
function ownSite(b: Entity | undefined, side: Side): b is Entity {
  return !!b && b.side === side && b.kind === 'building' && (b.hp > 0 || !!b.planned);
}

/**
 * Launch building for a unit with def.requiresBuilding: `fromId` (must be an own completed building
 * of that def) or the side's first such building by id. Returns a rejection reason if there is none.
 * `waitSite` (phase 14a.5, timed production): a `fromId` still under construction (or a plan) is accepted too —
 * the item waits in production until it is finished.
 */
function launchBuilding(ctx: SimContext, side: Side, defId: string, fromId: EntityId | undefined, waitSite = false): Entity | string {
  const ok = (b: Entity | undefined): b is Entity =>
    !!b && b.side === side && b.kind === 'building' && b.defId === defId && b.buildRemaining <= 0 && b.hp > 0;
  if (fromId !== undefined) {
    const b = ctx.state.entities[fromId];
    if (waitSite && ownSite(b, side) && b.defId === defId && b.buildRemaining > 0) return b;
    return ok(b) ? b : 'invalid launch building';
  }
  for (const b of Object.values(ctx.state.entities)) if (ok(b)) return b;
  return `requires ${ctx.defs.buildings.get(defId)?.name ?? defId}`;
}

/** Where a unit launched from building b appears: its centre (road movers: the nearest road tile). */
function launchPoint(ctx: SimContext, movement: string, b: Entity): Vec2 {
  const c = { x: b.x, y: b.y };
  return movement === 'road' ? nearestRoadTile(ctx.grid, ctx.defs, c) ?? c : c;
}

function holdingCount(ctx: SimContext, side: Side): number {
  let n = 0;
  for (const e of Object.values(ctx.state.entities)) if (e.side === side && e.kind === 'unit' && e.state === 'holding') n++;
  return n;
}

/** Holding units of the side forget their path (new rally point / released). */
function resetHolders(ctx: SimContext, side: Side, release: boolean): void {
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || e.kind !== 'unit' || e.state !== 'holding') continue;
    if (release) e.state = 'moving';
    delete e.path;
    e.pathIndex = 0;
    delete e.pathVersion;
    e.goalId = null;
  }
}

/**
 * Creates a tower/building with top-left tile (x, y). Does not check placement or money.
 * `planned` (phase 14a, rules.construction.plans): only a plan — hp 0, no ammo, tiles not occupied (startPlan makes it real).
 */
export function placeStructure(ctx: SimContext, side: Side, defId: string, x: number, y: number, instant: boolean, planned = false): Entity {
  const fp = footprint(ctx.defs, defId);
  if (!fp) throw new Error(`placeStructure: unknown structure '${defId}'`);
  const isTower = ctx.defs.towers.has(defId);
  const e: Entity = {
    id: allocId(ctx), kind: isTower ? 'tower' : 'building', defId, side,
    x: x + fp.w / 2, y: y + fp.h / 2, layer: 'ground',
    hp: 0, angle: side === 'enemy' ? 180 : 0, weapons: [], ammo: {}, upgrades: [],
    buildRemaining: 0, tile: { x, y, w: fp.w, h: fp.h },
  };
  const def = getDef(ctx, e) as { buildTime: number };
  e.buildRemaining = instant ? 0 : def.buildTime;
  e.hp = entityStat(ctx, e, 'hp');
  // Under construction: hp grows from hpStartFraction to full with progress (construction.ts).
  if (e.buildRemaining > 0) e.hp = startingHp(ctx, e.hp);
  syncWeaponStates(ctx, e);
  const sa = ctx.world.rules.startAmmo; // phase 9a+: fractions of capacity from the rules
  e.ammo = initialAmmo(ctx, e, instant ? sa.placedStructures : sa.builtStructures);
  const b = ctx.defs.buildings.get(defId);
  if (b?.kind === 'factory') {
    e.producing = null; // phase 9: automatic production (logistics.ts) until a type is pinned
    e.productionProgress = 0;
    // e.trucks stays undefined until logistics spawns the initial trucks (on completion).
    e.truckRebuild = 0;
  }
  if (planned && !instant) {
    e.planned = true;
    e.hp = 0;
    e.ammo = {};
    ctx.state.entities[e.id] = e;
    return e;
  }
  ctx.state.entities[e.id] = e;
  if (!isTerrainWork(ctx, e)) occupy(ctx.grid, e.id, x, y, fp.w, fp.h); // phase 16: terrain works never block
  return e;
}

/**
 * Phase 14a: a plan becomes a real construction site — hp at hpStartFraction, starting ammo (builtStructures),
 * its tiles occupied (blocks movement from now on), 'constructionStarted'. Called by construction.ts.
 */
export function startPlan(ctx: SimContext, e: Entity): void {
  delete e.planned;
  e.hp = startingHp(ctx, entityStat(ctx, e, 'hp'));
  e.ammo = initialAmmo(ctx, e, ctx.world.rules.startAmmo.builtStructures);
  const t = e.tile!;
  if (!isTerrainWork(ctx, e)) occupy(ctx.grid, e.id, t.x, t.y, t.w, t.h);
  ctx.events.push({ type: 'constructionStarted', entityId: e.id });
}

/** Phase 14a: a plan is dropped (sold, or its spot got built over): everything paid for it comes back. */
export function cancelPlan(ctx: SimContext, e: Entity): void {
  ctx.state.sides[e.side].money += getDef(ctx, e).cost + localUpgradeCost(ctx, e);
  removeEntity(ctx, e.id);
}

/**
 * Phase 14a: the side's not-yet-started construction plans (counted against rules.construction.plans.maxPlans).
 * Phase 16: `terrain` = count terrain-work plans instead (rules.construction.maxTerrainPlans); they are not in the default count.
 */
export function planCount(ctx: SimContext, side: Side, terrain = false): number {
  let n = 0;
  for (const e of Object.values(ctx.state.entities)) {
    if (e.planned && e.side === side && isTerrainWork(ctx, e) === terrain) n++;
  }
  return n;
}

/**
 * Phase 16: a started terrain work site (any side — sites are visible; plans are not, see ownPlanAt) overlapping the w×h
 * footprint at (x, y), other than `except`. Terrain works are not in the grid, so canPlace doesn't see them.
 */
export function terrainWorkAt(ctx: SimContext, x: number, y: number, w: number, h: number, except?: Entity): Entity | null {
  for (const e of Object.values(ctx.state.entities)) {
    if (e === except || e.planned || !e.tile || e.hp <= 0 || !isTerrainWork(ctx, e)) continue;
    const t = e.tile;
    if (x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h) return e;
  }
  return null;
}

/**
 * Phase 16: why `side` can't build `defId` with top-left tile (x, y) right now (placement only — money, lock and plan
 * limits are not checked), or null: canPlace (terrain-work aware), own plans, terrain work sites. For UI previews.
 * 18a: a specific reason where cheap — 'point is outside the map', 'outside build zone', 'terrain not buildable'
 * (incl. roads / a terrain work's wrong terrain), 'occupied' (structure, own plan, terrain work site), 'no resource deposit
 * here'; anything else 'cannot place here'.
 */
export function placementError(ctx: SimContext, side: Side, defId: string, x: number, y: number): string | null {
  const fp = footprint(ctx.defs, defId);
  if (!fp) return 'cannot place here';
  if (!canPlace(ctx.grid, ctx.defs, ctx.world, side, x, y, fp.w, fp.h, defId)) return placementReason(ctx, side, defId, x, y, fp.w, fp.h);
  if (ownPlanAt(ctx, side, x, y, fp.w, fp.h) || terrainWorkAt(ctx, x, y, fp.w, fp.h)) return 'occupied';
  return null;
}

/** 18a: the first broken grid.canPlace condition (zones before terrain before occupancy), as a reason string. */
function placementReason(ctx: SimContext, side: Side, defId: string, x: number, y: number, w: number, h: number): string {
  const g = ctx.grid;
  if (!Number.isInteger(x) || !Number.isInteger(y)) return 'cannot place here';
  if (x < 0 || y < 0 || x + w > g.width || y + h > g.height) return 'point is outside the map';
  const zones = ctx.world.map.buildZones.filter((z) => z.side === side).map((z) => z.rect);
  const work = ctx.defs.buildings.get(defId)?.terrainWork;
  let zone = false, terrain = false, occupied = false;
  for (let ty = y; ty < y + h; ty++) {
    for (let tx = x; tx < x + w; tx++) {
      const i = ty * g.width + tx;
      if (g.occupancy[i] !== 0) occupied = true;
      const t = ctx.defs.terrainTypes[g.terrain[i]];
      if (work ? !work.from.includes(t.id) : !t.buildable || t.isRoad) terrain = true;
      if (zones.length && !zones.some((r) => tx >= r.x && tx < r.x + r.w && ty >= r.y && ty < r.y + r.h)) zone = true;
    }
  }
  if (zone) return 'outside build zone';
  if (terrain) return 'terrain not buildable';
  if (occupied) return 'occupied';
  if (ctx.defs.buildings.get(defId)?.needsResource) return 'no resource deposit here';
  return 'cannot place here';
}

/**
 * Phase 16: a finished terrain work disappears and its footprint becomes terrainWork.to (GameState.terrainEdits,
 * grid.version++). No refund, no 'destroyed' (construction.ts already sent 'built' for it).
 */
export function completeTerrainWork(ctx: SimContext, e: Entity): void {
  const work = ctx.defs.buildings.get(e.defId)?.terrainWork;
  const t = e.tile;
  if (work && t) {
    const tiles = setTerrain(ctx.grid, ctx.defs, t.x, t.y, t.w, t.h, work.to);
    if (tiles.length) {
      const edits = (ctx.state.terrainEdits ??= {});
      for (const i of tiles) edits[i] = work.to;
    }
  }
  removeEntity(ctx, e.id);
}

/**
 * Phase 14a: an own plan of `side` overlaps the w×h footprint at (x, y) (plans are not in the grid, so canPlace
 * doesn't see them). Only own plans reserve: an enemy plan is unknown to the side and does not block it.
 */
export function ownPlanAt(ctx: SimContext, side: Side, x: number, y: number, w: number, h: number): Entity | null {
  for (const e of Object.values(ctx.state.entities)) {
    if (!e.planned || e.side !== side || !e.tile) continue;
    const t = e.tile;
    if (x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h) return e;
  }
  return null;
}

/** Removes an entity, frees its tiles and clears every reference to it. */
export function removeEntity(ctx: SimContext, id: EntityId): void {
  const st = ctx.state;
  const gone = st.entities[id];
  if (!gone) return;
  delete st.entities[id];
  // a plan / a terrain work (phase 16) never occupied its tiles
  if (gone.tile && !gone.planned && !isTerrainWork(ctx, gone)) release(ctx.grid, id);
  for (const e of Object.values(st.entities)) {
    for (const w of e.weapons) if (w.targetId === id) w.targetId = null;
    if (e.trucks && e.trucks.includes(id)) e.trucks = e.trucks.filter((t) => t !== id);
    if (e.engineers && e.engineers.includes(id)) e.engineers = e.engineers.filter((t) => t !== id);
    if (e.deliverToId === id) e.deliverToId = null;
    if (e.homeId === id) delete e.homeId;
    // 23d (supplyLinks): a storage feeding the gone one now feeds what that one fed — the chain repairs itself
    if (e.supplyLink === id && gone.supplyLink !== undefined && gone.supplyLink !== e.id && ctx.world.rules.logistics.supplyLinks) {
      const next = st.entities[gone.supplyLink];
      if (next && next.side === e.side && next.kind === 'building' && (next.hp > 0 || next.planned)) e.supplyLink = next.id;
    }
  }
  for (const p of st.projectiles) if (p.targetId === id) p.targetId = null;
  // 20a: passengers die with their transport (riders hold no references but owner lists: engineers)
  if (gone.carrying?.length) {
    const dead = killPassengers(ctx, gone);
    if (dead.length) {
      for (const e of Object.values(st.entities)) {
        if (e.engineers && e.engineers.some((t) => dead.includes(t))) e.engineers = e.engineers.filter((t) => !dead.includes(t));
        if (e.trucks && e.trucks.some((t) => dead.includes(t))) e.trucks = e.trucks.filter((t) => !dead.includes(t));
      }
    }
  }
}

// ---------------------------------------------------------------- commands

/** Money paid for e's local upgrades (phase 17: the one in progress included). */
function localUpgradeCost(ctx: SimContext, e: Entity): number {
  let c = 0;
  for (const id of e.upgrades) c += ctx.defs.upgrades.get(id)?.cost ?? 0;
  if (e.upgrading) c += ctx.defs.upgrades.get(e.upgrading.upgradeId)?.cost ?? 0;
  return c;
}

/**
 * Phase 17: materials a timed local upgrade asks trucks for on e (rules.construction.materials on, a structure;
 * units never take materials), else 0.
 */
function upgradeMaterials(ctx: SimContext, e: Entity, materials: number): number {
  const c = ctx.world.rules.construction;
  return c.materials && c.materialsAmmoType && e.kind !== 'unit' ? materials : 0;
}

/** Phase 17: a local upgrade's effects apply to e now (instant purchase or a timed one finishing). */
function applyLocalUpgrade(ctx: SimContext, e: Entity, upgradeId: string): void {
  withHpDelta(ctx, [e], () => { e.upgrades.push(upgradeId); });
  syncWeaponStates(ctx, e);
}

/**
 * Phase 17: one tick of a timed local upgrade (Entity.upgrading). Delivered materials (entity.materials, brought by
 * trucks as for construction — construction.materialsNeed) are taken first, before repair uses them. Progress is
 * capped by the delivered fraction like construction: time done / upgradeTime ≤ delivered / materials. Done (time
 * over and every material in) → effects (withHpDelta, weapons) + 'upgraded'.
 */
function upgradeStep(ctx: SimContext, e: Entity): void {
  const u = e.upgrading!;
  const up = ctx.defs.upgrades.get(u.upgradeId);
  if (!up) { delete e.upgrading; return; }
  const total = upgradeMaterials(ctx, e, up.materials);
  if (u.materialsNeeded > 0 && (e.materials ?? 0) > 0) {
    const k = Math.min(e.materials!, u.materialsNeeded);
    u.materialsNeeded = Math.max(0, u.materialsNeeded - k);
    const left = e.materials! - k;
    if (left > 1e-6) e.materials = left; else delete e.materials;
  }
  if (u.materialsNeeded <= 1e-6) u.materialsNeeded = 0;
  const T = up.upgradeTime;
  if (T > 0 && u.remaining > EPS) {
    const delivered = total > 0 ? 1 - u.materialsNeeded / total : 1;
    const allowed = u.remaining - (1 - delivered) * T; // time it may still advance with what was delivered
    const step = Math.min(ctx.dt, Math.max(0, allowed));
    u.remaining = Math.max(0, u.remaining - step);
  }
  if (u.remaining <= EPS) u.remaining = 0;
  if (u.remaining > 0 || u.materialsNeeded > 0) return;
  delete e.upgrading;
  applyLocalUpgrade(ctx, e, up.id);
  ctx.events.push({ type: 'upgraded', entityId: e.id, upgradeId: up.id });
}

/** Runs fn and adds the resulting max-hp increase to current hp of the given entities. */
function withHpDelta(ctx: SimContext, ents: Entity[], fn: () => void): void {
  const before = ents.map((e) => entityStat(ctx, e, 'hp'));
  fn();
  ents.forEach((e, i) => {
    const d = entityStat(ctx, e, 'hp') - before[i];
    if (d > 0) e.hp += d;
    e.hp = Math.min(e.hp, entityStat(ctx, e, 'hp'));
  });
}

/**
 * Phase 10b (rules.roles): may a side with this role issue the command? `structures` never sends or
 * orders units (spawnUnit incl. guard requests, orderUnits, rally points); `units` never builds.
 * Everything else (sell, upgrades, research, production) is open to every role. Scripted wave builds
 * are not commands and are not affected.
 */
export function roleAllows(cmd: Command, role: Role): boolean {
  if (role === 'structures') {
    return cmd.type !== 'spawnUnit' && cmd.type !== 'orderUnits' && cmd.type !== 'setRally' && cmd.type !== 'releaseSquad' &&
      cmd.type !== 'setBuildingRally' && cmd.type !== 'embark' && cmd.type !== 'disembark' && !FORMATION_CMDS.has(cmd.type);
  }
  if (role === 'units') return cmd.type !== 'build';
  return true;
}

export function applyCommand(ctx: SimContext, cmd: Command): void {
  const role = ctx.world.rules.roles?.[cmd.side];
  const reason = role && !roleAllows(cmd, role) ? 'role' : check(ctx, cmd);
  if (reason) ctx.events.push({ type: 'commandRejected', command: cmd, reason });
  else if (ctx.state.formations) detachOrdered(ctx, cmd); // phase 25: an individual order takes units out of their formation
}

/** Phase 25 commands (formations.ts); a 'structures' role can't use them. */
const FORMATION_CMDS = new Set<Command['type']>(['createFormation', 'editFormation', 'disbandFormation', 'setFormationTask', 'addTrigger', 'removeTrigger', 'setJoinFormation']);

/** Executes the command; returns a rejection reason or null on success. */
function check(ctx: SimContext, cmd: Command): string | null {
  const st = ctx.state;
  const side = st.sides[cmd.side];
  if (!side) return 'unknown side';
  switch (cmd.type) {
    case 'build': {
      const def = ctx.defs.towers.get(cmd.defId) ?? ctx.defs.buildings.get(cmd.defId);
      if (!def) return 'unknown structure';
      if (!isUnlocked(ctx, cmd.side, cmd.defId)) return 'locked';
      if (side.money < def.cost) return 'not enough money';
      // Phase 14a: own plans reserve their footprint; the build only marks a plan (up to maxPlans).
      // Phase 16: terrain work sites block too; a terrain work needs its `from` terrain (canPlace).
      const where = placementError(ctx, cmd.side, cmd.defId, cmd.x, cmd.y); // 18a: the specific placement reason
      if (where) return where;
      const plans = ctx.world.rules.construction.plans;
      const terrain = ctx.defs.buildings.get(cmd.defId)?.kind === 'terrain';
      const maxPlans = terrain ? ctx.world.rules.construction.maxTerrainPlans : plans.maxPlans;
      // 19a: the limit is part of the reason (i18n pattern)
      if (plans.enabled && planCount(ctx, cmd.side, terrain) >= maxPlans) return `too many plans (max ${maxPlans})`;
      side.money -= def.cost;
      placeStructure(ctx, cmd.side, cmd.defId, cmd.x, cmd.y, false, plans.enabled);
      return null;
    }
    case 'sell': {
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side) return 'not your entity';
      if (e.kind === 'unit') return 'units cannot be sold';
      if (ctx.defs.buildings.get(e.defId)?.kind === 'hq') return 'cannot sell HQ';
      const def = getDef(ctx, e);
      if (e.planned) { cancelPlan(ctx, e); return null; }
      side.money += ctx.world.rules.sellRefund * (def.cost + localUpgradeCost(ctx, e));
      removeEntity(ctx, e.id);
      return null;
    }
    case 'upgradeEntity': {
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side) return 'not your entity';
      const up = ctx.defs.upgrades.get(cmd.upgradeId);
      if (!up) return 'unknown upgrade';
      if (up.scope !== 'local') return 'not a local upgrade';
      const def = getDef(ctx, e) as { upgrades?: string[] };
      if (!def.upgrades?.includes(up.id)) return 'upgrade not available for this entity';
      if (e.upgrades.includes(up.id)) return 'already upgraded';
      if (!up.requires.every((r) => side.researched.includes(r) || e.upgrades.includes(r))) return 'requirements not met';
      // Phase 17: one upgrade at a time; a timed one (upgradeTime / materials) only on a completed structure.
      if (e.upgrading) return 'already upgrading';
      const mats = upgradeMaterials(ctx, e, up.materials);
      const timed = up.upgradeTime > 0 || mats > 0;
      if (timed && (e.planned || e.buildRemaining > 0 || e.hp <= 0)) return 'structure is under construction';
      if (side.money < up.cost) return 'not enough money';
      side.money -= up.cost;
      if (timed) e.upgrading = { upgradeId: up.id, remaining: up.upgradeTime, materialsNeeded: mats };
      else applyLocalUpgrade(ctx, e, up.id);
      return null;
    }
    case 'addTruck': {
      // Phase 17: one more truck for an own completed building with truckUnit, up to def.maxExtraTrucks.
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side || e.kind !== 'building' || (e.hp <= 0 && !e.planned)) return 'not your entity';
      const b = ctx.defs.buildings.get(e.defId);
      const truck = b?.truckUnit ? ctx.defs.units.get(b.truckUnit) : undefined;
      if (!b || !truck || b.maxExtraTrucks <= 0) return 'cannot add trucks here';
      if (e.planned || e.buildRemaining > 0) return 'structure is under construction';
      if ((e.extraTrucks ?? 0) >= b.maxExtraTrucks) return 'truck limit reached';
      if (side.money < truck.cost) return 'not enough money';
      side.money -= truck.cost;
      e.extraTrucks = (e.extraTrucks ?? 0) + 1;
      return null;
    }
    case 'setStockTarget': {
      // Phase 17: an own depot fills its stock only up to fraction × storage (logistics.depotNeed); null = default.
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side || (e.hp <= 0 && !e.planned)) return 'not your entity';
      // 21a: an airfield with storage too (RTS) — it then asks for stock like a depot (fuel + its aircraft's ammo, logistics)
      const sk = e.kind === 'building' ? ctx.defs.buildings.get(e.defId)?.kind : undefined;
      if (!(sk === 'depot' || (sk === 'airfield' && rtsRules(ctx.world.rules))) || entityStat(ctx, e, 'storage') <= 0) return 'not a depot';
      // 19a: allowed on a plan / site too — kept on the entity, it applies once the depot is completed
      if (cmd.fraction === null) { delete e.stockTarget; return null; }
      if (typeof cmd.fraction !== 'number' || !Number.isFinite(cmd.fraction)) return 'invalid stock target';
      e.stockTarget = Math.min(1, Math.max(0, cmd.fraction));
      return null;
    }
    case 'setStockTypes': {
      // 22a: which ammo types (fuel included) an own depot / airfield keeps — the same storages as setStockTarget (plans /
      // sites too); null (or an empty list) = automatic. Stock requests / shares / deliveries then cover only those types.
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side || (e.hp <= 0 && !e.planned)) return 'not your entity';
      const sk = e.kind === 'building' ? ctx.defs.buildings.get(e.defId)?.kind : undefined;
      if (!(sk === 'depot' || (sk === 'airfield' && rtsRules(ctx.world.rules))) || entityStat(ctx, e, 'storage') <= 0) return 'not a depot';
      if (cmd.types === null || (Array.isArray(cmd.types) && cmd.types.length === 0)) { delete e.stockTypes; return null; }
      if (!Array.isArray(cmd.types)) return 'unknown ammo type';
      const ok = stockableTypes(ctx, e);
      const types: string[] = [];
      for (const t of cmd.types) {
        if (typeof t !== 'string' || !ctx.defs.ammoTypes.has(t) || !ok.has(t)) return 'unknown ammo type';
        if (!types.includes(t)) types.push(t);
      }
      e.stockTypes = types;
      return null;
    }
    case 'research': {
      const up = ctx.defs.upgrades.get(cmd.upgradeId);
      if (!up) return 'unknown upgrade';
      if (up.scope !== 'global') return 'not a global upgrade';
      if (side.researched.includes(up.id)) return 'already researched';
      if (side.researching.some((r) => r.upgradeId === up.id)) return 'already researching';
      if (!up.requires.every((r) => side.researched.includes(r))) return 'requirements not met';
      if (ctx.world.buildings.some((b) => b.kind === 'lab')) {
        const hasLab = Object.values(st.entities).some((e) => e.side === cmd.side && e.kind === 'building' &&
          e.buildRemaining <= 0 && ctx.defs.buildings.get(e.defId)?.kind === 'lab');
        if (!hasLab) return 'requires a lab';
      }
      if (side.money < up.cost) return 'not enough money';
      side.money -= up.cost;
      side.researching.push({ upgradeId: up.id, remaining: up.researchTime });
      return null;
    }
    case 'spawnUnit': {
      const def = ctx.defs.units.get(cmd.unitId);
      if (!def) return 'unknown unit';
      if (!isUnlocked(ctx, cmd.side, cmd.unitId)) return 'locked';
      const prod = ctx.world.rules.production;
      const timed = prod.enabled && def.produceTime > 0;
      let at: Vec2;
      let from: Entity | null = null;
      if (def.requiresBuilding) {
        const b = launchBuilding(ctx, cmd.side, def.requiresBuilding, cmd.fromId, timed);
        if (typeof b === 'string') return b;
        from = b;
        at = launchPoint(ctx, def.movement, b);
      } else if (def.behavior === 'supply' && cmd.fromId !== undefined) {
        // Phase 14a.5: a truck bought at an own factory drives out of it (and calls it home).
        const f = ctx.state.entities[cmd.fromId];
        if (!ownSite(f, cmd.side) || ctx.defs.buildings.get(f.defId)?.kind !== 'factory' ||
            (f.buildRemaining > 0 && !timed)) return 'invalid launch building';
        from = f;
        at = launchPoint(ctx, def.movement, f);
      } else {
        const sp = ctx.world.map.spawns.find((s) => s.id === cmd.spawnId);
        if (!sp) return 'unknown spawn';
        if (sp.side !== cmd.side) return 'spawn belongs to the other side';
        at = { x: sp.x, y: sp.y };
      }
      if (cmd.guardId !== undefined) { const g = guardRequestError(ctx, cmd.side, cmd.guardId, def); if (g) return g; }
      // Phase 13b: timed production (paid now, the unit appears at its launch site after produceTime).
      if (timed && (side.production?.length ?? 0) >= prod.maxQueue) return 'production queue is full';
      if (side.money < def.cost) return 'not enough money';
      side.money -= def.cost;
      if (timed) {
        const item: ProductionItem = { unitId: cmd.unitId, site: '', left: def.produceTime };
        if (from) {
          item.site = String(from.id);
          item.fromId = from.id;
        } else {
          item.site = cmd.spawnId!;
          item.spawnId = cmd.spawnId;
        }
        if (cmd.guardId !== undefined) item.guardId = cmd.guardId;
        if (cmd.hold === true) item.hold = true;
        if (cmd.march === true) item.march = true;
        (side.production ??= []).push(item);
        return null;
      }
      const u = launchUnit(ctx, cmd.side, cmd.unitId, at, cmd.guardId, cmd.hold === true, from, cmd.march === true);
      truckHome(ctx, u, from);
      return null;
    }
    case 'cancelProduction': {
      const list = side.production ?? [];
      if (!Number.isInteger(cmd.index) || cmd.index < 0 || cmd.index >= list.length) return 'invalid production index';
      const [it] = list.splice(cmd.index, 1);
      side.money += ctx.defs.units.get(it.unitId)?.cost ?? 0;
      if (!list.length) delete side.production;
      return null;
    }
    case 'orderUnits': return applyOrderCommand(ctx, cmd);
    case 'embark': return embarkCommand(ctx, cmd); // phase 20a (transport.ts)
    case 'disembark': return disembarkCommand(ctx, cmd);
    case 'queue': {
      const inner = cmd.cmd;
      if (!inner || typeof inner !== 'object' || !QUEUEABLE.has(inner.type)) return 'cannot queue this command';
      if (inner.side !== cmd.side) return 'not your command';
      const role = ctx.world.rules.roles?.[cmd.side];
      if (role && !roleAllows(inner, role)) return 'role';
      if ((side.queue?.length ?? 0) >= QUEUE_MAX) return 'queue is full';
      (side.queue ??= []).push(structuredClone(inner));
      return null;
    }
    case 'unqueue': {
      const q = side.queue ?? [];
      if (!Number.isInteger(cmd.index) || cmd.index < 0 || cmd.index >= q.length) return 'invalid queue index';
      q.splice(cmd.index, 1);
      if (!q.length) delete side.queue;
      return null;
    }
    case 'setRally': {
      if (!ctx.world.rules.squads.enabled) return 'squads are disabled';
      const p = cmd.point;
      if (p !== null) {
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
            p.x < 0 || p.y < 0 || p.x >= ctx.grid.width || p.y >= ctx.grid.height) return 'point is outside the map';
      }
      side.rally = p ? { x: p.x, y: p.y } : null;
      resetHolders(ctx, cmd.side, false);
      return null;
    }
    case 'setBuildingRally': {
      // Phase 16: rally point of an own barracks / airfield (any point in the map; null clears).
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side || (e.hp <= 0 && !e.planned)) return 'not your entity';
      const k = e.kind === 'building' ? ctx.defs.buildings.get(e.defId)?.kind : undefined;
      if (k !== 'barracks' && k !== 'airfield') return 'invalid launch building';
      // 19a: allowed on a plan / site too — kept on the entity, used once the building launches units
      const p = cmd.point;
      if (p === null) { delete e.rallyPoint; return null; }
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
          p.x < 0 || p.y < 0 || p.x >= ctx.grid.width || p.y >= ctx.grid.height) return 'point is outside the map';
      e.rallyPoint = { x: p.x, y: p.y };
      return null;
    }
    case 'releaseSquad': {
      if (!ctx.world.rules.squads.enabled) return 'squads are disabled';
      resetHolders(ctx, cmd.side, true);
      return null;
    }
    case 'setFireTarget': return fireTargetCommand(ctx, cmd); // phase 15 (orders.ts)
    case 'attachTrucks': return attachTrucksCommand(ctx, cmd); // phase 23 (logistics.ts)
    case 'setSupplyLink': return supplyLinkCommand(ctx, cmd);
    case 'setSupplyPriority': return supplyPriorityCommand(ctx, cmd);
    case 'pause': return pauseCommand(ctx, cmd); // phase 24 (planning.ts)
    case 'pauseRequest': return pauseRequestCommand(ctx, cmd);
    case 'endByScore': return endByScoreCommand(ctx, cmd);
    case 'createFormation': case 'editFormation': case 'disbandFormation':
    case 'setFormationTask': case 'addTrigger': case 'removeTrigger': case 'setJoinFormation': return formationCommand(ctx, cmd); // phase 25
    case 'setProduction': {
      const e = st.entities[cmd.entityId];
      if (!e || e.side !== cmd.side) return 'not your entity';
      const b = ctx.defs.buildings.get(e.defId);
      if (e.kind !== 'building' || b?.kind !== 'factory') return 'not a factory';
      if (cmd.ammoTypeId !== null && !b.produces.includes(cmd.ammoTypeId)) return 'factory cannot produce this ammo';
      e.producing = cmd.ammoTypeId; // null = automatic (by demand), an id = pinned to that type
      return null;
    }
  }
  return 'unknown command';
}

/**
 * Spawns a paid-for unit at `at` with the spawnUnit follow-ups: squad rally, guard request, hold (phase 12).
 * Phase 16: launched by a building (`from`) with a rallyPoint, a combat unit with no guard request / hold attack-moves
 * there (instead of the side's squad rally point).
 */
function launchUnit(ctx: SimContext, s: Side, unitId: string, at: Vec2, guardId: EntityId | undefined, hold: boolean, from: Entity | null, march = false): Entity {
  const u = launchUnit0(ctx, s, unitId, at, guardId, hold, from, march);
  if (from?.joinFormation !== undefined) joinLaunched(ctx, u, from); // 25e: setJoinFormation
  return u;
}

function launchUnit0(ctx: SimContext, s: Side, unitId: string, at: Vec2, guardId: EntityId | undefined, hold: boolean, from: Entity | null, march = false): Entity {
  const def = ctx.defs.units.get(unitId)!;
  const side = ctx.state.sides[s];
  const u = spawnUnit(ctx, s, unitId, at);
  const combat = def.behavior !== 'supply' && def.behavior !== 'engineer';
  if (guardId !== undefined) { assignGuard(u, guardId); return u; } // phase 9b: guard request (orders.ts)
  // Phase 12: hold where it appears (a guard request wins). 18a: a system hold (recruitable builders, normal retreats).
  if (hold && combat) { holdHere(u, true); return u; }
  if (combat && from?.rallyPoint) { sendToRally(u, rallySpot(ctx, u, from.rallyPoint)); return u; }
  // rules.squads: gather at the rally point (up to maxHolding units wait there).
  const sq = ctx.world.rules.squads;
  if (sq.enabled && side.rally && combat && holdingCount(ctx, s) < sq.maxHolding) {
    u.state = 'holding';
    return u;
  }
  // 21a (RTS, playtest G: units bought with no rally point marched alone at the enemy HQ): no hold / guard / rally → a system
  // hold where it appears (builders stay recruitable, aircraft park); spawnUnit.march keeps the old behaviour.
  if (combat && !march && rtsRules(ctx.world.rules)) holdHere(u, true);
  return u;
}

/**
 * 23d (RTS; playtest J: a barracks rally point on a river tile — tanks ended there and couldn't path out): a ground unit's
 * rally point on terrain it can't enter moves to the nearest tile it can (within GOAL_SNAP_MAX).
 */
function rallySpot(ctx: SimContext, u: Entity, p: Vec2): Vec2 {
  if (u.layer === 'air' || !rtsRules(ctx.world.rules)) return p;
  const mode = unitPathMode(ctx, u);
  if (mode === 'road' || !blockedTerrain(ctx, mode, p.x, p.y)) return p;
  const q = nearestPassableTile(ctx.grid, ctx.defs, mode, p);
  return q && Math.hypot(q.x - p.x, q.y - p.y) <= GOAL_SNAP_MAX ? q : p;
}

/** Phase 14a.5: a truck launched from a factory takes it as its home. */
function truckHome(ctx: SimContext, u: Entity, from: Entity | null): void {
  if (from && ctx.defs.units.get(u.defId)?.behavior === 'supply' && ctx.defs.buildings.get(from.defId)?.kind === 'factory') {
    u.homeId = from.id;
  }
}

/** Launch building of a production item if it is still an own living building (14a.5: possibly still under construction). */
function itemBuilding(ctx: SimContext, s: Side, it: ProductionItem): Entity | null {
  const b = it.fromId !== undefined ? ctx.state.entities[it.fromId] : undefined;
  return ownSite(b, s) ? b : null;
}

/**
 * Phase 17 (playtest #5): a completed own building that can launch the item instead of `old` (unfinished, or gone =
 * null): the unit's requiresBuilding def (a truck: a factory; a gone truck site: any factory), nearest to `old`
 * (ties / no position: lowest id). Null = none.
 */
function altLauncher(ctx: SimContext, s: Side, it: ProductionItem, old: Entity | null): Entity | null {
  const def = ctx.defs.units.get(it.unitId);
  if (!def) return null;
  const want = def.requiresBuilding;
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b === old || b.side !== s || b.kind !== 'building' || b.hp <= 0 || b.planned || b.buildRemaining > 0) continue;
    if (want ? b.defId !== want : ctx.defs.buildings.get(b.defId)?.kind !== 'factory' || (old !== null && b.defId !== old.defId)) continue;
    const d = old ? Math.hypot(b.x - old.x, b.y - old.y) : 0;
    if (d < bd - EPS) { best = b; bd = d; }
  }
  return best;
}

/**
 * Phase 13b: production of one side (sim.step, after the queues, sides in coinSide order). Items whose launch
 * building is gone are refunded (phase 17: or moved, see altLauncher); the first item (phase 17: first productionSlots
 * items) of every site counts down and, at 0, the unit appears there
 * (a guard request that is no longer valid → it holds at the exit instead).
 */
export function updateProduction(ctx: SimContext, s: Side): void {
  const side = ctx.state.sides[s];
  const list = side.production;
  if (!list?.length) { delete side.production; return; }
  const keep: ProductionItem[] = [];
  // Phase 17: items in work per site (≤ BuildingDef.productionSlots of a launch building; a spawn point: 1).
  const busy = new Map<string, number>();
  for (const it of list) {
    const def = ctx.defs.units.get(it.unitId);
    let b = it.fromId !== undefined ? itemBuilding(ctx, s, it) : null;
    // Phase 17 (playtest #5): the launch building is gone, or still unfinished / a plan while a completed one of the same
    // def exists — the item moves there (keeps its time left); gone with no other → refund; unfinished with no other → waits.
    // 22a (RTS; playtest H / sp-1: an item ordered from an own barracks under construction was moved to another one): an
    // unfinished launch site is only ever an explicit fromId (an implicit choice is a completed building) — the item waits
    // for it; it moves only when its building is gone.
    if (def && it.fromId !== undefined && (!b || ((b.buildRemaining > 0 || b.planned) && !rtsRules(ctx.world.rules)))) {
      const alt = altLauncher(ctx, s, it, b);
      if (alt) { b = alt; it.fromId = alt.id; it.site = String(alt.id); }
    }
    if (!def || (it.fromId !== undefined && !b)) { side.money += def?.cost ?? 0; continue; }
    const slots = b ? ctx.defs.buildings.get(b.defId)?.productionSlots ?? 1 : 1;
    const n = busy.get(it.site) ?? 0;
    if (n >= slots) { keep.push(it); continue; }
    busy.set(it.site, n + 1);
    // 14a.5: the launch building is still being built (or only planned) — the item waits, the clock doesn't run.
    if (b && b.buildRemaining > 0) { keep.push(it); continue; }
    it.left -= ctx.dt;
    if (it.left > EPS) { keep.push(it); continue; }
    let at: Vec2;
    if (b) at = launchPoint(ctx, def.movement, b);
    else {
      const sp = ctx.world.map.spawns.find((p) => p.id === it.spawnId);
      if (!sp) { side.money += def.cost; continue; }
      at = { x: sp.x, y: sp.y };
    }
    let guardId = it.guardId, hold = it.hold === true;
    if (guardId !== undefined && guardRequestError(ctx, s, guardId, def)) { guardId = undefined; hold = true; }
    truckHome(ctx, launchUnit(ctx, s, it.unitId, at, guardId, hold, b, it.march === true), b);
  }
  if (keep.length) side.production = keep;
  else delete side.production;
}

// ---------------------------------------------------------------- per tick

/**
 * Phase 12 queue of one side (sim.step, right after the tick's commands, sides in coinSide order):
 * the first command runs once the side can afford it ('not enough money' → it waits, the queue stays);
 * any other rejection drops it ('commandRejected') and the next one is tried. At most one runs per tick.
 */
export function updateQueue(ctx: SimContext, s: Side): void {
  const side = ctx.state.sides[s];
  const q = side.queue;
  if (!q?.length) { delete side.queue; return; }
  const role = ctx.world.rules.roles?.[s];
  while (q.length) {
    const c = q[0];
    const reason = role && !roleAllows(c, role) ? 'role' : check(ctx, c);
    if (reason === 'not enough money') { if (rtsRules(ctx.world.rules)) runAffordable(ctx, s, q); break; }
    // 13d (fix 6): research waits while the side's lab is still being built (dropped only with no lab site at all).
    if (reason === 'requires a lab' && labSite(ctx, s)) break;
    // 14a: a build waits while the side is at its plan limit (plans start, the slot frees up).
    if (reason?.startsWith('too many plans')) break;
    if (waitsForResearch(ctx, s, c, reason)) break; // 22a
    q.shift();
    if (!reason) break;
    ctx.events.push({ type: 'commandRejected', command: c, reason });
  }
  if (!q.length) delete side.queue;
}

/**
 * 21a (RTS, playtest G: one unaffordable item blocked the whole queue): the head waits for money — the first later item the
 * side can afford now (queuedCost) runs instead (at most one per tick; one rejected for another reason is dropped with
 * 'commandRejected', one still waiting — plan limit, lab under construction — stays).
 */
function runAffordable(ctx: SimContext, s: Side, q: Command[]): void {
  const side = ctx.state.sides[s];
  const role = ctx.world.rules.roles?.[s];
  for (let i = 1; i < q.length; i++) {
    const c = q[i];
    const cost = queuedCost(ctx, c);
    if (cost === null || cost > side.money + EPS) continue;
    const reason = role && !roleAllows(c, role) ? 'role' : check(ctx, c);
    if (reason === 'not enough money' || reason?.startsWith('too many plans') || (reason === 'requires a lab' && labSite(ctx, s)) ||
        waitsForResearch(ctx, s, c, reason)) continue;
    q.splice(i, 1);
    if (!reason) return;
    ctx.events.push({ type: 'commandRejected', command: c, reason });
    i--;
  }
}

/**
 * 22a (RTS; sp-1: `queue build airfield` was dropped 'locked' and `queue research aviation` 'requirements not met' while the
 * research they needed was running): a queued item rejected only because of research the side is doing right now waits —
 * a locked build / unit that a running research unlocks, a research / local upgrade whose missing requirements are all
 * being researched.
 */
function waitsForResearch(ctx: SimContext, s: Side, c: Command, reason: string | null): boolean {
  if (!rtsRules(ctx.world.rules) || (reason !== 'locked' && reason !== 'requirements not met')) return false;
  const side = ctx.state.sides[s];
  const running = new Set(side.researching.map((r) => r.upgradeId));
  if (!running.size) return false;
  if (reason === 'locked') {
    const defId = c.type === 'build' ? c.defId : c.type === 'spawnUnit' ? c.unitId : null;
    if (!defId) return false;
    for (const id of running) {
      if (ctx.defs.upgrades.get(id)?.effects.some((fx) => fx.type === 'unlock' && fx.defId === defId)) return true;
    }
    return false;
  }
  if (c.type !== 'research' && c.type !== 'upgradeEntity') return false;
  const up = ctx.defs.upgrades.get(c.upgradeId);
  if (!up) return false;
  const e = c.type === 'upgradeEntity' ? ctx.state.entities[c.entityId] : undefined;
  const have = (r: string) => side.researched.includes(r) || running.has(r) || !!e?.upgrades.includes(r);
  return up.requires.every(have) && up.requires.some((r) => running.has(r));
}

/** 21a: list price of a queueable command (build / research / spawnUnit / upgradeEntity), null = unknown. */
function queuedCost(ctx: SimContext, c: Command): number | null {
  switch (c.type) {
    case 'build': return (ctx.defs.towers.get(c.defId) ?? ctx.defs.buildings.get(c.defId))?.cost ?? null;
    case 'spawnUnit': return ctx.defs.units.get(c.unitId)?.cost ?? null;
    case 'research': case 'upgradeEntity': return ctx.defs.upgrades.get(c.upgradeId)?.cost ?? null;
  }
  return null;
}

/** 13d: the side has a living lab (completed or under construction). */
function labSite(ctx: SimContext, s: Side): boolean {
  return Object.values(ctx.state.entities).some((e) => e.side === s && e.kind === 'building' && (e.hp > 0 || !!e.planned) &&
    ctx.defs.buildings.get(e.defId)?.kind === 'lab');
}

export function updateEconomy(ctx: SimContext): void {
  const st = ctx.state;
  const { income } = ctx.world.rules;
  for (const s of ['player', 'enemy'] as const) {
    const side = st.sides[s];
    side.money += income[s] * ctx.dt;

    if (side.researching.length) {
      const still = [];
      for (const r of side.researching) {
        r.remaining -= ctx.dt;
        if (r.remaining > EPS) { still.push(r); continue; }
        const own = Object.values(st.entities).filter((e) => e.side === s);
        withHpDelta(ctx, own, () => { side.researched.push(r.upgradeId); });
        for (const e of own) syncWeaponStates(ctx, e);
        ctx.events.push({ type: 'researched', side: s, upgradeId: r.upgradeId });
      }
      side.researching = still;
    }
  }

  // Phase 17: timed local upgrades (before construction.ts, so delivered materials go to the upgrade before repair).
  for (const e of Object.values(st.entities)) if (e.upgrading && e.hp > 0) upgradeStep(ctx, e);

  // Construction progress lives in construction.ts (updateConstruction).
}

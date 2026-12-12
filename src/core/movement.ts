/**
 * Unit movement and behaviours (assault / entrench / raider; supply is driven by logistics,
 * engineer by construction).
 *
 * Goal: nearest enemy HQ (fallback: nearest enemy structure). Raiders go for the nearest
 * enemy factory/depot first. Paths are recomputed when grid.version changes, the goal
 * changes, or (if unreachable) every REPATH_RETRY seconds.
 * Air units never stop: they fly through the goal to a point past it and come back.
 * Navigation bookkeeping lives on the entity (pathVersion / goalId / repathAt) so saves are exact.
 * Phase 8: 'retreating' / 'rearming' units are driven by sustain.ts; 'holding' units go to their
 * side's rally point (rules.squads). moveAlongPath burns fuel (rules.fuel) per tile moved.
 */
import type { Entity, GameState, SimContext, Vec2 } from './types';
import type { SpatialHash } from './spatial';
import { findPath } from './pathfinding';
import { isRoad } from './grid';
import { type PathMode, moveCostAt, nearestPassableTile, pathMode, scalesWithTerrain, terrainCost } from './terrain';
import { camoHidden, entityStat, isTerrainWork, rtsRules } from './stats';
import { acquireTarget, canShoot, engageableTarget, resetSpotting, weaponHasAmmo } from './combat';
import { updateGuard, updateOrderedUnit, updateSpeedGroups } from './orders';
import { updateBuilder } from './construction';
import { boardTransport, updateBoarding } from './transport';

const REPATH_RETRY = 1;
const AIR_OVERSHOOT = 3;
const ARRIVE_EPS = 1e-6;

/** Target-priority hook used by combat target selection (higher = preferred). */
export function targetPriority(ctx: SimContext, shooter: Entity, target: Entity): number {
  if (shooter.kind !== 'unit') return 0;
  if (ctx.defs.units.get(shooter.defId)?.behavior !== 'raider') return 0;
  return isLogisticsTarget(ctx, target) ? 1 : 0;
}

function isLogisticsTarget(ctx: SimContext, t: Entity): boolean {
  if (t.kind === 'unit') return ctx.defs.units.get(t.defId)?.behavior === 'supply';
  if (t.kind === 'building') {
    const k = ctx.defs.buildings.get(t.defId)?.kind;
    return k === 'factory' || k === 'depot';
  }
  return false;
}

/** The unit's path mode under the world rules (terrain.ts; legacy road/ground with rules.offRoad = false). */
export function unitPathMode(ctx: SimContext, e: Entity): PathMode {
  const def = ctx.defs.units.get(e.defId);
  return def ? pathMode(ctx.world.rules, def) : 'air';
}

/**
 * Moves e along e.path starting at pathIndex by speed*dt. Body angle follows the direction.
 * Phase 12a: on a tile of terrain cost c (its mobility) the unit moves at speed / c and burns fuelUse × c per
 * tile, i.e. the tick budget is spent as distance × cost, tile by tile (steps are split at tile borders).
 * Returns true once the last point is reached (or the path is empty).
 */
export function moveAlongPath(ctx: SimContext, e: Entity, speed: number): boolean {
  const path = e.path;
  if (!path) return false;
  let i = e.pathIndex ?? 0;
  // Phase 9: an ordered speed limit caps every move (incl. retreat).
  if (e.speedLimit !== undefined) speed = Math.min(speed, e.speedLimit);
  // Budget in road-tile equivalents (distance × terrain cost).
  let budget = speed * ctx.dt;
  // rules.fuel: fuelUse per tile actually travelled (× terrain cost); an empty tank stops the unit.
  const burn = e.fuel !== undefined ? (ctx.defs.units.get(e.defId)?.fuelUse ?? 0) : 0;
  const mode = unitPathMode(ctx, e);
  const scaled = scalesWithTerrain(mode);
  // 20a: def.roadSpeedMul — on road tiles the time cost is c / roadMul, the fuel cost stays c (fuel per tile unchanged).
  // roadMul 1 runs exactly the old arithmetic (fuelLeft stays Infinity, the budget is capped by fuel as before).
  const roadMul = scaled ? unitRoadMul(ctx, e) : 1;
  // Phase 23: a roadOnly unit moves in the legacy 'road' mode (every tile a road) — its roadSpeedMul applies everywhere.
  if (!scaled && mode === 'road' && ctx.defs.units.get(e.defId)?.roadOnly) budget *= unitRoadMul(ctx, e);
  let fuelLeft = Infinity;
  if (burn > 0) {
    if (roadMul === 1) budget = Math.min(budget, e.fuel! / burn);
    else fuelLeft = e.fuel! / burn;
  }
  const start = budget, fuel0 = fuelLeft;
  while (i < path.length) {
    const p = path[i];
    const dx = p.x - e.x, dy = p.y - e.y;
    const d = Math.hypot(dx, dy);
    if (d > ARRIVE_EPS) e.angle = normAngle((Math.atan2(dy, dx) * 180) / Math.PI);
    if (!scaled) {
      if (d <= budget) {
        e.x = p.x; e.y = p.y;
        budget -= d;
        i++;
        if (budget <= ARRIVE_EPS) break;
      } else {
        e.x += (dx / d) * budget;
        e.y += (dy / d) * budget;
        budget = 0;
        break;
      }
      continue;
    }
    if (d <= ARRIVE_EPS) { e.x = p.x; e.y = p.y; i++; continue; }
    // Walk to p tile by tile: the part inside the current tile costs its terrain cost.
    const ux = dx / d, uy = dy / d;
    let left = d;
    while (left > ARRIVE_EPS && budget > ARRIVE_EPS && fuelLeft > ARRIVE_EPS) {
      // Current tile = the one the unit is about to move through (a point on a border takes the side it heads to).
      const tx = Math.floor(e.x + ux * 1e-7), ty = Math.floor(e.y + uy * 1e-7);
      const ex = ux > 0 ? (tx + 1 - e.x) / ux : ux < 0 ? (tx - e.x) / ux : Infinity;
      const ey = uy > 0 ? (ty + 1 - e.y) / uy : uy < 0 ? (ty - e.y) / uy : Infinity;
      const seg = Math.min(left, Math.max(Math.min(ex, ey), 1e-7));
      const c = moveCostAt(ctx.grid, ctx.defs, mode, tx + 0.5, ty + 0.5);
      const ce = roadMul !== 1 && roadTile(ctx, tx, ty) ? c / roadMul : c;
      if (seg * ce <= budget && seg * c <= fuelLeft) {
        budget -= seg * ce;
        fuelLeft -= seg * c;
        left -= seg;
        if (left <= ARRIVE_EPS) { e.x = p.x; e.y = p.y; } else { e.x += ux * seg; e.y += uy * seg; }
      } else {
        const k = Math.min(budget / ce, fuelLeft / c);
        e.x += ux * k; e.y += uy * k;
        left -= k;
        fuelLeft -= k * c;
        budget = 0;
      }
    }
    if (left <= ARRIVE_EPS) { e.x = p.x; e.y = p.y; i++; }
    if (budget <= ARRIVE_EPS || fuelLeft <= ARRIVE_EPS) break;
  }
  e.pathIndex = i;
  if (burn > 0 && e.fuel! > 0) {
    e.fuel = Math.max(0, e.fuel! - (roadMul === 1 ? start - budget : fuel0 - fuelLeft) * burn);
    if (e.fuel <= FUEL_EPS) {
      e.fuel = 0;
      // Ground units stop and report once per emptying; air units crash (sustain.ts).
      if (e.layer !== 'air') ctx.events.push({ type: 'outOfFuel', entityId: e.id });
    }
  }
  return i >= path.length;
}

const FUEL_EPS = 1e-9;

/** 20a: speed multiplier of a land unit on road tiles (def.roadSpeedMul, default 1); air units 1. */
export function unitRoadMul(ctx: SimContext, e: Entity): number {
  if (e.layer === 'air') return 1;
  return ctx.defs.units.get(e.defId)?.roadSpeedMul ?? 1;
}

function roadTile(ctx: SimContext, tx: number, ty: number): boolean {
  const g = ctx.grid;
  if (tx < 0 || ty < 0 || tx >= g.width || ty >= g.height) return false;
  return !!ctx.defs.terrainTypes[g.terrain[ty * g.width + tx]]?.isRoad;
}

function normAngle(a: number): number {
  const r = a % 360;
  return r < 0 ? r + 360 : r;
}

function findGoal(ctx: SimContext, e: Entity, raider: boolean): Entity | null {
  let hq: Entity | null = null, hqD = Infinity;
  let any: Entity | null = null, anyD = Infinity;
  let log: Entity | null = null, logD = Infinity;
  for (const t of Object.values(ctx.state.entities)) {
    if (t.side === e.side || t.kind === 'unit') continue;
    if (camoHidden(ctx, t)) continue; // phase 13c: a hidden structure is not a known goal
    if (isTerrainWork(ctx, t)) continue; // phase 16: nor a terrain work site
    const d = Math.hypot(t.x - e.x, t.y - e.y);
    if (d < anyD) { any = t; anyD = d; }
    if (t.kind !== 'building') continue;
    if (ctx.defs.buildings.get(t.defId)?.kind === 'hq' && d < hqD) { hq = t; hqD = d; }
    if (raider && isLogisticsTarget(ctx, t) && d < logD) { log = t; logD = d; }
  }
  return log ?? hq ?? any;
}

export function computePath(ctx: SimContext, e: Entity, to: Vec2): Vec2[] | null {
  const mode = unitPathMode(ctx, e);
  const mul = scalesWithTerrain(mode) ? unitRoadMul(ctx, e) : 1;
  // 23d (RTS; playtest J: tanks sent to a rally point on a river tile ended there and could never path out): a unit standing
  // on terrain it can't enter first steps to the nearest tile it can (ESCAPE_MAX); a goal on such terrain moves to the
  // nearest passable tile (GOAL_SNAP_MAX).
  if (mode !== 'air' && mode !== 'road' && rtsRules(ctx.world.rules)) {
    const pre = blockedTerrain(ctx, mode, e.x, e.y) ? nearestPassableTile(ctx.grid, ctx.defs, mode, e) : null;
    const step = pre && Math.hypot(pre.x - e.x, pre.y - e.y) <= ESCAPE_MAX ? pre : null;
    const snap = blockedTerrain(ctx, mode, to.x, to.y) ? nearestPassableTile(ctx.grid, ctx.defs, mode, to) : null;
    const goal = snap && Math.hypot(snap.x - to.x, snap.y - to.y) <= GOAL_SNAP_MAX ? snap : to;
    if (step || goal !== to) {
      const path = findPath(ctx.grid, ctx.defs, mode, step ?? { x: e.x, y: e.y }, goal, mul);
      if (path && step) path.unshift(step);
      return path;
    }
  }
  // 20a: a unit faster on roads paths with road tiles cheaper (time-weighted A*)
  const path = findPath(ctx.grid, ctx.defs, mode, { x: e.x, y: e.y }, to, mul);
  if (path && mode === 'road' && path.length > 0) {
    // Legacy road movers (rules.offRoad = false) stay on the road: drop the exact off-road goal point.
    const last = path[path.length - 1];
    if (!isRoad(ctx.grid, ctx.defs, last.x, last.y)) path.pop();
  }
  return path;
}

/** 23d: a unit on impassable terrain steps at most this far (tiles) to the nearest passable tile before pathing. */
export const ESCAPE_MAX = 4;
/** 23d: a path goal on impassable terrain moves at most this far (tiles) to the nearest passable tile. */
export const GOAL_SNAP_MAX = 6;

/** 23d: the terrain under (x, y) can't be entered in this path mode (buildings / occupancy not counted). */
export function blockedTerrain(ctx: SimContext, mode: PathMode, x: number, y: number): boolean {
  const g = ctx.grid;
  const tx = Math.floor(x), ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= g.width || ty >= g.height) return false;
  return terrainCost(ctx.defs, mode, g.terrain[ty * g.width + tx]) === null;
}

/**
 * Per-tick budget of unit path requests (12a, big maps): at most PATH_BUDGET units (re)compute a path per tick,
 * in the order systems visit them (ascending id); the rest keep following their old path, or wait a tick
 * without one. Counts requests, not cache misses, so it depends only on the game state (saves stay exact);
 * the counter is per tick and never outlives it.
 */
export const PATH_BUDGET = 32;
const pathRequests = new WeakMap<GameState, { tick: number; n: number }>();

/** Takes one path request from this tick's budget; false = over budget, try next tick. */
export function takePathRequest(ctx: SimContext): boolean {
  let r = pathRequests.get(ctx.state);
  if (!r || r.tick !== ctx.state.tick) { r = { tick: ctx.state.tick, n: 0 }; pathRequests.set(ctx.state, r); }
  if (r.n >= PATH_BUDGET) return false;
  r.n++;
  return true;
}

function overshootPoint(ctx: SimContext, e: Entity): Vec2 {
  const { width, height } = ctx.grid;
  let best: Vec2 = { x: e.x, y: e.y };
  for (const off of [0, 90, -90, 180]) {
    const a = ((e.angle + off) * Math.PI) / 180;
    const p = {
      x: Math.min(width - 0.5, Math.max(0.5, e.x + Math.cos(a) * AIR_OVERSHOOT)),
      y: Math.min(height - 0.5, Math.max(0.5, e.y + Math.sin(a) * AIR_OVERSHOOT)),
    };
    if (Math.hypot(p.x - e.x, p.y - e.y) >= AIR_OVERSHOOT * 0.66) return p;
    best = p;
  }
  return best;
}

/** Some own supply unit is assigned to / on its way to e. */
function truckComing(ctx: SimContext, e: Entity): boolean {
  for (const t of Object.values(ctx.state.entities)) {
    if (t.side === e.side && t.deliverToId === e.id && t.kind === 'unit' &&
        ctx.defs.units.get(t.defId)?.behavior === 'supply') return true;
  }
  return false;
}

/**
 * Entrenched unit bookkeeping: counts e.entrenchIdle up while it has no valid target for any
 * weapon, or while every weapon is dry and no own truck is coming; resets otherwise.
 * Returns true (and clears the counter) once it reaches `releaseTime`.
 */
function entrenchRelease(ctx: SimContext, spatial: SpatialHash, e: Entity, releaseTime: number): boolean {
  let target = false, ammo = false;
  if (canShoot(ctx, e)) {
    for (const ws of e.weapons) {
      if (weaponHasAmmo(ctx, e, ws.weaponId)) ammo = true;
      if (!target && acquireTarget(ctx, spatial, e, ws)) target = true;
    }
  }
  const stuck = !target || (!ammo && !truckComing(ctx, e));
  if (!stuck) { delete e.entrenchIdle; return false; }
  e.entrenchIdle = (e.entrenchIdle ?? 0) + ctx.dt;
  if (e.entrenchIdle + 1e-9 < releaseTime) return false;
  delete e.entrenchIdle;
  return true;
}

/**
 * Simultaneous movement (ARCHITECTURE 11f): every unit decides (engage / dig in / chase / move) against the
 * positions at the start of the pass; each unit's new position is held back and committed after the loop.
 * Otherwise a lower-id unit would move first and a higher-id enemy would see it already closer.
 */
export function updateUnits(ctx: SimContext, spatial: SpatialHash): void {
  const moved: [Entity, number, number][] = [];
  updateSpeedGroups(ctx); // phase 13d: matchSpeed released when the group's slow units are gone
  resetSpotting(ctx); // phase 15: spotters as of the start of the pass (positions apply after it)
  const boarders: Entity[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind !== 'unit') continue;
    const x = e.x, y = e.y;
    if (updateUnit(ctx, spatial, e)) boarders.push(e);
    if (e.x !== x || e.y !== y) { moved.push([e, e.x, e.y]); e.x = x; e.y = y; }
  }
  for (const [e, x, y] of moved) { e.x = x; e.y = y; }
  // 20a: units that reached their transport board it after the simultaneous move (id order; a seat taken → dropped)
  for (const e of boarders) boardTransport(ctx, e);
}

/** One unit's movement / behaviour this tick; true = it reached the transport it boards (boarded after the pass). */
function updateUnit(ctx: SimContext, spatial: SpatialHash, e: Entity): boolean {
  return updateUnitBehavior(ctx, spatial, e) === true;
}

function updateUnitBehavior(ctx: SimContext, spatial: SpatialHash, e: Entity): boolean | void {
  const st = ctx.state;
  const def = ctx.defs.units.get(e.defId);
  if (!def) return;
  // Supply units are driven by logistics.ts, engineers by construction.ts (via moveAlongPath).
  // 20a: a reserved / loaded transport (carrying set) is out of logistics: it follows its move / hold order, else waits.
  if (def.behavior === 'supply' || def.behavior === 'engineer') {
    if (e.carrying !== undefined) { if (e.order) updateOrderedUnit(ctx, e, spatial); else e.state = 'idle'; }
    return;
  }
  // Retreating / rearming units are driven by sustain.ts.
  if (e.state === 'retreating' || e.state === 'rearming') return;
  // 20a: walking to a transport to board it (transport.ts)
  if (e.boarding !== undefined) return updateBoarding(ctx, e);
  // Phase 9: standing orders (entrench / ambush) are driven by orders.ts.
  if (e.order) { updateOrderedUnit(ctx, e, spatial); return; }
  if (e.guardOf !== undefined && updateGuard(ctx, spatial, e)) return;
  // Phase 13a: construction crew member (construction.ts).
  if (e.buildingAt !== undefined && updateBuilder(ctx, e)) return;
  if (e.state === 'holding') { updateHolding(ctx, e, def.movement === 'air'); return; }

  if (e.state === 'entrenched') {
    if (!entrenchRelease(ctx, spatial, e, def.entrenchReleaseTime)) return;
    // Dug out: back to 'moving' toward the goal (may dig in again at the next structure).
    e.state = 'moving';
  }
  const air = def.movement === 'air';

  if (!air) {
    const t = engageableTarget(ctx, spatial, e);
    if (t) {
      if (def.behavior === 'entrench' && t.kind !== 'unit') e.state = 'entrenched';
      else e.state = 'engaging';
      return;
    }
  }

  const goal = findGoal(ctx, e, def.behavior === 'raider');
  if (!goal) { e.state = 'idle'; return; }
  e.state = 'moving';

  const needPath = e.pathVersion === undefined || e.goalId !== goal.id ||
    (!air && e.pathVersion !== ctx.grid.version) ||
    (!e.path && st.time >= (e.repathAt ?? 0));
  if (needPath && !air && !takePathRequest(ctx)) {
    // Over this tick's path budget: keep the old path (if any), otherwise wait a tick.
    if (!e.path) return;
  } else if (needPath) {
    e.path = computePath(ctx, e, { x: goal.x, y: goal.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = goal.id;
    e.repathAt = st.time + REPATH_RETRY;
  }
  if (!e.path) { e.state = 'idle'; return; }

  const speed = entityStat(ctx, e, 'speed');
  const done = moveAlongPath(ctx, e, speed);
  if (done) {
    if (air) {
      // Loop: fly past the goal, then come back. Whether we just reached the goal or the
      // overshoot point is derived from the finished path, so no extra state is needed.
      const last = e.path[e.path.length - 1];
      const atGoal = last.x === goal.x && last.y === goal.y;
      e.path = atGoal ? [overshootPoint(ctx, e)] : [{ x: goal.x, y: goal.y }];
      e.pathIndex = 0;
    } else {
      e.state = 'idle';
    }
  }
}

/**
 * rules.squads: a holding unit goes to its side's rally point and stays there (air units circle
 * around it); with no rally point it holds where it is. It never stops to engage, but its weapons
 * fire at whatever comes into range (combat.ts).
 */
function updateHolding(ctx: SimContext, e: Entity, air: boolean): void {
  const rally = ctx.state.sides[e.side].rally;
  if (!rally) return;
  const st = ctx.state;
  const needPath = e.pathVersion === undefined || (!air && e.pathVersion !== ctx.grid.version) ||
    (!e.path && st.time >= (e.repathAt ?? 0));
  if (needPath && !air && !takePathRequest(ctx)) {
    if (!e.path) return;
  } else if (needPath) {
    e.path = computePath(ctx, e, rally) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = null;
    e.repathAt = st.time + REPATH_RETRY;
  }
  if (!e.path) return;
  const done = moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  if (done && air) {
    const last = e.path[e.path.length - 1];
    const atRally = last !== undefined && last.x === rally.x && last.y === rally.y;
    e.path = atRally ? [overshootPoint(ctx, e)] : [{ x: rally.x, y: rally.y }];
    e.pathIndex = 0;
  }
}

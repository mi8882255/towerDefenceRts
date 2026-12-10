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
import type { Entity, SimContext, Vec2 } from './types';
import type { SpatialHash } from './spatial';
import { findPath } from './pathfinding';
import { isRoad } from './grid';
import { entityStat } from './stats';
import { acquireTarget, canShoot, engageableTarget, weaponHasAmmo } from './combat';
import { updateGuard, updateOrderedUnit } from './orders';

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

/**
 * Moves e along e.path starting at pathIndex by speed*dt. Body angle follows the direction.
 * Returns true once the last point is reached (or the path is empty).
 */
export function moveAlongPath(ctx: SimContext, e: Entity, speed: number): boolean {
  const path = e.path;
  if (!path) return false;
  let i = e.pathIndex ?? 0;
  // Phase 9: an ordered speed limit caps every move (incl. retreat).
  if (e.speedLimit !== undefined) speed = Math.min(speed, e.speedLimit);
  let budget = speed * ctx.dt;
  // rules.fuel: fuelUse per tile actually travelled; an empty tank stops the unit.
  const burn = e.fuel !== undefined ? (ctx.defs.units.get(e.defId)?.fuelUse ?? 0) : 0;
  if (burn > 0) budget = Math.min(budget, e.fuel! / burn);
  const start = budget;
  while (i < path.length) {
    const p = path[i];
    const dx = p.x - e.x, dy = p.y - e.y;
    const d = Math.hypot(dx, dy);
    if (d > ARRIVE_EPS) e.angle = normAngle((Math.atan2(dy, dx) * 180) / Math.PI);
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
  }
  e.pathIndex = i;
  if (burn > 0 && e.fuel! > 0) {
    e.fuel = Math.max(0, e.fuel! - (start - budget) * burn);
    if (e.fuel <= FUEL_EPS) {
      e.fuel = 0;
      // Ground units stop and report once per emptying; air units crash (sustain.ts).
      if (e.layer !== 'air') ctx.events.push({ type: 'outOfFuel', entityId: e.id });
    }
  }
  return i >= path.length;
}

const FUEL_EPS = 1e-9;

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
    const d = Math.hypot(t.x - e.x, t.y - e.y);
    if (d < anyD) { any = t; anyD = d; }
    if (t.kind !== 'building') continue;
    if (ctx.defs.buildings.get(t.defId)?.kind === 'hq' && d < hqD) { hq = t; hqD = d; }
    if (raider && isLogisticsTarget(ctx, t) && d < logD) { log = t; logD = d; }
  }
  return log ?? hq ?? any;
}

export function computePath(ctx: SimContext, e: Entity, to: Vec2): Vec2[] | null {
  const movement = ctx.defs.units.get(e.defId)!.movement;
  const path = findPath(ctx.grid, ctx.defs, movement, { x: e.x, y: e.y }, to);
  if (path && movement === 'road' && path.length > 0) {
    // Road movers stay on the road: drop the exact off-road goal point.
    const last = path[path.length - 1];
    if (!isRoad(ctx.grid, ctx.defs, last.x, last.y)) path.pop();
  }
  return path;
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
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind !== 'unit') continue;
    const x = e.x, y = e.y;
    updateUnit(ctx, spatial, e);
    if (e.x !== x || e.y !== y) { moved.push([e, e.x, e.y]); e.x = x; e.y = y; }
  }
  for (const [e, x, y] of moved) { e.x = x; e.y = y; }
}

function updateUnit(ctx: SimContext, spatial: SpatialHash, e: Entity): void {
  const st = ctx.state;
  const def = ctx.defs.units.get(e.defId);
  if (!def) return;
  // Supply units are driven by logistics.ts, engineers by construction.ts (via moveAlongPath).
  if (def.behavior === 'supply' || def.behavior === 'engineer') return;
  // Retreating / rearming units are driven by sustain.ts.
  if (e.state === 'retreating' || e.state === 'rearming') return;
  // Phase 9: standing orders (entrench / ambush) are driven by orders.ts.
  if (e.order) { updateOrderedUnit(ctx, e); return; }
  if (e.guardOf !== undefined && updateGuard(ctx, spatial, e)) return;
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
  if (needPath) {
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
  if (needPath) {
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

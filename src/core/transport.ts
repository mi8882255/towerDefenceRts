/**
 * Phase 20a: transports (ARCHITECTURE.md "Фаза 20" → 20a). Enabled only by data: a unit def with passengers > 0.
 *
 *   embark     own foot units (mobility foot, not supply / engineer) walk to an own land transport (Entity.boarding) and
 *              board it within BOARD_RADIUS: they leave `state.entities` for `state.embarked` (no system sees them — not
 *              targetable, no vision, no fire, no crews / guards), `embarkedIn` set, id pushed to the transport's `carrying`.
 *              Capacity = def.passengers counting riders and units on their way. Boarders follow the transport (re-path
 *              every REPATH s); it waits where it stands unless it has a move / hold order.
 *   reserved   a transport with `carrying` set (`[]` = boarders on their way) is out of logistics (a supply truck keeps its
 *              cargo, its delivery is dropped) and takes orderUnits move / hold / speed / resume; empty with no boarder → back to
 *              logistics (order dropped, idle).
 *   disembark  everyone aboard gets off onto free passable tiles around the transport (deterministic ring, nearest first),
 *              each with a system hold where it stands (builders are recruitable again); a moving transport stops.
 *   death      a removed transport (economy.removeEntity) takes its passengers with it ('destroyed', cause 'transport').
 * Everything lives in GameState (carrying / embarkedIn / boarding / state.embarked), so saves and replays are exact.
 */
import type { Command, Entity, EntityId, SimContext, Vec2 } from './types';
import { computePath, moveAlongPath, unitPathMode } from './movement';
import { endRetreat, holdHere } from './orders';
import { entityStat } from './stats';
import { tileCost, unitMobility } from './terrain';
import { tallyDestroyed } from './score';

const EPS = 1e-9;
/** A boarder this close (tiles, centre to centre) to its transport gets in. */
export const BOARD_RADIUS = 1;
/** A boarder re-paths to its (possibly moving) transport this often (s). */
const REPATH = 1;
/** Disembark spots: tiles within this Chebyshev radius of the transport's tile. */
const DROP_RADIUS = 2;

const memo = new WeakMap<object, boolean>();

/** Some unit def of the world carries passengers (else every transport pass is skipped: classic worlds unchanged). */
export function transportsEnabled(ctx: SimContext): boolean {
  let v = memo.get(ctx.defs);
  if (v === undefined) {
    v = false;
    for (const u of ctx.defs.units.values()) if ((u.passengers ?? 0) > 0) { v = true; break; }
    memo.set(ctx.defs, v);
  }
  return v;
}

/** e is a living land unit whose def carries passengers. */
export function isTransport(ctx: SimContext, e: Entity): boolean {
  if (e.kind !== 'unit' || e.hp <= 0) return false;
  const def = ctx.defs.units.get(e.defId);
  return !!def && (def.passengers ?? 0) > 0 && def.movement !== 'air';
}

function capacity(ctx: SimContext, t: Entity): number {
  return ctx.defs.units.get(t.defId)?.passengers ?? 0;
}

/** May board a transport: a foot unit (mobility foot), not supply / engineer. */
export function isFootUnit(ctx: SimContext, e: Entity): boolean {
  if (e.kind !== 'unit' || e.layer === 'air') return false;
  const def = ctx.defs.units.get(e.defId);
  if (!def || def.behavior === 'supply' || def.behavior === 'engineer') return false;
  return unitMobility(def) === 'foot';
}

function clearNav(e: Entity): void {
  delete e.path;
  e.pathIndex = 0;
  delete e.pathVersion;
  delete e.repathAt;
  e.goalId = null;
}

/** Own units walking to t right now. */
function boardersOf(ctx: SimContext, t: Entity): number {
  let n = 0;
  for (const e of Object.values(ctx.state.entities)) if (e.boarding === t.id && e.side === t.side) n++;
  return n;
}

/** Takes t out of logistics (a supply truck drops its delivery, keeps its cargo) — it waits for boarders / orders. */
function reserve(ctx: SimContext, t: Entity): void {
  if (t.carrying !== undefined) return;
  t.carrying = [];
  if (ctx.defs.units.get(t.defId)?.behavior === 'supply') {
    t.state = 'idle';
    t.deliverToId = null;
    clearNav(t);
  }
}

/** Back to logistics / its behaviour: nobody aboard, nobody on the way. */
function unreserve(ctx: SimContext, t: Entity): void {
  delete t.carrying;
  if (ctx.defs.units.get(t.defId)?.behavior === 'supply') {
    delete t.order;
    delete t.speedLimit;
    delete t.speedGroup;
    t.state = 'idle';
    t.deliverToId = null;
    clearNav(t);
  }
}

// ---------------------------------------------------------------- commands

/** 'embark': returns a rejection reason or null. */
export function embarkCommand(ctx: SimContext, cmd: Extract<Command, { type: 'embark' }>): string | null {
  const t = ctx.state.entities[cmd.transportId];
  if (!t || t.side !== cmd.side || t.hp <= 0) return 'not your entity';
  if (!isTransport(ctx, t)) return 'not a transport';
  const units: Entity[] = [];
  const seen = new Set<EntityId>();
  for (const id of Array.isArray(cmd.unitIds) ? cmd.unitIds : []) {
    if (seen.has(id) || id === t.id) continue;
    seen.add(id);
    const e = ctx.state.entities[id];
    if (e && e.kind === 'unit' && e.side === cmd.side && e.hp > 0) units.push(e);
  }
  if (!units.length) return 'no units to order';
  const foot = units.filter((e) => isFootUnit(ctx, e)).sort((a, b) => a.id - b.id);
  if (!foot.length) return 'only foot units can board';
  // seats: riders + units already on their way (re-ordering one of those keeps its seat)
  let free = capacity(ctx, t) - (t.carrying?.length ?? 0) - boardersOf(ctx, t);
  const able: Entity[] = [];
  for (const e of foot) {
    if (e.boarding === t.id) { able.push(e); continue; }
    if (free <= 0) continue;
    able.push(e);
    free--;
  }
  if (!able.length) return 'transport full';
  reserve(ctx, t);
  for (const e of able) {
    endRetreat(e);
    delete e.order;
    delete e.guardOf;
    delete e.buildingAt;
    delete e.crewAuto;
    delete e.revealed;
    delete e.entrenchIdle;
    e.boarding = t.id;
    e.state = 'moving';
    clearNav(e);
  }
  return null;
}

/** Free tiles passable for `e` around transport t, nearest to t first (ties: row, then column). */
function dropSpots(ctx: SimContext, t: Entity, e: Entity): Vec2[] {
  const mode = unitPathMode(ctx, e);
  const g = ctx.grid;
  const cx = Math.floor(t.x), cy = Math.floor(t.y);
  const out: { p: Vec2; d: number; dy: number; dx: number }[] = [];
  for (let dy = -DROP_RADIUS; dy <= DROP_RADIUS; dy++) {
    for (let dx = -DROP_RADIUS; dx <= DROP_RADIUS; dx++) {
      const x = cx + dx, y = cy + dy;
      if (tileCost(g, ctx.defs, mode, x, y) === null) continue;
      const p = { x: x + 0.5, y: y + 0.5 };
      out.push({ p, d: (p.x - t.x) ** 2 + (p.y - t.y) ** 2, dy, dx });
    }
  }
  out.sort((a, b) => a.d - b.d || a.dy - b.dy || a.dx - b.dx);
  return out.map((o) => o.p);
}

/** 'disembark': returns a rejection reason or null. */
export function disembarkCommand(ctx: SimContext, cmd: Extract<Command, { type: 'disembark' }>): string | null {
  const t = ctx.state.entities[cmd.transportId];
  if (!t || t.side !== cmd.side || t.hp <= 0) return 'not your entity';
  if (!isTransport(ctx, t)) return 'not a transport';
  if (!t.carrying?.length) return 'nobody aboard';
  const st = ctx.state;
  const store = st.embarked ?? {};
  const out: EntityId[] = [];
  let k = 0;
  let spots: Vec2[] | null = null;
  for (const id of t.carrying) {
    const p = store[id];
    if (!p) continue;
    delete store[id];
    delete p.embarkedIn;
    spots ??= dropSpots(ctx, t, p);
    const s = spots.length ? spots[k % spots.length] : { x: t.x, y: t.y };
    k++;
    p.x = s.x; p.y = s.y;
    st.entities[id] = p;
    holdHere(p, true); // system hold: a builder is recruitable again
    out.push(id);
  }
  if (st.embarked && Object.keys(st.embarked).length === 0) delete st.embarked;
  t.carrying = [];
  // the transport stops where it is (a reserved truck with nobody on the way goes back to logistics next tick)
  if (t.order?.type === 'move' && !t.order.arrived) holdHere(t, true);
  else clearNav(t);
  if (t.state === 'moving') t.state = 'idle';
  ctx.events.push({ type: 'disembarked', transportId: t.id, unitIds: out });
  return null;
}

// ---------------------------------------------------------------- per tick

/**
 * Before logistics: transports whose riders and boarders are all gone return to logistics; transports with boarders on
 * their way stay reserved; riders sit where their transport is.
 */
export function updateTransports(ctx: SimContext): void {
  if (!transportsEnabled(ctx)) return;
  const st = ctx.state;
  const boarders = new Map<EntityId, number>();
  for (const e of Object.values(st.entities)) {
    if (e.boarding !== undefined) boarders.set(e.boarding, (boarders.get(e.boarding) ?? 0) + 1);
  }
  for (const t of Object.values(st.entities)) {
    if (t.carrying === undefined) {
      if (boarders.has(t.id) && isTransport(ctx, t)) reserve(ctx, t);
      continue;
    }
    for (const id of t.carrying) {
      const p = st.embarked?.[id];
      if (p) { p.x = t.x; p.y = t.y; }
    }
    if (t.carrying.length === 0 && !boarders.has(t.id)) unreserve(ctx, t);
  }
}

/** A seat is left on t for one more rider. */
function seatLeft(ctx: SimContext, t: Entity): boolean {
  return (t.carrying?.length ?? 0) < capacity(ctx, t);
}

/** Drops a boarding order that can't be carried out: the unit holds where it stands (system hold). */
function dropBoarding(e: Entity): void {
  delete e.boarding;
  holdHere(e, true);
}

/**
 * movement.updateUnits: a unit walking to its transport (it may move: re-path every REPATH s). True = within BOARD_RADIUS
 * (boards after the simultaneous move). Transport gone / full / unreachable → the order is dropped.
 */
export function updateBoarding(ctx: SimContext, e: Entity): boolean {
  const st = ctx.state;
  const t = st.entities[e.boarding!];
  if (!t || t.side !== e.side || !isTransport(ctx, t) || !seatLeft(ctx, t)) { dropBoarding(e); return false; }
  if (Math.hypot(t.x - e.x, t.y - e.y) <= BOARD_RADIUS + EPS) { e.state = 'idle'; return true; }
  if (e.goalId !== t.id || e.pathVersion !== ctx.grid.version || !e.path || st.time >= (e.repathAt ?? 0) - EPS) {
    e.path = computePath(ctx, e, { x: t.x, y: t.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = t.id;
    e.repathAt = st.time + REPATH;
  }
  if (!e.path) { dropBoarding(e); return false; }
  e.state = 'moving';
  moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  return Math.hypot(t.x - e.x, t.y - e.y) <= BOARD_RADIUS + EPS;
}

/** Puts a boarder that reached its transport inside (seat check again: two may arrive in one tick). */
export function boardTransport(ctx: SimContext, e: Entity): void {
  const st = ctx.state;
  if (e.boarding === undefined || st.entities[e.id] !== e) return;
  const t = st.entities[e.boarding];
  if (!t || t.side !== e.side || !isTransport(ctx, t) || !seatLeft(ctx, t)) { dropBoarding(e); return; }
  delete e.boarding;
  delete e.order;
  delete e.guardOf;
  delete e.buildingAt;
  delete e.crewAuto;
  delete e.revealed;
  delete e.entrenchIdle;
  delete e.speedGroup;
  delete e.supplyBlocked;
  delete e.supplyBlockedSince;
  clearNav(e);
  e.state = 'idle';
  for (const w of e.weapons) w.targetId = null;
  e.x = t.x; e.y = t.y;
  e.embarkedIn = t.id;
  delete st.entities[e.id];
  (st.embarked ??= {})[e.id] = e;
  (t.carrying ??= []).push(e.id);
  // nobody may keep aiming / delivering at a unit that left the map
  for (const o of Object.values(st.entities)) {
    for (const w of o.weapons) if (w.targetId === e.id) w.targetId = null;
    if (o.deliverToId === e.id) o.deliverToId = null;
  }
  for (const p of st.projectiles) if (p.targetId === e.id) p.targetId = null;
  ctx.events.push({ type: 'embarked', entityId: e.id, transportId: t.id });
}

/**
 * economy.removeEntity of a transport: its passengers die with it ('destroyed', cause 'transport', no bounty). Returns the
 * ids removed (the caller clears references to them).
 */
export function killPassengers(ctx: SimContext, t: Entity): EntityId[] {
  const st = ctx.state;
  const dead: EntityId[] = [];
  for (const id of t.carrying ?? []) {
    const p = st.embarked?.[id];
    if (!p) continue;
    delete st.embarked![id];
    p.hp = 0;
    ctx.events.push({ type: 'destroyed', entityId: id, defId: p.defId, kind: p.kind, side: p.side, x: t.x, y: t.y, cause: 'transport' });
    tallyDestroyed(ctx, p); // phase 24
    dead.push(id);
  }
  if (st.embarked && Object.keys(st.embarked).length === 0) delete st.embarked;
  t.carrying = [];
  return dead;
}

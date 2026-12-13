/**
 * Phase 25a: formations (named groups of own units with a task) and operation triggers (ARCHITECTURE.md "Фаза 25", "25a — решения").
 * Everything is gated by rules.formations.enabled; state.formations / state.triggers exist only after a command used them.
 *
 * Tasks are carried out with the existing orders (orders.applyOrderCommand / holdHere, logistics.attachTrucksCommand), called
 * directly — not through economy.applyCommand — so they don't take units out of their formation (a player's individual order does,
 * see detachOrdered). Per tick (sim.step, after transports, before logistics; never during a phase-24 pause):
 *   clean member lists → triggers (id order, once) → each formation's task → status (+ 'formationStatus' on change).
 * Orders go out only to members whose current order doesn't match the task (new members, back from rearming, cleared...), at most
 * once per ISSUE_GAP s per formation. Retreating / rearming / boarding members are left to sustain / transport; they come back to
 * their (formation) order and get re-ordered if it no longer matches.
 *
 * 25e (playtest pt-L, ARCHITECTURE.md "Фаза 25e"): arrival = share of the current members at the point (arrivalShare), arrived
 * triggers tied to their goal (x / y), conditions ready / supplyLow, task bombard, support follows its target / checks aircraft
 * fuel reach, a contact counts only near the formation's centre and starts episodes (contact triggers wait for a new one),
 * setJoinFormation, editFormation addIds / removeIds, fired triggers are outside maxTriggers, disband removes its triggers.
 */
import type { Side } from './schema';
import type { Command, Entity, EntityId, Formation, FormationTask, SimContext, Trigger, TriggerCondition, Vec2 } from './types';
import { applyOrderCommand, attackVisible, holdHere } from './orders';
import { attachTrucksCommand, dropFarTrip } from './logistics';
import { canShoot, hasIndirect } from './combat';
import { entityAbilities, entityStat, fuelRuleOn, hasInfiniteAmmo } from './stats';
import { AIR_HOME_FUEL_MARGIN } from './sustain';

const EPS = 1e-9;
/** A formation counts as engaged this long (s) after a member fired or was hit by an enemy. */
export const CONTACT_MEMORY = 10;
/** Min seconds between two order batches of one formation (no order spam; a refused order is retried this often). */
export const ISSUE_GAP = 1;
/** Max formation / trigger name length (trimmed). */
export const NAME_MAX = 24;
/** onArrival 'clear': default sweep radius (tiles) and the cap of `radius`. */
export const CLEAR_RADIUS = 6;
export const CLEAR_RADIUS_MAX = 30;
/** Escort: re-ordered when the point to cover drifts this far (tiles); a contact point farther than ESCORT_LEASH from the escorted
 *  formation's centre is not chased (they stay with it). */
export const ESCORT_SLACK = 3;
export const ESCORT_LEASH = 12;
/** Support: the bombard point follows the contact point when it moves this far (tiles). */
export const SUPPORT_SLACK = 2;
/** enemyNear trigger: max radius (tiles). */
export const TRIGGER_RADIUS_MAX = 100;
/** 25e: a move (leg) is done / a formation is 'arrived' / an `arrived` trigger fires when this share of the current members is at the point. */
export const ARRIVE_FRACTION = 0.7;
/** 25e: a contact counts for the formation only when the member is within this distance of the formation's centre (tiles). */
export const CONTACT_RADIUS = 15;
/** 25e: support — default distance (tiles) artillery keeps behind the supported formation with nothing to hit; max of followDist. */
export const SUPPORT_FOLLOW = 8;
export const SUPPORT_FOLLOW_MAX = 40;
/** 25e: support ignores a contact point farther than this from the supported formation's centre (it moved away). */
export const SUPPORT_LEASH = 20;
/** 25e: an aircraft sorties for support only with fuel for the trip, this many seconds over the point and the way home. */
export const SUPPORT_LOITER = 10;
/** 25e: Formation.note reasons (i18n/reasons.ts). */
export const NOTE_AIR_RANGE = 'support point beyond aircraft range';
export const NOTE_AIRFIELD_DRY = 'airfield has no fuel';

type FCmd = Extract<Command, { type: 'createFormation' | 'editFormation' | 'disbandFormation' | 'setFormationTask' | 'addTrigger' | 'removeTrigger' | 'setJoinFormation' }>;

const SIDES: Side[] = ['player', 'enemy'];

function enabled(ctx: SimContext): boolean {
  return ctx.world.rules.formations?.enabled === true;
}

function list(ctx: SimContext, side: Side): Formation[] {
  return ctx.state.formations?.[side] ?? [];
}

function findFormation(ctx: SimContext, side: Side, id: unknown): Formation | undefined {
  return typeof id === 'number' ? list(ctx, side).find((f) => f.id === id) : undefined;
}

function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const s = name.trim().slice(0, NAME_MAX).trim();
  return s.length ? s : null;
}

/** Own living units named by ids (deduplicated, id order); embarked units are not in `entities` and are skipped. */
function memberIds(ctx: SimContext, side: Side, ids: unknown): EntityId[] {
  if (!Array.isArray(ids)) return [];
  const out = new Set<EntityId>();
  for (const id of ids) {
    const e = typeof id === 'number' ? ctx.state.entities[id] : undefined;
    if (e && e.kind === 'unit' && e.side === side && e.hp > 0) out.add(e.id);
  }
  return [...out].sort((a, b) => a - b);
}

function inMap(ctx: SimContext, x: unknown, y: unknown): boolean {
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) &&
    x >= 0 && y >= 0 && x < ctx.grid.width && y < ctx.grid.height;
}

/** A valid copy of a task (targets: other own formations), null for null, undefined = invalid. */
function normTask(ctx: SimContext, side: Side, t: unknown, selfId: number): FormationTask | null | undefined {
  if (t === null) return null;
  if (!t || typeof t !== 'object') return undefined;
  const o = t as Record<string, unknown>;
  switch (o.type) {
    case 'move': {
      if (!inMap(ctx, o.x, o.y)) return undefined;
      const onArrival = o.onArrival ?? 'hold';
      if (onArrival !== 'hold' && onArrival !== 'entrench' && onArrival !== 'clear') return undefined;
      const out: FormationTask = { type: 'move', x: o.x as number, y: o.y as number, attack: o.attack !== false, onArrival };
      if (o.radius !== undefined) {
        if (typeof o.radius !== 'number' || !Number.isFinite(o.radius) || o.radius <= 0 || o.radius > CLEAR_RADIUS_MAX) return undefined;
        out.radius = o.radius;
      }
      return out;
    }
    case 'escort': case 'supply': case 'support': {
      if (o.formationId === selfId || !findFormation(ctx, side, o.formationId)) return undefined;
      if (o.type !== 'support' || o.followDist === undefined) return { type: o.type, formationId: o.formationId as number };
      if (!fraction(o.followDist, SUPPORT_FOLLOW_MAX)) return undefined;
      return { type: 'support', formationId: o.formationId as number, followDist: o.followDist as number };
    }
    case 'bombard':
      return inMap(ctx, o.x, o.y) ? { type: 'bombard', x: o.x as number, y: o.y as number } : undefined;
    case 'hold': return { type: 'hold' };
  }
  return undefined;
}

/** A finite number in (0, max]. */
function fraction(v: unknown, max = 1): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max;
}

function normCondition(ctx: SimContext, side: Side, c: unknown): TriggerCondition | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const o = c as Record<string, unknown>;
  switch (o.type) {
    case 'contact':
      return findFormation(ctx, side, o.formationId) ? { type: o.type, formationId: o.formationId as number } : undefined;
    case 'arrived': {
      const f = findFormation(ctx, side, o.formationId);
      if (!f) return undefined;
      const out: TriggerCondition = { type: 'arrived', formationId: f.id };
      if (o.x !== undefined || o.y !== undefined) {
        if (!inMap(ctx, o.x, o.y)) return undefined;
        out.x = o.x as number; out.y = o.y as number;
      } else if (f.task?.type === 'move') { out.x = f.task.x; out.y = f.task.y; } // 25e: tied to the move it was written for
      if (o.minFraction !== undefined) { if (!fraction(o.minFraction)) return undefined; out.minFraction = o.minFraction; }
      return out;
    }
    case 'losses': case 'ready': case 'supplyLow': {
      if (!findFormation(ctx, side, o.formationId)) return undefined;
      if (!fraction(o.fraction)) return undefined;
      return { type: o.type, formationId: o.formationId as number, fraction: o.fraction };
    }
    case 'time':
      return typeof o.at === 'number' && Number.isFinite(o.at) && o.at >= 0 ? { type: 'time', at: o.at } : undefined;
    case 'enemyNear': {
      if (!inMap(ctx, o.x, o.y)) return undefined;
      if (!fraction(o.radius, TRIGGER_RADIUS_MAX)) return undefined;
      return { type: 'enemyNear', x: o.x as number, y: o.y as number, radius: o.radius };
    }
  }
  return undefined;
}

function ensureFormations(ctx: SimContext): Record<Side, Formation[]> {
  return (ctx.state.formations ??= { player: [], enemy: [] });
}

/** Sets the members of f (id order): units leave their previous formation, old members not listed leave f. */
function assignMembers(ctx: SimContext, side: Side, f: Formation, ids: EntityId[]): void {
  const keep = new Set(ids);
  for (const id of f.unitIds) {
    const e = ctx.state.entities[id];
    if (e && e.formation === f.id && !keep.has(id)) delete e.formation;
  }
  for (const id of ids) {
    const e = ctx.state.entities[id];
    if (e.formation !== undefined && e.formation !== f.id) {
      const g = findFormation(ctx, side, e.formation);
      if (g) g.unitIds = g.unitIds.filter((u) => u !== id);
    }
    e.formation = f.id;
  }
  f.unitIds = ids;
  restart(f); // new members: orders are issued afresh (only to those whose order doesn't match)
}

/** Forget task progress bookkeeping that depends on the members / the task. */
function restart(f: Formation): void {
  delete f.goal;
  delete f.issuedAt;
}

/** Handles the six formation / trigger commands; returns a rejection reason or null. */
export function formationCommand(ctx: SimContext, cmd: FCmd): string | null {
  if (!enabled(ctx)) return 'formations disabled';
  const side = cmd.side;
  const rules = ctx.world.rules.formations;
  switch (cmd.type) {
    case 'createFormation': {
      if (list(ctx, side).length >= rules.maxFormations) return 'too many formations';
      const name = cleanName(cmd.name);
      if (!name) return 'invalid formation name';
      const ids = memberIds(ctx, side, cmd.unitIds);
      if (!ids.length) return 'no units for formation';
      const task = normTask(ctx, side, cmd.task ?? null, -1);
      if (task === undefined) return 'invalid formation task';
      const f: Formation = { id: ctx.state.nextId++, name, unitIds: [], task: null, status: 'idle' };
      ensureFormations(ctx)[side].push(f);
      assignMembers(ctx, side, f, ids);
      if (task) setTask(ctx, f, task);
      return null;
    }
    case 'editFormation': {
      const f = findFormation(ctx, side, cmd.formationId);
      if (!f) return 'unknown formation';
      let name: string | null = null;
      if (cmd.name !== undefined) { name = cleanName(cmd.name); if (!name) return 'invalid formation name'; }
      let ids: EntityId[] | null = null;
      if (cmd.unitIds !== undefined) {
        if (!Array.isArray(cmd.unitIds)) return 'no units for formation';
        ids = memberIds(ctx, side, cmd.unitIds);
        if (!ids.length && cmd.unitIds.length) return 'no units for formation';
      }
      // 25e: addIds / removeIds (after unitIds) — change the members without listing them all
      if (cmd.addIds !== undefined || cmd.removeIds !== undefined) {
        if ((cmd.addIds !== undefined && !Array.isArray(cmd.addIds)) || (cmd.removeIds !== undefined && !Array.isArray(cmd.removeIds))) return 'no units for formation';
        const add = memberIds(ctx, side, cmd.addIds);
        if (!add.length && cmd.addIds?.length) return 'no units for formation';
        const drop = new Set(cmd.removeIds ?? []);
        const next = new Set(ids ?? f.unitIds);
        for (const id of add) next.add(id);
        ids = [...next].filter((id) => !drop.has(id)).sort((x, y) => x - y);
      }
      if (name) f.name = name;
      if (ids && ids.join(',') !== f.unitIds.join(',')) assignMembers(ctx, side, f, ids);
      return null;
    }
    case 'disbandFormation': {
      const fs = ctx.state.formations?.[side];
      const f = findFormation(ctx, side, cmd.formationId);
      if (!fs || !f) return 'unknown formation';
      for (const id of f.unitIds) { const e = ctx.state.entities[id]; if (e?.formation === f.id) delete e.formation; }
      fs.splice(fs.indexOf(f), 1);
      dropReferences(ctx, side, f.id);
      return null;
    }
    case 'setFormationTask': {
      const f = findFormation(ctx, side, cmd.formationId);
      if (!f) return 'unknown formation';
      const task = normTask(ctx, side, cmd.task, f.id);
      if (task === undefined) return 'invalid formation task';
      setTask(ctx, f, task);
      return null;
    }
    case 'addTrigger': {
      const tr = cmd.trigger;
      if (!tr || typeof tr !== 'object') return 'invalid trigger';
      const ts = ctx.state.triggers?.[side] ?? [];
      if (ts.filter((t) => t.firedAt === undefined).length >= rules.maxTriggers) return 'too many triggers'; // 25e: fired ones don't count
      const when = normCondition(ctx, side, tr.when);
      if (!when || !Array.isArray(tr.then) || !tr.then.length) return 'invalid trigger';
      const then: Trigger['then'] = [];
      for (const step of tr.then) {
        const f = findFormation(ctx, side, step?.formationId);
        if (!f) return 'unknown formation';
        const task = normTask(ctx, side, step.task, f.id);
        if (!task) return 'invalid formation task';
        then.push({ formationId: f.id, task });
      }
      const t: Trigger = { id: ctx.state.nextId++, when, then, addedAt: ctx.state.time };
      if (tr.name !== undefined) { const n = cleanName(tr.name); if (n) t.name = n; }
      if (when.type === 'losses') t.base = [...findFormation(ctx, side, when.formationId)!.unitIds];
      ensureFormations(ctx);
      (ctx.state.triggers ??= { player: [], enemy: [] })[side].push(t);
      return null;
    }
    case 'removeTrigger': {
      const ts = ctx.state.triggers?.[side];
      const i = ts ? ts.findIndex((t) => t.id === cmd.triggerId) : -1;
      if (!ts || i < 0) return 'unknown trigger';
      ts.splice(i, 1);
      return null;
    }
    case 'setJoinFormation': {
      // 25e: an own barracks / airfield (also a plan / site, like setBuildingRally) — units it launches join the formation
      const b = ctx.state.entities[cmd.buildingId];
      if (!b || b.side !== side || b.kind !== 'building' || (b.hp <= 0 && !b.planned)) return 'not your entity';
      const k = ctx.defs.buildings.get(b.defId)?.kind;
      if (k !== 'barracks' && k !== 'airfield') return 'invalid launch building';
      if (cmd.formationId === null) { delete b.joinFormation; return null; }
      if (!findFormation(ctx, side, cmd.formationId)) return 'unknown formation';
      b.joinFormation = cmd.formationId;
      return null;
    }
  }
  return 'unknown command';
}

/** 25e: a disbanded formation — triggers on it go (also its steps in other triggers; one left with no steps goes), buildings stop joining it. */
function dropReferences(ctx: SimContext, side: Side, id: number): void {
  const ts = ctx.state.triggers?.[side];
  if (ts) {
    for (let i = ts.length - 1; i >= 0; i--) {
      const t = ts[i];
      const w = t.when as { formationId?: number };
      if (w.formationId !== id && t.then.every((s) => s.formationId !== id)) continue;
      t.then = t.then.filter((s) => s.formationId !== id);
      if (w.formationId === id || !t.then.length) ts.splice(i, 1);
    }
  }
  for (const e of Object.values(ctx.state.entities)) if (e.joinFormation === id && e.side === side) delete e.joinFormation;
}

/** 25e (economy.launchUnit): a unit launched from a building with joinFormation joins that formation (if it still exists). */
export function joinLaunched(ctx: SimContext, u: Entity, from: Entity | null): void {
  if (from?.joinFormation === undefined || !enabled(ctx)) return;
  const f = findFormation(ctx, from.side, from.joinFormation);
  if (!f) { delete from.joinFormation; return; }
  if (u.kind !== 'unit' || u.side !== from.side || ctx.state.entities[u.id] !== u) return;
  if (u.formation !== undefined && u.formation !== f.id) {
    const g = findFormation(ctx, u.side, u.formation);
    if (g) g.unitIds = g.unitIds.filter((x) => x !== u.id);
  }
  u.formation = f.id;
  if (!f.unitIds.includes(u.id)) f.unitIds = [...f.unitIds, u.id].sort((x, y) => x - y);
}

/**
 * A player's individual command to units (orderUnits, embark, attachTrucks for the trucks) that succeeded: the named own units
 * leave their formations. Orders the formation system gives itself never come through here.
 */
export function detachOrdered(ctx: SimContext, cmd: Command): void {
  if (!ctx.state.formations) return;
  let ids: unknown;
  if (cmd.type === 'orderUnits') ids = cmd.ids;
  else if (cmd.type === 'embark') ids = cmd.unitIds;
  else if (cmd.type === 'attachTrucks') ids = cmd.truckIds;
  else return;
  if (!Array.isArray(ids)) return;
  for (const id of ids) {
    const e = typeof id === 'number' ? ctx.state.entities[id] : undefined;
    if (!e || e.side !== cmd.side || e.formation === undefined) continue;
    const f = findFormation(ctx, cmd.side, e.formation);
    if (f) f.unitIds = f.unitIds.filter((u) => u !== e.id);
    delete e.formation;
  }
}

/**
 * Combat hook: member e fired at / was hit from (x, y) — the formation's contact (time and point). 25e: only a member within
 * CONTACT_RADIUS of the formation's centre counts (one far away refuelling doesn't make the formation engaged); a contact after
 * more than CONTACT_MEMORY s of quiet starts a new episode (contactSince).
 */
export function noteContact(ctx: SimContext, e: Entity, x: number, y: number): void {
  if (e.formation === undefined) return;
  const f = findFormation(ctx, e.side, e.formation);
  if (!f) return;
  if (f.unitIds.length > 1) {
    const c = centreOf(aliveMembers(ctx, f));
    if (c && !near(e, c, CONTACT_RADIUS)) return;
  }
  const t = ctx.state.time;
  if (f.contactAt === undefined || t - f.contactAt > CONTACT_MEMORY + EPS) f.contactSince = t;
  f.contactAt = t;
  f.contact = { x, y };
}

// ---------------------------------------------------------------- tasks

/** Gives f a task now (command, trigger): progress is reset; null = members go back to their behaviour. */
function setTask(ctx: SimContext, f: Formation, task: FormationTask | null): void {
  if (!task && f.task) {
    const side = sideOf(ctx, f);
    const ids = f.unitIds.filter((id) => orderableUnit(ctx, ctx.state.entities[id]));
    if (side && ids.length) {
      issue(ctx, side, ids, { type: 'speed', limit: null });
      issue(ctx, side, ids, { type: 'resume' });
    }
  }
  f.task = task ? structuredClone(task) : null;
  delete f.leg;
  delete f.done;
  delete f.note;
  restart(f);
}

function sideOf(ctx: SimContext, f: Formation): Side | null {
  for (const s of SIDES) if (ctx.state.formations?.[s]?.includes(f)) return s;
  return null;
}

function behaviorOf(ctx: SimContext, e: Entity): string | undefined {
  return ctx.defs.units.get(e.defId)?.behavior;
}

/** Takes orders (orders.orderable): not a truck / engineer. */
function orderableUnit(ctx: SimContext, e: Entity | undefined): e is Entity {
  if (!e) return false;
  const b = behaviorOf(ctx, e);
  return b !== undefined && b !== 'supply' && b !== 'engineer';
}

/** Left to its system behaviour for now (retreat / rearm, boarding a transport). */
function busy(e: Entity): boolean {
  return e.state === 'retreating' || e.state === 'rearming' || e.boarding !== undefined;
}

type OrderSpec = Extract<Command, { type: 'orderUnits' }>['order'];

/** Internal order (not via applyCommand: no rejection event, no detaching). Builders aren't left recruitable by the move. */
function issue(ctx: SimContext, side: Side, ids: EntityId[], order: OrderSpec): void {
  if (!ids.length) return;
  applyOrderCommand(ctx, { type: 'orderUnits', side, ids, order });
  if (order.type === 'move') {
    for (const id of ids) { const o = ctx.state.entities[id]?.order; if (o?.type === 'move') delete o.crew; }
  }
}

function canIssue(ctx: SimContext, f: Formation): boolean {
  return f.issuedAt === undefined || ctx.state.time - f.issuedAt >= ISSUE_GAP - EPS;
}

function near(o: Vec2, p: Vec2, r: number): boolean {
  return Math.hypot(o.x - p.x, o.y - p.y) <= r + EPS;
}

/** How far a member's spot may lie from the formation's point (formation spots + a snapped tile). */
function spread(n: number): number {
  return Math.ceil(Math.sqrt(n) / 2) + 4;
}

/** 25e: radius (tiles) around a point within which a member of an n-unit group counts as there (its formation spot + slack). */
export function arriveRadius(n: number): number {
  return Math.ceil(Math.sqrt(Math.max(1, n)) / 2) + 2;
}

/** Point orders (move / hold / entrench / ambush) — where the unit was sent. */
function orderPoint(e: Entity): Vec2 | null {
  const o = e.order;
  return o && (o.type === 'move' || o.type === 'hold' || o.type === 'entrench' || o.type === 'ambush') ? o : null;
}

/** 25e: the members an arrival is measured on: combat members, the ground ones if any (trucks only if nothing else). */
function arrivalSet(ctx: SimContext, f: Formation): Entity[] {
  const ms = aliveMembers(ctx, f);
  const core = ms.filter((e) => orderableUnit(ctx, e));
  const ground = core.filter((e) => e.layer !== 'air');
  return ground.length ? ground : core.length ? core : ms;
}

/**
 * 25e: share of f's current members at p — within arriveRadius, or standing at their own spot (an arrived move / hold / dug-in
 * point) within arriveRadius + 2 (spots shifted around obstacles). Retreating / rearming / boarding members count as absent.
 */
export function arrivalShare(ctx: SimContext, f: Formation, p: Vec2): number {
  const set = arrivalSet(ctx, f);
  if (!set.length) return 0;
  const r = arriveRadius(set.length);
  let n = 0;
  for (const e of set) {
    if (busy(e)) continue;
    if (near(e, p, r)) { n++; continue; }
    const o = orderPoint(e);
    if (o && near(o, p, r + 2) && near(e, o, 1.5) && (e.order?.type !== 'move' || e.order.arrived)) n++;
  }
  return n / set.length;
}

/** 25e: the unit already stands dug in / holding at p (a repeated move + entrench there must not dig it out). */
function settledAt(e: Entity, p: Vec2, r: number): boolean {
  const o = e.order;
  return !!o && (o.type === 'entrench' || o.type === 'ambush' || o.type === 'hold') && near(o, p, r) && near(e, o, 1.5);
}

function moveLegs(ctx: SimContext, t: Extract<FormationTask, { type: 'move' }>): Vec2[] {
  const goal = { x: t.x, y: t.y };
  if (t.onArrival !== 'clear') return [goal];
  const r = (t.radius ?? CLEAR_RADIUS) * 0.6;
  const clamp = (x: number, y: number): Vec2 => ({
    x: Math.min(ctx.grid.width - 0.5, Math.max(0.5, x)), y: Math.min(ctx.grid.height - 0.5, Math.max(0.5, y)),
  });
  return [goal, clamp(t.x, t.y - r), clamp(t.x + r, t.y), clamp(t.x, t.y + r), clamp(t.x - r, t.y), goal];
}

function canDig(ctx: SimContext, e: Entity): boolean {
  return e.layer !== 'air' && ctx.defs.units.get(e.defId)?.movement !== 'air' && entityAbilities(ctx, e).includes('entrench');
}

function execMove(ctx: SimContext, side: Side, f: Formation, t: Extract<FormationTask, { type: 'move' }>, movers: Entity[]): void {
  const legs = moveLegs(ctx, t);
  const r = spread(movers.length);
  const goal = legs[legs.length - 1];
  if (!f.done) {
    const leg = Math.min(f.leg ?? 0, legs.length - 1);
    const p = legs[leg];
    const attack = leg > 0 ? true : t.attack;
    // 25e: a plain move (no sweep) — members already dug in / holding at the point stay as they are
    const ar = arriveRadius(movers.length);
    const settled = new Set(legs.length === 1 ? movers.filter((e) => settledAt(e, p, ar)) : []);
    const need = movers.filter((e) => !settled.has(e) && !(e.order?.type === 'move' && e.order.attack === attack && near(e.order, p, r)));
    const ground = movers.filter((e) => e.layer !== 'air');
    const going = ground.filter((e) => !settled.has(e));
    const slow = ground.reduce((m, e) => Math.min(m, entityStat(ctx, e, 'speed')), Infinity);
    const unmatched = going.length >= 1 && ground.length >= 2 && ground.some((e) => e.speedLimit === undefined || Math.abs(e.speedLimit - slow) > 1e-6);
    if ((need.length || unmatched) && canIssue(ctx, f)) {
      if (ground.length >= 2 && going.length) issue(ctx, side, ground.map((e) => e.id), { type: 'matchSpeed' });
      issue(ctx, side, need.map((e) => e.id), { type: 'move', x: p.x, y: p.y, attack });
      f.issuedAt = ctx.state.time;
      return;
    }
    if (need.length || arrivalShare(ctx, f, p) < ARRIVE_FRACTION - EPS) return;
    if (leg + 1 < legs.length) { f.leg = leg + 1; delete f.issuedAt; return; }
    // arrived: free pace, then the onArrival order
    f.done = true;
    delete f.leg;
    delete f.issuedAt;
    issue(ctx, side, ground.map((e) => e.id), { type: 'speed', limit: null });
  }
  // done: diggers entrench at the point (entrench / clear), the rest hold there (an arrived move); new / back members come
  const dig = t.onArrival !== 'hold';
  const toDig: EntityId[] = [], toMove: EntityId[] = [];
  for (const e of movers) {
    const o = e.order;
    if (dig && canDig(ctx, e)) {
      if (!((o?.type === 'entrench' || o?.type === 'ambush') && near(o, goal, r))) toDig.push(e.id);
    } else if (!(o && (o.type === 'move' || o.type === 'hold' || o.type === 'entrench' || o.type === 'ambush') && near(o, goal, r))) toMove.push(e.id);
  }
  if ((!toDig.length && !toMove.length) || !canIssue(ctx, f)) return;
  issue(ctx, side, toDig, { type: 'entrench', x: goal.x, y: goal.y });
  issue(ctx, side, toMove, { type: 'move', x: goal.x, y: goal.y, attack: true });
  f.issuedAt = ctx.state.time;
}

function centroid(es: Entity[]): Vec2 | null {
  if (!es.length) return null;
  let x = 0, y = 0;
  for (const e of es) { x += e.x; y += e.y; }
  return { x: x / es.length, y: y / es.length };
}

/** Centre of the ground units (all if none are on the ground). */
function centreOf(es: Entity[]): Vec2 | null {
  const ground = es.filter((e) => e.layer !== 'air');
  return centroid(ground.length ? ground : es);
}

function engaged(ctx: SimContext, f: Formation): boolean {
  return f.contactAt !== undefined && ctx.state.time - f.contactAt <= CONTACT_MEMORY + EPS && f.unitIds.length > 0;
}

function aliveMembers(ctx: SimContext, f: Formation): Entity[] {
  const out: Entity[] = [];
  for (const id of f.unitIds) { const e = ctx.state.entities[id]; if (e) out.push(e); }
  return out;
}

function execEscort(ctx: SimContext, side: Side, f: Formation, target: Formation | undefined, movers: Entity[]): void {
  if (!target) return;
  const tm = aliveMembers(ctx, target);
  const ground = tm.filter((e) => e.layer !== 'air');
  const c = centroid(ground.length ? ground : tm);
  if (!c) return;
  let p = c;
  if (engaged(ctx, target) && target.contact && near(target.contact, c, ESCORT_LEASH)) p = target.contact;
  const moved = !f.goal || !near(f.goal, p, ESCORT_SLACK);
  const goal = moved ? p : f.goal!;
  const r = spread(movers.length);
  const need = moved ? movers : movers.filter((e) => !(e.order?.type === 'move' && e.order.attack && near(e.order, goal, r)));
  if (!need.length || !canIssue(ctx, f)) return;
  f.goal = { x: goal.x, y: goal.y };
  issue(ctx, side, need.map((e) => e.id), { type: 'move', x: goal.x, y: goal.y, attack: true });
  f.issuedAt = ctx.state.time;
}

/** 25e: nearest own finished building of these kinds to p (ties: lower id). */
function nearestOwn(ctx: SimContext, side: Side, p: Vec2, kinds: string[]): Entity | null {
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b.kind !== 'building' || b.side !== side || b.hp <= 0 || b.buildRemaining > 0 || b.planned) continue;
    const k = ctx.defs.buildings.get(b.defId)?.kind;
    if (!k || !kinds.includes(k)) continue;
    const d = Math.hypot(b.x - p.x, b.y - p.y);
    if (d < bd - EPS) { best = b; bd = d; }
  }
  return best;
}

/** 25e: where support artillery waits — `dist` tiles from the supported formation's centre c towards the own HQ / depot nearest to it. */
function followPoint(ctx: SimContext, side: Side, c: Vec2, dist: number, from: Vec2 | null): Vec2 {
  const home = nearestOwn(ctx, side, c, ['hq', 'depot']);
  let dx = 0, dy = 0;
  if (home) { dx = home.x - c.x; dy = home.y - c.y; }
  if (Math.hypot(dx, dy) < 1 && from) { dx = from.x - c.x; dy = from.y - c.y; }
  const len = Math.hypot(dx, dy);
  if (len < 1) return { x: c.x, y: c.y };
  const k = Math.min(dist, len) / len;
  return {
    x: Math.min(ctx.grid.width - 0.5, Math.max(0.5, c.x + dx * k)),
    y: Math.min(ctx.grid.height - 0.5, Math.max(0.5, c.y + dy * k)),
  };
}

/**
 * 25e (playtest pt-L: a bomber flew to the support point and turned home at once, over and over): can aircraft e fly to g, stay
 * SUPPORT_LOITER s and get home (nearest own airfield to g) with its fuel reserve? 'ok', 'wait' (not enough fuel now, will refuel),
 * 'range' (not even with a full tank from the airfield) or 'dry' (waits at an airfield that has no fuel).
 */
function sortie(ctx: SimContext, side: Side, e: Entity, g: Vec2): 'ok' | 'wait' | 'range' | 'dry' {
  const def = ctx.defs.units.get(e.defId);
  if (!def || e.fuel === undefined || !(def.fuel > 0) || !(def.fuelUse > 0) || !fuelRuleOn(ctx.world.rules)) return 'ok';
  const home = nearestOwn(ctx, side, g, ['airfield']);
  const back = home ? Math.hypot(home.x - g.x, home.y - g.y) : Math.hypot(e.x - g.x, e.y - g.y);
  const keep = Math.max(def.retreatFuel * def.fuel, AIR_HOME_FUEL_MARGIN * back * def.fuelUse) + SUPPORT_LOITER * entityStat(ctx, e, 'speed') * def.fuelUse;
  if (e.fuel - Math.hypot(e.x - g.x, e.y - g.y) * def.fuelUse + EPS >= keep) return 'ok';
  if (!home || def.fuel - back * def.fuelUse + EPS < keep) return 'range';
  const ft = ctx.world.rules.fuel.ammoType;
  const at = nearestOwn(ctx, side, e, ['airfield']);
  if (ft && at && near(e, at, 3) && (at.ammo[ft] ?? 0) <= EPS) return 'dry';
  return 'wait';
}

function execSupport(ctx: SimContext, side: Side, f: Formation, t: Extract<FormationTask, { type: 'support' }>, target: Formation | undefined, movers: Entity[]): void {
  delete f.note;
  const art = movers.filter((e) => e.layer !== 'air' && canShoot(ctx, e) && hasIndirect(ctx, e));
  const air = movers.filter((e) => e.layer === 'air' && canShoot(ctx, e));
  const tc = target ? centreOf(aliveMembers(ctx, target)) : null;
  // 25e: a contact older than CONTACT_MEMORY or left behind (the target moved > SUPPORT_LEASH away from it) is not supported
  const c = target && tc && engaged(ctx, target) && target.contact && near(target.contact, tc, SUPPORT_LEASH) ? target.contact : null;
  if (!c) {
    // no contact: sortie aircraft fly home (a system hold parks them on an airfield); artillery follows behind the target
    for (const e of air) if (e.order?.type === 'move') holdHere(e, true);
    if (!tc) {
      for (const e of art) if (e.order?.type === 'bombard' || e.order?.type === 'move') holdHere(e, true);
      delete f.goal;
      return;
    }
    const fp = followPoint(ctx, side, tc, t.followDist ?? SUPPORT_FOLLOW, centroid(art));
    if (!f.goal || !near(f.goal, fp, ESCORT_SLACK)) { f.goal = fp; delete f.issuedAt; }
    const g = f.goal;
    const r = spread(art.length);
    const need = art.filter((e) => !(e.order?.type === 'move' && near(e.order, g, r)));
    if (!need.length || !canIssue(ctx, f)) return;
    issue(ctx, side, need.map((e) => e.id), { type: 'move', x: g.x, y: g.y, attack: false });
    f.issuedAt = ctx.state.time;
    return;
  }
  if (!f.goal || !near(f.goal, c, SUPPORT_SLACK)) { f.goal = { x: c.x, y: c.y }; delete f.issuedAt; }
  const g = f.goal;
  const needArt = art.filter((e) => !(e.order?.type === 'bombard' && near(e.order, g, EPS)));
  const needAir: Entity[] = [];
  for (const e of air) {
    if (e.order?.type === 'move' && e.order.attack && near(e.order, g, spread(air.length))) continue;
    const ok = sortie(ctx, side, e, g);
    if (ok === 'ok') { needAir.push(e); continue; }
    if (ok === 'range') f.note = NOTE_AIR_RANGE;
    else if (ok === 'dry') f.note ??= NOTE_AIRFIELD_DRY;
    if (e.order?.type === 'move') holdHere(e, true); // an old sortie it can't fly: home
  }
  if ((!needArt.length && !needAir.length) || !canIssue(ctx, f)) return;
  issue(ctx, side, needArt.map((e) => e.id), { type: 'bombard', x: g.x, y: g.y });
  issue(ctx, side, needAir.map((e) => e.id), { type: 'move', x: g.x, y: g.y, attack: true });
  f.issuedAt = ctx.state.time;
}

/** 25e: indirect-fire members bombard (x, y), the others hold where they are. */
function execBombard(ctx: SimContext, side: Side, f: Formation, t: Extract<FormationTask, { type: 'bombard' }>, movers: Entity[]): void {
  const need: EntityId[] = [];
  for (const e of movers) {
    if (e.layer !== 'air' && canShoot(ctx, e) && hasIndirect(ctx, e)) {
      if (!(e.order?.type === 'bombard' && near(e.order, t, EPS))) need.push(e.id);
    } else if (e.order?.type !== 'hold') holdHere(e, true);
  }
  if (!need.length || !canIssue(ctx, f)) return;
  issue(ctx, side, need, { type: 'bombard', x: t.x, y: t.y });
  f.issuedAt = ctx.state.time;
}

/** Trucks of f serve `to`'s current non-truck members (attachTrucks); kept in step with membership. */
function syncTrucks(ctx: SimContext, side: Side, trucks: Entity[], to: Formation | undefined): void {
  if (!trucks.length || ctx.world.rules.logistics.attachments !== true) return;
  const want = to ? aliveMembers(ctx, to).filter((e) => orderableUnit(ctx, e)).map((e) => e.id) : [];
  const key = want.join(',');
  const stale = trucks.filter((t) => (t.attachedTo ?? []).slice().sort((a, b) => a - b).join(',') !== key);
  if (!stale.length) return;
  if (!want.length && stale.every((t) => !t.attachedTo)) return;
  attachTrucksCommand(ctx, { type: 'attachTrucks', side, truckIds: stale.map((t) => t.id), unitIds: want.length ? want : null });
  // 25e: joined / task changed — a far trip for someone else is dropped (the truck rejoins its group now)
  const c = want.length ? centroid(want.map((id) => ctx.state.entities[id])) : null;
  if (c) for (const t of stale) dropFarTrip(ctx, t, c);
}

function execute(ctx: SimContext, side: Side, f: Formation): void {
  const t = f.task;
  if (!t) return;
  const members = aliveMembers(ctx, f);
  const movers = members.filter((e) => orderableUnit(ctx, e) && !busy(e));
  const trucks = members.filter((e) => behaviorOf(ctx, e) === 'supply' && e.carrying === undefined && !ctx.defs.units.get(e.defId)?.bulkOnly);
  const target = t.type === 'escort' || t.type === 'supply' || t.type === 'support' ? findFormation(ctx, side, t.formationId) : undefined;
  syncTrucks(ctx, side, trucks, t.type === 'supply' ? target : f);
  switch (t.type) {
    case 'move': execMove(ctx, side, f, t, movers); return;
    case 'escort': execEscort(ctx, side, f, target, movers); return;
    case 'support': execSupport(ctx, side, f, t, target, movers); return;
    case 'bombard': execBombard(ctx, side, f, t, movers); return;
    case 'supply': return; // only the trucks (above); other members keep their orders
    case 'hold':
      for (const e of movers) if (e.order?.type !== 'hold') holdHere(e, true);
      return;
  }
}

function statusOf(ctx: SimContext, f: Formation): Formation['status'] {
  if (!f.unitIds.length) return 'empty';
  if (engaged(ctx, f)) return 'engaged';
  const t = f.task;
  if (!t) return 'idle';
  // 25e: arrived only while enough of the current members are there (membership changes / members away refuelling count)
  if (t.type === 'move') return f.done && arrivalShare(ctx, f, t) >= ARRIVE_FRACTION - EPS ? 'arrived' : 'moving';
  if (t.type === 'hold') return 'arrived';
  // 25e: escort / support / supply / bombard — "in position" unless a combat member is still driving to its point
  const driving = aliveMembers(ctx, f).some((e) => orderableUnit(ctx, e) && !busy(e) && e.order?.type === 'move' && !e.order.arrived);
  return driving ? 'moving' : 'arrived';
}

// ---------------------------------------------------------------- triggers

function lost(ctx: SimContext, id: EntityId): boolean {
  const e = ctx.state.entities[id];
  if (e) return e.hp <= 0;
  return !ctx.state.embarked?.[id];
}

/** 25e: fuel / ammo share of a member (null = not tracked). */
function supplyShares(ctx: SimContext, e: Entity): { fuel: number | null; ammo: number | null } {
  const def = ctx.defs.units.get(e.defId);
  const fuel = def && fuelRuleOn(ctx.world.rules) && e.fuel !== undefined && def.fuel > 0 ? e.fuel / def.fuel : null;
  let ammo: number | null = null;
  if (!hasInfiniteAmmo(ctx, e) && e.weapons.length) {
    const cap = Math.floor(entityStat(ctx, e, 'ammoCapacity'));
    if (cap > 0) { let n = 0; for (const k in e.ammo) n += e.ammo[k]; ammo = n / cap; }
  }
  return { fuel, ammo };
}

/** 25e: combat members (all members if there are none) — what ready / supplyLow look at. */
function combatMembers(ctx: SimContext, f: Formation): Entity[] {
  const ms = aliveMembers(ctx, f);
  const core = ms.filter((e) => orderableUnit(ctx, e));
  return core.length ? core : ms;
}

function holds(ctx: SimContext, side: Side, t: Trigger): boolean {
  const c = t.when;
  switch (c.type) {
    case 'time': return ctx.state.time >= c.at - EPS;
    case 'arrived': {
      const f = findFormation(ctx, side, c.formationId);
      if (!f || !f.unitIds.length) return false;
      const min = c.minFraction ?? ARRIVE_FRACTION;
      const task = f.task;
      if (c.x !== undefined && c.y !== undefined) {
        // 25e: arrived THERE — not while its move goes elsewhere (another trigger changed the task)
        const p = { x: c.x, y: c.y };
        if (task?.type === 'move' && !near(task, p, arriveRadius(arrivalSet(ctx, f).length))) return false;
        return arrivalShare(ctx, f, p) >= min - EPS;
      }
      if (task?.type === 'hold') return true;
      return task?.type === 'move' && f.done === true && arrivalShare(ctx, f, task) >= min - EPS;
    }
    case 'contact': {
      // 25e: a contact episode that began after the trigger was added (one going on when it was added doesn't count)
      const f = findFormation(ctx, side, c.formationId);
      const since = f?.contactSince ?? f?.contactAt;
      return !!f && since !== undefined && since >= (t.addedAt ?? 0) - EPS;
    }
    case 'losses': {
      const base = t.base ?? [];
      if (!base.length) return false;
      let n = 0;
      for (const id of base) if (lost(ctx, id)) n++;
      return n / base.length >= c.fraction - EPS;
    }
    case 'ready': case 'supplyLow': {
      const f = findFormation(ctx, side, c.formationId);
      const ms = f ? combatMembers(ctx, f) : [];
      if (!ms.length) return false;
      if (c.type === 'ready') {
        return ms.every((e) => {
          if (busy(e)) return false;
          const s = supplyShares(ctx, e);
          return (s.fuel === null || s.fuel >= c.fraction - EPS) && (s.ammo === null || s.ammo >= c.fraction - EPS);
        });
      }
      let fs = 0, fn = 0, as = 0, an = 0;
      for (const e of ms) {
        const s = supplyShares(ctx, e);
        if (s.fuel !== null) { fs += s.fuel; fn++; }
        if (s.ammo !== null) { as += s.ammo; an++; }
      }
      return (fn > 0 && fs / fn < c.fraction - EPS) || (an > 0 && as / an < c.fraction - EPS);
    }
    case 'enemyNear': {
      for (const e of Object.values(ctx.state.entities)) {
        if (e.kind !== 'unit' || e.side === side || e.hp <= 0) continue;
        if (Math.hypot(e.x - c.x, e.y - c.y) > c.radius + EPS) continue;
        if (attackVisible(ctx, side, e)) return true;
      }
      return false;
    }
  }
  return false;
}

// ---------------------------------------------------------------- per tick

/** sim.step (not during a pause): member lists, triggers, tasks, status. No-op unless a formation command was used. */
export function updateFormations(ctx: SimContext): void {
  const st = ctx.state;
  if (!st.formations && !st.triggers) return;
  for (const side of SIDES) {
    const fs = st.formations?.[side] ?? [];
    for (const f of fs) {
      const keep: EntityId[] = [];
      for (const id of f.unitIds) {
        const e = st.entities[id];
        if (e && e.side === side && e.hp > 0 && e.formation === f.id) { keep.push(id); continue; }
        const r = st.embarked?.[id];
        if (r && r.formation === f.id) delete r.formation; // 20a: boarded a transport — left the formation
      }
      if (keep.length !== f.unitIds.length) f.unitIds = keep;
    }
    for (const t of st.triggers?.[side] ?? []) {
      if (t.firedAt !== undefined || !holds(ctx, side, t)) continue;
      t.firedAt = st.time;
      ctx.events.push({ type: 'triggerFired', side, triggerId: t.id });
      for (const step of t.then) {
        const f = findFormation(ctx, side, step.formationId);
        if (f) setTask(ctx, f, step.task);
      }
    }
    for (const f of fs) {
      execute(ctx, side, f);
      const s = statusOf(ctx, f);
      if (s !== f.status) {
        f.status = s;
        ctx.events.push({ type: 'formationStatus', side, formationId: f.id, status: s });
      }
    }
  }
}


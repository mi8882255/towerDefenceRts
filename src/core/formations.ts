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
 *
 * 25f (playtest pt-M, "Фаза 25f"): centre = the members' core (centreOf), support point behind = away from the move goal / contact,
 * bombard guns stay behind their cover (NOTE_BOMBARD_RANGE), parked aircraft rebase to a nearer airfield (rebaseAir), members taken
 * out by editFormation drop its orders (release). Dug-in members are topped up as reserve (logistics.topsUp).
 */
import type { Side } from './schema';
import type { Command, Entity, EntityId, Formation, FormationTask, GameState, SimContext, Trigger, TriggerCondition, Vec2 } from './types';
import { PARK_RADIUS, applyOrderCommand, attackVisible, holdHere } from './orders';
import { attachTrucksCommand, dropFarTrip } from './logistics';
import { bombardReach, canShoot, hasIndirect, weaponHasAmmo } from './combat';
import { entityAbilities, entityStat, fuelRuleOn, hasInfiniteAmmo, weaponAmmoTypes, weaponStat } from './stats';
import { AIR_HOME_FUEL_MARGIN, airParking } from './sustain';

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
/** 25f: the formation centre — the core within this many tiles (at least) of the members' median (centreOf). */
export const CORE_RADIUS_MIN = 12;
/** 25f: bombard — artillery advances no more than this many tiles ahead of its covering ground units (towards the point). */
export const BOMBARD_COVER = 3;
/** 25f: bombard with no covering units in the formation — own ground combat units within this many tiles of the gun cover it. */
export const BOMBARD_COVER_RADIUS = 20;
export const NOTE_BOMBARD_RANGE = 'bombard target out of reach without cover';
/** 25f: a parked formation aircraft rebases to an airfield at least this many tiles nearer to its formation's point. */
export const REBASE_GAIN = 5;

/** 25h: Formation.note reasons — the bombard / support point is seen by no own spotter; bulk-only trucks don't serve a formation;
 *  the support contact point is too close to own troops (rules.artillery.autoTargetClearance) to shell. */
export const NOTE_NO_SPOTTER = 'no spotter sees the target';
export const NOTE_BULK_TRUCKS = 'heavy trucks do not serve formations';
export const NOTE_SUPPORT_CLEAR = 'support point too close to own troops';
/** 25h: a formation aircraft rearming at an airfield that lacks what it needs this many s (nothing received) flies to one that has it. */
export const REARM_REBASE_WAIT = 10;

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

/**
 * 25f (playtest pt-M: a unit taken out with removeIds kept driving the formation's move): members taken out of a formation with a
 * task by editFormation drop the orders it gave them (move / bombard / entrench not dug in yet) — free pace, a hold where they
 * stand (aircraft: a system hold — home to an airfield; retreating / rearming ones get the hold as the order they come back to);
 * its trucks are detached. Holds and dug-in units stay as they are.
 */
function release(ctx: SimContext, side: Side, ids: EntityId[]): void {
  for (const id of ids) {
    const e = ctx.state.entities[id];
    if (!e || e.side !== side || e.hp <= 0 || e.formation !== undefined) continue;
    if (behaviorOf(ctx, e) === 'supply') {
      if (e.attachedTo && ctx.world.rules.logistics.attachments === true) {
        attachTrucksCommand(ctx, { type: 'attachTrucks', side, truckIds: [id], unitIds: null });
      }
      continue;
    }
    if (!orderableUnit(ctx, e)) continue;
    if (e.speedLimit !== undefined) issue(ctx, side, [id], { type: 'speed', limit: null });
    const o = e.order;
    // a hold already stands (an aircraft's system hold goes home); a unit dug in at its spot already stands there too
    const dugIn = (o?.type === 'entrench' || o?.type === 'ambush') && (o.dug || near(e, o, 1.5));
    if (!o || dugIn || !(o.type === 'move' || o.type === 'entrench' || o.type === 'ambush' || o.type === 'bombard')) continue;
    if (busy(e)) e.order = e.layer === 'air' ? { type: 'hold', x: e.x, y: e.y, system: true } : { type: 'hold', x: e.x, y: e.y };
    else holdHere(e, e.layer === 'air');
  }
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
      if (ids && ids.join(',') !== f.unitIds.join(',')) {
        const keep = new Set(ids);
        const gone = f.unitIds.filter((id) => !keep.has(id));
        assignMembers(ctx, side, f, ids);
        if (f.task) release(ctx, side, gone);
      }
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
 * more than CONTACT_MEMORY s of quiet starts a new episode (contactSince). 25h: no point (the shooter is unknown) = time only.
 */
export function noteContact(ctx: SimContext, e: Entity, x?: number, y?: number): void {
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
  if (x !== undefined && y !== undefined) f.contact = { x, y }; // 25h: no point (shooter unknown) — the last one stays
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

/** Internal order (not via applyCommand: no rejection event, no detaching). Builders aren't left recruitable by the move.
 *  25h: returns the refusal reason (null = taken / nothing to order). */
function issue(ctx: SimContext, side: Side, ids: EntityId[], order: OrderSpec): string | null {
  if (!ids.length) return null;
  const why = applyOrderCommand(ctx, { type: 'orderUnits', side, ids, order });
  if (order.type === 'move') {
    for (const id of ids) { const o = ctx.state.entities[id]?.order; if (o?.type === 'move') delete o.crew; }
  }
  return why;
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

function median(vs: number[]): number {
  const a = vs.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Centre of the ground units (all if none are on the ground). 25f (playtest pt-M: reinforcements still on the way dragged the
 * centre back, support artillery drove ~50 tiles back): the "core" — the per-axis median of those units, then the centroid of
 * the ones within max(2·arriveRadius(n), CORE_RADIUS_MIN) of it (none → the median). Stragglers and members away refuelling
 * don't move it.
 */
function centreOf(es: Entity[]): Vec2 | null {
  const ground = es.filter((e) => e.layer !== 'air');
  const set = ground.length ? ground : es;
  if (set.length <= 2) return centroid(set);
  const m = { x: median(set.map((e) => e.x)), y: median(set.map((e) => e.y)) };
  const r = Math.max(2 * arriveRadius(set.length), CORE_RADIUS_MIN);
  return centroid(set.filter((e) => near(e, m, r))) ?? m;
}

/** 25h (item 9): the formation's centre — its core (centreOf) — for UI / tools. Pure: reads only state.entities; null when empty. */
export function formationCentre(state: GameState, f: Formation): Vec2 | null {
  const es: Entity[] = [];
  for (const id of f.unitIds) { const e = state.entities[id]; if (e) es.push(e); }
  return centreOf(es);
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
  const c = centreOf(aliveMembers(ctx, target)); // 25f: the core, not dragged by stragglers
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
function nearestOwn(ctx: SimContext, side: Side, p: Vec2, kinds: string[], ok?: (b: Entity) => boolean): Entity | null {
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b.kind !== 'building' || b.side !== side || b.hp <= 0 || b.buildRemaining > 0 || b.planned) continue;
    const k = ctx.defs.buildings.get(b.defId)?.kind;
    if (!k || !kinds.includes(k) || (ok && !ok(b))) continue;
    const d = Math.hypot(b.x - p.x, b.y - p.y);
    if (d < bd - EPS) { best = b; bd = d; }
  }
  return best;
}

/**
 * 25e: where support artillery waits — `dist` tiles behind the supported formation's centre c. 25f (playtest pt-M: a forward
 * depot ahead of the formation put the point ahead of it): "behind" is away from the enemy — from the target's move goal (while
 * going there), else from its last contact (within 2·SUPPORT_LEASH), to c (straight on past c: never nearer to that point than c); neither (or c is on it) — towards the own
 * HQ nearest to c (not a depot); no HQ — towards the artillery (`from`).
 */
function followPoint(ctx: SimContext, side: Side, target: Formation, c: Vec2, dist: number, from: Vec2 | null): Vec2 {
  const t = target.task;
  const ar = arriveRadius(arrivalSet(ctx, target).length);
  // the goal only while still going there; a contact left far behind says nothing about where the enemy is now
  const goal = t?.type === 'move' && !target.done ? { x: t.x, y: t.y } : null;
  // 25h (playtest Q: a 345 s old contact flipped the follow point): only a contact within CONTACT_MEMORY s
  const fresh = target.contactAt !== undefined && ctx.state.time - target.contactAt <= CONTACT_MEMORY + EPS;
  const hit = fresh && target.contact && near(target.contact, c, 2 * SUPPORT_LEASH) ? target.contact : null;
  let dx = 0, dy = 0, away = false;
  for (const p of [goal, hit]) {
    if (!p || near(p, c, ar)) continue;
    dx = c.x - p.x; dy = c.y - p.y; away = true;
    break;
  }
  if (!away) {
    const home = nearestOwn(ctx, side, c, ['hq']);
    if (home) { dx = home.x - c.x; dy = home.y - c.y; }
    if (Math.hypot(dx, dy) < 1 && from) { dx = from.x - c.x; dy = from.y - c.y; }
  }
  const len = Math.hypot(dx, dy);
  if (len < 1) return { x: c.x, y: c.y };
  const k = (away ? dist : Math.min(dist, len)) / len;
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

/**
 * 25f (playtest pt-M: formation aircraft never moved to a newly built airfield nearer the front): a formation aircraft parked on
 * a system hold (orders.updateHold parks it on the airfield at its hold spot) moves its hold to the own finished airfield with fuel
 * nearest to `ref` (the formation's point) when that one is at least REBASE_GAIN tiles nearer to ref than its airfield, or its
 * airfield is dry — if it can fly there keeping its retreat fuel. Rearming ones wait until they're done.
 */
function rebaseAir(ctx: SimContext, side: Side, air: Entity[], ref: Vec2 | null): void {
  if (!ref) return;
  const ft = ctx.world.rules.fuel.ammoType;
  const fuelled = (b: Entity): boolean => !ft || (b.ammo[ft] ?? 0) > EPS;
  let best: Entity | null | undefined;
  for (const e of air) {
    const o = e.order;
    if (o?.type !== 'hold' || !o.system || busy(e) || e.layer !== 'air' || e.fuel === undefined) continue;
    const def = ctx.defs.units.get(e.defId);
    if (!def || !airParking(ctx, def)) continue;
    const cur = nearestOwn(ctx, side, o, ['airfield']);
    if (!cur || !near(cur, o, PARK_RADIUS)) continue; // not parking: updateHold sends it home first
    if (best === undefined) best = nearestOwn(ctx, side, ref, ['airfield'], fuelled);
    if (!best || best === cur) continue;
    const gain = Math.hypot(cur.x - ref.x, cur.y - ref.y) - Math.hypot(best.x - ref.x, best.y - ref.y);
    if (gain < REBASE_GAIN - EPS && fuelled(cur)) continue;
    if (e.fuel - Math.hypot(best.x - e.x, best.y - e.y) * def.fuelUse < def.retreatFuel * def.fuel - EPS) continue;
    o.x = best.x;
    o.y = best.y;
  }
}

/**
 * 25e: support — artillery shells the supported formation's contact point (within reach), aircraft sortie there; no contact:
 * aircraft go home, artillery follows behind the target. 25h (playtests O / Q / N): the shelled point keeps
 * rules.artillery.autoTargetClearance from own troops (clearPoint; none clear → no shelling, NOTE_SUPPORT_CLEAR); the guns obey
 * the 25f cover rule against the supported formation's front (planGuns); dry guns / guns on a give-up hold are left to sustain;
 * a refused bombard because nobody sees the point is noted (NOTE_NO_SPOTTER).
 */
function execSupport(ctx: SimContext, side: Side, f: Formation, t: Extract<FormationTask, { type: 'support' }>, target: Formation | undefined, movers: Entity[]): void {
  const prev = f.note;
  delete f.note;
  const guns = movers.filter((e) => isGun(ctx, e) && !dryGun(ctx, e)); // 25h: a dry gun goes to rearm (sustain)
  const air = movers.filter((e) => e.layer === 'air' && canShoot(ctx, e));
  const tms = target ? aliveMembers(ctx, target) : [];
  const tc = target ? centreOf(tms) : null;
  // 25e: a contact older than CONTACT_MEMORY or left behind (the target moved > SUPPORT_LEASH away from it) is not supported
  const c = target && tc && engaged(ctx, target) && target.contact && near(target.contact, tc, SUPPORT_LEASH) ? target.contact : null;
  rebaseAir(ctx, side, air, c ?? tc); // 25f
  // 25h: where the guns may fire (clearance only for guns whose shells hurt own troops — combat.ts weaponCtx.clear)
  const ff = guns.some((e) => e.weapons.some((ws) => { const w = ctx.defs.weapons.get(ws.weaponId); return w?.indirect === true && w.friendlyFire === true; }));
  const ap = c && tc ? (ff ? clearPoint(ctx, side, c, tc) : c) : null;
  if (c && !ap && guns.length) f.note = NOTE_SUPPORT_CLEAR;
  let fire: EntityId[] = [];
  let moves: { e: Entity; p: Vec2 }[] = [];
  let holds: Entity[] = [];
  if (ap) {
    if (!f.goal || !near(f.goal, ap, SUPPORT_SLACK)) { f.goal = { x: ap.x, y: ap.y }; delete f.issuedAt; }
    const cover = [...tms, ...aliveMembers(ctx, f)].filter((e) => coverUnit(ctx, e) && !busy(e));
    const plan = planGuns(ctx, side, f.goal, guns, cover, tc, coreRadius(tms));
    ({ fire, moves, holds } = plan);
    if (plan.short && !plan.firing) f.note ??= NOTE_BOMBARD_RANGE;
  } else if (tc) {
    // no contact (or no clear point): artillery follows behind the target
    const fp = followPoint(ctx, side, target!, tc, t.followDist ?? SUPPORT_FOLLOW, centroid(guns));
    if (!f.goal || !near(f.goal, fp, ESCORT_SLACK)) { f.goal = fp; delete f.issuedAt; }
    const g = f.goal;
    const r = spread(guns.length);
    for (const e of guns) if (!giveUpHold(e) && !(e.order?.type === 'move' && near(e.order, g, r))) moves.push({ e, p: g });
  } else {
    for (const e of guns) if (e.order?.type === 'bombard' || e.order?.type === 'move') holds.push(e);
    delete f.goal;
  }
  const needAir: Entity[] = [];
  if (c) {
    for (const e of air) {
      if (e.order?.type === 'move' && e.order.attack && near(e.order, c, spread(air.length) + SUPPORT_SLACK)) continue;
      const ok = sortie(ctx, side, e, c);
      if (ok === 'ok') { needAir.push(e); continue; }
      if (ok === 'range') f.note = NOTE_AIR_RANGE;
      else if (ok === 'dry') f.note ??= NOTE_AIRFIELD_DRY;
      if (e.order?.type === 'move') holdHere(e, true); // an old sortie it can't fly: home
    }
  } else {
    // no contact: sortie aircraft fly home (a system hold parks them on an airfield)
    for (const e of air) if (e.order?.type === 'move') holdHere(e, true);
  }
  for (const e of holds) holdHere(e, true);
  if ((!fire.length && !moves.length && !needAir.length) || !canIssue(ctx, f)) {
    if (prev === NOTE_NO_SPOTTER && fire.length) f.note = prev; // 25h: still refused, retried every ISSUE_GAP
    return;
  }
  if (fire.length && issue(ctx, side, fire, { type: 'bombard', x: f.goal!.x, y: f.goal!.y }) === NOTE_NO_SPOTTER) f.note = NOTE_NO_SPOTTER;
  for (const m of moves) issue(ctx, side, [m.e.id], { type: 'move', x: m.p.x, y: m.p.y, attack: false });
  if (c && needAir.length) issue(ctx, side, needAir.map((e) => e.id), { type: 'move', x: c.x, y: c.y, attack: true });
  f.issuedAt = ctx.state.time;
}

/** 25f: own ground combat units that are not artillery (not trucks / engineers) — what covers a gun. */
function coverUnit(ctx: SimContext, e: Entity): boolean {
  return e.kind === 'unit' && e.hp > 0 && e.layer !== 'air' && orderableUnit(ctx, e) && canShoot(ctx, e) && !hasIndirect(ctx, e);
}

/** A ground member with an indirect-fire weapon. */
function isGun(ctx: SimContext, e: Entity): boolean {
  return e.layer !== 'air' && canShoot(ctx, e) && hasIndirect(ctx, e);
}

/** 25h (playtests Q / P: empty howitzers were re-ordered to bombard every second and never rearmed): no indirect rounds left. */
function dryGun(ctx: SimContext, e: Entity): boolean {
  return !e.weapons.some((ws) => ctx.defs.weapons.get(ws.weaponId)?.indirect === true && weaponHasAmmo(ctx, e, ws.weaponId));
}

/** 25h: a give-up hold (sustain: a system hold with the retreat reason kept) — sustain retries the resupply from there (retryGiveUp);
 *  the formation doesn't move it off (it may still fire from where it stands). */
function giveUpHold(e: Entity): boolean {
  const o = e.order;
  return o?.type === 'hold' && o.system === true && e.retreatReason !== undefined && e.retreatReason !== 'order';
}

/** 25h: dug in (entrenched behaviour / a finished entrench / ambush order) — as combat.ts dugIn. */
function dugInUnit(u: Entity): boolean {
  const o = u.order;
  return u.state === 'entrenched' || ((o?.type === 'entrench' || o?.type === 'ambush') && o.dug === true);
}

/** 25h: an own living ground entity (not a plan) within r of p — combat.ts ownNear for a point (dug-in units skipped per clearanceIgnoresDugIn). */
function ownNearPoint(ctx: SimContext, side: Side, p: Vec2, r: number): boolean {
  const ignoreDug = ctx.world.rules.artillery.clearanceIgnoresDugIn;
  for (const v of Object.values(ctx.state.entities)) {
    if (v.side !== side || v.hp <= 0 || v.planned || v.layer === 'air') continue;
    if (v.kind === 'unit' && ignoreDug && dugInUnit(v)) continue;
    const bd = v.kind === 'building' ? ctx.defs.buildings.get(v.defId) : undefined;
    const pad = v.kind === 'unit' ? 0 : bd ? Math.max(bd.w, bd.h) / 2 : 0.5;
    if (Math.hypot(v.x - p.x, v.y - p.y) <= r + pad + EPS) return true;
  }
  return false;
}

/**
 * 25h (playtest O: support artillery shelled its own formation — 83 own hits): the point support artillery fires at keeps
 * rules.artillery.autoTargetClearance from own troops: the contact point c, else c pushed further from the supported formation's
 * centre (beyond the enemy shooter) by whole tiles up to clearance + 2; nothing clear → null (no shelling). Clearance 0 = c.
 * Scatter can still hit own units — friendly fire stays.
 */
function clearPoint(ctx: SimContext, side: Side, c: Vec2, from: Vec2): Vec2 | null {
  const r = ctx.world.rules.artillery.autoTargetClearance;
  if (!(r > 0)) return c;
  const dx = c.x - from.x, dy = c.y - from.y;
  const len = Math.hypot(dx, dy);
  const steps = len > EPS ? Math.ceil(r) + 2 : 0;
  for (let k = 0; k <= steps; k++) {
    const p = k === 0 ? c : {
      x: Math.min(ctx.grid.width - 0.5, Math.max(0.5, c.x + (dx / len) * k)),
      y: Math.min(ctx.grid.height - 0.5, Math.max(0.5, c.y + (dy / len) * k)),
    };
    if (!ownNearPoint(ctx, side, p, r)) return { x: p.x, y: p.y };
  }
  return null;
}

/** 25f: longest indirect reach of e (and that weapon's minRange), or null. */
function indirectReach(ctx: SimContext, e: Entity): { range: number; min: number } | null {
  let best: { range: number; min: number } | null = null;
  for (const ws of e.weapons) {
    const w = ctx.defs.weapons.get(ws.weaponId);
    if (w?.indirect !== true) continue;
    const range = weaponStat(ctx, e, ws.weaponId, 'range');
    if (!best || range > best.range) best = { range, min: w.minRange };
  }
  return best;
}

/** 25h: the radius of a group's core (centreOf). */
function coreRadius(es: Entity[]): number {
  const ground = es.filter((e) => e.layer !== 'air');
  return Math.max(2 * arriveRadius((ground.length ? ground : es).length), CORE_RADIUS_MIN);
}

interface GunPlan {
  /** to get the bombard order (in reach, or allowed to drive into reach) */
  fire: EntityId[];
  moves: { e: Entity; p: Vec2 }[];
  holds: Entity[];
  /** guns that fire / will fire (ordered now or already) */
  firing: number;
  /** some gun can't reach T without leaving its cover */
  short: boolean;
}

/**
 * 25f / 25h: what each gun does to shell T. A gun advances only as far as its range needs and no nearer to T than BOMBARD_COVER tiles
 * ahead of the front of its cover (the cover unit nearest T); a gun that can't reach T so waits at the furthest allowed spot on the
 * line to T. `cover` = the covering units (bombard: the formation's own; support: the supported formation's + own); none → own
 * cover units within BOMBARD_COVER_RADIUS of the gun. 25h (playtests N / P / O / Q: reinforcement guns stood at the base forever):
 * with no cover in the formation, a gun away from the core (`core`, `coreR`) that is nearer T drives to the core first; a gun with
 * no cover at all near it drives up behind the own cover unit nearest T (if that one is nearer T), else holds. A gun on a give-up
 * hold only fires from where it stands.
 */
function planGuns(ctx: SimContext, side: Side, T: Vec2, guns: Entity[], cover: Entity[], core: Vec2 | null, coreR: number): GunPlan {
  const plan: GunPlan = { fire: [], moves: [], holds: [], firing: 0, short: false };
  const dT = (u: Vec2): number => Math.hypot(u.x - T.x, u.y - T.y);
  const front = (es: Entity[]): number => es.reduce((m, e) => Math.min(m, dT(e)), Infinity);
  const clamp = (x: number, y: number): Vec2 => ({
    x: Math.min(ctx.grid.width - 0.5, Math.max(0.5, x)), y: Math.min(ctx.grid.height - 0.5, Math.max(0.5, y)),
  });
  const coverFront = front(cover);
  let all: Entity[] | null = null;
  const moveTo = (e: Entity, p: Vec2, slack: number): void => {
    if (!(e.order?.type === 'move' && near(e.order, p, slack))) plan.moves.push({ e, p });
  };
  for (const e of guns) {
    const firing = e.order?.type === 'bombard' && near(e.order, T, EPS);
    if (bombardReach(ctx, e, T.x, T.y)) { plan.firing++; if (!firing) plan.fire.push(e.id); continue; }
    if (giveUpHold(e)) continue;
    const reach = indirectReach(ctx, e);
    const d = dT(e);
    if (!cover.length && core && !near(e, core, coreR) && dT(core) < d - EPS) { moveTo(e, core, ESCORT_SLACK); continue; }
    let fr = coverFront;
    if (!cover.length) {
      all ??= Object.values(ctx.state.entities).filter((u) => u.side === side && coverUnit(ctx, u));
      fr = front(all.filter((u) => near(u, e, BOMBARD_COVER_RADIUS)));
      if (!Number.isFinite(fr)) {
        plan.short = true;
        let F: Entity | null = null;
        for (const u of all) if (!F || dT(u) < dT(F) - EPS) F = u;
        const fd = F ? Math.hypot(e.x - F.x, e.y - F.y) : 0;
        if (F && fd > EPS && dT(F) < d - BOMBARD_COVER - EPS) {
          const k = Math.min(BOMBARD_COVER, fd) / fd;
          moveTo(e, clamp(F.x + (e.x - F.x) * k, F.y + (e.y - F.y) * k), ESCORT_SLACK);
        } else if (e.order?.type !== 'hold') plan.holds.push(e);
        continue;
      }
    }
    const limit = Math.max(0, fr - BOMBARD_COVER); // the nearest it may stand to the point
    const stand = reach ? Math.max(reach.min + 0.5, reach.range - 1) : 0; // where the bombard order would drive it to
    if (reach && stand >= limit - EPS) { plan.firing++; if (!firing) plan.fire.push(e.id); continue; }
    plan.short = true;
    if (d <= EPS || Math.abs(d - limit) <= 1.5) { if (e.order?.type !== 'hold') plan.holds.push(e); continue; }
    moveTo(e, clamp(T.x + ((e.x - T.x) / d) * limit, T.y + ((e.y - T.y) / d) * limit), 1.5);
  }
  return plan;
}

/**
 * 25e: indirect-fire members bombard (x, y), the others hold where they are. 25f (playtest pt-M: all three howitzers drove past
 * the tank line to get in range and were lost): the cover rule (planGuns) against the formation's ground combat non-artillery
 * members. 25h: NOTE_BOMBARD_RANGE only when no gun of the formation can fire; dry guns / give-up holds are left to sustain;
 * NOTE_NO_SPOTTER when the bombard is refused because nobody sees the point.
 */
function execBombard(ctx: SimContext, side: Side, f: Formation, t: Extract<FormationTask, { type: 'bombard' }>, movers: Entity[]): void {
  const prev = f.note;
  delete f.note;
  const T = { x: t.x, y: t.y };
  const ms = aliveMembers(ctx, f);
  const own = ms.filter((e) => coverUnit(ctx, e) && !busy(e));
  const guns: Entity[] = [];
  const holds: Entity[] = [];
  for (const e of movers) {
    if (isGun(ctx, e)) { if (!dryGun(ctx, e)) guns.push(e); continue; }
    if (e.order?.type !== 'hold') holds.push(e);
  }
  const plan = planGuns(ctx, side, T, guns, own, centreOf(ms), coreRadius(ms));
  if (plan.short && !plan.firing) f.note = NOTE_BOMBARD_RANGE;
  for (const e of [...holds, ...plan.holds]) holdHere(e, true);
  rebaseAir(ctx, side, movers, T); // 25f
  if ((!plan.fire.length && !plan.moves.length) || !canIssue(ctx, f)) {
    if (prev === NOTE_NO_SPOTTER && plan.fire.length) f.note = prev;
    return;
  }
  if (issue(ctx, side, plan.fire, { type: 'bombard', x: t.x, y: t.y }) === NOTE_NO_SPOTTER) f.note = NOTE_NO_SPOTTER;
  for (const m of plan.moves) issue(ctx, side, [m.e.id], { type: 'move', x: m.p.x, y: m.p.y, attack: false });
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
  const c = want.length ? centreOf(want.map((id) => ctx.state.entities[id])) : null; // 25f: the group's core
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
  rebaseRearming(ctx, side, members); // 25h
  switch (t.type) {
    case 'move': execMove(ctx, side, f, t, movers); break;
    case 'escort': execEscort(ctx, side, f, target, movers); break;
    case 'support': execSupport(ctx, side, f, t, target, movers); break;
    case 'bombard': execBombard(ctx, side, f, t, movers); break;
    case 'supply': break; // only the trucks (above); other members keep their orders
    case 'hold': {
      // 25h (playtest Q: a plane circled under a hold task): an aircraft on a player hold goes onto a system hold (home, parks)
      for (const e of movers) if (e.order?.type !== 'hold' || (e.layer === 'air' && !e.order.system)) holdHere(e, true);
      const ground = members.filter((e) => e.layer !== 'air');
      if (ground.length) rebaseAir(ctx, side, movers, centreOf(ground)); // 25f
      break;
    }
  }
  // 25h (playtest P: heavy trucks put in a supply formation sat idle with no reason shown): bulk-only trucks don't serve formations
  const bulk = members.some((e) => behaviorOf(ctx, e) === 'supply' && ctx.defs.units.get(e.defId)?.bulkOnly === true);
  if (bulk) f.note ??= NOTE_BULK_TRUCKS;
  else if (f.note === NOTE_BULK_TRUCKS) delete f.note;
}

/** 25h: what aircraft e still needs to fill up — fuel / rounds (below the resume levels of rules.retreat). */
function airNeeds(ctx: SimContext, e: Entity): { fuel: boolean; ammo: string[] | null } {
  const def = ctx.defs.units.get(e.defId);
  const rr = ctx.world.rules.retreat;
  const fuel = !!def && fuelRuleOn(ctx.world.rules) && e.fuel !== undefined && def.fuel > 0 &&
    e.fuel < (rr.resumeFuelFraction ?? rr.resumeFraction) * def.fuel - EPS;
  let ammo: string[] | null = null;
  if (!hasInfiniteAmmo(ctx, e) && e.weapons.length) {
    const cap = Math.floor(entityStat(ctx, e, 'ammoCapacity'));
    let n = 0;
    for (const k in e.ammo) n += e.ammo[k];
    if (cap > 0 && n < rr.resumeFraction * cap - EPS) {
      const types = new Set<string>();
      for (const ws of e.weapons) for (const a of weaponAmmoTypes(ctx, e, ws.weaponId)) types.add(a);
      ammo = [...types];
    }
  }
  return { fuel, ammo };
}

/**
 * 25h (playtests Q / N: formation aircraft waited for good at a dry airfield while another had stock): a member aircraft rearming at
 * an airfield that has none of what it needs (fuel / its rounds) and that got nothing for REARM_REBASE_WAIT s flies to the nearest
 * own finished airfield that has all of it — if it reaches it on its fuel (AIR_HOME_FUEL_MARGIN). Like sustain's ground rebase
 * of a unit short of fuel: back to 'retreating' towards the new base.
 */
function rebaseRearming(ctx: SimContext, side: Side, members: Entity[]): void {
  const ft = ctx.world.rules.fuel.ammoType;
  for (const e of members) {
    if (e.layer !== 'air' || e.state !== 'rearming' || e.rearmAtId == null || (e.rearmIdle ?? 0) + EPS < REARM_REBASE_WAIT) continue;
    const cur = ctx.state.entities[e.rearmAtId];
    if (!cur || ctx.defs.buildings.get(cur.defId)?.kind !== 'airfield') continue;
    const need = airNeeds(ctx, e);
    const has = (b: Entity): { fuel: boolean; ammo: boolean } => ({
      fuel: !need.fuel || !ft || (b.ammo[ft] ?? 0) > EPS,
      ammo: !need.ammo || need.ammo.some((a) => (b.ammo[a] ?? 0) > EPS),
    });
    const h = has(cur);
    if (h.fuel && h.ammo) continue; // it has what it needs (or will hand it over)
    const best = nearestOwn(ctx, side, e, ['airfield'], (b) => b !== cur && has(b).fuel && has(b).ammo);
    if (!best) continue;
    const def = ctx.defs.units.get(e.defId);
    if (def && e.fuel !== undefined && def.fuelUse > 0 &&
      e.fuel + EPS < AIR_HOME_FUEL_MARGIN * Math.hypot(best.x - e.x, best.y - e.y) * def.fuelUse) continue;
    e.state = 'retreating';
    e.rearmAtId = best.id;
    delete e.rearmIdle;
    delete e.path;
    e.pathIndex = 0;
    delete e.pathVersion;
    delete e.repathAt;
    e.goalId = null;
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
  // 25h (playtest Q: a bombard on an unseen point showed 'arrived' while nothing fired): refused, nobody sees the point
  if ((t.type === 'bombard' || t.type === 'support') && f.note === NOTE_NO_SPOTTER) return 'moving';
  // 25e: escort / support / supply / bombard — "in position" unless a combat member is still driving to its point
  const driving = aliveMembers(ctx, f).some((e) => orderableUnit(ctx, e) && !busy(e) && e.order?.type === 'move' && !e.order.arrived);
  return driving ? 'moving' : 'arrived';
}

// ---------------------------------------------------------------- triggers

/** 25g: a `losses` trigger counts everyone who was in the formation since it was added — members that joined later too. */
function growBase(ctx: SimContext, side: Side, t: Trigger, formationId: number): void {
  const f = findFormation(ctx, side, formationId);
  if (!f) return;
  const base = t.base ?? (t.base = []);
  for (const id of f.unitIds) if (!base.includes(id)) base.push(id);
}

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
    // 25g: who set each formation's task this tick — a later trigger giving it another task is reported (overrides)
    const setBy = new Map<number, { trigger: number; task: string }>();
    for (const t of st.triggers?.[side] ?? []) {
      if (t.firedAt !== undefined) continue;
      if (t.when.type === 'losses') growBase(ctx, side, t, t.when.formationId);
      if (!holds(ctx, side, t)) continue;
      t.firedAt = st.time;
      const overrides: number[] = [];
      for (const step of t.then) {
        const key = JSON.stringify(step.task ?? null);
        const prev = setBy.get(step.formationId);
        if (prev && prev.trigger !== t.id && prev.task !== key && !overrides.includes(prev.trigger)) overrides.push(prev.trigger);
        setBy.set(step.formationId, { trigger: t.id, task: key });
      }
      ctx.events.push(overrides.length ? { type: 'triggerFired', side, triggerId: t.id, overrides } : { type: 'triggerFired', side, triggerId: t.id });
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


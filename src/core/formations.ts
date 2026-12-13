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
 */
import type { Side } from './schema';
import type { Command, Entity, EntityId, Formation, FormationTask, SimContext, Trigger, TriggerCondition, Vec2 } from './types';
import { applyOrderCommand, attackVisible, holdHere } from './orders';
import { attachTrucksCommand } from './logistics';
import { canShoot, hasIndirect } from './combat';
import { entityAbilities, entityStat } from './stats';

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

type FCmd = Extract<Command, { type: 'createFormation' | 'editFormation' | 'disbandFormation' | 'setFormationTask' | 'addTrigger' | 'removeTrigger' }>;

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
      return { type: o.type, formationId: o.formationId as number };
    }
    case 'hold': return { type: 'hold' };
  }
  return undefined;
}

function normCondition(ctx: SimContext, side: Side, c: unknown): TriggerCondition | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const o = c as Record<string, unknown>;
  switch (o.type) {
    case 'arrived': case 'contact':
      return findFormation(ctx, side, o.formationId) ? { type: o.type, formationId: o.formationId as number } : undefined;
    case 'losses': {
      if (!findFormation(ctx, side, o.formationId)) return undefined;
      if (typeof o.fraction !== 'number' || !Number.isFinite(o.fraction) || o.fraction <= 0 || o.fraction > 1) return undefined;
      return { type: 'losses', formationId: o.formationId as number, fraction: o.fraction };
    }
    case 'time':
      return typeof o.at === 'number' && Number.isFinite(o.at) && o.at >= 0 ? { type: 'time', at: o.at } : undefined;
    case 'enemyNear': {
      if (!inMap(ctx, o.x, o.y)) return undefined;
      if (typeof o.radius !== 'number' || !Number.isFinite(o.radius) || o.radius <= 0 || o.radius > TRIGGER_RADIUS_MAX) return undefined;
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
        ids = memberIds(ctx, side, cmd.unitIds);
        if (!ids.length && Array.isArray(cmd.unitIds) && cmd.unitIds.length) return 'no units for formation';
        if (!Array.isArray(cmd.unitIds)) return 'no units for formation';
      }
      if (name) f.name = name;
      if (ids) assignMembers(ctx, side, f, ids);
      return null;
    }
    case 'disbandFormation': {
      const fs = ctx.state.formations?.[side];
      const f = findFormation(ctx, side, cmd.formationId);
      if (!fs || !f) return 'unknown formation';
      for (const id of f.unitIds) { const e = ctx.state.entities[id]; if (e?.formation === f.id) delete e.formation; }
      fs.splice(fs.indexOf(f), 1);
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
      if (ts.length >= rules.maxTriggers) return 'too many triggers';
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
  }
  return 'unknown command';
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

/** Combat hook: member e fired at / was hit from (x, y) — the formation's contact (time and point). */
export function noteContact(ctx: SimContext, e: Entity, x: number, y: number): void {
  if (e.formation === undefined) return;
  const f = findFormation(ctx, e.side, e.formation);
  if (!f) return;
  f.contactAt = ctx.state.time;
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

/** All members of a move leg are there: ground members (air only if there are none) at the point / arrived / blocked. */
function arrivedAll(ctx: SimContext, movers: Entity[], p: Vec2, r: number): boolean {
  const ground = movers.filter((e) => e.layer !== 'air');
  const check = ground.length ? ground : movers;
  if (!check.length) return false;
  return check.every((e) => {
    if (near(e, p, Math.max(3, r - 2))) return true;
    const o = e.order;
    if (o?.type !== 'move' || !near(o, p, r)) return false;
    return o.arrived || (e.state === 'idle' && !e.path && e.pathVersion !== undefined);
  });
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
    const need = movers.filter((e) => !(e.order?.type === 'move' && e.order.attack === attack && near(e.order, p, r)));
    const ground = movers.filter((e) => e.layer !== 'air');
    const slow = ground.reduce((m, e) => Math.min(m, entityStat(ctx, e, 'speed')), Infinity);
    const unmatched = ground.length >= 2 && ground.some((e) => e.speedLimit === undefined || Math.abs(e.speedLimit - slow) > 1e-6);
    if ((need.length || unmatched) && canIssue(ctx, f)) {
      if (ground.length >= 2) issue(ctx, side, ground.map((e) => e.id), { type: 'matchSpeed' });
      issue(ctx, side, need.map((e) => e.id), { type: 'move', x: p.x, y: p.y, attack });
      f.issuedAt = ctx.state.time;
      return;
    }
    if (need.length || !arrivedAll(ctx, movers, p, r)) return;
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
    } else if (!(o && (o.type === 'move' || o.type === 'hold' || o.type === 'entrench') && near(o, goal, r))) toMove.push(e.id);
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

function execSupport(ctx: SimContext, side: Side, f: Formation, target: Formation | undefined, movers: Entity[]): void {
  const art = movers.filter((e) => e.layer !== 'air' && canShoot(ctx, e) && hasIndirect(ctx, e));
  const air = movers.filter((e) => e.layer === 'air' && canShoot(ctx, e));
  if (!target || !engaged(ctx, target) || !target.contact) {
    // no contact (any more): bombarding artillery stands, sortie aircraft fly home (a system hold parks them on an airfield)
    if (!f.goal) return;
    for (const e of [...art, ...air]) if (e.order?.type === 'bombard' || e.order?.type === 'move') holdHere(e, true);
    delete f.goal;
    return;
  }
  const c = target.contact;
  if (!f.goal || !near(f.goal, c, SUPPORT_SLACK)) { f.goal = { x: c.x, y: c.y }; delete f.issuedAt; }
  const g = f.goal;
  const needArt = art.filter((e) => !(e.order?.type === 'bombard' && near(e.order, g, EPS)));
  const needAir = air.filter((e) => !(e.order?.type === 'move' && e.order.attack && near(e.order, g, spread(air.length))));
  if ((!needArt.length && !needAir.length) || !canIssue(ctx, f)) return;
  issue(ctx, side, needArt.map((e) => e.id), { type: 'bombard', x: g.x, y: g.y });
  issue(ctx, side, needAir.map((e) => e.id), { type: 'move', x: g.x, y: g.y, attack: true });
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
    case 'support': execSupport(ctx, side, f, target, movers); return;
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
  if (t.type === 'move') return f.done ? 'arrived' : 'moving';
  return t.type === 'hold' ? 'arrived' : 'moving';
}

// ---------------------------------------------------------------- triggers

function lost(ctx: SimContext, id: EntityId): boolean {
  const e = ctx.state.entities[id];
  if (e) return e.hp <= 0;
  return !ctx.state.embarked?.[id];
}

function holds(ctx: SimContext, side: Side, t: Trigger): boolean {
  const c = t.when;
  switch (c.type) {
    case 'time': return ctx.state.time >= c.at - EPS;
    case 'arrived': {
      const f = findFormation(ctx, side, c.formationId);
      return !!f && f.unitIds.length > 0 && ((f.task?.type === 'move' && f.done === true) || f.task?.type === 'hold');
    }
    case 'contact': {
      const f = findFormation(ctx, side, c.formationId);
      return !!f && f.contactAt !== undefined && f.contactAt >= (t.addedAt ?? 0) - EPS;
    }
    case 'losses': {
      const base = t.base ?? [];
      if (!base.length) return false;
      let n = 0;
      for (const id of base) if (lost(ctx, id)) n++;
      return n / base.length >= c.fraction - EPS;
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


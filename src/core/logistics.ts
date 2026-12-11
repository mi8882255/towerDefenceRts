/**
 * Logistics: ammo production at factories, supply trucks, delivery (ARCHITECTURE.md "Логистика").
 *
 * Factories (completed) produce `productionRate` rounds/s into their own storage (entity.ammo, capped
 * by the `storage` stat over all types), paying `ammo.cost` per round: the pinned `producing` type, or
 * (null / undefined, phase 9a) automatically every `produces` type, each round to the largest deficit.
 * Each factory keeps `truckCount` trucks (`truckUnit`) alive; a lost truck is rebuilt after
 * `truckRebuildTime`. A factory's `trucks` is undefined until its first trucks were spawned.
 *
 * Truck state machine (supply units only, moved here via moveAlongPath; cargo = entity.ammo):
 *   idle       — waiting; every DISPATCH_INTERVAL looks for a job (consumer, then depot push)
 *   loading    — driving to a depot (goalId) to load for deliverToId
 *   delivering — driving to deliverToId (consumer or, for surplus pushes, a depot)
 *   unloading  — UNLOAD_TIME s next to deliverToId (timer in repathAt), then hands ammo over
 *   returning  — driving home; leftover cargo goes back into factory storage on arrival
 *
 * Consumers (ARCHITECTURE.md "Фаза 6"): with rules.construction.materials, structures also take
 * construction / repair materials (the materialsAmmoType) into entity.materials. Dispatch priority:
 * construction materials > repair materials > ammo, then distance. Ammo: one truck per consumer at a
 * time (`claimed`). Materials: several trucks in parallel, as long as delivered + in transit
 * (derived from the trucks' deliverToId and cargo, see materialsInTransit) is short of the need.
 * Fuel (phase 8, rules.fuel): units with entity.fuel take the fuel ammo type into entity.fuel, like
 * ammo (tier 0, one truck per consumer); the scarcer of ammo / fuel (as a fraction) is served first.
 * Airfields with storage take factory surplus pushes like depots (isStore) but are never a loading source.
 *
 * Safety (rules.logistics): road/ground trucks only serve consumers within `maxServiceDistance`
 * path tiles of a supply source (home factory or own depot); units outside the side's build zones
 * must be within that distance too. A route (from the truck, sampled along the path) that crosses
 * a danger spot (GameState.danger: where own supply units were hit, `dangerMemory` s) or the weapon
 * range of a visible enemy tower / entrenched unit (danger.ts) is refused: the truck tries the next
 * consumer or waits at home and retries every DISPATCH_INTERVAL. A delivering / loading truck whose
 * remaining route becomes dangerous turns back home.
 * Phase 12: a consumer whose route was refused / abandoned for danger gets entity.supplyBlocked (UI);
 * cleared when a truck is sent or it no longer needs one. Units in reserve (hold, arrived move, guard,
 * ordered resupply) are served below full, not only at the threshold. Auto production gives the base
 * share only to the types the side uses (usedTypes) and makes nothing nobody uses or requests.
 *
 * 13d: an airfield takes surplus only in its aircraft's ammo types + fuel (storeTypes); a consumer kept from
 * supply by danger for SUPPLY_BLOCK_MAX s (supplyBlockedSince) is served anyway; marks inside the own base
 * don't block short routes (danger.ts).
 *
 * Phase 17: any completed building with truckUnit keeps truckCount + extraTrucks (addTruck) trucks — a depot home is
 * a loading source like any depot (no surplus pushes from it); depot stockTarget scales its stock share / store room;
 * a store needing materials for itself (timed upgrade / repair) takes them into entity.materials.
 *
 * All bookkeeping lives on entities (deliverToId, goalId, repathAt, path, pathVersion): no
 * module-level state, so saves are exact.
 */
import type { Side } from './schema';
import type { Entity, EntityId, SimContext, Vec2 } from './types';
import { findPath, nearestRoadTile } from './pathfinding';
import { distTo } from './combat';
import { moveAlongPath } from './movement';
import { spawnUnit } from './economy';
import { entityStat, entityWeapons, fuelRuleOn, hasInfiniteAmmo, weaponAmmoTypes } from './stats';
import { isEngineer, materialsNeed, materialsType } from './construction';
import { type DangerView, dangerView, pruneDanger, routeDangerous } from './danger';
import { type PathMode, minTerrainCost, pathMode, routeCost } from './terrain';

/** Need tier of construction materials (needs()): phase 16 construction trucks take only these. */
const CONSTRUCT_TIER = 2;
/** A truck can hand over ammo only within this distance of the target (tiles, edge distance). */
export const SUPPLY_RADIUS = 3;
/** Seconds a truck spends unloading. */
export const UNLOAD_TIME = 1.5;
/** Idle trucks look for work at most this often (seconds). */
export const DISPATCH_INTERVAL = 0.5;
/** Trucks re-path to a moving consumer this often (seconds). */
export const CHASE_REPATH = 1;
/** Factory pushes surplus to depots when fuller than this fraction of its storage... */
export const DEPOT_PUSH_FACTORY_FILL = 0.75;
/** ...and only to depots emptier than this fraction of theirs. */
export const DEPOT_PUSH_DEPOT_FILL = 0.5;

/**
 * A truck leaving home waits until it can bring at least this fraction of its cargo
 * (or the consumer's whole free capacity, if smaller) — no 2-round trips at game start.
 */
export const MIN_LOAD_FRACTION = 0.25;

const EPS = 1e-9;
/**
 * 13d (fix 3): a consumer kept from supply by danger for this long (s, supplyBlockedSince) is served
 * anyway — the truck ignores danger on that trip (risk beats starving).
 */
export const SUPPLY_BLOCK_MAX = 20;

/** Danger refused / abandoned a route to consumer c (UI flag + since when, 13d). */
function blockSupply(ctx: SimContext, c: Entity): void {
  c.supplyBlocked = true;
  c.supplyBlockedSince ??= ctx.state.time;
}

/** 13d: c has been kept from supply by danger for SUPPLY_BLOCK_MAX s — trucks go anyway. */
function starving(ctx: SimContext, c: Entity): boolean {
  return c.supplyBlockedSince !== undefined && ctx.state.time - c.supplyBlockedSince >= SUPPLY_BLOCK_MAX - EPS;
}

// ---------------------------------------------------------------- helpers

function total(ammo: Record<string, number>): number {
  let n = 0;
  for (const k in ammo) n += ammo[k];
  return n;
}

function add(ammo: Record<string, number>, type: string, n: number): void {
  ammo[type] = (ammo[type] ?? 0) + n;
}

function take(ammo: Record<string, number>, type: string, n: number): void {
  const left = (ammo[type] ?? 0) - n;
  if (left > EPS) ammo[type] = left;
  else delete ammo[type];
}

/** Moves `amounts` from one store to another. */
function transfer(from: Record<string, number>, to: Record<string, number>, amounts: Record<string, number>): number {
  let n = 0;
  for (const [t, k] of Object.entries(amounts)) {
    if (k <= 0) continue;
    take(from, t, k);
    add(to, t, k);
    n += k;
  }
  return n;
}

function buildingKind(ctx: SimContext, e: Entity): string | undefined {
  return e.kind === 'building' ? ctx.defs.buildings.get(e.defId)?.kind : undefined;
}

function isSupply(ctx: SimContext, e: Entity): boolean {
  return e.kind === 'unit' && ctx.defs.units.get(e.defId)?.behavior === 'supply';
}

/** Path mode of a truck (12a: its mobility, trucks leave roads; rules.offRoad = false: legacy 'road' / 'ground'). */
function movementOf(ctx: SimContext, e: Entity): PathMode {
  const def = ctx.defs.units.get(e.defId);
  return def ? pathMode(ctx.world.rules, def) : 'road';
}

function alive(ctx: SimContext, id: EntityId | null | undefined): Entity | null {
  if (id === null || id === undefined) return null;
  const e = ctx.state.entities[id];
  return e && (e.hp > 0 || e.planned) ? e : null; // 14a: a construction plan takes materials like a site
}

/**
 * A store that receives factory surplus pushes: a depot, or an airfield with storage (phase 8;
 * trucks never load at an airfield, see sources()).
 */
export function isStore(ctx: SimContext, e: Entity): boolean {
  if (e.buildRemaining > 0) return false; // a depot site is a materials consumer, not a store, until finished
  const k = buildingKind(ctx, e);
  if (k === 'depot') return true;
  return k === 'airfield' && entityStat(ctx, e, 'storage') > 0;
}

/** Max rounds the entity can hold: factory/depot/airfield storage, otherwise ammoCapacity. */
function capacityOf(ctx: SimContext, e: Entity): number {
  const k = buildingKind(ctx, e);
  if (k === 'factory' || k === 'depot') return Math.floor(entityStat(ctx, e, 'storage'));
  if (k === 'airfield') {
    const st = Math.floor(entityStat(ctx, e, 'storage'));
    if (st > 0) return st;
  }
  return Math.floor(entityStat(ctx, e, 'ammoCapacity'));
}

/**
 * Ammo-type preference lists of e's weapons (one list per weapon, duplicates removed),
 * each in the weapon's preference order.
 */
export function needLists(ctx: SimContext, e: Entity): string[][] {
  const out: string[][] = [];
  const seen = new Set<string>();
  for (const w of entityWeapons(ctx, e)) {
    const types = weaponAmmoTypes(ctx, e, w);
    const key = types.join(',');
    if (!types.length || seen.has(key)) continue;
    seen.add(key);
    out.push(types);
  }
  return out;
}

/**
 * Picks up to `amount` whole rounds from `source` for a consumer with the given per-weapon
 * preference lists: the amount is split evenly between weapons (each takes its preferred
 * types first), then any remainder is filled from whatever compatible type is left.
 */
export function allocate(source: Record<string, number>, lists: string[][], amount: number): Record<string, number> {
  const out: Record<string, number> = {};
  let left = Math.floor(amount);
  if (left <= 0 || !lists.length) return out;
  const avail = (t: string) => Math.floor((source[t] ?? 0) - (out[t] ?? 0));
  const share = Math.floor(left / lists.length);
  for (const list of lists) {
    let want = share;
    for (const t of list) {
      if (want <= 0) break;
      const k = Math.min(want, avail(t));
      if (k > 0) { out[t] = (out[t] ?? 0) + k; want -= k; left -= k; }
    }
  }
  for (const list of lists) {
    for (const t of list) {
      if (left <= 0) return out;
      const k = Math.min(left, avail(t));
      if (k > 0) { out[t] = (out[t] ?? 0) + k; left -= k; }
    }
  }
  return out;
}

/** Compatible rounds available in `source` for the lists. */
function compatible(source: Record<string, number>, lists: string[][]): number {
  const seen = new Set<string>();
  let n = 0;
  for (const l of lists) for (const t of l) if (!seen.has(t)) { seen.add(t); n += Math.floor(source[t] ?? 0); }
  return n;
}

/**
 * Where a truck of this path mode parks to serve `target`, or null if it can't get within SUPPLY_RADIUS.
 * Legacy road (rules.offRoad = false): nearest road tile to the target. Land (12a) / air: the target centre
 * (the truck stops as soon as it is within SUPPLY_RADIUS).
 */
function servicePoint(ctx: SimContext, movement: PathMode, target: Entity): Vec2 | null {
  if (movement === 'air') return { x: target.x, y: target.y };
  const p = movement === 'road'
    ? nearestRoadTile(ctx.grid, ctx.defs, { x: target.x, y: target.y })
    : { x: target.x, y: target.y };
  if (!p || distTo(p.x, p.y, target) > SUPPLY_RADIUS + EPS) return null;
  return p;
}

/** Path from the truck to a service point of target, or null if unreachable. */
function routeTo(ctx: SimContext, truck: Entity, target: Entity): Vec2[] | null {
  const mv = movementOf(ctx, truck);
  const p = servicePoint(ctx, mv, target);
  if (!p) return null;
  if (mv !== 'air' && distTo(truck.x, truck.y, target) <= SUPPLY_RADIUS + EPS &&
      Math.floor(truck.x) === Math.floor(p.x) && Math.floor(truck.y) === Math.floor(p.y)) {
    return [{ x: p.x, y: p.y }];
  }
  return findPath(ctx.grid, ctx.defs, mv, { x: truck.x, y: truck.y }, p);
}

function near(truck: Entity, target: Entity): boolean {
  return distTo(truck.x, truck.y, target) <= SUPPLY_RADIUS + EPS;
}

/**
 * Truck is at its home factory: within SUPPLY_RADIUS, or (road trucks of a factory placed
 * far from the road) on the road tile it spawns on.
 */
function atHome(ctx: SimContext, truck: Entity, home: Entity): boolean {
  if (near(truck, home)) return true;
  if (movementOf(ctx, truck) === 'air') return false;
  const p = nearestRoadTile(ctx.grid, ctx.defs, { x: home.x, y: home.y });
  return !!p && Math.floor(p.x) === Math.floor(truck.x) && Math.floor(p.y) === Math.floor(truck.y);
}

/** Path home (to the spawn road tile when home is far from the road). */
function routeHome(ctx: SimContext, truck: Entity, home: Entity): Vec2[] | null {
  const r = routeTo(ctx, truck, home);
  if (r) return r;
  const mv = movementOf(ctx, truck);
  const p = nearestRoadTile(ctx.grid, ctx.defs, { x: home.x, y: home.y });
  return p ? findPath(ctx.grid, ctx.defs, mv, { x: truck.x, y: truck.y }, p) : null;
}

function setPath(ctx: SimContext, truck: Entity, path: Vec2[]): void {
  truck.path = path;
  truck.pathIndex = 0;
  truck.pathVersion = ctx.grid.version;
}

// ---------------------------------------------------------------- consumers

/**
 * Something a consumer wants: compatible type lists, how much it takes, where it goes
 * (entity.materials, entity.ammo or entity.fuel) and the dispatch tier (2 construction, 1 repair,
 * 0 ammo / fuel).
 */
interface Need {
  lists: string[][]; room: number; into: 'materials' | 'ammo' | 'fuel' | 'stock'; tier: number;
  /** 14a.2 depot stock request ('stock', tier −1): per type (one single-type list each) how much it still takes */
  caps?: Record<string, number>;
}

/** Unit leaving the map (retreat with no base): not served any more. */
function departing(e: Entity): boolean {
  return e.state === 'retreating' && e.rearmAtId === null;
}

/** rules.fuel ammo type when fuel is on, else null. */
function fuelType(ctx: SimContext): string | null {
  const f = ctx.world.rules.fuel;
  return fuelRuleOn(ctx.world.rules) && f.ammoType ? f.ammoType : null;
}

/** Fuel tank size of a unit that burns fuel (0 = none). */
function fuelCapacity(ctx: SimContext, e: Entity): number {
  if (e.kind !== 'unit' || e.fuel === undefined) return 0;
  return ctx.defs.units.get(e.defId)?.fuel ?? 0;
}

/**
 * 13d (fix 2): ammo types a store takes from surplus pushes. A depot: any (null). An airfield: only
 * what the side's aircraft use — weapon ammo of its living air units and of the air units launched
 * from this airfield's def (requiresBuilding) — plus fuel (rules.fuel).
 */
function storeTypes(ctx: SimContext, store: Entity): Set<string> | null {
  if (buildingKind(ctx, store) !== 'airfield') return null;
  const out = new Set<string>();
  const ft = fuelType(ctx);
  if (ft) out.add(ft);
  for (const u of ctx.defs.units.values()) {
    if (u.movement !== 'air' || u.requiresBuilding !== store.defId) continue;
    for (const w of u.weapons) for (const t of ctx.defs.weapons.get(w)?.ammoTypes ?? []) out.add(t);
  }
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== store.side || e.kind !== 'unit' || e.layer !== 'air' || e.hp <= 0) continue;
    for (const list of needLists(ctx, e)) for (const t of list) out.add(t);
  }
  return out;
}

/** Tower/unit that holds weapon ammo a truck may top up. */
function holdsAmmo(ctx: SimContext, e: Entity): boolean {
  if (e.hp <= 0 || isSupply(ctx, e) || isEngineer(ctx, e) || departing(e)) return false;
  // Buildings: only armed ones whose ammo is not a storage (not factory / depot / store airfield).
  if (e.kind === 'building') {
    const k = buildingKind(ctx, e);
    if (k === 'factory' || k === 'depot' || isStore(ctx, e) || !entityWeapons(ctx, e).length) return false;
  }
  if (hasInfiniteAmmo(ctx, e)) return false;
  return capacityOf(ctx, e) > 0;
}

/**
 * Tower/unit of the side that wants ammo now: at or below the resupply threshold (a freshly
 * built tower at exactly 50% qualifies) and not full (needs() also requires free room).
 */
function wantsAmmo(ctx: SimContext, e: Entity): boolean {
  if (e.buildRemaining > 0 || !holdsAmmo(ctx, e)) return false;
  if (topsUp(e)) return total(e.ammo) < capacityOf(ctx, e) - EPS;
  return total(e.ammo) <= ctx.world.rules.resupplyThreshold * capacityOf(ctx, e) + EPS;
}

/**
 * Phase 12: units standing in reserve — hold order, move order that arrived, guard duty, ordered
 * resupply — are served whenever below full (ammo and fuel), not only at the resupply threshold.
 */
function topsUp(e: Entity): boolean {
  if (e.kind !== 'unit') return false;
  const o = e.order;
  return o?.type === 'hold' || (o?.type === 'move' && o.arrived) || e.guardOf !== undefined || e.retreatReason === 'order';
}

/**
 * Needs of e in priority order. `dispatch` = needs that justify sending a truck now
 * (ammo below the resupply threshold); otherwise anything that still fits (for unloading).
 */
function needs(ctx: SimContext, e: Entity, dispatch: boolean): Need[] {
  const out: Need[] = [];
  const m = materialsNeed(ctx, e);
  if (m) out.push({ lists: [[materialsType(ctx)!]], room: m.units, into: 'materials', tier: m.kind === 'construct' ? 2 : 1 });
  let ammoFrac = Infinity;
  if (dispatch ? wantsAmmo(ctx, e) : holdsAmmo(ctx, e)) {
    const room = freeSpace(ctx, e);
    const lists = needLists(ctx, e);
    if (room > 0 && lists.length) {
      out.push({ lists, room, into: 'ammo', tier: 0 });
      ammoFrac = total(e.ammo) / capacityOf(ctx, e);
    }
  }
  // rules.fuel: fuel for units (threshold like ammo); the scarcer of ammo / fuel (as a fraction) first.
  const ft = fuelType(ctx);
  const fcap = fuelCapacity(ctx, e);
  if (ft && fcap > 0 && e.hp > 0 && !departing(e)) {
    const room = Math.floor(fcap - e.fuel! + EPS);
    const want = dispatch ? topsUp(e) || e.fuel! <= ctx.world.rules.resupplyThreshold * fcap + EPS : true;
    if (room > 0 && want) {
      const n: Need = { lists: [[ft]], room, into: 'fuel', tier: 0 };
      if (e.fuel! / fcap < ammoFrac && out.length && out[out.length - 1].into === 'ammo') out.splice(out.length - 1, 0, n);
      else out.push(n);
    }
  }
  const st = depotNeed(ctx, e, dispatch);
  if (st) out.push(st);
  return out;
}

// ---------------------------------------------------------------- depots as consumers (14a.2)

/** 14a.2: a depot stocks the types used within this many tiles of its footprint edge... */
export const DEPOT_NEED_RADIUS = 12;
/** ...and requests a delivery when one of them is below this fraction of its per-type share. */
export const DEPOT_REQUEST_FILL = 0.6;

/** Pure per-tick memo of depotUsedTypes (depot id → types). Never affects outcomes. */
const depotMemo = new WeakMap<object, { tick: number; used: Map<EntityId, string[]> }>();

/** A completed living depot (field depot / cache included; not an airfield, not a plan). */
function liveDepot(ctx: SimContext, d: Entity): boolean {
  return buildingKind(ctx, d) === 'depot' && d.buildRemaining <= 0 && d.hp > 0 && !d.planned;
}

/**
 * 14a.2: types used near depot d (≤ DEPOT_NEED_RADIUS from its edge), sorted: weapon ammo of own entities
 * that hold ammo, fuel (rules.fuel) of own units with a tank, materials while an own site / plan is near.
 */
export function depotUsedTypes(ctx: SimContext, d: Entity): string[] {
  let m = depotMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, used: new Map() }; depotMemo.set(ctx.state, m); }
  const hit = m.used.get(d.id);
  if (hit) return hit;
  const out = new Set<string>();
  const ft = fuelType(ctx);
  const mat = materialsType(ctx);
  for (const e of Object.values(ctx.state.entities)) {
    if (e === d || e.side !== d.side || (e.hp <= 0 && !e.planned) || distTo(e.x, e.y, d) > DEPOT_NEED_RADIUS + EPS) continue;
    if (holdsAmmo(ctx, e)) for (const list of needLists(ctx, e)) for (const t of list) out.add(t);
    if (ft && fuelCapacity(ctx, e) > 0 && !departing(e)) out.add(ft);
    if (mat && e.kind !== 'unit' && (e.planned || e.buildRemaining > 0)) out.add(mat);
  }
  const used = [...out].sort();
  m.used.set(d.id, used);
  return used;
}

/**
 * 14a.2: stock request of depot d. Each used type's share is storage / number of used types; the depot
 * asks (dispatch) when some type is below DEPOT_REQUEST_FILL of its share and takes every used type up to
 * its share (the emptiest first, bounded by free space). Non-dispatch (unloading): anything below share.
 */
function depotNeed(ctx: SimContext, d: Entity, dispatch: boolean): Need | null {
  if (!liveDepot(ctx, d)) return null;
  const types = depotUsedTypes(ctx, d);
  const cap = capacityOf(ctx, d);
  if (!types.length || cap <= 0) return null;
  // Phase 17: stockTarget (setStockTarget) scales the per-type share it fills up to (0 = asks for nothing).
  const target = d.stockTarget ?? 1;
  if (target <= 0) return null;
  const share = (cap * target) / types.length;
  const stock = (t: string) => d.ammo[t] ?? 0;
  if (dispatch && !types.some((t) => stock(t) < DEPOT_REQUEST_FILL * share - EPS)) return null;
  const order = [...types].sort((a, b) => stock(a) - stock(b) || (a < b ? -1 : 1));
  let free = freeSpace(ctx, d);
  const caps: Record<string, number> = {};
  const lists: string[][] = [];
  let room = 0;
  for (const t of order) {
    const k = Math.min(free, Math.floor(share - stock(t) + EPS));
    if (k <= 0) continue;
    caps[t] = k;
    lists.push([t]);
    room += k;
    free -= k;
  }
  return room > 0 ? { lists, room, into: 'stock', tier: -1, caps } : null;
}

/**
 * 14a.2: rounds of type t source s may give to a depot stock request. A factory: all. A depot: only above its
 * own share of t if it uses t itself (so feeding one depot never makes another one ask — no ping-pong), else all.
 */
function spareFor(ctx: SimContext, s: Entity, t: string): number {
  const have = Math.floor((s.ammo[t] ?? 0) + EPS);
  if (buildingKind(ctx, s) !== 'depot') return have;
  const used = depotUsedTypes(ctx, s);
  if (!used.includes(t)) return have;
  return Math.max(0, Math.floor(have - capacityOf(ctx, s) / used.length + EPS));
}

/** How much source s can give to need n (stock requests: capped per type, see spareFor). */
function availFor(ctx: SimContext, s: Entity, n: Need): number {
  if (!n.caps) return compatible(s.ammo, n.lists);
  let k = 0;
  for (const [t] of n.lists) k += Math.min(n.caps[t], spareFor(ctx, s, t));
  return k;
}

/** What a truck with `room` free cargo loads from s for need n. */
function loadFor(ctx: SimContext, s: Entity, n: Need, room: number): Record<string, number> {
  if (!n.caps) return allocate(s.ammo, n.lists, room);
  const out: Record<string, number> = {};
  let left = Math.floor(room);
  for (const [t] of n.lists) {
    if (left <= 0) break;
    const k = Math.min(left, n.caps[t], spareFor(ctx, s, t));
    if (k > 0) { out[t] = k; left -= k; }
  }
  return out;
}

/**
 * 14a.2: a depot completed this tick ('built' event) gets rules.startAmmo.builtStructures of its storage,
 * split evenly between the types used near it (none near: the side's weapon types + fuel).
 */
function stockNewDepots(ctx: SimContext): void {
  for (const ev of ctx.events) {
    if (ev.type !== 'built') continue;
    const d = ctx.state.entities[ev.entityId];
    if (!d || !liveDepot(ctx, d)) continue;
    let types = depotUsedTypes(ctx, d);
    if (!types.length) {
      const mat = materialsType(ctx);
      types = [...usedTypes(ctx, d.side)].filter((t) => t !== mat).sort();
    }
    if (!types.length) continue;
    const each = Math.floor(ctx.world.rules.startAmmo.builtStructures * capacityOf(ctx, d) / types.length + EPS);
    let free = freeSpace(ctx, d);
    for (const t of types) {
      const k = Math.min(each, free);
      if (k > 0) { add(d.ammo, t, k); free -= k; }
    }
  }
}

/**
 * The truck is busy with a materials need of its deliverToId (not ammo, not a depot run).
 * Loading trucks: derived like the 'loading' handler picks what to load from its source.
 */
function servesMaterials(ctx: SimContext, truck: Entity): boolean {
  const mat = materialsType(ctx);
  if (!mat || truck.deliverToId == null) return false;
  const target = ctx.state.entities[truck.deliverToId];
  // Phase 17: a store (depot) takes materials for itself too (a timed upgrade / repair), not only stock.
  if (!target || (isStore(ctx, target) && !materialsNeed(ctx, target))) return false;
  if (truck.state === 'loading') {
    const src = alive(ctx, truck.goalId);
    if (!src) return false;
    return needs(ctx, target, true).find((n) => compatible(src.ammo, n.lists) > 0)?.into === 'materials';
  }
  return (truck.ammo[mat] ?? 0) > 0;
}

/** Materials heading for `targetId` on other trucks (loading trucks count their free cargo room). */
function materialsInTransit(ctx: SimContext, targetId: EntityId, except: Entity): number {
  const mat = materialsType(ctx)!;
  let n = 0;
  for (const t of Object.values(ctx.state.entities)) {
    if (t === except || t.deliverToId !== targetId || !isSupply(ctx, t) || t.hp <= 0 || !servesMaterials(ctx, t)) continue;
    n += t.state === 'loading'
      ? Math.max(0, Math.floor(entityStat(ctx, t, 'cargo') - total(t.ammo) + EPS)) + Math.floor(t.ammo[mat] ?? 0)
      : Math.floor(t.ammo[mat] ?? 0);
  }
  return n;
}

/**
 * Needs of e a truck may still be sent for: ammo only if no other truck claimed e;
 * materials reduced by what other trucks already bring.
 */
function openNeeds(ctx: SimContext, e: Entity, truck: Entity, claimed: Set<EntityId>): Need[] {
  const out: Need[] = [];
  for (const n of needs(ctx, e, true)) {
    if (n.into !== 'materials') { if (!claimed.has(e.id)) out.push(n); continue; }
    const room = n.room - materialsInTransit(ctx, e.id, truck);
    if (room > 0) out.push({ ...n, room });
  }
  return out;
}

function isConsumer(ctx: SimContext, e: Entity): boolean {
  return needs(ctx, e, true).length > 0;
}

/** Some need of e (that still fits) accepts cargo from `ammo`. */
function accepts(ctx: SimContext, e: Entity, ammo: Record<string, number>): boolean {
  return needs(ctx, e, false).some((n) => compatible(ammo, n.lists) > 0);
}

function freeSpace(ctx: SimContext, e: Entity): number {
  return Math.max(0, Math.floor(capacityOf(ctx, e) - total(e.ammo) + EPS));
}

/** Phase 17: how much a store may hold — a depot with stockTarget only that fraction of its storage. */
function storeLimit(ctx: SimContext, e: Entity): number {
  const cap = capacityOf(ctx, e);
  return e.stockTarget !== undefined && buildingKind(ctx, e) === 'depot' ? Math.floor(cap * e.stockTarget + EPS) : cap;
}

/** Phase 17: room a store has for deliveries / surplus pushes (freeSpace, bounded by its stock target). */
function storeRoom(ctx: SimContext, e: Entity): number {
  return Math.max(0, Math.min(freeSpace(ctx, e), Math.floor(storeLimit(ctx, e) - total(e.ammo) + EPS)));
}

// ---------------------------------------------------------------- per tick

/** Lazily built per-side danger views for this tick. */
type DangerViews = (side: Side) => DangerView;

export function updateLogistics(ctx: SimContext): void {
  pruneDanger(ctx);
  const views = new Map<Side, DangerView>();
  const dv: DangerViews = (side) => {
    let v = views.get(side);
    if (!v) { v = dangerView(ctx, side); views.set(side, v); }
    return v;
  };
  const ents = Object.values(ctx.state.entities);
  const demand = new Map<Side, Need[]>();
  const demandOf = (side: Side): Need[] => {
    let d = demand.get(side);
    if (!d) { d = sideDemand(ctx, side); demand.set(side, d); }
    return d;
  };
  // Phase 12: supplyBlocked is cleared once the entity no longer needs a truck (set where danger refuses a route).
  for (const e of ents) {
    if ((e.supplyBlocked || e.supplyBlockedSince !== undefined) && (e.hp <= 0 || !isConsumer(ctx, e))) {
      delete e.supplyBlocked;
      delete e.supplyBlockedSince;
    }
  }
  const used = new Map<Side, Set<string>>();
  const usedOf = (side: Side): Set<string> => {
    let u = used.get(side);
    if (!u) { u = usedTypes(ctx, side); used.set(side, u); }
    return u;
  };
  stockNewDepots(ctx);
  for (const f of ents) {
    if (f.buildRemaining > 0 || f.kind !== 'building') continue;
    if (buildingKind(ctx, f) === 'factory') {
      produce(ctx, f, demandOf, usedOf);
      maintainTrucks(ctx, f);
    } else if (f.hp > 0 && ctx.defs.buildings.get(f.defId)?.truckUnit) {
      maintainTrucks(ctx, f); // phase 17: a depot (or any building) with truckUnit keeps its trucks too
    }
  }
  const claimed = new Set<EntityId>();
  for (const e of Object.values(ctx.state.entities)) {
    if (isSupply(ctx, e) && e.deliverToId != null && !servesMaterials(ctx, e)) claimed.add(e.deliverToId);
  }
  const reserve = constructionReserve(ctx);
  for (const t of Object.values(ctx.state.entities)) {
    if (isSupply(ctx, t) && t.hp > 0) updateTruck(ctx, t, claimed, dv, reserve);
  }
}

/** Phase 16: per tick, is truck t reserved for construction materials right now (lazy, per side). */
type Reserve = (t: Entity) => boolean;

/**
 * Phase 16 (rules.logistics.constructionTrucks = N > 0): while the side has an open construction-materials request
 * (a site / plan short of materials, after what trucks already bring), its N lowest-id living trucks only take
 * construction-materials jobs when they pick up work (no ammo / fuel / depot / top-up runs; a trip in progress is
 * finished first). With nothing they can serve now they wait at home and retry. Deterministic: ids, state only.
 */
function constructionReserve(ctx: SimContext): Reserve {
  const n = ctx.world.rules.logistics.constructionTrucks;
  if (!(n > 0) || !materialsType(ctx)) return () => false;
  const cache = new Map<Side, Set<EntityId>>();
  const forSide = (side: Side): Set<EntityId> => {
    let set = cache.get(side);
    if (set) return set;
    set = new Set();
    let demand = false;
    for (const e of Object.values(ctx.state.entities)) {
      if (e.side !== side || e.kind === 'unit' || (e.hp <= 0 && !e.planned)) continue;
      const m = materialsNeed(ctx, e);
      if (m?.kind === 'construct' && m.units - materialsInTransit(ctx, e.id, e) > 0) { demand = true; break; }
    }
    if (demand) {
      for (const t of Object.values(ctx.state.entities)) {
        if (set.size >= n) break;
        if (t.side === side && t.hp > 0 && isSupply(ctx, t)) set.add(t.id);
      }
    }
    cache.set(side, set);
    return set;
  };
  return (t) => forSide(t.side).has(t.id);
}

/** Open dispatch needs (ammo / fuel / materials) of every consumer of the side, for auto production. */
function sideDemand(ctx: SimContext, side: Side): Need[] {
  const out: Need[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || (e.hp <= 0 && !e.planned)) continue;
    out.push(...needs(ctx, e, true));
  }
  return out;
}

/**
 * Phase 12: ammo types the side actually uses — the weapons' types of its own entities that hold
 * ammo, the fuel type (rules.fuel) and the materials type (construction materials).
 */
function usedTypes(ctx: SimContext, side: Side): Set<string> {
  const out = new Set<string>();
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || !holdsAmmo(ctx, e)) continue;
    for (const w of entityWeapons(ctx, e)) for (const t of weaponAmmoTypes(ctx, e, w)) out.add(t);
  }
  const ft = fuelType(ctx);
  if (ft) out.add(ft);
  const mat = materialsType(ctx);
  if (mat) out.add(mat);
  return out;
}

/**
 * Auto production targets for factory f (phase 9a), per type of `produces`: the side's open requests
 * this factory can serve plus a base share storage / number of used types (phase 12: only types the
 * side uses, see usedTypes, get a base share). A need's room is split evenly between its type lists;
 * each list's share goes to the first type of the list this factory makes.
 */
function autoTargets(ctx: SimContext, f: Entity, types: string[], demand: Need[], used: Set<string>): number[] {
  const n = types.filter((t) => used.has(t)).length;
  const base = n ? capacityOf(ctx, f) / n : 0;
  const target = types.map((t) => (used.has(t) ? base : 0));
  for (const n of demand) {
    const share = n.room / n.lists.length;
    for (const list of n.lists) {
      const t = list.find((x) => types.includes(x));
      if (t !== undefined) target[types.indexOf(t)] += share;
    }
  }
  return target;
}

/**
 * Production of factory f this tick. Pinned (`producing` = id): only that type. Automatic (null /
 * undefined): each whole round goes to the `produces` type with the largest deficit
 * target − stock (ties: `produces` order). A full storage or an empty purse stops it.
 */
function produce(ctx: SimContext, f: Entity, demandOf: (side: Side) => Need[], usedOf: (side: Side) => Set<string>): void {
  const b = ctx.defs.buildings.get(f.defId)!;
  // rules.infiniteAmmo (phase 10b): nobody needs ammo / fuel — a factory makes only construction materials.
  const mat = ctx.world.rules.infiniteAmmo ? materialsType(ctx) : undefined;
  const types = (f.producing ? [f.producing] : b.produces)
    .filter((t) => ctx.defs.ammoTypes.has(t) && (!ctx.world.rules.infiniteAmmo || t === mat));
  if (!types.length) return;
  const rate = entityStat(ctx, f, 'productionRate');
  const cap = capacityOf(ctx, f);
  if (rate <= 0) return;
  let space = Math.max(0, Math.floor(cap - total(f.ammo) + EPS));
  const side = ctx.state.sides[f.side];
  let progress = (f.productionProgress ?? 0) + rate * ctx.dt;
  const work = (t: string): number => ctx.defs.ammoTypes.get(t)!.productionWork ?? 1;
  let target: number[] | null = null;
  let n = 0;
  let blocked = false;
  while (progress + EPS >= 1) {
    if (space <= 0) { blocked = true; break; }
    let k = 0;
    if (types.length > 1) {
      target ??= autoTargets(ctx, f, types, demandOf(f.side), usedOf(f.side));
      let best = -Infinity;
      k = -1;
      types.forEach((t, i) => {
        if (target![i] <= EPS) return; // unused and not requested: not made
        const d = target![i] - (f.ammo[t] ?? 0);
        if (d > best + EPS) { best = d; k = i; }
      });
      if (k < 0) { blocked = true; break; }
    }
    const w = work(types[k]);
    if (progress + EPS < w) break; // a slow round (productionWork > 1): keep accumulating
    const cost = ctx.defs.ammoTypes.get(types[k])!.cost;
    if (cost > 0 && side.money + EPS < cost) { blocked = true; break; }
    add(f.ammo, types[k], 1);
    side.money = Math.max(0, side.money - cost);
    space--;
    n++;
    progress -= w;
  }
  // Blocked (full / broke / nothing wanted): don't bank production for later (a slow round may bank up to its work).
  if (blocked) progress = Math.min(progress, 1);
  else if (n === 0 && types.length) progress = Math.min(progress, Math.max(...types.map(work)));
  f.productionProgress = Math.max(0, progress);
}

function spawnTruck(ctx: SimContext, f: Entity, unitId: string): void {
  const def = ctx.defs.units.get(unitId);
  if (!def) return;
  let at: Vec2 = { x: f.x, y: f.y };
  if (def.movement !== 'air') at = nearestRoadTile(ctx.grid, ctx.defs, at) ?? at;
  const t = spawnUnit(ctx, f.side, unitId, at);
  t.homeId = f.id;
  t.deliverToId = null;
  t.state = 'idle';
  t.ammo = {};
  delete t.path;
  (f.trucks ??= []).push(t.id);
}

/**
 * Keeps truckCount + extraTrucks (phase 17, addTruck) trucks alive. The first activation spawns truckCount at once;
 * every missing one (lost, or newly bought) comes after truckRebuildTime.
 */
function maintainTrucks(ctx: SimContext, f: Entity): void {
  const b = ctx.defs.buildings.get(f.defId)!;
  const want = b.truckCount + (f.extraTrucks ?? 0);
  if (!b.truckUnit || want <= 0) return;
  if (f.trucks === undefined) {
    // First activation (pre-placed at game start, or construction just finished).
    f.trucks = [];
    for (let i = 0; i < b.truckCount; i++) spawnTruck(ctx, f, b.truckUnit);
    f.truckRebuild = 0;
    return;
  }
  // removeEntity keeps `trucks` free of dead ids.
  if (f.trucks.length >= want) { f.truckRebuild = 0; return; }
  if ((f.truckRebuild ?? 0) <= EPS) f.truckRebuild = b.truckRebuildTime; // loss noticed: start timer
  f.truckRebuild! -= ctx.dt;
  if (f.truckRebuild! <= EPS) {
    spawnTruck(ctx, f, b.truckUnit);
    f.truckRebuild = f.trucks.length < want ? b.truckRebuildTime : 0;
  }
}

// ---------------------------------------------------------------- trucks

function goIdle(truck: Entity): void {
  truck.state = 'idle';
  truck.deliverToId = null;
  truck.goalId = null;
  delete truck.path;
  truck.pathIndex = 0;
}

function release(ctx: SimContext, truck: Entity, claimed: Set<EntityId>): void {
  if (truck.deliverToId != null && !servesMaterials(ctx, truck)) claimed.delete(truck.deliverToId);
}

/** The truck's remaining route (from where it stands) crosses danger. */
function pathDangerous(truck: Entity, dv: DangerViews): boolean {
  return !!truck.path && routeDangerous(dv(truck.side), truck.layer, truck, truck.path, truck.pathIndex ?? 0);
}

/**
 * 12c.2: an orphan truck (its factory sold / destroyed) adopts the nearest own completed factory (straight line,
 * ties: lower id) as its new home; with none it keeps the old orphan behaviour. Not added to the factory's
 * `trucks` (the factory keeps its own fleet size and rebuilds as before).
 */
function adoptHome(ctx: SimContext, truck: Entity): void {
  if (alive(ctx, truck.homeId)) return;
  let best: Entity | null = null, bd = Infinity;
  for (const f of Object.values(ctx.state.entities)) {
    if (f.side !== truck.side || f.hp <= 0 || f.buildRemaining > 0 || buildingKind(ctx, f) !== 'factory') continue;
    const d = Math.hypot(f.x - truck.x, f.y - truck.y);
    if (d < bd - EPS) { best = f; bd = d; }
  }
  if (best) truck.homeId = best.id;
}

function updateTruck(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews, reserve: Reserve): void {
  adoptHome(ctx, truck);
  const speed = entityStat(ctx, truck, 'speed');
  switch (truck.state) {
    case 'loading': {
      const target = alive(ctx, truck.deliverToId);
      const src = alive(ctx, truck.goalId);
      if (!target || !src || !isConsumer(ctx, target)) { release(ctx, truck, claimed); startReturn(ctx, truck); return; }
      if (!near(truck, src)) {
        if (pathDangerous(truck, dv) && !starving(ctx, target)) { release(ctx, truck, claimed); startReturn(ctx, truck); return; }
        const done = truck.path ? moveAlongPath(ctx, truck, speed) : true;
        if (!near(truck, src)) {
          if (done) { release(ctx, truck, claimed); startReturn(ctx, truck); }
          return;
        }
      }
      const room = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS);
      const need = needs(ctx, target, true).find((n) => availFor(ctx, src, n) > 0);
      if (need) transfer(src.ammo, truck.ammo, loadFor(ctx, src, need, room));
      const route = accepts(ctx, target, truck.ammo) ? routeTo(ctx, truck, target) : null;
      if (!route || (!starving(ctx, target) && routeDangerous(dv(truck.side), truck.layer, truck, route))) {
        if (route) blockSupply(ctx, target);
        release(ctx, truck, claimed); startReturn(ctx, truck); return;
      }
      truck.state = 'delivering';
      truck.goalId = target.id;
      truck.repathAt = ctx.state.time + CHASE_REPATH;
      setPath(ctx, truck, route);
      return;
    }
    case 'delivering': {
      const target = alive(ctx, truck.deliverToId);
      const depotRun = target !== null && isStore(ctx, target);
      const stillWanted = target !== null && (depotRun ? storeRoom(ctx, target) > 0 || accepts(ctx, target, truck.ammo)
        : accepts(ctx, target, truck.ammo));
      if (!target || !stillWanted) {
        release(ctx, truck, claimed);
        truck.deliverToId = null;
        if (!dispatchConsumer(ctx, truck, claimed, false, dv)) startReturn(ctx, truck);
        return;
      }
      if (near(truck, target)) { startUnload(ctx, truck); return; }
      // Moving consumers: refresh the route periodically; static ones when the grid changed.
      const moving = target.kind === 'unit';
      if ((moving && ctx.state.time >= (truck.repathAt ?? 0)) ||
          (movementOf(ctx, truck) !== 'air' && truck.pathVersion !== ctx.grid.version) || !truck.path) {
        truck.repathAt = ctx.state.time + CHASE_REPATH;
        const route = routeTo(ctx, truck, target);
        if (!route) {
          release(ctx, truck, claimed);
          truck.deliverToId = null;
          if (!dispatchConsumer(ctx, truck, claimed, false, dv)) startReturn(ctx, truck);
          return;
        }
        setPath(ctx, truck, route);
      }
      if (pathDangerous(truck, dv) && (depotRun || !starving(ctx, target))) {
        // Danger ahead (a truck was hit there, or a threat came into view): turn back.
        if (!depotRun) blockSupply(ctx, target);
        release(ctx, truck, claimed);
        startReturn(ctx, truck);
        return;
      }
      if (moveAlongPath(ctx, truck, speed) && !near(truck, target)) {
        // Arrived but out of reach (a moving target drove off): force a re-path next tick.
        delete truck.path;
      }
      if (near(truck, target)) startUnload(ctx, truck);
      return;
    }
    case 'unloading': {
      const target = alive(ctx, truck.deliverToId);
      if (!target) {
        truck.deliverToId = null;
        if (!dispatchConsumer(ctx, truck, claimed, false, dv)) startReturn(ctx, truck);
        return;
      }
      if (ctx.state.time + EPS < (truck.repathAt ?? 0)) return;
      if (!near(truck, target)) { truck.state = 'delivering'; delete truck.path; return; }
      let n = 0;
      if (isStore(ctx, target)) {
        // Phase 17: materials the store itself needs (timed upgrade / repair) go into entity.materials first.
        const m = needs(ctx, target, false).find((x) => x.into === 'materials');
        if (m) {
          const k = transfer(truck.ammo, {}, allocate(truck.ammo, m.lists, m.room));
          if (k > 0) { target.materials = (target.materials ?? 0) + k; n += k; }
        }
        const amounts: Record<string, number> = {};
        let left = storeRoom(ctx, target);
        const ok = storeTypes(ctx, target);
        for (const [t, k] of Object.entries(truck.ammo)) {
          if (ok && !ok.has(t)) continue;
          const q = Math.min(left, Math.floor(k));
          if (q > 0) { amounts[t] = q; left -= q; }
        }
        n = transfer(truck.ammo, target.ammo, amounts);
      } else {
        for (const need of needs(ctx, target, false)) {
          const amounts = allocate(truck.ammo, need.lists, need.room);
          if (need.into === 'materials') {
            const mats: Record<string, number> = {};
            const k = transfer(truck.ammo, mats, amounts);
            target.materials = (target.materials ?? 0) + k;
            n += k;
          } else if (need.into === 'fuel') {
            const tank: Record<string, number> = {};
            const k = transfer(truck.ammo, tank, amounts);
            target.fuel = Math.min(fuelCapacity(ctx, target), (target.fuel ?? 0) + k);
            n += k;
          } else {
            n += transfer(truck.ammo, target.ammo, amounts);
          }
        }
      }
      if (n > 0) ctx.events.push({ type: 'delivered', truckId: truck.id, toId: target.id, rounds: n });
      release(ctx, truck, claimed);
      truck.deliverToId = null;
      if (total(truck.ammo) > 0 && dispatchConsumer(ctx, truck, claimed, false, dv)) return;
      startReturn(ctx, truck);
      return;
    }
    case 'returning': {
      const home = alive(ctx, truck.homeId);
      if (!home) { goIdle(truck); return; }
      if (!atHome(ctx, truck, home)) {
        if (truck.path && !moveAlongPath(ctx, truck, speed)) return;
        if (!atHome(ctx, truck, home)) { goIdle(truck); return; }
      }
      // Home: leftover cargo back into storage.
      const room = Math.max(0, storeLimit(ctx, home) - total(home.ammo)); // phase 17: a depot home's stock target
      let left = Math.floor(room);
      const back: Record<string, number> = {};
      for (const [t, k] of Object.entries(truck.ammo)) {
        const n = Math.min(left, Math.floor(k));
        if (n > 0) { back[t] = n; left -= n; }
      }
      transfer(truck.ammo, home.ammo, back);
      goIdle(truck);
      truck.repathAt = ctx.state.time; // look for work right away
      return;
    }
    default: {
      // idle (or freshly spawned)
      if (truck.state !== 'idle') goIdle(truck);
      if (ctx.state.time + EPS < (truck.repathAt ?? 0)) return;
      truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
      if (reserve(truck)) {
        // Phase 16: a construction truck — only construction materials while a site / plan needs them.
        if (dispatchConsumer(ctx, truck, claimed, true, dv, CONSTRUCT_TIER)) return;
        const home = alive(ctx, truck.homeId);
        if (home && !atHome(ctx, truck, home)) startReturn(ctx, truck);
        return;
      }
      if (dispatchConsumer(ctx, truck, claimed, true, dv)) return;
      if (dispatchDepot(ctx, truck, claimed, dv)) return;
      if (ctx.world.rules.logistics.topUpStructures && dispatchTopUp(ctx, truck, claimed, dv)) return;
      const home = alive(ctx, truck.homeId);
      if (home && !atHome(ctx, truck, home)) startReturn(ctx, truck);
    }
  }
}

function startUnload(ctx: SimContext, truck: Entity): void {
  truck.state = 'unloading';
  truck.repathAt = ctx.state.time + UNLOAD_TIME;
  delete truck.path;
  truck.pathIndex = 0;
}

function startReturn(ctx: SimContext, truck: Entity): void {
  truck.deliverToId = null;
  const home = alive(ctx, truck.homeId);
  if (!home) { goIdle(truck); return; }
  truck.state = 'returning';
  truck.goalId = home.id;
  if (atHome(ctx, truck, home)) { truck.path = []; truck.pathIndex = 0; return; }
  const route = routeHome(ctx, truck, home);
  if (route) setPath(ctx, truck, route);
  else delete truck.path;
}

/** Sources a truck may load from: its home factory when standing at it, plus depots of its side. */
function sources(ctx: SimContext, truck: Entity): Entity[] {
  const out: Entity[] = [];
  const home = alive(ctx, truck.homeId);
  if (home && home.buildRemaining <= 0 && atHome(ctx, truck, home)) out.push(home);
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side === truck.side && e.buildRemaining <= 0 && e.hp > 0 && buildingKind(ctx, e) === 'depot' &&
        total(e.ammo) >= 1) out.push(e);
  }
  return out;
}

/** (x, y) lies in one of the side's build zones (a side without zones builds anywhere). */
function inOwnZone(ctx: SimContext, side: Side, x: number, y: number): boolean {
  const zones = ctx.world.map.buildZones.filter((z) => z.side === side);
  if (!zones.length) return true;
  return zones.some(({ rect: r }) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
}

/**
 * Consumer c is within rules.logistics.maxServiceDistance path tiles of a supply source of the
 * truck's side (its home factory or any completed own depot). Air supply ignores the limit;
 * units inside their side's build zones are always in range.
 */
function inServiceRange(ctx: SimContext, truck: Entity, c: Entity): boolean {
  const max = ctx.world.rules.logistics.maxServiceDistance;
  const mv = movementOf(ctx, truck);
  if (max <= 0 || mv === 'air') return true;
  if (c.kind === 'unit' && inOwnZone(ctx, c.side, c.x, c.y)) return true;
  const p = servicePoint(ctx, mv, c);
  if (!p) return false;
  const srcs: Entity[] = [];
  const home = alive(ctx, truck.homeId);
  if (home) srcs.push(home);
  for (const e of Object.values(ctx.state.entities)) {
    // 14a.2: a depot asking for stock is not its own supply source.
    if (e.side === truck.side && e.buildRemaining <= 0 && e.hp > 0 && buildingKind(ctx, e) === 'depot' && e !== c) srcs.push(e);
  }
  // 12a: the limit is in path cost (time at road speed: length × terrain cost; legacy modes: length).
  const minCost = Math.min(1, minTerrainCost(ctx.defs, mv));
  for (const s of srcs) {
    // Path cost is at least the straight distance × the cheapest terrain (minus the hop from the source onto the road).
    if ((distTo(p.x, p.y, s) - SUPPLY_RADIUS) * minCost > max) continue;
    const path = findPath(ctx.grid, ctx.defs, mv, { x: s.x, y: s.y }, p);
    if (path && path.length && routeCost(ctx.grid, ctx.defs, mv, path[0], path) <= max + EPS) return true;
  }
  return false;
}

/**
 * Finds the nearest consumer the truck can reach and supply, and sends the truck there
 * (via a depot to load if that is the chosen source). `allowLoad` = may load from sources;
 * otherwise only the cargo already on board is considered.
 */
function dispatchConsumer(
  ctx: SimContext, truck: Entity, claimed: Set<EntityId>, allowLoad: boolean, dv: DangerViews, minTier?: number,
): boolean {
  const cands: { e: Entity; d: number; ns: Need[]; tier: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side) continue;
    let ns = openNeeds(ctx, e, truck, claimed);
    if (minTier !== undefined) ns = ns.filter((n) => n.tier >= minTier); // phase 16: construction trucks
    if (!ns.length) continue;
    cands.push({ e, d: Math.hypot(e.x - truck.x, e.y - truck.y), ns, tier: ns[0].tier });
  }
  if (!cands.length) return false;
  cands.sort((a, b) => b.tier - a.tier || a.d - b.d || a.e.id - b.e.id);
  const srcs = allowLoad ? sources(ctx, truck) : [];
  const cargoRoom = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS);

  for (const { e: c, ns } of cands) {
    for (const need of ns) {
      const r = tryNeed(ctx, truck, c, need, srcs, cargoRoom, allowLoad, claimed, dv);
      if (r === 'sent') return true;
      if (r === 'unreachable') break;
    }
  }
  return false;
}

/** Tries to send the truck to serve one need of consumer c. */
function tryNeed(
  ctx: SimContext, truck: Entity, c: Entity, need: Need, srcs: Entity[], cargoRoom: number,
  allowLoad: boolean, claimed: Set<EntityId>, dv: DangerViews,
): 'sent' | 'skip' | 'unreachable' {
  const lists = need.lists;
  const stock = need.into === 'stock';
  // 14a.2: depot stock is only loaded fresh from a source (no leftovers carried from depot to depot).
  if (stock && !allowLoad) return 'skip';
  const onBoard = compatible(truck.ammo, lists);
  // Source candidates with compatible stock, closest to the consumer first.
  let src: Entity | null = null;
  if (cargoRoom > 0) {
    let bd = Infinity;
    for (const s of srcs) {
      if (s === c || availFor(ctx, s, need) <= 0) continue;
      const d = Math.hypot(s.x - c.x, s.y - c.y);
      if (d < bd - EPS) { bd = d; src = s; }
    }
  }
  if (!src && onBoard <= 0) return 'skip';
  if (allowLoad) {
    const avail = onBoard + (src ? Math.min(cargoRoom, availFor(ctx, src, need)) : 0);
    if (avail < Math.min(MIN_LOAD_FRACTION * entityStat(ctx, truck, 'cargo'), need.room) - EPS) return 'skip';
  }
  const route = routeTo(ctx, truck, c);
  if (!route || !inServiceRange(ctx, truck, c)) return 'unreachable';
  const view = dv(truck.side);
  const forced = !stock && starving(ctx, c);
  if (!forced && routeDangerous(view, truck.layer, truck, route)) { if (!stock) blockSupply(ctx, c); return 'unreachable'; }

  truck.deliverToId = c.id;
  delete c.supplyBlocked;
  if (need.into !== 'materials') claimed.add(c.id);
  const atSrc = src !== null && (src.id === truck.homeId || near(truck, src));
  if (src && atSrc) {
    transfer(src.ammo, truck.ammo, loadFor(ctx, src, need, cargoRoom));
  } else if (src && onBoard <= 0) {
    const toSrc = routeTo(ctx, truck, src);
    if (toSrc && (forced || !routeDangerous(view, truck.layer, truck, toSrc))) {
      truck.state = 'loading';
      truck.goalId = src.id;
      setPath(ctx, truck, toSrc);
      return 'sent';
    }
    // Can't reach the depot and nothing on board: try the next consumer / need.
    if (need.into !== 'materials') claimed.delete(c.id);
    truck.deliverToId = null;
    return 'skip';
  }
  truck.state = 'delivering';
  truck.goalId = c.id;
  truck.repathAt = ctx.state.time + CHASE_REPATH;
  setPath(ctx, truck, route);
  return 'sent';
}

/** Surplus push: a nearly full home factory sends a load to an emptier depot. */
function dispatchDepot(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews): boolean {
  const home = alive(ctx, truck.homeId);
  if (!home || home.buildRemaining > 0 || !atHome(ctx, truck, home)) return false;
  if (buildingKind(ctx, home) !== 'factory') return false; // phase 17: depot-homed trucks don't push surplus (no ping-pong)
  const cap = capacityOf(ctx, home);
  if (cap <= 0 || total(home.ammo) <= DEPOT_PUSH_FACTORY_FILL * cap + EPS) return false;
  const depots: { e: Entity; d: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.buildRemaining > 0 || claimed.has(e.id) || !isStore(ctx, e)) continue;
    const dc = storeLimit(ctx, e);
    if (dc <= 0 || total(e.ammo) >= DEPOT_PUSH_DEPOT_FILL * dc - EPS) continue;
    depots.push({ e, d: Math.hypot(e.x - truck.x, e.y - truck.y) });
  }
  depots.sort((a, b) => a.d - b.d || a.e.id - b.e.id);
  for (const { e: depot } of depots) {
    const route = routeTo(ctx, truck, depot);
    if (!route || routeDangerous(dv(truck.side), truck.layer, truck, route)) continue;
    const room = Math.min(
      Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS),
      storeRoom(ctx, depot),
    );
    // Take the most plentiful types first (ties: id order); an airfield only what its aircraft use (13d).
    const ok = storeTypes(ctx, depot);
    const types = Object.keys(home.ammo).filter((t) => !ok || ok.has(t))
      .sort((a, b) => home.ammo[b] - home.ammo[a] || (a < b ? -1 : 1));
    const amounts: Record<string, number> = {};
    let left = room;
    for (const t of types) {
      const n = Math.min(left, Math.floor(home.ammo[t]));
      if (n > 0) { amounts[t] = n; left -= n; }
    }
    if (ok && !Object.keys(amounts).length) continue; // nothing this airfield uses: try the next store
    if (transfer(home.ammo, truck.ammo, amounts) <= 0) return false;
    truck.deliverToId = depot.id;
    claimed.add(depot.id);
    truck.state = 'delivering';
    truck.goalId = depot.id;
    setPath(ctx, truck, route);
    return true;
  }
  return false;
}

/**
 * Top-up (phase 9a+, rules.logistics.topUpStructures): with no real request and no surplus push, a
 * truck standing at its home factory takes a load to the own completed armed structure that is the
 * emptiest (fraction of capacity; ties: nearest, id) below full. One truck per structure (`claimed`),
 * same service-range / danger checks as consumers, MIN_LOAD_FRACTION like any trip.
 */
function dispatchTopUp(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews): boolean {
  const home = alive(ctx, truck.homeId);
  if (!home || home.buildRemaining > 0 || !atHome(ctx, truck, home) || total(home.ammo) < 1) return false;
  const cargoRoom = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS);
  if (cargoRoom <= 0) return false;
  const cands: { e: Entity; frac: number; d: number; lists: string[][]; room: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.kind === 'unit' || e.buildRemaining > 0 || claimed.has(e.id) || !holdsAmmo(ctx, e)) continue;
    const room = freeSpace(ctx, e);
    const lists = needLists(ctx, e);
    if (room <= 0 || !lists.length || compatible(home.ammo, lists) <= 0) continue;
    cands.push({ e, frac: total(e.ammo) / capacityOf(ctx, e), d: Math.hypot(e.x - truck.x, e.y - truck.y), lists, room });
  }
  cands.sort((a, b) => a.frac - b.frac || a.d - b.d || a.e.id - b.e.id);
  const view = dv(truck.side);
  for (const c of cands) {
    const amounts = allocate(home.ammo, c.lists, Math.min(cargoRoom, c.room));
    let n = 0;
    for (const k of Object.values(amounts)) n += k;
    if (n <= 0 || n < Math.min(MIN_LOAD_FRACTION * entityStat(ctx, truck, 'cargo'), c.room) - EPS) continue;
    const route = routeTo(ctx, truck, c.e);
    if (!route || !inServiceRange(ctx, truck, c.e) || routeDangerous(view, truck.layer, truck, route)) continue;
    transfer(home.ammo, truck.ammo, amounts);
    truck.deliverToId = c.e.id;
    claimed.add(c.e.id);
    truck.state = 'delivering';
    truck.goalId = c.e.id;
    truck.repathAt = ctx.state.time + CHASE_REPATH;
    setPath(ctx, truck, route);
    return true;
  }
  return false;
}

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
 * 18a: urgent units (stranded, dry, ammo 0, retreating for fuel/ammo, waiting at a base, player-held below threshold)
 * get tier URGENT_TIER and may pull an empty truck still driving to load. Source = min(trip + SHORTFALL_TILES ×
 * unfilled fraction) over all own factories / depots with stock, minus loads other trucks are already driving to take
 * (pendingLoads). rules.logistics.maxConstructionShare caps trucks on materials jobs. Returning trucks keep dispatching
 * and park at the nearest own source (parkSpot) instead of driving home. Depot stock is split by nearby demand
 * (depotShares: unit ammo capacity + tank sizes, no materials). Units on terrain trucks can't enter are served from the
 * nearest passable tile.
 *
 * Phase 17: any completed building with truckUnit keeps truckCount + extraTrucks (addTruck) trucks — a depot home is
 * a loading source like any depot (no surplus pushes from it); depot stockTarget scales its stock share / store room;
 * a store needing materials for itself (timed upgrade / repair) takes them into entity.materials.
 *
 * All bookkeeping lives on entities (deliverToId, goalId, repathAt, path, pathVersion): no
 * module-level state, so saves are exact.
 */
import type { Side, UnitDef } from './schema';
import type { Command, Entity, EntityId, SimContext, Vec2 } from './types';
import { findPath, nearestRoadTile } from './pathfinding';
import { distTo } from './combat';
import { moveAlongPath, unitRoadMul } from './movement';
import { spawnUnit } from './economy';
import { entityStat, entityWeapons, fuelRuleOn, hasInfiniteAmmo, rtsRules, weaponAmmoTypes } from './stats';
import { isEngineer, materialsNeed, materialsType } from './construction';
import { type DangerView, dangerView, isDangerous, pruneDanger, routeDangerous, routeThreatened } from './danger';
import { type PathMode, minTerrainCost, nearestPassableTile, pathMode, routeCost, terrainCost } from './terrain';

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
function servicePoint(ctx: SimContext, movement: PathMode, target: Entity, reach = SUPPLY_RADIUS): Vec2 | null {
  if (movement === 'air') return { x: target.x, y: target.y };
  let p: Vec2 | null = movement === 'road'
    ? nearestRoadTile(ctx.grid, ctx.defs, { x: target.x, y: target.y })
    : { x: target.x, y: target.y };
  // 18a (playtest B1: two dry tanks in a swamp were never served — no truck path into it): a target standing on terrain
  // the truck can't enter is served from the nearest tile it can (within SUPPLY_RADIUS).
  if (p && movement !== 'road' && target.kind === 'unit') {
    const g = ctx.grid;
    const tx = Math.floor(p.x), ty = Math.floor(p.y);
    if (tx >= 0 && ty >= 0 && tx < g.width && ty < g.height && terrainCost(ctx.defs, movement, g.terrain[ty * g.width + tx]) === null) {
      p = nearestPassableTile(g, ctx.defs, movement, p);
    }
  }
  if (!p || distTo(p.x, p.y, target) > reach + EPS) return null;
  return p;
}

/**
 * Phase 23: hand-over distance of a truck — SUPPLY_RADIUS; a roadOnly truck (heavy truck, never leaves the road) serves a
 * building from the road within ROAD_ONLY_REACH of it.
 */
export const ROAD_ONLY_REACH = 6;
function reachOf(ctx: SimContext, truck: Entity, target: Entity): number {
  return target.kind === 'building' && ctx.defs.units.get(truck.defId)?.roadOnly ? ROAD_ONLY_REACH : SUPPLY_RADIUS;
}

/** Path from the truck to a service point of target, or null if unreachable. */
function routeTo(ctx: SimContext, truck: Entity, target: Entity): Vec2[] | null {
  const mv = movementOf(ctx, truck);
  const reach = reachOf(ctx, truck, target);
  const p = servicePoint(ctx, mv, target, reach);
  if (!p) return null;
  if (mv !== 'air' && distTo(truck.x, truck.y, target) <= reach + EPS &&
      Math.floor(truck.x) === Math.floor(p.x) && Math.floor(truck.y) === Math.floor(p.y)) {
    return [{ x: p.x, y: p.y }];
  }
  return findPath(ctx.grid, ctx.defs, mv, { x: truck.x, y: truck.y }, p, unitRoadMul(ctx, truck));
}

function near(ctx: SimContext, truck: Entity, target: Entity): boolean {
  return distTo(truck.x, truck.y, target) <= reachOf(ctx, truck, target) + EPS;
}

/**
 * Truck is at its home factory: within SUPPLY_RADIUS, or (road trucks of a factory placed
 * far from the road) on the road tile it spawns on.
 */
function atHome(ctx: SimContext, truck: Entity, home: Entity): boolean {
  if (near(ctx, truck, home)) return true;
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
  return p ? findPath(ctx.grid, ctx.defs, mv, { x: truck.x, y: truck.y }, p, unitRoadMul(ctx, truck)) : null;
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
  /** 19a: a reserve top-up above the resupply threshold (topsUp) — not worth a long haul (MINOR_TRIP) */
  minor?: boolean;
  /** phase 23: the store a stock request ('stock') is for (supply links: its feeders give above their own shares only) */
  to?: EntityId;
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
 * 22a: a store with stockTypes (setStockTypes) takes only those. RTS airfield: fuel + the preferred (first) type of each
 * weapon of the side's living aircraft and of aircraft in production (playtest H: airfields filled with HE while planes
 * waited for missiles — their full HE magazines made them ask for nothing).
 */
function storeTypes(ctx: SimContext, store: Entity): Set<string> | null {
  const kept = keptTypes(store);
  if (kept) return new Set(kept);
  if (buildingKind(ctx, store) !== 'airfield') return null;
  if (rtsRules(ctx.world.rules)) return airTypes(ctx, store.side);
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

/** 22a: the types a store keeps by the player's choice (setStockTypes), sorted; null = automatic. */
function keptTypes(store: Entity): string[] | null {
  return store.stockTypes && store.stockTypes.length ? [...store.stockTypes].sort() : null;
}

/** Pure per-tick memo of airTypes / airDemandExists (side → result). Never affects outcomes. */
const airMemo = new WeakMap<object, { tick: number; types: Map<Side, Set<string>>; any: Map<Side, boolean> }>();

function airMemoOf(ctx: SimContext) {
  let m = airMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, types: new Map(), any: new Map() }; airMemo.set(ctx.state, m); }
  return m;
}

/** 22a (RTS): air unit defs of the side — its living aircraft and those in production. */
function sideAircraft(ctx: SimContext, side: Side): { e: Entity | null; def: UnitDef }[] {
  const out: { e: Entity | null; def: UnitDef }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || e.kind !== 'unit' || e.hp <= 0) continue;
    const def = ctx.defs.units.get(e.defId);
    if (def?.movement === 'air' && def.behavior !== 'supply') out.push({ e, def });
  }
  for (const it of ctx.state.sides[side]?.production ?? []) {
    const def = ctx.defs.units.get(it.unitId);
    if (def?.movement === 'air' && def.behavior !== 'supply') out.push({ e: null, def });
  }
  return out;
}

/** 22a (RTS): fuel + the preferred ammo type of every weapon of the side's aircraft (living / in production). */
function airTypes(ctx: SimContext, side: Side): Set<string> {
  const m = airMemoOf(ctx);
  const hit = m.types.get(side);
  if (hit) return hit;
  const out = new Set<string>();
  const ft = fuelType(ctx);
  if (ft) out.add(ft);
  for (const { e, def } of sideAircraft(ctx, side)) {
    if (e) { for (const list of needLists(ctx, e)) out.add(list[0]); continue; }
    for (const w of def.weapons) { const t = ctx.defs.weapons.get(w)?.ammoTypes?.[0]; if (t) out.add(t); }
  }
  m.types.set(side, out);
  return out;
}

/** 22a (RTS): the side has aircraft (living or in production). */
function hasAircraft(ctx: SimContext, side: Side): boolean {
  const m = airMemoOf(ctx);
  let v = m.any.get(side);
  if (v === undefined) { v = sideAircraft(ctx, side).length > 0; m.any.set(side, v); }
  return v;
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
  // 18a: a stranded retreat (sustain: waits for a truck where it is) too — it resumes only at the resume levels.
  return o?.type === 'hold' || (o?.type === 'move' && o.arrived) || e.guardOf !== undefined || e.retreatReason === 'order' ||
    e.strandedFuel !== undefined ||
    // 25f (playtest pt-M: a ready 0.6 trigger never fired — dug-in tanks at 55 % fuel, idle trucks nearby): a formation member
    // dug in (entrench / ambush order, at its spot) is in reserve too
    (e.formation !== undefined && (o?.type === 'entrench' || o?.type === 'ambush') && (o.dug || Math.hypot(o.x - e.x, o.y - e.y) <= 1.5));
}

/** 18a: dispatch tier of urgent unit needs — above construction materials (2). */
export const URGENT_TIER = 3;

/**
 * 18a (playtests A1 / B1: dry tanks waited 200+ s while every truck hauled materials): a unit whose ammo / fuel need goes
 * first — dry (ground unit with an empty tank, or no rounds left at all), stranded, retreating for fuel / ammo, waiting at a
 * base with nothing received, or holding on an explicit order while low (at / below rules.resupplyThreshold).
 */
function urgent(ctx: SimContext, e: Entity): boolean {
  if (e.kind !== 'unit' || e.hp <= 0 || departing(e) || isSupply(ctx, e) || isEngineer(ctx, e)) return false;
  if (e.strandedFuel !== undefined) return true;
  const ft = fuelType(ctx);
  const fcap = ft ? fuelCapacity(ctx, e) : 0;
  if (fcap > 0 && e.layer !== 'air' && e.fuel! <= EPS) return true;
  const acap = holdsAmmo(ctx, e) ? capacityOf(ctx, e) : 0;
  if (acap > 0 && total(e.ammo) <= EPS) return true;
  if (e.state === 'retreating' && (e.retreatReason === 'fuel' || e.retreatReason === 'ammo')) return true;
  if (e.state === 'rearming' && (e.rearmIdle ?? 0) > 1) return true;
  if (e.order?.type === 'hold' && !e.order.system) {
    const thr = ctx.world.rules.resupplyThreshold;
    return (acap > 0 && total(e.ammo) <= thr * acap + EPS) || (fcap > 0 && e.fuel! <= thr * fcap + EPS);
  }
  return false;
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
  const tier = dispatch && e.kind === 'unit' && urgent(ctx, e) ? URGENT_TIER : 0; // 18a
  if (dispatch ? wantsAmmo(ctx, e) : holdsAmmo(ctx, e)) {
    const room = freeSpace(ctx, e);
    const lists = needLists(ctx, e);
    if (room > 0 && lists.length) {
      const n: Need = { lists, room, into: 'ammo', tier };
      if (dispatch && tier < URGENT_TIER && total(e.ammo) > ctx.world.rules.resupplyThreshold * capacityOf(ctx, e) + EPS) n.minor = true;
      out.push(n);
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
      const n: Need = { lists: [[ft]], room, into: 'fuel', tier };
      if (dispatch && tier < URGENT_TIER && e.fuel! > ctx.world.rules.resupplyThreshold * fcap + EPS) n.minor = true;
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

/** Pure per-tick memo of depotDemand (depot id → type → weight). Never affects outcomes. */
const depotMemo = new WeakMap<object, { tick: number; demand: Map<string, Demand> }>();

/** A completed living depot (field depot / cache included; not an airfield, not a plan). */
function liveDepot(ctx: SimContext, d: Entity): boolean {
  return buildingKind(ctx, d) === 'depot' && d.buildRemaining <= 0 && d.hp > 0 && !d.planned;
}

/**
 * 21a (RTS): a completed living airfield with storage and a stock target (setStockTarget) asks for stock like a depot.
 * 22a: without a stock target too, once the side has aircraft (living / in production) or the player chose its types.
 */
function stockAirfield(ctx: SimContext, d: Entity): boolean {
  return buildingKind(ctx, d) === 'airfield' && d.buildRemaining <= 0 && d.hp > 0 && !d.planned &&
    entityStat(ctx, d, 'storage') > 0 && rtsRules(ctx.world.rules) &&
    (d.stockTarget !== undefined || keptTypes(d) !== null || hasAircraft(ctx, d.side));
}

/** 21a (RTS): base weight of a full consumer's capacity in demand shares; the rest of the weight is what it lacks now. */
const DEMAND_BASE = 0.25;
/** 22a (RTS): fuel weighs this many times an ammo refill in storage shares (a dry tank strands the unit; no ammo only silences it). */
export const FUEL_WEIGHT = 2;
/** 22a (RTS): a type's storage share is at most this many full refills of the consumers counted for it (excess → other types). */
export const REFILL_CAP = 2;

/** 22a: demand per type — weight (RTS: unit refills; classic: capacity) and the capacity of the consumers counted (REFILL_CAP). */
interface Demand { w: Map<string, number>; cap: Map<string, number> }

/**
 * 21a: demand weight of entity e per type into dem — classic: capacity / tank (ammo split between its weapons' type lists,
 * each list's part to its first type). 22a (RTS; playtests H/I: rifle rounds — 200 a buggy — crowded fuel out of field
 * depots): in unit refills — (what it lacks / capacity + DEMAND_BASE), each list's part to its first type, fuel × FUEL_WEIGHT.
 */
function addDemand(ctx: SimContext, e: Entity, dem: Demand, types: Set<string> | null): void {
  const rts = rtsRules(ctx.world.rules);
  const put = (t: string, v: number, cap: number) => {
    if (v <= EPS || (types && !types.has(t))) return;
    dem.w.set(t, (dem.w.get(t) ?? 0) + v);
    dem.cap.set(t, (dem.cap.get(t) ?? 0) + cap);
  };
  if (holdsAmmo(ctx, e)) {
    const lists = needLists(ctx, e);
    const cap = capacityOf(ctx, e);
    const v = rts ? (cap > 0 ? DEMAND_BASE + Math.max(0, cap - total(e.ammo)) / cap : 0) : cap;
    for (const list of lists) put(list[0], v / lists.length, cap / lists.length);
  }
  const ft = fuelType(ctx);
  const fc = ft ? fuelCapacity(ctx, e) : 0;
  if (fc > 0 && !departing(e)) put(ft!, rts ? FUEL_WEIGHT * (DEMAND_BASE + Math.max(0, fc - e.fuel!) / fc) : fc, fc);
}

/**
 * 18a: demand near depot d (≤ DEPOT_NEED_RADIUS from its edge) per type, sorted by type (addDemand of each own entity there).
 * Construction materials are not stocked (phase 14a counted them while a site was near; a depot's own upgrade / repair
 * materials go to entity.materials, 17a).
 */
function depotDemand(ctx: SimContext, d: Entity, links = true, depth = 0): Demand {
  let m = depotMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, demand: new Map() }; depotMemo.set(ctx.state, m); }
  const linked = links ? linkTarget(ctx, d) : null;
  const key = `${d.id}${linked ? '' : '|own'}`;
  const hit = m.demand.get(key);
  if (hit) return hit;
  const dem: Demand = { w: new Map(), cap: new Map() };
  for (const e of Object.values(ctx.state.entities)) {
    if (e === d || e.side !== d.side || e.hp <= 0 || distTo(e.x, e.y, d) > DEPOT_NEED_RADIUS + EPS) continue;
    addDemand(ctx, e, dem, null); // 21a: RTS — weighted by what the units lack (playtest G: 50 fuel for 4 tanks short of 300)
  }
  // phase 23 (rules.logistics.supplyLinks): a storage feeding another one also stocks for what that one (and its own
  // downstream chain) needs — its demand is added, so stock flows factory → A → B along the links.
  if (linked && depth < LINK_DEPTH_MAX) {
    const down = linkedDemand(ctx, linked, depth + 1);
    for (const [t, v] of down.w) dem.w.set(t, (dem.w.get(t) ?? 0) + v);
    for (const [t, v] of down.cap) dem.cap.set(t, (dem.cap.get(t) ?? 0) + v);
  }
  const out: Demand = { w: new Map([...dem.w].filter(([, v]) => v > EPS).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), cap: dem.cap };
  m.demand.set(key, out);
  return out;
}

/** 14a.2: types used near depot d, sorted (18a: the types with demand, depotDemand — no materials). */
export function depotUsedTypes(ctx: SimContext, d: Entity): string[] {
  return [...depotDemand(ctx, d).w.keys()];
}

/**
 * 18a: per used type, its share of depot d's storage at the normal fill (stockTarget 1): storage × the type's part of the
 * nearby demand (depotDemand; 22a RTS: refill-capped, splitShares). stockTarget scales it (depotNeed). For UI: requesting =
 * stock < DEPOT_REQUEST_FILL × (stockTarget ?? 1) × share.
 */
export function depotShares(ctx: SimContext, d: Entity, links = true): Record<string, number> {
  const dem = depotDemand(ctx, d, links);
  return splitShares(ctx, capacityOf(ctx, d), [...dem.w.keys()], dem);
}

/**
 * 19a: storage of depot d split between the side's used types (no construction materials) — 21a: weighted by the whole
 * side's demand (addDemand over all its units / towers: fuel is usually the biggest), evenly if there is none.
 */
function evenShares(ctx: SimContext, d: Entity): Record<string, number> {
  const mat = materialsType(ctx);
  const types = [...usedTypes(ctx, d.side)].filter((t) => t !== mat).sort();
  return splitShares(ctx, capacityOf(ctx, d), types, sideWeights(ctx, d.side, new Set(types)));
}

/**
 * 21a: cap split between types by weights (sum > 0), else evenly. 22a (RTS): a type's share is at most REFILL_CAP × the
 * capacity of the consumers counted for it (a few SPAA don't get a third of a depot); the excess goes to the other types by
 * their weights (water-filling), and is left empty when every type is capped.
 */
function splitShares(ctx: SimContext, cap: number, types: string[], dem: Demand): Record<string, number> {
  const out: Record<string, number> = {};
  let sum = 0;
  for (const t of types) sum += dem.w.get(t) ?? 0;
  if (sum <= EPS || !rtsRules(ctx.world.rules)) {
    for (const t of types) out[t] = sum > EPS ? (cap * (dem.w.get(t) ?? 0)) / sum : cap / types.length;
    return out;
  }
  const limit = (t: string): number => { const c = dem.cap.get(t) ?? 0; return c > EPS ? REFILL_CAP * c : Infinity; };
  let open = types.filter((t) => (dem.w.get(t) ?? 0) > EPS);
  for (const t of types) out[t] = 0;
  let left = cap;
  for (let guard = 0; guard <= types.length && open.length && left > EPS; guard++) {
    let ws = 0;
    for (const t of open) ws += dem.w.get(t)!;
    const capped = open.filter((t) => out[t] + (left * dem.w.get(t)!) / ws > limit(t) + EPS);
    if (!capped.length) { for (const t of open) out[t] += (left * dem.w.get(t)!) / ws; left = 0; break; }
    for (const t of capped) { left -= limit(t) - out[t]; out[t] = limit(t); }
    open = open.filter((t) => !capped.includes(t));
  }
  return out;
}

/** Pure per-tick memo of sideWeights (key side|types). Never affects outcomes. */
const sideMemo = new WeakMap<object, { tick: number; w: Map<string, Demand> }>();

/** 21a: demand (addDemand) of all of the side's units / towers (air: only aircraft when `air`), restricted to types. */
function sideWeights(ctx: SimContext, side: Side, types: Set<string>, air = false): Demand {
  let m = sideMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, w: new Map() }; sideMemo.set(ctx.state, m); }
  const key = `${side}|${air ? 1 : 0}|${[...types].sort().join(',')}`;
  const hit = m.w.get(key);
  if (hit) return hit;
  const dem: Demand = { w: new Map(), cap: new Map() };
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || e.hp <= 0 || (air && (e.kind !== 'unit' || ctx.defs.units.get(e.defId)?.movement !== 'air'))) continue;
    addDemand(ctx, e, dem, types);
  }
  m.w.set(key, dem);
  return dem;
}

/**
 * 21a: stock shares of a stock airfield: its store types (fuel + aircraft ammo; 22a: or its stockTypes) by the side's
 * aircraft demand (22a: none → by the whole side's demand for those types).
 */
function airfieldShares(ctx: SimContext, d: Entity): Record<string, number> {
  const st = storeTypes(ctx, d);
  const types = [...(st ?? [])].sort();
  if (!types.length) return {};
  const set = new Set(types);
  let dem = sideWeights(ctx, d.side, set, true);
  if (keptTypes(d) && ![...dem.w.values()].some((v) => v > EPS)) dem = sideWeights(ctx, d.side, set);
  return splitShares(ctx, capacityOf(ctx, d), types, dem);
}

/**
 * 22a: shares of a store with stockTypes (setStockTypes): its whole storage split between those types by the nearby demand
 * for them, or (none near) by the whole side's demand, evenly if none at all.
 */
function keptShares(ctx: SimContext, d: Entity, kept: string[], links = true): Record<string, number> {
  const near = depotDemand(ctx, d, links);
  const dem = kept.some((t) => (near.w.get(t) ?? 0) > EPS) ? near : sideWeights(ctx, d.side, new Set(kept));
  return splitShares(ctx, capacityOf(ctx, d), kept, dem);
}

/**
 * 19a: shares depot d asks / keeps stock for: by nearby demand (depotShares); RTS worlds, no demand near and the player
 * set a stock target (setStockTarget) — evenly between the side's used types, so a depot built ahead of the army is
 * stocked before it arrives. 22a: stockTypes — only those (keptShares; it asks even with no stock target).
 */
function requestShares(ctx: SimContext, d: Entity, links = true): Record<string, number> {
  if (stockAirfield(ctx, d)) return airfieldShares(ctx, d); // 21a
  const kept = keptTypes(d);
  if (kept) return keptShares(ctx, d, kept, links);
  const sh = depotShares(ctx, d, links);
  if (d.stockTarget === undefined || Object.keys(sh).length || !rtsRules(ctx.world.rules)) return sh;
  return evenShares(ctx, d);
}

/**
 * 19a: per-type limits of what deliveries / pushes / leftovers may put into depot d (× stockTarget): its demand shares;
 * RTS worlds with no demand near — an even split (playtests D/E: depots filled up with 250 AP shells or 100 materials,
 * no room left for fuel). Empty = no limit (classic). 22a: stockTypes — only those; a stock airfield — its shares.
 */
function limitShares(ctx: SimContext, d: Entity): Record<string, number> {
  if (stockAirfield(ctx, d)) return airfieldShares(ctx, d);
  const kept = keptTypes(d);
  if (kept) return keptShares(ctx, d, kept);
  const sh = depotShares(ctx, d);
  if (Object.keys(sh).length || !rtsRules(ctx.world.rules)) return sh;
  return evenShares(ctx, d);
}

/** 22a: per-type delivery limits of store e ({} = none): a depot (limitShares), a stock airfield, a store with stockTypes. */
function storeLimits(ctx: SimContext, e: Entity): Record<string, number> {
  return liveDepot(ctx, e) || stockAirfield(ctx, e) || (keptTypes(e) && isStore(ctx, e)) ? limitShares(ctx, e) : {};
}

/**
 * 14a.2: stock request of depot d. Each used type's share is storage / number of used types; the depot
 * asks (dispatch) when some type is below DEPOT_REQUEST_FILL of its share and takes every used type up to
 * its share (the emptiest first, bounded by free space). Non-dispatch (unloading): anything below share.
 */
function depotNeed(ctx: SimContext, d: Entity, dispatch: boolean): Need | null {
  if (!liveDepot(ctx, d) && !stockAirfield(ctx, d)) return null;
  // 18a: each type's share follows the nearby demand (depotShares) instead of storage / number of types; 19a: requestShares
  const shares = requestShares(ctx, d);
  const types = Object.keys(shares);
  const cap = capacityOf(ctx, d);
  if (!types.length || cap <= 0) return null;
  // Phase 17: stockTarget (setStockTarget) scales the per-type share it fills up to (0 = asks for nothing).
  const target = d.stockTarget ?? 1;
  if (target <= 0) return null;
  const share = (t: string) => shares[t] * target;
  const stock = (t: string) => d.ammo[t] ?? 0;
  if (dispatch && !types.some((t) => stock(t) < DEPOT_REQUEST_FILL * share(t) - EPS)) return null;
  // the emptiest (as a fraction of its share) first
  const order = [...types].sort((a, b) => stock(a) / share(a) - stock(b) / share(b) || (a < b ? -1 : 1));
  let free = freeSpace(ctx, d);
  const caps: Record<string, number> = {};
  const lists: string[][] = [];
  let room = 0;
  for (const t of order) {
    const k = Math.min(free, Math.floor(share(t) - stock(t) + EPS));
    if (k <= 0) continue;
    caps[t] = k;
    lists.push([t]);
    room += k;
    free -= k;
  }
  return room > 0 ? { lists, room, into: 'stock', tier: -1, caps, to: d.id } : null;
}

/**
 * 25h (pt3 P/O/Q/N: airfields sat at 0 fuel for most of the game while refineries were full — their stock request, tier −1,
 * lost every dispatch to some ground unit's need): a stock airfield is starving when one of its kept types (fuel / its
 * aircraft's ammo, requestShares) is below this fraction of its share × stockTarget.
 */
export const AIR_STARVE_FILL = 0.25;

/** 25h: a stock airfield (RTS) starving for a type its aircraft use (AIR_STARVE_FILL); false for anything else. */
function starvedAirfield(ctx: SimContext, d: Entity): boolean {
  if (!stockAirfield(ctx, d)) return false;
  const target = d.stockTarget ?? 1;
  if (target <= 0) return false;
  const shares = requestShares(ctx, d);
  for (const t in shares) if (shares[t] > EPS && (d.ammo[t] ?? 0) < AIR_STARVE_FILL * shares[t] * target - EPS) return true;
  return false;
}

/** 25h: a starving airfield nobody serves ranks above the other urgent requests (like supplyPriority high) after this long (s). */
export const AIR_STARVE_WAIT = 60;

/** 25h: per tick, airStarvedSince of every stock airfield follows starvedAirfield (set when it starts, cleared when it ends). */
function trackStarved(ctx: SimContext): void {
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind !== 'building') continue;
    if (starvedAirfield(ctx, e)) e.airStarvedSince ??= ctx.state.time;
    else if (e.airStarvedSince !== undefined) delete e.airStarvedSince;
  }
}

/** 25h: dispatch rank bonus of a starving airfield's urgent-tier request: +1 once it has starved AIR_STARVE_WAIT s. */
function starveRank(ctx: SimContext, e: Entity, n: Need): number {
  return n.into === 'stock' && n.tier >= URGENT_TIER && e.airStarvedSince !== undefined &&
    ctx.state.time - e.airStarvedSince >= AIR_STARVE_WAIT - EPS ? 1 : 0;
}

/**
 * 25h: a truck of the side other than `except` is already driving / loading / unloading for store e — a starving airfield gets
 * one truck at a time at the urgent tier (fair to ground units: a steady stream, not every truck), the rest as a normal request.
 */
function storeServed(ctx: SimContext, e: Entity, except: Entity): boolean {
  for (const t of Object.values(ctx.state.entities)) {
    if (t !== except && t.deliverToId === e.id && t.side === e.side && t.hp > 0 && isSupply(ctx, t)) return true;
  }
  return false;
}

/**
 * 14a.2: rounds of type t source s may give to a depot stock request. A factory: all. A depot: only above its
 * own share of t if it uses t itself (so feeding one depot never makes another one ask — no ping-pong), else all.
 */
function spareFor(ctx: SimContext, s: Entity, t: string, n?: Need): number {
  const have = Math.floor((s.ammo[t] ?? 0) + EPS);
  if (buildingKind(ctx, s) !== 'depot') return have;
  // phase 23: feeding its link target, a depot keeps only its own share (the stock it holds for that target is given)
  const own = n?.to !== undefined && linkTarget(ctx, s)?.id === n.to;
  const shares = requestShares(ctx, s, !own); // 19a: a pre-stocked depot keeps its stock too
  if (shares[t] === undefined) return have;
  return Math.max(0, Math.floor(have - shares[t] + EPS)); // 18a: its demand-weighted share
}

/** How much source s can give to need n (stock requests: capped per type, see spareFor). */
function availFor(ctx: SimContext, s: Entity, n: Need): number {
  if (!n.caps) return compatible(stockView(ctx, s, n.tier >= URGENT_TIER), n.lists); // 23d: link reserve
  let k = 0;
  for (const [t] of n.lists) k += Math.min(n.caps[t], spareFor(ctx, s, t, n));
  return k;
}

/** What a truck with `room` free cargo loads from s for need n. */
function loadFor(ctx: SimContext, s: Entity, n: Need, room: number): Record<string, number> {
  if (!n.caps) return allocate(stockView(ctx, s, n.tier >= URGENT_TIER), n.lists, room); // 23d: link reserve
  const out: Record<string, number> = {};
  let left = Math.floor(room);
  for (const [t] of n.lists) {
    if (left <= 0) break;
    const k = Math.min(left, n.caps[t], spareFor(ctx, s, t, n));
    if (k > 0) { out[t] = k; left -= k; }
  }
  return out;
}

/**
 * 14a.2: a depot completed this tick ('built' event) gets rules.startAmmo.builtStructures of its storage, split between
 * the types used near it by their demand-weighted shares (18a; none near: evenly between the side's weapon types + fuel).
 */
function stockNewDepots(ctx: SimContext): void {
  for (const ev of ctx.events) {
    if (ev.type !== 'built') continue;
    const d = ctx.state.entities[ev.entityId];
    if (!d || !liveDepot(ctx, d)) continue;
    const frac = ctx.world.rules.startAmmo.builtStructures;
    // 22a (RTS): its delivery limits (near demand, stockTypes, else the side's demand — not an even split of every type)
    const shares = rtsRules(ctx.world.rules) ? limitShares(ctx, d) : depotShares(ctx, d);
    let parts: [string, number][] = Object.entries(shares).map(([t, sh]) => [t, frac * sh]);
    if (!parts.length) {
      const mat = materialsType(ctx);
      const types = [...usedTypes(ctx, d.side)].filter((t) => t !== mat).sort();
      parts = types.map((t) => [t, frac * capacityOf(ctx, d) / types.length]);
    }
    let free = freeSpace(ctx, d);
    for (const [t, n] of parts) {
      const k = Math.min(Math.floor(n + EPS), free);
      if (k > 0) { add(d.ammo, t, k); free -= k; }
    }
  }
}

/** 22a (RTS): a store short of room for the types it keeps scraps other types at this rate (rounds / s, cost refunded). */
export const STORE_SCRAP_RATE = 2;

/**
 * 22a (RTS; playtest I: a field depot sat on 127 rifle rounds next to 6 tanks, no room for fuel; airfields full of HE): a
 * store (depot, stock airfield, store with stockTypes) whose free space can't take what its kept types still lack (shares ×
 * stockTarget − stock) scraps the type it holds most of that has no share, STORE_SCRAP_RATE / s, refunding the cost — like a
 * full factory recycling (19a). Trucks may still take such stock away first (spareFor gives all of it).
 */
function scrapJunk(ctx: SimContext): void {
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind !== 'building' || !isStore(ctx, e) || e.hp <= 0 || total(e.ammo) <= EPS) continue;
    const lim = storeLimits(ctx, e);
    const types = Object.keys(lim);
    if (!types.length) continue;
    const tgt = e.stockTarget ?? 1;
    let lack = 0;
    for (const t of types) lack += Math.max(0, lim[t] * tgt - (e.ammo[t] ?? 0));
    const short = lack - (capacityOf(ctx, e) - total(e.ammo));
    if (short < 1 - EPS) continue;
    let junk: string | null = null;
    for (const t of Object.keys(e.ammo).sort()) {
      if (lim[t] !== undefined || (e.ammo[t] ?? 0) <= EPS) continue;
      if (!junk || e.ammo[t] > e.ammo[junk] + EPS) junk = t;
    }
    if (!junk) continue;
    const k = Math.min(e.ammo[junk], STORE_SCRAP_RATE * ctx.dt, short);
    take(e.ammo, junk, k);
    const side = ctx.state.sides[e.side];
    if (side) side.money += k * (ctx.defs.ammoTypes.get(junk)?.cost ?? 0);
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
    if (n.into === 'stock' && n.caps && rtsRules(ctx.world.rules)) {
      // 22a (RTS; playtest H: an airfield claimed by a fuel truck got nothing else for minutes): a stock request takes more
      // than one truck — reduced by what other trucks already bring there.
      const r = stockOpen(ctx, e, truck, n);
      // 25h: a starving airfield nobody serves yet asks at the urgent tier (one truck at a time; supplyPriority ranks it
      // among the urgent ones)
      if (r && starvedAirfield(ctx, e) && !storeServed(ctx, e, truck)) r.tier = URGENT_TIER;
      if (r) out.push(r);
      continue;
    }
    if (n.into !== 'materials') { if (!claimed.has(e.id)) out.push(n); continue; }
    const room = n.room - materialsInTransit(ctx, e.id, truck);
    if (room > 0) out.push({ ...n, room });
  }
  return out;
}

/**
 * 22a: stock request n of store e minus what the side's other trucks bring there: cargo of those driving / unloading there
 * per type, and the free cargo room of those still loading for it (types unknown yet: taken off the total). Null = covered.
 */
function stockOpen(ctx: SimContext, e: Entity, truck: Entity, n: Need): Need | null {
  const caps = { ...n.caps! };
  let loadingRoom = 0;
  for (const t of Object.values(ctx.state.entities)) {
    if (t === truck || t.deliverToId !== e.id || t.side !== e.side || t.hp <= 0 || !isSupply(ctx, t)) continue;
    if (t.state === 'loading') { loadingRoom += Math.max(0, Math.floor(entityStat(ctx, t, 'cargo') - total(t.ammo) + EPS)); continue; }
    for (const k in t.ammo) if (caps[k] !== undefined) caps[k] = Math.max(0, caps[k] - Math.floor(t.ammo[k] + EPS));
  }
  const lists: string[][] = [];
  let room = 0;
  for (const [t] of n.lists) if (caps[t] > 0) { lists.push([t]); room += caps[t]; }
  room -= loadingRoom;
  if (room <= 0 || !lists.length) return null;
  return { ...n, lists, room, caps };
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
  return e.stockTarget !== undefined && (buildingKind(ctx, e) === 'depot' || stockAirfield(ctx, e)) ? Math.floor(cap * e.stockTarget + EPS) : cap;
}

/** Phase 17: room a store has for deliveries / surplus pushes (freeSpace, bounded by its stock target). */
function storeRoom(ctx: SimContext, e: Entity): number {
  return Math.max(0, Math.min(freeSpace(ctx, e), Math.floor(storeLimit(ctx, e) - total(e.ammo) + EPS)));
}

// ---------------------------------------------------------------- phase 23: supply tools (each switchable for A/B)

/** Phase 23: a supply chain is followed at most this many links deep (cycles are refused by setSupplyLink anyway). */
const LINK_DEPTH_MAX = 8;

function rule23(ctx: SimContext, k: 'attachments' | 'supplyLinks' | 'priorities'): boolean {
  return ctx.world.rules.logistics[k] === true;
}

/** Phase 23: a bulkOnly truck (heavy truck) — only storage → storage jobs (stock requests, surplus pushes). */
function bulkOnly(ctx: SimContext, truck: Entity): boolean {
  return !!ctx.defs.units.get(truck.defId)?.bulkOnly;
}

/** Phase 23: a factory / depot that trucks load at (a link source). */
function linkSourceKind(ctx: SimContext, e: Entity): boolean {
  const k = buildingKind(ctx, e);
  return (k === 'factory' || k === 'depot') && entityStat(ctx, e, 'storage') > 0;
}

/** Phase 23: a depot / airfield with storage (a link target: it receives stock). */
function linkTargetKind(ctx: SimContext, e: Entity): boolean {
  const k = buildingKind(ctx, e);
  return (k === 'depot' || k === 'airfield') && entityStat(ctx, e, 'storage') > 0;
}

/** Phase 23 (rules.logistics.supplyLinks): the storage `a` feeds (setSupplyLink), or null (none / rule off / gone). */
export function linkTarget(ctx: SimContext, a: Entity): Entity | null {
  if (a.supplyLink === undefined || !rule23(ctx, 'supplyLinks')) return null;
  const b = alive(ctx, a.supplyLink);
  return b && b.side === a.side && b.kind === 'building' ? b : null;
}

/** Pure per-tick memo: link target id → its feeders (completed own sources linked to it, id order). */
const feederMemo = new WeakMap<object, { tick: number; by: Map<EntityId, Entity[]> }>();

/** Phase 23: completed living own factories / depots feeding store b (setSupplyLink), id order; [] with the rule off. */
export function feedersOf(ctx: SimContext, b: Entity): Entity[] {
  if (!rule23(ctx, 'supplyLinks')) return [];
  let m = feederMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) {
    m = { tick: ctx.state.tick, by: new Map() };
    feederMemo.set(ctx.state, m);
    for (const a of Object.values(ctx.state.entities)) {
      if (a.supplyLink === undefined || a.hp <= 0 || a.buildRemaining > 0 || a.planned) continue;
      const t = linkTarget(ctx, a);
      if (!t) continue;
      let l = m.by.get(t.id);
      if (!l) { l = []; m.by.set(t.id, l); }
      l.push(a);
    }
  }
  return m.by.get(b.id) ?? [];
}

/**
 * Phase 23: demand a link target b passes up to its feeder: what is used near it (depotDemand, its own downstream links
 * included); a stock airfield — its aircraft's types (side air demand); stockTypes — only those.
 */
function linkedDemand(ctx: SimContext, b: Entity, depth: number): Demand {
  if (stockAirfield(ctx, b)) return sideWeights(ctx, b.side, storeTypes(ctx, b) ?? new Set(), true);
  const dem = depotDemand(ctx, b, true, depth);
  const kept = keptTypes(b);
  if (!kept) return dem;
  const out: Demand = { w: new Map(), cap: new Map() };
  for (const t of kept) {
    if ((dem.w.get(t) ?? 0) > EPS) { out.w.set(t, dem.w.get(t)!); out.cap.set(t, dem.cap.get(t) ?? 0); }
  }
  return out.w.size ? out : sideWeights(ctx, b.side, new Set(kept));
}

/**
 * Phase 23 (supplyLinks): sources tried first for need n of consumer c — a link target's stock request: its feeders; a unit /
 * tower within DEPOT_NEED_RADIUS of a link target: that store and its feeders (no far pulls while the chain has stock).
 * Null = no preference. Only members of `srcs` (sources with stock).
 */
function preferredSources(ctx: SimContext, c: Entity, n: Need, srcs: Entity[]): Entity[] | null {
  if (!rule23(ctx, 'supplyLinks') || n.into === 'materials') return null;
  const pick = new Set<Entity>();
  if (n.into === 'stock') {
    for (const f of feedersOf(ctx, c)) pick.add(f);
  } else {
    for (const b of Object.values(ctx.state.entities)) {
      if (b.side !== c.side || b.kind !== 'building' || b === c || !linkTargetKind(ctx, b)) continue;
      const fs = feedersOf(ctx, b);
      if (!fs.length || distTo(c.x, c.y, b) > DEPOT_NEED_RADIUS + EPS) continue;
      pick.add(b);
      for (const f of fs) pick.add(f);
    }
  }
  if (!pick.size) return null;
  const out = srcs.filter((s) => pick.has(s));
  return out.length ? out : null;
}

/**
 * Phase 23 (rules.logistics.priorities): dispatch rank of a consumer — high 1, normal 0, low −1 (rule off: 0).
 * 23d: a high-priority store in danger (storeInDanger) ranks −1 — danger avoidance beats its priority; its feeders (which stock
 * for it) are served instead.
 */
function prioRank(ctx: SimContext, e: Entity, dv?: DangerViews): number {
  if (!e.supplyPriority || !rule23(ctx, 'priorities')) return 0;
  if (e.supplyPriority === 'high' && dv && e.kind === 'building' && storeInDanger(ctx, e, dv)) return -1;
  return e.supplyPriority === 'high' ? 1 : e.supplyPriority === 'low' ? -1 : 0;
}

/** Phase 23 (rules.logistics.attachments): living own units truck is attached to; null = in the common pool. */
export function groupOf(ctx: SimContext, truck: Entity): Entity[] | null {
  if (!truck.attachedTo?.length || !rule23(ctx, 'attachments')) return null;
  const out: Entity[] = [];
  for (const id of truck.attachedTo) {
    const u = ctx.state.entities[id];
    if (u && u.hp > 0 && u.side === truck.side && u.kind === 'unit') out.push(u);
  }
  return out.length ? out : null;
}

/** Pure per-tick memo: unit id → its attached living trucks. */
const attachMemo = new WeakMap<object, { tick: number; by: Map<EntityId, EntityId[]> }>();

/** Phase 23: the unit has a living attached truck (its requests go to that truck first). 23d: not one away ≥ ATTACH_AWAY_MAX s. */
function hasAttached(ctx: SimContext, u: Entity): boolean {
  if (!rule23(ctx, 'attachments')) return false;
  let m = attachMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) {
    m = { tick: ctx.state.tick, by: new Map() };
    attachMemo.set(ctx.state, m);
    for (const t of Object.values(ctx.state.entities)) {
      if (!t.attachedTo?.length || t.hp <= 0 || !isSupply(ctx, t) || !attachedAvailable(ctx, t)) continue; // 23d
      for (const id of t.attachedTo) {
        let l = m.by.get(id);
        if (!l) { l = []; m.by.set(id, l); }
        l.push(t.id);
      }
    }
  }
  return m.by.has(u.id);
}

/**
 * Phase 23: dead / foreign ids leave attachedTo (empty → back to the pool); a supply link to a gone storage is dropped.
 * Runs every tick whatever the rules (no field, nothing to do — classic worlds untouched).
 */
function prune23(ctx: SimContext): void {
  for (const e of Object.values(ctx.state.entities)) {
    if (e.attachedTo) {
      const keep = e.attachedTo.filter((id) => {
        const u = ctx.state.entities[id];
        return !!u && u.hp > 0 && u.side === e.side && u.kind === 'unit';
      });
      if (keep.length !== e.attachedTo.length) {
        if (keep.length) e.attachedTo = keep;
        else detach(ctx, e);
      }
    }
    if (e.supplyLink !== undefined) {
      const b = alive(ctx, e.supplyLink);
      if (!b || b.side !== e.side) delete e.supplyLink;
    }
  }
}

/** Phase 23: a heavy (bulkOnly) or attached truck — not counted / reserved for construction materials. */
function outOfPool23(ctx: SimContext, t: Entity): boolean {
  return bulkOnly(ctx, t) || groupOf(ctx, t) !== null;
}

function detach(ctx: SimContext, t: Entity): void {
  delete t.attachedTo;
  delete t.attachAwaySince;
  if (t.state === 'idle') { delete t.path; t.pathIndex = 0; }
  t.repathAt = ctx.state.time;
}

/** Phase 23: an attached truck below this cargo fraction goes to refill for its group when it has nothing to deliver. */
export const ATTACH_REFILL = 0.5;
/** Phase 23: an idle attached truck waits this far (tiles) behind its group's centre — tried in this order (23d: was 5, 4, 6, 8). */
export const FOLLOW_DIST = [8, 6, 10, 12];
/** 23d: ...while a member fights or a visible threat is near the group. */
export const FOLLOW_DIST_COMBAT = [14, 12, 16, 18];
/** 23d: a waiting spot must lie this many tiles beyond a visible threat's range. */
const FOLLOW_THREAT_CLEAR = 3;
/** 23d: an attached truck away from its group (loading / far / busy elsewhere) this long (s) lets pool trucks serve the group. */
export const ATTACH_AWAY_MAX = 30;
/** 23d: an idle attached truck within this distance of its group's centre is with it (tiles). */
const ATTACH_NEAR = 20;
/** 23d: a depot feeding another keeps this fraction of its target chain's part of its shares from units / trucks passing by. */
export const LINK_RESERVE = 0.5;
/** 23d: a store damaged within this many seconds, or with a visible threat / danger mark within reach + STORE_DANGER_MARGIN, is in danger. */
export const STORE_DANGER_TIME = 30;
const STORE_DANGER_MARGIN = 4;
/** 23d: an idle pool truck drops leftovers at a store at most this far away (tiles, straight line). */
export const LEFTOVER_RADIUS = 80;
/** 23d: ...and drives there only with at least this fraction of its cargo on board (less is dropped only on the spot). */
export const LEFTOVER_TRIP_MIN = 0.1;
/** Phase 23: ...and doesn't move while within this distance of that spot (tiles). */
export const FOLLOW_SLACK = 1.5;
/** Phase 23: a visible threat within its range + this many tiles of the group's centre pushes the waiting spot away from it. */
const FOLLOW_THREAT_MARGIN = 8;

/** 23d: what one need list of the group lacks now (lack) and holds when full (cap) — fuel is one list [fuel]. */
interface GroupNeed { list: string[]; lack: number; cap: number }

/** 23d: the group's needs per type list (weapon lists without construction materials; fuel), sorted by list key. */
function groupNeeds(ctx: SimContext, grp: Entity[]): GroupNeed[] {
  const by = new Map<string, GroupNeed>();
  const put = (list: string[], lack: number, cap: number) => {
    const k = list.join(',');
    const g = by.get(k);
    if (g) { g.lack += lack; g.cap += cap; } else by.set(k, { list, lack, cap });
  };
  const ft = fuelType(ctx);
  const mat = materialsType(ctx);
  for (const u of grp) {
    if (holdsAmmo(ctx, u)) {
      const lists = needLists(ctx, u).map((l) => l.filter((x) => x !== mat)).filter((l) => l.length);
      const cap = capacityOf(ctx, u);
      const lack = Math.max(0, cap - total(u.ammo));
      for (const l of lists) put(l, lack / lists.length, cap / lists.length);
    }
    const fc = ft ? fuelCapacity(ctx, u) : 0;
    if (fc > 0) put([ft!], Math.max(0, fc - u.fuel!), fc);
  }
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, g]) => g);
}

/** 23d: weight of a group need in a reserve load — what it lacks; a group short of nothing (< 1 in all): its capacity. */
function needWeights(gn: GroupNeed[]): number[] {
  let lack = 0;
  for (const g of gn) lack += g.lack;
  return gn.map((g) => (lack >= 1 - EPS ? g.lack : g.cap));
}

/**
 * Phase 23: per type, how much of a load of `room` for the group goes to it. 23d (playtest J: attached trucks loaded the
 * shells the nearest source had while their tanks ran dry): split by what the group lacks (fuel first when that is what it
 * is short of; full group — by capacity as before), each list's part from its types in preference order that `stock` has;
 * the rest only to lists with weight (no filling up with types nobody lacks).
 */
export function groupLoad(ctx: SimContext, grp: Entity[], stock: Record<string, number>, room: number): Record<string, number> {
  const gn = groupNeeds(ctx, grp);
  const w = needWeights(gn);
  let sum = 0;
  for (const x of w) sum += x;
  const out: Record<string, number> = {};
  if (sum <= EPS || room < 1) return out;
  let left = Math.floor(room + EPS);
  const avail = (t: string) => Math.floor((stock[t] ?? 0) - (out[t] ?? 0) + EPS);
  const takeFrom = (list: string[], want: number) => {
    for (const t of list) {
      if (want <= 0 || left <= 0) return;
      const k = Math.min(want, left, avail(t));
      if (k > 0) { out[t] = (out[t] ?? 0) + k; want -= k; left -= k; }
    }
  };
  gn.forEach((g, i) => { if (w[i] > EPS) takeFrom(g.list, Math.floor((room * w[i]) / sum + EPS)); });
  const order = gn.map((g, i) => ({ g, w: w[i] })).filter((x) => x.w > EPS).sort((a, b) => b.w - a.w);
  for (const { g } of order) takeFrom(g.list, left);
  return out;
}

/** 23d: cargo of the truck the group can use for what it lacks now (each list up to its lack, preferred types first). */
function cargoFit(ctx: SimContext, gn: GroupNeed[], cargo: Record<string, number>): number {
  const left: Record<string, number> = { ...cargo };
  let fit = 0;
  for (const g of [...gn].sort((a, b) => b.lack - a.lack)) {
    let want = g.lack;
    for (const t of g.list) {
      if (want <= EPS) break;
      const k = Math.min(want, left[t] ?? 0);
      if (k > EPS) { left[t] -= k; want -= k; fit += k; }
    }
  }
  return fit;
}

/** 23d: cargo of types no group list with weight (needWeights) uses — dropped at a source when the truck swaps its load. */
function groupJunk(ctx: SimContext, gn: GroupNeed[], cargo: Record<string, number>): Record<string, number> {
  const w = needWeights(gn);
  const used = new Set<string>();
  gn.forEach((g, i) => { if (w[i] > EPS) for (const t of g.list) used.add(t); });
  const out: Record<string, number> = {};
  for (const t of Object.keys(cargo).sort()) if (!used.has(t) && cargo[t] >= 1 - EPS) out[t] = Math.floor(cargo[t] + EPS);
  return out;
}

/**
 * 23d: what store s takes of `cargo` as leftovers: a factory up to its free storage (types it doesn't make are recycled,
 * 19a); a depot up to its free room within its delivery limits (limitShares × stockTarget, storeTypes). Others: nothing.
 */
function dropAmounts(ctx: SimContext, s: Entity, cargo: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  const k = buildingKind(ctx, s);
  if (s.hp <= 0 || s.buildRemaining > 0 || s.planned || (k !== 'factory' && !liveDepot(ctx, s))) return out;
  let left = k === 'factory' ? freeSpace(ctx, s) : storeRoom(ctx, s);
  const shares = k === 'factory' ? null : storeLimits(ctx, s);
  const ok = k === 'factory' ? null : storeTypes(ctx, s);
  const tgt = s.stockTarget ?? 1;
  for (const t of Object.keys(cargo).sort()) {
    if (left <= 0) break;
    if (ok && !ok.has(t)) continue;
    let lim = Infinity;
    if (shares && Object.keys(shares).length) {
      if (shares[t] === undefined) continue;
      lim = Math.max(0, Math.floor(shares[t] * tgt - (s.ammo[t] ?? 0) + EPS));
    }
    const n = Math.min(left, Math.floor(cargo[t] + EPS), lim);
    if (n > 0) { out[t] = n; left -= n; }
  }
  return out;
}

/** 23d: an attached truck at source src drops its junk there (what src takes); returns its free room then (null: not attached). */
function dropJunkAt(ctx: SimContext, truck: Entity, src: Entity): number | null {
  const grp = groupOf(ctx, truck);
  if (!grp) return null;
  transfer(truck.ammo, src.ammo, dropAmounts(ctx, src, groupJunk(ctx, groupNeeds(ctx, grp), truck.ammo)));
  return Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS);
}

/** Phase 23 / 23d: an attached truck's reserve plan at source s: junk it drops there and what it loads (groupLoad). */
function groupSwap(ctx: SimContext, truck: Entity, grp: Entity[], s: Entity): { drop: Record<string, number>; load: Record<string, number> } {
  const gn = groupNeeds(ctx, grp);
  const drop = dropAmounts(ctx, s, groupJunk(ctx, gn, truck.ammo));
  const room = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + total(drop) + EPS);
  return { drop, load: groupLoad(ctx, grp, stockView(ctx, s, false), room) };
}

function centreOf(grp: Entity[]): Vec2 {
  const ground = grp.filter((u) => u.layer !== 'air');
  const g = ground.length ? ground : grp;
  let x = 0, y = 0;
  for (const u of g) { x += u.x; y += u.y; }
  return { x: x / g.length, y: y / g.length };
}

/**
 * Phase 23: an idle attached truck short of cargo (< ATTACH_REFILL) drives to load a reserve for its group. Encoded as
 * 'loading' with deliverToId = the truck itself (handled in loadForGroup). True = sent.
 * 23d: also when its cargo doesn't fit what the group lacks (unmet ≥ MIN_LOAD_FRACTION of the cargo) and it carries junk
 * (types nobody in the group lacks) it can swap at a source. Source: like tryNeed — trip (truck → source → group) +
 * SHORTFALL_TILES × the unfilled part of the wanted load, from any own factory / depot that gives at least
 * min(MIN_LOAD_FRACTION of the cargo, the wanted load) (so the near front depot of the chain beats the far factory);
 * a depot feeding another keeps its link reserve (stockView).
 */
function refillAttached(ctx: SimContext, truck: Entity, grp: Entity[], dv: DangerViews): boolean {
  const cap = entityStat(ctx, truck, 'cargo');
  const gn = groupNeeds(ctx, grp);
  let lack = 0;
  for (const g of gn) lack += g.lack;
  const free = Math.floor(cap - total(truck.ammo) + EPS);
  const unmet = lack - cargoFit(ctx, gn, truck.ammo);
  const junk = total(groupJunk(ctx, gn, truck.ammo));
  const low = total(truck.ammo) < ATTACH_REFILL * cap - EPS;
  const swap = junk >= 1 && unmet >= MIN_LOAD_FRACTION * cap - EPS && free + junk >= MIN_LOAD_FRACTION * cap - EPS;
  if (!low && !swap) return false;
  const c = centreOf(grp);
  const cands: { s: Entity; d: number }[] = [];
  for (const s of sources(ctx, truck)) {
    const { drop, load } = groupSwap(ctx, truck, grp, s);
    const room = free + total(drop);
    const n = total(load);
    const want = Math.max(1, Math.min(room, lack >= 1 ? unmet : room));
    if (n < 1 || n < Math.min(MIN_LOAD_FRACTION * cap, want) - EPS) continue;
    const trip = (atHome(ctx, truck, s) ? 0 : Math.hypot(s.x - truck.x, s.y - truck.y)) + Math.hypot(c.x - s.x, c.y - s.y);
    cands.push({ s, d: trip + SHORTFALL_TILES * (1 - Math.min(n, want) / want) });
  }
  cands.sort((a, b) => a.d - b.d || a.s.id - b.s.id);
  for (const { s } of cands) {
    if (atHome(ctx, truck, s)) {
      const { drop, load } = groupSwap(ctx, truck, grp, s);
      transfer(truck.ammo, s.ammo, drop);
      transfer(s.ammo, truck.ammo, load);
      return false; // loaded on the spot: keep following
    }
    const route = routeHome(ctx, truck, s);
    if (!route || unsafe(ctx, dv, truck, route, 0, false)) continue;
    truck.state = 'loading';
    truck.deliverToId = truck.id;
    truck.goalId = s.id;
    truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
    setPath(ctx, truck, route);
    return true;
  }
  return false;
}

/** Phase 23: 'loading' of an attached truck's own reserve (deliverToId = itself, refillAttached). */
function loadForGroup(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews): void {
  const src = alive(ctx, truck.goalId);
  const grp = groupOf(ctx, truck);
  const back = () => { goIdle(truck); truck.repathAt = ctx.state.time; };
  if (!src || !grp) { back(); return; }
  if (!atHome(ctx, truck, src)) {
    if (truck.path && unsafe(ctx, dv, truck, truck.path, truck.pathIndex ?? 0, false)) { back(); return; }
    if (ctx.state.time + EPS >= (truck.repathAt ?? 0)) {
      // a member asking on the way: serve it (dispatch picks a source for that need)
      truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
      const saved = { goalId: truck.goalId, path: truck.path, pathIndex: truck.pathIndex, pathVersion: truck.pathVersion };
      truck.deliverToId = null;
      if (dispatchConsumer(ctx, truck, claimed, true, dv)) return;
      Object.assign(truck, saved);
      truck.state = 'loading';
      truck.deliverToId = truck.id;
    }
    const done = truck.path ? moveAlongPath(ctx, truck, entityStat(ctx, truck, 'speed')) : true;
    if (!atHome(ctx, truck, src)) { if (done) back(); return; }
  }
  const { drop, load } = groupSwap(ctx, truck, grp, src); // 23d: junk off, what the group lacks on
  transfer(truck.ammo, src.ammo, drop);
  transfer(src.ammo, truck.ammo, load);
  back();
}

/** 23d: a unit fighting now — engaging, or a weapon with a target. */
function inCombat(e: Entity): boolean {
  return e.state === 'engaging' || e.weapons.some((w) => w.targetId != null);
}

/**
 * Phase 23: where an idle attached truck waits — FOLLOW_DIST tiles from the group's centre towards the nearest own factory /
 * depot (else its home), bent away from visible threats near the group; the first such spot (in FOLLOW_DIST order) that is
 * passable and out of danger. It re-paths when the spot moved; it stays put when none is safe.
 * 23d (playtest J: 5 of 6 attached trucks died at the front): farther back (FOLLOW_DIST 8+; FOLLOW_DIST_COMBAT 12+ while a
 * member fights or a threat is near) and never within a visible threat's range + FOLLOW_THREAT_CLEAR.
 */
function followGroup(ctx: SimContext, truck: Entity, grp: Entity[], dv: DangerViews): void {
  const c = centreOf(grp);
  let anchor: Entity | null = null, ad = Infinity;
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.kind !== 'building' || e.hp <= 0 || e.buildRemaining > 0) continue;
    const k = buildingKind(ctx, e);
    if (k !== 'factory' && k !== 'depot') continue;
    const d = Math.hypot(e.x - c.x, e.y - c.y);
    if (d < ad - EPS) { anchor = e; ad = d; }
  }
  anchor ??= alive(ctx, truck.homeId);
  let dx = (anchor ? anchor.x : truck.x) - c.x, dy = (anchor ? anchor.y : truck.y) - c.y;
  let len = Math.hypot(dx, dy);
  if (len > EPS) { dx /= len; dy /= len; } else { dx = 0; dy = 0; }
  const view = dv(truck.side);
  let near = false;
  for (const t of view.threats) {
    const d = Math.hypot(c.x - t.x, c.y - t.y);
    if (d <= t.r + FOLLOW_THREAT_MARGIN) near = true;
    if (d > EPS && d <= t.r + FOLLOW_THREAT_MARGIN) { dx += (c.x - t.x) / d; dy += (c.y - t.y) / d; }
  }
  len = Math.hypot(dx, dy);
  if (len <= EPS) return; // standing on the group's centre with no direction: stay
  dx /= len; dy /= len;
  const mv = movementOf(ctx, truck);
  const g = ctx.grid;
  const clear = (q: Vec2) => !view.threats.some((t) => t.layers.includes(truck.layer) && Math.hypot(q.x - t.x, q.y - t.y) <= t.r + FOLLOW_THREAT_CLEAR);
  const dists = near || grp.some(inCombat) ? FOLLOW_DIST_COMBAT : FOLLOW_DIST;
  let spot: Vec2 | null = null;
  for (const dist of dists) {
    const p = { x: Math.min(g.width - 0.5, Math.max(0.5, c.x + dx * dist)), y: Math.min(g.height - 0.5, Math.max(0.5, c.y + dy * dist)) };
    const q = mv === 'air' ? p : mv === 'road' ? nearestRoadTile(g, ctx.defs, p) : nearestPassableTile(g, ctx.defs, mv, p);
    if (!q || Math.hypot(q.x - p.x, q.y - p.y) > 3 || isDangerous(view, truck.layer, q.x, q.y) || !clear(q)) continue;
    spot = q;
    break;
  }
  if (!spot) { delete truck.path; return; }
  if (Math.hypot(truck.x - spot.x, truck.y - spot.y) <= FOLLOW_SLACK) { delete truck.path; return; }
  const end = truck.path?.[truck.path.length - 1];
  if (end && Math.hypot(end.x - spot.x, end.y - spot.y) <= FOLLOW_SLACK && !pathDangerous(truck, dv)) return;
  const route = findPath(g, ctx.defs, mv, { x: truck.x, y: truck.y }, spot, unitRoadMul(ctx, truck));
  if (route && !routeDangerous(view, truck.layer, truck, route)) setPath(ctx, truck, route);
  else delete truck.path;
}

/**
 * 23d: per tick, an attached truck that is neither idle near its group (ATTACH_NEAR) nor delivering to a member is away
 * (attachAwaySince); away ≥ ATTACH_AWAY_MAX — the pool may serve the group's normal needs (hasAttached ignores it).
 */
function trackAttached(ctx: SimContext): void {
  for (const t of Object.values(ctx.state.entities)) {
    if (!t.attachedTo) continue;
    const grp = groupOf(ctx, t);
    if (!grp || t.hp <= 0) { delete t.attachAwaySince; continue; }
    const c = centreOf(grp);
    const here = (t.state === 'idle' || !t.state) ? Math.hypot(t.x - c.x, t.y - c.y) <= ATTACH_NEAR
      : (t.state === 'delivering' || t.state === 'unloading') && t.deliverToId != null && t.attachedTo.includes(t.deliverToId);
    if (here) delete t.attachAwaySince;
    else t.attachAwaySince ??= ctx.state.time;
  }
}

/** 23d: attached truck t still counts for its group (not away for ATTACH_AWAY_MAX s or more). */
function attachedAvailable(ctx: SimContext, t: Entity): boolean {
  return t.attachAwaySince === undefined || ctx.state.time - t.attachAwaySince < ATTACH_AWAY_MAX - EPS;
}

/**
 * 23d (supplyLinks; playtest J: middle depots of a chain drained to 0 by units / trucks passing by): per type, the part of a
 * depot's stock it keeps for its link target — LINK_RESERVE × its shares' part that is the target chain's demand. Null = none.
 */
export function linkReserve(ctx: SimContext, s: Entity): Record<string, number> | null {
  if (!rule23(ctx, 'supplyLinks') || buildingKind(ctx, s) !== 'depot' || !linkTarget(ctx, s)) return null;
  const all = depotDemand(ctx, s, true);
  const own = depotDemand(ctx, s, false);
  const sh = requestShares(ctx, s, true);
  const tgt = s.stockTarget ?? 1;
  const out: Record<string, number> = {};
  for (const t of Object.keys(sh).sort()) {
    const w = all.w.get(t) ?? 0;
    if (w <= EPS) continue;
    const part = Math.max(0, w - (own.w.get(t) ?? 0)) / w;
    const r = Math.floor(LINK_RESERVE * sh[t] * tgt * part + EPS);
    if (r > 0) out[t] = r;
  }
  return Object.keys(out).length ? out : null;
}

/** 23d: stock of source s a non-stock load may take — a linked depot keeps its link reserve unless the need is urgent. */
function stockView(ctx: SimContext, s: Entity, urgentNeed: boolean): Record<string, number> {
  if (urgentNeed) return s.ammo;
  const r = linkReserve(ctx, s);
  if (!r) return s.ammo;
  const out: Record<string, number> = {};
  for (const [t, k] of Object.entries(s.ammo)) {
    const v = k - (r[t] ?? 0);
    if (v > EPS) out[t] = v;
  }
  return out;
}

/**
 * 23d (priorities; sp-K: 'high' on the front depot pulled trucks to the most exposed depot, both lost): a store in danger —
 * damaged within STORE_DANGER_TIME s, or a visible threat / a danger mark within its range (radius) + STORE_DANGER_MARGIN.
 */
function storeInDanger(ctx: SimContext, e: Entity, dv: DangerViews): boolean {
  if (e.lastDamagedAt !== undefined && ctx.state.time - e.lastDamagedAt < STORE_DANGER_TIME - EPS) return true;
  const v = dv(e.side);
  if (v.threats.some((t) => distTo(t.x, t.y, e) <= t.r + STORE_DANGER_MARGIN)) return true;
  return v.marks.some((m) => distTo(m.x, m.y, e) <= v.radius + STORE_DANGER_MARGIN);
}

/** 23d: distance of (x, y) from the side's nearest own completed factory (where a supply chain starts; none → 0). */
function rearDist(ctx: SimContext, side: Side, x: number, y: number): number {
  let best = Infinity;
  for (const f of Object.values(ctx.state.entities)) {
    if (f.side !== side || f.hp <= 0 || f.buildRemaining > 0 || buildingKind(ctx, f) !== 'factory') continue;
    best = Math.min(best, Math.hypot(f.x - x, f.y - y));
  }
  return Number.isFinite(best) ? best : 0;
}

/** 23d: a heavy truck's leftovers never go back down the chain — only to stores at least this close to the rear minus this. */
const FORWARD_SLACK = 5;

/**
 * 23d (heavy truck batching; pt-J: #91 took 85 fuel back to #56): leftovers after a store delivery go forward — along
 * `from`'s supply links first, then to the nearest other store farther from the rear (rearDist) that takes some of them
 * (dropAmounts); never backwards. True = sent (delivering).
 */
function forwardDrop(ctx: SimContext, truck: Entity, from: Entity | null, claimed: Set<EntityId>, dv: DangerViews): boolean {
  if (total(truck.ammo) < 1) return false;
  const base = from ? rearDist(ctx, truck.side, from.x, from.y) : rearDist(ctx, truck.side, truck.x, truck.y);
  const cands: Entity[] = [];
  let x = from ? linkTarget(ctx, from) : null;
  for (let i = 0; x && i < LINK_DEPTH_MAX; i++) { if (liveDepot(ctx, x)) cands.push(x); x = linkTarget(ctx, x); }
  const rest: { e: Entity; d: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e === from || cands.includes(e) || !liveDepot(ctx, e)) continue;
    if (rearDist(ctx, truck.side, e.x, e.y) + FORWARD_SLACK < base - EPS) continue;
    rest.push({ e, d: Math.hypot(e.x - truck.x, e.y - truck.y) });
  }
  rest.sort((a, b) => a.d - b.d || a.e.id - b.e.id);
  for (const r of rest) cands.push(r.e);
  for (const s of cands) {
    if (total(dropAmounts(ctx, s, truck.ammo)) < 1) continue;
    const route = routeTo(ctx, truck, s);
    if (!route || routeDangerous(dv(truck.side), truck.layer, truck, route)) continue;
    truck.deliverToId = s.id;
    claimed.add(s.id);
    truck.state = 'delivering';
    truck.goalId = s.id;
    truck.repathAt = ctx.state.time + CHASE_REPATH;
    setPath(ctx, truck, route);
    return true;
  }
  return false;
}

/**
 * 23d (RTS; pt-J: a truck sat on 40 materials for 600 s, another on 100 fuel near HQ): an idle pool truck no job wants its
 * cargo for drops it at the nearest own factory / depot within LEFTOVER_RADIUS that takes some (dropAmounts; on the spot,
 * or drives there 'returning' — unloaded on arrival). A heavy truck only forward (forwardDrop). True = acted.
 */
function dropLeftovers(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews): boolean {
  if (total(truck.ammo) < 1) return false;
  if (bulkOnly(ctx, truck)) return forwardDrop(ctx, truck, null, claimed, dv);
  const cands: { e: Entity; d: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.kind !== 'building') continue;
    const d = Math.hypot(e.x - truck.x, e.y - truck.y);
    if (d > LEFTOVER_RADIUS + EPS || total(dropAmounts(ctx, e, truck.ammo)) < 1) continue;
    cands.push({ e, d });
  }
  cands.sort((a, b) => a.d - b.d || a.e.id - b.e.id);
  const worthTrip = total(truck.ammo) >= LEFTOVER_TRIP_MIN * entityStat(ctx, truck, 'cargo') - EPS;
  for (const { e } of cands) {
    if (atHome(ctx, truck, e)) { transfer(truck.ammo, e.ammo, dropAmounts(ctx, e, truck.ammo)); return true; }
    if (!worthTrip) continue; // a few rounds left: not worth a trip (they go with the next job)
    const route = routeHome(ctx, truck, e);
    if (!route || routeDangerous(dv(truck.side), truck.layer, truck, route)) continue;
    truck.state = 'returning';
    truck.deliverToId = null;
    truck.goalId = e.id;
    truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
    setPath(ctx, truck, route);
    return true;
  }
  return false;
}

/**
 * 23d (heavy truck, supplyLinks; pt-J / sp-K: heavies idled 600 s while front depots starved): with no request to serve, a
 * heavy truck restocks a supply chain — the farthest link target (a store with feeders) whose stock is short of its shares
 * (non-dispatch depotNeed, minus what other trucks bring) by at least MIN_LOAD_FRACTION of its cargo, loaded at the
 * target's feeders first (tryNeed / preferredSources).
 */
function dispatchChain(ctx: SimContext, truck: Entity, claimed: Set<EntityId>, dv: DangerViews): boolean {
  if (!rule23(ctx, 'supplyLinks')) return false;
  const cap = entityStat(ctx, truck, 'cargo');
  const room = Math.floor(cap - total(truck.ammo) + EPS);
  if (room < MIN_LOAD_FRACTION * cap - EPS) return false;
  const cands: { e: Entity; n: Need; d: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.kind !== 'building' || !feedersOf(ctx, e).length) continue;
    let n = depotNeed(ctx, e, false);
    if (n && rtsRules(ctx.world.rules)) n = stockOpen(ctx, e, truck, n);
    if (!n || n.room < MIN_LOAD_FRACTION * cap - EPS) continue;
    cands.push({ e, n, d: Math.hypot(e.x - truck.x, e.y - truck.y) });
  }
  cands.sort((a, b) => b.d - a.d || a.e.id - b.e.id);
  if (!cands.length) return false;
  const srcs = sources(ctx, truck);
  const pending = pendingLoads(ctx, truck);
  for (const { e, n } of cands) {
    if (tryNeed(ctx, truck, e, n, srcs, pending, room, true, claimed, dv) === 'sent') return true;
  }
  return false;
}

/**
 * 23d: a heavy truck loading for store `to` also takes what the stores further down `to`'s supply chain lack (non-dispatch
 * depotNeed): one trip restocks several depots, leftovers go forward (forwardDrop).
 */
function chainNeed(ctx: SimContext, to: Entity, n: Need): Need {
  if (!n.caps) return n;
  const caps = { ...n.caps };
  const lists = n.lists.map((l) => [...l]);
  let room = n.room;
  let x = linkTarget(ctx, to);
  for (let i = 0; x && i < LINK_DEPTH_MAX; i++) {
    const d = depotNeed(ctx, x, false);
    if (d?.caps) {
      for (const [t] of d.lists) {
        if (caps[t] === undefined) { caps[t] = 0; lists.push([t]); }
        caps[t] += d.caps[t];
        room += d.caps[t];
      }
    }
    x = linkTarget(ctx, x);
  }
  return { ...n, caps, lists, room };
}

// ---------------------------------------------------------------- phase 23: commands (economy.ts check)

/** attachTrucks (rules.logistics.attachments): own supply trucks (not bulkOnly, no passengers) follow / serve own units. */
export function attachTrucksCommand(ctx: SimContext, cmd: Extract<Command, { type: 'attachTrucks' }>): string | null {
  if (!rule23(ctx, 'attachments')) return 'attachments disabled';
  if (!Array.isArray(cmd.truckIds) || !cmd.truckIds.length) return 'no trucks';
  const trucks: Entity[] = [];
  let why: string | null = null;
  for (const id of cmd.truckIds) {
    const t = ctx.state.entities[id as EntityId];
    if (!t || t.side !== cmd.side || t.hp <= 0) { why ??= 'not your entity'; continue; }
    if (!isSupply(ctx, t)) { why ??= 'not a supply truck'; continue; }
    if (bulkOnly(ctx, t)) { why ??= 'heavy trucks cannot be attached'; continue; }
    if (t.carrying !== undefined) { why ??= 'truck carries passengers'; continue; }
    if (!trucks.includes(t)) trucks.push(t);
  }
  if (!trucks.length) return why ?? 'no trucks';
  if (cmd.unitIds === null || (Array.isArray(cmd.unitIds) && cmd.unitIds.length === 0)) {
    for (const t of trucks) detach(ctx, t);
    return null;
  }
  if (!Array.isArray(cmd.unitIds)) return 'no units to attach to';
  const ids: EntityId[] = [];
  for (const id of cmd.unitIds) {
    const u = ctx.state.entities[id as EntityId];
    if (!u || u.side !== cmd.side || u.hp <= 0 || u.kind !== 'unit' || isSupply(ctx, u) || ids.includes(u.id)) continue;
    ids.push(u.id);
  }
  if (!ids.length) return 'no units to attach to';
  for (const t of trucks) {
    t.attachedTo = [...ids];
    delete t.attachAwaySince;
    // a truck heading back to park (or waiting) joins its group now; a trip in progress is finished first
    if (t.state === 'returning' || t.state === 'idle' || !t.state) goIdle(t);
    t.repathAt = ctx.state.time;
  }
  return null;
}

/** 25e: a truck joining a formation drops a trip whose target / source lies farther than this from its group (tiles). */
export const FORMATION_TRIP_MAX = 40;

/**
 * 25e (playtest pt-L: trucks of a supply formation first finished a 276-tile materials run): an attached truck that is
 * loading for / delivering to something outside its group, with that target (or its loading source) farther than `max`
 * from `centre`, drops the trip and rejoins the group now (keeps its cargo; startReturn → idle with the group). True if dropped.
 */
export function dropFarTrip(ctx: SimContext, truck: Entity, centre: Vec2, max = FORMATION_TRIP_MAX): boolean {
  if (truck.state !== 'loading' && truck.state !== 'delivering') return false;
  const to = truck.deliverToId;
  if (to == null || to === truck.id || truck.attachedTo?.includes(to)) return false;
  const far = (id: EntityId | null | undefined): boolean => {
    const e = id != null ? ctx.state.entities[id] : undefined;
    return !!e && Math.hypot(e.x - centre.x, e.y - centre.y) > max + EPS;
  };
  if (!far(to) && !(truck.state === 'loading' && far(truck.goalId))) return false;
  startReturn(ctx, truck);
  return true;
}

/** setSupplyLink (rules.logistics.supplyLinks): own factory / depot fromId feeds own depot / airfield toId (null = unlink). */
export function supplyLinkCommand(ctx: SimContext, cmd: Extract<Command, { type: 'setSupplyLink' }>): string | null {
  if (!rule23(ctx, 'supplyLinks')) return 'supply links disabled';
  const own = (e: Entity | undefined): e is Entity => !!e && e.side === cmd.side && e.kind === 'building' && (e.hp > 0 || !!e.planned);
  const a = ctx.state.entities[cmd.fromId];
  if (!own(a)) return 'not your entity';
  if (!linkSourceKind(ctx, a)) return 'not a storage';
  if (cmd.toId === null || cmd.toId === undefined) { delete a.supplyLink; return null; }
  const b = ctx.state.entities[cmd.toId];
  if (!own(b)) return 'not your entity';
  if (!linkTargetKind(ctx, b)) return 'not a storage';
  if (a === b) return 'cannot link a storage to itself';
  let x: Entity | undefined = b;
  for (let i = 0; x && i < 1000; i++) {
    if (x.supplyLink === undefined) break;
    if (x.supplyLink === a.id) return 'supply link would make a cycle';
    x = ctx.state.entities[x.supplyLink];
  }
  a.supplyLink = b.id;
  return null;
}

/** setSupplyPriority (rules.logistics.priorities): own units (not trucks), armed structures, depots / airfields. */
export function supplyPriorityCommand(ctx: SimContext, cmd: Extract<Command, { type: 'setSupplyPriority' }>): string | null {
  if (!rule23(ctx, 'priorities')) return 'priorities disabled';
  if (cmd.priority !== 'high' && cmd.priority !== 'normal' && cmd.priority !== 'low') return 'invalid priority';
  if (!Array.isArray(cmd.entityIds) || !cmd.entityIds.length) return 'cannot set priority here';
  const ok: Entity[] = [];
  let why: string | null = null;
  for (const id of cmd.entityIds) {
    const e = ctx.state.entities[id as EntityId];
    if (!e || e.side !== cmd.side || (e.hp <= 0 && !e.planned)) { why ??= 'not your entity'; continue; }
    const fits = e.kind === 'unit' ? !isSupply(ctx, e) : linkTargetKind(ctx, e) || holdsAmmo(ctx, e) || (e.buildRemaining > 0 && entityWeapons(ctx, e).length > 0);
    if (!fits) { why ??= 'cannot set priority here'; continue; }
    if (!ok.includes(e)) ok.push(e);
  }
  if (!ok.length) return why ?? 'cannot set priority here';
  for (const e of ok) {
    if (cmd.priority === 'normal') delete e.supplyPriority;
    else e.supplyPriority = cmd.priority;
  }
  return null;
}

// ---------------------------------------------------------------- per tick

/** Lazily built per-side danger views for this tick. */
type DangerViews = (side: Side) => DangerView;

export function updateLogistics(ctx: SimContext): void {
  pruneDanger(ctx);
  prune23(ctx); // phase 23: attachments / links to the dead
  if (rule23(ctx, 'attachments')) trackAttached(ctx); // 23d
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
    // 18a: a plan (hp 0) waiting for materials is a live consumer — its danger timer must run (playtest B1: a mark froze
    // materials for a plan for good, SUPPLY_BLOCK_MAX never reached).
    if ((e.supplyBlocked || e.supplyBlockedSince !== undefined) && ((e.hp <= 0 && !e.planned) || !isConsumer(ctx, e))) {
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
  if (rtsRules(ctx.world.rules)) scrapJunk(ctx); // 22a
  if (rtsRules(ctx.world.rules)) trackStarved(ctx); // 25h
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
  // 19a (RTS; playtest D: an empty truck claimed a howitzer and drove 80 tiles to load 1 shell while a truck with 74 shells
  // idled next to it): idle trucks with cargo on board pick their jobs first, then everyone in id order.
  const rts = rtsRules(ctx.world.rules);
  const loaded = (t: Entity) => rts && t.state === 'idle' && total(t.ammo) > 0;
  // 20a: a transport truck with passengers / boarders on their way (carrying set) is out of logistics (manual orders only)
  const trucks = Object.values(ctx.state.entities).filter((t) => isSupply(ctx, t) && t.hp > 0 && t.carrying === undefined);
  // phase 23: attached trucks first (their group's requests are theirs before the pool's)
  const attached = trucks.filter((t) => groupOf(ctx, t) !== null);
  for (const t of attached) updateTruck(ctx, t, claimed, dv, reserve);
  const done = new Set(attached);
  const first = trucks.filter((t) => !done.has(t) && loaded(t));
  for (const t of first) if (t.hp > 0 && ctx.state.entities[t.id] === t) updateTruck(ctx, t, claimed, dv, reserve);
  for (const t of first) done.add(t);
  for (const t of trucks) if (!done.has(t) && t.hp > 0 && ctx.state.entities[t.id] === t) updateTruck(ctx, t, claimed, dv, reserve);
}

/**
 * 19a (RTS): a land / road truck doesn't chase a flying aircraft — it serves one only while it is on the ground (rearming
 * at an airfield, or parked: idle).
 */
function chaseable(ctx: SimContext, truck: Entity, c: Entity): boolean {
  if (c.kind !== 'unit' || c.layer !== 'air' || truck.layer === 'air' || !rtsRules(ctx.world.rules)) return true;
  return c.state === 'rearming' || c.state === 'idle';
}

/** 19a: a minor need (reserve top-up) is served only from a source within this trip (truck → source → consumer, tiles). */
export const MINOR_TRIP = 50;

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
        if (t.side === side && t.hp > 0 && isSupply(ctx, t) && !outOfPool23(ctx, t)) set.add(t.id);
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
 * 22a (setStockTypes): ammo types store e may be told to keep — the side's used types (weapons of its ammo holders + fuel),
 * the preferred types of its aircraft (also in production), and for an airfield the weapon types of the aircraft it
 * launches; never construction materials.
 */
export function stockableTypes(ctx: SimContext, e: Entity): Set<string> {
  const out = new Set(usedTypes(ctx, e.side));
  for (const t of airTypes(ctx, e.side)) out.add(t);
  if (buildingKind(ctx, e) === 'airfield') {
    for (const u of ctx.defs.units.values()) {
      if (u.movement !== 'air' || u.requiresBuilding !== e.defId) continue;
      for (const w of u.weapons) for (const t of ctx.defs.weapons.get(w)?.ammoTypes ?? []) out.add(t);
    }
  }
  const mat = materialsType(ctx);
  if (mat) out.delete(mat);
  return out;
}

/**
 * Auto production targets for factory f (phase 9a), per type of `produces`: the side's open requests
 * this factory can serve plus a base share storage / number of used types (phase 12: only types the
 * side uses, see usedTypes, get a base share). A need's room is split evenly between its type lists;
 * each list's share goes to the first type of the list this factory makes.
 */
function autoTargets(ctx: SimContext, f: Entity, types: string[], demand: Need[], used: Set<string>): number[] {
  if (rtsRules(ctx.world.rules)) return autoTargets19(ctx, f, types, demand, used);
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

/** 19a: auto production never aims at more than this fraction of a factory's storage in construction materials. */
export const AUTO_MATERIALS_MAX = 0.5;
/** 19a: part of the storage split evenly between the used types; the rest follows the open requests. */
const AUTO_BASE_PART = 0.5;

/**
 * 19a (RTS worlds; playtests C/E: a refinery ended 400/400 materials, 0 fuel — construction requests stacked on top of the
 * base share, so materials always had the largest deficit): targets sum to the storage. AUTO_BASE_PART of it is split
 * evenly between the used types, the rest by the open requests (a need's room split between its lists, each list's part
 * to the first type this factory makes); construction materials are capped at AUTO_MATERIALS_MAX of the storage (the
 * excess goes to the other types by their requests, or evenly). No request at all → everything evenly.
 */
function autoTargets19(ctx: SimContext, f: Entity, types: string[], demand: Need[], used: Set<string>): number[] {
  const cap = capacityOf(ctx, f);
  const n = types.filter((t) => used.has(t)).length;
  const req = types.map(() => 0);
  for (const nd of demand) {
    const share = nd.room / nd.lists.length;
    for (const list of nd.lists) {
      const t = list.find((x) => types.includes(x));
      if (t !== undefined) req[types.indexOf(t)] += share;
    }
  }
  let sum = 0;
  for (const r of req) sum += r;
  const basePart = sum > EPS ? AUTO_BASE_PART : 1;
  // 22a (playtest I: an ammo factory held 276 aa_flak for 2–3 SPAA): the base part follows the side's consumers' capacity
  // per type (AUTO_FLOOR of it still evenly), not an even split per type.
  const base = baseWeights(ctx, f.side, types, used);
  const target = types.map((t, i) => (used.has(t) && n ? basePart * cap * base[i] : 0) + (sum > EPS ? ((1 - basePart) * cap * req[i]) / sum : 0));
  const mi = types.indexOf(materialsType(ctx) ?? '');
  const max = AUTO_MATERIALS_MAX * cap;
  if (mi >= 0 && target[mi] > max + EPS && types.length > 1) {
    const extra = target[mi] - max;
    target[mi] = max;
    // the excess goes to the other wanted types (by their own target)
    let rest = 0;
    types.forEach((_, i) => { if (i !== mi) rest += target[i]; });
    if (rest > EPS) types.forEach((_, i) => { if (i !== mi) target[i] += (extra * target[i]) / rest; });
  }
  return target;
}

/** 22a: part of auto production's base share split evenly between the used types (the rest by consumers' capacity). */
export const AUTO_FLOOR = 0.25;

/**
 * 22a: fractions (sum 1 over the used types of `types`) of a factory's base share: AUTO_FLOOR evenly, the rest by the side's
 * capacity for each type — each ammo holder's capacity split between its weapons' lists, a list's part to its first type
 * this factory makes; fuel: tank sizes; construction materials (no holders) as the mean of the others. No capacity → evenly.
 */
function baseWeights(ctx: SimContext, side: Side, types: string[], used: Set<string>): number[] {
  const idx = types.map((t, i) => (used.has(t) ? i : -1)).filter((i) => i >= 0);
  const out = types.map(() => 0);
  if (!idx.length) return out;
  const w = types.map(() => 0);
  const ft = fuelType(ctx);
  const fi = ft ? types.indexOf(ft) : -1;
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== side || e.hp <= 0) continue;
    if (holdsAmmo(ctx, e)) {
      const lists = needLists(ctx, e);
      const cap = capacityOf(ctx, e);
      for (const list of lists) {
        const t = list.find((x) => types.includes(x));
        if (t !== undefined) w[types.indexOf(t)] += cap / lists.length;
      }
    }
    if (fi >= 0) w[fi] += fuelCapacity(ctx, e);
  }
  const mi = types.indexOf(materialsType(ctx) ?? '');
  if (mi >= 0 && used.has(types[mi])) {
    let s = 0, k = 0;
    for (const i of idx) if (i !== mi && w[i] > EPS) { s += w[i]; k++; }
    w[mi] = k ? s / k : 0;
  }
  let sum = 0;
  for (const i of idx) sum += w[i];
  for (const i of idx) out[i] = AUTO_FLOOR / idx.length + (sum > EPS ? ((1 - AUTO_FLOOR) * w[i]) / sum : (1 - AUTO_FLOOR) / idx.length);
  return out;
}

/**
 * 19a (RTS worlds): a full factory that can't make the type it wants (largest deficit ≥ 1, or its pinned type) scraps one
 * unit of construction materials or of a type it doesn't make (leftovers), whichever is most above its target (≥ 1 over;
 * types it doesn't make have target 0), refunding its cost — a
 * refinery full of materials nobody fetches goes back to fuel (also after setProduction). Returns true if room was made.
 */
function recycle(ctx: SimContext, f: Entity, types: string[], target: number[] | null, want: number): boolean {
  if (!rtsRules(ctx.world.rules) || want < 0) return false;
  const tgt = (t: string): number => {
    const i = types.indexOf(t);
    if (i < 0) return 0;
    return target ? target[i] : capacityOf(ctx, f);
  };
  const wt = types[want];
  if (tgt(wt) - (f.ammo[wt] ?? 0) < 1 - EPS) return false;
  const mat = materialsType(ctx);
  let best: string | null = null, bx = 1 - EPS;
  for (const t of Object.keys(f.ammo).sort()) {
    // only construction materials (no depot stocks them, they pile up) or types this factory doesn't make (leftovers)
    if (t === wt || (t !== mat && types.includes(t))) continue;
    const x = (f.ammo[t] ?? 0) - tgt(t);
    if (x > bx) { best = t; bx = x; }
  }
  if (!best) return false;
  take(f.ammo, best, 1);
  const side = ctx.state.sides[f.side];
  side.money += ctx.defs.ammoTypes.get(best)?.cost ?? 0;
  return true;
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
    if (space <= 0 && !rtsRules(ctx.world.rules)) { blocked = true; break; }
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
    if (space <= 0) {
      // 19a: full — scrap a surplus unit of another type to make room for the wanted one, else blocked
      if (!recycle(ctx, f, types, target, k)) { blocked = true; break; }
      space++;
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
 * Route (from the truck) unsafe for a trip to consumer c: normally any danger (routeDangerous); a starving consumer
 * (13d) ignores danger — 19a (RTS worlds) except visible threats on the way that don't cover the route's end.
 */
function unsafe(ctx: SimContext, dv: DangerViews, truck: Entity, path: Vec2[], startIdx: number, forced: boolean): boolean {
  if (!forced) return routeDangerous(dv(truck.side), truck.layer, truck, path, startIdx);
  return rtsRules(ctx.world.rules) && routeThreatened(dv(truck.side), truck.layer, truck, path, startIdx);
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
      if (truck.deliverToId === truck.id) { loadForGroup(ctx, truck, claimed, dv); return; } // phase 23: attached refill
      const target = alive(ctx, truck.deliverToId);
      const src = alive(ctx, truck.goalId);
      const wanted = target !== null && (isConsumer(ctx, target) || (bulkOnly(ctx, truck) && depotNeed(ctx, target, false) !== null)); // 23d
      if (!target || !src || !wanted) { release(ctx, truck, claimed); startReturn(ctx, truck); return; }
      if (!atHome(ctx, truck, src)) {
        if (truck.path && unsafe(ctx, dv, truck, truck.path, truck.pathIndex ?? 0, starving(ctx, target))) { release(ctx, truck, claimed); startReturn(ctx, truck); return; }
        const due = ctx.state.time + EPS >= (truck.repathAt ?? 0);
        if (preempt(ctx, truck, target, claimed, dv)) return; // 18a: an urgent unit goes first
        if (due && switchSource(ctx, truck, target, src, dv)) return; // 25h
        const done = truck.path ? moveAlongPath(ctx, truck, speed) : true;
        if (!atHome(ctx, truck, src)) {
          if (done) { release(ctx, truck, claimed); startReturn(ctx, truck); }
          return;
        }
      }
      dropJunkAt(ctx, truck, src); // 23d: an attached truck drops what its group doesn't lack
      const room = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS);
      const bulk = bulkOnly(ctx, truck); // phase 23: a heavy truck loads only for a stock request
      let need = needs(ctx, target, true).find((n) => (!bulk || n.into === 'stock') && availFor(ctx, src, n) > 0);
      if (bulk && !need) { const st = depotNeed(ctx, target, false); if (st && availFor(ctx, src, st) > 0) need = st; } // 23d: chain restock
      if (need && bulk) need = chainNeed(ctx, target, need); // 23d: and what the chain beyond it lacks
      if (need) transfer(src.ammo, truck.ammo, loadFor(ctx, src, need, room));
      const route = accepts(ctx, target, truck.ammo) ? routeTo(ctx, truck, target) : null;
      if (!route || unsafe(ctx, dv, truck, route, 0, starving(ctx, target))) {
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
        : accepts(ctx, target, truck.ammo)) && chaseable(ctx, truck, target);
      if (!target || !stillWanted) {
        release(ctx, truck, claimed);
        truck.deliverToId = null;
        if (!dispatchConsumer(ctx, truck, claimed, false, dv)) startReturn(ctx, truck);
        return;
      }
      if (near(ctx, truck, target)) { startUnload(ctx, truck); return; }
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
      const airStarved = depotRun && starvedAirfield(ctx, target); // 25h: a starving airfield is served like a unit
      if (truck.path && unsafe(ctx, dv, truck, truck.path, truck.pathIndex ?? 0, (!depotRun || airStarved) && starving(ctx, target))) {
        // Danger ahead (a truck was hit there, or a threat came into view): turn back.
        if (!depotRun || airStarved) blockSupply(ctx, target);
        release(ctx, truck, claimed);
        startReturn(ctx, truck);
        return;
      }
      if (moveAlongPath(ctx, truck, speed) && !near(ctx, truck, target)) {
        // Arrived but out of reach (a moving target drove off): force a re-path next tick.
        delete truck.path;
      }
      if (near(ctx, truck, target)) startUnload(ctx, truck);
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
      if (!near(ctx, truck, target)) { truck.state = 'delivering'; delete truck.path; return; }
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
        // 18a: a depot with demand near it takes only the types it uses, each up to its share (a push loaded before the
        // demand appeared must not fill it with junk); the rest stays on the truck.
        const shares = storeLimits(ctx, target); // 19a: even split with no demand (RTS); 22a: airfields, stockTypes
        const used = Object.keys(shares).length > 0;
        const target1 = target.stockTarget ?? 1;
        for (const [t, k] of Object.entries(truck.ammo)) {
          if (ok && !ok.has(t)) continue;
          if (used && shares[t] === undefined) continue;
          const lim = used ? Math.max(0, Math.floor(shares[t] * target1 - (target.ammo[t] ?? 0) + EPS)) : Infinity;
          const q = Math.min(left, Math.floor(k), lim);
          if (q > 0) { amounts[t] = q; left -= q; }
        }
        n = transfer(truck.ammo, target.ammo, amounts);
        // 25h (pt3 Q: an airfield kept supplyBlockedSince for good — a store always asks for stock, so it never stopped being
        // a consumer): a delivery that arrived ends the danger timer of a store (RTS)
        if (n > 0 && rtsRules(ctx.world.rules)) { delete target.supplyBlocked; delete target.supplyBlockedSince; }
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
      if (bulkOnly(ctx, truck) && isStore(ctx, target) && forwardDrop(ctx, truck, target, claimed, dv)) return; // 23d: batching
      if (total(truck.ammo) > 0 && dispatchConsumer(ctx, truck, claimed, false, dv)) return;
      startReturn(ctx, truck);
      return;
    }
    case 'returning': {
      // 18a: on the way back an empty truck keeps looking for work (was: only once home); it heads for its park spot
      // (startReturn). Leftover cargo is unloaded there first (it would only take cargo room).
      if (total(truck.ammo) <= 0 && ctx.state.time + EPS >= (truck.repathAt ?? 0)) {
        truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
        if (dispatchConsumer(ctx, truck, claimed, true, dv, reserve(truck) ? 'construct' : undefined)) return;
      }
      const home = alive(ctx, truck.goalId) ?? null;
      if (!home || home.kind !== 'building' || home.side !== truck.side || home.buildRemaining > 0) {
        startReturn(ctx, truck); // the park spot is gone: pick another (none → idle where it is)
        return;
      }
      if (!atHome(ctx, truck, home)) {
        if (truck.path && !moveAlongPath(ctx, truck, speed)) return;
        if (!atHome(ctx, truck, home)) { goIdle(truck); return; }
      }
      // Home: leftover cargo back into storage. 23d: a heavy truck keeps it for its next forward trip (never back down the chain).
      if (bulkOnly(ctx, truck)) { goIdle(truck); truck.repathAt = ctx.state.time; return; }
      const room = Math.max(0, storeLimit(ctx, home) - total(home.ammo)); // phase 17: a depot home's stock target
      let left = Math.floor(room);
      const back: Record<string, number> = {};
      // 19a (RTS): a depot park spot takes leftovers only up to its shares (limitShares × stockTarget); the rest stays on board
      const shares = rtsRules(ctx.world.rules) && liveDepot(ctx, home) ? limitShares(ctx, home) : null;
      for (const [t, k] of Object.entries(truck.ammo)) {
        const lim = shares ? Math.max(0, Math.floor((shares[t] ?? 0) * (home.stockTarget ?? 1) - (home.ammo[t] ?? 0) + EPS)) : Infinity;
        const n = Math.min(left, Math.floor(k), lim);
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
      const grp = groupOf(ctx, truck); // phase 23: an attached truck follows its group between jobs
      if (grp && truck.path && moveAlongPath(ctx, truck, speed)) delete truck.path;
      if (ctx.state.time + EPS < (truck.repathAt ?? 0)) return;
      truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
      if (grp) {
        if (dispatchConsumer(ctx, truck, claimed, true, dv)) return;
        if (refillAttached(ctx, truck, grp, dv)) return;
        followGroup(ctx, truck, grp, dv);
        return;
      }
      if (reserve(truck)) {
        // Phase 16: a construction truck — only construction materials while a site / plan needs them.
        if (dispatchConsumer(ctx, truck, claimed, true, dv, 'construct')) return;
        const park = parkSpot(ctx, truck);
        if (park && !atHome(ctx, truck, park)) startReturn(ctx, truck);
        return;
      }
      if (dispatchConsumer(ctx, truck, claimed, true, dv)) return;
      if (dispatchDepot(ctx, truck, claimed, dv)) return;
      if (ctx.world.rules.logistics.topUpStructures && !bulkOnly(ctx, truck) && dispatchTopUp(ctx, truck, claimed, dv)) return;
      if (bulkOnly(ctx, truck) && dispatchChain(ctx, truck, claimed, dv)) return; // 23d: restock the chain
      if (rtsRules(ctx.world.rules) && dropLeftovers(ctx, truck, claimed, dv)) return; // 23d: leftovers nobody asks for
      const park = parkSpot(ctx, truck);
      if (park && !atHome(ctx, truck, park)) startReturn(ctx, truck);
    }
  }
}

function startUnload(ctx: SimContext, truck: Entity): void {
  truck.state = 'unloading';
  truck.repathAt = ctx.state.time + UNLOAD_TIME;
  delete truck.path;
  truck.pathIndex = 0;
}

/** 18a: a truck farther than this (tiles, straight line) from home may park at another own source instead... */
export const PARK_HOME_RADIUS = 40;
/** ...that is at least this much closer than home. */
export const PARK_MIN_GAIN = 20;

/**
 * 18a (playtest A1: trucks drove 140 tiles home empty after every job): where an idle / returning truck waits — home, unless
 * it is farther than PARK_HOME_RADIUS and an own completed factory / depot is at least PARK_MIN_GAIN tiles closer (the
 * nearest one; ties: lower id). It loads at any source anyway (sources); homeId does not change (fleet bookkeeping).
 */
function parkSpot(ctx: SimContext, truck: Entity): Entity | null {
  const home = alive(ctx, truck.homeId);
  const hd = home ? Math.hypot(home.x - truck.x, home.y - truck.y) : Infinity;
  if (home && hd <= PARK_HOME_RADIUS) return home;
  let best: Entity | null = null, bd = Infinity;
  for (const e of Object.values(ctx.state.entities)) {
    if (e === home || e.side !== truck.side || e.hp <= 0 || e.buildRemaining > 0 || e.planned) continue;
    const k = buildingKind(ctx, e);
    if (k !== 'factory' && k !== 'depot') continue;
    const d = Math.hypot(e.x - truck.x, e.y - truck.y);
    if (d < bd - EPS) { best = e; bd = d; }
  }
  if (best && bd + PARK_MIN_GAIN < hd - EPS) return best;
  return home ?? null;
}

function startReturn(ctx: SimContext, truck: Entity): void {
  truck.deliverToId = null;
  // phase 23: an attached truck doesn't drive back to park — it rejoins its group (keeps its cargo as the group's reserve)
  if (groupOf(ctx, truck)) { goIdle(truck); truck.repathAt = ctx.state.time; return; }
  const home = parkSpot(ctx, truck);
  if (!home) { goIdle(truck); return; }
  truck.state = 'returning';
  truck.goalId = home.id;
  truck.repathAt = ctx.state.time + DISPATCH_INTERVAL; // 18a: the next look for work on the way
  if (atHome(ctx, truck, home)) { truck.path = []; truck.pathIndex = 0; return; }
  const route = routeHome(ctx, truck, home);
  if (route) setPath(ctx, truck, route);
  else delete truck.path;
}

/**
 * 18a: a truck driving to a source to load (nothing on board yet) for a non-urgent need drops that job when an urgent unit
 * (tier URGENT_TIER) of its side has an open need nobody serves and it can be sent there now; checked every
 * DISPATCH_INTERVAL. Returns true when it was re-dispatched.
 */
function preempt(ctx: SimContext, truck: Entity, target: Entity, claimed: Set<EntityId>, dv: DangerViews): boolean {
  if (ctx.state.time + EPS < (truck.repathAt ?? 0) || total(truck.ammo) > 0) return false;
  truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
  if (target.kind === 'unit' && urgent(ctx, target)) return false;
  if (bulkOnly(ctx, truck)) return false; // phase 23: a heavy truck never serves units
  let open = false;
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.kind !== 'unit' || claimed.has(e.id) || !urgent(ctx, e)) continue;
    if (needs(ctx, e, true).some((n) => n.tier >= URGENT_TIER)) { open = true; break; }
  }
  if (!open) return false;
  const saved = { deliverToId: truck.deliverToId, goalId: truck.goalId, path: truck.path, pathIndex: truck.pathIndex, pathVersion: truck.pathVersion };
  const held = !servesMaterials(ctx, truck) && claimed.has(target.id);
  release(ctx, truck, claimed);
  truck.deliverToId = null;
  if (dispatchConsumer(ctx, truck, claimed, true, dv, 'urgent')) return true;
  Object.assign(truck, saved);
  truck.state = 'loading';
  if (held) claimed.add(target.id);
  return false;
}

/**
 * Sources a truck may load from. 18a: every completed living own factory or depot with stock (wherever the truck is — it
 * drives there to load, 'loading'), plus its home (any building with trucks). Was: home only when standing at it + depots.
 */
function sources(ctx: SimContext, truck: Entity): Entity[] {
  const out: Entity[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || e.buildRemaining > 0 || e.hp <= 0 || total(e.ammo) < 1) continue;
    const k = buildingKind(ctx, e);
    if (k === 'factory' || k === 'depot' || e.id === truck.homeId) out.push(e);
  }
  return out;
}

/** 18a: a truck already driving to source `src` to load up to `room` of these types (its target's need, see pendingLoads). */
interface PendingLoad { src: EntityId; types: Set<string>; room: number; /** 23d (RTS): per type */ amounts?: Record<string, number> }

/**
 * 18a: the side's trucks driving to a source to load ('loading'), each with the types of the need it will load for (as the
 * 'loading' handler picks it) and its free cargo room — stock that is as good as gone for another truck.
 */
function pendingLoads(ctx: SimContext, truck: Entity): PendingLoad[] {
  const out: PendingLoad[] = [];
  for (const t of Object.values(ctx.state.entities)) {
    if (t === truck || t.side !== truck.side || t.state !== 'loading' || t.goalId == null || t.hp <= 0 || !isSupply(ctx, t)) continue;
    const src = alive(ctx, t.goalId), target = alive(ctx, t.deliverToId);
    if (!src || !target) continue;
    const n = needs(ctx, target, true).find((x) => availFor(ctx, src, x) > 0);
    if (!n) continue;
    const room = Math.min(n.room, entityStat(ctx, t, 'cargo') - total(t.ammo)); // it loads only what its target takes
    const p: PendingLoad = { src: src.id, types: new Set(n.lists.flat()), room: Math.max(0, Math.floor(room + EPS)) };
    // 23d (RTS; sp-K: a heavy idled by a refinery with 200 fuel — 4 trucks loading there counted their whole room against
    // every type of their need): what it will load per type
    if (rtsRules(ctx.world.rules)) p.amounts = loadFor(ctx, src, n, p.room);
    out.push(p);
  }
  return out;
}

/** 18a: cargo room of other trucks heading to source s for types of need n. */
function pendingFor(pending: PendingLoad[], s: Entity, n: Need): number {
  let k = 0;
  for (const p of pending) {
    if (p.src !== s.id) continue;
    if (p.amounts) { const ts = new Set(n.lists.flat()); for (const t in p.amounts) if (ts.has(t)) k += p.amounts[t]; continue; }
    if (n.lists.some((l) => l.some((t) => p.types.has(t)))) k += p.room;
  }
  return k;
}

/**
 * 18a: a source that can fill only part of the load costs this many extra tiles × the missing fraction when picking where
 * to load (tryNeed): a full factory a bit farther beats a nearly empty field depot on the way.
 */
export const SHORTFALL_TILES = 80;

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
  const p = servicePoint(ctx, mv, c, reachOf(ctx, truck, c));
  if (!p) return false;
  const srcs: Entity[] = [];
  const home = alive(ctx, truck.homeId);
  if (home) srcs.push(home);
  for (const e of Object.values(ctx.state.entities)) {
    // 14a.2: a depot asking for stock is not its own supply source. 18a: other own factories are sources too.
    const k = buildingKind(ctx, e);
    if (e.side === truck.side && e.buildRemaining <= 0 && e.hp > 0 && (k === 'depot' || k === 'factory') && e !== c && e !== home) srcs.push(e);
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

/** dispatchConsumer filter: phase 16 construction trucks take only construction materials; 18a preemption only urgent needs. */
type DispatchMode = 'construct' | 'urgent';

/** Pure per-tick memo: per side, its living trucks and how many are on a materials job (maxConstructionShare). */
const shareMemo = new WeakMap<object, { tick: number; sides: Map<Side, { trucks: number; mat: number }> }>();

function materialsJobs(ctx: SimContext, side: Side): { trucks: number; mat: number } {
  let m = shareMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, sides: new Map() }; shareMemo.set(ctx.state, m); }
  let c = m.sides.get(side);
  if (!c) {
    c = { trucks: 0, mat: 0 };
    for (const t of Object.values(ctx.state.entities)) {
      if (t.side !== side || t.hp <= 0 || !isSupply(ctx, t) || outOfPool23(ctx, t)) continue;
      c.trucks++;
      if (servesMaterials(ctx, t)) c.mat++;
    }
    m.sides.set(side, c);
  }
  return c;
}

/** 18a: rules.logistics.maxConstructionShare reached — no new materials job for this side's trucks this tick. */
function materialsCapped(ctx: SimContext, side: Side): boolean {
  const share = ctx.world.rules.logistics.maxConstructionShare ?? 1;
  if (share >= 1) return false;
  const c = materialsJobs(ctx, side);
  return c.mat >= Math.ceil(share * c.trucks - EPS);
}

/**
 * Finds the nearest consumer the truck can reach and supply, and sends the truck there
 * (via a depot to load if that is the chosen source). `allowLoad` = may load from sources;
 * otherwise only the cargo already on board is considered.
 * 18a: needs sorted by tier (urgent units 3 > construction 2 > repair 1 > ammo / fuel 0 > depot stock −1), then distance;
 * a fresh load for materials is skipped while maxConstructionShare is reached (not for reserved construction trucks).
 */
function dispatchConsumer(
  ctx: SimContext, truck: Entity, claimed: Set<EntityId>, allowLoad: boolean, dv: DangerViews, mode?: DispatchMode,
): boolean {
  const capMat = allowLoad && mode !== 'construct' && materialsCapped(ctx, truck.side);
  // phase 23: an attached truck serves only its group; a heavy truck only stock requests (storage → storage)
  const grp = groupOf(ctx, truck);
  const grpIds = grp ? new Set(grp.map((u) => u.id)) : null;
  const bulk = bulkOnly(ctx, truck);
  const cands: { e: Entity; d: number; ns: Need[]; tier: number; pr: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== truck.side || !chaseable(ctx, truck, e)) continue;
    if (grpIds && !grpIds.has(e.id)) continue;
    let ns = openNeeds(ctx, e, truck, claimed);
    if (mode === 'construct') ns = ns.filter((n) => n.into === 'materials' && n.tier === CONSTRUCT_TIER); // phase 16
    else if (mode === 'urgent') ns = ns.filter((n) => n.tier >= URGENT_TIER);
    if (capMat) ns = ns.filter((n) => n.into !== 'materials');
    if (bulk) ns = ns.filter((n) => n.into === 'stock');
    // phase 23: a unit with an attached truck is the pool's job only when urgent (its own trucks go first, see updateLogistics)
    if (!grpIds && e.kind === 'unit' && hasAttached(ctx, e)) ns = ns.filter((n) => n.tier >= URGENT_TIER);
    // 23d: an attached truck doesn't drive into a fight for a normal need (playtest J: 5 of 6 died at the front)
    if (grpIds && inCombat(e)) ns = ns.filter((n) => n.tier >= URGENT_TIER);
    // 23d: away from its group ≥ ATTACH_AWAY_MAX s, it leaves the normal needs to the pool until it is back
    if (grpIds && !attachedAvailable(ctx, truck)) ns = ns.filter((n) => n.tier >= URGENT_TIER);
    if (!ns.length) continue;
    cands.push({ e, d: Math.hypot(e.x - truck.x, e.y - truck.y), ns, tier: ns[0].tier, pr: prioRank(ctx, e, dv) + starveRank(ctx, e, ns[0]) });
  }
  if (!cands.length) return false;
  // 18a: tier, then distance. Phase 23: urgent > supply priority (high / normal / low) > tier; a heavy truck takes the
  // farthest request first (long legs pay off its cargo).
  const urg = (t: number) => (t >= URGENT_TIER ? 1 : 0);
  cands.sort((a, b) => urg(b.tier) - urg(a.tier) || b.pr - a.pr || b.tier - a.tier || (bulk ? b.d - a.d : a.d - b.d) || a.e.id - b.e.id);
  const srcs = allowLoad ? sources(ctx, truck) : [];
  const pending = allowLoad ? pendingLoads(ctx, truck) : [];
  // 23d: an attached truck counts junk (types its group doesn't lack) as room — it drops it where it loads
  const junk = grp && allowLoad ? total(groupJunk(ctx, groupNeeds(ctx, grp), truck.ammo)) : 0;
  const cargoRoom = Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + junk + EPS);

  for (const { e: c, ns } of cands) {
    for (const need of ns) {
      const r = tryNeed(ctx, truck, c, need, srcs, pending, cargoRoom, allowLoad, claimed, dv);
      if (r === 'sent') {
        if (need.into === 'materials' && allowLoad) materialsJobs(ctx, truck.side).mat++;
        return true;
      }
      if (r === 'unreachable') break;
    }
  }
  return false;
}

/**
 * Tries to send the truck to serve one need of consumer c.
 * 18a source choice (was: the source closest to the consumer, however little it held): each source s gives
 * a = min(free cargo, what it may give − loads other trucks are already driving there for); sources with less than the
 * minimum load (MIN_LOAD_FRACTION of the cargo, or the whole need if smaller) are out; the rest score
 * trip (truck → s → consumer, straight line; 0 for the first leg when standing at s) + SHORTFALL_TILES × the part of
 * min(need, cargo) it can't fill; lowest score wins (ties: lower id).
 */
function tryNeed(
  ctx: SimContext, truck: Entity, c: Entity, need: Need, srcs: Entity[], pending: PendingLoad[], cargoRoom: number,
  allowLoad: boolean, claimed: Set<EntityId>, dv: DangerViews,
): 'sent' | 'skip' | 'unreachable' {
  const lists = need.lists;
  const stock = need.into === 'stock';
  // 14a.2: depot stock is only loaded fresh from a source (no leftovers carried from depot to depot).
  if (stock && !allowLoad) return 'skip';
  const onBoard = compatible(truck.ammo, lists);
  // phase 23: a heavy truck never hauled less than MIN_LOAD_FRACTION of its cargo; 23d (playtest J: that exceeded what a field
  // depot asks for, heavies idled 600 s) — like any truck, the whole request if smaller (loading adds the chain's needs, chainNeed)
  const minLoad = Math.min(MIN_LOAD_FRACTION * entityStat(ctx, truck, 'cargo'), need.room);
  let src: Entity | null = null, srcAvail = 0;
  // phase 23 (supplyLinks): the chain's sources first (preferredSources), the rest only if none of them can fill a load
  const pref = cargoRoom > 0 && allowLoad ? preferredSources(ctx, c, need, srcs) : null;
  for (const list of pref ? [pref, srcs] : [srcs]) {
    if (src || cargoRoom <= 0) break;
    const want = Math.max(1, Math.min(need.room, cargoRoom));
    let best = Infinity;
    for (const s of list) {
      if (s === c) continue;
      const a = Math.min(cargoRoom, availFor(ctx, s, need) - pendingFor(pending, s, need));
      if (a <= 0 || (allowLoad && onBoard + a < minLoad - EPS)) continue;
      const trip = (atHome(ctx, truck, s) ? 0 : Math.hypot(s.x - truck.x, s.y - truck.y)) + Math.hypot(c.x - s.x, c.y - s.y);
      if (need.minor && onBoard <= 0 && trip > MINOR_TRIP && rtsRules(ctx.world.rules)) continue; // 19a
      const score = trip + SHORTFALL_TILES * (1 - Math.min(a, want) / want);
      if (score < best - EPS) { best = score; src = s; srcAvail = a; }
    }
  }
  if (!src && onBoard <= 0) return 'skip';
  if (allowLoad && onBoard + srcAvail < minLoad - EPS) return 'skip';
  const route = routeTo(ctx, truck, c);
  if (!route || !inServiceRange(ctx, truck, c)) return 'unreachable';
  // 25h: a starving airfield's stock request runs the danger timer too and, kept from supply SUPPLY_BLOCK_MAX s, goes anyway
  const airStarved = stock && starvedAirfield(ctx, c);
  const forced = (!stock || airStarved) && starving(ctx, c);
  if (unsafe(ctx, dv, truck, route, 0, forced)) { if (!stock || airStarved) blockSupply(ctx, c); return 'unreachable'; }

  truck.deliverToId = c.id;
  delete c.supplyBlocked;
  if (need.into !== 'materials') claimed.add(c.id);
  const atSrc = src !== null && atHome(ctx, truck, src);
  if (src && atSrc) {
    const room = dropJunkAt(ctx, truck, src) ?? cargoRoom; // 23d: an attached truck swaps junk first
    transfer(src.ammo, truck.ammo, loadFor(ctx, src, need, room));
  } else if (src && onBoard <= 0) {
    const toSrc = routeHome(ctx, truck, src);
    if (toSrc && !unsafe(ctx, dv, truck, toSrc, 0, forced)) {
      truck.state = 'loading';
      truck.goalId = src.id;
      truck.repathAt = ctx.state.time + DISPATCH_INTERVAL;
      setPath(ctx, truck, toSrc);
      return 'sent';
    }
    // Can't reach the source and nothing on board: try the next consumer / need.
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

/** 25h: a truck driving to load for a stock request switches to a source that is at least this many tiles better (tryNeed score). */
export const SOURCE_SWITCH_GAIN = 20;

/**
 * 25h (pt3 O: a heavy truck drove 180 tiles to the base refinery to load fuel for a forward airfield while the refinery linked to
 * it, next door, had filled up meanwhile — and the airfield's request counted as covered the whole time, stockOpen): RTS, a
 * truck still driving to its source (nothing on board) for a stock request re-scores the sources (as tryNeed; link feeders
 * first) and switches when one is SOURCE_SWITCH_GAIN tiles better. True = it switched (path set).
 */
function switchSource(ctx: SimContext, truck: Entity, target: Entity, src: Entity, dv: DangerViews): boolean {
  if (!rtsRules(ctx.world.rules) || total(truck.ammo) > 0) return false;
  const n = needs(ctx, target, true).find((x) => x.into === 'stock');
  if (!n) return false;
  const room = Math.floor(entityStat(ctx, truck, 'cargo') + EPS);
  const want = Math.max(1, Math.min(n.room, room));
  const minLoad = Math.min(MIN_LOAD_FRACTION * entityStat(ctx, truck, 'cargo'), n.room);
  const pending = pendingLoads(ctx, truck);
  const score = (s: Entity): number => {
    const a = Math.min(room, availFor(ctx, s, n) - pendingFor(pending, s, n));
    if (a <= 0 || a < minLoad - EPS) return Infinity;
    return Math.hypot(s.x - truck.x, s.y - truck.y) + Math.hypot(target.x - s.x, target.y - s.y) + SHORTFALL_TILES * (1 - Math.min(a, want) / want);
  };
  const cur = score(src);
  const srcs = sources(ctx, truck);
  const pref = preferredSources(ctx, target, n, srcs);
  let best: Entity | null = null, bs = Infinity;
  for (const list of pref ? [pref, srcs] : [srcs]) {
    for (const s of list) {
      if (s === target || s === src) continue;
      const v = score(s);
      if (v < bs - EPS) { bs = v; best = s; }
    }
    if (best) break;
  }
  if (!best || bs + SOURCE_SWITCH_GAIN > cur + EPS) return false;
  const toSrc = routeHome(ctx, truck, best);
  if (!toSrc || unsafe(ctx, dv, truck, toSrc, 0, false)) return false;
  truck.goalId = best.id;
  setPath(ctx, truck, toSrc);
  return true;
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
  // phase 23: supply priority first (a low store gets the leftovers)
  depots.sort((a, b) => prioRank(ctx, b.e, dv) - prioRank(ctx, a.e, dv) || a.d - b.d || a.e.id - b.e.id);
  for (const { e: depot } of depots) {
    const route = routeTo(ctx, truck, depot);
    if (!route || routeDangerous(dv(truck.side), truck.layer, truck, route)) continue;
    const room = Math.min(
      Math.floor(entityStat(ctx, truck, 'cargo') - total(truck.ammo) + EPS),
      storeRoom(ctx, depot),
    );
    // Take the most plentiful types first (ties: id order); an airfield only what its aircraft use (13d).
    // 18a: a depot with demand near it only the types it uses, each up to its share (no filling it with junk that
    // leaves no room for fuel — playtest B1: a 2×2 depot full of artillery shells beside dry tanks).
    const ok = storeTypes(ctx, depot);
    const shares = storeLimits(ctx, depot); // 19a: even split with no demand (RTS); 22a: airfields, stockTypes
    const used = Object.keys(shares).length > 0;
    const target = depot.stockTarget ?? 1;
    const types = Object.keys(home.ammo).filter((t) => (!ok || ok.has(t)) && (!used || shares[t] !== undefined))
      .sort((a, b) => home.ammo[b] - home.ammo[a] || (a < b ? -1 : 1));
    const amounts: Record<string, number> = {};
    let left = room;
    for (const t of types) {
      const lim = used ? Math.max(0, Math.floor(shares[t] * target - (depot.ammo[t] ?? 0) + EPS)) : Infinity;
      const n = Math.min(left, Math.floor(home.ammo[t]), lim);
      if (n > 0) { amounts[t] = n; left -= n; }
    }
    if ((ok || used) && !Object.keys(amounts).length) continue; // nothing this store uses: try the next one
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

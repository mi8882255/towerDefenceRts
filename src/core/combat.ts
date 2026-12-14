/**
 * Combat: detection, target selection, turret turning, firing, projectiles, damage.
 *
 * Distances: buildings are their footprint rectangle (shoot / are hit from their edge),
 * towers and units are points at their centre.
 * Projectiles carry the pre-armor damage (ammo.damage * damageMul); the armor multiplier
 * is applied per victim at impact.
 */
import type { Layer, Side } from './schema';
import type { DefIndex, Entity, GameState, Projectile, SimContext, Vec2, WeaponState } from './types';
import type { SpatialHash } from './spatial';
import { getDef, hasAbility, hasInfiniteAmmo, fuelRuleOn, effectiveStealth, entityStat, isTerrainWork, rtsRules, weaponAmmoTypes, weaponStat, weaponTargets } from './stats';
import { removeEntity, syncWeaponStates } from './economy';
import { targetPriority } from './movement';
import { markDanger } from './danger';
import { tallyDestroyed } from './score';
import { guardSees, holdsFire, onFired, springAmbush, updateAmbushes } from './orders';
import { noteContact } from './formations';

const MISS_MIN = 0.5;
const MISS_MAX = 1.5;
const HIT_MIN = 0.05;
const HIT_MAX = 0.98;
/** Phase 15: an indirect shell whose ammo has no splash hits the nearest entity within this distance of where it lands. */
const SHELL_DIRECT = 0.5;
/** 22a: a structure reports 'structureAttacked' at most once per this many seconds. */
export const ATTACKED_EVENT_GAP = 15;

/** Pure cache derived from defs (never affects outcomes, so it may live outside GameState). */
const halfDiagCache = new WeakMap<DefIndex, number>();
/** Largest centre-to-corner distance of any structure footprint (spatial query margin). */
function structMargin(defs: DefIndex): number {
  let m = halfDiagCache.get(defs);
  if (m === undefined) {
    m = Math.SQRT1_2;
    for (const b of defs.buildings.values()) m = Math.max(m, Math.hypot(b.w, b.h) / 2);
    halfDiagCache.set(defs, m);
  }
  return m;
}

interface Box { x0: number; y0: number; x1: number; y1: number }
/** Buildings are their footprint rect; towers and units are points (their centre). */
function box(e: Entity): Box {
  if (e.kind === 'building' && e.tile) {
    const t = e.tile;
    return { x0: t.x, y0: t.y, x1: t.x + t.w, y1: t.y + t.h };
  }
  return { x0: e.x, y0: e.y, x1: e.x, y1: e.y };
}

function gap(a: Box, b: Box): number {
  const dx = Math.max(0, b.x0 - a.x1, a.x0 - b.x1);
  const dy = Math.max(0, b.y0 - a.y1, a.y0 - b.y1);
  return Math.hypot(dx, dy);
}

/** Distance between two entities' shapes (building footprint edge, else centre). */
export function entityDist(a: Entity, b: Entity): number {
  return gap(box(a), box(b));
}

/** Distance from a point to an entity's shape. */
export function distTo(x: number, y: number, t: Entity): number {
  return gap({ x0: x, y0: y, x1: x, y1: y }, box(t));
}

function bearing(from: Entity, to: { x: number; y: number }): number {
  return (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
}

/** Signed shortest rotation a -> b in degrees, (-180, 180]. */
export function angleDiff(a: number, b: number): number {
  let d = (b - a) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function normAngle(a: number): number {
  const r = a % 360;
  return r < 0 ? r + 360 : r;
}

function isAlive(ctx: SimContext, t: Entity): boolean {
  return ctx.state.entities[t.id] === t && t.hp > 0;
}

/** Entity can use its weapons at all (not under construction, not a supply truck / engineer). */
export function canShoot(ctx: SimContext, e: Entity): boolean {
  if (e.buildRemaining > 0 || e.weapons.length === 0) return false;
  if (e.kind === 'unit') {
    const b = ctx.defs.units.get(e.defId)?.behavior;
    if (b === 'supply' || b === 'engineer') return false;
  }
  return true;
}

interface WeaponCtx {
  range: number; minRange: number; layers: Layer[]; detRange: number; detAcc: number;
  /** phase 15: indirect weapon; auto = may pick targets spotted by other own entities (rules.artillery.autoTarget) */
  indirect: boolean; auto: boolean;
  /** 15d: watch zone — only enemies detected inside it */
  zone: { x: number; y: number; r: number } | null;
  /** phase 16: friendlyFire weapon — automatic / watch targets need no own entity within this distance (0 = off) */
  clear: number;
}

function weaponCtx(ctx: SimContext, e: Entity, weaponId: string): WeaponCtx {
  const wd = ctx.defs.weapons.get(weaponId);
  const indirect = wd?.indirect === true;
  return {
    range: weaponStat(ctx, e, weaponId, 'range'),
    minRange: ctx.defs.weapons.get(weaponId)?.minRange ?? 0,
    layers: weaponTargets(ctx, e, weaponId),
    detRange: entityStat(ctx, e, 'detectionRange'),
    detAcc: entityStat(ctx, e, 'detectionAccuracy'),
    indirect, auto: indirect && ctx.world.rules.artillery.autoTarget,
    zone: indirect ? watchZone(e) : null,
    clear: wd?.friendlyFire === true ? ctx.world.rules.artillery.autoTargetClearance : 0,
  };
}

/** e itself sees t (its own detection; 13c camouflaged structures are hidden like camouflaged units). */
function selfSees(ctx: SimContext, e: Entity, t: Entity, w: WeaponCtx): boolean {
  return entityDist(e, t) <= w.detRange && !(effectiveStealth(ctx, t) > w.detAcc);
}

/** e has an attack order on t (13d) — an explicit target. */
function ordered(e: Entity, t: Entity): boolean {
  return e.order?.type === 'attack' && e.order.targetId === t.id;
}

function validTarget(ctx: SimContext, e: Entity, t: Entity, w: WeaponCtx): boolean {
  if (t.side === e.side || !isAlive(ctx, t)) return false;
  // Phase 16: a terrain work site is never picked automatically (an attack order may still name it).
  if (t.kind === 'building' && isTerrainWork(ctx, t) && !ordered(e, t)) return false;
  // 19a (RTS; playtest F: a site whose builder had not done any work yet was shot to pieces): a construction site without
  // any progress yet is still only a marker for automatic fire.
  if (t.buildRemaining > 0 && t.kind !== 'unit' && !ordered(e, t) && noProgress(ctx, t)) return false;
  if (!w.layers.includes(t.layer)) return false;
  const d = entityDist(e, t);
  if (d > w.range || d < w.minRange) return false;
  // 15d: a watch zone — any enemy detected by an own entity inside it, nothing else.
  if (w.zone) return distTo(w.zone.x, w.zone.y, t) <= w.zone.r && (selfSees(ctx, e, t, w) || spotted(ctx, e.side, t));
  if (selfSees(ctx, e, t, w) || guardSees(ctx, e, t)) return true; // phase 9b: guards also shoot what their structure sees
  // Phase 15: indirect fire at what any own entity detects (spotters) — on its own only with autoTarget,
  // an attack order's target always.
  if (!w.indirect || !(w.auto || ordered(e, t))) return false;
  return spotted(ctx, e.side, t);
}

/** 19a: an RTS construction site whose build time has not started counting down (no work done on it yet). */
function noProgress(ctx: SimContext, t: Entity): boolean {
  if (!rtsRules(ctx.world.rules)) return false;
  const def = t.kind === 'tower' ? ctx.defs.towers.get(t.defId) : ctx.defs.buildings.get(t.defId);
  return !!def && t.buildRemaining >= def.buildTime - 1e-9;
}

/**
 * Phase 16 (rules.artillery.autoTargetClearance): an own living entity of `side` (unit or structure; not a plan,
 * not a terrain work) within `r` of target t (its centre to the entity's shape) — automatic fire of a
 * friendlyFire weapon skips such a target.
 */
function ownNear(ctx: SimContext, spatial: SpatialHash, side: Side, t: Entity, r: number): boolean {
  for (const v of spatial.queryRadius(t.x, t.y, r + structMargin(ctx.defs))) {
    if (v.side !== side || v.planned || !isAlive(ctx, v)) continue;
    if (v.kind === 'building' && isTerrainWork(ctx, v)) continue;
    // Phase 17: own dug-in units (spotters in a watch zone) don't hold fire back (they take friendlyDugInMul anyway).
    if (v.kind === 'unit' && ctx.world.rules.artillery.clearanceIgnoresDugIn && dugIn(v)) continue;
    if (distTo(t.x, t.y, v) <= r + 1e-9) return true;
  }
  return false;
}

/** Automatic choice (not an attack order's focus): validTarget plus the friendly-fire clearance. */
function autoValid(ctx: SimContext, spatial: SpatialHash, e: Entity, t: Entity, w: WeaponCtx): boolean {
  if (!validTarget(ctx, e, t, w)) return false;
  return !(w.clear > 0 && ownNear(ctx, spatial, e.side, t, w.clear));
}

// ---------------------------------------------------------------- phase 15: spotters, indirect fire

interface Observer { e: Entity; detRange: number; detAcc: number }
interface SpotMemo { tick: number; observers: Map<Side, Observer[]>; seen: Map<string, boolean> }
/**
 * Pure memo of spotted() / pointSight() (never affects outcomes): reset at the start of each pass whose
 * positions stay fixed during it (movement, combat — resetSpotting) and before a command is checked.
 */
const spotMemos = new WeakMap<GameState, SpotMemo>();

function spotMemo(ctx: SimContext, fresh = false): SpotMemo {
  let m = spotMemos.get(ctx.state);
  if (fresh || !m || m.tick !== ctx.state.tick) {
    m = { tick: ctx.state.tick, observers: new Map(), seen: new Map() };
    spotMemos.set(ctx.state, m);
  }
  return m;
}

/** Phase 15: drop the spotter memo (start of a movement / combat pass, a command check). */
export function resetSpotting(ctx: SimContext): void {
  spotMemo(ctx, true);
}

/** Own completed living entities of `side` with their detection stats. */
function observers(ctx: SimContext, m: SpotMemo, side: Side): Observer[] {
  let list = m.observers.get(side);
  if (list) return list;
  list = [];
  for (const o of Object.values(ctx.state.entities)) {
    if (o.side !== side || o.hp <= 0 || o.buildRemaining > 0) continue;
    list.push({ e: o, detRange: entityStat(ctx, o, 'detectionRange'), detAcc: entityStat(ctx, o, 'detectionAccuracy') });
  }
  m.observers.set(side, list);
  return list;
}

/**
 * Phase 15: some own completed entity of `side` detects t (within its detectionRange, detectionAccuracy ≥
 * t's effective stealth) — the combat notion of "seen", fog-independent (spotters for indirect fire).
 */
export function spotted(ctx: SimContext, side: Side, t: Entity): boolean {
  const m = spotMemo(ctx);
  const key = `${side}|${t.id}`;
  const hit = m.seen.get(key);
  if (hit !== undefined) return hit;
  const stealth = effectiveStealth(ctx, t);
  // 19a (RTS, rules.fog 'off'): everything not stealthy is visible — no spotter needed
  const seen = (stealth <= 0 && fogOffRts(ctx)) ||
    observers(ctx, m, side).some((o) => stealth <= o.detAcc && entityDist(o.e, t) <= o.detRange);
  m.seen.set(key, seen);
  return seen;
}

/** 19a: RTS world without fog — every point / non-stealthy entity counts as spotted for indirect fire. */
function fogOffRts(ctx: SimContext): boolean {
  return ctx.world.rules.fog === 'off' && rtsRules(ctx.world.rules);
}

/**
 * Phase 15: who of `e`'s side sees the point: 'own' = e itself (within its detectionRange), 'spotter' = another
 * own completed entity, 'blind' = nobody (bombarding it needs the blindFire ability).
 */
export function pointSight(ctx: SimContext, e: Entity, x: number, y: number): 'own' | 'spotter' | 'blind' {
  if (e.buildRemaining <= 0 && distTo(x, y, e) <= entityStat(ctx, e, 'detectionRange')) return 'own';
  if (fogOffRts(ctx)) return 'spotter'; // 19a: no fog — the point is seen (spotter scatter)
  return observers(ctx, spotMemo(ctx), e.side).some((o) => distTo(x, y, o.e) <= o.detRange) ? 'spotter' : 'blind';
}

/** Phase 15: e has an indirect-fire weapon (incl. ones added by upgrades). */
export function hasIndirect(ctx: SimContext, e: Entity): boolean {
  return e.weapons.some((ws) => ctx.defs.weapons.get(ws.weaponId)?.indirect === true);
}

/** Phase 15: some indirect weapon of e reaches the point (minRange ≤ distance ≤ range). */
export function bombardReach(ctx: SimContext, e: Entity, x: number, y: number): boolean {
  const d = distTo(x, y, e);
  return e.weapons.some((ws) => {
    const w = ctx.defs.weapons.get(ws.weaponId);
    return w?.indirect === true && d >= w.minRange && d <= weaponStat(ctx, e, ws.weaponId, 'range');
  });
}

/** Phase 15: the point e's indirect weapons are ordered to fire at (unit bombard order / tower fireTarget), or null. */
function fireAim(e: Entity): Vec2 | null {
  if (e.kind === 'unit') return e.order?.type === 'bombard' ? e.order : null;
  return e.fireTarget && e.fireWatchRadius === undefined ? e.fireTarget : null;
}

/** 15d: the zone e's indirect weapons watch (unit watch order / tower fireTarget + fireWatchRadius), or null. */
function watchZone(e: Entity): { x: number; y: number; r: number } | null {
  if (e.kind === 'unit') return e.order?.type === 'watch' ? { x: e.order.x, y: e.order.y, r: e.order.radius } : null;
  return e.fireTarget && e.fireWatchRadius !== undefined ? { x: e.fireTarget.x, y: e.fireTarget.y, r: e.fireWatchRadius } : null;
}

/** Largest splash radius of the ammo types weapon `weaponId` of e can fire. */
function weaponSplash(ctx: SimContext, e: Entity, weaponId: string): number {
  let r = 0;
  for (const a of weaponAmmoTypes(ctx, e, weaponId)) r = Math.max(r, ctx.defs.ammoTypes.get(a)?.splashRadius ?? 0);
  return r;
}

/**
 * Phase 15 autoTarget of an indirect weapon: the valid target with the most enemies (spotted by the side, same
 * layer, itself included) within the weapon's splash radius of it; ties → lowest id.
 */
function clusterTarget(ctx: SimContext, spatial: SpatialHash, e: Entity, ws: WeaponState, w: WeaponCtx): Entity | null {
  const R = weaponSplash(ctx, e, ws.weaponId);
  const margin = structMargin(ctx.defs);
  let best: Entity | null = null;
  let bn = -1;
  for (const t of spatial.queryRadius(e.x, e.y, w.range + margin * (e.kind === 'building' ? 2 : 1))) {
    if (!autoValid(ctx, spatial, e, t, w)) continue;
    let n = 1;
    if (R > 0) {
      for (const v of spatial.queryRadius(t.x, t.y, R + margin)) {
        if (v === t || v.side === e.side || v.layer !== t.layer || !isAlive(ctx, v)) continue;
        if (distTo(t.x, t.y, v) <= R && spotted(ctx, e.side, v)) n++;
      }
    }
    if (n > bn) { best = t; bn = n; } // ascending id: a tie keeps the lower id
  }
  return best;
}

/**
 * Target for weapon slot i (no side effects): the current target if still valid, otherwise
 * highest targetPriority, then smallest turret rotation, then nearest, then lowest id.
 */
export function acquireTarget(ctx: SimContext, spatial: SpatialHash, e: Entity, ws: WeaponState): Entity | null {
  const w = weaponCtx(ctx, e, ws.weaponId);
  // Phase 13d: an attack order's target comes first while this weapon can engage it.
  if (e.order?.type === 'attack') {
    const focus = ctx.state.entities[e.order.targetId];
    if (focus && validTarget(ctx, e, focus, w)) return focus;
  }
  if (w.indirect) return clusterTarget(ctx, spatial, e, ws, w);
  if (ws.targetId !== null) {
    const cur = ctx.state.entities[ws.targetId];
    if (cur && autoValid(ctx, spatial, e, cur, w)) return cur;
  }
  const r = e.guardOf !== undefined ? w.range : Math.min(w.range, w.detRange);
  if (r <= 0) return null;
  let best: Entity | null = null;
  let bp = -Infinity, ba = Infinity, bd = Infinity;
  const margin = structMargin(ctx.defs) * (e.kind === 'building' ? 2 : 1);
  for (const t of spatial.queryRadius(e.x, e.y, r + margin)) {
    if (!autoValid(ctx, spatial, e, t, w)) continue;
    const p = targetPriority(ctx, e, t);
    const a = Math.abs(angleDiff(ws.angle, bearing(e, t)));
    const d = entityDist(e, t);
    if (p > bp || (p === bp && (a < ba - 1e-9 || (Math.abs(a - ba) <= 1e-9 && d < bd)))) {
      best = t; bp = p; ba = a; bd = d;
    }
  }
  return best;
}

/**
 * Ammo type to fire at t (max vsArmor[target armor], ties: list order), or null if dry. Infinite ammo: every type is at hand.
 * t null (phase 15, fire at a point): the first type at hand.
 */
function pickAmmo(ctx: SimContext, e: Entity, weaponId: string, t: Entity | null): string | null {
  const types = weaponAmmoTypes(ctx, e, weaponId);
  const infinite = hasInfiniteAmmo(ctx, e);
  const per = ctx.defs.weapons.get(weaponId)?.ammoPerShot ?? 1;
  const armor = t ? getDef(ctx, t).armorClass : '';
  let best: string | null = null;
  let bm = -Infinity;
  for (const id of types) {
    if (!infinite && (e.ammo[id] ?? 0) < per) continue;
    const m = t ? ctx.defs.ammoTypes.get(id)?.vsArmor[armor] ?? 1 : 0;
    if (m > bm) { bm = m; best = id; }
  }
  return best;
}

/** True if weapon slot has ammo to fire at all (any type), or infinite ammo. */
export function weaponHasAmmo(ctx: SimContext, e: Entity, weaponId: string): boolean {
  if (hasInfiniteAmmo(ctx, e)) return true;
  const per = ctx.defs.weapons.get(weaponId)?.ammoPerShot ?? 1;
  return weaponAmmoTypes(ctx, e, weaponId).some((id) => (e.ammo[id] ?? 0) >= per);
}

/** Phase 13d: some armed weapon (with ammo) of e could engage t right now. */
export function canEngage(ctx: SimContext, e: Entity, t: Entity): boolean {
  if (!canShoot(ctx, e)) return false;
  return e.weapons.some((ws) => weaponHasAmmo(ctx, e, ws.weaponId) && validTarget(ctx, e, t, weaponCtx(ctx, e, ws.weaponId)));
}

/** First target any armed weapon (with ammo) of e could engage right now, or null. */
export function engageableTarget(ctx: SimContext, spatial: SpatialHash, e: Entity): Entity | null {
  if (!canShoot(ctx, e)) return null;
  for (const ws of e.weapons) {
    if (!weaponHasAmmo(ctx, e, ws.weaponId)) continue;
    const t = acquireTarget(ctx, spatial, e, ws);
    if (t) return t;
  }
  return null;
}

/**
 * Effects of the combat pass that touch other entities, applied together at the end of the pass
 * (ARCHITECTURE 11f): hitscan impacts (damage, kills, bounty) and ambush reveals. Every shooter
 * thus sees the same world, whatever its id: a unit killed this tick still fires this tick.
 */
interface Deferred { hits: Projectile[]; fired: Entity[] }

export function updateCombat(ctx: SimContext, spatial: SpatialHash): void {
  const dt = ctx.dt;
  updateAmbushes(ctx, spatial); // phase 9: reveal timers, ambush triggers (orders.ts)
  resetSpotting(ctx); // phase 15: spotters as of the start of the pass
  const later: Deferred = { hits: [], fired: [] };
  for (const e of Object.values(ctx.state.entities)) {
    if (!isAlive(ctx, e)) continue;
    syncWeaponStates(ctx, e);
    for (const ws of e.weapons) ws.cooldown = Math.max(0, ws.cooldown - dt);
    if (!canShoot(ctx, e)) continue;
    if (holdsFire(e)) { for (const ws of e.weapons) ws.targetId = null; continue; }
    const turnRate = entityStat(ctx, e, 'turnRate');
    const aim = fireAim(e);
    for (let i = 0; i < e.weapons.length; i++) {
      const ws = e.weapons[i];
      const wdef = ctx.defs.weapons.get(ws.weaponId)!;
      // Phase 15: indirect weapons ordered to bombard a point fire only there (when in reach and allowed).
      const point = wdef.indirect && aim ? aim : null;
      const t = point ? null : acquireTarget(ctx, spatial, e, ws);
      ws.targetId = t ? t.id : null;
      if (point && !canBombard(ctx, e, ws.weaponId, point)) continue;
      if (point && wdef.friendlyFire && rtsRules(ctx.world.rules) && ownAtImpact(ctx, spatial, e, ws.weaponId, point)) continue; // 22a
      const at = t ?? point;
      if (!at) continue;
      const diff = angleDiff(ws.angle, bearing(e, at));
      const step = turnRate * dt;
      ws.angle = normAngle(Math.abs(diff) <= step ? ws.angle + diff : ws.angle + Math.sign(diff) * step);
      if (Math.abs(angleDiff(ws.angle, bearing(e, at))) > wdef.fireArc || ws.cooldown > 0) continue;

      const ammoId = pickAmmo(ctx, e, ws.weaponId, t);
      if (ammoId === null) {
        const dry = e.outOfAmmoReported ?? (e.outOfAmmoReported = []);
        if (!dry.includes(i)) { dry.push(i); ctx.events.push({ type: 'outOfAmmo', entityId: e.id }); }
        continue;
      }
      if (e.outOfAmmoReported?.includes(i)) {
        e.outOfAmmoReported = e.outOfAmmoReported.filter((k) => k !== i);
        if (!e.outOfAmmoReported.length) delete e.outOfAmmoReported;
      }
      if (!fuelForShot(ctx, e)) continue; // phase 9a: fuelPerShot
      if (e.formation !== undefined) noteContact(ctx, e, at.x, at.y); // phase 25: a member fired
      if (wdef.indirect) fireIndirect(ctx, e, ws, t, point!, ammoId, later);
      else fire(ctx, e, ws, t!, ammoId, later);
    }
  }
  for (const e of later.fired) onFired(ctx, e);
  impactAll(ctx, spatial, later.hits);
}

/**
 * Lands a batch of projectiles together: damage first, then the kills (bounty, 'destroyed',
 * removal), so no impact of the batch depends on which one came first (e.g. a shooter killed
 * by an earlier impact still counts as the source of a later one).
 */
function impactAll(ctx: SimContext, spatial: SpatialHash, batch: Projectile[]): void {
  if (!batch.length) return;
  const dying: Dying[] = [];
  for (const p of batch) impact(ctx, spatial, p, dying);
  for (const d of dying) finishKill(ctx, d.target, d.side);
}

/** rules.fuel: fuel a shot of e burns (unit def fuelPerShot; 0 = none or e burns no fuel). */
function shotFuel(ctx: SimContext, e: Entity): number {
  if (e.kind !== 'unit' || e.fuel === undefined || !fuelRuleOn(ctx.world.rules)) return 0;
  return ctx.defs.units.get(e.defId)?.fuelPerShot ?? 0;
}

/** e has the fuel for one more shot (phase 9a). */
export function fuelForShot(ctx: SimContext, e: Entity): boolean {
  const k = shotFuel(ctx, e);
  return k <= 0 || e.fuel! + 1e-9 >= k;
}

/** Burns the fuel of one shot; an emptied ground unit reports 'outOfFuel' (as when moving). */
function burnShotFuel(ctx: SimContext, e: Entity): void {
  const k = shotFuel(ctx, e);
  if (k <= 0 || e.fuel! <= 0) return;
  e.fuel = Math.max(0, e.fuel! - k);
  if (e.fuel <= 1e-9) {
    e.fuel = 0;
    if (e.layer !== 'air') ctx.events.push({ type: 'outOfFuel', entityId: e.id });
  }
}

function fire(ctx: SimContext, e: Entity, ws: WeaponState, t: Entity, ammoId: string, later: Deferred): void {
  const ammo = ctx.defs.ammoTypes.get(ammoId)!;
  spendShot(ctx, e, ws, ammoId, later);

  const accuracy = weaponStat(ctx, e, ws.weaponId, 'accuracy');
  const detAcc = entityStat(ctx, e, 'detectionAccuracy');
  const evasion = t.kind === 'unit' ? entityStat(ctx, t, 'evasion') : 0;
  const p = Math.min(HIT_MAX, Math.max(HIT_MIN, accuracy * (0.5 + 0.5 * detAcc) - evasion));
  const hit = ctx.rng() < p;
  let tx = t.x, ty = t.y;
  if (!hit) {
    const a = ctx.rng() * Math.PI * 2;
    const r = MISS_MIN + ctx.rng() * (MISS_MAX - MISS_MIN);
    tx += Math.cos(a) * r;
    ty += Math.sin(a) * r;
  }
  const damage = ammo.damage * weaponStat(ctx, e, ws.weaponId, 'damageMul');
  ctx.events.push({ type: 'shot', sourceId: e.id, weaponId: ws.weaponId, x: e.x, y: e.y, tx, ty, hit, ammoTypeId: ammoId });

  const proj: Projectile = {
    id: ctx.state.nextId++, side: e.side, ammoTypeId: ammoId, weaponId: ws.weaponId, sourceId: e.id,
    x: e.x, y: e.y, tx, ty, speed: weaponStat(ctx, e, ws.weaponId, 'projectileSpeed'),
    hit, targetId: t.id, damage, layer: t.layer,
  };
  if (proj.speed <= 0) later.hits.push(proj); // hitscan: lands at the end of the pass (simultaneous fire)
  else ctx.state.projectiles.push(proj);
}

/**
 * 22a (RTS; playtests I / sp-2: a standing bombard shelled the player's own tanks advancing through the point, killed a truck):
 * an own living ground unit that is not dug in (not e itself) is within the shells' reach of point p — scatter × the current
 * sight multiplier + the splash radius + 1 tile — so a friendlyFire weapon holds its bombard fire. Dug-in own units don't stop it
 * (they still take friendly fire × friendlyDugInMul: artillery can't freely cover its own trenches).
 */
function ownAtImpact(ctx: SimContext, spatial: SpatialHash, e: Entity, weaponId: string, p: Vec2): boolean {
  const art = ctx.world.rules.artillery;
  const s = pointSight(ctx, e, p.x, p.y);
  const mul = s === 'own' ? art.ownSightScatterMul : s === 'spotter' ? art.spotterScatterMul : art.blindScatterMul;
  const r = weaponStat(ctx, e, weaponId, 'scatter') * mul + weaponSplash(ctx, e, weaponId) + 1;
  for (const v of spatial.queryRadius(p.x, p.y, r)) {
    if (v === e || v.side !== e.side || v.kind !== 'unit' || v.layer !== 'ground' || !isAlive(ctx, v) || dugIn(v)) continue;
    if (Math.hypot(v.x - p.x, v.y - p.y) <= r + 1e-9) return true;
  }
  return false;
}

/**
 * Phase 15: e's indirect weapon may fire at the bombard point now: within [minRange, range], and the point is
 * seen by the side (own detection / spotters) or e has the blindFire ability.
 */
function canBombard(ctx: SimContext, e: Entity, weaponId: string, p: Vec2): boolean {
  const d = distTo(p.x, p.y, e);
  const w = ctx.defs.weapons.get(weaponId)!;
  if (d < w.minRange || d > weaponStat(ctx, e, weaponId, 'range')) return false;
  return pointSight(ctx, e, p.x, p.y) !== 'blind' || hasAbility(ctx, e, 'blindFire');
}

/** Consumes ammo / sets reload / burns fuel for one shot (shared by direct and indirect fire). */
function spendShot(ctx: SimContext, e: Entity, ws: WeaponState, ammoId: string, later: Deferred): void {
  const wdef = ctx.defs.weapons.get(ws.weaponId)!;
  if (!hasInfiniteAmmo(ctx, e)) {
    e.ammo[ammoId] = (e.ammo[ammoId] ?? 0) - wdef.ammoPerShot;
  }
  ws.cooldown = weaponStat(ctx, e, ws.weaponId, 'reloadTime');
  burnShotFuel(ctx, e);
  later.fired.push(e);
}

/**
 * Phase 15 indirect fire: no hit roll — the shell lands uniformly within scatter × mul of the aim point
 * (target's position at fire time, or the bombard point), mul = rules.artillery own / spotter / blind,
 * and does its damage there (impact: splash, friendlyFire). A moving target can leave the spot meanwhile.
 */
function fireIndirect(ctx: SimContext, e: Entity, ws: WeaponState, t: Entity | null, point: Vec2 | null, ammoId: string, later: Deferred): void {
  spendShot(ctx, e, ws, ammoId, later);
  const art = ctx.world.rules.artillery;
  const aim = t ?? point!;
  let mul: number;
  if (t) {
    mul = selfSees(ctx, e, t, weaponCtx(ctx, e, ws.weaponId)) ? art.ownSightScatterMul : art.spotterScatterMul;
  } else {
    const s = pointSight(ctx, e, aim.x, aim.y);
    mul = s === 'own' ? art.ownSightScatterMul : s === 'spotter' ? art.spotterScatterMul : art.blindScatterMul;
  }
  const R = weaponStat(ctx, e, ws.weaponId, 'scatter') * mul;
  const a = ctx.rng() * Math.PI * 2;
  const r = R * Math.sqrt(ctx.rng()); // uniform over the disc
  const tx = aim.x + Math.cos(a) * r, ty = aim.y + Math.sin(a) * r;
  const ammo = ctx.defs.ammoTypes.get(ammoId)!;
  const damage = ammo.damage * weaponStat(ctx, e, ws.weaponId, 'damageMul');
  ctx.events.push({ type: 'shot', sourceId: e.id, weaponId: ws.weaponId, x: e.x, y: e.y, tx, ty, hit: true, ammoTypeId: ammoId });
  const targets = weaponTargets(ctx, e, ws.weaponId);
  const proj: Projectile = {
    id: ctx.state.nextId++, side: e.side, ammoTypeId: ammoId, weaponId: ws.weaponId, sourceId: e.id,
    x: e.x, y: e.y, tx, ty, speed: weaponStat(ctx, e, ws.weaponId, 'projectileSpeed'),
    hit: false, targetId: t ? t.id : null, damage,
    layer: t ? t.layer : targets.includes('ground') ? 'ground' : targets[0],
  };
  if (proj.speed <= 0) later.hits.push(proj);
  else ctx.state.projectiles.push(proj);
}

export function updateProjectiles(ctx: SimContext, spatial: SpatialHash): void {
  const st = ctx.state;
  const keep: Projectile[] = [];
  const arrived: Projectile[] = [];
  for (const p of st.projectiles) {
    if (p.hit && p.targetId !== null) {
      const t = st.entities[p.targetId];
      if (t) { p.tx = t.x; p.ty = t.y; }
    }
    const dx = p.tx - p.x, dy = p.ty - p.y;
    const d = Math.hypot(dx, dy);
    const step = p.speed * ctx.dt;
    if (d <= step) {
      p.x = p.tx; p.y = p.ty;
      arrived.push(p);
    } else {
      p.x += (dx / d) * step;
      p.y += (dy / d) * step;
      keep.push(p);
    }
  }
  st.projectiles = keep;
  impactAll(ctx, spatial, arrived);
}

function impact(ctx: SimContext, spatial: SpatialHash, p: Projectile, dying: Dying[]): void {
  const ammo = ctx.defs.ammoTypes.get(p.ammoTypeId)!;
  ctx.events.push({ type: 'impact', x: p.tx, y: p.ty, radius: ammo.splashRadius, ammoTypeId: p.ammoTypeId });
  const target = p.targetId !== null ? ctx.state.entities[p.targetId] : undefined;
  const layer: Layer = p.layer;
  // Phase 16: friendly fire on own dug-in units / own structures × rules.artillery.friendlyDugInMul.
  const dugMul = ctx.world.rules.artillery.friendlyDugInMul;
  const vs = (t: Entity) => (ammo.vsArmor[getDef(ctx, t).armorClass] ?? 1) *
    (dugMul !== 1 && t.side === p.side && (t.kind !== 'unit' || dugIn(t)) ? dugMul : 1);

  if (p.hit && target && isAlive(ctx, target)) {
    applyDamage(ctx, target, p.damage * vs(target), p.side, p.sourceId, dying);
  }
  // Phase 15: friendlyFire — the splash (and an indirect shell's direct hit) also hurts own entities.
  const wdef = ctx.defs.weapons.get(p.weaponId);
  const ff = wdef?.friendlyFire === true;
  const R = ammo.splashRadius;
  if (R <= 0) {
    if (!wdef?.indirect) return;
    // Phase 15: a shell without splash hits the nearest entity within SHELL_DIRECT of where it lands (ties: lowest id).
    let best: Entity | null = null, bd = Infinity;
    for (const v of spatial.queryRadius(p.tx, p.ty, SHELL_DIRECT + structMargin(ctx.defs))) {
      if ((!ff && v.side === p.side) || v.layer !== layer || !isAlive(ctx, v)) continue;
      const d = distTo(p.tx, p.ty, v);
      if (d <= SHELL_DIRECT && d < bd) { best = v; bd = d; }
    }
    if (best) applyDamage(ctx, best, p.damage * vs(best), p.side, p.sourceId, dying);
    return;
  }
  for (const v of spatial.queryRadius(p.tx, p.ty, R + structMargin(ctx.defs))) {
    if ((!ff && v.side === p.side) || v.layer !== layer || !isAlive(ctx, v)) continue;
    if (p.hit && v === target) continue;
    const d = distTo(p.tx, p.ty, v);
    if (d >= R) continue;
    const amount = p.damage * vs(v) * (1 - d / R);
    if (amount > 0) applyDamage(ctx, v, amount, p.side, p.sourceId, dying);
  }
}

/** Phase 16: a unit dug in — entrenched (behaviour / order) or an entrench / ambush order that finished digging. */
function dugIn(u: Entity): boolean {
  const o = u.order;
  return u.state === 'entrenched' || ((o?.type === 'entrench' || o?.type === 'ambush') && o.dug);
}

/** A target brought to 0 hp in a batch of impacts, finished at the end of the batch. */
interface Dying { target: Entity; side: Side }

/**
 * Applies damage (entrenched multiplier included); on death: bounty, 'destroyed', removal.
 * `sourceId` (optional) = the shooter, used for supply danger marks (air attackers leave none).
 * With `dying`, a kill is only recorded there (hp 0: no longer a valid target) and finished by the caller.
 */
export function applyDamage(ctx: SimContext, target: Entity, amount: number, sourceSide: Side, sourceId?: number, dying?: Dying[]): void {
  if (ctx.state.entities[target.id] !== target || target.hp <= 0) return;
  if (target.kind === 'unit' && target.state === 'entrenched') {
    amount *= ctx.defs.units.get(target.defId)?.entrenchedDamageTaken ?? 1;
  }
  if (amount <= 0) return;
  // Phase 17 (rules.orders.springOnDamage): enemy damage springs an un-sprung ambush group (not friendly fire).
  // 18a: only a dug-in member counts — a group still walking to its spot is not an ambush yet.
  if (sourceSide !== target.side && target.order?.type === 'ambush' && !target.order.sprung && target.order.dug &&
      ctx.world.rules.orders.springOnDamage) springAmbush(ctx, target);
  target.hp -= amount;
  if (target.formation !== undefined && sourceSide !== target.side) { // phase 25: a member hit by an enemy — contact at the shooter
    const src = sourceId !== undefined ? ctx.state.entities[sourceId] : undefined;
    // 25h (playtest O: support shelled its own formation): shooter unknown (dead) — contact time only, never the member's own spot
    if (src) noteContact(ctx, target, src.x, src.y); else noteContact(ctx, target);
  }
  if (target.kind !== 'unit') target.lastDamagedAt = ctx.state.time; // phase 9a repair delay
  // 21a (RTS, crews): enemy fire on a site or on one of its crew — the crew pulls back for a while (construction.ts)
  if (sourceSide !== target.side && ctx.world.rules.construction.crews.enabled && rtsRules(ctx.world.rules) &&
      (target.kind === 'unit' ? target.buildingAt !== undefined : target.buildRemaining > 0)) target.crewHitAt = ctx.state.time;
  ctx.events.push({ type: 'damage', entityId: target.id, amount });
  // 22a (RTS; playtest H: the HQ fell in ~15 s with no warning): an own structure under enemy fire — 'structureAttacked',
  // at most once per structure per ATTACKED_EVENT_GAP s (Entity.attackedAt)
  if (sourceSide !== target.side && target.kind !== 'unit' && !target.planned && rtsRules(ctx.world.rules) && !isTerrainWork(ctx, target) &&
      (target.attackedAt === undefined || ctx.state.time - target.attackedAt + 1e-9 >= ATTACKED_EVENT_GAP)) {
    target.attackedAt = ctx.state.time;
    ctx.events.push({ type: 'structureAttacked', entityId: target.id, defId: target.defId, side: target.side, x: target.x, y: target.y });
  }
  // A supply unit destroyed or badly hit by a ground / structure shooter: its side remembers the
  // spot (logistics routes around it). Aircraft move on, so the road spot says little about them.
  if (target.kind === 'unit' && sourceSide !== target.side &&
      ctx.defs.units.get(target.defId)?.behavior === 'supply' &&
      (sourceId === undefined || ctx.state.entities[sourceId]?.layer !== 'air') &&
      target.hp <= ctx.world.rules.logistics.dangerHpFraction * entityStat(ctx, target, 'hp') + 1e-9) {
    markDanger(ctx, target.side, target.x, target.y);
  }
  if (target.hp > 0) return;
  target.hp = 0;
  if (dying) dying.push({ target, side: sourceSide });
  else finishKill(ctx, target, sourceSide);
}

/** Death of a 0-hp target: bounty to the killer's side, 'destroyed', removal. */
function finishKill(ctx: SimContext, target: Entity, sourceSide: Side): void {
  if (sourceSide !== target.side && target.kind === 'unit') {
    ctx.state.sides[sourceSide].money += ctx.defs.units.get(target.defId)?.bounty ?? 0;
  }
  ctx.events.push({
    type: 'destroyed', entityId: target.id, defId: target.defId, kind: target.kind,
    side: target.side, x: target.x, y: target.y,
  });
  tallyDestroyed(ctx, target); // phase 24
  removeEntity(ctx, target.id);
}

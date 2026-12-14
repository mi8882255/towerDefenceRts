/**
 * Sustain (ARCHITECTURE.md "Фаза 8" → 8a): fuel crashes, retreat triggers, rearming at a base,
 * leaving the map. Runs after logistics and before unit movement.
 *
 * Fuel burn itself happens in movement.moveAlongPath (per tile actually moved); an empty ground
 * unit just stops ('outOfFuel' there), an empty air unit not on the ground (rearming) crashes here:
 * 'destroyed' with cause 'fuel', no bounty.
 *
 * Retreat (rules.retreat.enabled), combat units only (not supply / engineer):
 *   trigger   ammo (retreatAmmo; 0 = every weapon dry), fuel (retreatFuel; air also when the fuel
 *             left is ≤ AIR_HOME_FUEL_MARGIN × the fuel needed to reach its base), hp (retreatHp);
 *             checked in that order → 'retreat' event, state 'retreating', retreatReason, rearmAtId.
 *   base      nearest (straight line, ties by id) own completed: air → airfield; ground →
 *             factory / depot, else hq. None → rearmAtId = null: drive to the nearest own spawn
 *             point and leave the map ('departed', removed, no bounty).
 *   arrive    ground: within SUPPLY_RADIUS of the footprint, or at the end of the path (road units:
 *             the nearest road point); air: over the base centre → state 'rearming'.
 *   rearm     factory / depot / airfield hand over up to def.rearmRate units/s from their storage
 *             (ammo of the accepted types and fuel, the scarcer as a fraction first); any base heals
 *             rules.retreat.baseRepairRate × max hp per s. Trucks serve the unit as a normal consumer.
 *   resume    ammo (if it holds ammo) ≥ resumeFraction and fuel ≥ resumeFuelFraction (14a.6; missing =
 *             resumeFraction) of capacity, hp > retreatHp
 *             → 'rearmed', state 'moving'. Phase 16: also on the way (a truck refilled it, the trigger
 *             no longer holds) — it stops retreating right there. Phase 17: on the way, another reason that
 *             triggers now replaces retreatReason; none → it stops once the reason's own resume level is reached.
 *   give up   rearmIdle counts seconds with nothing received and no own truck assigned;
 *             ≥ maxWait: has ammo → back to battle (the retreat reason stays in retreatReason and
 *             suppresses that trigger until its condition clears — no bouncing; phase 17: not after a move
 *             order that called a retreat off has arrived, nor after 'resume'); dry → keeps waiting
 *             (13d; leaving the map only when the side has no base at all).
 * A base that is gone is replaced by the next nearest one (or none → leave the map).
 * Phase 12: resupply order (beginResupply, retreatReason 'order', also with rules.retreat off): same
 * trip, but refills to 100 % (hp too if baseRepairRate > 0), never leaves the map (no base / give-up →
 * back to its order). 12c.1: a retreating unit that hasn't moved for maxWait s with no truck coming
 * gets a hold order where it stands; a ground unit with an empty tank doesn't block the waves-cleared win.
 * 18a: a player hold (order.system unset) suppresses every trigger except air fuel; a game-issued hold (system) does
 * not. Base choice prefers the nearest base that supplies the needed type (factory producing it, or stock + incoming
 * cargo); a ground unit that would run dry on the way (or does) strands where it is (strandedFuel) and waits for a
 * truck until its resume level — re-checking only when its fuel grew; a fuel retreat at an empty base never gives up.
 * 19a: a stranded unit that can't take more fuel stops waiting (unstrand); RTS worlds: a retreat keeps entrench / ambush
 * (re-dug after rearming) and bombard / watch (order.at); at a base the reason follows what triggers; aircraft relaunch
 * only full and drop an order beyond a round trip (parkIfOutOfReach → hold at the airfield, orders.parkAt).
 *
 * All state lives on the entity (fuel, retreatReason, rearmAtId, rearmIdle, path...), so saves are exact.
 */
import type { UnitDef } from './schema';
import type { Entity, EntityId, SimContext, Vec2 } from './types';
import { distTo, weaponHasAmmo } from './combat';
import { computePath, moveAlongPath, takePathRequest, unitPathMode } from './movement';
import { removeEntity } from './economy';
import { entityStat, fuelRuleOn, hasInfiniteAmmo, rtsRules } from './stats';
import { SUPPLY_RADIUS, isStore, linkReserve, needLists } from './logistics';
import { routeCost } from './terrain';
import { tallyDestroyed } from './score';
import { endResupply, holdHere } from './orders';

/** Air units turn home when the fuel left is at most this × the fuel needed to get there. */
export const AIR_HOME_FUEL_MARGIN = 1.25;
/** A retreating unit retries an unreachable route this often (seconds). */
const REPATH_RETRY = 1;
/** Leaving units vanish within this distance of the spawn point (tiles). */
const DEPART_RADIUS = 0.5;

const EPS = 1e-9;
/**
 * 18a: a store counts as able to supply a retreating unit when its stock (+ cargo of own trucks heading there) of the
 * needed type is at least min(missing, this × the unit's capacity) — a depot with a few units of fuel is no destination.
 */
const BASE_SUPPLY_MIN = 0.25;
/** 21a: a unit on a give-up hold with an unmet need (dry / fuel low) retries a resupply trip this often (s). */
export const GIVEUP_RETRY = 30;
/** 21a: an attack / attack-move order whose target is farther than this (tiles) is not resumed after rearming (RTS, ground). */
export const RESUME_ATTACK_MAX = 30;
/** 21a: a stranded unit with fuel left stops waiting after this × rules.retreat.maxWait even with a truck assigned. */
export const STRAND_MAX_MUL = 3;
/** 21a: reachableBase tries at most this many candidate bases (nearest first; a path each). */
const REACH_CANDIDATES = 3;
/** 22a: a retreating ground unit (RTS) re-picks its base this often (s; staggered by id) and when an own depot / factory is completed... */
export const BASE_RECHECK = 10;
/** ...within this distance (tiles) of it; */
export const REBASE_BUILT_RADIUS = 60;
/** ...it switches to a reachable supplying base at least this much closer (tiles, straight line) than its current one. */
export const REBASE_GAIN = 5;
/** 22a: a regroup point closer than this (tiles) to where the unit rearmed is not worth driving back to — it holds there. */
const REGROUP_MIN = 6;

type Reason = 'ammo' | 'fuel' | 'hp';
const REASONS: readonly Reason[] = ['ammo', 'fuel', 'hp'];

function total(ammo: Record<string, number>): number {
  let n = 0;
  for (const k in ammo) n += ammo[k];
  return n;
}

function isCombatUnit(def: UnitDef): boolean {
  return def.behavior !== 'supply' && def.behavior !== 'engineer';
}

/** Ammo capacity if the unit's ammo is tracked (finite ammo, weapons, capacity > 0), else 0. */
function ammoCap(ctx: SimContext, e: Entity, def: UnitDef): number {
  if (hasInfiniteAmmo(ctx, e) || e.weapons.length === 0) return 0;
  return Math.floor(entityStat(ctx, e, 'ammoCapacity'));
}

function hasAmmo(ctx: SimContext, e: Entity, def: UnitDef): boolean {
  if (ammoCap(ctx, e, def) <= 0) return true;
  return e.weapons.some((ws) => weaponHasAmmo(ctx, e, ws.weaponId));
}

function clearNav(e: Entity): void {
  delete e.path;
  e.pathIndex = 0;
  delete e.pathVersion;
  delete e.repathAt;
  e.goalId = null;
}

// ---------------------------------------------------------------- bases

function baseKindOk(ctx: SimContext, b: Entity, air: boolean, hq: boolean): boolean {
  if (b.kind !== 'building') return false;
  const k = ctx.defs.buildings.get(b.defId)?.kind;
  if (air) return k === 'airfield';
  return hq ? k === 'hq' : k === 'factory' || k === 'depot';
}

function usableBase(e: Entity, b: Entity | undefined): b is Entity {
  return !!b && b.side === e.side && b.hp > 0 && b.buildRemaining <= 0;
}

/** 18a: what a retreating ground unit goes to a base for: missing fuel (fuel type) and / or missing ammo (type lists). */
interface Wanted { fuel: number; ft: string | null; ammo: number; lists: string[][]; fuelCap: number; ammoCap: number }

function wanted(ctx: SimContext, e: Entity, def: UnitDef, reason: Reason | 'order'): Wanted | null {
  if (reason === 'hp') return null; // any base heals
  const ft = fuelRuleOn(ctx.world.rules) ? ctx.world.rules.fuel.ammoType ?? null : null;
  const fuelCap = e.fuel !== undefined && ft ? def.fuel : 0;
  const cap = ammoCap(ctx, e, def);
  const w: Wanted = { fuel: 0, ft, ammo: 0, lists: [], fuelCap, ammoCap: cap };
  if ((reason === 'fuel' || reason === 'order') && fuelCap > 0) w.fuel = Math.max(0, fuelCap - e.fuel!);
  if ((reason === 'ammo' || reason === 'order') && cap > 0) { w.ammo = Math.max(0, cap - total(e.ammo)); w.lists = needLists(ctx, e); }
  return w.fuel > EPS || w.ammo > EPS ? w : null;
}

/**
 * 18a: base b can supply what e wants: a factory that makes the type (or has it in storage), a store with stock +
 * cargo of own trucks heading to it ≥ min(missing, BASE_SUPPLY_MIN × capacity). An hq never.
 */
function supplies(ctx: SimContext, b: Entity, w: Wanted): boolean {
  const bk = ctx.defs.buildings.get(b.defId);
  if (!bk || !(bk.kind === 'factory' || isStore(ctx, b))) return false;
  let incoming: Record<string, number> | null = null;
  const have = (types: string[]): number => {
    if (!incoming) {
      incoming = {};
      for (const t of Object.values(ctx.state.entities)) {
        if (t.side !== b.side || t.deliverToId !== b.id || t.kind !== 'unit' || ctx.defs.units.get(t.defId)?.behavior !== 'supply') continue;
        for (const k in t.ammo) incoming[k] = (incoming[k] ?? 0) + t.ammo[k];
      }
    }
    let n = 0;
    for (const t of new Set(types)) n += (b.ammo[t] ?? 0) + (incoming[t] ?? 0);
    return n;
  };
  const enough = (types: string[], missing: number, cap: number): boolean => {
    // a factory that makes the type (pinned `producing` = only that one; productionRate > 0)
    if (bk.kind === 'factory' && entityStat(ctx, b, 'productionRate') > 0 &&
        types.some((t) => (b.producing ? b.producing === t : bk.produces.includes(t)))) return true;
    return have(types) + EPS >= Math.min(missing, Math.max(1, BASE_SUPPLY_MIN * cap));
  };
  if (w.fuel > EPS && !enough([w.ft!], w.fuel, w.fuelCap)) return false;
  if (w.ammo > EPS && !enough(w.lists.flat(), w.ammo, w.ammoCap)) return false;
  return true;
}

/** 22a: base b holds at least one unit of a type e wants (stock + incoming cargo), or is a factory making one. */
function holdsAny(ctx: SimContext, b: Entity, w: Wanted): boolean {
  const lowered: Wanted = { ...w, fuelCap: Math.min(w.fuelCap, 4), ammoCap: Math.min(w.ammoCap, 4), fuel: Math.min(w.fuel, 1), ammo: Math.min(w.ammo, 1) };
  return supplies(ctx, b, lowered);
}

/**
 * Nearest own completed base for e (see header), or null. 18a: for a ground unit retreating for fuel / ammo (or an
 * ordered resupply) the nearest base that can supply it (supplies) wins; none can → the nearest one, as before.
 */
function chooseBase(ctx: SimContext, e: Entity, def: UnitDef, reason?: Reason | 'order'): Entity | null {
  const air = def.movement === 'air';
  if (air && reason && reason !== 'hp' && airParking(ctx, def)) return airBase(ctx, e, def, reason, null); // 25h
  const w = air || !reason ? null : wanted(ctx, e, def, reason);
  for (const hq of air ? [false] : [false, true]) {
    let best: Entity | null = null, bd = Infinity;
    let ok: Entity | null = null, od = Infinity;
    for (const b of Object.values(ctx.state.entities)) {
      if (!usableBase(e, b) || !baseKindOk(ctx, b, air, hq)) continue;
      const d = Math.hypot(b.x - e.x, b.y - e.y);
      if (d < bd - EPS) { best = b; bd = d; }
      if (w && !hq && d < od - EPS && supplies(ctx, b, w)) { ok = b; od = d; }
    }
    if (ok) return ok;
    if (best) return best;
  }
  return null;
}

/** 25h: an airfield farther than the nearest one by more than this (tiles) is never picked for its stock. */
export const AIR_BASE_DETOUR = 80;
/** 25h: an aircraft goes to an airfield only if it holds this × the fuel for the flight there. */
export const AIR_BASE_FUEL_MARGIN = 1.1;

/**
 * 25h (pt3 Q#2 / N#6: aircraft sat at a dry airfield next to a stocked one — the base was the nearest airfield, stock unchecked):
 * the airfield for aircraft e (airParking) going home for `reason` — among own airfields it reaches on its fuel
 * (AIR_BASE_FUEL_MARGIN) and at most AIR_BASE_DETOUR tiles farther than the nearest one: the nearest that supplies everything
 * it lacks (fuel and ammo), else the nearest that supplies what the reason needs, else the nearest airfield (as before).
 * `except` (a dry airfield it leaves) is skipped for the stocked picks. Null = no airfield.
 */
function airBase(ctx: SimContext, e: Entity, def: UnitDef, reason: Reason | 'order', except: Entity | null): Entity | null {
  const all = wanted(ctx, e, def, 'order');
  const own = wanted(ctx, e, def, reason);
  let near: Entity | null = null, nd = Infinity;
  const cands: { b: Entity; d: number }[] = [];
  for (const b of Object.values(ctx.state.entities)) {
    if (!usableBase(e, b) || !baseKindOk(ctx, b, true, false)) continue;
    const d = Math.hypot(b.x - e.x, b.y - e.y);
    if (d < nd - EPS) { near = b; nd = d; }
    cands.push({ b, d });
  }
  if (!near) return null;
  const fuel = e.fuel ?? Infinity;
  const ok = cands.filter(({ b, d }) => b !== except && d <= nd + AIR_BASE_DETOUR + EPS &&
    (def.fuelUse <= 0 || d * def.fuelUse * AIR_BASE_FUEL_MARGIN <= fuel + EPS || b === near));
  ok.sort((p, q) => p.d - q.d || p.b.id - q.b.id);
  for (const w of [all, own]) {
    if (!w) continue;
    const hit = ok.find(({ b }) => supplies(ctx, b, w));
    if (hit) return hit.b;
  }
  return near;
}

/** Nearest own spawn point (straight line, first on ties), or null. */
function nearestSpawn(ctx: SimContext, e: Entity): Vec2 | null {
  let best: Vec2 | null = null, bd = Infinity;
  for (const s of ctx.world.map.spawns) {
    if (s.side !== e.side) continue;
    const d = Math.hypot(s.x - e.x, s.y - e.y);
    if (d < bd - EPS) { best = { x: s.x, y: s.y }; bd = d; }
  }
  return best;
}

// ---------------------------------------------------------------- triggers

function triggered(ctx: SimContext, e: Entity, def: UnitDef, r: Reason): boolean {
  switch (r) {
    case 'ammo': {
      if (def.retreatAmmo === null) return false;
      const cap = ammoCap(ctx, e, def);
      if (cap <= 0) return false;
      if (def.retreatAmmo <= 0) return !e.weapons.some((ws) => weaponHasAmmo(ctx, e, ws.weaponId));
      return total(e.ammo) <= def.retreatAmmo * cap + EPS;
    }
    case 'fuel': {
      if (e.fuel === undefined || def.fuel <= 0) return false;
      if (e.fuel <= def.retreatFuel * def.fuel + EPS) return true;
      if (def.movement !== 'air' || def.fuelUse <= 0) return false;
      const home: Vec2 | null = chooseBase(ctx, e, def) ?? nearestSpawn(ctx, e);
      if (!home) return false;
      const need = Math.hypot(home.x - e.x, home.y - e.y) * def.fuelUse;
      return e.fuel <= AIR_HOME_FUEL_MARGIN * need + EPS;
    }
    case 'hp':
      return def.retreatHp !== null && e.hp <= def.retreatHp * entityStat(ctx, e, 'hp') + EPS;
  }
}

/** First active trigger, skipping the one suppressed by a give-up (retreatReason while fighting). */
function retreatTrigger(ctx: SimContext, e: Entity, def: UnitDef): Reason | null {
  if (e.retreatReason && (e.retreatReason === 'order' || !triggered(ctx, e, def, e.retreatReason))) delete e.retreatReason;
  // 18a (playtests A1 / B1): an explicit (player) hold suppresses every trigger — the unit stays and trucks top it up
  // (logistics.topsUp / urgent). Aircraft still go home for fuel (holding = circling, it would crash).
  if (e.order?.type === 'hold' && !e.order.system) return def.movement === 'air' && triggered(ctx, e, def, 'fuel') ? 'fuel' : null;
  // 12c.1: a ground unit holding with an empty tank can't go anywhere — it waits for a truck.
  if (e.order?.type === 'hold' && emptyTank(e)) return null;
  // 18a (playtest A1: a dry tank given a little fuel drove off on its own and ran dry again): a ground unit with no order
  // and an empty tank retreats for fuel even when a give-up suppresses that — it strands where it is (retreatStep) and
  // resumes only at resumeFuelFraction.
  if (!e.order && e.guardOf === undefined && e.buildingAt === undefined && emptyTank(e) && triggered(ctx, e, def, 'fuel')) return 'fuel';
  for (const r of REASONS) {
    if (!triggered(ctx, e, def, r)) continue;
    if (r !== e.retreatReason) return r;
    // Phase 17 (playtest #5): the move order that called the retreat off has arrived — the order is done, so the
    // trigger works again (an explicit hold keeps suppressing: it stays and trucks top it up, see logistics.topsUp).
    if (e.order?.type === 'move' && e.order.arrived) return r;
    // A give-up with some ammo left suppresses the ammo trigger, but not once every weapon is dry:
    // otherwise a dry unit would idle in the field for good (and block the waves-cleared win).
    // 13d: a retreat called off by a move / attack / hold order stays suppressed (the order wins).
    if (r === 'ammo' && !commanded(e) && !e.weapons.some((ws) => weaponHasAmmo(ctx, e, ws.weaponId))) return r;
  }
  return null;
}

/** 13d: has a move / attack / hold order (it may have called off a retreat, orders.ts). */
function commanded(e: Entity): boolean {
  const t = e.order?.type;
  return t === 'move' || t === 'hold' || t === 'attack';
}

function startRetreat(ctx: SimContext, e: Entity, def: UnitDef, reason: Reason, base?: Entity): void {
  ctx.events.push({ type: 'retreat', entityId: e.id, reason });
  e.state = 'retreating';
  e.retreatReason = reason;
  e.rearmAtId = (base ?? chooseBase(ctx, e, def, reason))?.id ?? null;
  delete e.rearmIdle;
  delete e.resupplyRetryAt;
  delete e.strandedFuel;
  delete e.entrenchIdle;
  // Phase 9: retreating drops a dig-in order (entrench / ambush); the speed limit stays.
  // Phase 12: move / hold orders are kept and resumed after rearming (13d: attack too).
  // 19a (playtest D: a tank ordered to dig in came back from rearming order-less and drove alone at the enemy HQ), RTS
  // worlds: entrench / ambush are kept too (dug again at the spot after rearming, like an ordered resupply), bombard /
  // watch remember where the unit stood (it drives back there first).
  const o = e.order;
  // 22a (RTS, ground): an attack / attack-move retreat remembers where it started — the regroup point (finishRearm)
  if (rtsRules(ctx.world.rules) && e.layer !== 'air' && (o?.type === 'attack' || (o?.type === 'move' && o.attack && !o.arrived))) {
    e.regroupAt = { x: e.x, y: e.y };
  } else delete e.regroupAt;
  if (o?.type === 'move') o.arrived = false;
  else if (rtsRules(ctx.world.rules) && (o?.type === 'entrench' || o?.type === 'ambush')) {
    o.dug = false;
    o.digLeft = ctx.world.rules.orders.digInTime;
  } else if (rtsRules(ctx.world.rules) && (o?.type === 'bombard' || o?.type === 'watch')) o.at ??= { x: e.x, y: e.y };
  else if (o?.type !== 'hold' && o?.type !== 'attack') delete e.order;
  delete e.revealed;
  clearNav(e);
}

// ---------------------------------------------------------------- per tick

export function updateSustain(ctx: SimContext): void {
  const retreat = ctx.world.rules.retreat.enabled;
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind !== 'unit' || e.hp <= 0 || ctx.state.entities[e.id] !== e) continue;
    const def = ctx.defs.units.get(e.defId);
    if (!def || !isCombatUnit(def)) continue;
    if (e.layer === 'air' && e.fuel !== undefined && e.fuel <= EPS && e.state !== 'rearming') {
      crash(ctx, e);
      continue;
    }
    const ordered = e.retreatReason === 'order';
    if (!retreat && !ordered) continue;
    if (e.state === 'retreating') { retreatStep(ctx, e, def); continue; }
    if (e.state === 'rearming') { updateRearming(ctx, e, def); continue; }
    if (!retreat) continue;
    if (retryGiveUp(ctx, e, def)) continue; // 21a
    const r = retreatTrigger(ctx, e, def);
    if (r) {
      startRetreat(ctx, e, def, r);
      updateRetreating(ctx, e, def);
    }
  }
}

function crash(ctx: SimContext, e: Entity): void {
  e.hp = 0;
  ctx.events.push({
    type: 'destroyed', entityId: e.id, defId: e.defId, kind: e.kind, side: e.side, x: e.x, y: e.y, cause: 'fuel',
  });
  tallyDestroyed(ctx, e); // phase 24
  removeEntity(ctx, e.id);
}

function depart(ctx: SimContext, e: Entity): void {
  ctx.events.push({ type: 'departed', entityId: e.id, defId: e.defId, side: e.side });
  removeEntity(ctx, e.id);
}

/**
 * Phase 12 resupply order: e heads for its nearest base (retreatReason 'order', no 'retreat' event),
 * refills to full there and comes back (orders.ts keeps / prepares its order). False if no base.
 */
export function beginResupply(ctx: SimContext, e: Entity): boolean {
  const def = ctx.defs.units.get(e.defId);
  if (!def || !isCombatUnit(def)) return false;
  const base = chooseBase(ctx, e, def, 'order');
  if (!base) return false;
  e.state = 'retreating';
  e.retreatReason = 'order';
  e.rearmAtId = base.id;
  delete e.rearmIdle;
  delete e.strandedFuel;
  clearNav(e);
  return true;
}

/** Ground unit with fuel tracked and an empty tank (can't move). */
function emptyTank(e: Entity): boolean {
  return e.layer !== 'air' && e.fuel !== undefined && e.fuel <= EPS;
}

/**
 * One tick of a retreating unit plus 12c.1: a unit that hasn't moved, with no own truck coming,
 * for rules.retreat.maxWait s (rearmIdle) is stranded (dry tank, unreachable base): it holds where
 * it stands (the retreat reason stays and suppresses that trigger), an ordered resupply is called off.
 */
function retreatStep(ctx: SimContext, e: Entity, def: UnitDef): void {
  // Phase 16 (playtest #4: "retreating, ret:ammo" with a full magazine): a truck refilled it on the way —
  // nothing left to fetch, so it is rearmed where it is (as at the base) instead of driving on.
  // Not for a reason that still triggers (resumeFraction below the trigger level would bounce every tick).
  const r = e.retreatReason;
  if (r && (r === 'order' || !triggered(ctx, e, def, r)) && resumeReady(ctx, e, def)) { finishRearm(ctx, e); return; }
  if (syncReason(ctx, e, def)) { finishRearm(ctx, e); return; }
  rebase(ctx, e, def); // 22a
  // 18a: stranded (can't reach the base on its fuel / ran dry): waits where it is for trucks; only more fuel makes it
  // look again (a supplying base it can now reach → drives on, else strands again with the new amount).
  if (e.strandedFuel !== undefined) {
    // 19a (playtests D/F: whole armies froze "retreating" with 120/120 fuel): a full tank can't get any fuller — waiting
    // for a truck is pointless. An ordered resupply ends (back to its order, else holds here); another reason gives up.
    if (!canTakeFuel(e, def)) { unstrand(ctx, e); return; }
    if (e.fuel === undefined || e.fuel <= e.strandedFuel + EPS) {
      // 21a (playtest G: APCs froze "retreating" with 129/140 and 72/140 fuel for 150+ s — trucks never came, their routes
      // ran past enemy units): a stranded unit with fuel left doesn't wait forever (strandWait).
      if (rtsRules(ctx.world.rules) && !emptyTank(e)) strandWait(ctx, e, def);
      else if (rtsRules(ctx.world.rules)) emptyStrandWait(ctx, e);
      return;
    }
    delete e.strandedFuel;
    e.rearmAtId = chooseBase(ctx, e, def, reasonOf(e))?.id ?? e.rearmAtId;
    clearNav(e);
  } else if (emptyTank(e) && e.rearmAtId != null) {
    strand(ctx, e);
    return;
  }
  const x = e.x, y = e.y;
  updateRetreating(ctx, e, def);
  if (e.state !== 'retreating' || ctx.state.entities[e.id] !== e) return;
  if (e.strandedFuel !== undefined) return;
  if (emptyTank(e) && e.rearmAtId != null) { strand(ctx, e); return; } // ran dry on the way (18a)
  if (Math.hypot(e.x - x, e.y - y) > EPS || truckComing(ctx, e)) { e.rearmIdle = 0; return; }
  e.rearmIdle = (e.rearmIdle ?? 0) + ctx.dt;
  if (e.rearmIdle + EPS < ctx.world.rules.retreat.maxWait) return;
  if (e.retreatReason === 'order') {
    endResupply(e);
    if (!e.order && e.guardOf === undefined) holdHere(e, true);
    return;
  }
  giveUpHold(ctx, e);
}

/** 19a: a unit with a fuel tank that a truck could still add to (logistics: whole units, floor(capacity − fuel) ≥ 1). */
function canTakeFuel(e: Entity, def: UnitDef): boolean {
  return e.fuel !== undefined && def.fuel > 0 && Math.floor(def.fuel - e.fuel + EPS) >= 1;
}

/**
 * 19a: a stranded unit that can't gain more fuel stops waiting: an ordered resupply ends (its order resumes, an order-less
 * unit holds here); any other reason takes the give-up branch (system hold where it is, the reason stays and suppresses
 * its trigger, trucks top it up — logistics.topsUp).
 */
function unstrand(ctx: SimContext, e: Entity): void {
  delete e.strandedFuel;
  if (e.retreatReason === 'order') {
    endResupply(e);
    if (!e.order && e.guardOf === undefined) holdHere(e, true);
    return;
  }
  giveUpHold(ctx, e);
}

/**
 * Give-up branch of a retreat (not an ordered resupply): a system hold where it stands, the reason stays and suppresses
 * its trigger, trucks top it up (logistics.topsUp). 21a (RTS): retried every GIVEUP_RETRY s (retryGiveUp).
 */
function giveUpHold(ctx: SimContext, e: Entity): void {
  const reason = e.retreatReason;
  delete e.rearmAtId;
  delete e.rearmIdle;
  delete e.strandedFuel;
  delete e.strandedSince;
  delete e.regroupAt;
  holdHere(e, true);
  e.retreatReason = reason;
  if (rtsRules(ctx.world.rules)) e.resupplyRetryAt = ctx.state.time + GIVEUP_RETRY;
}

/**
 * 21a: a stranded unit with fuel left (RTS) counts seconds with no own truck coming (rearmIdle); after rules.retreat.maxWait
 * an ordered resupply ends (back to its order / a system hold), any other retreat tries another base it can reach on its
 * fuel (reachableBase), else gives up (giveUpHold — retried later, trucks keep topping it up).
 */
function strandWait(ctx: SimContext, e: Entity, def: UnitDef): void {
  const wait = ctx.world.rules.retreat.maxWait;
  // a truck "coming" that keeps turning back for danger (playtest G: #989, 150+ s) doesn't hold it forever either
  e.strandedSince ??= ctx.state.time; // stranded before 21a (old save)
  const long = ctx.state.time - e.strandedSince + EPS >= STRAND_MAX_MUL * wait;
  if (truckComing(ctx, e)) e.rearmIdle = 0;
  else e.rearmIdle = (e.rearmIdle ?? 0) + ctx.dt;
  if (e.rearmIdle + EPS < wait && !long) return;
  delete e.strandedSince;
  if (e.retreatReason !== 'order') {
    const nb = reachableBase(ctx, e, def, reasonOf(e), e.rearmAtId ?? undefined);
    if (nb) {
      delete e.strandedFuel;
      delete e.rearmIdle;
      e.rearmAtId = nb.id;
      clearNav(e);
      return;
    }
  }
  unstrand(ctx, e);
}

/**
 * 21a: the nearest own base (ground: factory / depot; 'hp' or nothing supplies: hq too) that supplies what e needs and that
 * it reaches on its fuel (a path that doesn't run it dry, wouldRunDry), at most REACH_CANDIDATES tried; `except` skipped.
 * Ground units only (air: null).
 */
function reachableBase(
  ctx: SimContext, e: Entity, def: UnitDef, reason: Reason | 'order' | undefined, except?: EntityId, loose = false,
): Entity | null {
  if (def.movement === 'air' || e.layer === 'air') return null;
  const w = reason ? wanted(ctx, e, def, reason) : null;
  const cands: { b: Entity; d: number }[] = [];
  for (const b of Object.values(ctx.state.entities)) {
    if (b.id === except || !usableBase(e, b)) continue;
    const hq = baseKindOk(ctx, b, false, true);
    if (!hq && !baseKindOk(ctx, b, false, false)) continue;
    // 22a: `loose` — a base holding any of a needed type (or making it) will do
    if (w ? hq || !(loose ? holdsAny(ctx, b, w) : supplies(ctx, b, w)) : false) continue;
    const d = Math.hypot(b.x - e.x, b.y - e.y);
    // straight line is a lower bound of the route: beyond the tank (+ the arrival allowance) it can't make it
    if (e.fuel !== undefined && def.fuelUse > 0 && (d - SUPPLY_RADIUS - 2) * def.fuelUse > e.fuel + EPS) continue;
    cands.push({ b, d });
  }
  cands.sort((a, b) => a.d - b.d || a.b.id - b.b.id);
  for (const { b } of cands.slice(0, REACH_CANDIDATES)) {
    if (distTo(e.x, e.y, b) <= SUPPLY_RADIUS + EPS) return b;
    const path = computePath(ctx, e, { x: b.x, y: b.y });
    if (path && !wouldRunDry(ctx, e, def, path)) return b;
  }
  return null;
}

/**
 * 21a (playtest G: tank #890 idled on a system hold with 0 ammo after giving up): a unit on a give-up hold (system hold,
 * retreatReason kept) whose need is unmet — no rounds left for 'ammo', the fuel trigger for 'fuel' — and with no own truck
 * coming retries every GIVEUP_RETRY s: a base it can reach (reachableBase) → a new retreat there (the hold is kept and
 * resumed after rearming), else the next retry is scheduled. True = it started a retreat this tick.
 */
function retryGiveUp(ctx: SimContext, e: Entity, def: UnitDef): boolean {
  const o = e.order;
  const r = e.retreatReason;
  if (!rtsRules(ctx.world.rules) || o?.type !== 'hold' || !o.system || !r || r === 'order' || r === 'hp') {
    if (e.resupplyRetryAt !== undefined) delete e.resupplyRetryAt;
    return false;
  }
  if (ctx.state.time + EPS < (e.resupplyRetryAt ?? -Infinity)) return false;
  const unmet = r === 'ammo' ? !hasAmmo(ctx, e, def) : triggered(ctx, e, def, 'fuel');
  if (!unmet) { delete e.resupplyRetryAt; return false; }
  e.resupplyRetryAt = ctx.state.time + GIVEUP_RETRY;
  if (emptyTank(e) || truckComing(ctx, e)) return false;
  const b = reachableBase(ctx, e, def, r);
  if (!b) return false;
  startRetreat(ctx, e, def, r, b);
  updateRetreating(ctx, e, def);
  return true;
}

/** 18a: e stops where it is and waits for a truck (state stays 'retreating'; see retreatStep). */
function strand(ctx: SimContext, e: Entity): void {
  e.strandedFuel = e.fuel ?? 0;
  if (rtsRules(ctx.world.rules)) e.strandedSince = ctx.state.time; // 21a
  delete e.rearmIdle;
  clearNav(e);
}

/**
 * 18a: a ground unit that burns fuel would run dry on this path to its base (path cost × fuelUse beyond the fuel left,
 * with a SUPPLY_RADIUS + 1 tile allowance: it stops next to the base, not at its centre).
 */
function wouldRunDry(ctx: SimContext, e: Entity, def: UnitDef, path: Vec2[]): boolean {
  if (e.layer === 'air' || e.fuel === undefined || def.fuel <= 0 || def.fuelUse <= 0) return false;
  const mode = unitPathMode(ctx, e);
  if (mode === 'air') return false;
  const cost = routeCost(ctx.grid, ctx.defs, mode, { x: e.x, y: e.y }, path);
  return (cost - SUPPLY_RADIUS - 1) * def.fuelUse > e.fuel + EPS;
}

function updateRetreating(ctx: SimContext, e: Entity, def: UnitDef): void {
  const air = def.movement === 'air';
  let base: Entity | null = null;
  if (e.rearmAtId != null) {
    const b = ctx.state.entities[e.rearmAtId];
    if (usableBase(e, b)) base = b;
    else {
      // Base lost: the next nearest one, or leave the map (an ordered resupply is called off instead).
      base = chooseBase(ctx, e, def, reasonOf(e));
      e.rearmAtId = base?.id ?? null;
      clearNav(e);
      if (!base && e.retreatReason === 'order') { endResupply(e); return; }
    }
  }
  const target: Vec2 | null = base ? { x: base.x, y: base.y } : nearestSpawn(ctx, e);
  if (!target) { depart(ctx, e); return; }
  if (arrived(e, base, target, air, false)) { arrive(ctx, e, base); return; }

  const st = ctx.state;
  const needPath = e.pathVersion === undefined || (!air && e.pathVersion !== ctx.grid.version) ||
    (!e.path && st.time >= (e.repathAt ?? 0));
  if (needPath && !air && !takePathRequest(ctx)) {
    if (!e.path) return; // over this tick's path budget (12a): keep the old path or wait a tick
  } else if (needPath) {
    e.path = computePath(ctx, e, target) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = base?.id ?? null;
    e.repathAt = st.time + REPATH_RETRY;
    // 18a (playtest B1: units drove to an empty depot / dry): it can't make it on its fuel → wait here for a truck.
    if (base && e.path && wouldRunDry(ctx, e, def, e.path)) { strand(ctx, e); return; }
  }
  if (!e.path) return;
  const done = moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  if (arrived(e, base, target, air, done)) arrive(ctx, e, base);
}

function arrived(e: Entity, base: Entity | null, target: Vec2, air: boolean, pathDone: boolean): boolean {
  if (!base) return pathDone || Math.hypot(target.x - e.x, target.y - e.y) <= DEPART_RADIUS;
  if (air) return pathDone || Math.hypot(target.x - e.x, target.y - e.y) <= EPS;
  return pathDone || distTo(e.x, e.y, base) <= SUPPLY_RADIUS + EPS;
}

function arrive(ctx: SimContext, e: Entity, base: Entity | null): void {
  if (!base) { depart(ctx, e); return; }
  e.state = 'rearming';
  e.rearmIdle = 0;
  clearNav(e);
}

/**
 * Phase 17 (playtest #5: "retreating ret:ammo" with a full magazine, fuel 47 %), on the way only: the retreat reason
 * no longer triggers (a truck refilled it) — if another reason triggers now, that becomes retreatReason (it really
 * retreats for that); if none does and the reason's own resume level is reached, true = stop retreating here (the
 * other resources are not low enough to send it home; at a base it still fills everything to resumeReady).
 */
function syncReason(ctx: SimContext, e: Entity, def: UnitDef): boolean {
  const r = e.retreatReason;
  if (!r || r === 'order' || triggered(ctx, e, def, r)) return false;
  const t = REASONS.find((x) => triggered(ctx, e, def, x));
  if (t) { e.retreatReason = t; return false; }
  return !resumeBlocks(ctx, e, def, r);
}

/** Below its resume level for reason r (resumeFraction / resumeFuelFraction / retreatHp). */
function resumeBlocks(ctx: SimContext, e: Entity, def: UnitDef, r: Reason): boolean {
  const rr = ctx.world.rules.retreat;
  switch (r) {
    case 'ammo': {
      const cap = ammoCap(ctx, e, def);
      return cap > 0 && total(e.ammo) < rr.resumeFraction * cap - EPS;
    }
    case 'fuel':
      return e.fuel !== undefined && def.fuel > 0 && e.fuel < (rr.resumeFuelFraction ?? rr.resumeFraction) * def.fuel - EPS;
    case 'hp':
      return def.retreatHp !== null && e.hp <= def.retreatHp * entityStat(ctx, e, 'hp') + EPS;
  }
}

function resumeReady(ctx: SimContext, e: Entity, def: UnitDef): boolean {
  if (e.retreatReason === 'order') {
    // Ordered resupply: ammo and fuel to full, hp too if the base heals.
    const cap = ammoCap(ctx, e, def);
    if (cap > 0 && total(e.ammo) < cap - 1e-6) return false;
    if (e.fuel !== undefined && def.fuel > 0 && e.fuel < def.fuel - 1e-6) return false;
    return !(ctx.world.rules.retreat.baseRepairRate > 0 && e.hp < entityStat(ctx, e, 'hp') - 1e-6);
  }
  const r = ctx.world.rules.retreat;
  const f = r.resumeFraction;
  const ff = r.resumeFuelFraction ?? f; // 14a.6: own fuel fraction (missing = resumeFraction)
  const cap = ammoCap(ctx, e, def);
  if (cap > 0 && total(e.ammo) < f * cap - EPS) return false;
  // 19a (playtest C: planes relaunched at 70 % for a target beyond their reach, turned back, landed, relaunched...): RTS
  // aircraft take off again only with a full tank (as full as trucks can make it: canTakeFuel).
  if (def.movement === 'air' && airParking(ctx, def)) { if (canTakeFuel(e, def)) return false; }
  else if (e.fuel !== undefined && def.fuel > 0 && e.fuel < ff * def.fuel - EPS) return false;
  if (def.retreatHp !== null && e.hp <= def.retreatHp * entityStat(ctx, e, 'hp') + EPS) return false;
  return true;
}

/** The retreat reason to pick a base for (chooseBase), or undefined. */
function reasonOf(e: Entity): Reason | 'order' | undefined {
  return e.retreatReason;
}

/** Rearmed: back to its order / behavior ('rearmed'). */
function finishRearm(ctx: SimContext, e: Entity): void {
  e.state = 'moving';
  delete e.retreatReason;
  delete e.rearmAtId;
  delete e.rearmIdle;
  delete e.strandedFuel;
  clearNav(e);
  ctx.events.push({ type: 'rearmed', entityId: e.id });
  dropFarAttack(ctx, e);
}

/**
 * 21a (playtest G: after rearming each unit went back alone to its old attack order — group attacks became a trickle), RTS
 * ground units: an attack order / an unfinished attack-move whose target is farther than RESUME_ATTACK_MAX tiles is not
 * resumed — a system hold where it is (near the base) instead. Positions (move, hold, entrench, bombard...) still resume.
 */
function dropFarAttack(ctx: SimContext, e: Entity): void {
  const back = e.regroupAt;
  delete e.regroupAt;
  if (!rtsRules(ctx.world.rules) || e.layer === 'air' || ctx.state.entities[e.id] !== e) return;
  const o = e.order;
  let t: Vec2 | null = null;
  if (o?.type === 'attack') t = ctx.state.entities[o.targetId] ?? null;
  else if (o?.type === 'move' && o.attack && !o.arrived) t = o;
  if (!t || Math.hypot(t.x - e.x, t.y - e.y) <= RESUME_ATTACK_MAX + EPS) return;
  // 22a (playtest rearm micro: every tank had to be re-ordered from the base): it drives back to where its retreat started
  // (an attack-move: fights on the way) and holds there — groups re-form at the front without trickling into the enemy.
  if (back && Math.hypot(back.x - e.x, back.y - e.y) > REGROUP_MIN + EPS) {
    holdHere(e, true);
    e.order = { type: 'move', x: back.x, y: back.y, attack: true, arrived: false };
    e.state = 'moving';
    return;
  }
  holdHere(e, true);
}

/**
 * 22a (RTS, ground; playtest H: tanks drove for a depot 60+ tiles away while one with fuel was built 13 tiles from them; sp-1:
 * a tank sent to a refinery 290 tiles off): every BASE_RECHECK s (staggered by id), and when an own depot / factory is completed
 * within REBASE_BUILT_RADIUS, a retreating unit looks for the nearest base it reaches on its fuel that supplies what it needs
 * (reachableBase; a stranded one or one whose base doesn't supply: else one that holds any of it). It switches when stranded,
 * when its base can't supply it, or when the new one is REBASE_GAIN tiles closer.
 */
function rebase(ctx: SimContext, e: Entity, def: UnitDef): void {
  if (!rtsRules(ctx.world.rules) || def.movement === 'air' || e.layer === 'air' || e.rearmAtId == null || emptyTank(e)) return;
  const n = Math.max(1, Math.round(BASE_RECHECK / ctx.dt));
  if ((ctx.state.tick + e.id) % n !== 0 && !builtNear(ctx, e)) return;
  const reason = reasonOf(e);
  const cur = ctx.state.entities[e.rearmAtId];
  const w = reason ? wanted(ctx, e, def, reason) : null;
  const curOk = usableBase(e, cur) && (!w || supplies(ctx, cur, w));
  const stranded = e.strandedFuel !== undefined;
  let nb = reachableBase(ctx, e, def, reason);
  const strict = !!nb;
  if (!nb && (stranded || !curOk)) nb = reachableBase(ctx, e, def, reason, undefined, true);
  if (!nb || nb.id === e.rearmAtId) return;
  const d = Math.hypot(nb.x - e.x, nb.y - e.y);
  const cd = usableBase(e, cur) ? Math.hypot(cur.x - e.x, cur.y - e.y) : Infinity;
  if (!stranded && (curOk ? d + REBASE_GAIN > cd + EPS : !strict && d > cd + EPS)) return;
  e.rearmAtId = nb.id;
  delete e.strandedFuel;
  delete e.strandedSince;
  delete e.rearmIdle;
  clearNav(e);
}

/** 22a: an own factory / depot of e's side was completed this tick within REBASE_BUILT_RADIUS of e. */
function builtNear(ctx: SimContext, e: Entity): boolean {
  for (const ev of ctx.events) {
    if (ev.type !== 'built') continue;
    const b = ctx.state.entities[ev.entityId];
    if (!b || b.side !== e.side || !baseKindOk(ctx, b, false, false)) continue;
    if (Math.hypot(b.x - e.x, b.y - e.y) <= REBASE_BUILT_RADIUS + EPS) return true;
  }
  return false;
}

/**
 * 22a (RTS; playtest I: an AI APC sat "retreating" 1300 s with an empty tank deep in enemy land — every truck turned back on
 * the way): a stranded unit with an empty tank stops "retreating" after STRAND_MAX_MUL × maxWait — an ordered resupply ends
 * (a move / attack order it can't drive becomes a system hold), another reason takes the give-up hold (reason kept). Trucks
 * still serve it (an empty tank stays urgent); a hold with an empty tank never triggers a new retreat (retreatTrigger).
 */
function emptyStrandWait(ctx: SimContext, e: Entity): void {
  e.strandedSince ??= ctx.state.time;
  if (ctx.state.time - e.strandedSince + EPS < STRAND_MAX_MUL * ctx.world.rules.retreat.maxWait) return;
  if (e.retreatReason === 'order') {
    endResupply(e);
    const t = e.order?.type;
    if (!e.order && e.guardOf === undefined) holdHere(e, true);
    else if (t === 'move' || t === 'attack') holdHere(e, true);
    return;
  }
  giveUpHold(ctx, e);
}

function truckComing(ctx: SimContext, e: Entity): boolean {
  for (const t of Object.values(ctx.state.entities)) {
    if (t.side === e.side && t.deliverToId === e.id && t.kind === 'unit' &&
        ctx.defs.units.get(t.defId)?.behavior === 'supply') return true;
  }
  return false;
}

function updateRearming(ctx: SimContext, e: Entity, def: UnitDef): void {
  const b = e.rearmAtId != null ? ctx.state.entities[e.rearmAtId] : undefined;
  if (!usableBase(e, b)) {
    e.state = 'retreating';
    e.rearmAtId = chooseBase(ctx, e, def, reasonOf(e))?.id ?? null;
    delete e.rearmIdle;
    clearNav(e);
    updateRetreating(ctx, e, def);
    return;
  }
  // 19a (playtest E: "rearming ret:ammo" with a full magazine and 3 fuel at a base without fuel): the reason follows
  // what it actually waits for — the one that triggers now (base choice / UI / logistics urgency use it).
  const r0 = e.retreatReason;
  if (r0 && r0 !== 'order' && rtsRules(ctx.world.rules) && !triggered(ctx, e, def, r0)) {
    const t = REASONS.find((x) => triggered(ctx, e, def, x));
    if (t) e.retreatReason = t;
  }
  let got = handOver(ctx, e, def, b) > EPS;
  const rate = ctx.world.rules.retreat.baseRepairRate;
  const maxHp = entityStat(ctx, e, 'hp');
  if (rate > 0 && e.hp < maxHp - EPS) {
    e.hp = Math.min(maxHp, e.hp + rate * maxHp * ctx.dt);
    got = true;
  }
  if (resumeReady(ctx, e, def)) { finishRearm(ctx, e); parkIfOutOfReach(ctx, e, def, b); return; }
  e.rearmIdle = got || truckComing(ctx, e) ? 0 : (e.rearmIdle ?? 0) + ctx.dt;
  if (e.rearmIdle + EPS < ctx.world.rules.retreat.maxWait) return;
  // 25h (pt3 Q#2 / N#6: planes waited for good at a dry airfield): an aircraft that got nothing for maxWait at an airfield that
  // can't supply what it lacks flies to one that can (airBase: reachable on its fuel, within AIR_BASE_DETOUR).
  if (airParking(ctx, def) && e.retreatReason !== 'hp') {
    const r = reasonOf(e) ?? 'order';
    const all = wanted(ctx, e, def, 'order');
    const own = wanted(ctx, e, def, r);
    // better = supplies everything where b doesn't, or what the reason needs where b doesn't (no ping-pong between half-stocked)
    const better = (x: Entity): boolean => (!!all && supplies(ctx, x, all) && !supplies(ctx, b, all)) ||
      (!!own && supplies(ctx, x, own) && !supplies(ctx, b, own));
    if (all && !supplies(ctx, b, all)) {
      const nb = airBase(ctx, e, def, r, b);
      if (nb && nb.id !== b.id && better(nb)) {
        e.state = 'retreating';
        e.rearmAtId = nb.id;
        delete e.rearmIdle;
        clearNav(e);
        return;
      }
    }
  }
  // Aircraft short of fuel never give up: taking off would only end in a crash. They stay grounded
  // (out of battle) until fuel arrives.
  if (e.layer === 'air' && e.fuel !== undefined && def.fuel > 0 && e.fuel <= def.retreatFuel * def.fuel + EPS) return;
  // 13d (fix 1): a dry unit at a base doesn't leave the map either — it waits for a truck / stock (an
  // ordered resupply still goes back to its order). Leaving the map is only for a side with no base at all.
  if (e.retreatReason !== 'order' && !hasAmmo(ctx, e, def)) return;
  // 18a (playtest B1 ping-pong: gave up at a depot without fuel, drove back to its move target and ran dry): a ground
  // unit short of fuel doesn't give up — another base that can supply it (and that it can reach: retreatStep strands
  // it otherwise) is tried, else it keeps waiting for a truck / stock.
  if (e.retreatReason !== 'order' && e.layer !== 'air' && resumeBlocks(ctx, e, def, 'fuel')) {
    e.rearmIdle = 0;
    const nb = chooseBase(ctx, e, def, 'fuel');
    const w = wanted(ctx, e, def, 'fuel');
    if (nb && nb.id !== b.id && w && supplies(ctx, nb, w)) {
      e.state = 'retreating';
      e.rearmAtId = nb.id;
      clearNav(e);
    }
    return;
  }
  // Give up waiting.
  delete e.rearmIdle;
  clearNav(e);
  if (e.retreatReason === 'order') { endResupply(e); dropFarAttack(ctx, e); parkIfOutOfReach(ctx, e, def, b); return; } // back to its order with what it got
  // Has ammo: back to battle.
  e.state = 'moving';
  delete e.rearmAtId; // retreatReason stays: suppresses that trigger until it clears
  parkIfOutOfReach(ctx, e, def, b);
}

/**
 * 22a (RTS; sp-1: a plane re-ordered while refuelling took off with half a tank and turned straight back): an aircraft on the
 * ground at an own airfield — rearming there, or parked on it (idle at its centre) — that isn't full yet (fuel a truck can still
 * add to, or ammo below resumeFraction) keeps filling up when given a move / attack order: it stays / becomes 'rearming' there
 * (retreatReason kept, else 'fuel' / 'ammo') and the order runs once it is full (resumeReady; give-up after maxWait as usual).
 * True = the caller sets the order without calling the rearm off.
 */
export function keepFilling(ctx: SimContext, e: Entity): boolean {
  if (e.kind !== 'unit' || e.layer !== 'air' || e.hp <= 0) return false;
  const def = ctx.defs.units.get(e.defId);
  if (!def || !isCombatUnit(def) || !airParking(ctx, def)) return false;
  let b: Entity | undefined;
  if (e.state === 'rearming') b = e.rearmAtId != null ? ctx.state.entities[e.rearmAtId] : undefined;
  else if (e.state === 'idle') {
    for (const x of Object.values(ctx.state.entities)) {
      if (x.kind === 'building' && usableBase(e, x) && baseKindOk(ctx, x, true, false) && Math.hypot(x.x - e.x, x.y - e.y) <= EPS) { b = x; break; }
    }
  }
  if (!usableBase(e, b) || !baseKindOk(ctx, b, true, false)) return false;
  const cap = ammoCap(ctx, e, def);
  const lowAmmo = cap > 0 && total(e.ammo) < ctx.world.rules.retreat.resumeFraction * cap - EPS;
  const lowFuel = canTakeFuel(e, def);
  if (!lowFuel && !lowAmmo) return false;
  if (e.state !== 'rearming') {
    e.state = 'rearming';
    e.rearmAtId = b.id;
    e.rearmIdle = 0;
    e.retreatReason = lowFuel ? 'fuel' : 'ammo';
    clearNav(e);
  }
  return true;
}

/** 19a: aircraft park at airfields and relaunch only when full — RTS worlds with the fuel rule, units that burn fuel. */
export function airParking(ctx: SimContext, def: UnitDef): boolean {
  return def.movement === 'air' && def.fuel > 0 && def.fuelUse > 0 && fuelRuleOn(ctx.world.rules) && rtsRules(ctx.world.rules);
}

/**
 * 19a: an aircraft leaving base b (rearmed / gave up waiting) whose order target (move not yet arrived, attack target,
 * hold spot) it can't reach and still turn home from (fuel left after the trip ≥ max(retreatFuel × tank,
 * AIR_HOME_FUEL_MARGIN × the trip)) drops that order and holds at the airfield — it parks there (orders.updateHold)
 * instead of flying out, turning back and relaunching forever.
 */
function parkIfOutOfReach(ctx: SimContext, e: Entity, def: UnitDef, b: Entity): void {
  if (!airParking(ctx, def) || e.fuel === undefined || ctx.state.entities[e.id] !== e) return;
  const o = e.order;
  let t: Vec2 | null = null;
  if (o?.type === 'move' && !o.arrived) t = o;
  else if (o?.type === 'hold') t = o;
  else if (o?.type === 'attack') t = ctx.state.entities[o.targetId] ?? null;
  if (!t) return;
  const out = Math.hypot(t.x - b.x, t.y - b.y) * def.fuelUse;
  if (e.fuel - out + EPS >= Math.max(def.retreatFuel * def.fuel, AIR_HOME_FUEL_MARGIN * out)) return;
  holdHere(e, true);
}

/** 23d: a unit with at most this fraction of its tank (or stranded) may take a linked depot's reserve. */
export const LINK_DRY_FUEL = 0.1;

/** 19a: an aircraft parked at airfield b (orders.parkAt) tops up from its storage like a rearming one. */
export function refillParked(ctx: SimContext, e: Entity, b: Entity): void {
  const def = ctx.defs.units.get(e.defId);
  if (def) handOver(ctx, e, def, b);
}

/**
 * Hands up to rearmRate × dt units from the base's storage to e: ammo of its weapons' types
 * (split between weapons, preferred types first) and fuel, the scarcer (as a fraction) first.
 * Returns the amount handed over.
 */
function handOver(ctx: SimContext, e: Entity, def: UnitDef, base: Entity): number {
  const bk = ctx.defs.buildings.get(base.defId);
  if (!bk || !(bk.kind === 'factory' || isStore(ctx, base))) return 0;
  let budget = bk.rearmRate * ctx.dt;
  if (budget <= EPS) return 0;
  const cap = ammoCap(ctx, e, def);
  const ft = fuelRuleOn(ctx.world.rules) ? ctx.world.rules.fuel.ammoType : undefined;
  const fuelCap = e.fuel !== undefined && ft ? def.fuel : 0;
  // 23d (supplyLinks): a depot feeding another keeps its link reserve from units passing by — unless they are (nearly) dry
  const reserve = linkReserve(ctx, base);
  const ammoDry = total(e.ammo) <= EPS;
  const fuelDry = fuelCap > 0 && (e.fuel! <= LINK_DRY_FUEL * fuelCap + EPS || e.strandedFuel !== undefined);
  const stockOf = (t: string, dry: boolean): number => Math.max(0, (base.ammo[t] ?? 0) - (reserve && !dry ? reserve[t] ?? 0 : 0));
  const steps: (() => number)[] = [];
  const ammoStep = () => {
    if (cap <= 0) return 0;
    const lists = needLists(ctx, e);
    const give = Math.min(budget, cap - total(e.ammo));
    if (give <= EPS || !lists.length) return 0;
    let given = 0;
    for (const list of lists) {
      let want = give / lists.length;
      for (const t of list) {
        if (want <= EPS) break;
        const k = Math.min(want, stockOf(t, ammoDry));
        if (k <= EPS) continue;
        move(base.ammo, e.ammo, t, k);
        want -= k;
        given += k;
      }
    }
    return given;
  };
  const fuelStep = () => {
    if (fuelCap <= 0) return 0;
    const k = Math.min(budget, fuelCap - e.fuel!, stockOf(ft!, fuelDry));
    if (k <= EPS) return 0;
    const sink: Record<string, number> = {};
    move(base.ammo, sink, ft!, k);
    e.fuel = Math.min(fuelCap, e.fuel! + k);
    return k;
  };
  const ammoFrac = cap > 0 ? total(e.ammo) / cap : Infinity;
  const fuelFrac = fuelCap > 0 ? e.fuel! / fuelCap : Infinity;
  if (fuelFrac < ammoFrac) steps.push(fuelStep, ammoStep);
  else steps.push(ammoStep, fuelStep);
  let n = 0;
  for (const s of steps) {
    const k = s();
    n += k;
    budget -= k;
    if (budget <= EPS) break;
  }
  return n;
}

function move(from: Record<string, number>, to: Record<string, number>, type: string, n: number): void {
  const left = (from[type] ?? 0) - n;
  if (left > EPS) from[type] = left;
  else delete from[type];
  to[type] = (to[type] ?? 0) + n;
}

/** Units that don't hold back a waves-cleared win: retreating or rearming, or stuck with an empty tank (12c.1). */
export function outOfBattle(e: Entity): boolean {
  return e.state === 'retreating' || e.state === 'rearming' || emptyTank(e);
}

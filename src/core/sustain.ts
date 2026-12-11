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
 *
 * All state lives on the entity (fuel, retreatReason, rearmAtId, rearmIdle, path...), so saves are exact.
 */
import type { UnitDef } from './schema';
import type { Entity, SimContext, Vec2 } from './types';
import { distTo, weaponHasAmmo } from './combat';
import { computePath, moveAlongPath, takePathRequest } from './movement';
import { removeEntity } from './economy';
import { entityStat, fuelRuleOn, hasInfiniteAmmo } from './stats';
import { SUPPLY_RADIUS, isStore, needLists } from './logistics';
import { endResupply, holdHere } from './orders';

/** Air units turn home when the fuel left is at most this × the fuel needed to get there. */
export const AIR_HOME_FUEL_MARGIN = 1.25;
/** A retreating unit retries an unreachable route this often (seconds). */
const REPATH_RETRY = 1;
/** Leaving units vanish within this distance of the spawn point (tiles). */
const DEPART_RADIUS = 0.5;

const EPS = 1e-9;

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

/** Nearest own completed base for e (see header), or null. */
function chooseBase(ctx: SimContext, e: Entity, def: UnitDef): Entity | null {
  const air = def.movement === 'air';
  for (const hq of air ? [false] : [false, true]) {
    let best: Entity | null = null, bd = Infinity;
    for (const b of Object.values(ctx.state.entities)) {
      if (!usableBase(e, b) || !baseKindOk(ctx, b, air, hq)) continue;
      const d = Math.hypot(b.x - e.x, b.y - e.y);
      if (d < bd - EPS) { best = b; bd = d; }
    }
    if (best) return best;
  }
  return null;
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
  // 12c.1: a ground unit holding with an empty tank can't go anywhere — it waits for a truck.
  if (e.order?.type === 'hold' && emptyTank(e)) return null;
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

function startRetreat(ctx: SimContext, e: Entity, def: UnitDef, reason: Reason): void {
  ctx.events.push({ type: 'retreat', entityId: e.id, reason });
  e.state = 'retreating';
  e.retreatReason = reason;
  e.rearmAtId = chooseBase(ctx, e, def)?.id ?? null;
  delete e.rearmIdle;
  delete e.entrenchIdle;
  // Phase 9: retreating drops a dig-in order (entrench / ambush); the speed limit stays.
  // Phase 12: move / hold orders are kept and resumed after rearming (13d: attack too).
  if (e.order?.type === 'move') e.order.arrived = false;
  else if (e.order?.type !== 'hold' && e.order?.type !== 'attack') delete e.order;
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
  const base = chooseBase(ctx, e, def);
  if (!base) return false;
  e.state = 'retreating';
  e.retreatReason = 'order';
  e.rearmAtId = base.id;
  delete e.rearmIdle;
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
  const x = e.x, y = e.y;
  updateRetreating(ctx, e, def);
  if (e.state !== 'retreating' || ctx.state.entities[e.id] !== e) return;
  if (Math.hypot(e.x - x, e.y - y) > EPS || truckComing(ctx, e)) { e.rearmIdle = 0; return; }
  e.rearmIdle = (e.rearmIdle ?? 0) + ctx.dt;
  if (e.rearmIdle + EPS < ctx.world.rules.retreat.maxWait) return;
  if (e.retreatReason === 'order') {
    endResupply(e);
    if (!e.order && e.guardOf === undefined) holdHere(e);
    return;
  }
  const reason = e.retreatReason;
  delete e.rearmAtId;
  delete e.rearmIdle;
  holdHere(e);
  e.retreatReason = reason;
}

function updateRetreating(ctx: SimContext, e: Entity, def: UnitDef): void {
  const air = def.movement === 'air';
  let base: Entity | null = null;
  if (e.rearmAtId != null) {
    const b = ctx.state.entities[e.rearmAtId];
    if (usableBase(e, b)) base = b;
    else {
      // Base lost: the next nearest one, or leave the map (an ordered resupply is called off instead).
      base = chooseBase(ctx, e, def);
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
  if (e.fuel !== undefined && def.fuel > 0 && e.fuel < ff * def.fuel - EPS) return false;
  if (def.retreatHp !== null && e.hp <= def.retreatHp * entityStat(ctx, e, 'hp') + EPS) return false;
  return true;
}

/** Rearmed: back to its order / behavior ('rearmed'). */
function finishRearm(ctx: SimContext, e: Entity): void {
  e.state = 'moving';
  delete e.retreatReason;
  delete e.rearmAtId;
  delete e.rearmIdle;
  clearNav(e);
  ctx.events.push({ type: 'rearmed', entityId: e.id });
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
    e.rearmAtId = chooseBase(ctx, e, def)?.id ?? null;
    delete e.rearmIdle;
    clearNav(e);
    updateRetreating(ctx, e, def);
    return;
  }
  let got = handOver(ctx, e, def, b) > EPS;
  const rate = ctx.world.rules.retreat.baseRepairRate;
  const maxHp = entityStat(ctx, e, 'hp');
  if (rate > 0 && e.hp < maxHp - EPS) {
    e.hp = Math.min(maxHp, e.hp + rate * maxHp * ctx.dt);
    got = true;
  }
  if (resumeReady(ctx, e, def)) { finishRearm(ctx, e); return; }
  e.rearmIdle = got || truckComing(ctx, e) ? 0 : (e.rearmIdle ?? 0) + ctx.dt;
  if (e.rearmIdle + EPS < ctx.world.rules.retreat.maxWait) return;
  // Aircraft short of fuel never give up: taking off would only end in a crash. They stay grounded
  // (out of battle) until fuel arrives.
  if (e.layer === 'air' && e.fuel !== undefined && def.fuel > 0 && e.fuel <= def.retreatFuel * def.fuel + EPS) return;
  // 13d (fix 1): a dry unit at a base doesn't leave the map either — it waits for a truck / stock (an
  // ordered resupply still goes back to its order). Leaving the map is only for a side with no base at all.
  if (e.retreatReason !== 'order' && !hasAmmo(ctx, e, def)) return;
  // Give up waiting.
  delete e.rearmIdle;
  clearNav(e);
  if (e.retreatReason === 'order') { endResupply(e); return; } // back to its order with what it got
  // Has ammo: back to battle.
  e.state = 'moving';
  delete e.rearmAtId; // retreatReason stays: suppresses that trigger until it clears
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
        const k = Math.min(want, base.ammo[t] ?? 0);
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
    const k = Math.min(budget, fuelCap - e.fuel!, base.ammo[ft!] ?? 0);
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

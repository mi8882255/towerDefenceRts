/**
 * Phase 9b: unit orders (ARCHITECTURE.md "Фаза 9" → 9b).
 *
 *   orderUnits   own living units, not supply / engineer; foreign / dead / unknown ids are skipped,
 *                nothing left → rejected. Per command:
 *     speed      speedLimit = min(limit, effective speed); null = full speed again.
 *     matchSpeed speedLimit of every unit = the slowest effective speed (with upgrades) of the group.
 *     entrench   needs ability 'entrench' (def.abilities / grantAbility research); air units, units
 *     ambush     without the ability and retreating / rearming units are skipped. 13d: the spot is not
 *                clamped to entrenchRadius any more; each unit drives there (own movement type,
 *                unreachable / road-end = where the path ends), digs in for digInTime s, then stays
 *                'entrenched' (damage × entrenchedDamageTaken) with no auto dig-out until 'resume'.
 *                Ambush: the group (one id per command, from state.nextId) holds fire until any member
 *                sees ≥ minCount matching enemy units within range of one of its weapons → the whole
 *                group is sprung ('ambushSprung' once) and fires freely. Dug-in camouflaged members are
 *                hidden (stats.effectiveStealth) until they fire (revealed for revealTime s).
 *     resume     drops the order (the speed limit stays), the unit goes back to its behavior.
 *     guard      (9b+, rules.guards) guardOf = an own completed structure, ≤ maxPerStructure guards
 *                (extra units skipped; none fits → rejected). Also requested by spawnUnit.guardId.
 *     move       (phase 12) go to (x, y) — attack = attack-move: ground units stop to fight what they can
 *                engage; plain move never stops (weapons still fire at what is in range). Arrived (or
 *                the path ends) → holds there (air circles). Retreating units are skipped. 18a: a point on terrain
 *                the unit can't enter snaps to the nearest passable tile (also entrench / ambush).
 *     hold       (phase 12) stay where it stands and fight what comes in range (air circles). 18a: every unit takes it
 *                (a retreat, also for fuel, is called off); an explicit hold suppresses every retreat trigger (air:
 *                not fuel) — the unit waits for trucks (topsUp); game-issued holds carry `system: true` and don't.
 *     attack     (13d) a living enemy entity, visible (14a.3: stealth > 0 → detected by an own entity; else by
 *                the side's visibility, rules.fog off = always — attackVisible): drive to it,
 *                weapons that can reach it fire only at it (combat.acquireTarget); dead → hold there;
 *                out of sight → attack-move to where it was last seen. Units that can't hit its layer
 *                are skipped. move / attack / hold call off a retreat / rearm (not one for fuel); the
 *                retreat reason stays and suppresses that trigger. A move not given in the same tick as
 *                matchSpeed drops the matched speed; updateSpeedGroups releases a group with no slow member left.
 *     resupply   (phase 12) sustain.beginResupply: nearest base, refill ammo + fuel (+ heal) to full
 *                (retreatReason 'order'), then back to the order; an order-less unit gets an
 *                attack-move back to its spot. No base → skipped. A move / hold cancels the trip.
 *     bombard    (phase 15) units with an indirect weapon (others are skipped) hold where they stand and fire
 *                their indirect weapons only at (x, y) (combat), until another order / resume. Skipped: retreating
 *                (fuel), the point out of reach of every indirect weapon (minRange..range from where it stands); a point
 *                no own entity sees (combat.pointSight 'blind') only for units with the blindFire ability.
 *                Towers: setFireTarget (fireTargetCommand), same checks; null = automatic again.
 *     watch      (15d) same units / holding, but their indirect weapons fire only at enemies detected (by any own
 *                entity) inside the circle (x, y, 0 < radius ≤ rules.artillery.maxWatchRadius); never blind — no
 *                vision there = silent. Checks: in the map, the centre within reach. Towers: setFireTarget.watchRadius.
 *     construct  (phase 13a, rules.construction.crews) builders ('build' ability) join an own site under construction
 *                (Entity.buildingAt, driven by construction.updateBuilder); any other order / guard / resume drops it.
 *   Retreat (sustain.ts) drops entrench / ambush, keeps move / hold (resumed after rearming) and guardOf.
 *   19a: move / attack / construct (RTS: entrench / ambush too) call any retreat off, fuel included; refused ('out of fuel')
 *   only for retreating units with an empty tank. RTS: group move / entrench / ambush spread over formation spots; a
 *   pool builder's move is marked `crew` (recruitable once arrived); aircraft holding near an own airfield park on it.
 *   All state lives on the entity (order, speedLimit, revealed, guardOf).
 *
 * Guards (updateGuard, from movement.updateUnits): stand within GUARD_POST tiles of the structure's
 * edge; chase enemy units seen by the structure or by themselves, at most leash = max(GUARD_POST,
 * structure detectionRange − own max weapon range) from the edge (combat lets guards shoot what the
 * structure sees, guardSees); no target → back to the post. Next to a damaged structure each guard with the 'repair' ability
 * repairs repairRate × maxHp per s for rules.repair.costPerHp money per hp. Structure gone → guardOf
 * dropped, back to the unit's behavior.
 */
import type { Side, UnitDef } from './schema';
import type { AmbushTrigger, Command, Entity, EntityId, GameState, SimContext, UnitOrder, Vec2 } from './types';
import type { SpatialHash } from './spatial';
import { camoTerrainMul, entityAbilities, effectiveStealth, entityStat, hasAbility, isTerrainWork, rtsRules, unitCamoCandidate, weaponStat, weaponTargets } from './stats';
import { bombardReach, canEngage, canShoot, distTo, engageableTarget, entityDist, hasIndirect, pointSight, resetSpotting, weaponHasAmmo } from './combat';
import { computePath, moveAlongPath, unitPathMode } from './movement';
import { nearestPassableTile, terrainCost } from './terrain';
import { airParking, beginResupply, keepFilling, refillParked } from './sustain';
import { isBuilder, joinCrew } from './construction';
import { entityInVision } from './visibility';

const EPS = 1e-9;
/** Phase 12: a unit driving to a move / hold spot retries an unreachable route this often (s). */
const REPATH_RETRY = 1;
/** Hold: farther than this from its spot (tiles) after a resupply trip, the unit drives back. */
const HOLD_SLACK = 0.25;
/** Air units holding a spot circle between it and a point this far away (tiles). */
const AIR_ORBIT = 3;

type OrderCommand = Extract<Command, { type: 'orderUnits' }>;

/** 20a: orders a transport truck takes while out of logistics (carrying set). */
const TRANSPORT_ORDERS = new Set<string | undefined>(['move', 'hold', 'speed', 'matchSpeed', 'resume']);

function clearNav(e: Entity): void {
  delete e.path;
  e.pathIndex = 0;
  delete e.pathVersion;
  delete e.repathAt;
  e.goalId = null;
}

/** Own living combat units named by the command (deduplicated, in id order). */
function orderable(ctx: SimContext, cmd: OrderCommand): Entity[] {
  const out: Entity[] = [];
  if (!Array.isArray(cmd.ids)) return out;
  const seen = new Set<number>();
  for (const id of cmd.ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const e = ctx.state.entities[id];
    if (!e || e.kind !== 'unit' || e.side !== cmd.side || e.hp <= 0) continue;
    const b = ctx.defs.units.get(e.defId)?.behavior;
    if (!b || b === 'engineer') continue;
    // 20a: a reserved / loaded transport truck (carrying set) takes move / hold / speed / resume orders
    if (b === 'supply' && !(e.carrying !== undefined && TRANSPORT_ORDERS.has(cmd.order?.type))) continue;
    out.push(e);
  }
  return out.sort((a, b) => a.id - b.id);
}

function canDigIn(ctx: SimContext, e: Entity): boolean {
  if (e.layer === 'air' || ctx.defs.units.get(e.defId)?.movement === 'air') return false;
  // 19a (RTS worlds): an entrench / ambush order calls a retreat off like move does (movable); classic: skipped
  if ((e.state === 'retreating' || e.state === 'rearming') && !rtsRules(ctx.world.rules)) return false;
  return entityAbilities(ctx, e).includes('entrench');
}

/**
 * 18a (playtest: tanks ordered onto a mountain idled silently): a ground unit's target on a tile its mobility can't enter
 * becomes the centre of the nearest passable tile (terrain.nearestPassableTile); air units / passable tiles unchanged.
 */
function snapTarget(ctx: SimContext, e: Entity, x: number, y: number): Vec2 {
  if (e.layer === 'air') return { x, y };
  const mode = unitPathMode(ctx, e);
  if (mode === 'air' || mode === 'road') return { x, y };
  const tx = Math.floor(x), ty = Math.floor(y);
  // terrain only: a structure's footprint stays a valid goal (findPath enters the goal footprint)
  if (terrainCost(ctx.defs, mode, ctx.grid.terrain[ty * ctx.grid.width + tx]) !== null) return { x, y };
  return nearestPassableTile(ctx.grid, ctx.defs, mode, { x, y }) ?? { x, y };
}

/**
 * 22a: where artillery e drives to bombard (x, y) from: on the line from the point towards e, 1 tile inside its longest indirect
 * reach (not under its minRange), snapped to a passable tile; null if no indirect weapon / the snapped spot is out of reach.
 */
function approachPoint(ctx: SimContext, e: Entity, x: number, y: number): Vec2 | null {
  let best: { range: number; min: number } | null = null;
  for (const ws of e.weapons) {
    const w = ctx.defs.weapons.get(ws.weaponId);
    if (w?.indirect !== true) continue;
    const range = weaponStat(ctx, e, ws.weaponId, 'range');
    if (!best || range > best.range) best = { range, min: w.minRange };
  }
  if (!best) return null;
  const d = Math.hypot(e.x - x, e.y - y);
  if (d <= EPS) return null;
  const r = Math.max(best.min + 0.5, best.range - 1);
  const px = Math.min(ctx.grid.width - 0.5, Math.max(0.5, x + ((e.x - x) / d) * r));
  const py = Math.min(ctx.grid.height - 0.5, Math.max(0.5, y + ((e.y - y) / d) * r));
  const p = snapTarget(ctx, e, px, py);
  const pd = Math.hypot(p.x - x, p.y - y);
  return pd >= best.min && pd <= best.range + EPS ? p : null;
}

/** 19a: spacing of formation spots of a group order (tiles). */
export const FORMATION_SPACING = 1;

/**
 * 19a (RTS; playtest C: a group move stacked 11 APCs on one point, one splash killed them all): the ground units of a group
 * move / entrench / ambush order get distinct spots around (x, y) — the k-th unit (id order) the k-th point of a grid with
 * FORMATION_SPACING, nearest to the centre first (ties: row, then column), kept inside the map. Air units and single
 * units get the point itself.
 */
function formation(ctx: SimContext, units: Entity[], x: number, y: number): (e: Entity) => Vec2 {
  const ground = units.filter((e) => e.layer !== 'air');
  if (ground.length < 2 || !rtsRules(ctx.world.rules)) return () => ({ x, y });
  const r = Math.ceil(Math.sqrt(ground.length) / 2) + 1;
  const offs: [number, number][] = [];
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) offs.push([dx, dy]);
  offs.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]) || a[1] - b[1] || a[0] - b[0]);
  // spots on a structure's footprint are skipped (the centre itself stays — the order named it)
  const g = ctx.grid;
  const spots: Vec2[] = [];
  for (const [dx, dy] of offs) {
    const p = {
      x: Math.min(g.width - 0.5, Math.max(0.5, x + dx * FORMATION_SPACING)),
      y: Math.min(g.height - 0.5, Math.max(0.5, y + dy * FORMATION_SPACING)),
    };
    if ((dx || dy) && g.occupancy[Math.floor(p.y) * g.width + Math.floor(p.x)] !== 0) continue;
    spots.push(p);
  }
  const at = new Map<Entity, Vec2>();
  ground.forEach((e, k) => at.set(e, spots[k % spots.length]));
  return (e) => at.get(e) ?? { x, y };
}

function inMap(ctx: SimContext, x: number, y: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < ctx.grid.width && y < ctx.grid.height;
}

/**
 * May take a move / attack / entrench order. 13d (fix 4): such an order interrupts a retreat / rearm too
 * (setStandingOrder). 19a (playtests: "units are retreating" made the player hold first, then move): a retreat for fuel
 * is called off too — only a retreating ground unit with an empty tank can't go anywhere and keeps waiting for a truck
 * (rejected 'out of fuel' when no unit of the order is left).
 */
function movable(e: Entity): boolean {
  if (e.state !== 'retreating' && e.state !== 'rearming') return true;
  return !(e.layer !== 'air' && e.fuel !== undefined && e.fuel <= EPS);
}

/** 19a: rejection when no unit of a move / attack / entrench order may take it (movable). */
const NOT_MOVABLE = 'out of fuel';

/**
 * 13d: a move / attack / hold order calls off a retreat / rearm. The retreat reason stays (as after a
 * give-up, sustain.ts) and suppresses that trigger until its condition clears — no bouncing back.
 */
export function endRetreat(e: Entity): void {
  delete e.strandedFuel;
  delete e.regroupAt; // 22a
  if (e.retreatReason === 'order') { endResupply(e); return; }
  if (e.state !== 'retreating' && e.state !== 'rearming') return;
  delete e.rearmAtId;
  delete e.rearmIdle;
  e.state = 'moving';
  clearNav(e);
}

/**
 * 19a (RTS, playtest C: a builder moved by hand was never auto-recruited again): e is a builder from the free pool / a crew
 * — no order, a system hold, a rally / pool move, or a crew member (not a guard). A move given to it is marked `crew`.
 * 21a: any builder that is not a guard / boarding (an explicit hold or a dig-in too): move and construct both return it to
 * the pool (an explicit hold alone keeps it out — the player wants it there).
 */
function poolBuilder(ctx: SimContext, e: Entity): boolean {
  if (!rtsRules(ctx.world.rules) || !ctx.world.rules.construction.crews.enabled || !isBuilder(ctx, e) || e.guardOf !== undefined || e.boarding !== undefined) return false;
  return true; // 21a: any builder (an explicit hold / entrench too) — a move returns it to the pool once it arrives
}

/** Ends an ordered resupply trip: back to the unit's order / behavior. */
export function endResupply(e: Entity): void {
  if (e.retreatReason !== 'order') return;
  delete e.retreatReason;
  delete e.strandedFuel;
  delete e.rearmAtId;
  delete e.rearmIdle;
  if (e.state === 'retreating' || e.state === 'rearming') e.state = 'moving';
  clearNav(e);
}

/** Gives e a standing order (move / hold / attack), replacing any order or guard duty; calls off a retreat / resupply. */
function setStandingOrder(e: Entity, order: UnitOrder): void {
  endRetreat(e);
  e.order = order;
  delete e.guardOf;
  delete e.buildingAt;
  delete e.crewAuto;
  delete e.boarding;
  delete e.revealed;
  delete e.entrenchIdle;
  e.state = order.type === 'hold' ? 'idle' : 'moving';
  clearNav(e);
}

/** 22a: an aircraft filling up at an airfield (sustain.keepFilling) takes the order but stays 'rearming' until full. */
function setOrderWhileFilling(e: Entity, order: UnitOrder): void {
  e.order = order;
  delete e.guardOf;
  delete e.buildingAt;
  delete e.crewAuto;
  delete e.boarding;
  delete e.revealed;
  delete e.entrenchIdle;
}

/**
 * Phase 12: hold where it stands (orderUnits hold, spawnUnit.hold, a stranded retreat, a released crew...).
 * 18a: `system` = issued by the game, not the player: only an explicit (player) hold suppresses retreat triggers
 * (sustain) and keeps a builder from being recruited (construction).
 */
export function holdHere(e: Entity, system = false): void {
  setStandingOrder(e, system ? { type: 'hold', x: e.x, y: e.y, system: true } : { type: 'hold', x: e.x, y: e.y });
}

/** Phase 16: a unit launched by a building with a rallyPoint attack-moves there, then holds (air units circle). */
export function sendToRally(e: Entity, p: Vec2): void {
  // Phase 17: marked, so a builder on its way to / at the rally point may still be recruited for construction.
  setStandingOrder(e, { type: 'move', x: p.x, y: p.y, attack: true, arrived: false, rally: true });
}

/**
 * Phase 12 resupply: sends e to its nearest base (sustain, retreatReason 'order'); afterwards it
 * comes back to its order — an order-less unit gets an attack-move back to where it stood, a dug-in
 * one digs in again. False if there is no base.
 */
function orderResupply(ctx: SimContext, e: Entity): boolean {
  if (e.state === 'retreating' || e.state === 'rearming') return false;
  if (!beginResupply(ctx, e)) return false;
  delete e.boarding; // 20a
  const o = e.order;
  if (!o && e.guardOf === undefined && e.buildingAt === undefined) e.order = { type: 'move', x: e.x, y: e.y, attack: true, arrived: false };
  else if (o?.type === 'move') o.arrived = false;
  else if (o?.type === 'entrench' || o?.type === 'ambush') { o.dug = false; o.digLeft = ctx.world.rules.orders.digInTime; }
  delete e.revealed;
  delete e.entrenchIdle;
  return true;
}

function strings(a: unknown): string[] | undefined {
  return Array.isArray(a) ? a.filter((s): s is string => typeof s === 'string') : undefined;
}

function normTrigger(t: AmbushTrigger | undefined): AmbushTrigger {
  const out: AmbushTrigger = {};
  const ac = strings(t?.armorClasses);
  const ui = strings(t?.unitIds);
  if (ac?.length) out.armorClasses = ac;
  if (ui?.length) out.unitIds = ui;
  const n = t?.minCount;
  out.minCount = typeof n === 'number' && Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
  return out;
}

/** Handles 'orderUnits'; returns a rejection reason or null. */
export function applyOrderCommand(ctx: SimContext, cmd: OrderCommand): string | null {
  const units = orderable(ctx, cmd);
  if (!units.length) return 'no units to order';
  const o = cmd.order;
  switch (o?.type) {
    case 'speed': {
      if (o.limit === null) { for (const e of units) { delete e.speedLimit; delete e.speedGroup; } return null; }
      if (typeof o.limit !== 'number' || !Number.isFinite(o.limit) || o.limit <= 0) return 'invalid speed';
      for (const e of units) { e.speedLimit = Math.min(o.limit, entityStat(ctx, e, 'speed')); delete e.speedGroup; }
      return null;
    }
    case 'matchSpeed': {
      let slow = Infinity;
      for (const e of units) slow = Math.min(slow, entityStat(ctx, e, 'speed'));
      // 13d (fix 7): the group (lowest member id + tick) is released by updateSpeedGroups / a later move.
      const group = { id: units[0].id, tick: ctx.state.tick };
      for (const e of units) { e.speedLimit = slow; e.speedGroup = { ...group }; }
      return null;
    }
    case 'entrench':
    case 'ambush': {
      const { x, y } = o;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= ctx.grid.width || y >= ctx.grid.height) {
        return 'point is outside the map';
      }
      const diggers = units.filter((e) => canDigIn(ctx, e));
      if (!diggers.length) return 'cannot entrench';
      const able = diggers.filter(movable);
      if (!able.length) return NOT_MOVABLE;
      const rules = ctx.world.rules.orders;
      const trigger = o.type === 'ambush' ? normTrigger(o.trigger) : undefined;
      const group = o.type === 'ambush' ? ctx.state.nextId++ : 0;
      const spot = formation(ctx, able, x, y); // 19a
      for (const e of able) {
        // 13d (fix 5): a spot beyond entrenchRadius is not clamped any more — the unit drives there and digs in.
        const q = spot(e);
        const p = snapTarget(ctx, e, q.x, q.y); // 18a
        const base = { x: p.x, y: p.y, dug: false, digLeft: rules.digInTime };
        const order: UnitOrder = trigger
          ? { type: 'ambush', ...base, trigger: structuredClone(trigger), group, sprung: false }
          : { type: 'entrench', ...base };
        endRetreat(e); // 19a: calls a retreat off (RTS worlds; classic worlds never get here while retreating)
        e.order = order;
        delete e.guardOf;
        delete e.buildingAt;
        delete e.crewAuto;
        delete e.boarding;
        delete e.revealed;
        delete e.entrenchIdle;
        e.state = 'moving';
        clearNav(e);
      }
      return null;
    }
    case 'move': {
      if (!inMap(ctx, o.x, o.y)) return 'point is outside the map';
      const able = units.filter(movable);
      if (!able.length) return NOT_MOVABLE;
      const spot = formation(ctx, able, o.x, o.y); // 19a
      for (const e of able) {
        // 13d (fix 7): a new move not given together with (same tick as) matchSpeed drops the matched speed.
        if (e.speedGroup && e.speedGroup.tick !== ctx.state.tick) { delete e.speedLimit; delete e.speedGroup; }
        const q = spot(e);
        const p = snapTarget(ctx, e, q.x, q.y); // 18a: an impassable tile (mountain...) → the nearest passable one
        const crew = poolBuilder(ctx, e); // 19a: before setStandingOrder drops the crew / order
        if (keepFilling(ctx, e)) { setOrderWhileFilling(e, { type: 'move', x: p.x, y: p.y, attack: !!o.attack, arrived: false }); continue; } // 22a
        setStandingOrder(e, { type: 'move', x: p.x, y: p.y, attack: !!o.attack, arrived: false });
        if (crew && e.order?.type === 'move') e.order.crew = true;
      }
      return null;
    }
    case 'attack': {
      const t = typeof o.targetId === 'number' ? ctx.state.entities[o.targetId] : undefined;
      if (!t || t.side === cmd.side || t.hp <= 0) return 'invalid attack target';
      if (!attackVisible(ctx, cmd.side, t)) return 'target is not visible';
      const movers = units.filter(movable);
      if (!movers.length) return NOT_MOVABLE;
      const able = movers.filter((e) => canHitLayer(ctx, e, t));
      if (!able.length) return 'cannot attack this target';
      for (const e of able) {
        if (keepFilling(ctx, e)) setOrderWhileFilling(e, { type: 'attack', targetId: t.id }); // 22a
        else setStandingOrder(e, { type: 'attack', targetId: t.id });
      }
      return null;
    }
    case 'hold': {
      // 18a: an explicit hold is taken by every unit — a retreat (fuel too) is called off: it stays where it is and trucks
      // top it up (logistics.topsUp); no retreat trigger fires while it holds (sustain.retreatTrigger).
      for (const e of units) holdHere(e);
      return null;
    }
    case 'resupply': {
      let ok = 0;
      for (const e of units) if (orderResupply(ctx, e)) ok++;
      return ok ? null : 'cannot resupply';
    }
    case 'resume': {
      for (const e of units) {
        if (!e.order && e.guardOf === undefined && e.buildingAt === undefined && e.boarding === undefined) continue;
        delete e.order;
        delete e.guardOf;
        delete e.buildingAt;
        delete e.crewAuto;
        delete e.boarding;
        delete e.revealed;
        delete e.entrenchIdle;
        // Phase 17: back to its behaviour — a retreat reason left by an order / give-up no longer suppresses its trigger.
        if (e.state !== 'retreating' && e.state !== 'rearming') { e.state = 'moving'; delete e.retreatReason; }
        clearNav(e);
      }
      return null;
    }
    case 'bombard': {
      if (!inMap(ctx, o.x, o.y)) return 'point is outside the map';
      const art = units.filter((e) => canShoot(ctx, e) && hasIndirect(ctx, e));
      if (!art.length) return 'no artillery';
      const movers = art; // 19a: bombard / watch don't move — a dry unit may fire from where it waits
      // 22a (RTS; playtests I / sp-2: a group bombard was refused because its howitzers stood a few tiles out of range): members
      // out of range that can drive (not retreating / rearming, fuel left) get an approach point within range (order.at) —
      // they drive there first; the rest of those out of range are dropped; refused only if nobody is left.
      const approach = new Map<Entity, Vec2>();
      if (rtsRules(ctx.world.rules)) {
        for (const e of movers) {
          if (bombardReach(ctx, e, o.x, o.y) || e.state === 'retreating' || e.state === 'rearming' || !movable(e)) continue;
          if (e.layer !== 'air' && e.fuel !== undefined && e.fuel <= EPS) continue;
          const p = approachPoint(ctx, e, o.x, o.y);
          if (p) approach.set(e, p);
        }
      }
      const reach = movers.filter((e) => bombardReach(ctx, e, o.x, o.y) || approach.has(e));
      if (!reach.length) return 'point is out of range';
      resetSpotting(ctx);
      const able = reach.filter((e) => pointSight(ctx, e, o.x, o.y) !== 'blind' || hasAbility(ctx, e, 'blindFire'));
      if (!able.length) return 'no spotter sees the target';
      for (const e of able) {
        setStandingOrder(e, { type: 'bombard', x: o.x, y: o.y });
        const at = approach.get(e);
        if (at && e.order?.type === 'bombard') { e.order.at = at; e.state = 'moving'; }
      }
      return null;
    }
    case 'watch': {
      if (!inMap(ctx, o.x, o.y)) return 'point is outside the map';
      if (!validWatchRadius(ctx, o.radius)) return 'invalid watch radius';
      const art = units.filter((e) => canShoot(ctx, e) && hasIndirect(ctx, e));
      if (!art.length) return 'no artillery';
      const movers = art; // 19a: bombard / watch don't move — a dry unit may fire from where it waits
      const able = movers.filter((e) => bombardReach(ctx, e, o.x, o.y));
      if (!able.length) return 'point is out of range';
      for (const e of able) setStandingOrder(e, { type: 'watch', x: o.x, y: o.y, radius: o.radius });
      return null;
    }
    case 'construct': {
      // Phase 13a: builders join the crew of an own site under construction (volunteers beyond crew don't speed it up).
      if (!ctx.world.rules.construction.crews.enabled) return 'crews are disabled';
      const site = ctx.state.entities[o.siteId];
      if (!site || site.kind === 'unit' || site.side !== cmd.side || (site.hp <= 0 && !site.planned) || !(site.buildRemaining > 0)) {
        return 'invalid construction site';
      }
      const builders = units.filter((e) => entityAbilities(ctx, e).includes('build'));
      if (!builders.length) return 'cannot build';
      const able = builders.filter(movable);
      if (!able.length) return NOT_MOVABLE;
      for (const e of able) { endRetreat(e); joinCrew(e, site.id); }
      return null;
    }
    case 'guard': {
      const err = guardableError(ctx, cmd.side, o.targetId);
      if (err) return err;
      let n = guardCount(ctx, o.targetId), ok = 0;
      for (const e of units) {
        if (e.guardOf === o.targetId) { ok++; continue; }
        if (e.id === o.targetId) continue; // 21a: no escort of itself
        if (n >= ctx.world.rules.guards.maxPerStructure) continue;
        assignGuard(e, o.targetId);
        n++; ok++;
      }
      if (!ok && units.every((e) => e.id === o.targetId)) return 'invalid guard target'; // 21a: itself
      return ok ? null : 'too many guards';
    }
  }
  return 'unknown order';
}

/**
 * Phase 15 'setFireTarget': an own tower with an indirect weapon fires them at the point (same checks as a
 * bombard order: in the map, within reach, seen by the side or the tower has blindFire via grantAbility);
 * null = automatic targeting again. Returns a rejection reason or null.
 */
export function fireTargetCommand(ctx: SimContext, cmd: Extract<Command, { type: 'setFireTarget' }>): string | null {
  const e = ctx.state.entities[cmd.entityId];
  if (!e || e.side !== cmd.side || e.hp <= 0) return 'not your entity';
  if (e.kind !== 'tower' || !hasIndirect(ctx, e)) return 'no artillery';
  const p = cmd.point;
  if (p === null) { delete e.fireTarget; delete e.fireWatchRadius; return null; }
  if (!p || !inMap(ctx, p.x, p.y)) return 'point is outside the map';
  const watch = cmd.watchRadius !== undefined && cmd.watchRadius !== null;
  if (watch && !validWatchRadius(ctx, cmd.watchRadius)) return 'invalid watch radius';
  if (!bombardReach(ctx, e, p.x, p.y)) return 'point is out of range';
  resetSpotting(ctx);
  // 15d: a watch zone never fires blind, so it needs no blindFire.
  if (!watch && pointSight(ctx, e, p.x, p.y) === 'blind' && !hasAbility(ctx, e, 'blindFire')) return 'no spotter sees the target';
  e.fireTarget = { x: p.x, y: p.y };
  if (watch) e.fireWatchRadius = cmd.watchRadius; else delete e.fireWatchRadius;
  return null;
}

/** 15d: a watch zone radius: finite, > 0, ≤ rules.artillery.maxWatchRadius. */
function validWatchRadius(ctx: SimContext, r: unknown): r is number {
  return typeof r === 'number' && Number.isFinite(r) && r > 0 && r <= ctx.world.rules.artillery.maxWatchRadius + EPS;
}

// ---------------------------------------------------------------- per tick: movement (movement.updateUnits)

/**
 * A unit with a standing order (entrench / ambush: 'moving' → drive to the spot, 'idle' → digging,
 * 'entrenched' → dug in; move / hold: phase 12). Called by movement.updateUnits instead of its behavior.
 */
export function updateOrderedUnit(ctx: SimContext, e: Entity, spatial?: SpatialHash): void {
  const o = e.order!;
  if (o.type === 'move') { updateMove(ctx, e, o, spatial); return; }
  if (o.type === 'hold') {
    if (spatial && assistStep(ctx, spatial, e, o, o.system === true)) return; // 22a
    updateHold(ctx, e, o);
    return;
  }
  if (o.type === 'attack') { updateAttack(ctx, e, o); return; }
  // Phase 15: bombard / watch — stand where it is (air circles), combat fires the indirect weapons at the point / zone.
  if (o.type === 'bombard' || o.type === 'watch') {
    // 19a: back from a retreat — drive to where it stood first (unreachable / road end: stays where the path ends).
    if (o.at) {
      // 22a (RTS): back in reach of the bombard point on the way (from a retreat / to an approach point) — stop and fire
      if (o.type === 'bombard' && rtsRules(ctx.world.rules) && bombardReach(ctx, e, o.x, o.y) &&
          Math.hypot(o.at.x - e.x, o.at.y - e.y) > EPS && e.layer !== 'air') {
        delete o.at;
        clearNav(e);
        updateHold(ctx, e, { type: 'hold', x: e.x, y: e.y });
        return;
      }
      const r = travel(ctx, e, o.at);
      if (r === 'moving') { e.state = 'moving'; return; }
      delete o.at;
      clearNav(e);
    }
    updateHold(ctx, e, { type: 'hold', x: e.x, y: e.y });
    return;
  }
  if (o.dug) { e.state = 'entrenched'; return; }
  if (e.state === 'moving') {
    let arrived = Math.hypot(o.x - e.x, o.y - e.y) <= EPS;
    if (!arrived) {
      if (e.pathVersion === undefined || e.pathVersion !== ctx.grid.version) {
        e.path = computePath(ctx, e, { x: o.x, y: o.y }) ?? undefined;
        e.pathIndex = 0;
        e.pathVersion = ctx.grid.version;
        e.goalId = null;
      }
      // Unreachable: dig in where it stands.
      arrived = !e.path || moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
    }
    if (!arrived) return;
    e.state = 'idle';
    clearNav(e);
  } else if (e.state !== 'idle') {
    e.state = 'idle';
  }
  o.digLeft = Math.max(0, o.digLeft - ctx.dt);
  if (o.digLeft > EPS) return;
  o.digLeft = 0;
  o.dug = true;
  e.state = 'entrenched';
}

type MoveOrder = Extract<UnitOrder, { type: 'move' }>;
type HoldOrder = Extract<UnitOrder, { type: 'hold' }>;

/**
 * Drives e toward `to` (path by its own movement type; recomputed when the grid changes, an
 * unreachable spot is retried every REPATH_RETRY s). 'done' = at the spot / end of the path.
 */
function travel(ctx: SimContext, e: Entity, to: Vec2): 'done' | 'moving' | 'blocked' {
  if (Math.hypot(to.x - e.x, to.y - e.y) <= EPS) return 'done';
  const st = ctx.state;
  const air = e.layer === 'air';
  if (e.pathVersion === undefined || (!air && e.pathVersion !== ctx.grid.version) ||
      (!e.path && st.time >= (e.repathAt ?? 0) - EPS)) {
    e.path = computePath(ctx, e, { x: to.x, y: to.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = null;
    e.repathAt = st.time + REPATH_RETRY;
  }
  if (!e.path) return 'blocked';
  return moveAlongPath(ctx, e, entityStat(ctx, e, 'speed')) ? 'done' : 'moving';
}

/** 19a: an aircraft holding within this distance (tiles) of an own airfield parks on it instead of circling. */
export const PARK_RADIUS = 6;

/**
 * 19a (playtest C: planes circled their airfield on hold and burned their tanks): the own completed airfield (nearest,
 * ties: lower id) within PARK_RADIUS of hold spot p where aircraft e parks — RTS worlds with the fuel rule (airParking).
 */
function parkAirfield(ctx: SimContext, e: Entity, p: Vec2): Entity | null {
  const def = ctx.defs.units.get(e.defId);
  if (!def || !airParking(ctx, def)) return null;
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b.side !== e.side || b.kind !== 'building' || b.hp <= 0 || b.buildRemaining > 0 || b.planned) continue;
    if (ctx.defs.buildings.get(b.defId)?.kind !== 'airfield') continue;
    const d = Math.hypot(b.x - p.x, b.y - p.y);
    if (d <= PARK_RADIUS + EPS && d < bd - EPS) { best = b; bd = d; }
  }
  return best;
}

/** 21a: the own completed airfield nearest to aircraft e (ties: lower id) where it may park (airParking), or null. */
function nearestAirfield(ctx: SimContext, e: Entity): Entity | null {
  const def = ctx.defs.units.get(e.defId);
  if (!def || !airParking(ctx, def)) return null;
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b.side !== e.side || b.kind !== 'building' || b.hp <= 0 || b.buildRemaining > 0 || b.planned) continue;
    if (ctx.defs.buildings.get(b.defId)?.kind !== 'airfield') continue;
    const d = Math.hypot(b.x - e.x, b.y - e.y);
    if (d < bd - EPS) { best = b; bd = d; }
  }
  return best;
}

/** 19a: flies to airfield b's centre and stays there on the ground (state 'idle', no fuel burnt), topping up from its storage. */
function parkAt(ctx: SimContext, e: Entity, b: Entity): void {
  if (Math.hypot(b.x - e.x, b.y - e.y) > EPS) {
    const last = e.path?.[e.path.length - 1];
    if (!e.path || !last || last.x !== b.x || last.y !== b.y || (e.pathIndex ?? 0) >= e.path.length) {
      e.path = [{ x: b.x, y: b.y }];
      e.pathIndex = 0;
      e.pathVersion = ctx.grid.version;
    }
    e.state = 'moving';
    if (!moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'))) return;
  }
  clearNav(e);
  e.pathVersion = ctx.grid.version;
  e.state = 'idle';
  refillParked(ctx, e, b);
}

/** Air units can't stand still: they fly to c, then to a point AIR_ORBIT tiles on, and back. */
function circle(ctx: SimContext, e: Entity, c: Vec2): void {
  e.state = 'moving';
  if (!e.path || (e.pathIndex ?? 0) >= e.path.length) {
    const last = e.path?.[e.path.length - 1];
    const atC = !!last && Math.hypot(last.x - c.x, last.y - c.y) <= EPS;
    const a = (e.angle * Math.PI) / 180;
    const orbit = {
      x: Math.min(ctx.grid.width - 0.5, Math.max(0.5, c.x + Math.cos(a) * AIR_ORBIT)),
      y: Math.min(ctx.grid.height - 0.5, Math.max(0.5, c.y + Math.sin(a) * AIR_ORBIT)),
    };
    e.path = [atC ? orbit : { x: c.x, y: c.y }];
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
  }
  moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
}

/**
 * Move order: plain move never stops (its weapons still fire at what comes in range); attack-move
 * (ground units) stops to fight whatever it can engage, then goes on. At the spot (or the end of a
 * road path) arrived = true: it holds there.
 */
function updateMove(ctx: SimContext, e: Entity, o: MoveOrder, spatial: SpatialHash | undefined): void {
  const air = e.layer === 'air';
  if (o.arrived) {
    if (air) { const ab = parkAirfield(ctx, e, o); if (ab) parkAt(ctx, e, ab); else circle(ctx, e, o); }
    else if (spatial && assistStep(ctx, spatial, e, o, false)) { /* 22a: helping nearby allies */ }
    else if (e.goalId === ASSIST_DONE) { e.goalId = null; o.arrived = false; } // 22a: back to its spot (attack-move)
    else e.state = 'idle';
    return;
  }
  if (o.attack && !air && spatial && engageableTarget(ctx, spatial, e)) { e.state = 'engaging'; return; }
  const r = travel(ctx, e, o);
  if (r === 'done') {
    o.arrived = true;
    clearNav(e);
    e.pathVersion = ctx.grid.version;
    e.state = air ? 'moving' : 'idle';
  } else {
    e.state = r === 'blocked' ? 'idle' : 'moving';
  }
}

/**
 * Hold: stand where ordered and fight what comes in range. Moved away from the spot (a resupply
 * trip clears the navigation state), it drives back once, then stays wherever that path ends.
 */
function updateHold(ctx: SimContext, e: Entity, o: HoldOrder): void {
  if (e.layer === 'air') {
    // 21a (playtest G: planes whose target died circled where it died, burning fuel): a game-issued hold away from an own
    // airfield moves to the nearest one — the plane flies home and parks. A player hold stays where it was given.
    if (o.system && !parkAirfield(ctx, e, o)) {
      const home = nearestAirfield(ctx, e);
      if (home) { o.x = home.x; o.y = home.y; }
    }
    const ab = parkAirfield(ctx, e, o);
    if (ab) parkAt(ctx, e, ab); else circle(ctx, e, o);
    return;
  }
  if (e.pathVersion === undefined) {
    e.pathVersion = ctx.grid.version;
    e.pathIndex = 0;
    if (Math.hypot(o.x - e.x, o.y - e.y) > HOLD_SLACK) e.path = computePath(ctx, e, { x: o.x, y: o.y }) ?? undefined;
    else delete e.path;
  }
  if (e.path) {
    e.state = 'moving';
    if (moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'))) { delete e.path; e.state = 'idle'; }
    return;
  }
  e.state = 'idle';
}

// ---------------------------------------------------------------- 22a: idle units assist nearby allies

/** 22a: a holding / arrived unit helps against enemies within this distance (tiles) of it that attack own units / structures... */
export const ASSIST_RADIUS = 8;
/** ...and not farther than ASSIST_RADIUS + this from its spot (it doesn't wander off). */
export const ASSIST_LEASH = 2;
/** 22a: holding units look for allies to help every this many ticks (staggered by id). */
const ASSIST_SCAN_TICKS = 10;
/** 22a: goalId marker — an assist just ended; an arrived move drives back to its spot. */
const ASSIST_DONE = -1;

/**
 * 22a (RTS; sp-1: 25 units idled at an attack-move destination while allies fought 6 tiles away; playtest H: two tanks 0.6
 * tiles out of range watched the HQ die): a ground combat unit holding (hold order, or a move that arrived) with ammo and fuel
 * — not on a give-up / stranded system hold (`blocked`: system hold with a retreat reason), not a guard — that has nothing in
 * range drives toward the nearest visible enemy within ASSIST_RADIUS (and ASSIST_RADIUS + ASSIST_LEASH of its spot) that is
 * shooting at an own unit / structure, until it can engage; afterwards it goes back (hold: path back; move: re-travels).
 * goalId = the enemy it helps against. True = this tick handled here.
 */
function assistStep(ctx: SimContext, spatial: SpatialHash, e: Entity, anchor: Vec2, system: boolean): boolean {
  if (!rtsRules(ctx.world.rules) || e.layer === 'air' || e.guardOf !== undefined || !canShoot(ctx, e)) return false;
  if (system && e.retreatReason !== undefined) return false;
  if (e.fuel !== undefined && e.fuel <= EPS) return false;
  if (!e.weapons.some((ws) => ctx.defs.weapons.get(ws.weaponId)?.indirect !== true && weaponHasAmmo(ctx, e, ws.weaponId))) return false;
  const helping = e.goalId != null && e.goalId > 0 ? ctx.state.entities[e.goalId] : undefined;
  if (engageableTarget(ctx, spatial, e)) {
    if (helping) { clearNav(e); e.goalId = ASSIST_DONE; }
    if (e.goalId === ASSIST_DONE) { e.state = 'engaging'; return true; }
    return false; // standing fire as usual
  }
  let t = helping && assistable(ctx, e, helping, anchor) ? helping : undefined;
  if (!t && (ctx.state.tick + e.id) % ASSIST_SCAN_TICKS === 0) t = findAssist(ctx, spatial, e, anchor);
  if (!t) {
    if (helping || e.goalId === ASSIST_DONE) {
      // done: a hold paths back to its spot (updateHold re-paths when pathVersion is unset); a move re-travels (updateMove)
      clearNav(e);
      e.goalId = ASSIST_DONE;
      if (e.order?.type === 'hold') { e.goalId = null; return false; }
      return false;
    }
    return false;
  }
  if (!e.path || e.goalId !== t.id || ctx.state.time >= (e.repathAt ?? 0) - EPS) {
    e.path = computePath(ctx, e, { x: t.x, y: t.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.repathAt = ctx.state.time + REPATH_RETRY;
  }
  e.goalId = t.id;
  if (!e.path) { e.state = 'idle'; return true; }
  e.state = 'moving';
  moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  return true;
}

/** 22a: enemy t is worth helping against: alive, visible, hittable, shooting at an own entity, within the assist leash. */
function assistable(ctx: SimContext, e: Entity, t: Entity, anchor: Vec2): boolean {
  if (t.side === e.side || t.hp <= 0 || ctx.state.entities[t.id] !== t || t.planned) return false;
  if (Math.hypot(t.x - e.x, t.y - e.y) > ASSIST_RADIUS + EPS || Math.hypot(t.x - anchor.x, t.y - anchor.y) > ASSIST_RADIUS + ASSIST_LEASH + EPS) return false;
  if (!canHitLayer(ctx, e, t) || !attackVisible(ctx, e.side, t)) return false;
  return t.weapons.some((ws) => {
    if (ws.targetId == null || !weaponHasAmmo(ctx, t, ws.weaponId)) return false;
    const v = ctx.state.entities[ws.targetId];
    return !!v && v.side === e.side;
  });
}

function findAssist(ctx: SimContext, spatial: SpatialHash, e: Entity, anchor: Vec2): Entity | undefined {
  let best: Entity | undefined, bd = Infinity;
  for (const t of spatial.queryRadius(e.x, e.y, ASSIST_RADIUS)) {
    if (!assistable(ctx, e, t, anchor)) continue;
    const d = Math.hypot(t.x - e.x, t.y - e.y);
    if (d < bd - EPS || (Math.abs(d - bd) <= EPS && best && t.id < best.id)) { best = t; bd = d; }
  }
  return best;
}

// ---------------------------------------------------------------- attack a target (13d)

type AttackOrder = Extract<UnitOrder, { type: 'attack' }>;

/** Pure per-tick memo of detected(): (side, target id) → seen. Never affects outcomes. */
const detectMemo = new WeakMap<GameState, { tick: number; seen: Map<string, boolean> }>();

/**
 * `side` sees t right now: an own completed living entity has t within its detectionRange and
 * detectionAccuracy ≥ t's effective stealth (the combat notion of "seen"; fog-independent).
 */
export function detected(ctx: SimContext, side: Side, t: Entity): boolean {
  let m = detectMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, seen: new Map() }; detectMemo.set(ctx.state, m); }
  const key = `${side}|${t.id}`;
  const hit = m.seen.get(key);
  if (hit !== undefined) return hit;
  const stealth = effectiveStealth(ctx, t);
  let seen = false;
  for (const o of Object.values(ctx.state.entities)) {
    if (o.side !== side || o.hp <= 0 || o.buildRemaining > 0) continue;
    if (entityDist(o, t) <= entityStat(ctx, o, 'detectionRange') && stealth <= entityStat(ctx, o, 'detectionAccuracy')) { seen = true; break; }
  }
  m.seen.set(key, seen);
  return seen;
}

/**
 * 14a.3: `side` may attack (keep attacking) t: a stealthy target (effectiveStealth > 0) must be detected;
 * any other is seen by the side's visibility rules (rules.fog 'off' = always, else in the side's vision,
 * visibility.entityInVision). An enemy plan is never visible.
 */
export function attackVisible(ctx: SimContext, side: Side, t: Entity): boolean {
  if (t.planned) return false;
  if (effectiveStealth(ctx, t) > 0) return detected(ctx, side, t);
  const fog = ctx.world.rules.fog;
  if (fog === 'off') return true;
  let m = detectMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) { m = { tick: ctx.state.tick, seen: new Map() }; detectMemo.set(ctx.state, m); }
  const key = `v|${side}|${t.id}`;
  const hit = m.seen.get(key);
  if (hit !== undefined) return hit;
  const seen = entityInVision(ctx, side, fog, t);
  m.seen.set(key, seen);
  return seen;
}

/** e has a weapon that can hit t's layer at all. */
function canHitLayer(ctx: SimContext, e: Entity, t: Entity): boolean {
  return canShoot(ctx, e) && e.weapons.some((w) => weaponTargets(ctx, e, w.weaponId).includes(t.layer));
}

/**
 * Attack order: drive toward the target (re-path every REPATH_RETRY s, it may move) until a weapon can
 * engage it, then stand and fire (combat.acquireTarget puts it first; other targets only for weapons
 * that can't reach it). Air units fly at it and circle over it. Target dead / gone → hold where it
 * stands; target out of sight (attackVisible, 14a.3) → attack-move to where it was last seen, then hold.
 */
function updateAttack(ctx: SimContext, e: Entity, o: AttackOrder): void {
  const t = ctx.state.entities[o.targetId];
  if (!t || t.hp <= 0 || t.side === e.side) { holdHere(e, true); return; }
  if (!attackVisible(ctx, e.side, t)) {
    setStandingOrder(e, { type: 'move', x: t.x, y: t.y, attack: true, arrived: false });
    return;
  }
  const air = e.layer === 'air';
  if (air && distTo(e.x, e.y, t) <= AIR_ORBIT) { circle(ctx, e, { x: t.x, y: t.y }); return; }
  if (!air && canEngage(ctx, e, t)) {
    if (e.state !== 'engaging') clearNav(e);
    e.state = 'engaging';
    return;
  }
  const st = ctx.state;
  if (e.goalId !== t.id || e.pathVersion === undefined || (!air && e.pathVersion !== ctx.grid.version) ||
      air || st.time >= (e.repathAt ?? 0) - EPS) {
    e.path = computePath(ctx, e, { x: t.x, y: t.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = t.id;
    e.repathAt = st.time + REPATH_RETRY;
  }
  if (!e.path) { e.state = 'idle'; return; }
  e.state = 'moving';
  if (moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'))) delete e.path;
}

// ---------------------------------------------------------------- matchSpeed groups (13d, movement.updateUnits)

/**
 * 13d (fix 7): a matchSpeed group whose slow members are all gone (dead, removed, retreating /
 * rearming, or moved to another group / speed) is released: the rest drop the speed limit.
 */
export function updateSpeedGroups(ctx: SimContext): void {
  let groups: Map<string, Entity[]> | null = null;
  for (const e of Object.values(ctx.state.entities)) {
    if (!e.speedGroup) continue;
    if (e.speedLimit === undefined) { delete e.speedGroup; continue; }
    if (e.hp <= 0) continue;
    const k = `${e.speedGroup.id}|${e.speedGroup.tick}`;
    groups ??= new Map();
    const g = groups.get(k);
    if (g) g.push(e); else groups.set(k, [e]);
  }
  if (!groups) return;
  for (const ms of groups.values()) {
    const slowLeft = ms.some((m) => m.state !== 'retreating' && m.state !== 'rearming' &&
      entityStat(ctx, m, 'speed') <= m.speedLimit! + 1e-6);
    if (slowLeft) continue;
    for (const m of ms) { delete m.speedLimit; delete m.speedGroup; }
  }
}

// ---------------------------------------------------------------- per tick: ambush (start of combat.updateCombat)

/** Un-sprung ambush units don't fire (combat.updateCombat). */
export function holdsFire(e: Entity): boolean {
  // 19a: a retreating / rearming ambusher keeps its order (RTS) but fights back like any retreating unit
  return e.order?.type === 'ambush' && !e.order.sprung && e.state !== 'retreating' && e.state !== 'rearming';
}

/** Called by combat when e fires: an ambusher / a camouflaged structure (13c) is revealed for revealTime s. */
export function onFired(ctx: SimContext, e: Entity): void {
  // Phase 17: an entrench order with rules.orders.entrenchCamo counts too (unitCamoCandidate).
  if (e.order?.type !== 'ambush' && !camoStructure(ctx, e) && !(e.order?.type === 'entrench' && unitCamoCandidate(ctx, e))) return;
  const t = ctx.world.rules.orders.revealTime;
  if (t > 0) e.revealed = Math.max(e.revealed ?? 0, t);
}

/** 13c: a structure with def.camouflage. */
function camoStructure(ctx: SimContext, e: Entity): boolean {
  if (e.kind === 'unit') return false;
  const d = e.kind === 'tower' ? ctx.defs.towers.get(e.defId) : ctx.defs.buildings.get(e.defId);
  return d?.camouflage === true && !isTerrainWork(ctx, e);
}

/** Largest half-diagonal of a building footprint (spatial query margin). */
function maxHalfDiag(ctx: SimContext): number {
  let m = Math.SQRT1_2;
  for (const b of ctx.defs.buildings.values()) m = Math.max(m, Math.hypot(b.w, b.h) / 2);
  return m;
}

/**
 * 13c: a camouflaged structure with an enemy unit within rules.construction.camoRevealRange (edge
 * distance) is revealed for this tick (revealed ≥ dt: it lasts through this tick's combat and the
 * views taken after the tick; re-checked every tick).
 * Phase 16: the range is × the terrain camoRevealMul at the hider's centre tile (null there = no camouflage
 * anyway, skipped); rules.orders.camoRevealRange does the same for dug-in camouflaged units (ambush + camouflage).
 */
function revealCamoByProximity(ctx: SimContext, spatial: SpatialHash, ents: Entity[]): void {
  const rs = ctx.world.rules.construction.camoRevealRange;
  const ru = ctx.world.rules.orders.camoRevealRange;
  let margin = -1;
  for (const e of ents) {
    if (e.hp <= 0) continue;
    let r: number;
    if (camoStructure(ctx, e)) r = rs;
    else if (ru > 0 && unitCamoCandidate(ctx, e)) r = ru;
    else continue;
    const mul = camoTerrainMul(ctx, e);
    if (mul === null) continue;
    if (mul !== 1) r *= mul;
    if (margin < 0) margin = maxHalfDiag(ctx);
    for (const u of spatial.queryRadius(e.x, e.y, r + margin)) {
      if (u.kind !== 'unit' || u.side === e.side || u.hp <= 0 || ctx.state.entities[u.id] !== u) continue;
      if (entityDist(u, e) > r + EPS) continue;
      e.revealed = Math.max(e.revealed ?? 0, ctx.dt);
      break;
    }
  }
}

function matches(ctx: SimContext, t: Entity, tr: AmbushTrigger): boolean {
  const ac = tr.armorClasses ?? [], ui = tr.unitIds ?? [];
  if (!ac.length && !ui.length) return true;
  if (ui.includes(t.defId)) return true;
  const armor = ctx.defs.units.get(t.defId)?.armorClass;
  return armor !== undefined && ac.includes(armor);
}

/** Matching enemy units e sees within range of any of its weapons. */
function triggerCount(ctx: SimContext, spatial: SpatialHash, e: Entity, tr: AmbushTrigger): number {
  const det = entityStat(ctx, e, 'detectionRange');
  const acc = entityStat(ctx, e, 'detectionAccuracy');
  const ws = e.weapons.map((w) => ({
    range: weaponStat(ctx, e, w.weaponId, 'range'),
    min: ctx.defs.weapons.get(w.weaponId)?.minRange ?? 0,
    layers: weaponTargets(ctx, e, w.weaponId),
  }));
  let r = 0;
  for (const w of ws) r = Math.max(r, w.range);
  r = Math.min(r, det);
  if (r <= 0) return 0;
  let n = 0;
  for (const t of spatial.queryRadius(e.x, e.y, r)) {
    if (t.kind !== 'unit' || t.side === e.side || t.hp <= 0 || ctx.state.entities[t.id] !== t) continue;
    const d = entityDist(e, t);
    if (d > det || effectiveStealth(ctx, t) > acc) continue;
    if (!ws.some((w) => d <= w.range && d >= w.min && w.layers.includes(t.layer))) continue;
    if (matches(ctx, t, tr)) n++;
  }
  return n;
}

/** Reveal timers, then ambush triggers: a triggered member springs its whole group. */
export function updateAmbushes(ctx: SimContext, spatial: SpatialHash): void {
  const ents = Object.values(ctx.state.entities);
  for (const e of ents) {
    if (e.revealed === undefined) continue;
    e.revealed -= ctx.dt;
    if (e.revealed <= EPS) delete e.revealed;
  }
  revealCamoByProximity(ctx, spatial, ents);
  for (const e of ents) {
    const o = e.order;
    if (o?.type !== 'ambush' || o.sprung || e.hp <= 0 || !canShoot(ctx, e) || e.state === 'retreating' || e.state === 'rearming') continue;
    if (triggerCount(ctx, spatial, e, o.trigger) < (o.trigger.minCount ?? 1)) continue;
    springAmbush(ctx, e);
  }
}

/** Springs e's (un-sprung) ambush group: every member fires freely, one 'ambushSprung'. No-op otherwise. */
export function springAmbush(ctx: SimContext, e: Entity): void {
  const o = e.order;
  if (o?.type !== 'ambush' || o.sprung) return;
  for (const m of Object.values(ctx.state.entities)) {
    if (m.side === e.side && m.order?.type === 'ambush' && m.order.group === o.group) m.order.sprung = true;
  }
  ctx.events.push({ type: 'ambushSprung', side: e.side, group: o.group, x: e.x, y: e.y });
}

// ---------------------------------------------------------------- guards (9b+)

/** Guards stand within this distance of their structure's edge; also the minimum leash (tiles). */
export const GUARD_POST = 2;
/** Chasing / returning guards recompute their path this often (s). */
const GUARD_REPATH = 0.5;

/** 21a: an escort (guard of an own unit) stays within this distance of it and chases attackers at most this far from it (tiles). */
export const ESCORT_LEASH = 4;

/** 21a (RTS): guard target is an own unit — escort duty (follow it, fight what it / the escort sees near it). */
function escortTarget(ctx: SimContext, s: Entity): boolean {
  return s.kind === 'unit' && rtsRules(ctx.world.rules);
}

function guardableError(ctx: SimContext, side: Entity['side'], id: EntityId): string | null {
  if (!ctx.world.rules.guards.enabled) return 'guards are disabled';
  const s = ctx.state.entities[id];
  if (!s || s.side !== side || s.hp <= 0) return 'invalid guard target';
  if (s.kind === 'unit') return escortTarget(ctx, s) ? null : 'invalid guard target';
  if (isTerrainWork(ctx, s)) return 'invalid guard target';
  if (s.buildRemaining > 0) return 'structure is under construction';
  return null;
}

function guardCount(ctx: SimContext, id: EntityId): number {
  let n = 0;
  for (const e of Object.values(ctx.state.entities)) if (e.kind === 'unit' && e.guardOf === id) n++;
  return n;
}

/** spawnUnit with guardId: rejection reason (checked before paying) or null. */
export function guardRequestError(ctx: SimContext, side: Entity['side'], id: EntityId, def: UnitDef): string | null {
  const err = guardableError(ctx, side, id);
  if (err) return err;
  if (def.behavior === 'supply' || def.behavior === 'engineer') return 'cannot guard';
  if (guardCount(ctx, id) >= ctx.world.rules.guards.maxPerStructure) return 'too many guards';
  return null;
}

/** Makes e a guard of structure id (drops an entrench / ambush order; a retreating unit keeps retreating). */
export function assignGuard(e: Entity, id: EntityId): void {
  e.guardOf = id;
  delete e.buildingAt;
  delete e.crewAuto;
  delete e.boarding;
  delete e.order;
  delete e.revealed;
  delete e.entrenchIdle;
  if (e.state === 'retreating' || e.state === 'rearming') return;
  e.state = 'moving';
  clearNav(e);
}

function guarded(ctx: SimContext, e: Entity): Entity | null {
  if (e.guardOf === undefined) return null;
  const s = ctx.state.entities[e.guardOf];
  return s && (s.kind !== 'unit' || escortTarget(ctx, s)) && s !== e && s.side === e.side && s.hp > 0 ? s : null;
}

function sees(ctx: SimContext, o: Entity, t: Entity): boolean {
  if (o.buildRemaining > 0) return false;
  return entityDist(o, t) <= entityStat(ctx, o, 'detectionRange') &&
    effectiveStealth(ctx, t) <= entityStat(ctx, o, 'detectionAccuracy');
}

/** Combat hook: e guards a structure that sees t. */
export function guardSees(ctx: SimContext, e: Entity, t: Entity): boolean {
  if (e.guardOf === undefined) return false;
  const s = guarded(ctx, e);
  return !!s && sees(ctx, s, t);
}

interface GuardWeapon { range: number; min: number; layers: Entity['layer'][] }

function guardWeapons(ctx: SimContext, e: Entity): GuardWeapon[] {
  if (!canShoot(ctx, e)) return [];
  return e.weapons.map((w) => ({
    range: weaponStat(ctx, e, w.weaponId, 'range'),
    min: ctx.defs.weapons.get(w.weaponId)?.minRange ?? 0,
    layers: weaponTargets(ctx, e, w.weaponId),
  }));
}

/** Enemy unit to chase: seen by the structure or the guard, reachable within the leash; nearest to the structure. */
function guardTarget(ctx: SimContext, spatial: SpatialHash, e: Entity, s: Entity, ws: GuardWeapon[], reach: number): Entity | null {
  const half = s.tile ? Math.hypot(s.tile.w, s.tile.h) / 2 : 0;
  let best: Entity | null = null, bd = Infinity;
  for (const t of spatial.queryRadius(s.x, s.y, reach + half)) {
    if (t.kind !== 'unit' || t.side === e.side || t.hp <= 0 || ctx.state.entities[t.id] !== t) continue;
    if (!ws.some((w) => w.layers.includes(t.layer))) continue;
    const d = entityDist(s, t);
    if (d > reach + EPS || d >= bd) continue;
    if (!sees(ctx, s, t) && !sees(ctx, e, t)) continue;
    best = t; bd = d;
  }
  return best;
}

/** Moves e toward `to` without stepping beyond the leash (a step that leaves it is undone). Returns path done. */
function guardMove(ctx: SimContext, e: Entity, to: Vec2, goalId: EntityId, s: Entity, leash: number): boolean {
  const st = ctx.state;
  if (e.goalId !== goalId || e.pathVersion !== ctx.grid.version || st.time >= (e.repathAt ?? 0) - EPS) {
    e.path = computePath(ctx, e, to) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = goalId;
    e.repathAt = st.time + GUARD_REPATH;
  }
  if (!e.path) return true;
  const prev = { x: e.x, y: e.y, i: e.pathIndex, fuel: e.fuel, angle: e.angle };
  const done = moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  const d = distTo(e.x, e.y, s);
  if (d > leash + EPS && d > distTo(prev.x, prev.y, s)) {
    e.x = prev.x; e.y = prev.y; e.pathIndex = prev.i; e.angle = prev.angle;
    if (prev.fuel !== undefined) e.fuel = prev.fuel;
    return false;
  }
  return done;
}

function guardRepair(ctx: SimContext, e: Entity, s: Entity): void {
  const rate = ctx.world.rules.guards.repairRate;
  if (rate <= 0 || s.buildRemaining > 0 || !entityAbilities(ctx, e).includes('repair') || distTo(e.x, e.y, s) > GUARD_POST + EPS) return;
  const max = entityStat(ctx, s, 'hp');
  let hp = Math.min(max - s.hp, rate * max * ctx.dt);
  if (hp <= EPS) return;
  const cost = ctx.world.rules.repair.costPerHp;
  const side = ctx.state.sides[e.side];
  if (cost > 0) hp = Math.min(hp, Math.max(0, side.money) / cost);
  if (hp <= EPS) return;
  s.hp += hp;
  side.money -= hp * cost;
}

/**
 * Guard behavior (movement.updateUnits). Returns false (and drops guardOf) when the structure is gone:
 * the unit goes back to its own behavior.
 */
export function updateGuard(ctx: SimContext, spatial: SpatialHash, e: Entity): boolean {
  const s = guarded(ctx, e);
  if (!s) {
    delete e.guardOf;
    // 21a (RTS): the guarded structure / escorted unit is gone — hold here (a system hold) instead of marching off alone
    if (rtsRules(ctx.world.rules) && e.state !== 'retreating' && e.state !== 'rearming') { holdHere(e, true); return true; }
    e.state = 'moving';
    clearNav(e);
    return false;
  }
  const ws = guardWeapons(ctx, e);
  let wr = 0;
  for (const w of ws) wr = Math.max(wr, w.range);
  const escort = s.kind === 'unit';
  const leash = escort ? ESCORT_LEASH : Math.max(GUARD_POST, entityStat(ctx, s, 'detectionRange') - wr);
  const t = ws.length ? guardTarget(ctx, spatial, e, s, ws, leash + wr) : null;
  if (t) {
    const d = entityDist(e, t);
    if (ws.some((w) => d <= w.range && d >= w.min && w.layers.includes(t.layer))) e.state = 'engaging';
    else {
      e.state = 'moving';
      guardMove(ctx, e, { x: t.x, y: t.y }, t.id, s, leash);
    }
  } else if (distTo(e.x, e.y, s) <= GUARD_POST + EPS) {
    if (e.state !== 'idle') clearNav(e);
    e.state = 'idle';
  } else {
    e.state = 'moving';
    if (guardMove(ctx, e, { x: s.x, y: s.y }, s.id, s, Infinity)) e.state = 'idle';
  }
  if (!escort) guardRepair(ctx, e, s);
  return true;
}

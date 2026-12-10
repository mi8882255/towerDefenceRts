/**
 * Phase 9c: pure helpers for unit orders, multi-selection and structure status in the UI
 * (no DOM). Used by hud-orders.ts (panels), game.ts (selection) and the renderer (markers);
 * unit-tested in tests/ui-orders.test.ts.
 */
import type { Side, UnitAbility, UnitDef, UpgradeDef } from '../core/schema';
import type { AmbushTrigger, Command, DefIndex, Entity, EntityId, GameState, SimContext } from '../core/types';
import { effectiveStealth, entityAbilities, entityStat, hasAbility, weaponStat } from '../core/stats';
import { bombardReach, hasIndirect, pointSight } from '../core/combat';
import { moneyRepairActive } from '../core/upkeep';
import { locName, t } from '../i18n';

/** An own living unit that can take orders (not supply / engineer). */
export function isOrderable(defs: DefIndex, e: Entity | undefined, side: Side | null): e is Entity {
  if (!e || !side || e.kind !== 'unit' || e.side !== side || e.hp <= 0) return false;
  const b = defs.units.get(e.defId)?.behavior;
  return !!b && b !== 'supply' && b !== 'engineer';
}

export interface Rect { x0: number; y0: number; x1: number; y1: number }

/** Orderable units of `side` whose centre lies in the world-space rect (any corner order), by id. */
export function unitsInRect(state: GameState, defs: DefIndex, side: Side | null, r: Rect): EntityId[] {
  const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1);
  const y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
  const out: EntityId[] = [];
  for (const k in state.entities) {
    const e = state.entities[k];
    if (!isOrderable(defs, e, side)) continue;
    if (e.x >= x0 && e.x <= x1 && e.y >= y0 && e.y <= y1) out.push(e.id);
  }
  return out.sort((a, b) => a - b);
}

/** Shift-click: toggles `id` in the selection (keeps order, new ids appended). */
export function toggleInSelection(sel: readonly EntityId[], id: EntityId): EntityId[] {
  return sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
}

/** Living entities of the selection that still exist. */
export function liveSelection(state: GameState, sel: readonly EntityId[]): EntityId[] {
  return sel.filter((id) => { const e = state.entities[id]; return !!e && (e.hp > 0 || !!e.planned); }); // 14d: a plan has hp 0 but is selectable
}

/** Selected units grouped by def, in order of first appearance. */
export function countByDef(state: GameState, ids: readonly EntityId[]): { defId: string; ids: EntityId[] }[] {
  const m = new Map<string, EntityId[]>();
  for (const id of ids) {
    const e = state.entities[id];
    if (!e) continue;
    let l = m.get(e.defId);
    if (!l) m.set(e.defId, l = []);
    l.push(id);
  }
  return [...m].map(([defId, l]) => ({ defId, ids: l }));
}

/** What a group of selected units can do. */
export interface GroupCaps {
  units: Entity[];
  /** slowest effective speed (with research), tiles/s */
  slowest: number;
  /** units that can take entrench / ambush now (ability, ground, not retreating) */
  canDig: Entity[];
  /** units with the camouflage ability (hide while dug in on an ambush) */
  canCamo: Entity[];
  /** abilities missing for everyone (for the tooltip) */
  anyEntrenchAbility: boolean;
  guards: Entity[];
  ordered: Entity[];
}

export function canDigIn(ctx: SimContext, e: Entity): boolean {
  if (e.layer === 'air' || ctx.defs.units.get(e.defId)?.movement === 'air') return false;
  if (e.state === 'retreating' || e.state === 'rearming') return false;
  return entityAbilities(ctx, e).includes('entrench');
}

export function groupCaps(ctx: SimContext, ids: readonly EntityId[], side: Side | null): GroupCaps {
  const units = ids.map((id) => ctx.state.entities[id]).filter((e): e is Entity => isOrderable(ctx.defs, e, side));
  let slowest = Infinity;
  for (const e of units) slowest = Math.min(slowest, entityStat(ctx, e, 'speed'));
  return {
    units,
    slowest: Number.isFinite(slowest) ? slowest : 0,
    canDig: units.filter((e) => canDigIn(ctx, e)),
    canCamo: units.filter((e) => entityAbilities(ctx, e).includes('camouflage') && e.layer !== 'air'),
    anyEntrenchAbility: units.some((e) => entityAbilities(ctx, e).includes('entrench')),
    guards: units.filter((e) => e.guardOf !== undefined),
    ordered: units.filter((e) => !!e.order),
  };
}

/** Global upgrades that grant `ability` to unit def `defId` (grantAbility, appliesTo unit/any). */
export function abilityGrants(defs: DefIndex, defId: string, ability: UnitAbility): string[] {
  const out: string[] = [];
  for (const [id, up] of defs.upgrades) {
    if (up.scope !== 'global') continue;
    const a = up.appliesTo;
    if (a.kind !== 'any' && a.kind !== 'unit') continue;
    if (a.ids.length && !a.ids.includes(defId)) continue;
    if (up.effects.some((f) => f.type === 'grantAbility' && f.ability === ability)) out.push(id);
  }
  return out;
}

/** Where the unit would dig in for an order at (x, y): clamped to entrenchRadius from it. Obsolete since 13d (units travel to the point); kept for old callers. */
export function clampedSpot(e: { x: number; y: number }, x: number, y: number, radius: number): { x: number; y: number } {
  const dx = x - e.x, dy = y - e.y;
  const d = Math.hypot(dx, dy);
  if (d <= radius || d === 0) return { x, y };
  return { x: e.x + (dx / d) * radius, y: e.y + (dy / d) * radius };
}

export type OrderPhase = 'moving' | 'digging' | 'dug';

/** Machine-readable order state of a unit (the HUD localises it, the renderer draws markers). */
export interface UnitOrderStatus {
  order: null | {
    type: 'entrench' | 'ambush';
    phase: OrderPhase;
    /** seconds left digging */
    digLeft: number;
    /** ambush: sprung (firing freely) */
    sprung: boolean;
    /** ambush: hidden right now (camouflage active) */
    camouflaged: boolean;
    /** ambush: has the ability, i.e. will hide once dug in */
    canCamo: boolean;
    revealed: boolean;
  };
  guardOf: EntityId | null;
  speedLimit: number | null;
  /** phase 12 movement orders (move / attack-move / hold / resupply); null = none */
  motion: MotionStatus | null;
  /** phase 12: logistics wants to serve it but every route is blocked by danger */
  supplyBlocked: boolean;
}

export interface MotionStatus {
  kind: 'move' | 'attackMove' | 'hold' | 'resupply';
  /** move: reached the point and now holds it */
  arrived: boolean;
  x: number;
  y: number;
}

/** Phase 12 movement order state of a unit (resupply = retreating / rearming by order), or null. */
export function motionStatus(e: Entity): MotionStatus | null {
  if (e.retreatReason === 'order' && (e.state === 'retreating' || e.state === 'rearming')) {
    return { kind: 'resupply', arrived: false, x: e.x, y: e.y };
  }
  const o = e.order;
  if (o?.type === 'move') return { kind: o.attack ? 'attackMove' : 'move', arrived: o.arrived, x: o.x, y: o.y };
  if (o?.type === 'hold') return { kind: 'hold', arrived: true, x: o.x, y: o.y };
  return null;
}

export function unitOrderStatus(ctx: SimContext, e: Entity): UnitOrderStatus {
  const o = e.order?.type === 'entrench' || e.order?.type === 'ambush' ? e.order : undefined;
  let order: UnitOrderStatus['order'] = null;
  if (o) {
    const phase: OrderPhase = o.dug ? 'dug' : e.state === 'idle' ? 'digging' : 'moving';
    const canCamo = entityAbilities(ctx, e).includes('camouflage');
    const camouflaged = o.type === 'ambush' && effectiveStealth(ctx, e) > entityStat(ctx, e, 'stealth') + 1e-9;
    order = {
      type: o.type, phase, digLeft: o.digLeft,
      sprung: o.type === 'ambush' && o.sprung,
      camouflaged, canCamo,
      revealed: (e.revealed ?? 0) > 0,
    };
  }
  return { order, guardOf: e.guardOf ?? null, speedLimit: e.speedLimit ?? null, motion: motionStatus(e), supplyBlocked: !!e.supplyBlocked };
}

/** Own units guarding structure `id`, by id. */
export function guardsOf(state: GameState, id: EntityId): Entity[] {
  const out: Entity[] = [];
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind === 'unit' && e.guardOf === id && e.hp > 0) out.push(e);
  }
  return out.sort((a, b) => a.id - b.id);
}

/** Unit defs a structure can request as guards (fighters, not supply / engineer), world order. */
export function guardCandidates(units: readonly UnitDef[]): UnitDef[] {
  return units.filter((u) => u.behavior !== 'supply' && u.behavior !== 'engineer');
}

/**
 * spawnUnit command requesting a guard of `unit` for structure `guardId`: units with
 * requiresBuilding launch from the own completed launch building nearest to the structure
 * (the structure itself when it is one); others from `spawnId` (the HUD's spawn choice).
 * Returns a reason key instead when it cannot be sent.
 */
export function guardSpawnCommand(
  state: GameState, side: Side, unit: UnitDef, guardId: EntityId, spawnId: string | undefined,
): Command | { error: 'needsBuilding' | 'noSpawn' } {
  if (unit.requiresBuilding) {
    const target = state.entities[guardId];
    let best: Entity | null = null, bestD = Infinity;
    for (const k in state.entities) {
      const b = state.entities[k];
      if (b.side !== side || b.kind !== 'building' || b.defId !== unit.requiresBuilding || b.buildRemaining > 0 || b.hp <= 0) continue;
      const d = target ? Math.hypot(b.x - target.x, b.y - target.y) : 0;
      if (d < bestD || (d === bestD && best && b.id < best.id)) { best = b; bestD = d; }
    }
    if (!best) return { error: 'needsBuilding' };
    return { type: 'spawnUnit', side, unitId: unit.id, fromId: best.id, guardId };
  }
  if (!spawnId) return { error: 'noSpawn' };
  return { type: 'spawnUnit', side, unitId: unit.id, spawnId, guardId };
}

export type RepairStatus =
  | { kind: 'repairing' }
  /** waiting out rules.repair.delay after the last damage, s left */
  | { kind: 'waiting'; s: number }
  /** the side cannot pay for a full tick of repair */
  | { kind: 'noMoney' };

/** Money repair status of a completed damaged structure (rules.repair, core/upkeep.ts); null = not repairing / whole. */
export function repairStatus(ctx: SimContext, e: Entity): RepairStatus | null {
  if (e.kind === 'unit' || e.hp <= 0 || e.buildRemaining > 0) return null;
  if (!moneyRepairActive(ctx)) return null;
  const maxHp = entityStat(ctx, e, 'hp');
  if (maxHp - e.hp <= 1e-6) return null;
  const r = ctx.world.rules.repair;
  if (e.lastDamagedAt !== undefined) {
    const left = e.lastDamagedAt + r.delay - ctx.state.time;
    if (left > 1e-9) return { kind: 'waiting', s: left };
  }
  const perTick = (r.rate * maxHp / ctx.world.rules.tickRate) * r.costPerHp;
  if (r.costPerHp > 0 && ctx.state.sides[e.side].money < perTick - 1e-9) return { kind: 'noMoney' };
  return { kind: 'repairing' };
}

/** Speed slider bounds for a group: 0.1 … slowest max (at least a little above the minimum). */
export function speedRange(slowest: number): { min: number; max: number; step: number } {
  const max = Math.max(0.1, Math.round(slowest * 100) / 100);
  return { min: Math.min(0.1, max), max, step: max > 2 ? 0.1 : 0.05 };
}

/** Map-click mode of the orders panel (game.ts handles the click). */
export type OrderPick =
  | { type: 'entrench' }
  | { type: 'ambush'; trigger: AmbushTrigger }
  | { type: 'guard' }
  /** phase 12: click a point — move there / attack-move there */
  | { type: 'move' }
  | { type: 'attackMove' }
  /** phase 13: click a visible enemy — attack it / click an own unfinished site — builders join its crew */
  | { type: 'attack' }
  | { type: 'construct' }
  /** phase 15c: indirect fire — click a point to bombard / click a centre (then the radius) of a watch zone */
  | { type: 'bombard' }
  | { type: 'watch'; center?: { x: number; y: number } };

/** Ambush trigger being edited in the panel (kept across panel rebuilds). */
export interface AmbushDraft {
  open: boolean;
  armorClasses: string[];
  unitIds: string[];
  minCount: number;
}

export function draftTrigger(d: AmbushDraft): AmbushTrigger {
  const out: AmbushTrigger = { minCount: Math.max(1, Math.floor(d.minCount) || 1) };
  if (d.armorClasses.length) out.armorClasses = [...d.armorClasses];
  if (d.unitIds.length) out.unitIds = [...d.unitIds];
  return out;
}

// ------------------------------------------------------------------ phase 12e: move orders, queue, lab

/** orderUnits move command to a map point (clamped inside the map); attack = attack-move. */
export function moveCommand(side: Side, ids: readonly EntityId[], x: number, y: number, attack: boolean, mapW: number, mapH: number): Command {
  const cx = Math.min(mapW - 0.01, Math.max(0, x)), cy = Math.min(mapH - 0.01, Math.max(0, y));
  return { type: 'orderUnits', side, ids: [...ids], order: { type: 'move', x: cx, y: cy, attack } };
}

/**
 * Commands for a move order of `ids`. Units still in one matchSpeed group (13d: speedGroup) get matchSpeed
 * again in the same tick right before the move, otherwise the move would release their speed limit and the
 * group would string out (the AI does the same).
 */
export function moveCommands(state: GameState, side: Side, ids: readonly EntityId[], x: number, y: number, attack: boolean, mapW: number, mapH: number): Command[] {
  const groups = new Map<number, EntityId[]>();
  for (const id of ids) {
    const g = state.entities[id]?.speedGroup;
    if (!g || state.entities[id].speedLimit === undefined) continue;
    let l = groups.get(g.id);
    if (!l) groups.set(g.id, l = []);
    l.push(id);
  }
  const out: Command[] = [...groups.values()].map((l) => ({ type: 'orderUnits', side, ids: l, order: { type: 'matchSpeed' } }) as Command);
  out.push(moveCommand(side, ids, x, y, attack, mapW, mapH));
  return out;
}

/** The world has labs and the side has no completed one: global research is not possible (core: 'requires a lab'). */
export function needsLab(state: GameState, defs: DefIndex, worldBuildings: readonly { kind: string }[], side: Side): boolean {
  if (!worldBuildings.some((b) => b.kind === 'lab')) return false;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.side === side && e.kind === 'building' && e.buildRemaining <= 0 && defs.buildings.get(e.defId)?.kind === 'lab') return false;
  }
  return true;
}

export interface QueueItem {
  index: number;
  /** localised name (with the target upgrade / unit) */
  name: string;
  cost: number;
  color: string;
  /** short type tag: build / research / unit / upgrade */
  kind: 'build' | 'research' | 'unit' | 'upgrade';
}

/** The side's waiting commands as display items (names, costs, colours). */
export function queueItems(defs: DefIndex, queue: readonly Command[] | undefined): QueueItem[] {
  const out: QueueItem[] = [];
  (queue ?? []).forEach((c, index) => {
    if (c.type === 'build') {
      const d = defs.towers.get(c.defId) ?? defs.buildings.get(c.defId);
      out.push({ index, name: d ? locName(d) : c.defId, cost: d?.cost ?? 0, color: d?.color ?? '#999', kind: 'build' });
    } else if (c.type === 'research') {
      const u = defs.upgrades.get(c.upgradeId);
      out.push({ index, name: u ? locName(u) : c.upgradeId, cost: u?.cost ?? 0, color: '#6fb3ff', kind: 'research' });
    } else if (c.type === 'spawnUnit') {
      const u = defs.units.get(c.unitId);
      out.push({ index, name: u ? locName(u) : c.unitId, cost: u?.cost ?? 0, color: u?.color ?? '#999', kind: 'unit' });
    } else if (c.type === 'upgradeEntity') {
      const u = defs.upgrades.get(c.upgradeId);
      out.push({ index, name: u ? locName(u) : c.upgradeId, cost: u?.cost ?? 0, color: '#e8d27a', kind: 'upgrade' });
    }
  });
  return out;
}

// ------------------------------------------------------------------ phase 15c: artillery

/** Own living completed units / towers of the selection with an indirect weapon (units must be orderable). */
export function artilleryOf(ctx: SimContext, side: Side | null, sel: readonly EntityId[]): Entity[] {
  if (!side) return [];
  const out: Entity[] = [];
  for (const id of sel) {
    const e = ctx.state.entities[id];
    if (!e || e.side !== side || e.hp <= 0 || e.buildRemaining > 0 || e.planned) continue;
    if (e.kind === 'building') continue;
    if (e.kind === 'unit' && !isOrderable(ctx.defs, e, side)) continue;
    if (hasIndirect(ctx, e)) out.push(e);
  }
  return out;
}

/** Fire range ring of an indirect gun: the weapon with the longest range, [minRange, range] tiles. */
export function gunRange(ctx: SimContext, e: Entity): { minRange: number; range: number } | null {
  let best: { minRange: number; range: number } | null = null;
  for (const ws of e.weapons) {
    const w = ctx.defs.weapons.get(ws.weaponId);
    if (!w?.indirect) continue;
    const range = weaponStat(ctx, e, ws.weaponId, 'range');
    if (!best || range > best.range) best = { minRange: w.minRange, range };
  }
  return best;
}

export interface BombardInfo {
  /** guns that can fire at the point (in [minRange, range], seen or blindFire) */
  firing: number;
  /** guns whose range covers the point */
  inRange: number;
  /** nobody of the side sees the point */
  blind: boolean;
  /** some gun lacks blindFire for a blind point */
  noBlindFire: boolean;
  /** largest shell scatter radius at the point over the guns that can fire (0 = none) */
  scatter: number;
  /** dominant sight kind at the point for the first gun */
  sight: 'own' | 'spotter' | 'blind';
}

/** What bombarding (x, y) would do for these guns: how many can fire, shell scatter radius there. */
export function bombardInfo(ctx: SimContext, guns: readonly Entity[], x: number, y: number): BombardInfo {
  const art = ctx.world.rules.artillery;
  const info: BombardInfo = { firing: 0, inRange: 0, blind: false, noBlindFire: false, scatter: 0, sight: 'own' };
  guns.forEach((e, i) => {
    const sight = pointSight(ctx, e, x, y);
    if (i === 0) info.sight = sight;
    if (sight === 'blind') info.blind = true;
    if (!bombardReach(ctx, e, x, y)) return;
    info.inRange++;
    const ok = sight !== 'blind' || hasAbility(ctx, e, 'blindFire');
    if (!ok) { info.noBlindFire = true; return; }
    info.firing++;
    const mul = sight === 'own' ? art.ownSightScatterMul : sight === 'spotter' ? art.spotterScatterMul : art.blindScatterMul;
    for (const ws of e.weapons) {
      if (ctx.defs.weapons.get(ws.weaponId)?.indirect) info.scatter = Math.max(info.scatter, weaponStat(ctx, e, ws.weaponId, 'scatter') * mul);
    }
  });
  return info;
}

/** Radius of a watch zone drawn from `c` to the cursor `p`: at least 1 tile, at most rules.artillery.maxWatchRadius. */
export function watchRadius(c: { x: number; y: number }, p: { x: number; y: number }, max: number): number {
  return Math.min(max, Math.max(Math.min(1, max), Math.hypot(p.x - c.x, p.y - c.y)));
}

/** Commands for bombard / watch of `guns` (units get orderUnits, towers setFireTarget); watchR = null → bombard the point. */
export function fireCommands(side: Side, guns: readonly Entity[], x: number, y: number, watchR: number | null): Command[] {
  const out: Command[] = [];
  const unitIds = guns.filter((e) => e.kind === 'unit').map((e) => e.id);
  if (unitIds.length) out.push({ type: 'orderUnits', side, ids: unitIds, order: watchR === null ? { type: 'bombard', x, y } : { type: 'watch', x, y, radius: watchR } });
  for (const e of guns) {
    if (e.kind === 'unit') continue;
    out.push({ type: 'setFireTarget', side, entityId: e.id, point: { x, y }, ...(watchR === null ? {} : { watchRadius: watchR }) });
  }
  return out;
}

/** Phase 15c: artillery-related effects of an upgrade as tooltip lines (blind fire, scatter, range), '' if none. */
export function artilleryEffectNote(u: Pick<UpgradeDef, 'effects'>): string {
  const lines: string[] = [];
  for (const f of u.effects) {
    if (f.type === 'grantAbility' && f.ability === 'blindFire') lines.push(t('art.fx.blindFire'));
    else if (f.type === 'stat' && f.stat === 'scatter') {
      lines.push(f.op === 'mul' ? t('art.fx.scatterMul', { v: Math.round(f.value * 100) / 100, pct: Math.round((1 - f.value) * 100) }) : t('art.fx.scatterAdd', { v: f.value }));
    }
  }
  return lines.join('\n');
}

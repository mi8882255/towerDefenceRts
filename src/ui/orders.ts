/**
 * Phase 9c: pure helpers for unit orders, multi-selection and structure status in the UI
 * (no DOM). Used by hud-orders.ts (panels), game.ts (selection) and the renderer (markers);
 * unit-tested in tests/ui-orders.test.ts.
 */
import type { Side, UnitAbility, UnitDef } from '../core/schema';
import type { AmbushTrigger, Command, DefIndex, Entity, EntityId, GameState, SimContext } from '../core/types';
import { effectiveStealth, entityAbilities, entityStat } from '../core/stats';
import { moneyRepairActive } from '../core/upkeep';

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
  return sel.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0; });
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

/** Where the unit would dig in for an order at (x, y): clamped to entrenchRadius from it (as the core does). */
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
}

export function unitOrderStatus(ctx: SimContext, e: Entity): UnitOrderStatus {
  // Phase 12 move / hold orders are not shown here yet (12e).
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
  return { order, guardOf: e.guardOf ?? null, speedLimit: e.speedLimit ?? null };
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
  | { type: 'guard' };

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

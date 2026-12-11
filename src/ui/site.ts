/**
 * Phase 13e: pure helpers (no DOM) for construction sites (crews, materials, stalls), unit production
 * (rules.production) and camouflaged structures. Used by hud.ts / hud-orders.ts / renderer.ts / game.ts;
 * unit-tested in tests/ui-13e.test.ts.
 */
import type { Side, UnitDef } from '../core/schema';
import type { DefIndex, Entity, EntityId, GameState, ProductionItem, SimContext } from '../core/types';
import { camoHidden, entityAbilities, entityStat } from '../core/stats';
import { detected } from '../core/orders';
import { planWaits, type PlanWait } from '../core/construction';
import { ownPlanAt, planCount } from '../core/economy';
import { DEPOT_REQUEST_FILL, depotShares } from '../core/logistics';

export interface SiteInfo {
  /** 0..1 built */
  progress: number;
  /** crews on: builders standing at the site / assigned to it / needed for the full speed */
  present: number;
  assigned: number;
  crew: number;
  crewsOn: boolean;
  /** materials rule on: stock at the site and still needed for the rest of the build (0 = not gated) */
  matHave: number;
  matNeed: number;
  stalled: 'materials' | 'engineer' | null;
}

/** Builders working at site `id` (assigned via buildingAt), by id. */
export function crewMembers(state: GameState, id: EntityId): Entity[] {
  const out: Entity[] = [];
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind === 'unit' && e.hp > 0 && e.buildingAt === id) out.push(e);
  }
  return out.sort((a, b) => a.id - b.id);
}

/** Status of an unfinished structure of the stat context's world, or null when it is complete / not a structure. */
export function siteInfo(ctx: SimContext, e: Entity): SiteInfo | null {
  if (e.kind === 'unit' || e.hp <= 0 || e.buildRemaining <= 0) return null;
  const d = e.kind === 'tower' ? ctx.defs.towers.get(e.defId) : ctx.defs.buildings.get(e.defId);
  if (!d) return null;
  const c = ctx.world.rules.construction;
  const crew = crewMembers(ctx.state, e.id);
  const left = d.buildTime > 0 ? Math.min(1, e.buildRemaining / d.buildTime) : 1;
  const matOn = c.materials && !!c.materialsAmmoType && d.materials > 0;
  return {
    progress: 1 - left,
    present: crew.filter((u) => u.state === 'building').length,
    assigned: crew.length,
    crew: d.crew,
    crewsOn: c.crews.enabled,
    matHave: matOn ? Math.floor(e.materials ?? 0) : 0,
    matNeed: matOn ? Math.ceil(d.materials * left) : 0,
    stalled: e.stalled ?? null,
  };
}

/** Own unfinished site under (x, y) (tile coordinates), for the construct order. */
export function siteAt(state: GameState, defs: DefIndex, side: Side | null, x: number, y: number): Entity | null {
  if (!side) return null;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind === 'unit' || e.side !== side || (e.hp <= 0 && !e.planned) || e.buildRemaining <= 0 || !e.tile) continue;
    if (x >= e.tile.x && x < e.tile.x + e.tile.w && y >= e.tile.y && y < e.tile.y + e.tile.h) return e;
  }
  return null;
}

/** Selected units that can join a crew (own, alive, `build` ability). */
export function builderIds(ctx: SimContext, side: Side | null, ids: readonly EntityId[]): EntityId[] {
  if (!side) return [];
  return ids.filter((id) => {
    const e = ctx.state.entities[id];
    return !!e && e.kind === 'unit' && e.side === side && e.hp > 0 && entityAbilities(ctx, e).includes('build');
  });
}

// ------------------------------------------------------------------ production

export interface ProdEntry {
  /** index in SideState.production (for cancelProduction) */
  index: number;
  item: ProductionItem;
  unit: UnitDef | undefined;
  /** 0..1 made (first item of a site) */
  progress: number;
  /** false = waits behind another item of the same site */
  active: boolean;
}

/** Side's production items with progress; `active` = the first `productionSlots` items of each site. */
export function productionEntries(state: GameState, defs: DefIndex, side: Side): ProdEntry[] {
  const list = state.sides[side]?.production ?? [];
  const seen = new Map<string, number>();
  const slotsOf = new Map<string, number>();
  const slots = (site: string): number => {
    let n = slotsOf.get(site);
    if (n === undefined) {
      const ent = state.entities[Number(site)];
      n = Math.max(1, (ent && defs.buildings.get(ent.defId)?.productionSlots) || 1);
      slotsOf.set(site, n);
    }
    return n;
  };
  return list.map((item, index) => {
    const unit = defs.units.get(item.unitId);
    const k = seen.get(item.site) ?? 0;
    const active = k < slots(item.site); // phase 17: productionSlots items of a site run in parallel
    seen.set(item.site, k + 1);
    const total = unit?.produceTime ?? 0;
    return { index, item, unit, active, progress: total > 0 ? Math.max(0, Math.min(1, 1 - item.left / total)) : 0 };
  });
}

/** Entries launching from structure `id`. */
export function productionAt(entries: readonly ProdEntry[], id: EntityId): ProdEntry[] {
  return entries.filter((p) => p.item.site === String(id));
}

/** Production is paid and timed (rules.production on and the unit takes time). */
export function showsProduceTime(rulesOn: boolean, u: UnitDef): boolean {
  return rulesOn && u.produceTime > 0;
}

// ------------------------------------------------------------------ camouflage

/**
 * Structure `e` is a camouflaged enemy position the viewer cannot see (not revealed, no own detector near),
 * for the no-fog render / pick path. Fog mode already filters through core/visibility.
 */
export function hiddenFromViewer(ctx: SimContext, viewer: Side | null, e: Entity): boolean {
  if (!viewer || e.side === viewer || e.kind === 'unit') return false;
  return camoHidden(ctx, e) && !detected(ctx, viewer, e);
}

/** Own structure that is camouflaged (drawn semi-transparent with a badge). */
export function ownCamo(ctx: SimContext, viewer: Side | null, e: Entity): boolean {
  if (e.kind === 'unit' || (viewer !== null && e.side !== viewer)) return false;
  const d = e.kind === 'tower' ? ctx.defs.towers.get(e.defId) : ctx.defs.buildings.get(e.defId);
  return d?.camouflage === true;
}

// ------------------------------------------------------------------ plans (14d)

export interface PlanInfo {
  /** what the plan still waits for (empty = starts next tick) */
  waits: PlanWait[];
  /** full refund on cancel */
  refund: number;
}

/** Status of an own construction plan (rules.construction.plans), or null for anything else. */
export function planInfo(ctx: SimContext, e: Entity): PlanInfo | null {
  if (!e.planned || e.kind === 'unit') return null;
  const d = e.kind === 'tower' ? ctx.defs.towers.get(e.defId) : ctx.defs.buildings.get(e.defId);
  return { waits: planWaits(ctx, e), refund: d?.cost ?? 0 };
}

/** n plans of the side / the limit; null when plans are off. */
export function planQuota(ctx: SimContext, side: Side | null): { n: number; max: number } | null {
  const p = ctx.world.rules.construction.plans;
  if (!side || !p.enabled) return null;
  return { n: planCount(ctx, side), max: p.maxPlans };
}

/** Why a build preview at (x, y) must be refused because of plans: an own plan underneath, or the plan limit. */
export function planBlock(ctx: SimContext, side: Side | null, x: number, y: number, w: number, h: number): 'overlap' | 'limit' | null {
  const q = planQuota(ctx, side);
  if (!q || !side) return null;
  if (ownPlanAt(ctx, side, x, y, w, h)) return 'overlap';
  return q.n >= q.max ? 'limit' : null;
}

// ------------------------------------------------------------------ depots (14d)

export interface DepotRow {
  type: string;
  stock: number;
  /** its share of the storage (storage / used types); 0 when the type is not used nearby */
  share: number;
  used: boolean;
  /** below the request threshold: the depot asks for a delivery */
  requesting: boolean;
  /** at / above the share */
  filled: boolean;
}

export interface DepotInfo {
  capacity: number;
  total: number;
  rows: DepotRow[];
  requesting: boolean;
}

/** Stock per type with the 14a.2 share / request state of a finished depot, or null when `e` is not one. */
export function depotInfo(ctx: SimContext, e: Entity): DepotInfo | null {
  if (e.kind !== 'building' || e.planned || e.buildRemaining > 0 || e.hp <= 0) return null;
  if (ctx.defs.buildings.get(e.defId)?.kind !== 'depot') return null;
  const capacity = Math.floor(entityStat(ctx, e, 'storage'));
  const shares = depotShares(ctx, e); // 18a: shares by nearby demand, not an even split
  const used = Object.keys(shares).filter((k) => shares[k] > 0);
  const types = new Set<string>([...used, ...Object.keys(e.ammo).filter((k) => (e.ammo[k] ?? 0) > 0)]);
  const rows: DepotRow[] = [...types].sort().map((type) => {
    const stock = e.ammo[type] ?? 0;
    const isUsed = used.includes(type);
    const share = shares[type] ?? 0;
    return {
      type, stock, share: isUsed ? share : 0, used: isUsed,
      requesting: isUsed && stock < DEPOT_REQUEST_FILL * (e.stockTarget ?? 1) * share - 1e-6,
      filled: isUsed && stock >= share - 1e-6,
    };
  });
  const total = Object.values(e.ammo).reduce((a, b) => a + b, 0);
  return { capacity, total, rows, requesting: rows.some((r) => r.requesting) };
}

// ------------------------------------------------------------------ trucks (14d)

/** Supply truck unit defs that can be bought at a factory (spawnUnit fromId factory). */
export function truckUnits(units: readonly UnitDef[]): UnitDef[] {
  return units.filter((u) => u.behavior === 'supply' && !u.requiresBuilding);
}

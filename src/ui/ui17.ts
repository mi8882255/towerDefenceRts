/** Phase 17c: pure UI helpers (timed upgrades, extra trucks, stock target, control groups, big-map camera). No DOM. */
import type { BuildingDef, UnitDef, UpgradeDef } from '../core/schema';
import type { Entity, EntityId, GameState } from '../core/types';

// ------------------------------------------------------------------ upgrades

/** Required upgrade ids (global researched or already on the entity) that are still missing. */
export function missingRequires(u: Pick<UpgradeDef, 'requires'>, researched: readonly string[], own: readonly string[] = []): string[] {
  return u.requires.filter((q) => !researched.includes(q) && !own.includes(q));
}

/** 0..1 progress of the entity's running timed upgrade (1 when instant / none). */
export function upgradeProgress(u: Pick<UpgradeDef, 'upgradeTime'> | undefined, up: NonNullable<Entity['upgrading']>): number {
  const total = u?.upgradeTime ?? 0;
  return total > 0 ? Math.max(0, Math.min(1, 1 - up.remaining / total)) : 0;
}

export interface UpgradeFacts { time: number; materials: number; timed: boolean }
export function upgradeFacts(u: Pick<UpgradeDef, 'upgradeTime' | 'materials'>): UpgradeFacts {
  const time = u.upgradeTime ?? 0, materials = u.materials ?? 0;
  return { time, materials, timed: time > 0 || materials > 0 };
}

// ------------------------------------------------------------------ trucks

/** Alive trucks whose home is building `id`. */
export function trucksOwned(state: GameState, id: EntityId): number {
  let n = 0;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind === 'unit' && e.homeId === id && e.hp > 0) n++;
  }
  return n;
}

export interface ExtraTrucks { show: boolean; extra: number; max: number; cost: number; full: boolean; target: number }
/** addTruck availability for a completed own building. */
export function extraTrucks(b: BuildingDef | undefined, e: Entity, truck: UnitDef | undefined): ExtraTrucks {
  const max = b?.maxExtraTrucks ?? 0;
  const extra = e.extraTrucks ?? 0;
  return {
    show: !!b && !!b.truckUnit && max > 0 && e.buildRemaining <= 0 && !e.planned,
    extra, max, cost: truck?.cost ?? 0, full: extra >= max, target: (b?.truckCount ?? 0) + extra,
  };
}

// ------------------------------------------------------------------ depot stock target

export const STOCK_PRESETS = [0, 0.25, 0.5, 0.75, 1] as const;
export function stockTargetOf(e: Pick<Entity, 'stockTarget'>): number {
  return e.stockTarget ?? 1; // core 17a: fraction of the normal fill (storage split among used types); 1 = default
}
export function stockPct(f: number): number { return Math.round(f * 100); }

// ------------------------------------------------------------------ orders notes

/** Which extra tooltip lines of the entrench button apply. */
export function entrenchNotes(entrenchCamo: boolean, units: { camo: boolean; armed: boolean }[]): { camo: boolean; observer: boolean } {
  return { camo: entrenchCamo && units.some((u) => u.camo), observer: units.some((u) => u.camo && !u.armed) };
}

// ------------------------------------------------------------------ control groups

export const GROUP_DOUBLE_TAP_MS = 400;

export class ControlGroups {
  private groups = new Map<number, EntityId[]>();
  private lastTap = { n: -1, at: -Infinity };
  assign(n: number, ids: readonly EntityId[]): void {
    if (ids.length) this.groups.set(n, [...ids]); else this.groups.delete(n);
  }
  /** group members still alive (also prunes the stored list) */
  get(n: number, alive: (id: EntityId) => boolean): EntityId[] {
    const live = (this.groups.get(n) ?? []).filter(alive);
    if (live.length) this.groups.set(n, live); else this.groups.delete(n);
    return live;
  }
  has(n: number, alive: (id: EntityId) => boolean): boolean { return this.get(n, alive).length > 0; }
  /** a recall tap: 'center' when the same group is tapped again within the window, else 'select' */
  tap(n: number, nowMs: number): 'select' | 'center' {
    const dbl = this.lastTap.n === n && nowMs - this.lastTap.at <= GROUP_DOUBLE_TAP_MS;
    this.lastTap = dbl ? { n: -1, at: -Infinity } : { n, at: nowMs };
    return dbl ? 'center' : 'select';
  }
}

export function centroid(pts: readonly { x: number; y: number }[]): { x: number; y: number } | null {
  if (!pts.length) return null;
  let x = 0, y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}

// ------------------------------------------------------------------ big maps

export const BASE_MIN_ZOOM = 0.35;
/** Lowest zoom: the whole map fits in the viewport (with slack), but never above the classic 0.35. */
export function minZoomFor(mapW: number, mapH: number, viewW: number, viewH: number, tile = 24): number {
  const fit = Math.min(viewW / (Math.max(1, mapW) * tile), viewH / (Math.max(1, mapH) * tile));
  return Math.max(0.02, Math.min(BASE_MIN_ZOOM, fit * 0.9));
}

/** Keyboard pan speed, px/s: Shift = fast (large maps). */
export function keyPanSpeed(base: number, shift: boolean): number {
  return shift ? base * 2.5 : base;
}

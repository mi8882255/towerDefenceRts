/** Phase 22b: pure UI helpers (under-attack alerts, depot / airfield stock types, "refuelling, then: order"). No DOM. */
import type { Side } from '../core/schema';
import type { Entity, GameEvent } from '../core/types';

// ------------------------------------------------------------------ structureAttacked alerts

export interface AttackAlert { id: number; defId: string; x: number; y: number; hq: boolean; at: number; count: number }
export type AttackEv = Omit<AttackAlert, 'at' | 'count'>;

/** `structureAttacked` events for own structures of `side`; `isHq` tells the HQ def. */
export function ownAttackEvents(events: readonly GameEvent[], side: Side, isHq: (defId: string) => boolean): AttackEv[] {
  const out: AttackEv[] = [];
  for (const ev of events) {
    if (ev.type === 'structureAttacked' && ev.side === side) out.push({ id: ev.entityId, defId: ev.defId, x: ev.x, y: ev.y, hq: isHq(ev.defId) });
  }
  return out;
}

export const ALERT_COALESCE = 4; // s: attacks on several structures within this window make one toast
export const ALERT_SHOW = 15;    // s: how long the alert badge stays

/**
 * Folds new attack events into the current alert. The HQ outranks others; `announce` = toast now
 * (the first attack in the coalescing window, or the HQ).
 */
export function foldAlert(cur: AttackAlert | null, evs: readonly AttackEv[], now: number): { alert: AttackAlert | null; announce: AttackAlert | null } {
  cur = activeAlert(cur, now);
  let announce: AttackAlert | null = null;
  for (const ev of evs) {
    const fresh = !cur || now - cur.at > ALERT_COALESCE;
    if (cur && cur.id === ev.id) { cur = { ...cur, ...ev, at: now }; continue; }
    if (cur && cur.hq && !ev.hq) { cur = { ...cur, count: cur.count + 1 }; continue; } // keep showing the HQ
    cur = { ...ev, at: now, count: cur && !fresh ? cur.count + 1 : 1 };
    if (fresh || ev.hq) announce = cur;
  }
  return { alert: cur, announce };
}

/** Alert currently shown (null once expired). */
export function activeAlert(cur: AttackAlert | null, now: number): AttackAlert | null {
  return cur && now - cur.at <= ALERT_SHOW ? cur : null;
}

// ------------------------------------------------------------------ stock types

/** New `types` for setStockTypes after toggling `id`: null = automatic (nothing selected). */
export function toggleStockType(current: readonly string[] | undefined, id: string): string[] | null {
  const cur = current ?? [];
  const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  return next.length ? next : null;
}

/** Selected types that are still choosable (stale ones are dropped when displaying). */
export function selectedStockTypes(e: Pick<Entity, 'stockTypes'>, options: readonly string[]): string[] {
  return (e.stockTypes ?? []).filter((x) => options.includes(x));
}

/** Option ids sorted by display name. */
export function sortOptions(ids: Iterable<string>, name: (id: string) => string): string[] {
  return [...ids].sort((a, b) => name(a).localeCompare(name(b)) || (a < b ? -1 : 1));
}

// ------------------------------------------------------------------ rearming with an order

export interface PendingOrder { kind: 'move' | 'attackMove' | 'attack' | 'bombard' | 'watch'; at?: string; targetId?: number }

/** A unit refuelling / rearming that still has an order to carry out afterwards (null if nothing to say). */
export function pendingOrder(e: Pick<Entity, 'state' | 'order'>): PendingOrder | null {
  const o = e.order;
  if (e.state !== 'rearming' || !o) return null;
  const at = (x: number, y: number) => `${Math.round(x)}, ${Math.round(y)}`;
  switch (o.type) {
    case 'move': return o.arrived ? null : { kind: o.attack ? 'attackMove' : 'move', at: at(o.x, o.y) };
    case 'attack': return { kind: 'attack', targetId: o.targetId };
    case 'bombard': return { kind: 'bombard', at: at(o.x, o.y) };
    case 'watch': return { kind: 'watch', at: at(o.x, o.y) };
    default: return null;
  }
}

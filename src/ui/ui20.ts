/** Phase 20b: pure UI helpers for transport (boarding hint, passenger list, badge, hotkey targets). No DOM. */
import type { Side, UnitDef } from '../core/schema';
import type { DefIndex, Entity, EntityId, GameState } from '../core/types';
import { unitMobility } from '../core/terrain';

/** Ground transport def (passengers > 0, not air). */
export function isTransportDef(def: Pick<UnitDef, 'passengers' | 'movement'> | undefined): boolean {
  return !!def && (def.passengers ?? 0) > 0 && def.movement !== 'air';
}

/** Foot infantry that may board (not supply / engineer / air). */
export function isFootDef(def: Pick<UnitDef, 'behavior' | 'movement' | 'mobility'> | undefined): boolean {
  return !!def && def.movement !== 'air' && def.behavior !== 'supply' && def.behavior !== 'engineer' && unitMobility(def) === 'foot';
}

/** Own live transport entity. */
export function isOwnTransport(defs: DefIndex, e: Entity | undefined, side: Side | null): e is Entity {
  return !!e && e.kind === 'unit' && e.hp > 0 && e.side === side && isTransportDef(defs.units.get(e.defId));
}

/** Own foot units among `ids` (those that `embark` would accept, not yet walking to this transport). */
export function boardableIds(defs: DefIndex, state: GameState, side: Side | null, ids: readonly EntityId[], transportId?: EntityId): EntityId[] {
  return ids.filter((id) => {
    const e = state.entities[id];
    return !!e && e.kind === 'unit' && e.hp > 0 && e.side === side && id !== transportId && isFootDef(defs.units.get(e.defId));
  });
}

export interface SeatInfo { cap: number; seated: number; walking: number; free: number }
/** Capacity of a transport: seated (aboard), walking (on their way), free seats. */
export function seatInfo(defs: DefIndex, state: GameState, transport: Entity): SeatInfo {
  const cap = defs.units.get(transport.defId)?.passengers ?? 0;
  const seated = transport.carrying?.length ?? 0;
  let walking = 0;
  for (const k in state.entities) if (state.entities[k].boarding === transport.id) walking++;
  return { cap, seated, walking, free: Math.max(0, cap - seated - walking) };
}

/** Text numbers of the "Board (n/cap)" hint: n = boarders after the order (capped by free seats). */
export function boardHint(info: SeatInfo, candidates: number): { n: number; cap: number; full: boolean } {
  const room = Math.max(0, info.free);
  return { n: Math.min(candidates, room) + info.seated + info.walking, cap: info.cap, full: room === 0 };
}

/** Nearest own transport with a free seat to the centroid of the given units; null = none. */
export function nearestTransport(defs: DefIndex, state: GameState, side: Side | null, ids: readonly EntityId[]): Entity | null {
  const foot = boardableIds(defs, state, side, ids).map((id) => state.entities[id]);
  if (!foot.length) return null;
  const cx = foot.reduce((a, e) => a + e.x, 0) / foot.length, cy = foot.reduce((a, e) => a + e.y, 0) / foot.length;
  let best: Entity | null = null, bd = Infinity;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (!isOwnTransport(defs, e, side) || seatInfo(defs, state, e).free <= 0) continue;
    const d = Math.hypot(e.x - cx, e.y - cy);
    if (d < bd) { best = e; bd = d; }
  }
  return best;
}

/** Passengers of a transport grouped by def (first-seen order). */
export function passengerCounts(state: GameState, transport: Entity): { defId: string; n: number }[] {
  const m = new Map<string, number>();
  for (const id of transport.carrying ?? []) {
    const p = state.embarked?.[id];
    if (p) m.set(p.defId, (m.get(p.defId) ?? 0) + 1);
  }
  return [...m].map(([defId, n]) => ({ defId, n }));
}

/** Map badge of a loaded transport: passenger count / capacity; null when empty or not a transport. */
export function transportBadge(defs: DefIndex, e: Entity): { n: number; cap: number } | null {
  const cap = defs.units.get(e.defId)?.passengers ?? 0;
  const n = e.carrying?.length ?? 0;
  return cap > 0 && n > 0 ? { n, cap } : null;
}

/** Transports among `ids` that carry someone (targets of the disembark hotkey). */
export function unloadable(defs: DefIndex, state: GameState, side: Side | null, ids: readonly EntityId[]): EntityId[] {
  return ids.filter((id) => { const e = state.entities[id]; return isOwnTransport(defs, e, side) && (e.carrying?.length ?? 0) > 0; });
}

/** A truck / transport reserved by the transport system (carrying set) is out of logistics. */
export function outOfLogistics(e: Entity): boolean {
  return e.carrying !== undefined;
}

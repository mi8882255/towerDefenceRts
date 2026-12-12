/** Phase 23b: pure UI helpers for supply tools (attached trucks, storage supply links, priorities). No DOM. */
import type { LogisticsRules, Side, UnitDef } from '../core/schema';
import type { DefIndex, Entity, EntityId, GameState } from '../core/types';

export type Priority = 'high' | 'normal' | 'low';
export const PRIORITIES: readonly Priority[] = ['low', 'normal', 'high'];

export interface SupplyFlags { attachments: boolean; supplyLinks: boolean; priorities: boolean }
export function supplyFlags(l: Partial<LogisticsRules> | undefined): SupplyFlags {
  return { attachments: !!l?.attachments, supplyLinks: !!l?.supplyLinks, priorities: !!l?.priorities };
}

const live = (e: Entity | undefined, side: Side | null): e is Entity => !!e && e.hp > 0 && e.side === side;

/** Truck that may be attached: supply behaviour, not a heavy (bulkOnly) one. */
export function isAttachableTruck(def: Pick<UnitDef, 'behavior' | 'bulkOnly'> | undefined): boolean {
  return !!def && def.behavior === 'supply' && !def.bulkOnly;
}

export interface AttachSplit { trucks: EntityId[]; units: EntityId[] }
/** Own selected attachable trucks and own selected non-supply units. */
export function attachSplit(defs: DefIndex, state: GameState, side: Side | null, ids: readonly EntityId[]): AttachSplit {
  const trucks: EntityId[] = [], units: EntityId[] = [];
  for (const id of ids) {
    const e = state.entities[id];
    if (!live(e, side) || e.kind !== 'unit') continue;
    const d = defs.units.get(e.defId);
    if (!d) continue;
    if (d.behavior === 'supply') { if (isAttachableTruck(d) && e.carrying === undefined) trucks.push(id); }
    else units.push(id);
  }
  return { trucks, units };
}

/** Selected trucks that are attached to something. */
export function attachedAmong(state: GameState, side: Side | null, ids: readonly EntityId[]): EntityId[] {
  return ids.filter((id) => { const e = state.entities[id]; return live(e, side) && (e.attachedTo?.length ?? 0) > 0; });
}

/** Trucks of `side` attached to at least one of `unitIds`. */
export function supplyTruckCount(state: GameState, side: Side | null, unitIds: readonly EntityId[]): number {
  if (!unitIds.length) return 0;
  const set = new Set(unitIds);
  let n = 0;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (live(e, side) && e.attachedTo?.some((u) => set.has(u))) n++;
  }
  return n;
}

export interface SupplyLine { fromId: EntityId; toId?: EntityId; x?: number; y?: number; kind: 'attach' | 'link' }

/** Map lines truck → centroid of its group (own side only; groups with no live unit are skipped). */
export function attachLines(state: GameState, side: Side | null): SupplyLine[] {
  const out: SupplyLine[] = [];
  if (side === null) return out;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (!live(e, side) || !e.attachedTo?.length) continue;
    let sx = 0, sy = 0, n = 0;
    for (const u of e.attachedTo) {
      if (u === e.id) continue; // a refilling attached truck has deliverToId = itself; never a group member
      const g = state.entities[u];
      if (g && g.hp > 0) { sx += g.x; sy += g.y; n++; }
    }
    if (n) out.push({ fromId: e.id, x: sx / n, y: sy / n, kind: 'attach' });
  }
  return out;
}

/** Map arrows feeder → target for own storage links. */
export function linkLines(state: GameState, side: Side | null): SupplyLine[] {
  const out: SupplyLine[] = [];
  if (side === null) return out;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (!live(e, side) || e.supplyLink === undefined || e.supplyLink === e.id) continue;
    const to = state.entities[e.supplyLink];
    if (live(to, side)) out.push({ fromId: e.id, toId: to.id, kind: 'link' });
  }
  return out;
}

// ------------------------------------------------------------------ supply links

type StorageDef = { kind: string; storage?: number } | undefined;
/** May feed another storage: factory / depot with storage. */
export function canFeed(def: StorageDef): boolean {
  return !!def && (def.kind === 'factory' || def.kind === 'depot') && (def.storage ?? 0) > 0;
}
/** May be fed: depot / airfield. */
export function canBeFed(def: StorageDef): boolean {
  return !!def && (def.kind === 'depot' || def.kind === 'airfield') && (def.storage ?? 0) > 0;
}

/** Whether linking `from` → `to` would close a loop (follow the chain from `to`). */
export function linkCycle(state: GameState, fromId: EntityId, toId: EntityId): boolean {
  let cur: EntityId | undefined = toId;
  for (let i = 0; cur !== undefined && i < 64; i++) {
    if (cur === fromId) return true;
    cur = state.entities[cur]?.supplyLink;
  }
  return false;
}

/** Is `target` a legal click target for "Feed another storage" from `fromId`? */
export function validLinkTarget(defs: DefIndex, state: GameState, side: Side | null, fromId: EntityId, target: Entity | undefined): boolean {
  const from = state.entities[fromId];
  if (!live(from, side) || !live(target, side) || target.id === fromId || target.kind !== 'building') return false;
  if (target.buildRemaining > 0 || target.planned) return false;
  if (!canBeFed(defs.buildings.get(target.defId))) return false;
  return !linkCycle(state, fromId, target.id);
}

export interface LinkInfo { feeds: EntityId | null; fedBy: EntityId[] }
export function linkInfo(state: GameState, e: Entity): LinkInfo {
  const fedBy: EntityId[] = [];
  for (const k in state.entities) {
    const o = state.entities[k];
    if (o.hp > 0 && o.side === e.side && o.supplyLink === e.id) fedBy.push(o.id);
  }
  const t = e.supplyLink !== undefined ? state.entities[e.supplyLink] : undefined;
  return { feeds: t && t.hp > 0 ? t.id : null, fedBy: fedBy.sort((a, b) => a - b) };
}

// ------------------------------------------------------------------ priorities

export function priorityOf(e: Pick<Entity, 'supplyPriority'>): Priority {
  return e.supplyPriority ?? 'normal';
}

/** Entities that accept setSupplyPriority: non-truck units, armed structures, storages / airfields. */
export function canPrioritize(defs: DefIndex, e: Entity | undefined, side: Side | null): boolean {
  if (!live(e, side)) return false;
  if (e.kind === 'unit') { const d = defs.units.get(e.defId); return !!d && d.behavior !== 'supply'; }
  if (e.buildRemaining > 0 || e.planned) return false;
  if (e.kind === 'tower') return (defs.towers.get(e.defId)?.weapons.length ?? 0) > 0;
  const d = defs.buildings.get(e.defId);
  return !!d && (d.weapons.length > 0 || canFeed(d) || canBeFed(d));
}

export function prioritizable(defs: DefIndex, state: GameState, side: Side | null, ids: readonly EntityId[]): EntityId[] {
  return ids.filter((id) => canPrioritize(defs, state.entities[id], side));
}

/** Common priority of the entities, or 'mixed'. */
export function groupPriority(state: GameState, ids: readonly EntityId[]): Priority | 'mixed' | null {
  let cur: Priority | null = null;
  for (const id of ids) {
    const e = state.entities[id];
    if (!e) continue;
    const p = priorityOf(e);
    if (cur === null) cur = p; else if (cur !== p) return 'mixed';
  }
  return cur;
}

/** Cheap change signature of everything the supply controls show for `ids`. */
export function supplySig(state: GameState, ids: readonly EntityId[]): string {
  const parts: string[] = [];
  for (const id of ids) {
    const e = state.entities[id];
    if (!e) continue;
    parts.push(`${e.attachedTo?.length ?? ''}.${e.supplyLink ?? ''}.${e.supplyPriority ?? ''}`);
  }
  return `${parts.join(',')}#${supplyTruckCount(state, state.entities[ids[0]]?.side ?? null, ids)}#${ids.length === 1 && state.entities[ids[0]] ? linkInfo(state, state.entities[ids[0]]).fedBy.join('+') : ''}`;
}

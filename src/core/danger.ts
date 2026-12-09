/**
 * Danger awareness for supply routing (ARCHITECTURE.md "Логистика", rules.logistics).
 *
 * Two sources, per side:
 *  - memory: spots where one of the side's supply units was destroyed or badly hit by a
 *    non-air shooter (combat.applyDamage, rules.logistics.dangerHpFraction), kept in
 *    GameState.danger[side] for `dangerMemory` seconds (radius `dangerRadius`);
 *  - visible threats: enemy towers and entrenched units seen right now by any own entity —
 *    everything within their weapon range of the matching layer.
 * The threat list is derived from the state each logistics tick (never stored).
 */
import type { Layer, Side } from './schema';
import type { DangerMark, Entity, SimContext, Vec2 } from './types';
import { entityDist } from './combat';
import { entityStat, entityWeapons, weaponStat, weaponTargets } from './stats';

/** Marks closer than this to an existing one just refresh it (tiles). */
const MERGE_DIST = 1;
/** Upper bound of remembered spots per side (oldest expiring first are dropped). */
const MAX_MARKS = 64;
/** Extra tiles kept clear of a visible threat's weapon range (0: exactly "within range"). */
const THREAT_MARGIN = 0;
/** Sampling step along a route, tiles. */
const SAMPLE_STEP = 0.5;

function marks(ctx: SimContext, side: Side): DangerMark[] {
  const st = ctx.state;
  st.danger ??= { player: [], enemy: [] };
  return (st.danger[side] ??= []);
}

/** Remember (x, y) as dangerous for `side` (a supply unit of that side was hit there). */
export function markDanger(ctx: SimContext, side: Side, x: number, y: number): void {
  const mem = ctx.world.rules.logistics.dangerMemory;
  if (mem <= 0) return;
  const until = ctx.state.time + mem;
  const list = marks(ctx, side);
  for (const m of list) {
    if (Math.hypot(m.x - x, m.y - y) <= MERGE_DIST) { m.until = Math.max(m.until, until); return; }
  }
  list.push({ x, y, until });
  if (list.length > MAX_MARKS) {
    // drop the one expiring first (stable: lowest index on ties)
    let k = 0;
    for (let i = 1; i < list.length; i++) if (list[i].until < list[k].until) k = i;
    list.splice(k, 1);
  }
}

/** Drops expired marks (called once per logistics tick). */
export function pruneDanger(ctx: SimContext): void {
  const d = ctx.state.danger;
  if (!d) return;
  const t = ctx.state.time;
  for (const side of ['player', 'enemy'] as const) {
    if (d[side]?.some((m) => m.until <= t)) d[side] = d[side].filter((m) => m.until > t);
  }
}

interface Threat { x: number; y: number; r: number; layers: Layer[] }

/** Danger view of one side for this tick. */
export interface DangerView {
  marks: DangerMark[];
  radius: number;
  threats: Threat[];
}

function isThreat(ctx: SimContext, e: Entity): boolean {
  if (e.hp <= 0 || e.buildRemaining > 0 || e.weapons.length === 0) return false;
  if (e.kind === 'tower') return true;
  return e.kind === 'unit' && e.state === 'entrenched';
}

function visibleTo(ctx: SimContext, observers: Entity[], t: Entity): boolean {
  const stealth = t.kind === 'unit' ? entityStat(ctx, t, 'stealth') : 0;
  for (const o of observers) {
    const det = entityStat(ctx, o, 'detectionRange');
    if (det <= 0 || entityDist(o, t) > det) continue;
    if (stealth > entityStat(ctx, o, 'detectionAccuracy')) continue;
    return true;
  }
  return false;
}

export function dangerView(ctx: SimContext, side: Side): DangerView {
  const rules = ctx.world.rules.logistics;
  const view: DangerView = { marks: ctx.state.danger?.[side] ?? [], radius: rules.dangerRadius, threats: [] };
  if (!rules.avoidVisibleThreats) return view;
  const ents = Object.values(ctx.state.entities);
  const observers = ents.filter((e) => e.side === side && e.hp > 0 && e.buildRemaining <= 0);
  for (const t of ents) {
    if (t.side === side || !isThreat(ctx, t) || !visibleTo(ctx, observers, t)) continue;
    let r = 0;
    const layers = new Set<Layer>();
    for (const w of entityWeapons(ctx, t)) {
      r = Math.max(r, weaponStat(ctx, t, w, 'range'));
      for (const l of weaponTargets(ctx, t, w)) layers.add(l);
    }
    if (r <= 0) continue;
    // Buildings are their footprint: use the half-diagonal so the circle covers the edge range.
    const half = t.tile ? Math.hypot(t.tile.w, t.tile.h) / 2 : 0;
    view.threats.push({ x: t.x, y: t.y, r: r + half + THREAT_MARGIN, layers: [...layers] });
  }
  return view;
}

/** Point is dangerous for a mover of the given layer. */
export function isDangerous(view: DangerView, layer: Layer, x: number, y: number): boolean {
  for (const m of view.marks) if (Math.hypot(m.x - x, m.y - y) <= view.radius) return true;
  for (const t of view.threats) {
    if (t.layers.includes(layer) && Math.hypot(t.x - x, t.y - y) <= t.r) return true;
  }
  return false;
}

/** Any point of the route from `from` through path[startIdx..] (sampled every 0.5 tiles) is dangerous. */
export function routeDangerous(view: DangerView, layer: Layer, from: Vec2, path: Vec2[], startIdx = 0): boolean {
  if (!view.marks.length && !view.threats.length) return false;
  let px = from.x, py = from.y;
  for (let i = startIdx; i < path.length; i++) {
    const q = path[i];
    const d = Math.hypot(q.x - px, q.y - py);
    const n = Math.max(1, Math.ceil(d / SAMPLE_STEP));
    for (let k = 1; k <= n; k++) {
      if (isDangerous(view, layer, px + ((q.x - px) * k) / n, py + ((q.y - py) * k) / n)) return true;
    }
    px = q.x; py = q.y;
  }
  return false;
}

/** Length of a route from `from` through the path points, tiles. */
export function routeLength(from: Vec2, path: Vec2[]): number {
  let n = 0, px = from.x, py = from.y;
  for (const q of path) { n += Math.hypot(q.x - px, q.y - py); px = q.x; py = q.y; }
  return n;
}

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
 * 13d (fix 3): marks inside the side's own defence zone — within BASE_RADIUS of an own HQ / factory, or
 * where own armed entities outnumber the visible enemies within LOCAL_RADIUS — don't block short routes
 * (< SHORT_ROUTE tiles): a raid into the base must not freeze its supply. Visible threats always count.
 */
import type { Layer, Side } from './schema';
import type { DangerMark, Entity, SimContext, Vec2 } from './types';
import { distTo, entityDist } from './combat';
import { effectiveStealth, entityStat, entityWeapons, rtsRules, weaponStat, weaponTargets } from './stats';

/** Marks closer than this to an existing one just refresh it (tiles). */
const MERGE_DIST = 1;
/** Upper bound of remembered spots per side (oldest expiring first are dropped). */
const MAX_MARKS = 64;
/** Extra tiles kept clear of a visible threat's weapon range (0: exactly "within range"). */
const THREAT_MARGIN = 0;
/** Sampling step along a route, tiles. */
const SAMPLE_STEP = 0.5;
/** 13d: a mark this close (edge distance, tiles) to an own HQ / factory lies in the base. */
export const BASE_RADIUS = 10;
/** 13d: own armed entities vs visible enemies are counted within this radius of a mark (tiles). */
export const LOCAL_RADIUS = 6;
/** 13d: routes shorter than this (tiles) ignore marks inside the own defence zone. */
export const SHORT_ROUTE = 30;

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
  /** marks that block every route */
  marks: DangerMark[];
  /** 13d: marks inside the own defence zone — they block only routes of SHORT_ROUTE tiles or more */
  baseMarks: DangerMark[];
  radius: number;
  threats: Threat[];
}

function isThreat(ctx: SimContext, e: Entity): boolean {
  if (e.hp <= 0 || e.buildRemaining > 0 || e.weapons.length === 0) return false;
  if (e.kind === 'tower') return true;
  if (e.kind !== 'unit') return false;
  if (e.state === 'entrenched') return true;
  // 19a (RTS worlds; playtest C: ~20 trucks drove one by one into a stranded enemy APC stack): a stationary armed enemy
  // unit (not driving / retreating on its way; a stranded retreat stands) is a threat too.
  return rtsRules(ctx.world.rules) && armed(ctx, e) &&
    (e.state === 'retreating' ? e.strandedFuel !== undefined : e.state !== 'moving');
}

function visibleTo(ctx: SimContext, observers: Entity[], t: Entity): boolean {
  const stealth = effectiveStealth(ctx, t);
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
  const all = ctx.state.danger?.[side] ?? [];
  const view: DangerView = { marks: all, baseMarks: [], radius: rules.dangerRadius, threats: [] };
  const ents = Object.values(ctx.state.entities);
  const observers = ents.filter((e) => e.side === side && e.hp > 0 && e.buildRemaining <= 0);
  if (all.length) {
    view.marks = [];
    for (const m of all) (inDefenceZone(ctx, side, ents, observers, m) ? view.baseMarks : view.marks).push(m);
  }
  if (!rules.avoidVisibleThreats) return view;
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

/** Armed (can fire at all), alive, completed; not a supply truck / engineer. */
function armed(ctx: SimContext, e: Entity): boolean {
  if (e.hp <= 0 || e.buildRemaining > 0 || e.weapons.length === 0) return false;
  if (e.kind !== 'unit') return true;
  const b = ctx.defs.units.get(e.defId)?.behavior;
  return b !== 'supply' && b !== 'engineer';
}

/** 13d: point p lies in `side`'s defence zone (see header). */
function inDefenceZone(ctx: SimContext, side: Side, ents: Entity[], observers: Entity[], p: Vec2): boolean {
  let own = 0, foes = 0;
  for (const e of ents) {
    if (e.side === side) {
      if (e.kind === 'building' && e.hp > 0 && e.buildRemaining <= 0) {
        const k = ctx.defs.buildings.get(e.defId)?.kind;
        if ((k === 'hq' || k === 'factory') && distTo(p.x, p.y, e) <= BASE_RADIUS) return true;
      }
      if (armed(ctx, e) && distTo(p.x, p.y, e) <= LOCAL_RADIUS) own++;
    } else if (e.hp > 0 && distTo(p.x, p.y, e) <= LOCAL_RADIUS && visibleTo(ctx, observers, e)) {
      foes++;
    }
  }
  return own > foes;
}

/** Point is dangerous for a mover of the given layer (`short`: base marks don't count, 13d). */
export function isDangerous(view: DangerView, layer: Layer, x: number, y: number, short = false): boolean {
  for (const m of view.marks) if (Math.hypot(m.x - x, m.y - y) <= view.radius) return true;
  if (!short) for (const m of view.baseMarks) if (Math.hypot(m.x - x, m.y - y) <= view.radius) return true;
  for (const t of view.threats) {
    if (t.layers.includes(layer) && Math.hypot(t.x - x, t.y - y) <= t.r) return true;
  }
  return false;
}

/** Any point of the route from `from` through path[startIdx..] (sampled every 0.5 tiles) is dangerous. */
export function routeDangerous(view: DangerView, layer: Layer, from: Vec2, path: Vec2[], startIdx = 0): boolean {
  if (!view.marks.length && !view.baseMarks.length && !view.threats.length) return false;
  const short = routeLength(from, startIdx ? path.slice(startIdx) : path) < SHORT_ROUTE;
  if (short && !view.marks.length && !view.threats.length) return false;
  let px = from.x, py = from.y;
  for (let i = startIdx; i < path.length; i++) {
    const q = path[i];
    const d = Math.hypot(q.x - px, q.y - py);
    const n = Math.max(1, Math.ceil(d / SAMPLE_STEP));
    for (let k = 1; k <= n; k++) {
      if (isDangerous(view, layer, px + ((q.x - px) * k) / n, py + ((q.y - py) * k) / n, short)) return true;
    }
    px = q.x; py = q.y;
  }
  return false;
}

/**
 * 19a: a route forced through danger (logistics: the consumer starved for SUPPLY_BLOCK_MAX s) still refuses visible threats
 * on the way — only marks and the threats that cover the route's end (the consumer is in battle there) are ignored.
 */
export function routeThreatened(view: DangerView, layer: Layer, from: Vec2, path: Vec2[], startIdx = 0): boolean {
  if (!view.threats.length || startIdx >= path.length) return false;
  const end = path[path.length - 1];
  const ts = view.threats.filter((t) => t.layers.includes(layer) && Math.hypot(t.x - end.x, t.y - end.y) > t.r);
  if (!ts.length) return false;
  let px = from.x, py = from.y;
  for (let i = startIdx; i < path.length; i++) {
    const q = path[i];
    const d = Math.hypot(q.x - px, q.y - py);
    const n = Math.max(1, Math.ceil(d / SAMPLE_STEP));
    for (let k = 1; k <= n; k++) {
      const x = px + ((q.x - px) * k) / n, y = py + ((q.y - py) * k) / n;
      for (const t of ts) if (Math.hypot(t.x - x, t.y - y) <= t.r) return true;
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

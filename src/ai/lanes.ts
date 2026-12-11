/**
 * Attack lanes (phase 12e): candidate routes from my HQ to the opponent HQ for the AI's strike groups.
 * The direct route is the cheapest path (roads and off-road corridors alike, by the unit mobility's tile cost);
 * alternatives go through one waypoint, a passable tile of a coarse map grid, and are kept only when they share
 * less than half their length with a lane already chosen (so a lane is a real corridor, not a wiggle).
 * Geometry is cached per grid version and 30 s of game time; defences are added on every call from the visible towers.
 * Mirror-safe: the sampling grid is symmetric, ties are broken by cost, then nearer-to-opponent, then y.
 */
import type { Side } from '../core/schema';
import type { Entity, Vec2 } from '../core/types';
import { findPath } from '../core/pathfinding';
import { nearestPassableTile, pathMode, routeCost } from '../core/terrain';
import type { PathMode } from '../core/terrain';
import { entityWeapons, makeStatContext, weaponStat } from '../core/stats';
import type { AiLane, AiSimRef } from './types';

const CELL = 16;
const MAX_LANES = 3;
/** an alternative may cost at most this much more than the cheapest lane */
const MAX_DETOUR = 1.8;
/** share of a candidate's (trimmed) length within SHARE_DIST tiles of a chosen lane above which it is the same corridor */
const MAX_SHARE = 0.5;
const SHARE_DIST = 4;
const REFRESH = 30;
const COST_TIE = 4;

interface Geo { w: Vec2 | null; path: Vec2[]; cost: number }
const cache = new WeakMap<object, { key: string; geo: Geo[] }>();

/** The path mode of the army: the most expensive ground combat unit (heavy armour sets the pace and the passability). */
export function armyMode(sim: AiSimRef): PathMode | null {
  let best: { cost: number; mode: PathMode } | null = null;
  for (const u of sim.world.units) {
    if (u.movement === 'air' || (u.behavior !== 'assault' && u.behavior !== 'entrench')) continue;
    if (!best || u.cost > best.cost) best = { cost: u.cost, mode: pathMode(sim.world.rules, u) };
  }
  return best?.mode ?? null;
}

const key = (v: Vec2) => `${Math.floor(v.x)},${Math.floor(v.y)}`;

function overlap(path: Vec2[], other: Vec2[]): number {
  const n = path.length;
  const a = Math.floor(n * 0.15), b = Math.ceil(n * 0.85);
  let inside = 0, tot = 0;
  for (let i = a; i < b; i += 2) {
    tot++;
    for (let j = 0; j < other.length; j += 2) {
      if (Math.hypot(path[i].x - other[j].x, path[i].y - other[j].y) <= SHARE_DIST) { inside++; break; }
    }
  }
  return tot ? inside / tot : 1;
}

function geometry(sim: AiSimRef, mode: PathMode, from: Vec2, to: Vec2): Geo[] {
  const { grid, defs } = sim;
  const direct = findPath(grid, defs, mode, from, to);
  if (!direct?.length) return [];
  const cands: Geo[] = [{ w: null, path: direct, cost: routeCost(grid, defs, mode, from, direct) }];
  if (mode !== 'air' && mode !== 'road') {
    const nx = Math.max(1, Math.round(grid.width / CELL)), ny = Math.max(1, Math.round(grid.height / CELL));
    const straight = Math.hypot(to.x - from.x, to.y - from.y);
    const seen = new Set<string>();
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = { x: ((i + 0.5) * grid.width) / nx, y: ((j + 0.5) * grid.height) / ny };
      if (Math.hypot(c.x - from.x, c.y - from.y) + Math.hypot(to.x - c.x, to.y - c.y) > MAX_DETOUR * straight) continue;
      const p = nearestPassableTile(grid, defs, mode, c);
      if (!p || seen.has(key(p))) continue;
      seen.add(key(p));
      const a = findPath(grid, defs, mode, from, p), b = findPath(grid, defs, mode, p, to);
      if (!a || !b) continue;
      const path = [...a, ...b];
      cands.push({ w: p, path, cost: routeCost(grid, defs, mode, from, path) });
    }
  }
  const dist = (g: Geo) => (g.w ? Math.hypot(g.w.x - to.x, g.w.y - to.y) : 0);
  // costs within a few tiles are a tie (mirrored routes differ by rounding): then the waypoint nearer the opponent HQ, then y
  const bucket = (g: Geo) => Math.round(g.cost / COST_TIE);
  cands.sort((p, q) => bucket(p) - bucket(q) || dist(p) - dist(q) || (p.w?.y ?? 0) - (q.w?.y ?? 0) || p.cost - q.cost);
  const out: Geo[] = [];
  for (const g of cands) {
    if (out.length >= MAX_LANES) break;
    if (out.length && g.cost > MAX_DETOUR * out[0].cost) continue;
    if (out.some((o) => overlap(g.path, o.path) > MAX_SHARE)) continue;
    out.push(g);
  }
  return out;
}

/** The cheapest route from my HQ to the opponent HQ (phase 13: places for field depots / nests); [] when none. Shares the lane cache. */
export function routePath(sim: AiSimRef, side: Side, hq: Entity | undefined, enemyHq: Entity | undefined): Vec2[] {
  if (!hq || !enemyHq) return [];
  const mode = armyMode(sim);
  if (!mode || mode === 'air') return [];
  const k = `${side}|${mode}|${sim.grid.version}|${Math.floor(sim.state.time / REFRESH)}|${hq.id}|${enemyHq.id}`;
  let c = cache.get(sim.grid);
  if (!c || c.key !== k) {
    c = { key: k, geo: geometry(sim, mode, { x: hq.x, y: hq.y }, { x: enemyHq.x, y: enemyHq.y }) };
    cache.set(sim.grid, c);
  }
  return c.geo[0]?.path ?? [];
}

/** Phase 17d: the paths of the lanes (same order as attackLanes: cheapest first); shares the lane cache. */
export function lanePaths(sim: AiSimRef, side: Side, hq: Entity | undefined, enemyHq: Entity | undefined): Vec2[][] {
  if (!hq || !enemyHq) return [];
  routePath(sim, side, hq, enemyHq); // fills the cache
  const mode = armyMode(sim);
  if (!mode || mode === 'air') return [];
  const c = cache.get(sim.grid);
  return c ? c.geo.map((g) => g.path) : [];
}

/** Up to MAX_LANES lanes (cheapest first); [] when there is no usable ground route or off-road is disabled (classic TD). */
export function attackLanes(sim: AiSimRef, side: Side, hq: Entity | undefined, enemyHq: Entity | undefined, foes: Entity[]): AiLane[] {
  if (!hq || !enemyHq || sim.world.rules.offRoad === false) return [];
  const mode = armyMode(sim);
  if (!mode || mode === 'air') return [];
  const k = `${side}|${mode}|${sim.grid.version}|${Math.floor(sim.state.time / REFRESH)}|${hq.id}|${enemyHq.id}`;
  let c = cache.get(sim.grid);
  if (!c || c.key !== k) {
    c = { key: k, geo: geometry(sim, mode, { x: hq.x, y: hq.y }, { x: enemyHq.x, y: enemyHq.y }) };
    cache.set(sim.grid, c);
  }
  // visible opponent towers that cover a lane (reach + 1 tile of any sampled path point), as total cost
  const ctx = makeStatContext(sim.world, sim.defs, sim.grid, sim.state);
  const towers = foes.filter((e) => e.kind === 'tower' && e.buildRemaining <= 0).map((e) => {
    let r = 0;
    for (const w of entityWeapons(ctx, e)) r = Math.max(r, weaponStat(ctx, e, w, 'range'));
    return { x: e.x, y: e.y, r: r + 1, cost: sim.defs.towers.get(e.defId)?.cost ?? 0 };
  });
  return c.geo.map((g) => {
    let t = 0;
    for (const o of towers) {
      for (let i = 0; i < g.path.length; i += 2) {
        if (Math.hypot(g.path[i].x - o.x, g.path[i].y - o.y) <= o.r) { t += o.cost; break; }
      }
    }
    const lane: AiLane = { c: Math.round(g.cost) };
    if (g.w) lane.w = [Math.round(g.w.x), Math.round(g.w.y)];
    if (t > 0) lane.t = Math.round(t);
    return lane;
  });
}

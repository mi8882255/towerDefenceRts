/**
 * Pathfinding over the tile grid (ARCHITECTURE.md 12a / 12f). Modes (terrain.ts PathMode):
 *   foot / wheeled / tracked — time-weighted A* (terrain moveCost × step length), 8-connected, no corner cutting;
 *   ground — legacy (rules.offRoad = false): the same A* weighted by groundCost;
 *   road   — legacy: A* over free road tiles only; start/goal snap to the nearest free road tile;
 *   air    — straight line: [to].
 * Structures are impassable, except the start tile, the footprint the mover starts in (leaving its launch
 * building) and the goal footprint (e.g. the enemy HQ).
 * Paths are lists of tile centres (x+0.5, y+0.5) excluding the tile the mover stands on;
 * the last point is always the exact `to`. Results are cached per (mode, from tile, to tile, grid.version):
 * a pure memo, the result never depends on it.
 */
import type { DefIndex, Grid, Vec2 } from './types';
import { type PathMode, terrainCost } from './terrain';

const SQRT2 = Math.SQRT2;
const CACHE_LIMIT = 4000;

/** Counters for profiling (never read by the simulation). */
export const pathStats = { searches: 0, expanded: 0 };

// ---------------------------------------------------------------- binary heap

/** Min-heap of tile indices keyed by f on typed arrays; ties broken by insertion order (deterministic). */
class MinHeap {
  private idx = new Int32Array(256);
  private f = new Float64Array(256);
  private seq = new Float64Array(256);
  private counter = 0;
  size = 0;

  reset(): void { this.size = 0; this.counter = 0; }

  private less(a: number, b: number): boolean {
    const fa = this.f[a], fb = this.f[b];
    return fa < fb || (fa === fb && this.seq[a] < this.seq[b]);
  }

  private swap(a: number, b: number): void {
    const i = this.idx[a]; this.idx[a] = this.idx[b]; this.idx[b] = i;
    const f = this.f[a]; this.f[a] = this.f[b]; this.f[b] = f;
    const s = this.seq[a]; this.seq[a] = this.seq[b]; this.seq[b] = s;
  }

  push(i: number, f: number): void {
    if (this.size === this.idx.length) {
      const n = this.size * 2;
      const idx = new Int32Array(n); idx.set(this.idx); this.idx = idx;
      const ff = new Float64Array(n); ff.set(this.f); this.f = ff;
      const sq = new Float64Array(n); sq.set(this.seq); this.seq = sq;
    }
    let c = this.size++;
    this.idx[c] = i; this.f[c] = f; this.seq[c] = this.counter++;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (!this.less(c, p)) break;
      this.swap(c, p); c = p;
    }
  }

  pop(): number {
    const top = this.idx[0];
    const last = --this.size;
    if (last > 0) {
      this.idx[0] = this.idx[last]; this.f[0] = this.f[last]; this.seq[0] = this.seq[last];
      let p = 0;
      const n = this.size;
      for (;;) {
        const l = 2 * p + 1, r = l + 1;
        let m = p;
        if (l < n && this.less(l, m)) m = l;
        if (r < n && this.less(r, m)) m = r;
        if (m === p) break;
        this.swap(p, m); p = m;
      }
    }
    return top;
  }
}

// ---------------------------------------------------------------- A*

const DIRS: readonly [number, number][] = [
  [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
];

/** Per-mode terrain costs of a grid (terrain never changes during a game): -1 = impassable. */
interface TerrainCosts { terrain: Uint8Array; costs: Float64Array; minCost: number }
const terrainCaches = new WeakMap<Grid, Map<string, TerrainCosts>>();

/** 20a: roadMul ≠ 1 (UnitDef.roadSpeedMul) divides the cost of road terrain by it (a separate cache entry). */
function terrainCosts(grid: Grid, defs: DefIndex, mode: PathMode, roadMul = 1): TerrainCosts {
  let m = terrainCaches.get(grid);
  if (!m) { m = new Map(); terrainCaches.set(grid, m); }
  const ck = roadMul === 1 ? mode : `${mode}@${roadMul}`;
  let tc = m.get(ck);
  if (tc && tc.terrain === grid.terrain && tc.costs.length === grid.terrain.length) return tc;
  const byType = defs.terrainTypes.map((tt, t) => {
    const c = terrainCost(defs, mode, t);
    return c !== null && roadMul !== 1 && tt.isRoad ? c / roadMul : c;
  });
  let minCost = Infinity;
  for (const c of byType) if (c !== null && c < minCost) minCost = c;
  if (!Number.isFinite(minCost)) minCost = 1;
  const costs = new Float64Array(grid.terrain.length);
  for (let i = 0; i < costs.length; i++) costs[i] = byType[grid.terrain[i]] ?? -1;
  tc = { terrain: grid.terrain, costs, minCost };
  m.set(ck, tc);
  return tc;
}

/** Reusable search buffers (stamped, so they are never cleared): pure scratch space. */
let bufN = 0;
let gBuf = new Float64Array(0);
let parentBuf = new Int32Array(0);
let stampBuf = new Uint32Array(0);   // == stamp: g/parent valid this search
let closedBuf = new Uint32Array(0);  // == stamp: closed this search
let stamp = 0;
const heap = new MinHeap();

function buffers(n: number): void {
  if (n > bufN) {
    bufN = n;
    gBuf = new Float64Array(n); parentBuf = new Int32Array(n);
    stampBuf = new Uint32Array(n); closedBuf = new Uint32Array(n);
    stamp = 0;
  }
  if (++stamp === 0xffffffff) { stampBuf.fill(0); closedBuf.fill(0); stamp = 1; }
}

/**
 * A* from tile index `start` to `goal` over `tc` (terrain costs) and occupancy. Entering cost × step length
 * (×√2 diagonally); a diagonal step needs both orthogonal neighbours enterable. The start tile, the goal tile,
 * the goal footprint and the start footprint are enterable (impassable terrain there costs minCost).
 * Returns tile indices start..goal inclusive, or null.
 */
function astar(grid: Grid, tc: TerrainCosts, start: number, goal: number, escapeStart: boolean): number[] | null {
  if (start === goal) return [start];
  pathStats.searches++;
  const { width, height, occupancy: occ } = grid;
  const { costs, minCost } = tc;
  buffers(width * height);
  const g = gBuf, parent = parentBuf, st = stampBuf, closed = closedBuf, s = stamp;
  const goalOcc = occ[goal];
  const startOcc = escapeStart ? occ[start] : 0;
  const enter = (i: number): number => {
    const o = occ[i];
    if (o !== 0 || i === start || i === goal) {
      if (o !== 0 && i !== start && i !== goal && o !== goalOcc && o !== startOcc) return -1;
      const c = costs[i];
      return c < 0 ? minCost : c;
    }
    return costs[i];
  };
  const gx = goal % width, gy = (goal / width) | 0;
  const hMul = minCost, K = SQRT2 - 1; // same float ops as before (tie order = path shape)
  heap.reset();
  g[start] = 0; parent[start] = -1; st[start] = s;
  {
    const dx = Math.abs((start % width) - gx), dy = Math.abs(((start / width) | 0) - gy);
    heap.push(start, hMul * (Math.max(dx, dy) + K * Math.min(dx, dy)));
  }
  let found = false;
  while (heap.size > 0) {
    const cur = heap.pop();
    if (closed[cur] === s) continue; // stale heap entry (lazy decrease-key)
    if (cur === goal) { found = true; break; }
    closed[cur] = s;
    pathStats.expanded++;
    const cx = cur % width, cy = (cur / width) | 0;
    const gc = g[cur];
    for (let d = 0; d < 8; d++) {
      const dx = DIRS[d][0], dy = DIRS[d][1];
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const ni = ny * width + nx;
      if (closed[ni] === s) continue;
      const c = enter(ni);
      if (c < 0) continue;
      const diag = dx !== 0 && dy !== 0;
      // No corner cutting: both orthogonal neighbours of a diagonal step must be passable.
      if (diag && (enter(cy * width + nx) < 0 || enter(ny * width + cx) < 0)) continue;
      const ng = gc + (diag ? c * SQRT2 : c);
      if (st[ni] !== s || ng < g[ni]) {
        g[ni] = ng; parent[ni] = cur; st[ni] = s;
        const hx = Math.abs(nx - gx), hy = Math.abs(ny - gy);
        heap.push(ni, ng + hMul * (Math.max(hx, hy) + K * Math.min(hx, hy)));
      }
    }
  }
  if (!found) return null;
  const out: number[] = [];
  for (let i = goal; i !== -1; i = parent[i]) out.push(i);
  return out.reverse();
}

// ---------------------------------------------------------------- helpers

function clampTile(grid: Grid, p: Vec2, toward?: Vec2): { x: number; y: number } {
  return {
    x: Math.min(grid.width - 1, Math.max(0, tileOf(p.x, toward?.x))),
    y: Math.min(grid.height - 1, Math.max(0, tileOf(p.y, toward?.y))),
  };
}

/**
 * Tile coordinate of v; a v exactly on a tile border (e.g. the centre of an even-sized footprint) takes the
 * tile on the side of `toward`, so mirrored endpoints give mirrored tiles (floor alone favours one side).
 */
function tileOf(v: number, toward?: number): number {
  const f = Math.floor(v);
  return toward !== undefined && f === v && toward < v ? f - 1 : f;
}

function isFreeRoad(grid: Grid, defs: DefIndex, i: number): boolean {
  return grid.occupancy[i] === 0 && defs.terrainTypes[grid.terrain[i]].isRoad;
}

/**
 * Centre of the free road tile nearest (Euclidean, to tile centre) to p, or null if the
 * map has none. Searches Chebyshev rings outward from p's tile; ties resolved by scan order.
 */
/** maxDist: give up (null) beyond this distance — bounded search for callers that only care about nearby roads (big maps). */
export function nearestRoadTile(grid: Grid, defs: DefIndex, p: Vec2, maxDist = Infinity): Vec2 | null {
  const c = clampTile(grid, p);
  const maxR = Math.min(Math.max(grid.width, grid.height), Math.ceil(maxDist + 1));
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (let r = 0; r <= maxR; r++) {
    // Any tile in ring r has its centre at least r - 0.5 away from p (p lies within its tile).
    if (best && r - 0.5 > Math.sqrt(bestD)) break;
    for (let y = c.y - r; y <= c.y + r; y++) {
      if (y < 0 || y >= grid.height) continue;
      const edgeRow = y === c.y - r || y === c.y + r;
      for (let x = c.x - r; x <= c.x + r; x += edgeRow || r === 0 ? 1 : 2 * r) {
        if (x < 0 || x >= grid.width) continue;
        if (!isFreeRoad(grid, defs, y * grid.width + x)) continue;
        const dx = x + 0.5 - p.x, dy = y + 0.5 - p.y;
        const d = dx * dx + dy * dy;
        // equal distance: the smaller y wins, then the smaller |dx| (mirror-symmetric: tile rings around a point on a
        // tile border are not, so first-found would favour one side of a mirrored map)
        const tie = best !== null && Math.abs(d - bestD) < 1e-9 && (y + 0.5 < best.y || (y + 0.5 === best.y && Math.abs(dx) < Math.abs(best.x - p.x)));
        if (d < bestD - 1e-9 || tie) { bestD = d; best = { x: x + 0.5, y: y + 0.5 }; }
      }
    }
  }
  return best && Math.sqrt(bestD) <= maxDist ? best : null;
}

// ---------------------------------------------------------------- cache

/** Per-grid cache; flushed whenever grid.version changes, LRU-bounded otherwise. */
interface PathCache { version: number; map: Map<string, Vec2[] | null> }
const caches = new WeakMap<Grid, PathCache>();

function cacheFor(grid: Grid): PathCache {
  let c = caches.get(grid);
  if (!c || c.version !== grid.version) {
    c = { version: grid.version, map: new Map() };
    caches.set(grid, c);
  }
  return c;
}

function copyPath(p: Vec2[]): Vec2[] {
  return p.map((v) => ({ x: v.x, y: v.y }));
}

// ---------------------------------------------------------------- findPath

/** 20a: roadMul (UnitDef.roadSpeedMul of the mover, land mobility modes) — road tiles cost 1 / roadMul as much; 1 = as before. */
export function findPath(grid: Grid, defs: DefIndex, mode: PathMode, from: Vec2, to: Vec2, roadMul = 1): Vec2[] | null {
  if (mode === 'air') return [{ x: to.x, y: to.y }];
  if (mode === 'road' || mode === 'ground' || !(roadMul > 0)) roadMul = 1;

  const ft = clampTile(grid, from, to);
  const tt = clampTile(grid, to, from);
  const key = `${mode}|${ft.x},${ft.y}|${tt.x},${tt.y}${roadMul === 1 ? '' : `|r${roadMul}`}`;
  const cache = cacheFor(grid);
  let centres: Vec2[] | null;
  if (cache.map.has(key)) {
    centres = cache.map.get(key)!;
    // refresh LRU position
    cache.map.delete(key);
    cache.map.set(key, centres);
  } else {
    centres = mode === 'road' ? roadTiles(grid, defs, ft, tt) : landTiles(grid, defs, mode, ft, tt, roadMul);
    cache.map.set(key, centres);
    if (cache.map.size > CACHE_LIMIT) cache.map.delete(cache.map.keys().next().value!);
  }
  if (centres === null) return null;

  const out = copyPath(centres);
  const last = out[out.length - 1];
  if (mode !== 'road' && last && Math.floor(last.x) === tt.x && Math.floor(last.y) === tt.y) {
    // Last centre is to's own tile: replace it with the exact target point.
    out[out.length - 1] = { x: to.x, y: to.y };
  } else if (!last || last.x !== to.x || last.y !== to.y) {
    out.push({ x: to.x, y: to.y });
  }
  return out;
}

/** Converts a tile-index path to centres, dropping the tile the mover already stands on. */
function toCentres(grid: Grid, tiles: number[], fromTile: number): Vec2[] {
  const out: Vec2[] = [];
  for (const i of tiles) {
    if (out.length === 0 && i === fromTile) continue;
    out.push({ x: (i % grid.width) + 0.5, y: Math.floor(i / grid.width) + 0.5 });
  }
  return out;
}

function roadTiles(grid: Grid, defs: DefIndex, ft: Vec2, tt: Vec2): Vec2[] | null {
  const s = nearestRoadTile(grid, defs, { x: ft.x + 0.5, y: ft.y + 0.5 });
  const g = nearestRoadTile(grid, defs, { x: tt.x + 0.5, y: tt.y + 0.5 });
  if (!s || !g) return null;
  const w = grid.width;
  const si = Math.floor(s.y) * w + Math.floor(s.x);
  const gi = Math.floor(g.y) * w + Math.floor(g.x);
  const tiles = astar(grid, terrainCosts(grid, defs, 'road'), si, gi, false);
  return tiles && toCentres(grid, tiles, ft.y * w + ft.x);
}

function landTiles(grid: Grid, defs: DefIndex, mode: PathMode, ft: Vec2, tt: Vec2, roadMul: number): Vec2[] | null {
  const w = grid.width;
  const si = ft.y * w + ft.x;
  const gi = tt.y * w + tt.x;
  const tiles = astar(grid, terrainCosts(grid, defs, mode, roadMul), si, gi, true);
  return tiles && toCentres(grid, tiles, si);
}

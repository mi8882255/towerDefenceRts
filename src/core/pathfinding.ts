/**
 * Pathfinding over the tile grid.
 *   road   — A* over free road tiles only; start/goal snap to the nearest free road tile.
 *   ground — A* weighted by groundCost, 8-connected, no corner cutting.
 *   air    — straight line: [to].
 * Paths are lists of tile centres (x+0.5, y+0.5) excluding the tile the mover stands on;
 * the last point is always the exact `to`.
 */
import type { Movement } from './schema';
import type { DefIndex, Grid, Vec2 } from './types';

const SQRT2 = Math.SQRT2;
const CACHE_LIMIT = 2000;

// ---------------------------------------------------------------- binary heap

/** Min-heap of tile indices keyed by f; ties broken by insertion order (deterministic). */
class MinHeap {
  private idx: number[] = [];
  private f: number[] = [];
  private seq: number[] = [];
  private counter = 0;

  get size(): number { return this.idx.length; }

  private less(a: number, b: number): boolean {
    return this.f[a] < this.f[b] || (this.f[a] === this.f[b] && this.seq[a] < this.seq[b]);
  }

  private swap(a: number, b: number): void {
    [this.idx[a], this.idx[b]] = [this.idx[b], this.idx[a]];
    [this.f[a], this.f[b]] = [this.f[b], this.f[a]];
    [this.seq[a], this.seq[b]] = [this.seq[b], this.seq[a]];
  }

  push(i: number, f: number): void {
    this.idx.push(i); this.f.push(f); this.seq.push(this.counter++);
    let c = this.idx.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (!this.less(c, p)) break;
      this.swap(c, p); c = p;
    }
  }

  pop(): number {
    const top = this.idx[0];
    const last = this.idx.length - 1;
    this.swap(0, last);
    this.idx.pop(); this.f.pop(); this.seq.pop();
    let p = 0;
    const n = this.idx.length;
    for (;;) {
      const l = 2 * p + 1, r = l + 1;
      let m = p;
      if (l < n && this.less(l, m)) m = l;
      if (r < n && this.less(r, m)) m = r;
      if (m === p) break;
      this.swap(p, m); p = m;
    }
    return top;
  }
}

// ---------------------------------------------------------------- A*

/** Cost of entering tile i, or null if impassable. */
type CostFn = (i: number) => number | null;

const DIRS: readonly [number, number][] = [
  [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1],
];

/**
 * A* from tile index `start` to `goal`. `minCost` must be a lower bound of any
 * entering cost (keeps the octile heuristic admissible). Returns tile indices
 * start..goal inclusive, or null.
 */
function astar(grid: Grid, start: number, goal: number, cost: CostFn, minCost: number): number[] | null {
  if (start === goal) return [start];
  const { width, height } = grid;
  const n = width * height;
  const g = new Float64Array(n).fill(Infinity);
  const parent = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const gx = goal % width, gy = (goal / width) | 0;
  const h = (i: number) => {
    const dx = Math.abs((i % width) - gx), dy = Math.abs(((i / width) | 0) - gy);
    return minCost * (Math.max(dx, dy) + (SQRT2 - 1) * Math.min(dx, dy));
  };
  const heap = new MinHeap();
  g[start] = 0;
  heap.push(start, h(start));

  while (heap.size > 0) {
    const cur = heap.pop();
    if (closed[cur]) continue; // stale heap entry (lazy decrease-key)
    if (cur === goal) break;
    closed[cur] = 1;
    const cx = cur % width, cy = (cur / width) | 0;
    for (const [dx, dy] of DIRS) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const ni = ny * width + nx;
      if (closed[ni]) continue;
      const c = cost(ni);
      if (c === null) continue;
      const diag = dx !== 0 && dy !== 0;
      // No corner cutting: both orthogonal neighbours of a diagonal step must be passable.
      if (diag && (cost(cy * width + nx) === null || cost(ny * width + cx) === null)) continue;
      const ng = g[cur] + (diag ? c * SQRT2 : c);
      if (ng < g[ni]) {
        g[ni] = ng;
        parent[ni] = cur;
        heap.push(ni, ng + h(ni));
      }
    }
  }
  if (parent[goal] === -1) return null;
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
export function nearestRoadTile(grid: Grid, defs: DefIndex, p: Vec2): Vec2 | null {
  const c = clampTile(grid, p);
  const maxR = Math.max(grid.width, grid.height);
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
  return best;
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

export function findPath(grid: Grid, defs: DefIndex, movement: Movement, from: Vec2, to: Vec2): Vec2[] | null {
  if (movement === 'air') return [{ x: to.x, y: to.y }];

  const ft = clampTile(grid, from, to);
  const tt = clampTile(grid, to, from);
  const key = `${movement}|${ft.x},${ft.y}|${tt.x},${tt.y}`;
  const cache = cacheFor(grid);
  let centres: Vec2[] | null;
  if (cache.map.has(key)) {
    centres = cache.map.get(key)!;
    // refresh LRU position
    cache.map.delete(key);
    cache.map.set(key, centres);
  } else {
    centres = movement === 'road' ? roadTiles(grid, defs, ft, tt) : groundTiles(grid, defs, ft, tt);
    cache.map.set(key, centres);
    if (cache.map.size > CACHE_LIMIT) cache.map.delete(cache.map.keys().next().value!);
  }
  if (centres === null) return null;

  const out = copyPath(centres);
  const last = out[out.length - 1];
  if (movement === 'ground' && last && Math.floor(last.x) === tt.x && Math.floor(last.y) === tt.y) {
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
  const tiles = astar(grid, si, gi, (i) => (isFreeRoad(grid, defs, i) ? 1 : null), 1);
  return tiles && toCentres(grid, tiles, ft.y * w + ft.x);
}

function groundTiles(grid: Grid, defs: DefIndex, ft: Vec2, tt: Vec2): Vec2[] | null {
  const w = grid.width;
  const si = ft.y * w + ft.x;
  const gi = tt.y * w + tt.x;
  const goalOcc = grid.occupancy[gi];
  let minCost = Infinity;
  for (const t of defs.terrainTypes) if (t.groundCost !== null) minCost = Math.min(minCost, t.groundCost);
  if (!Number.isFinite(minCost)) minCost = 1;

  const cost: CostFn = (i) => {
    const terrainCost = defs.terrainTypes[grid.terrain[i]].groundCost;
    // The start tile and the goal (including the whole footprint of a structure on the
    // goal tile, e.g. the enemy HQ) are always enterable.
    if (i === si || i === gi || (goalOcc !== 0 && grid.occupancy[i] === goalOcc)) {
      return terrainCost ?? minCost;
    }
    if (grid.occupancy[i] !== 0) return null;
    return terrainCost;
  };
  const tiles = astar(grid, si, gi, cost, minCost);
  return tiles && toCentres(grid, tiles, si);
}

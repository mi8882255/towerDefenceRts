/**
 * Phase 10a: fog of war — what one side can see. Pure function of the state, no memory, never
 * read by the simulation itself (the core is unchanged): UI (renderer / picking) and AI views use it.
 * Exception (14a.3): orders.attackVisible reads rules.fog through entityInVision (deterministic: rules.fog is
 * fixed in network games; single-player may toggle it).
 *
 * Tiles: a tile is visible when its centre is within `detectionRange + 1` of an own completed
 * entity (edge of a building footprint, else centre), or lies in an own build zone (fog
 * 'territory'). Own entities always mark the tile(s) they stand on (also structures under
 * construction, which are not observers).
 * Entities: own — always. Enemy — when one of its tiles is visible and, if its effective stealth
 * is > 0 (stealthy unit, camouflaged ambush, hidden camouflaged structure — 13c), an own completed observer detects it
 * (`effectiveStealth <= detectionAccuracy` within `detectionRange`, as in combat).
 */
import type { Fog, Side } from './schema';
import type { DefIndex, Entity, EntityId, GameState, Grid } from './types';
import type { World } from './schema';
import { effectiveStealth, entityStat, makeStatContext } from './stats';
import { entityDist } from './combat';

export interface VisibilitySource {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  readonly state: GameState;
}

export interface Visibility {
  /** index y * width + x: 0 hidden, 1 visible */
  tiles: Uint8Array;
  /** ids of entities `side` sees (own included) */
  entities: Set<EntityId>;
}

/** Extra tiles seen around an observer beyond its detection range. */
export const VISION_MARGIN = 1;

export function computeVisibility(src: VisibilitySource, side: Side, fog: Fog): Visibility {
  const { grid, state, world } = src;
  const W = grid.width, H = grid.height;
  const tiles = new Uint8Array(W * H);
  const entities = new Set<EntityId>();
  const all: Entity[] = [];
  for (const k in state.entities) all.push(state.entities[k]);

  if (fog === 'off') {
    tiles.fill(1);
    // Phase 14a: enemy construction plans stay unknown even without fog.
    for (const e of all) if (e.side === side || !e.planned) entities.add(e.id);
    return { tiles, entities };
  }

  if (fog === 'territory') {
    for (const z of world.map.buildZones) {
      if (z.side !== side) continue;
      const x0 = Math.max(0, z.rect.x), x1 = Math.min(W, z.rect.x + z.rect.w);
      const y0 = Math.max(0, z.rect.y), y1 = Math.min(H, z.rect.y + z.rect.h);
      for (let y = y0; y < y1; y++) tiles.fill(1, y * W + x0, y * W + x1);
    }
  }

  const ctx = makeStatContext(src.world, src.defs, grid, state);
  const observers: { e: Entity; r: number; acc: number }[] = [];
  for (const e of all) {
    if (e.side !== side) continue;
    entities.add(e.id);
    markOwn(tiles, W, H, e);
    if (e.buildRemaining > 0) continue;
    const r = entityStat(ctx, e, 'detectionRange');
    observers.push({ e, r, acc: entityStat(ctx, e, 'detectionAccuracy') });
    markCircle(tiles, W, H, e, r + VISION_MARGIN);
  }

  for (const e of all) {
    if (e.side === side || !onVisibleTile(tiles, W, H, e)) continue;
    const stealth = effectiveStealth(ctx, e);
    if (stealth > 0 && !observers.some((o) => o.acc >= stealth && entityDist(o.e, e) <= o.r)) continue;
    entities.add(e.id);
  }
  return { tiles, entities };
}

/** Tile of a point, clamped into the map. */
function tileIndex(W: number, H: number, x: number, y: number): number {
  const tx = Math.min(W - 1, Math.max(0, Math.floor(x)));
  const ty = Math.min(H - 1, Math.max(0, Math.floor(y)));
  return ty * W + tx;
}

function markOwn(tiles: Uint8Array, W: number, H: number, e: Entity): void {
  if (!e.tile) { tiles[tileIndex(W, H, e.x, e.y)] = 1; return; }
  const t = e.tile;
  for (let y = Math.max(0, t.y); y < Math.min(H, t.y + t.h); y++) {
    for (let x = Math.max(0, t.x); x < Math.min(W, t.x + t.w); x++) tiles[y * W + x] = 1;
  }
}

/** Tiles whose centre is within r of the entity's shape (footprint rectangle or centre point). */
function markCircle(tiles: Uint8Array, W: number, H: number, e: Entity, r: number): void {
  const bx0 = e.tile ? e.tile.x : e.x, by0 = e.tile ? e.tile.y : e.y;
  const bx1 = e.tile ? e.tile.x + e.tile.w : e.x, by1 = e.tile ? e.tile.y + e.tile.h : e.y;
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(bx0 - r - 0.5)), x1 = Math.min(W - 1, Math.ceil(bx1 + r - 0.5));
  const y0 = Math.max(0, Math.floor(by0 - r - 0.5)), y1 = Math.min(H - 1, Math.ceil(by1 + r - 0.5));
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5;
    const dy = cy < by0 ? by0 - cy : cy > by1 ? cy - by1 : 0;
    const dy2 = dy * dy;
    if (dy2 > r2) continue;
    const row = y * W;
    for (let x = x0; x <= x1; x++) {
      const cx = x + 0.5;
      const dx = cx < bx0 ? bx0 - cx : cx > bx1 ? cx - bx1 : 0;
      if (dx * dx + dy2 <= r2) tiles[row + x] = 1;
    }
  }
}

/** Any tile of the entity (footprint, else the centre tile) is visible. */
function onVisibleTile(tiles: Uint8Array, W: number, H: number, e: Entity): boolean {
  if (!e.tile) return tiles[tileIndex(W, H, e.x, e.y)] === 1;
  const t = e.tile;
  for (let y = Math.max(0, t.y); y < Math.min(H, t.y + t.h); y++) {
    for (let x = Math.max(0, t.x); x < Math.min(W, t.x + t.w); x++) if (tiles[y * W + x]) return true;
  }
  return false;
}

/** Is world point (x, y) on a visible tile (outside the map: false). */
export function visibleAt(vis: Visibility, grid: { width: number; height: number }, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return false;
  return vis.tiles[Math.floor(y) * grid.width + Math.floor(x)] === 1;
}

/**
 * 14a.3: does `side` see enemy entity t under `fog` — the same rule as computeVisibility, for one entity
 * (no full tile map): fog 'off' = always; otherwise one of t's tiles is in an own build zone ('territory'),
 * under an own entity, or within detectionRange + VISION_MARGIN of an own completed observer. Stealth is
 * NOT checked here (callers add detection when effectiveStealth > 0). A plan (phase 14) is never seen.
 */
export function entityInVision(src: VisibilitySource, side: Side, fog: Fog, t: Entity): boolean {
  if (t.planned && t.side !== side) return false;
  if (fog === 'off' || t.side === side) return true;
  const { grid, state, world } = src;
  const W = grid.width, H = grid.height;
  const tiles: number[] = [];
  if (t.tile) {
    for (let y = Math.max(0, t.tile.y); y < Math.min(H, t.tile.y + t.tile.h); y++) {
      for (let x = Math.max(0, t.tile.x); x < Math.min(W, t.tile.x + t.tile.w); x++) tiles.push(y * W + x);
    }
  } else tiles.push(tileIndex(W, H, t.x, t.y));
  if (fog === 'territory') {
    for (const z of world.map.buildZones) {
      if (z.side !== side) continue;
      for (const i of tiles) {
        const x = i % W, y = (i - x) / W;
        if (x >= z.rect.x && x < z.rect.x + z.rect.w && y >= z.rect.y && y < z.rect.y + z.rect.h) return true;
      }
    }
  }
  const ctx = makeStatContext(src.world, src.defs, grid, state);
  for (const k in state.entities) {
    const o = state.entities[k];
    if (o.side !== side) continue;
    for (const i of tiles) {
      const x = i % W, y = (i - x) / W;
      if (onOwnTile(o, x, y)) return true;
    }
    if (o.buildRemaining > 0) continue;
    const r = entityStat(ctx, o, 'detectionRange') + VISION_MARGIN;
    for (const i of tiles) {
      const x = i % W, y = (i - x) / W;
      if (shapeDist2(o, x + 0.5, y + 0.5) <= r * r) return true;
    }
  }
  return false;
}

/** Tile (x, y) is under o (its footprint, else its centre tile). */
function onOwnTile(o: Entity, x: number, y: number): boolean {
  if (!o.tile) return Math.floor(o.x) === x && Math.floor(o.y) === y;
  return x >= o.tile.x && x < o.tile.x + o.tile.w && y >= o.tile.y && y < o.tile.y + o.tile.h;
}

/** Squared distance from point (cx, cy) to o's shape (footprint rectangle or centre point), as markCircle. */
function shapeDist2(o: Entity, cx: number, cy: number): number {
  const bx0 = o.tile ? o.tile.x : o.x, by0 = o.tile ? o.tile.y : o.y;
  const bx1 = o.tile ? o.tile.x + o.tile.w : o.x, by1 = o.tile ? o.tile.y + o.tile.h : o.y;
  const dx = cx < bx0 ? bx0 - cx : cx > bx1 ? cx - bx1 : 0;
  const dy = cy < by0 ? by0 - cy : cy > by1 ? cy - by1 : 0;
  return dx * dx + dy * dy;
}

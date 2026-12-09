/** Uniform-grid spatial hash for radius queries (target acquisition, splash). */
import type { Entity } from './types';

// Offset keeps slightly negative cell coords (e.g. stray projectiles) distinct and non-negative.
const OFFSET = 1 << 15;
const cellKey = (cx: number, cy: number) => (cy + OFFSET) * (OFFSET * 2) + (cx + OFFSET);

export class SpatialHash {
  private buckets = new Map<number, Entity[]>();

  constructor(readonly cellSize: number) {
    if (!(cellSize > 0)) throw new RangeError('SpatialHash: cellSize must be > 0');
  }

  clear(): void {
    this.buckets.clear();
  }

  /** Inserts by centre position. Re-insert after clear() when entities move. */
  insert(e: Entity): void {
    const k = cellKey(Math.floor(e.x / this.cellSize), Math.floor(e.y / this.cellSize));
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, (b = []));
    b.push(e);
  }

  /** Entities whose centre is within r of (x, y), sorted by id (deterministic order). */
  queryRadius(x: number, y: number, r: number): Entity[] {
    const out: Entity[] = [];
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs), x1 = Math.floor((x + r) / cs);
    const y0 = Math.floor((y - r) / cs), y1 = Math.floor((y + r) / cs);
    const r2 = r * r;
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const b = this.buckets.get(cellKey(cx, cy));
        if (!b) continue;
        for (const e of b) {
          const dx = e.x - x, dy = e.y - y;
          if (dx * dx + dy * dy <= r2) out.push(e);
        }
      }
    }
    return out.sort((a, b) => a.id - b.id);
  }
}

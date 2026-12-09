import { describe, expect, it } from 'vitest';
import { SpatialHash } from '../src/core/spatial';
import type { Entity } from '../src/core/types';

const ent = (id: number, x: number, y: number): Entity => ({
  id, kind: 'unit', defId: 'soldier', side: 'enemy', x, y, layer: 'ground',
  hp: 1, angle: 0, weapons: [], ammo: {}, upgrades: [], buildRemaining: 0,
});

describe('SpatialHash', () => {
  it('returns entities within radius, sorted by id', () => {
    const h = new SpatialHash(2);
    const es = [ent(5, 1, 1), ent(2, 3.9, 1), ent(3, 10, 10), ent(1, 1, 4), ent(4, -0.5, 1)];
    for (const e of es) h.insert(e);
    expect(h.queryRadius(1, 1, 3).map((e) => e.id)).toEqual([1, 2, 4, 5]);
    expect(h.queryRadius(1, 1, 2.9).map((e) => e.id)).toEqual([2, 4, 5]);
    expect(h.queryRadius(10, 10, 0).map((e) => e.id)).toEqual([3]);
    expect(h.queryRadius(20, 20, 5)).toEqual([]);
  });

  it('matches brute force on random data', () => {
    const h = new SpatialHash(3);
    const es: Entity[] = [];
    let s = 12345;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 1; i <= 300; i++) es.push(ent(i, rnd() * 50, rnd() * 50));
    es.forEach((e) => h.insert(e));
    for (let q = 0; q < 50; q++) {
      const x = rnd() * 50, y = rnd() * 50, r = rnd() * 10;
      const want = es.filter((e) => (e.x - x) ** 2 + (e.y - y) ** 2 <= r * r).map((e) => e.id);
      expect(h.queryRadius(x, y, r).map((e) => e.id)).toEqual(want);
    }
  });

  it('clear empties the hash', () => {
    const h = new SpatialHash(1);
    h.insert(ent(1, 0, 0));
    h.clear();
    expect(h.queryRadius(0, 0, 5)).toEqual([]);
  });
});

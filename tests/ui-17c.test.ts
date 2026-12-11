/** Phase 17c UI helpers. */
import { describe, expect, it } from 'vitest';
import { ControlGroups, centroid, entrenchNotes, extraTrucks, keyPanSpeed, minZoomFor, missingRequires, stockPct, stockTargetOf, trucksOwned, upgradeFacts, upgradeProgress } from '../src/ui/ui17';
import { productionEntries } from '../src/ui/site';
import { Camera } from '../src/render/camera';
import { dictionaries } from '../src/i18n';
import type { DefIndex, Entity, GameState } from '../src/core/types';

describe('upgrades', () => {
  it('lists missing requirements, counting entity upgrades', () => {
    const u = { requires: ['a', 'b', 'c'] };
    expect(missingRequires(u, ['a'], ['c'])).toEqual(['b']);
    expect(missingRequires(u, ['a', 'b', 'c'])).toEqual([]);
  });
  it('progress and facts', () => {
    expect(upgradeProgress({ upgradeTime: 20 }, { upgradeId: 'x', remaining: 5, materialsNeeded: 0 })).toBe(0.75);
    expect(upgradeProgress({ upgradeTime: 0 }, { upgradeId: 'x', remaining: 5, materialsNeeded: 0 })).toBe(0);
    expect(upgradeFacts({ upgradeTime: 0, materials: 0 }).timed).toBe(false);
    expect(upgradeFacts({ upgradeTime: 3, materials: 0 }).timed).toBe(true);
  });
});

describe('trucks', () => {
  const state = { entities: {
    1: { id: 1, kind: 'building' }, 2: { id: 2, kind: 'unit', homeId: 1, hp: 5 }, 3: { id: 3, kind: 'unit', homeId: 1, hp: 0 }, 4: { id: 4, kind: 'unit', homeId: 9, hp: 5 },
  } } as unknown as GameState;
  it('counts alive trucks of a home', () => expect(trucksOwned(state, 1)).toBe(1));
  it('extraTrucks', () => {
    const b = { truckUnit: 'tr', maxExtraTrucks: 2, truckCount: 3 } as never;
    const e = { buildRemaining: 0, extraTrucks: 2 } as Entity;
    const r = extraTrucks(b, e, { cost: 80 } as never);
    expect(r).toMatchObject({ show: true, full: true, target: 5, cost: 80 });
    expect(extraTrucks({ truckUnit: 'tr', maxExtraTrucks: 0 } as never, e, undefined).show).toBe(false);
    expect(extraTrucks(b, { buildRemaining: 3 } as Entity, undefined).show).toBe(false);
  });
});

describe('production slots', () => {
  it('first N items of a site are active', () => {
    const defs = { units: new Map([['u', { produceTime: 10 }]]), buildings: new Map([['bar', { productionSlots: 2 }]]) } as unknown as DefIndex;
    const state = { entities: { 7: { defId: 'bar' }, 8: { defId: 'bar' } }, sides: { player: { production: [
      { site: '7', unitId: 'u', left: 5 }, { site: '7', unitId: 'u', left: 8 }, { site: '7', unitId: 'u', left: 10 }, { site: '8', unitId: 'u', left: 1 },
    ] } } } as unknown as GameState;
    expect(productionEntries(state, defs, 'player').map((p) => p.active)).toEqual([true, true, false, true]);
  });
});

describe('stock target & notes', () => {
  it('default and pct', () => {
    expect(stockTargetOf({})).toBe(1);
    expect(stockTargetOf({ stockTarget: 0.25 })).toBe(0.25);
    expect(stockPct(0.75)).toBe(75);
  });
  it('entrench notes', () => {
    expect(entrenchNotes(true, [{ camo: true, armed: true }])).toEqual({ camo: true, observer: false });
    expect(entrenchNotes(false, [{ camo: true, armed: false }])).toEqual({ camo: false, observer: true });
    expect(entrenchNotes(true, [{ camo: false, armed: true }]).camo).toBe(false);
  });
});

describe('control groups', () => {
  it('assign, prune dead, double tap', () => {
    const g = new ControlGroups();
    g.assign(1, [1, 2, 3]);
    expect(g.get(1, (id) => id !== 2)).toEqual([1, 3]);
    expect(g.has(2, () => true)).toBe(false);
    expect(g.tap(1, 1000)).toBe('select');
    expect(g.tap(1, 1200)).toBe('center');
    expect(g.tap(1, 1300)).toBe('select');
    expect(g.tap(1, 2000)).toBe('select');
    g.assign(1, []);
    expect(g.has(1, () => true)).toBe(false);
  });
  it('centroid', () => {
    expect(centroid([])).toBeNull();
    expect(centroid([{ x: 0, y: 0 }, { x: 4, y: 2 }])).toEqual({ x: 2, y: 1 });
  });
});

describe('big maps', () => {
  it('min zoom lets a 400x400 map fit but keeps 0.35 for small maps', () => {
    expect(minZoomFor(60, 40, 1200, 800)).toBe(0.35);
    const z = minZoomFor(400, 400, 1200, 800);
    expect(z).toBeLessThan(0.1);
    expect(400 * 24 * z).toBeLessThanOrEqual(800);
  });
  it('camera honours minZoom', () => {
    const c = new Camera();
    c.setViewport(1200, 800);
    c.minZoom = minZoomFor(400, 400, 1200, 800);
    c.fit(400, 400);
    expect(c.zoom).toBeLessThan(0.35);
    c.zoomAt(100, 100, 0.0001);
    expect(c.zoom).toBeCloseTo(c.minZoom);
  });
  it('shift pans faster', () => expect(keyPanSpeed(900, true)).toBeGreaterThan(keyPanSpeed(900, false)));
});

describe('i18n 17', () => {
  it('ru/uk cover en keys', () => {
    const d = dictionaries();
    for (const k of Object.keys(d.en).filter((k) => /^(up17|truck17|prod17|ord17|req17|stock17)\./.test(k))) {
      expect(d.ru[k], k).toBeTruthy();
      expect(d.uk[k], k).toBeTruthy();
    }
  });
});

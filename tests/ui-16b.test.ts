/** Phase 16b UI helpers: terrain works, line drag, camouflage quality, building rally, artillery notes. */
import { describe, expect, it } from 'vitest';
import { artilleryRuleNotes, camoQuality, dragLine, hasBuildingRally, isTerrainWork, terrainWorkValid } from '../src/ui/terrain-work';
import type { DefIndex, Entity, Grid } from '../src/core/types';

const defs = { terrainTypes: [{ id: 'grass' }, { id: 'forest' }, { id: 'road' }], buildings: new Map([['bar', { kind: 'barracks' }], ['hq', { kind: 'hq' }]]) } as unknown as DefIndex;
const grid = (terrain: number[], occ: number[] = terrain.map(() => 0)): Grid => ({ width: 3, height: 1, terrain: Uint8Array.from(terrain), occupancy: Int32Array.from(occ) } as unknown as Grid);
const road = { kind: 'terrain', w: 1, h: 1, terrainWork: { to: 'road', from: ['grass', 'forest'] } } as never;

describe('terrain works', () => {
  it('is recognised by kind + terrainWork', () => {
    expect(isTerrainWork(road)).toBe(true);
    expect(isTerrainWork({ kind: 'depot' })).toBe(false);
    expect(isTerrainWork(undefined)).toBe(false);
  });
  it('valid only on from-terrain, free tiles, in bounds', () => {
    const g = grid([0, 2, 1], [0, 0, 7]);
    expect(terrainWorkValid(g, defs, road, 0, 0)).toBe(true);
    expect(terrainWorkValid(g, defs, road, 1, 0)).toBe(false); // already road
    expect(terrainWorkValid(g, defs, road, 2, 0)).toBe(false); // occupied
    expect(terrainWorkValid(g, defs, road, 3, 0)).toBe(false);
    expect(terrainWorkValid(g, defs, road, 0, 1)).toBe(false);
  });
});

describe('dragLine', () => {
  it('single tile', () => expect(dragLine(2, 2, 2, 2)).toEqual([{ x: 2, y: 2 }]));
  it('straight horizontal, either direction', () => {
    expect(dragLine(0, 0, 2, 0).map((p) => p.x)).toEqual([0, 1, 2]);
    expect(dragLine(2, 0, 0, 0).map((p) => p.x)).toEqual([2, 1, 0]);
  });
  it('L shape: longer axis first, no duplicate corner', () => {
    expect(dragLine(0, 0, 2, 1)).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 1 }]);
    expect(dragLine(0, 0, 1, -2)).toEqual([{ x: 0, y: 0 }, { x: 0, y: -1 }, { x: 0, y: -2 }, { x: 1, y: -2 }]);
  });
});

describe('camoQuality', () => {
  it('maps camoRevealMul', () => {
    expect(camoQuality({ camoRevealMul: null })).toBe('impossible');
    expect(camoQuality({ camoRevealMul: 0.4 })).toBe('good');
    expect(camoQuality({ camoRevealMul: 1.6 })).toBe('poor');
    expect(camoQuality({})).toBe('normal');
    expect(camoQuality({ camoRevealMul: 1 })).toBe('normal');
  });
});

describe('building rally / artillery notes', () => {
  const ent = (o: Partial<Entity>) => ({ side: 'player', kind: 'building', defId: 'bar', buildRemaining: 0, hp: 10, ...o }) as Entity;
  it('rally only for finished own barracks / airfield', () => {
    expect(hasBuildingRally(defs, ent({}), 'player')).toBe(true);
    expect(hasBuildingRally(defs, ent({ side: 'enemy' }), 'player')).toBe(false);
    expect(hasBuildingRally(defs, ent({ buildRemaining: 2 }), 'player')).toBe(false);
    expect(hasBuildingRally(defs, ent({ defId: 'hq' }), 'player')).toBe(false);
    expect(hasBuildingRally(defs, ent({ planned: true }), 'player')).toBe(false);
  });
  it('notes are rules-driven', () => {
    expect(artilleryRuleNotes({ friendlyDugInMul: 1, autoTargetClearance: 0 })).toEqual([]);
    expect(artilleryRuleNotes({ friendlyDugInMul: 0.25, autoTargetClearance: 3 }).map((n) => n.key)).toEqual(['art.ffDugIn', 'art.clearance']);
  });
});

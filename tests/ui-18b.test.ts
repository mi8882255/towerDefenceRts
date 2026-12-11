import { describe, expect, it } from 'vitest';
import { cycleNext, fuelVerdict, pathFuelCost, placeBlockReason, strandedUnits, truckStats, worstVerdict, reachRing } from '../src/ui/ui18';
import { localizeReason } from '../src/i18n/reasons';

const defs: any = {
  terrainTypes: [
    { id: 'grass', isRoad: false, buildable: true, groundCost: 1, moveCost: { wheeled: 2, tracked: 1 } },
    { id: 'road', isRoad: true, buildable: false, groundCost: 1 },
    { id: 'mountain', isRoad: false, buildable: false, groundCost: 3 },
  ],
  units: new Map<string, any>([
    ['tank', { id: 'tank', behavior: 'assault', fuel: 100, fuelUse: 2, retreatFuel: 0.25, ammoCapacity: 10, infiniteAmmo: false, movement: 'ground', mobility: 'tracked' }],
    ['truck', { id: 'truck', behavior: 'supply', fuel: 0, fuelUse: 0, ammoCapacity: 0, infiniteAmmo: false }],
  ]),
};
const grid = (terrain: number[], width = terrain.length): any => ({ width, height: terrain.length / width, terrain: Uint8Array.from(terrain), occupancy: new Uint32Array(terrain.length) });

describe('fuel estimate', () => {
  it('burns length x terrain cost x fuelUse', () => {
    const g = grid([0, 0, 1, 1]);
    // wheeled: grass costs 2, road 1; path to tile centres 1.5 then 3.5
    const c = pathFuelCost(g, defs, 'wheeled', { x: 0.5, y: 0.5 }, [{ x: 1.5, y: 0.5 }, { x: 3.5, y: 0.5 }], 3);
    expect(c).toBeCloseTo((1 * 2 + 2 * 1) * 3);
  });
  it('classifies ok / low / dry', () => {
    expect(fuelVerdict(100, 100, 10, 0.25).state).toBe('ok');
    const low = fuelVerdict(100, 100, 80, 0.25);
    expect(low.state).toBe('low');
    expect(low.pct).toBeCloseTo(0.2);
    expect(fuelVerdict(100, 100, 100, 0.25).state).toBe('dry');
    expect(fuelVerdict(100, 100, 150, 0.25).pct).toBe(0);
    expect(fuelVerdict(100, 100, 80, 0.25, false).state).toBe('ok');
  });
  it('worst of a group', () => {
    const a = fuelVerdict(100, 100, 10, 0.25), b = fuelVerdict(50, 100, 30, 0.25), c = fuelVerdict(10, 100, 30, 0.25);
    expect(worstVerdict([a, b])!.state).toBe('low');
    expect(worstVerdict([a, b, c])!.state).toBe('dry');
    expect(worstVerdict([])).toBeNull();
  });
  it('reach ring radii', () => {
    const rules: any = { fuel: { enabled: true }, infiniteAmmo: false };
    const r = reachRing(rules, defs.units.get('tank'), { x: 5, y: 6, fuel: 80 } as any)!;
    expect(r.empty).toBe(40);
    expect(r.retreat).toBe(27.5);
    expect(reachRing({ ...rules, fuel: { enabled: false } }, defs.units.get('tank'), { x: 0, y: 0, fuel: 80 } as any)).toBeNull();
  });
});

describe('placement reason', () => {
  const world: any = { map: { buildZones: [{ side: 'blue', rect: { x: 0, y: 0, w: 2, h: 1 } }] } };
  const g = grid([0, 0, 0, 2, 1], 5);
  it('tells why', () => {
    expect(placeBlockReason(g, defs, world, 'blue', 0, 0, 1, 1)).toBeNull();
    expect(placeBlockReason(g, defs, world, 'blue', 3, 0, 1, 1)).toBe('terrain not buildable');
    expect(placeBlockReason(g, defs, world, 'blue', 2, 0, 1, 1)).toBe('outside build zone');
    g.occupancy[0] = 5;
    expect(placeBlockReason(g, defs, world, 'blue', 0, 0, 1, 1)).toBe('occupied');
    expect(placeBlockReason(g, defs, world, 'blue', 9, 0, 1, 1)).toBe('cannot place here');
  });
  it('is localised', () => {
    for (const r of ['terrain not buildable', 'occupied', 'outside build zone', 'no spotter sees the target']) {
      expect(localizeReason(r, 'ru')).not.toBe(r);
      expect(localizeReason(r, 'uk')).not.toBe(r);
    }
  });
});

describe('stranded units and trucks', () => {
  const ent = (id: number, o: any): any => ({ id, kind: 'unit', side: 'blue', hp: 10, x: id, y: id, ammo: { a: 5 }, state: 'idle', defId: 'tank', ...o });
  const state: any = { entities: {
    1: ent(1, { fuel: 0 }), 2: ent(2, { fuel: 50 }), 3: ent(3, { fuel: 50, ammo: { a: 0 } }),
    4: ent(4, { fuel: 0, side: 'red' }), 5: ent(5, { defId: 'truck', state: 'delivering', ammo: {} }), 6: ent(6, { defId: 'truck' }), 7: ent(7, { defId: 'truck', state: 'returning' }),
  } };
  const rules: any = { fuel: { enabled: true }, infiniteAmmo: false };
  it('finds dry units', () => {
    const s = strandedUnits(state, defs, rules, 'blue', false);
    expect(s.map((u) => `${u.id}${u.kind}`)).toEqual(['1fuel', '3ammo']);
  });
  it('counts trucks', () => {
    const t = truckStats(state, defs, 'blue');
    expect(t).toMatchObject({ total: 3, busy: 1, returning: 1, idle: 1, saturated: false });
    state.entities[6].state = 'loading';
    state.entities[7].state = 'delivering';
    expect(truckStats(state, defs, 'blue').saturated).toBe(true);
  });
  it('cycles', () => {
    expect(cycleNext([4, 7], null)).toBe(4);
    expect(cycleNext([4, 7], 4)).toBe(7);
    expect(cycleNext([4, 7], 7)).toBe(4);
    expect(cycleNext([], 1)).toBeNull();
  });
});

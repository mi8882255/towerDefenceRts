/*
 * Phase 23c: the ScriptedAi uses the supply tools (ARCHITECTURE.md "23c — решения"): supply links along the route, priorities
 * (front depot high, rear low, far group high), trucks attached to far groups, heavy trucks for long rear legs; noSupplyTools = none.
 */
import { describe, it, expect } from 'vitest';
import { ScriptedAi } from '../src/ai/scripted';
import type { AiArmyUnit, AiLogiTruck, AiStructure, AiView } from '../src/ai/types';
import type { Command } from '../src/core/types';

type WaveLike = { ids: Set<number>; n0: number; lane: null; wps: []; wp: number; at: number; sp?: { x: number; y: number; arc: number }; committed?: boolean; trucks?: number[] };
type Priv = {
  g: unknown; supply: number; waves: WaveLike[];
  geoOf(v: AiView): unknown;
  supplyTools(v: AiView, bi: Map<string, AiView['buildings'][number]>, cmds: Command[]): void;
  buyHeavy(v: AiView, bi: Map<string, AiView['buildings'][number]>, cmds: Command[], spend: (c: number) => boolean): void;
};
const priv = (ai: ScriptedAi) => ai as unknown as Priv;

const buildings = [
  { id: 'factory', cost: 0, kind: 'factory', w: 2, h: 2 },
  { id: 'depot', cost: 0, kind: 'depot', w: 2, h: 2 },
] as AiView['buildings'];
const bi = new Map(buildings.map((b) => [b.id, b]));

/** A straight 300-tile route along y = 10 (HQ at x 2, opponent HQ at x 298). */
function view(o: { structures: AiStructure[]; army?: AiArmyUnit[]; trucks?: AiLogiTruck[]; logi?: Partial<NonNullable<AiView['logi']>> }): AiView {
  return {
    side: 'player', time: 500, money: 1000, hq: { x: 2, y: 10 }, enemyHq: { x: 298, y: 10 },
    route: Array.from({ length: 36 }, (_, i) => [10 + 8 * i, 10] as [number, number]),
    rts: { crews: true, prod: 4 }, buildings,
    mine: { structures: o.structures, units: {}, squads: [], army: o.army ?? [] },
    logi: { att: true, links: true, prio: true, trucks: o.trucks ?? [], ...o.logi },
  } as unknown as AiView;
}
function prep(ai: ScriptedAi, v: AiView) {
  const p = priv(ai);
  p.g = p.geoOf(v);
  return p;
}
const run = (ai: ScriptedAi, v: AiView) => { const cmds: Command[] = []; prep(ai, v).supplyTools(v, bi, cmds); return cmds; };

const fac: AiStructure = { id: 1, def: 'factory', x: 5, y: 14 };
const d1: AiStructure = { id: 2, def: 'depot', x: 70, y: 12 };
const d2: AiStructure = { id: 3, def: 'depot', x: 140, y: 9 };
const off: AiStructure = { id: 4, def: 'depot', x: 100, y: 80, ln: 2 }; // an old lane's depot, still linked

describe('23c: supply links and priorities', () => {
  it('chains factory → depot → depot along the route, unlinks an off-route depot; nothing with noSupplyTools / rules off', () => {
    const links = run(new ScriptedAi({ tauntChance: 0 }), view({ structures: [fac, d1, d2, off], logi: { att: undefined, prio: undefined } }));
    expect(links).toEqual([
      { type: 'setSupplyLink', side: 'player', fromId: 1, toId: 2 },
      { type: 'setSupplyLink', side: 'player', fromId: 2, toId: 3 },
      { type: 'setSupplyLink', side: 'player', fromId: 4, toId: null },
    ]);
    // already linked: nothing to do
    expect(run(new ScriptedAi({ tauntChance: 0 }), view({ structures: [{ ...fac, ln: 2 }, { ...d1, ln: 3 }, d2], logi: { att: undefined, prio: undefined } }))).toEqual([]);
    expect(run(new ScriptedAi({ tauntChance: 0, noSupplyTools: true }), view({ structures: [fac, d1, d2, off] }))).toEqual([]);
    expect(run(new ScriptedAi({ tauntChance: 0 }), view({ structures: [fac, d1, d2, off], logi: { att: undefined, links: undefined, prio: undefined } }))).toEqual([]);
  });

  it('a link command is not repeated every think while the view does not show it (silent rejection)', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    const v = view({ structures: [fac, d1], logi: { att: undefined, prio: undefined } });
    expect(run(ai, v)).toHaveLength(1);
    expect(run(ai, v)).toHaveLength(0);
    expect(run(ai, { ...v, time: 700 })).toHaveLength(1);
  });

  it('front depot high, depots 60+ route tiles behind it low', () => {
    const cmds = run(new ScriptedAi({ tauntChance: 0 }), view({ structures: [fac, d1, d2], logi: { att: undefined, links: undefined } }));
    expect(cmds).toEqual([
      { type: 'setSupplyPriority', side: 'player', entityIds: [3], priority: 'high' },
      { type: 'setSupplyPriority', side: 'player', entityIds: [2], priority: 'low' },
    ]);
  });
});

describe('23c: attached trucks', () => {
  const army: AiArmyUnit[] = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, def: 'tank', x: 200 + i, y: 10 }));
  const trucks: AiLogiTruck[] = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: 50 + i, x: 60 + 10 * i, y: 10, c: 80 })),
    { id: 70, x: 190, y: 10, c: 100, h: true as const }, // heavy: never attached
  ];
  it('a far group of 10 gets ceil(10/8) = 2 trucks (nearest first), the pool keeps the rest; a dissolved group releases them', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    priv(ai).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 10, lane: null, wps: [], wp: 0, at: 0, committed: true }];
    const v = view({ structures: [fac, d1], army, trucks, logi: { links: undefined, prio: undefined } });
    const cmds = run(ai, v);
    expect(cmds).toEqual([{ type: 'attachTrucks', side: 'player', truckIds: [57, 56], unitIds: army.map((a) => a.id) }]);
    // the wave is gone: its trucks (shown attached now) go back to the pool
    priv(ai).waves = [];
    const v2 = view({ structures: [fac, d1], army, trucks: trucks.map((t) => (t.id === 56 || t.id === 57 ? { ...t, a: 10 } : t)), logi: { links: undefined, prio: undefined } });
    expect(run(ai, v2)).toEqual([{ type: 'attachTrucks', side: 'player', truckIds: [56, 57], unitIds: null }]);
  });

  it('no attachment with too few trucks (pool of 6 kept) or a group next to a depot', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    priv(ai).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 10, lane: null, wps: [], wp: 0, at: 0, committed: true }];
    expect(run(ai, view({ structures: [fac, d1], army, trucks: trucks.slice(0, 6), logi: { links: undefined, prio: undefined } }))).toEqual([]);
    const near = army.map((a) => ({ ...a, x: 72, y: 12 }));
    priv(ai).waves = [{ ids: new Set(near.map((a) => a.id)), n0: 10, lane: null, wps: [], wp: 0, at: 0 }];
    expect(run(ai, view({ structures: [fac, d1], army: near, trucks, logi: { links: undefined, prio: undefined } }))).toEqual([]);
  });
});

describe('23c: heavy trucks', () => {
  const buy = (structures: AiStructure[], n = 0) => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    const v = view({ structures, logi: { heavy: { id: 'heavy_truck', cost: 180, n } } });
    const cmds: Command[] = [];
    prep(ai, v).buyHeavy(v, bi, cmds, () => true);
    return cmds;
  };
  it('one heavy once a road-side depot stands 60+ route tiles out, bought at the rear factory; none when the depot is off the road', () => {
    expect(buy([{ ...fac, rd: 1 }, { ...d1, rd: 2 }])).toEqual([{ type: 'spawnUnit', side: 'player', unitId: 'heavy_truck', fromId: 1 }]);
    expect(buy([{ ...fac, rd: 1 }, { ...d1, rd: 9 }])).toEqual([]);
    expect(buy([{ ...fac, rd: 1 }, { ...d1, rd: 2 }], 1)).toEqual([]); // already have the one wanted
    // 140 tiles out: 1 + floor(80 / 70) = 2
    expect(buy([{ ...fac, rd: 1 }, { ...d1, rd: 2 }, { ...d2, rd: 3 }], 1)).toHaveLength(1);
  });
});

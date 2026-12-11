import { describe, it, expect } from 'vitest';
import rawDuel from '../src/content/duel/01-crossroads.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { buildAiView } from '../src/ai/view';
import type { Command } from '../src/core/types';
import { ScriptedAi } from '../src/ai/scripted';
import type { AiArmyUnit, AiUnitInfo } from '../src/ai/types';

type Priv = {
  g: { pts: [number, number][]; arcs: number[]; L: number } | null;
  fuelOk(a: AiArmyUnit, info: AiUnitInfo | undefined, x: number, y: number): boolean;
  resupOk(id: number, t: number): boolean;
  noteResup(id: number, t: number): void;
  noteLost(x: number, y: number, t: number, n: number): void;
  lostNear(x: number, y: number, t: number): boolean;
  depotSafe(x: number, y: number, t: number): boolean;
  foeTowers: Map<string, { x: number; y: number; r: number; at: number }>;
  foeStands: { x: number; y: number; n: number; at: number }[];
};
const priv = (ai: ScriptedAi) => ai as unknown as Priv;
const tank = { id: 'tank', fuel: 120, fu: 1 } as AiUnitInfo;
const unit = (f: number, x = 0, y = 0): AiArmyUnit => ({ id: 1, def: 'tank', x, y, f });

describe('phase 19b: AI adapts to the 19a core', () => {
  it('fuelOk never asks for more than a share of a full tank, and a full tank is always enough (no reserve ping-pong)', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    // a 64-tile leg would need 64 * 1.3 + 36 = 119 of 120: before, 110-118 never counted as ready
    expect(priv(ai).fuelOk(unit(118), tank, 64, 0)).toBe(true);
    expect(priv(ai).fuelOk(unit(110), tank, 64, 0)).toBe(true);
    expect(priv(ai).fuelOk(unit(60), tank, 64, 0)).toBe(false);
    expect(priv(ai).fuelOk(unit(60), tank, 5, 0)).toBe(true);
  });

  it('fuelOk measures the road, not the straight line, on a route map', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    // a U-shaped route: the two points are 10 apart in a straight line but 70 along the road
    priv(ai).g = { pts: [[0, 0], [0, 30], [10, 30], [10, 0]], arcs: [0, 30, 40, 70], L: 70 };
    expect(priv(ai).fuelOk(unit(60, 0, 0), tank, 10, 0)).toBe(false);
    expect(priv(ai).fuelOk(unit(150, 0, 0), { ...tank, fuel: 200 } as AiUnitInfo, 10, 0)).toBe(true);
    priv(ai).g = null;
    expect(priv(ai).fuelOk(unit(60, 0, 0), tank, 10, 0)).toBe(true);
  });

  it('a resupply that gets nowhere backs off (no resupply -> ends -> resupply loop)', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    expect(priv(ai).resupOk(1, 0)).toBe(true);
    priv(ai).noteResup(1, 0);
    expect(priv(ai).resupOk(1, 30)).toBe(false);
    expect(priv(ai).resupOk(1, 45)).toBe(true);
    priv(ai).noteResup(1, 45);
    expect(priv(ai).resupOk(1, 45 + 45)).toBe(false); // the cooldown doubled
    expect(priv(ai).resupOk(1, 45 + 85)).toBe(true);
    priv(ai).noteResup(1, 500); // a long quiet stretch resets it
    expect(priv(ai).resupOk(1, 545)).toBe(true);
  });

  it('a depot spot is avoided where one was lost lately, for longer after repeated losses', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    expect(priv(ai).depotSafe(50, 50, 100)).toBe(true);
    priv(ai).noteLost(50, 50, 100, 1);
    expect(priv(ai).depotSafe(55, 50, 200)).toBe(false);
    expect(priv(ai).depotSafe(80, 50, 200)).toBe(true);
    expect(priv(ai).depotSafe(50, 50, 100 + 500)).toBe(true); // forgotten
    priv(ai).noteLost(51, 50, 700, 1);
    priv(ai).noteLost(50, 50, 700, 1); // third loss: a long penalty
    expect(priv(ai).depotSafe(50, 50, 700 + 800)).toBe(false);
  });

  it('a depot spot stays out of remembered tower reach and clear of standing groups', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    priv(ai).foeTowers.set('100,100', { x: 100, y: 100, r: 14, at: 0 });
    expect(priv(ai).depotSafe(100, 120, 10)).toBe(false); // 20 away < 14 + 12
    expect(priv(ai).depotSafe(100, 140, 10)).toBe(true);
    priv(ai).foeStands.push({ x: 20, y: 20, n: 5, at: 0 });
    expect(priv(ai).depotSafe(30, 30, 10)).toBe(false);
    expect(priv(ai).depotSafe(80, 30, 10)).toBe(true);
  });

  it('enemy aircraft seen: flak goes up next to a forward depot (not only at the HQ), once; none without aircraft', () => {
    const r = validateWorld(structuredClone(rawDuel));
    const world = r.world!;
    world.waves = [];
    const sim = new Simulation(world, 1);
    sim.run(100);
    const mk = (air: number) => {
      const v = buildAiView(sim, 'player');
      v.time = 300; v.money = 5000;
      v.enemy.air = air;
      for (const [i, y] of [28, 36].entries()) v.mine.structures.push({ id: 90010 + i, def: 'flak_tower', x: 6, y, hp: 100 } as never); // the HQ already has its flak
      v.mine.structures.push({ id: 90001, def: 'field_depot', x: Math.round(v.hq!.x + 40), y: Math.round(v.hq!.y), hp: 100 } as never);
      const free = [9101, 9102].map((id, i) => ({ id, def: 'infantry', x: v.hq!.x + i, y: v.hq!.y, o: 'h' as const, bld: true as const }));
      v.mine.army = [...(v.mine.army ?? []), ...free];
      const ai = new ScriptedAi({ tauntChance: 0 });
      (ai as unknown as { builders: Set<number> }).builders = new Set(free.map((a) => a.id));
      return { v, ai };
    };
    const flakDefs = (cmds: Command[], v: ReturnType<typeof buildAiView>) =>
      cmds.filter((c): c is Extract<Command, { type: 'build' }> => c.type === 'build' && v.towers.some((t) => t.id === c.defId && Object.keys(t.dps).some((k) => v.airArmor.includes(k))));
    const calm = mk(0);
    expect(flakDefs(calm.ai.decide(calm.v).commands, calm.v).filter((c) => Math.hypot(c.x - calm.v.hq!.x, c.y - calm.v.hq!.y) > 25)).toEqual([]);
    const air = mk(4);
    const cmds = air.ai.decide(air.v).commands;
    const fwd = flakDefs(cmds, air.v).filter((c) => Math.hypot(c.x - (air.v.hq!.x + 40), c.y - air.v.hq!.y) <= 14);
    expect(fwd.length).toBe(1);
    expect(((air.ai as unknown as { stats: { aaFwd: number } }).stats.aaFwd)).toBe(fwd.length);
  });
});

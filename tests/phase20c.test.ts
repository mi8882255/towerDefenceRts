import { describe, it, expect } from 'vitest';
import type { Command } from '../src/core/types';
import { ScriptedAi } from '../src/ai/scripted';
import type { AiTruck, AiView } from '../src/ai/types';

type Priv = {
  g: { pts: [number, number][]; arcs: number[]; L: number } | null;
  ferry: { truck: number; ids: number[]; site: number; phase: string; dest: [number, number] } | null;
  ferryNext: number;
  stats: Record<string, number>;
  ferryStart(v: AiView, s: { id: number; x: number; y: number }, take: { id: number; x: number; y: number }[], cmds: Command[], safe: (x: number, y: number, pad: number) => boolean): boolean;
  ferryTick(v: AiView, cmds: Command[], full: () => boolean, safe: (x: number, y: number, pad: number) => boolean): Set<number>;
};
const priv = (ai: ScriptedAi) => ai as unknown as Priv;
const truck = (id: number, x: number, o: Partial<AiTruck> = {}): AiTruck => ({ id, x, y: 10, idle: true, res: false, riders: [], cargo: 0, seats: 4, ...o });
const view = (time: number, trucks: AiTruck[], o: { aboard?: number[]; army?: { id: number; x: number; y: number }[]; sites?: { id: number; x: number; y: number }[] } = {}): AiView =>
  ({ side: 'player', time, mine: { trucks, aboard: o.aboard, army: (o.army ?? []).map((a) => ({ def: 'builder', ...a })), structures: (o.sites ?? []).map((s) => ({ def: 'depot', ...s })) } }) as unknown as AiView;
const safe = () => true;
const mk = (L = 300) => {
  const ai = new ScriptedAi({ tauntChance: 0 });
  priv(ai).g = { pts: [[0, 10], [300, 10]], arcs: [0, L], L };
  return ai;
};
const site = { id: 50, x: 200, y: 10 };
const builders = [{ id: 1, x: 5, y: 10 }, { id: 2, x: 6, y: 10 }];
const five = [truck(10, 8), truck(11, 20), truck(12, 30), truck(13, 40), truck(14, 50)];

describe('phase 20c: builders ride a truck to a far plan', () => {
  it('takes the nearest empty free truck, embarks the builders, keeps trucks for logistics', () => {
    const ai = mk();
    const cmds: Command[] = [];
    expect(priv(ai).ferryStart(view(100, five), site, builders, cmds, safe)).toBe(true);
    expect(cmds).toEqual([{ type: 'embark', side: 'player', unitIds: [1, 2], transportId: 10 }]);
    expect(priv(ai).ferry?.dest[0]).toBeLessThan(200); // dropped short of the plan, on the route
    // only the logistics minimum left: no trip
    const ai2 = mk();
    expect(priv(ai2).ferryStart(view(100, five.slice(0, 4)), site, builders, [], safe)).toBe(false);
    // a busy truck is not taken
    const ai3 = mk();
    expect(priv(ai3).ferryStart(view(100, [truck(10, 8, { idle: false }), ...five.slice(1)]), site, builders, [], safe)).toBe(true);
    expect(priv(ai3).ferry?.truck).toBe(11);
  });

  it('only on long routes, and not right after a failed trip', () => {
    const ai = mk(120);
    expect(priv(ai).ferryStart(view(100, five), site, builders, [], safe)).toBe(false);
    const ai2 = mk();
    priv(ai2).ferryNext = 200;
    expect(priv(ai2).ferryStart(view(100, five), site, builders, [], safe)).toBe(false);
  });

  it('no safe drop spot: no trip', () => {
    const ai = mk();
    expect(priv(ai).ferryStart(view(100, five), site, builders, [], () => false)).toBe(false);
  });

  it('board -> drive -> drop -> done, counted once', () => {
    const ai = mk();
    priv(ai).ferryStart(view(100, five), site, builders, [], safe);
    const full = () => false;
    let cmds: Command[] = [];
    // boarding: the truck is reserved and goes to the builders
    const held = priv(ai).ferryTick(view(105, [truck(10, 30, { res: true }), ...five.slice(1)], { army: builders }), cmds, full, safe);
    expect([...held].sort()).toEqual([1, 2]);
    expect(cmds.some((c) => c.type === 'orderUnits' && c.ids[0] === 10 && c.order.type === 'move')).toBe(true);
    // both aboard: drive
    cmds = [];
    priv(ai).ferryTick(view(110, [truck(10, 8, { res: true, riders: [1, 2] }), ...five.slice(1)], { aboard: [1, 2] }), cmds, full, safe);
    expect(priv(ai).ferry?.phase).toBe('drive');
    // arrived: disembark
    const [dx, dy] = priv(ai).ferry!.dest;
    cmds = [];
    priv(ai).ferryTick(view(180, [{ ...truck(10, dx, { res: true, riders: [1, 2] }), y: dy }, ...five.slice(1)], { aboard: [1, 2], sites: [site] }), cmds, full, safe);
    expect(cmds).toContainEqual({ type: 'disembark', side: 'player', transportId: 10 });
    expect(priv(ai).ferry?.phase).toBe('drop');
    // empty again: finished
    priv(ai).ferryTick(view(184, [{ ...truck(10, dx), y: dy }, ...five.slice(1)], { army: builders, sites: [site] }), [], full, safe);
    expect(priv(ai).ferry).toBeNull();
    expect(priv(ai).stats.ferries).toBe(1);
  });

  it('boarding that never completes is released (builders told to hold), and the AI pauses before the next trip', () => {
    const ai = mk();
    priv(ai).ferryStart(view(100, five), site, builders, [], safe);
    const cmds: Command[] = [];
    priv(ai).ferryTick(view(150, [truck(10, 8, { res: true }), ...five.slice(1)], { army: builders }), cmds, () => false, safe);
    expect(priv(ai).ferry).toBeNull();
    expect(cmds).toContainEqual({ type: 'orderUnits', side: 'player', ids: [1, 2], order: { type: 'hold' } });
    expect(priv(ai).stats.ferryFails).toBe(1);
    expect(priv(ai).ferryStart(view(160, five), site, builders, [], safe)).toBe(false);
    expect(priv(ai).ferryStart(view(300, five), site, builders, [], safe)).toBe(true);
  });

  it('the truck dying ends the trip', () => {
    const ai = mk();
    priv(ai).ferryStart(view(100, five), site, builders, [], safe);
    priv(ai).ferryTick(view(103, five.slice(1), { army: builders }), [], () => false, safe);
    expect(priv(ai).ferry).toBeNull();
    expect(priv(ai).stats.ferryFails).toBe(1);
  });
});

/**
 * Phase 13b: timed unit production (rules.production) — one at a time per launch site, parallel sites,
 * spawnUnit.hold / guardId on completion, refunds (cancel, site lost), maxQueue, produceTime 0, saves, fairness.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, removeEntity } from '../src/core/economy';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.units.push(
      { id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, produceTime: 5, requiresBuilding: 'barracks' },
      { id: 'inf', name: 'Infantry', cost: 10, hp: 20, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, produceTime: 2 },
    );
    w.buildings.push({ id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0, w: 1, h: 1 });
    w.rules!.startMoney = { player: 1000, enemy: 1000 };
    w.rules!.production = { enabled: true };
    mod(w);
  });
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const units = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId);
const spawn = (sim: Simulation, c: Partial<Extract<Command, { type: 'spawnUnit' }>> & { unitId: string }) =>
  sim.enqueue({ type: 'spawnUnit', side: 'player', ...c });
/** Tick (1-based) at which each 'spawned' event happened. */
function spawnTicks(sim: Simulation, seconds: number): Map<number, number> {
  const out = new Map<number, number>();
  const n = Math.round(seconds * sim.world.rules.tickRate);
  for (let i = 0; i < n; i++) for (const e of ofType(sim.step(), 'spawned')) out.set(e.entityId, sim.state.tick);
  return out;
}

function withBarracks(n = 1, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world(mod));
  const ctx = ctxOf(sim);
  const b: Entity[] = [];
  for (let i = 0; i < n; i++) b.push(placeStructure(ctx, 'player', 'barracks', 3 + 2 * i, 8, true));
  return { sim, b };
}

describe('production: timing', () => {
  it('pays up front; one item at a time per site, in order', () => {
    const { sim, b } = withBarracks();
    spawn(sim, { unitId: 'tank', hold: true });
    spawn(sim, { unitId: 'tank', hold: true });
    sim.step();
    expect(sim.state.sides.player.money).toBe(900);
    expect(sim.state.sides.player.production?.map((p) => [p.unitId, p.site, p.fromId])).toEqual([
      ['tank', String(b[0].id), b[0].id], ['tank', String(b[0].id), b[0].id]]);
    expect(sim.state.sides.player.production![1].left).toBe(5); // waits, does not count down
    const t = spawnTicks(sim, 11);
    expect([...t.values()]).toEqual([100, 200]); // 5 s each at 20 ticks/s
    expect(units(sim, 'tank').length).toBe(2);
    expect(sim.state.sides.player.production).toBeUndefined();
    expect(units(sim, 'tank')[0]).toMatchObject({ x: b[0].x, y: b[0].y });
  });

  it('different sites work in parallel', () => {
    const { sim, b } = withBarracks(2);
    spawn(sim, { unitId: 'tank', fromId: b[0].id, hold: true });
    spawn(sim, { unitId: 'tank', fromId: b[1].id, hold: true });
    spawn(sim, { unitId: 'inf', spawnId: 'p1' });
    const t = spawnTicks(sim, 6);
    expect([...t.values()].sort((x, y) => x - y)).toEqual([40, 100, 100]);
    expect(units(sim, 'tank').map((u) => u.x).sort()).toEqual([b[0].x, b[1].x].sort());
  });

  it('produceTime 0 = instant, as before', () => {
    const { sim } = withBarracks(1, (w) => { w.units.find((u) => u.id === 'inf')!.produceTime = 0; });
    spawn(sim, { unitId: 'inf', spawnId: 'p1' });
    const ev = sim.step();
    expect(ofType(ev, 'spawned').length).toBe(1);
    expect(sim.state.sides.player.production).toBeUndefined();
  });

  it('rules.production off = instant', () => {
    const { sim } = withBarracks(1, (w) => { w.rules!.production = { enabled: false }; });
    spawn(sim, { unitId: 'tank' });
    expect(ofType(sim.step(), 'spawned').length).toBe(1);
  });
});

describe('production: on completion', () => {
  it('hold and guardId apply when the unit appears; a guard target lost meanwhile → it holds', () => {
    const { sim, b } = withBarracks(2);
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    spawn(sim, { unitId: 'tank', fromId: b[0].id, hold: true });
    spawn(sim, { unitId: 'inf', spawnId: 'p1', guardId: hq.id });
    spawn(sim, { unitId: 'tank', fromId: b[1].id, guardId: b[0].id });
    sim.step();
    expect(sim.state.sides.player.production?.map((p) => [p.hold, p.guardId])).toEqual([
      [true, undefined], [undefined, hq.id], [undefined, b[0].id]]);
    sim.run(2);
    expect(units(sim, 'inf')[0].guardOf).toBe(hq.id);
    removeEntity(ctxOf(sim), b[0].id); // the guard target of the second tank; also the site of the first
    sim.run(4);
    const tanks = units(sim, 'tank');
    expect(tanks.length).toBe(1);
    expect(tanks[0].guardOf).toBeUndefined();
    expect(tanks[0].order).toMatchObject({ type: 'hold', x: b[1].x, y: b[1].y });
  });
});

describe('production: refunds and limits', () => {
  it('cancelProduction refunds; a bad index is rejected', () => {
    const { sim } = withBarracks();
    spawn(sim, { unitId: 'tank' });
    spawn(sim, { unitId: 'inf', spawnId: 'p1' });
    sim.step();
    expect(sim.state.sides.player.money).toBe(940);
    sim.enqueue({ type: 'cancelProduction', side: 'player', index: 0 });
    sim.enqueue({ type: 'cancelProduction', side: 'player', index: 5 });
    expect(rejected(sim.step())).toEqual(['invalid production index']);
    expect(sim.state.sides.player.money).toBe(990);
    expect(sim.state.sides.player.production?.map((p) => p.unitId)).toEqual(['inf']);
    sim.enqueue({ type: 'cancelProduction', side: 'player', index: 0 });
    sim.step();
    expect(sim.state.sides.player.money).toBe(1000);
    expect(sim.state.sides.player.production).toBeUndefined();
  });

  it('launch site destroyed → its items move to another completed site of that def (phase 17), else refunded', () => {
    const { sim, b } = withBarracks(2);
    spawn(sim, { unitId: 'tank', fromId: b[0].id });
    spawn(sim, { unitId: 'tank', fromId: b[0].id });
    spawn(sim, { unitId: 'tank', fromId: b[1].id });
    sim.run(2);
    expect(sim.state.sides.player.money).toBe(850);
    removeEntity(ctxOf(sim), b[0].id);
    sim.step();
    expect(sim.state.sides.player.money).toBe(850); // phase 17: reassigned to b[1], not refunded
    expect(sim.state.sides.player.production!.every((it) => it.fromId === b[1].id)).toBe(true);
    removeEntity(ctxOf(sim), b[1].id);
    sim.step();
    expect(sim.state.sides.player.money).toBe(850 + 50 * (3 - units(sim, 'tank').length));
    expect(sim.state.sides.player.production).toBeUndefined();
  });

  it('maxQueue: a full production rejects without paying', () => {
    const { sim } = withBarracks(1, (w) => { w.rules!.production = { enabled: true, maxQueue: 2 }; });
    for (let i = 0; i < 3; i++) spawn(sim, { unitId: 'tank' });
    expect(rejected(sim.step())).toEqual(['production queue is full']);
    expect(sim.state.sides.player.money).toBe(900);
  });

  it('the phase-12 queue still waits for money, then hands the unit to production', () => {
    const { sim } = withBarracks(1, (w) => { w.rules!.startMoney = { player: 30, enemy: 0 }; w.rules!.income = { player: 10, enemy: 0 }; });
    sim.enqueue({ type: 'queue', side: 'player', cmd: { type: 'spawnUnit', side: 'player', unitId: 'tank' } });
    sim.run(1.5);
    expect(sim.state.sides.player.queue?.length).toBe(1);
    sim.run(1);
    expect(sim.state.sides.player.queue).toBeUndefined();
    expect(sim.state.sides.player.production?.length).toBe(1);
  });
});

describe('production: saves and fairness', () => {
  it('save / load mid-production continues exactly', () => {
    const { sim, b } = withBarracks(2);
    spawn(sim, { unitId: 'tank', fromId: b[0].id });
    spawn(sim, { unitId: 'tank', fromId: b[0].id, hold: true });
    spawn(sim, { unitId: 'inf', spawnId: 'p1' });
    sim.run(3.3);
    const copy = Simulation.fromState(sim.world, JSON.parse(JSON.stringify(sim.state)) as GameState);
    sim.run(9);
    copy.run(9);
    expect(JSON.stringify(copy.state)).toBe(JSON.stringify(sim.state));
    expect(units(sim, 'tank').length).toBe(2);
  });

  it('mirrored orders of both sides finish on the same tick, whoever is enqueued first', () => {
    for (const first of ['player', 'enemy'] as const) {
      const sim = new Simulation(world());
      const order = first === 'player' ? (['player', 'enemy'] as const) : (['enemy', 'player'] as const);
      for (const side of order) sim.enqueue({ type: 'spawnUnit', side, unitId: 'inf', spawnId: side === 'player' ? 'p1' : 'e1' });
      const t = spawnTicks(sim, 3);
      const bySide = (s: string) => [...t].filter(([id]) => sim.state.entities[id].side === s).map(([, tick]) => tick);
      expect(bySide('player')).toEqual([40]);
      expect(bySide('enemy')).toEqual([40]);
    }
  });
});

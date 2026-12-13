/*
 * Phase 24a: planning pauses (budget / request / resume), time limit + score verdict, endByScore, score tally, lockstep frames
 * (ARCHITECTURE.md "24a — решения"). Tiny world, tickRate 20.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, GameEvent } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { applyDamage } from '../src/core/combat';
import { startResumePause } from '../src/core/planning';
import { scoreOf, scoreVerdict } from '../src/core/score';
import { stateHash } from '../src/core/hash';
import { Lockstep, frameOf } from '../src/net/lockstep';
import type { ServerMsg } from '../src/net/protocol';
import { isKnownReason } from '../src/i18n/reasons';
import { ctxOf, makeWorld, quietWorld } from './helpers/sim-helpers';

type Rules = NonNullable<WorldInput['rules']>;

function planWorld(extra: Partial<Rules> = {}, quiet = true) {
  const mod = (w: WorldInput) => {
    w.rules = { ...(w.rules ?? {}), planning: { enabled: true, budget: 1, requestSeconds: 0.5 }, ...extra } as Rules;
  };
  return quiet ? quietWorld(mod) : makeWorld(mod);
}

function step(sim: Simulation, cmds: Command[] = []): GameEvent[] {
  for (const c of cmds) sim.enqueue(c);
  return sim.step();
}

const rejected = (ev: GameEvent[]) => ev.filter((e) => e.type === 'commandRejected').map((e) => (e as { reason: string }).reason);

describe('phase 24a: budget pause', () => {
  it('starts, drains only the not-ready side, other side may unready, forced ready at 0, resumes', () => {
    const sim = new Simulation(planWorld());
    step(sim, []);
    const tick = sim.state.tick;
    let ev = step(sim, [{ type: 'pause', side: 'player', action: 'start' }]);
    expect(ev).toContainEqual({ type: 'paused', kind: 'budget', by: 'player' });
    expect(sim.state.pause).toMatchObject({ kind: 'budget', by: 'player', ready: { player: false, enemy: true } });
    expect(sim.state.tick).toBe(tick); // took effect in this very frame
    expect(sim.state.pausedFrames).toBe(1);
    expect(sim.state.pauseBudget!.player).toBeCloseTo(0.95);
    expect(sim.state.pauseBudget!.enemy).toBe(1);
    // a second start is refused
    ev = step(sim, [{ type: 'pause', side: 'enemy', action: 'start' }]);
    expect(rejected(ev)).toEqual(['pause already running']);
    // the enemy plans too, on its own budget
    step(sim, [{ type: 'pause', side: 'enemy', action: 'unready' }]);
    expect(sim.state.pauseBudget!.enemy).toBeCloseTo(0.95);
    step(sim, [{ type: 'pause', side: 'enemy', action: 'ready' }]);
    const enemyLeft = sim.state.pauseBudget!.enemy;
    // run the player's budget out: forced ready → resumed
    const all: GameEvent[] = [];
    for (let i = 0; i < 40 && sim.state.pause; i++) all.push(...step(sim));
    expect(sim.state.pause).toBeUndefined();
    expect(all).toContainEqual({ type: 'resumed' });
    expect(sim.state.pauseBudget!.player).toBe(0);
    expect(sim.state.pauseBudget!.enemy).toBe(enemyLeft);
    expect(sim.state.tick).toBe(tick);
    const frames = sim.state.pausedFrames!;
    expect(frames).toBe(20); // 1 s of budget = 20 frames
    step(sim);
    expect(sim.state.tick).toBe(tick + 1);
    expect(sim.state.pausedFrames).toBe(frames);
    // no budget left: start refused; unready in someone else's budget pause needs own budget
    ev = step(sim, [{ type: 'pause', side: 'player', action: 'start' }]);
    expect(rejected(ev)).toEqual(['no pause budget left']);
    step(sim, [{ type: 'pause', side: 'enemy', action: 'start' }]);
    ev = step(sim, [{ type: 'pause', side: 'player', action: 'unready' }]);
    expect(rejected(ev)).toEqual(['no pause budget left']);
    // both ready → resume
    ev = step(sim, [{ type: 'pause', side: 'enemy', action: 'ready' }]);
    expect(ev).toContainEqual({ type: 'resumed' });
  });

  it('commands apply during a pause while nothing else moves', () => {
    const sim = new Simulation(planWorld({ income: { player: 7, enemy: 7 } }, false));
    sim.run(6); // the wave is marching
    expect(Object.values(sim.state.entities).some((e) => e.kind === 'unit')).toBe(true);
    step(sim, [{ type: 'pause', side: 'player', action: 'start' }, { type: 'pause', side: 'player', action: 'unready' }]);
    const before = structuredClone(sim.state);
    for (let i = 0; i < 5; i++) step(sim);
    expect(sim.state.entities).toEqual(before.entities);
    expect(sim.state.sides).toEqual(before.sides);
    expect(sim.state.time).toBe(before.time);
    expect(sim.state.tick).toBe(before.tick);
    expect(sim.state.rngState).toBe(before.rngState);
    // a build during the pause: money paid, the structure placed, but it doesn't progress
    const money = sim.state.sides.player.money;
    const ev = step(sim, [{ type: 'build', side: 'player', defId: 'mg', x: 3, y: 7 }]);
    expect(rejected(ev)).toEqual([]);
    expect(sim.state.sides.player.money).toBe(money - 100);
    const tower = Object.values(sim.state.entities).find((e) => e.defId === 'mg')!;
    expect(tower).toBeTruthy();
    const snap = structuredClone(tower);
    for (let i = 0; i < 5; i++) step(sim);
    expect(sim.state.entities[tower.id]).toEqual(snap);
    expect(sim.state.time).toBe(before.time);
  });
});

describe('phase 24a: request and resume pauses', () => {
  it('ask + accept, extension, ends on the timer', () => {
    const sim = new Simulation(planWorld({ planning: { enabled: true, budget: 0, requestSeconds: 0.5 } } as Partial<Rules>));
    let ev = step(sim, [{ type: 'pauseRequest', side: 'player', action: 'accept' }]);
    expect(rejected(ev)).toEqual(['no pause request']);
    ev = step(sim, [{ type: 'pauseRequest', side: 'player', action: 'ask' }]);
    expect(ev).toContainEqual({ type: 'pauseAsked', side: 'player', what: 'pause' });
    expect(sim.state.pause).toBeUndefined();
    // the asker can't accept its own request
    ev = step(sim, [{ type: 'pauseRequest', side: 'player', action: 'accept' }]);
    expect(rejected(ev)).toEqual(['no pause request']);
    const tick = sim.state.tick;
    ev = step(sim, [{ type: 'pauseRequest', side: 'enemy', action: 'accept' }]);
    expect(ev).toContainEqual({ type: 'paused', kind: 'request', by: 'player' });
    expect(sim.state.pauseRequest).toBeUndefined();
    expect(sim.state.pause!.left).toBeCloseTo(0.45);
    // extension: enemy asks, player accepts → +0.5 s
    ev = step(sim, [{ type: 'pauseRequest', side: 'enemy', action: 'ask' }]);
    expect(ev).toContainEqual({ type: 'pauseAsked', side: 'enemy', what: 'extend' });
    step(sim, [{ type: 'pauseRequest', side: 'player', action: 'accept' }]);
    expect(sim.state.pause!.extendBy).toBeUndefined();
    expect(sim.state.pause!.left).toBeCloseTo(0.85);
    let n = 0;
    while (sim.state.pause && n < 100) { step(sim); n++; }
    expect(n).toBe(17);
    expect(sim.state.tick).toBe(tick);
    expect(sim.state.pausedFrames).toBe(3 + 17);
    // budget 0 → no budget pause, but a request pause works
    ev = step(sim, [{ type: 'pause', side: 'player', action: 'start' }]);
    expect(rejected(ev)).toEqual(['no pause budget left']);
  });

  it('ends when both are ready; decline clears a request', () => {
    const sim = new Simulation(planWorld());
    step(sim, [{ type: 'pauseRequest', side: 'enemy', action: 'ask' }]);
    step(sim, [{ type: 'pauseRequest', side: 'player', action: 'decline' }]);
    expect(sim.state.pauseRequest).toBeUndefined();
    // both asking = agreed
    step(sim, [{ type: 'pauseRequest', side: 'enemy', action: 'ask' }]);
    step(sim, [{ type: 'pauseRequest', side: 'player', action: 'ask' }]);
    expect(sim.state.pause?.kind).toBe('request');
    step(sim, [{ type: 'pause', side: 'player', action: 'ready' }]);
    expect(sim.state.pause).toBeTruthy();
    const ev = step(sim, [{ type: 'pause', side: 'enemy', action: 'ready' }]);
    expect(ev).toContainEqual({ type: 'resumed' });
    expect(sim.state.pause).toBeUndefined();
  });

  it('resume pause (continue later): no timer, ends when both ready, works with planning off', () => {
    const sim = new Simulation(quietWorld());
    sim.run(1);
    startResumePause(sim.state);
    for (let i = 0; i < 200; i++) step(sim);
    expect(sim.state.pause?.kind).toBe('resume');
    expect(sim.state.tick).toBe(20);
    step(sim, [{ type: 'pause', side: 'enemy', action: 'ready' }, { type: 'pause', side: 'player', action: 'ready' }]);
    expect(sim.state.pause).toBeUndefined();
    step(sim);
    expect(sim.state.tick).toBe(21);
  });

  it('rejects pause commands when the rules are off', () => {
    const sim = new Simulation(quietWorld());
    const ev = step(sim, [
      { type: 'pause', side: 'player', action: 'start' },
      { type: 'pause', side: 'player', action: 'ready' },
      { type: 'pauseRequest', side: 'player', action: 'ask' },
      { type: 'endByScore', side: 'player', action: 'ask' },
    ]);
    const r = rejected(ev);
    expect(r).toEqual(['planning pauses disabled', 'no pause running', 'planning pauses disabled', 'score ending disabled']);
    for (const x of r) expect(isKnownReason(x)).toBe(true);
    expect(sim.state.pause).toBeUndefined();
    expect(sim.state.pauseBudget).toBeUndefined();
    expect(sim.state.score).toBeUndefined();
  });
});

describe('phase 24a: time limit, endByScore, tally', () => {
  it('time limit: equal scores = draw, more assets = win; onTime draw', () => {
    const draw = new Simulation(quietWorld((w) => { w.rules!.limit = { time: 2 }; }));
    draw.run(10);
    expect(draw.state.outcome).toBe('draw');
    expect(draw.state.endedBy).toBe('time');
    expect(draw.state.time).toBeCloseTo(2);

    const win = new Simulation(quietWorld((w) => { w.rules!.limit = { time: 2 }; }));
    spawnUnit(ctxOf(win), 'player', 'soldier', { x: 3.5, y: 0.5 });
    expect(scoreOf(win, 'player')).toEqual({ killed: 0, lost: 0, assets: 10, total: 5 });
    const ev = win.run(10);
    expect(win.state.outcome).toBe('won');
    expect(ev).toContainEqual({ type: 'outcome', outcome: 'won' });

    const d2 = new Simulation(quietWorld((w) => { w.rules!.limit = { time: 2, onTime: 'draw' }; }));
    spawnUnit(ctxOf(d2), 'player', 'soldier', { x: 3.5, y: 0.5 });
    d2.run(10);
    expect(d2.state.outcome).toBe('draw');
  });

  it('endByScore: ends when both asked (also during a pause); cancel takes it back', () => {
    const sim = new Simulation(planWorld());
    spawnUnit(ctxOf(sim), 'enemy', 'soldier', { x: 12.5, y: 0.5 });
    let ev = step(sim, [{ type: 'endByScore', side: 'player', action: 'ask' }]);
    expect(ev).toContainEqual({ type: 'pauseAsked', side: 'player', what: 'end' });
    step(sim, [{ type: 'endByScore', side: 'player', action: 'cancel' }]);
    expect(sim.state.endRequest).toBeUndefined();
    step(sim, [{ type: 'pause', side: 'player', action: 'start' }, { type: 'endByScore', side: 'enemy', action: 'ask' }]);
    expect(sim.state.outcome).toBe('playing');
    ev = step(sim, [{ type: 'endByScore', side: 'player', action: 'ask' }]);
    expect(sim.state.outcome).toBe('lost');
    expect(sim.state.endedBy).toBe('agreed');
    expect(ev).toContainEqual({ type: 'outcome', outcome: 'lost' });
    expect(scoreVerdict(sim)).toBe('lost');
  });

  it('tally: kills, crash-free removal, passengers dying with the transport; off in classic worlds', () => {
    const sim = new Simulation(planWorld());
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'enemy', 'soldier', { x: 10.5, y: 0.5 });
    applyDamage(ctx, a, 1000, 'player');
    expect(sim.state.score).toEqual({ player: { killed: 10, lost: 0 }, enemy: { killed: 0, lost: 10 } });
    // a "transport" with a passenger aboard
    const t = spawnUnit(ctx, 'player', 'soldier', { x: 3.5, y: 0.5 });
    const p = spawnUnit(ctx, 'player', 'soldier', { x: 3.5, y: 1.5 });
    delete sim.state.entities[p.id];
    sim.state.embarked = { [p.id]: p };
    p.embarkedIn = t.id;
    t.carrying = [p.id];
    expect(scoreOf(sim, 'player').assets).toBe(20);
    applyDamage(ctx, t, 1000, 'enemy');
    expect(sim.state.score).toEqual({ player: { killed: 10, lost: 20 }, enemy: { killed: 20, lost: 10 } });
    expect(sim.state.embarked).toBeUndefined();
    // a sale doesn't count
    step(sim, [{ type: 'build', side: 'player', defId: 'mg', x: 3, y: 7 }]);
    const tower = Object.values(sim.state.entities).find((e) => e.defId === 'mg')!;
    step(sim, [{ type: 'sell', side: 'player', entityId: tower.id }]);
    expect(sim.state.score!.player.lost).toBe(20);

    const classic = new Simulation(quietWorld());
    const c = ctxOf(classic);
    applyDamage(c, spawnUnit(c, 'enemy', 'soldier', { x: 10.5, y: 0.5 }), 1000, 'player');
    expect(classic.state.score).toBeUndefined();
  });
});

describe('phase 24a: determinism', () => {
  const script = (frame: number): Command[] => {
    if (frame === 30) return [{ type: 'pause', side: 'player', action: 'start' }];
    if (frame === 35) return [{ type: 'build', side: 'player', defId: 'mg', x: 3, y: 7 }];
    if (frame === 40) return [{ type: 'pause', side: 'player', action: 'ready' }];
    if (frame === 60) return [{ type: 'spawnUnit', side: 'enemy', unitId: 'soldier', spawnId: 'e1' }];
    return [];
  };

  it('same commands → same stateHash', () => {
    const run = () => {
      const sim = new Simulation(planWorld(), 7);
      for (let f = 0; f < 400; f++) step(sim, script(frameOf(sim.state)));
      return sim;
    };
    const a = run(), b = run();
    expect(a.state.pausedFrames).toBe(11);
    expect(stateHash(a.state)).toBe(stateHash(b.state));
  });

  it('two lockstep peers with a pause in the middle stay in sync', () => {
    const w = planWorld();
    const sims = [new Simulation(w, 3), new Simulation(w, 3)];
    const boxes: ServerMsg[][] = [[], []];
    const sides = ['player', 'enemy'] as const;
    const lss = sims.map((sim, i) => new Lockstep({
      sim, localSide: sides[i], inputDelay: 3, hashInterval: 10,
      send: (m) => boxes[1 - i].push(m as ServerMsg),
    }));
    const queued = [new Set<number>(), new Set<number>()];
    for (let round = 0; round < 600; round++) {
      for (let i = 0; i < 2; i++) {
        for (const m of boxes[i].splice(0)) lss[i].receive(m);
        const f = frameOf(sims[i].state);
        if (!queued[i].has(f)) {
          queued[i].add(f);
          for (const c of script(f)) if (c.side === sides[i]) lss[i].queue(c);
        }
        lss[i].step();
      }
    }
    for (let i = 0; i < 2; i++) for (const m of boxes[i].splice(0)) lss[i].receive(m);
    expect(sims[0].state.pausedFrames).toBeGreaterThan(0);
    expect(sims[0].state.pausedFrames).toBe(sims[1].state.pausedFrames);
    expect(frameOf(sims[0].state)).toBe(frameOf(sims[1].state));
    expect(lss[0].desync).toBeNull();
    expect(lss[1].desync).toBeNull();
    expect(lss[0].hashChecks).toBeGreaterThan(10);
    expect(stateHash(sims[0].state)).toBe(stateHash(sims[1].state));
    expect(Object.values(sims[0].state.entities).some((e) => e.defId === 'mg')).toBe(true);
  });
});

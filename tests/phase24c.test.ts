/*
 * Phase 24c: the computer side never blocks the human (src/ai/pause.ts respondToPause, wired into AiRunner.onStep).
 * Tiny world, tickRate 20. The human is the player, the AI the enemy.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, GameEvent } from '../src/core/types';
import { respondToPause } from '../src/ai/pause';
import { AiRunner } from '../src/ai/runner';
import { scoreOf } from '../src/core/score';
import { quietWorld } from './helpers/sim-helpers';

type Rules = NonNullable<WorldInput['rules']>;

function setup(extra: Partial<Rules> = {}) {
  const sim = new Simulation(quietWorld((w: WorldInput) => {
    w.rules = { ...(w.rules ?? {}), planning: { enabled: true, budget: 5, requestSeconds: 2 }, ...extra } as Rules;
  }));
  const runner = new AiRunner({
    sim, side: 'enemy', mode: 'scripted', thinkInterval: 1e9, firstThinkAfter: 1e9,
    controller: { think: async () => ({ commands: [] }) } as never,
  });
  const frame = (cmds: Command[] = []): GameEvent[] => {
    for (const c of cmds) sim.enqueue(c);
    const ev = sim.step();
    runner.onStep(ev);
    return ev;
  };
  return { sim, runner, frame };
}

describe('phase 24c: AI answers planning pauses', () => {
  it('budget pause: the AI is ready at once, never unready; the game resumes when the human is ready', () => {
    const { sim, frame } = setup();
    frame();
    frame([{ type: 'pause', side: 'player', action: 'start' }]);
    expect(sim.state.pause?.ready.enemy).toBe(true); // budget pause: the other side starts ready
    frame();
    expect(sim.state.pause?.ready.enemy).toBe(true);
    const t = sim.state.time;
    for (let i = 0; i < 10; i++) frame();
    expect(sim.state.time).toBe(t); // frozen while the human plans
    frame([{ type: 'pause', side: 'player', action: 'ready' }]);
    expect(sim.state.pause).toBeUndefined();
    frame();
    expect(sim.state.time).toBeGreaterThan(t);
  });

  it('request pause (asked by the human): accepted; both start not ready, the AI readies itself; extension accepted', () => {
    const { sim, frame } = setup();
    frame([{ type: 'pauseRequest', side: 'player', action: 'ask' }]);
    frame(); // AI accepts
    frame(); // pause running
    expect(sim.state.pause?.kind).toBe('request');
    frame();
    expect(sim.state.pause?.ready.enemy).toBe(true);
    const left = sim.state.pause!.left!;
    frame([{ type: 'pauseRequest', side: 'player', action: 'ask' }]); // extension
    frame();
    frame();
    expect(sim.state.pause!.left!).toBeGreaterThan(left); // +requestSeconds accepted by the AI
    frame([{ type: 'pause', side: 'player', action: 'ready' }]);
    expect(sim.state.pause).toBeUndefined();
  });

  it('Enough: the AI answers the human ask with its own ask; outcome by score, endedBy agreed', () => {
    const { sim, frame } = setup();
    frame([{ type: 'endByScore', side: 'player', action: 'ask' }]);
    frame();
    frame();
    expect(sim.state.outcome).not.toBe('playing');
    expect(sim.state.endedBy).toBe('agreed');
    const p = scoreOf(sim, 'player').total, e = scoreOf(sim, 'enemy').total;
    expect(sim.state.outcome).toBe(Math.abs(p - e) <= 1e-6 ? 'draw' : p > e ? 'won' : 'lost');
  });

  it('respondToPause is pure and quiet when nothing is going on, never starts a pause or asks to end by itself', () => {
    const { sim } = setup();
    expect(respondToPause(sim.state, 'enemy')).toEqual([]);
    sim.state.pause = { kind: 'resume', ready: { player: false, enemy: true } };
    expect(respondToPause(sim.state, 'enemy')).toEqual([]);
    sim.state.pause.ready.enemy = false;
    expect(respondToPause(sim.state, 'enemy')).toEqual([{ type: 'pause', side: 'enemy', action: 'ready' }]);
  });

  it('time limit smoke: the game ends by time with a score verdict', () => {
    const { sim, frame } = setup({ limit: { time: 2, onTime: 'score' } });
    for (let i = 0; i < 60 && sim.state.outcome === 'playing'; i++) frame();
    expect(sim.state.endedBy).toBe('time');
  });
});

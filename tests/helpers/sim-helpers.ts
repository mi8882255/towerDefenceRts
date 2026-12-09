import { WorldSchema, type World, type WorldInput } from '../../src/core/schema';
import { Simulation } from '../../src/core/sim';
import { makeRng } from '../../src/core/rng';
import { makeStatContext } from '../../src/core/stats';
import type { GameEvent, SimContext } from '../../src/core/types';
import { tinyWorldInput } from './tiny-world';

/** tinyWorldInput() with modifications, parsed through WorldSchema. */
export function makeWorld(mod: (w: WorldInput) => void = () => {}): World {
  const w = tinyWorldInput();
  mod(w);
  return WorldSchema.parse(w);
}

/** Quiet tiny world: no waves, no income, no wave-clear win. */
export function quietWorld(mod: (w: WorldInput) => void = () => {}): World {
  return makeWorld((w) => {
    w.waves = [];
    w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
    mod(w);
  });
}

/** A context bound to the simulation's live state, for direct calls to core functions. */
export function ctxOf(sim: Simulation, events: GameEvent[] = []): SimContext {
  return { ...makeStatContext(sim.world, sim.defs, sim.grid, sim.state), dt: 1 / sim.world.rules.tickRate, events, rng: makeRng(sim.state) };
}

/** Steps until pred(events of the tick) is true or maxSeconds elapse; returns all events. */
export function runUntil(sim: Simulation, maxSeconds: number, pred: (ev: GameEvent[]) => boolean): GameEvent[] {
  const all: GameEvent[] = [];
  const n = Math.round(maxSeconds * sim.world.rules.tickRate);
  for (let i = 0; i < n; i++) {
    const ev = sim.step();
    all.push(...ev);
    if (pred(ev)) break;
  }
  return all;
}

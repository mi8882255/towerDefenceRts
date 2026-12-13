/// <reference types="vite/client" />
/**
 * Single place that decides which simulation implementation the UI runs.
 * Runs the real core `Simulation`. (mock-sim.ts is kept only for FALLBACK_WORLD / experiments.)
 */
import type { World } from '../core/schema';
import { validateWorld } from '../core/validate';
import type { Command, DefIndex, GameEvent, GameState, Grid } from '../core/types';
import { Simulation } from '../core/sim';
import { FALLBACK_WORLD } from './mock-sim';

/** What the UI needs from a simulation (the real core `Simulation` satisfies this). */
export interface SimLike {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  state: GameState;
  enqueue(cmd: Command): void;
  step(): GameEvent[];
  /** phase 24b: save / resume (the real Simulation has both) */
  pendingCommands?(): Command[];
}

/** `resume` = a saved game (phase 24b): the state is loaded (deep copy), its pending commands are enqueued again. */
export function createSim(world: World, seed = 1, resume?: { state: GameState; pending: Command[] }): SimLike {
  const sim = new Simulation(world, seed);
  if (resume) {
    sim.loadState(resume.state);
    for (const c of resume.pending) sim.enqueue(c);
  }
  return sim;
}

// Optional import: the demo world may not exist yet. import.meta.glob yields {} when absent.
const content = import.meta.glob('../content/default-world.json', { eager: true, import: 'default' }) as Record<string, unknown>;

/** Parsed demo world, or the inline fallback if the content file is missing/invalid. */
export function getDefaultWorld(): { world: World; source: string; errors: string[] } {
  const raw = content['../content/default-world.json'];
  if (raw !== undefined) {
    const r = parseWorld(raw);
    if (r.world) return { world: r.world, source: 'content/default-world.json', errors: [] };
    console.warn('default-world.json is invalid, using fallback:', r.errors);
    return { world: FALLBACK_WORLD, source: 'fallback (default-world.json invalid)', errors: r.errors };
  }
  return { world: FALLBACK_WORLD, source: 'fallback', errors: [] };
}

/** zod schema + cross-reference validation (core/validate.ts). */
export function parseWorld(json: unknown): { world?: World; errors: string[] } {
  const r = validateWorld(json);
  return r.ok && r.world ? { world: r.world, errors: [] } : { errors: r.errors };
}

import { describe, it, expect } from 'vitest';
import worldJson from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import type { GameEvent, GameState } from '../src/core/types';

function defaultWorld() {
  const r = validateWorld(worldJson);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

describe('save / load', () => {
  it('JSON round-trip of the state continues identically', () => {
    const world = defaultWorld();
    const a = new Simulation(world, 7);
    a.run(60);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(world, saved);

    const evA: GameEvent[] = a.run(60);
    const evB: GameEvent[] = b.run(60);
    expect(evA.length).toBeGreaterThan(0);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
    expect(Array.from(b.grid.occupancy)).toEqual(Array.from(a.grid.occupancy));
  });

  it('loadState deep-copies (later mutations of the source do not leak)', () => {
    const world = defaultWorld();
    const a = new Simulation(world);
    a.run(5);
    const b = Simulation.fromState(world, a.state);
    a.run(5);
    expect(b.state.tick).toBe(100);
  });
});

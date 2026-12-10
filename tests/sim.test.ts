import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { validateWorld } from '../src/core/validate';
import json from '../src/content/default-world.json';
import type { Command } from '../src/core/types';

function defaultWorld() {
  const r = validateWorld(json);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

describe('simulation', () => {
  it('is deterministic for the same seed and commands', () => {
    const world = defaultWorld();
    const script: [number, Command][] = [
      [0, { type: 'build', side: 'player', defId: 'mg_nest', x: 26, y: 12 }],
      [20, { type: 'build', side: 'player', defId: 'cannon_tower', x: 22, y: 19 }],
      [100, { type: 'research', side: 'player', upgradeId: 'research_better_optics' }],
      [200, { type: 'spawnUnit', side: 'player', unitId: 'infantry', spawnId: 'p_main' }],
    ];
    const play = () => {
      const sim = new Simulation(world, 42);
      for (let t = 0; t < 60 * 20; t++) {
        for (const [at, c] of script) if (at === t) sim.enqueue(c);
        sim.step();
      }
      return JSON.stringify(sim.state);
    };
    const a = play();
    expect(a).toBe(play());
    expect(JSON.parse(a).tick).toBe(1200);
  });

  it('runs the default world for 8 game-minutes without throwing', () => {
    const sim = new Simulation(defaultWorld());
    sim.run(8 * 60);
    expect(['playing', 'won', 'lost']).toContain(sim.state.outcome);
    for (const e of Object.values(sim.state.entities)) {
      expect(Number.isFinite(e.x) && Number.isFinite(e.y) && Number.isFinite(e.hp)).toBe(true);
      expect(e.hp).toBeGreaterThan(0);
      expect(e.x).toBeGreaterThanOrEqual(0);
      expect(e.x).toBeLessThanOrEqual(sim.grid.width);
      expect(e.y).toBeGreaterThanOrEqual(0);
      expect(e.y).toBeLessThanOrEqual(sim.grid.height);
    }
    expect(Number.isFinite(sim.state.sides.player.money)).toBe(true);
  }, 60_000);
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { WorldSchema } from '../src/core/schema';
import { Simulation } from '../src/core/sim';

// Phase 15: AmmoType.productionWork — slow rounds (artillery shells) take more factory work each.
describe('ammo productionWork', () => {
  function run(work: number): number {
    const raw = JSON.parse(readFileSync('src/content/duel/01-crossroads.json', 'utf8'));
    raw.waves = [];
    raw.rules.enemy = 'none';
    const plant = raw.buildings.find((b: { id: string }) => b.id === 'munitions_plant');
    plant.produces = ['artillery_shells'];
    raw.ammoTypes.find((a: { id: string }) => a.id === 'artillery_shells').productionWork = work;
    const world = WorldSchema.parse(raw);
    const sim = new Simulation(world, 1);
    const s = sim.state;
    s.sides.player.money = 1e6;
    const x = world.map.structures.find((p) => p.side === 'player' && p.defId === 'hq')!;
    sim.enqueue({ type: 'build', side: 'player', defId: 'munitions_plant', x: x.x + 4, y: x.y + 4 });
    const made = () => {
      for (const e of Object.values(s.entities)) if (e.defId === 'munitions_plant' && e.side === 'player') return e.ammo.artillery_shells ?? 0;
      return 0;
    };
    for (let i = 0; i < 20 * 900 && made() === 0; i++) sim.step();
    const t0 = s.time, n0 = made();
    while (s.time < t0 + 20) sim.step();
    return made() - n0;
  }
  it('work 4 makes about a quarter of the rounds', () => {
    const fast = run(1), slow = run(4);
    expect(fast).toBeGreaterThan(8);
    expect(slow).toBeGreaterThan(0);
    expect(slow / fast).toBeGreaterThan(0.15);
    expect(slow / fast).toBeLessThan(0.35);
  });
});

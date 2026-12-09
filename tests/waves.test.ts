import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { placeStructure } from '../src/core/economy';
import { ctxOf, makeWorld } from './helpers/sim-helpers';

describe('waves', () => {
  it('spawns groups at wave.at + index * interval at the spawn point, for free', () => {
    const sim = new Simulation(makeWorld((w) => { w.rules = { winOnWavesCleared: false }; }));
    const units = () => Object.values(sim.state.entities).filter((e) => e.kind === 'unit');
    sim.run(4.9);
    expect(units()).toHaveLength(0);
    const ev = sim.run(0.15);
    expect(units()).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'spawned')).toHaveLength(1);
    expect(units()[0]).toMatchObject({ side: 'enemy', defId: 'soldier', y: 5.5 });
    expect(units()[0].x).toBeGreaterThan(15.3); // spawned at e1 (15.5), moved at most a step or two
    sim.run(2.0);
    expect(units()).toHaveLength(3);
    expect(sim.state.waveProgress[0].spawned).toEqual([3]);
    sim.run(5);
    expect(units()).toHaveLength(3);
    expect(sim.state.sides.enemy.money).toBe(0);
  });

  it('wins when all waves are spent and cleared', () => {
    const sim = new Simulation(makeWorld((w) => {
      w.towers[0].ammoCapacity = 1000;
      w.weapons[0].range = 5; // outranges the soldiers
      w.towers[0].detectionRange = 6;
    }));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'mg', 7, 4, true);
    placeStructure(ctx, 'player', 'mg', 7, 6, true);
    const ev = sim.run(120);
    expect(sim.state.outcome).toBe('won');
    expect(ev.filter((e) => e.type === 'outcome')).toEqual([{ type: 'outcome', outcome: 'won' }]);
    expect(sim.step()).toEqual([]);
  });

  it('loses when the own HQ is destroyed', () => {
    const sim = new Simulation(makeWorld((w) => {
      w.waves = [{ at: 0, spawnId: 'e1', groups: [{ unitId: 'soldier', count: 10, interval: 0.5 }] }];
      w.buildings[0].hp = 50;
    }));
    sim.run(120);
    expect(sim.state.outcome).toBe('lost');
  });
});

import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import type { WorldInput } from '../src/core/schema';
import type { GameEvent } from '../src/core/types';
import { quietWorld } from './helpers/sim-helpers';

const rejected = (ev: GameEvent[]) => ev.filter((e) => e.type === 'commandRejected').map((e) => e.type === 'commandRejected' ? e.reason : '');

function withUpgrades(w: WorldInput): void {
  w.towers[0].upgrades = ['plating'];
  w.upgrades = [
    { id: 'plating', name: 'Plating', cost: 40, scope: 'local', effects: [{ type: 'stat', stat: 'hp', op: 'add', value: 50 }] },
    { id: 'r1', name: 'R1', cost: 100, researchTime: 2, scope: 'global', effects: [{ type: 'stat', stat: 'range', op: 'add', value: 1 }] },
    { id: 'r2', name: 'R2', cost: 100, researchTime: 2, scope: 'global', requires: ['r1'], effects: [{ type: 'stat', stat: 'range', op: 'add', value: 1 }] },
  ];
}

describe('economy', () => {
  it('builds a tower: money, construction time, 50% ammo', () => {
    const sim = new Simulation(quietWorld());
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    const ev = sim.step();
    expect(rejected(ev)).toEqual([]);
    expect(sim.state.sides.player.money).toBe(400);
    const t = Object.values(sim.state.entities).find((e) => e.defId === 'mg')!;
    expect(t.buildRemaining).toBeGreaterThan(2.9);
    expect(t.ammo).toEqual({ bullet: 25 });
    expect(sim.grid.occupancy[1 * 16 + 3]).toBe(t.id);
    const ev2 = sim.run(3);
    expect(ev2.filter((e) => e.type === 'built')).toEqual([{ type: 'built', entityId: t.id }]);
    expect(t.buildRemaining).toBe(0);
  });

  it('rejects builds outside the zone, on roads and without money', () => {
    const sim = new Simulation(quietWorld());
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 10, y: 1 }); // enemy zone
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 5 });  // road
    sim.enqueue({ type: 'build', side: 'player', defId: 'nope', x: 3, y: 1 });
    // 18a: specific placement reasons
    expect(rejected(sim.step())).toEqual(['outside build zone', 'terrain not buildable', 'unknown structure']);
    sim.state.sides.player.money = 50;
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    expect(rejected(sim.step())).toEqual(['not enough money']);
    expect(sim.state.sides.player.money).toBe(50);
  });

  it('sells with refund including local upgrades', () => {
    // full hp from the start of construction, so the +50 hp upgrade is checked in isolation
    const sim = new Simulation(quietWorld((w) => { withUpgrades(w); w.rules!.construction = { hpStartFraction: 1 }; }));
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    sim.step();
    const t = Object.values(sim.state.entities).find((e) => e.defId === 'mg')!;
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: t.id, upgradeId: 'plating' });
    sim.step();
    expect(t.upgrades).toEqual(['plating']);
    expect(t.hp).toBe(150);
    expect(sim.state.sides.player.money).toBe(360);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: t.id, upgradeId: 'plating' });
    expect(rejected(sim.step())).toEqual(['already upgraded']);
    sim.enqueue({ type: 'sell', side: 'enemy', entityId: t.id });
    expect(rejected(sim.step())).toEqual(['not your entity']);
    sim.enqueue({ type: 'sell', side: 'player', entityId: t.id });
    sim.step();
    expect(sim.state.entities[t.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(360 + 70);
    expect(sim.grid.occupancy[1 * 16 + 3]).toBe(0);
  });

  it('research requires prerequisites and completes over time', () => {
    const sim = new Simulation(quietWorld(withUpgrades));
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r2' });
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'plating' });
    expect(rejected(sim.step())).toEqual(['requirements not met', 'not a global upgrade']);
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r1' });
    sim.step();
    expect(sim.state.sides.player.money).toBe(400);
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r1' });
    expect(rejected(sim.step())).toEqual(['already researching']);
    const ev = sim.run(2);
    expect(ev).toContainEqual({ type: 'researched', side: 'player', upgradeId: 'r1' });
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r2' });
    expect(rejected(sim.step())).toEqual([]);
  });

  it('research requires a completed lab if the world defines one', () => {
    const sim = new Simulation(quietWorld((w) => {
      withUpgrades(w);
      w.buildings.push({ id: 'lab', name: 'Lab', kind: 'lab', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0, w: 1, h: 1, buildTime: 1 });
    }));
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r1' });
    expect(rejected(sim.step())).toEqual(['requires a lab']);
    sim.enqueue({ type: 'build', side: 'player', defId: 'lab', x: 3, y: 1 });
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r1' });
    expect(rejected(sim.step())).toEqual(['requires a lab']); // still under construction
    sim.run(1.5);
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'r1' });
    expect(rejected(sim.step())).toEqual([]);
  });

  it('spawns units at own spawn points only', () => {
    const sim = new Simulation(quietWorld());
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'soldier', spawnId: 'e1' });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'soldier', spawnId: 'p1' });
    const ev = sim.step();
    expect(rejected(ev)).toEqual(['spawn belongs to the other side']);
    expect(ev.filter((e) => e.type === 'spawned')).toHaveLength(1);
    expect(sim.state.sides.player.money).toBe(490);
  });

  it('accrues income', () => {
    const sim = new Simulation(quietWorld((w) => { w.rules = { income: { player: 2, enemy: 0 }, winOnWavesCleared: false }; }));
    sim.run(10);
    expect(sim.state.sides.player.money).toBeCloseTo(520);
  });
});

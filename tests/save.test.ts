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

  it('round-trip with construction materials and engineers on', () => {
    const json: any = structuredClone(worldJson);
    json.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0, cost: 0.1 });
    for (const b of json.buildings) if (b.kind === 'factory') b.produces.unshift('mats');
    json.units.push({
      id: 'engineer', name: 'Engineer', cost: 0, hp: 30, armorClass: json.units[0].armorClass,
      detectionRange: 0, movement: 'ground', speed: 1.5, behavior: 'engineer',
    });
    const hq = json.buildings.find((b: any) => b.kind === 'hq');
    Object.assign(hq, { engineerUnit: 'engineer', engineerCount: 2, engineerRebuildTime: 5 });
    for (const t of json.towers) t.materials = 100;
    json.rules = { ...json.rules, construction: { materials: true, materialsAmmoType: 'mats', requireEngineers: true } };
    const r = validateWorld(json);
    if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
    const world = r.world;

    const a = new Simulation(world, 11);
    const hqE = Object.values(a.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    const tx = hqE.tile!.x, ty = hqE.tile!.y;
    for (const [dx, dy] of [[3, -2], [4, 3], [6, 0], [2, 4]]) {
      a.enqueue({ type: 'build', side: 'player', defId: 'mg_nest', x: tx + dx, y: ty + dy });
    }
    a.run(45);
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

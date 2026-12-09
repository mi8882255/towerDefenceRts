/**
 * Phase 10a: fog of war — computeVisibility (src/core/visibility.ts).
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Entity } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { computeVisibility, visibleAt } from '../src/core/visibility';
import { ctxOf, quietWorld } from './helpers/sim-helpers';
import { buildAiView } from '../src/ai/view';
import { launchWorld } from '../src/ui/game';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.units.push(
      { id: 'scout', name: 'Scout', cost: 10, hp: 50, armorClass: 'light', detectionRange: 3, detectionAccuracy: 0.5,
        movement: 'ground', speed: 1e-6, abilities: ['entrench', 'camouflage'] },
      { id: 'eye', name: 'Eye', cost: 10, hp: 50, armorClass: 'light', detectionRange: 3, detectionAccuracy: 1,
        movement: 'ground', speed: 1e-6 },
    );
    w.towers.push({ id: 'post', name: 'Post', cost: 10, hp: 100, armorClass: 'light', detectionRange: 2, buildTime: 5 });
    mod(w);
  });
}

const tile = (sim: Simulation, v: { tiles: Uint8Array }, x: number, y: number) => v.tiles[y * sim.grid.width + x];
/** Removes the pre-placed HQs (their tiles would muddy the expectations). */
function clearMap(sim: Simulation): void {
  for (const k of Object.keys(sim.state.entities)) delete sim.state.entities[Number(k)];
}
function ambush(e: Entity): void {
  e.order = { type: 'ambush', x: e.x, y: e.y, dug: true, digLeft: 0, trigger: {}, group: 1, sprung: false };
  e.state = 'entrenched';
}

describe('computeVisibility', () => {
  it('off: every tile and entity is visible', () => {
    const sim = new Simulation(world());
    const v = computeVisibility(sim, 'player', 'off');
    expect(v.tiles.every((t) => t === 1)).toBe(true);
    expect(v.entities.size).toBe(Object.keys(sim.state.entities).length);
  });

  it('vision: tiles within detectionRange + 1 of own entities; +1 margin shows terrain', () => {
    const sim = new Simulation(world());
    clearMap(sim);
    const ctx = ctxOf(sim);
    const me = spawnUnit(ctx, 'player', 'scout', { x: 4.5, y: 4.5 });
    const v = computeVisibility(sim, 'player', 'vision');
    expect(tile(sim, v, 4, 4)).toBe(1);
    expect(tile(sim, v, 7, 4)).toBe(1);   // 3 tiles away (range 3)
    expect(tile(sim, v, 8, 4)).toBe(1);   // 4 = range + 1 margin
    expect(tile(sim, v, 9, 4)).toBe(0);   // 5: hidden
    expect(tile(sim, v, 8, 8)).toBe(0);   // diagonal 4√2 > 4
    expect(v.entities.has(me.id)).toBe(true);
    // a plain enemy unit on a margin tile is visible; out of the circle it is not
    const near = spawnUnit(ctx, 'enemy', 'scout', { x: 8.5, y: 4.5 });
    const far = spawnUnit(ctx, 'enemy', 'scout', { x: 10.5, y: 4.5 });
    const v2 = computeVisibility(sim, 'player', 'vision');
    expect(v2.entities.has(near.id)).toBe(true);
    expect(v2.entities.has(far.id)).toBe(false);
    expect(visibleAt(v2, sim.grid, 8.9, 4.2)).toBe(true);
    expect(visibleAt(v2, sim.grid, -1, 4)).toBe(false);
  });

  it('territory: own build zones are fully visible (with enemies in them), the rest by vision', () => {
    const sim = new Simulation(world());
    clearMap(sim);
    const ctx = ctxOf(sim);
    const intruder = spawnUnit(ctx, 'enemy', 'scout', { x: 1.5, y: 9.5 });   // in player zone (x < 8)
    const outside = spawnUnit(ctx, 'enemy', 'scout', { x: 12.5, y: 1.5 });
    const t = computeVisibility(sim, 'player', 'territory');
    for (let y = 0; y < 10; y++) for (let x = 0; x < 8; x++) expect(tile(sim, t, x, y)).toBe(1);
    expect(tile(sim, t, 12, 1)).toBe(0);
    expect(t.entities.has(intruder.id)).toBe(true);
    expect(t.entities.has(outside.id)).toBe(false);
    const v = computeVisibility(sim, 'player', 'vision');
    expect(v.tiles.every((x) => x === 0)).toBe(true);
    expect(v.entities.has(intruder.id)).toBe(false);
    // the enemy's own territory
    const e = computeVisibility(sim, 'enemy', 'territory');
    expect(tile(sim, e, 12, 1)).toBe(1);
    expect(tile(sim, e, 1, 1)).toBe(0);
  });

  it('a camouflaged ambush is hidden though its tile is visible; a good detector reveals it', () => {
    const sim = new Simulation(world());
    clearMap(sim);
    const ctx = ctxOf(sim);
    spawnUnit(ctx, 'player', 'scout', { x: 4.5, y: 4.5 });      // detectionAccuracy 0.5 < camoStealth 0.85
    const hidden = spawnUnit(ctx, 'enemy', 'scout', { x: 6.5, y: 4.5 });
    ambush(hidden);
    let v = computeVisibility(sim, 'player', 'vision');
    expect(tile(sim, v, 6, 4)).toBe(1);
    expect(v.entities.has(hidden.id)).toBe(false);
    // revealed by firing -> visible
    hidden.revealed = 2;
    expect(computeVisibility(sim, 'player', 'vision').entities.has(hidden.id)).toBe(true);
    hidden.revealed = 0;
    // detector with accuracy 1 within its detection range
    spawnUnit(ctx, 'player', 'eye', { x: 8.5, y: 4.5 });
    v = computeVisibility(sim, 'player', 'vision');
    expect(v.entities.has(hidden.id)).toBe(true);
    // the hidden side always sees its own
    expect(computeVisibility(sim, 'enemy', 'vision').entities.has(hidden.id)).toBe(true);
  });

  it('structures under construction mark their footprint but do not observe', () => {
    const sim = new Simulation(world());
    clearMap(sim);
    const ctx = ctxOf(sim);
    const post = placeStructure(ctx, 'player', 'post', 4, 4, false);
    expect(post.buildRemaining).toBeGreaterThan(0);
    let v = computeVisibility(sim, 'player', 'vision');
    expect(tile(sim, v, 4, 4)).toBe(1);
    expect(tile(sim, v, 5, 4)).toBe(0);
    post.buildRemaining = 0;
    v = computeVisibility(sim, 'player', 'vision');
    expect(tile(sim, v, 7, 4)).toBe(1);    // footprint edge 5 + range 2 + 1 → centre 7.5 within 3
    expect(tile(sim, v, 8, 4)).toBe(0);
  });

  it('enemy structures are visible when any footprint tile is visible', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'enemy')!; // 2x2 at (14,6)
    expect(computeVisibility(sim, 'player', 'vision').entities.has(hq.id)).toBe(false);
    spawnUnit(ctx, 'player', 'scout', { x: 10.5, y: 6.5 });  // reaches tile 14 (centre 14.5 = 4 away)
    expect(computeVisibility(sim, 'player', 'vision').entities.has(hq.id)).toBe(true);
  });

  it('is deterministic and does not touch the state', () => {
    const sim = new Simulation(world());
    spawnUnit(ctxOf(sim), 'player', 'scout', { x: 4.5, y: 4.5 });
    const before = JSON.stringify(sim.state);
    const a = computeVisibility(sim, 'player', 'vision');
    const b = computeVisibility(sim, 'player', 'vision');
    expect([...a.tiles]).toEqual([...b.tiles]);
    expect([...a.entities]).toEqual([...b.entities]);
    expect(JSON.stringify(sim.state)).toBe(before);
  });
});

describe('fog in the AI view and launch options', () => {
  it('AI sees only visible enemy units when fog is on', () => {
    const mk = (fog: 'off' | 'vision') => {
      const sim = new Simulation(world((w) => { w.rules!.fog = fog; }));
      const ctx = ctxOf(sim);
      spawnUnit(ctx, 'player', 'scout', { x: 4.5, y: 4.5 });
      spawnUnit(ctx, 'enemy', 'scout', { x: 6.5, y: 4.5 });   // seen
      spawnUnit(ctx, 'enemy', 'scout', { x: 12.5, y: 1.5 });  // far away
      return buildAiView(sim, 'player');
    };
    expect(mk('off').enemy.units.scout).toBe(2);
    expect(mk('vision').enemy.units.scout).toBe(1);
  });

  it('launchWorld applies fog / victory / waves without touching the source world', () => {
    const w = world();
    const l = launchWorld(w, { waves: 'off', fog: 'vision', victory: 'survive' });
    expect(l.rules.fog).toBe('vision');
    expect(l.rules.winOnWavesCleared).toBe(true);
    expect(l.waves).toEqual([]);
    expect(w.rules.fog).toBe('off');
    expect(launchWorld(w, { waves: 'world', fog: 'world', victory: 'hq' }).rules.winOnWavesCleared).toBe(false);
    expect(launchWorld(w, { waves: 'world' }).rules).not.toBe(w.rules);
  });
});

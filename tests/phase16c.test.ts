/**
 * Phase 16c (content / map / AI): terrain camouflage + works + observer in the RTS worlds only (the TD arcade levels keep their bytes),
 * the bigger demo map, AI views without terrain works / unarmed units, footprint-correct spot hints, building rally points,
 * and the route-staged attack (staging point out of tower reach, a depot there, one committed group).
 */
import { describe, expect, it } from 'vitest';
import rawWorld from '../src/content/default-world.json';
import raw01 from '../src/content/arcade/01-first-line.json';
import raw10 from '../src/content/arcade/10-full-arsenal.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { placementError } from '../src/core/economy';
import { ctxOf } from './helpers/sim-helpers';
import { buildAiView } from '../src/ai/view';
import { ScriptedAi } from '../src/ai/scripted';
import type { Command } from '../src/core/types';

const demo = () => { const r = validateWorld(structuredClone(rawWorld)); if (!r.world) throw new Error(r.errors.join('\n')); return r.world; };

describe('phase 16c content', () => {
  const w = demo();
  it('terrain: camoRevealMul by type, sand added, roads and bridges cannot hide', () => {
    const t = (id: string) => w.terrainTypes.find((x) => x.id === id)!;
    expect(t('forest').camoRevealMul).toBeCloseTo(0.4);
    expect(t('sand').camoRevealMul).toBeGreaterThan(1.2);
    expect(t('road').camoRevealMul).toBeNull();
    expect(t('bridge').camoRevealMul).toBeNull();
    expect(t('grass').camoRevealMul).toBeUndefined();
    // the map uses the new sand and a good share of forest
    const rows = w.map.rows.join('');
    expect(rows.includes(t('sand').char)).toBe(true);
    expect(rows.split(t('forest').char).length - 1).toBeGreaterThan(300);
  });
  it('rules of the RTS world', () => {
    expect(w.rules.orders.camoRevealRange).toBeCloseTo(2.5);
    expect(w.rules.construction.camoDenyRadius).toBe(3);
    expect(w.rules.construction.guardKeepBuilders).toBe(2);
    expect(w.rules.construction.guardMaxNonCombat).toBe(1);
    expect(w.rules.logistics.constructionTrucks).toBe(1);
    expect(w.rules.artillery.spotterScatterMul).toBeCloseTo(1.2);
    expect(w.rules.artillery.friendlyDugInMul).toBeCloseTo(0.3);
    expect(w.rules.artillery.autoTargetClearance).toBe(3);
  });
  it('terrain works and the observer', () => {
    const road = w.buildings.find((b) => b.id === 'road_work')!, clear = w.buildings.find((b) => b.id === 'clear_forest')!;
    for (const b of [road, clear]) { expect(b.kind).toBe('terrain'); expect(b.locked).toBe(false); expect(b.w * b.h).toBe(1); expect(b.crew).toBeLessThanOrEqual(2); }
    expect(road.terrainWork).toEqual({ to: 'road', from: ['grass', 'sand', 'forest'] });
    expect(clear.terrainWork).toEqual({ to: 'grass', from: ['forest'] });
    expect(road.buildTime).toBeGreaterThanOrEqual(15);
    const obs = w.units.find((u) => u.id === 'observer')!;
    expect(obs.weapons).toEqual([]);
    expect(obs.requiresBuilding).toBe('barracks');
    expect(obs.detectionAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(obs.detectionRange).toBeGreaterThanOrEqual(6);
    expect(obs.abilities).toEqual(expect.arrayContaining(['entrench', 'camouflage']));
    expect(obs.cost).toBe(120);
  });
  it('the map is bigger than the old 72x64, mirrored, with the start depot on the route', () => {
    expect(w.map.width).toBeGreaterThanOrEqual(86);
    expect(w.map.height).toBeGreaterThanOrEqual(80);
    const { width: W, rows } = w.map;
    for (const r of rows) expect([...r].reverse().join('')).toBe(r);
    expect(W).toBeGreaterThan(72);
    const depot = (side: string) => w.map.structures.find((s) => s.side === side && s.defId === 'depot')!;
    expect(depot('player').x).toBeGreaterThan(W * 0.25);
    expect(depot('player').x + 2 + depot('enemy').x).toBe(W);
    // deposits spread: at least 8 per half (2x2 tiles)
    const ore = w.terrainTypes.find((t) => t.resource)!.char;
    let n = 0;
    for (const r of rows) for (let x = 0; x < W / 2; x++) if (r[x] === ore) n++;
    expect(n).toBeGreaterThanOrEqual(8 * 4);
  });
  it('TD arcade levels stay without terrain works / sand; RTS arcade 10 has them', () => {
    const w01 = validateWorld(structuredClone(raw01)).world!;
    expect(w01.buildings.some((b) => b.kind === 'terrain')).toBe(false);
    expect(w01.terrainTypes.some((t) => t.id === 'sand')).toBe(false);
    expect(w01.terrainTypes.every((t) => t.camoRevealMul === undefined)).toBe(true);
    const w10 = validateWorld(structuredClone(raw10)).world!;
    expect(w10.buildings.some((b) => b.id === 'road_work')).toBe(true);
    expect(w10.terrainTypes.find((t) => t.id === 'forest')!.camoRevealMul).toBeCloseTo(0.4);
  });
});

describe('phase 16c AI', () => {
  it('the view lists no terrain works and no unarmed units; spot hints fit every def of their footprint', () => {
    const sim = new Simulation(demo());
    for (const side of ['player', 'enemy'] as const) {
      const v = buildAiView(sim, side);
      expect(v.buildings.some((b) => b.id === 'road_work' || b.id === 'clear_forest')).toBe(false);
      expect(v.units.some((u) => u.id === 'observer')).toBe(false);
      const ctx = ctxOf(sim);
      for (const hint of v.spots.building) {
        const ids = v.buildings.filter((b) => !b.res && b.w === hint.w && b.h === hint.h).map((b) => b.id);
        expect(ids.length).toBeGreaterThan(0);
        for (const [x, y] of hint.at) for (const id of ids) expect(placementError(ctx, side, id, x, y), `${side} ${id} ${hint.w}x${hint.h} @${x},${y}`).toBeNull();
      }
      // a lab (2x2) is never offered a 1x1 hint
      const lab = v.buildings.find((b) => b.kind === 'lab');
      if (lab) expect(v.spots.building.some((h) => h.w === lab.w && h.h === lab.h && h.at.length > 0)).toBe(true);
    }
  });
  it('rallies its barracks to the muster point and never builds a terrain work (240 s)', () => {
    const sim = new Simulation(demo());
    const ai = new ScriptedAi({ tauntChance: 0 });
    const cmds: Command[] = [];
    const tr = sim.world.rules.tickRate, every = Math.round(sim.world.ai.thinkInterval * tr);
    for (let i = 0; i < 240 * tr; i++) {
      if (i > 0 && i % every === 0) for (const c of ai.decide(buildAiView(sim, 'enemy')).commands) { sim.enqueue(c); cmds.push(c); }
      sim.step();
    }
    const rally = cmds.filter((c) => c.type === 'setBuildingRally');
    expect(rally.length).toBeGreaterThanOrEqual(1);
    const b = sim.state.entities[(rally[0] as Extract<Command, { type: 'setBuildingRally' }>).entityId];
    expect(sim.defs.buildings.get(b.defId)?.kind).toBe('barracks');
    expect(b.rallyPoint).toBeTruthy();
    expect(cmds.some((c) => c.type === 'build' && (c.defId === 'road_work' || c.defId === 'clear_forest'))).toBe(false);
  });
});

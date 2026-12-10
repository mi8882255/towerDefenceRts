/**
 * Phase 13e UI helpers: construction site info (crews, materials, stall), production entries,
 * camouflage visibility, matchSpeed-preserving move commands, help card additions, order tags.
 */
import { describe, expect, it } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { buildHelpCard } from '../src/ui/help';
import { moveCommands } from '../src/ui/orders';
import { builderIds, hiddenFromViewer, ownCamo, productionAt, productionEntries, siteAt, siteInfo } from '../src/ui/site';
import { orderTags, structureInfoKey } from '../src/ui/hud-orders';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.units.push(
      { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, abilities: ['build'], produceTime: 3, requiresBuilding: 'barracks' },
      { id: 'grunt', name: 'Grunt', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 3 },
    );
    w.buildings.push({ id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0, w: 1, h: 1 });
    w.towers.push({ id: 'nest', name: 'Nest', cost: 50, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['rifle'], ammoCapacity: 50, camouflage: true, buildTime: 10, crew: 3 });
    w.towers[0].buildTime = 10;
    w.towers[0].crew = 2;
    w.rules!.startMoney = { player: 1000, enemy: 1000 };
    w.rules!.construction = { crews: { enabled: true } };
    w.rules!.production = { enabled: true };
    mod(w);
  });
}

const order = (sim: Simulation, side: 'player' | 'enemy', ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side, ids, order: o });

describe('construction site info', () => {
  it('reports progress, builders present / needed, stall and finds the site by tile', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    let si = siteInfo(ctx, site)!;
    expect(si).toMatchObject({ crew: 2, present: 0, assigned: 0, crewsOn: true, progress: 0 });
    sim.run(1);
    expect(siteInfo(ctxOf(sim), site)!.stalled).toBe('engineer');
    const a = spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 3.5, y: 9.5 });
    sim.run(2);
    si = siteInfo(ctxOf(sim), site)!;
    expect(si.present).toBe(1);
    expect(si.stalled).toBeNull();
    expect(si.progress).toBeGreaterThan(0);
    expect(builderIds(ctxOf(sim), 'player', [a.id])).toEqual([a.id]);
    expect(siteAt(sim.state, sim.defs, 'player', 3.4, 8.4)?.id).toBe(site.id);
    expect(siteAt(sim.state, sim.defs, 'enemy', 3.4, 8.4)).toBeNull();
    // panel key changes with the crew
    const k1 = structureInfoKey(sim as never, site);
    spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 4.5, y: 9.5 });
    sim.run(2);
    expect(structureInfoKey(sim as never, site)).not.toBe(k1);
  });

  it('builder order tag names the site', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const a = spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 9.5 });
    sim.run(2);
    const tags = orderTags(sim as never, ctxOf(sim), sim.state.entities[a.id]);
    expect(tags.some((g) => g.text.includes(`#${site.id}`))).toBe(true);
  });
});

describe('production entries', () => {
  it('first item of a site is active, progress follows left / produceTime, list per building', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const b = placeStructure(ctx, 'player', 'barracks', 3, 8, true);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'sapper', fromId: b.id });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'sapper', fromId: b.id });
    sim.run(1.5);
    const all = productionEntries(sim.state, sim.defs, 'player');
    expect(all.map((p) => p.active)).toEqual([true, false]);
    expect(all[0].progress).toBeCloseTo(0.5, 1);
    expect(all[1].progress).toBe(0);
    expect(productionAt(all, b.id)).toHaveLength(2);
    expect(productionAt(all, b.id + 99)).toHaveLength(0);
    expect(productionEntries(sim.state, sim.defs, 'enemy')).toEqual([]);
  });
});

describe('camouflage visibility', () => {
  it('enemy hidden structure is hidden from the viewer; own is flagged camo; revealed / detected shows', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const mine = placeStructure(ctx, 'player', 'nest', 6, 2, true);
    const theirs = placeStructure(ctx, 'enemy', 'nest', 12, 8, true);
    const plain = placeStructure(ctx, 'enemy', 'mg', 14, 8, true);
    expect(hiddenFromViewer(ctx, 'player', theirs)).toBe(true);
    expect(hiddenFromViewer(ctx, 'player', plain)).toBe(false);
    expect(hiddenFromViewer(ctx, 'player', mine)).toBe(false);
    expect(hiddenFromViewer(ctx, null, theirs)).toBe(false); // spectator sees all
    expect(ownCamo(ctx, 'player', mine)).toBe(true);
    expect(ownCamo(ctx, 'player', theirs)).toBe(false);
    theirs.revealed = 1;
    expect(hiddenFromViewer(ctxOf(sim), 'player', theirs)).toBe(false);
  });
});

describe('matchSpeed + move keeps the group', () => {
  it('moveCommands prefixes matchSpeed for units still in a group; the sim keeps the limit', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const slow = spawnUnit(ctx, 'player', 'sapper', { x: 3, y: 3 });
    const fast = spawnUnit(ctx, 'player', 'grunt', { x: 3, y: 4 });
    order(sim, 'player', [slow.id, fast.id], { type: 'matchSpeed' });
    sim.run(0.2);
    expect(sim.state.entities[fast.id].speedGroup).toBeDefined();
    const cmds = moveCommands(sim.state, 'player', [slow.id, fast.id], 9, 3, false, 16, 12);
    expect(cmds).toHaveLength(2);
    expect((cmds[0] as Extract<Command, { type: 'orderUnits' }>).order.type).toBe('matchSpeed');
    for (const c of cmds) sim.enqueue(c);
    sim.run(0.2);
    expect(sim.state.entities[fast.id].speedLimit).toBeCloseTo(1, 6);
    // no group: a single move command
    const plain = moveCommands(sim.state, 'player', [], 9, 3, false, 16, 12);
    expect(plain).toHaveLength(1);
  });
});

describe('help card additions', () => {
  it('shows produce time, crew, camouflage and the build ability', () => {
    const card = (w: ReturnType<typeof world>, id: string) => { const sim = new Simulation(w); return buildHelpCard({ world: sim.world, defs: sim.defs }, id, null, 'en')!; };
    const w = world();
    const sapper = card(w, 'sapper');
    expect(sapper.unit?.produceTime).toBe(3);
    expect(sapper.unit?.abilities.map((a) => a.id)).toContain('build');
    expect(card(w, 'nest').structure).toMatchObject({ crew: 3, camouflage: true });
    const off = card(world((x) => { x.rules!.construction = {}; x.rules!.production = { enabled: false }; }), 'nest');
    expect(off.structure?.crew).toBe(0);
    expect(card(world((x) => { x.rules!.production = { enabled: false }; }), 'sapper').unit?.produceTime).toBe(0);
  });
});

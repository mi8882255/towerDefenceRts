/**
 * Phase 12e UI helpers: minimap geometry / dots (fog), movement order status, move command, queue items,
 * research lab check, terrain info, help card mobility. The orders go through the real sim.
 */
import { describe, expect, it } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { buildHelpCard } from '../src/ui/help';
import { cameraRect, collectDots, minimapLayout, minimapToWorld, parseHex } from '../src/ui/minimap';
import { moveCommand, motionStatus, needsLab, queueItems, unitOrderStatus } from '../src/ui/orders';
import { formatCost, terrainIndexAt, terrainInfo } from '../src/ui/terrain-info';
import { orderSig, orderTags } from '../src/ui/hud-orders';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.terrainTypes.push({ id: 'swamp', char: 's', name: 'Swamp', groundCost: 3, color: '#364', moveCost: { foot: 2, wheeled: null, tracked: 4 } } as never);
    w.units.push({ id: 'tank', name: 'Tank', cost: 50, hp: 200, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true, movement: 'ground', speed: 1 });
    w.units.push({ id: 'inf', name: 'Infantry', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true, movement: 'ground', mobility: 'foot', speed: 2 });
    w.buildings.push({ id: 'lab', name: 'Lab', kind: 'lab', cost: 0, hp: 100, armorClass: 'light', detectionRange: 2 });
    mod(w);
  });
}

describe('minimap geometry', () => {
  it('layout fits the corner box for maps up to 160x100 and keeps the aspect', () => {
    const big = minimapLayout(160, 100);
    expect(big.w).toBeLessThanOrEqual(220);
    expect(big.h).toBeLessThanOrEqual(150);
    expect(big.w / big.h).toBeCloseTo(1.6, 1);
    const tall = minimapLayout(20, 100);
    expect(tall.h).toBe(150);
    expect(tall.w).toBe(30);
  });

  it('pixel -> world clamps to the map; camera rectangle is clipped to the canvas', () => {
    const l = minimapLayout(100, 50); // 2.2 px / tile -> 220 x 110
    expect(minimapToWorld(l, 110, 55, 100, 50)).toEqual({ x: expect.closeTo(50, 6), y: expect.closeTo(25, 6) });
    expect(minimapToWorld(l, -5, 999, 100, 50)).toEqual({ x: 0, y: 50 });
    const r = cameraRect(l, { x: 10, y: 5, viewW: 480, viewH: 240, scale: 24 }); // 20 x 10 tiles
    expect(r).toEqual({ x: 22, y: 11, w: 44, h: 22 });
    const edge = cameraRect(l, { x: -5, y: 45, viewW: 480, viewH: 240, scale: 24 });
    expect(edge.x).toBe(0);
    expect(edge.y + edge.h).toBe(l.h);
    expect(parseHex('#4a7')).toEqual([68, 170, 119]);
    expect(parseHex('nonsense')).toEqual([90, 90, 90]);
  });
});

describe('minimap dots respect the fog', () => {
  it('enemies only when visible, remembered structures as ghosts, own always', () => {
    const sim = new Simulation(world(), 1);
    const ctx = ctxOf(sim);
    const mine = spawnUnit(ctx, 'player', 'tank', { x: 3, y: 3 });
    const seen = spawnUnit(ctx, 'enemy', 'tank', { x: 8, y: 3 });
    const hidden = spawnUnit(ctx, 'enemy', 'inf', { x: 12, y: 8 });
    const all = collectDots(sim.state, sim.defs, { viewer: null, sees: () => false, ghosts: [] });
    expect(all.filter((d) => d.kind === 'unit')).toHaveLength(3);
    const fogged = collectDots(sim.state, sim.defs, { viewer: 'player', sees: (e) => e.id === seen.id, ghosts: [] });
    const pos = fogged.filter((d) => d.kind === 'unit').map((d) => `${d.side}:${d.x}`).sort();
    expect(pos).toEqual(['enemy:8', 'player:3']);
    expect(fogged.some((d) => d.x === hidden.x)).toBe(false);
    expect(mine.id).toBeGreaterThan(0);
    const ghost = placeStructure(ctx, 'enemy', 'lab', 5, 5, true);
    const withGhost = collectDots(sim.state, sim.defs, { viewer: 'player', sees: () => false, ghosts: [ghost] });
    expect(withGhost.filter((d) => d.kind === 'ghost')).toHaveLength(1);
    expect(withGhost.filter((d) => d.kind === 'structure' && d.side === 'enemy')).toHaveLength(0);
  });
});

describe('movement orders in the UI', () => {
  it('moveCommand clamps into the map; motionStatus / tags follow the sim orders', () => {
    const sim = new Simulation(world(), 1);
    const ctx = ctxOf(sim);
    const u = spawnUnit(ctx, 'player', 'tank', { x: 3, y: 3 });
    expect(motionStatus(u)).toBeNull();
    const c = moveCommand('player', [u.id], 99, -4, true, 16, 10);
    expect(c).toMatchObject({ type: 'orderUnits', side: 'player', order: { type: 'move', attack: true } });
    const o = (c as { order: { x: number; y: number } }).order;
    expect(o.x).toBeLessThan(16);
    expect(o.y).toBe(0);
    sim.enqueue(moveCommand('player', [u.id], 10, 6, false, 16, 10));
    sim.step();
    expect(motionStatus(u)).toMatchObject({ kind: 'move', arrived: false, x: 10, y: 6 });
    sim.enqueue(moveCommand('player', [u.id], 10, 6, true, 16, 10));
    sim.step();
    expect(motionStatus(u)?.kind).toBe('attackMove');
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [u.id], order: { type: 'hold' } });
    sim.step();
    expect(motionStatus(u)).toMatchObject({ kind: 'hold', arrived: true });
    expect(unitOrderStatus(ctxOf(sim), u).motion?.kind).toBe('hold');
    const sig = orderSig(u);
    u.supplyBlocked = true;
    expect(orderSig(u)).not.toBe(sig);
    const tags = orderTags(sim as never, ctxOf(sim), u).map((x) => x.cls);
    expect(tags).toContain('tag bad');
    const r = spawnUnit(ctx, 'player', 'tank', { x: 4, y: 4 });
    r.state = 'retreating';
    r.retreatReason = 'order';
    expect(motionStatus(r)?.kind).toBe('resupply');
  });
});

describe('queue, lab, terrain', () => {
  it('queueItems names and costs the waiting commands', () => {
    const sim = new Simulation(world(), 1);
    const q = queueItems(sim.defs, [
      { type: 'spawnUnit', side: 'player', unitId: 'tank', spawnId: 'p1' },
      { type: 'build', side: 'player', defId: 'lab', x: 2, y: 2 },
      { type: 'research', side: 'player', upgradeId: 'nope' },
    ]);
    expect(q.map((i) => [i.index, i.kind, i.name, i.cost])).toEqual([[0, 'unit', 'Tank', 50], [1, 'build', 'Lab', 0], [2, 'research', 'nope', 0]]);
    expect(queueItems(sim.defs, undefined)).toEqual([]);
  });

  it('needsLab: only when the world has labs and the side has no completed one', () => {
    const noLabWorld = new Simulation(quietWorld(), 1);
    expect(needsLab(noLabWorld.state, noLabWorld.defs, noLabWorld.world.buildings, 'player')).toBe(false);
    const sim = new Simulation(world(), 1);
    expect(needsLab(sim.state, sim.defs, sim.world.buildings, 'player')).toBe(true);
    const lab = placeStructure(ctxOf(sim), 'player', 'lab', 4, 4, false);
    expect(needsLab(sim.state, sim.defs, sim.world.buildings, 'player')).toBe(true); // under construction
    lab.buildRemaining = 0;
    expect(needsLab(sim.state, sim.defs, sim.world.buildings, 'player')).toBe(false);
    expect(needsLab(sim.state, sim.defs, sim.world.buildings, 'enemy')).toBe(true);
  });

  it('terrain info: name and cost per mobility; help card lists slow / impassable terrain', () => {
    const sim = new Simulation(world(), 1);
    const swamp = sim.defs.terrainTypes.findIndex((x) => x.id === 'swamp');
    const info = terrainInfo(sim.defs, swamp)!;
    expect(info.def.name).toBe('Swamp');
    expect(info.costs).toEqual({ foot: 2, wheeled: null, tracked: 4 });
    expect(formatCost(info.costs.wheeled)).toBe('✗');
    expect(formatCost(2.5)).toBe('×2.5');
    expect(terrainIndexAt(sim.grid, -1, 0)).toBeNull();
    expect(terrainIndexAt(sim.grid, 0.5, 0.5)).toBe(sim.grid.terrain[0]);
    const card = buildHelpCard({ world: sim.world, defs: sim.defs }, 'inf', null, 'en')!;
    expect(card.unit?.mobility).toBe('foot');
    expect(card.unit?.terrain.find((x) => x.id === 'swamp')?.cost).toBe(2);
    const tank = buildHelpCard({ world: sim.world, defs: sim.defs }, 'tank', null, 'en')!;
    expect(tank.unit?.mobility).toBe('tracked');
  });
});

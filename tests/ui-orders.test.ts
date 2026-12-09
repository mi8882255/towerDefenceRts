/**
 * Phase 9c UI helpers (src/ui/orders.ts): selection, group capabilities, order status, guard
 * requests, repair status; plus the order commands they lead to, run through the real sim.
 */
import { describe, expect, it } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { makeStatContext } from '../src/core/stats';
import {
  abilityGrants, clampedSpot, countByDef, draftTrigger, groupCaps, guardSpawnCommand, guardsOf, isOrderable,
  liveSelection, repairStatus, speedRange, toggleInSelection, unitOrderStatus, unitsInRect,
} from '../src/ui/orders';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.armorClasses.push({ id: 'heavy', name: 'Heavy' });
    w.units.push(
      { id: 'tank', name: 'Tank', cost: 50, hp: 200, armorClass: 'heavy', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, abilities: ['entrench'] },
      { id: 'inf', name: 'Infantry', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['entrench', 'camouflage'] },
      { id: 'jet', name: 'Jet', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'air', speed: 3, requiresBuilding: 'field' },
      { id: 'truck', name: 'Truck', cost: 10, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'road', speed: 2, behavior: 'supply', cargo: 10 },
    );
    w.buildings.push({ id: 'field', name: 'Field', kind: 'airfield', cost: 0, hp: 400, armorClass: 'light', detectionRange: 4, w: 1, h: 1 });
    w.upgrades = [
      { id: 'camo', name: 'Camo', cost: 0, scope: 'global', appliesTo: { kind: 'unit', ids: ['tank'] }, effects: [{ type: 'grantAbility', ability: 'camouflage' }] },
      { id: 'dig', name: 'Dig', cost: 0, scope: 'global', appliesTo: { kind: 'any', ids: [] }, effects: [{ type: 'grantAbility', ability: 'entrench' }] },
    ];
    w.map.spawns.push({ id: 'p1', side: 'player', x: 1.5, y: 5.5 });
    mod(w);
  });
}

describe('ui orders helpers', () => {
  it('selection: box, toggle, live, counts; only own orderable units', () => {
    const sim = new Simulation(world(), 1);
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'player', 'tank', { x: 3, y: 3 });
    const b = spawnUnit(ctx, 'player', 'inf', { x: 4, y: 4 });
    const c = spawnUnit(ctx, 'player', 'truck', { x: 4, y: 5 });
    const d = spawnUnit(ctx, 'enemy', 'tank', { x: 5, y: 4 });
    const far = spawnUnit(ctx, 'player', 'tank', { x: 12, y: 8 });
    const { state, defs } = sim;
    expect(isOrderable(defs, c, 'player')).toBe(false);
    expect(isOrderable(defs, d, 'player')).toBe(false);
    expect(isOrderable(defs, a, null)).toBe(false);
    expect(unitsInRect(state, defs, 'player', { x0: 6, y0: 6, x1: 2, y1: 2 })).toEqual([a.id, b.id]);
    expect(unitsInRect(state, defs, 'player', { x0: 0, y0: 0, x1: 16, y1: 10 })).toEqual([a.id, b.id, far.id]);
    expect(toggleInSelection([a.id], b.id)).toEqual([a.id, b.id]);
    expect(toggleInSelection([a.id, b.id], a.id)).toEqual([b.id]);
    expect(countByDef(state, [a.id, b.id, far.id])).toEqual([{ defId: 'tank', ids: [a.id, far.id] }, { defId: 'inf', ids: [b.id] }]);
    b.hp = 0;
    expect(liveSelection(state, [a.id, b.id, 999])).toEqual([a.id]);
  });

  it('group caps: slowest speed, who can dig in / camouflage, grants by research', () => {
    const sim = new Simulation(world(), 1);
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'player', 'tank', { x: 3, y: 3 });
    const b = spawnUnit(ctx, 'player', 'inf', { x: 4, y: 4 });
    const j = spawnUnit(ctx, 'player', 'jet', { x: 4, y: 4 });
    const caps = groupCaps(ctx, [a.id, b.id, j.id], 'player');
    expect(caps.units.map((e) => e.id)).toEqual([a.id, b.id, j.id]);
    expect(caps.slowest).toBe(1);
    expect(caps.canDig.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(caps.canCamo.map((e) => e.id)).toEqual([b.id]);
    expect(abilityGrants(sim.defs, 'tank', 'camouflage')).toEqual(['camo']);
    expect(abilityGrants(sim.defs, 'inf', 'camouflage')).toEqual([]);
    expect(abilityGrants(sim.defs, 'inf', 'entrench')).toEqual(['dig']);
    sim.state.sides.player.researched.push('camo');
    expect(groupCaps(ctxOf(sim), [a.id, b.id], 'player').canCamo.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(speedRange(1)).toEqual({ min: 0.1, max: 1, step: 0.05 });
    expect(clampedSpot({ x: 0, y: 0 }, 10, 0, 4)).toEqual({ x: 4, y: 0 });
    expect(clampedSpot({ x: 0, y: 0 }, 1, 1, 4)).toEqual({ x: 1, y: 1 });
  });

  it('order status follows the core: moving → digging → dug, ambush camouflage, guard, speed', () => {
    const sim = new Simulation(world((w) => { w.rules!.orders = { digInTime: 1 }; }), 1);
    const ctx = ctxOf(sim);
    const b = spawnUnit(ctx, 'player', 'inf', { x: 3.5, y: 3.5 });
    const trigger = draftTrigger({ open: true, armorClasses: ['heavy'], unitIds: [], minCount: 2.7 });
    expect(trigger).toEqual({ minCount: 2, armorClasses: ['heavy'] });
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [b.id], order: { type: 'ambush', x: 4.5, y: 3.5, trigger } });
    sim.step();
    let st = unitOrderStatus(makeStatContext(sim.world, sim.defs, sim.grid, sim.state), b);
    expect(st.order?.type).toBe('ambush');
    expect(st.order?.phase).toBe('moving');
    for (let i = 0; i < 30; i++) sim.step();
    st = unitOrderStatus(makeStatContext(sim.world, sim.defs, sim.grid, sim.state), b);
    expect(st.order?.phase).toBe('dug');
    expect(st.order?.camouflaged).toBe(true);
    expect(st.order?.sprung).toBe(false);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [b.id], order: { type: 'speed', limit: 0.5 } });
    sim.step();
    expect(unitOrderStatus(ctxOf(sim), b).speedLimit).toBe(0.5);
    // guard an own structure
    const hq = Object.values(sim.state.entities).find((e) => e.defId === 'hq' && e.side === 'player')!;
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [b.id], order: { type: 'guard', targetId: hq.id } });
    sim.step();
    const g = unitOrderStatus(ctxOf(sim), b);
    expect(g.guardOf).toBe(hq.id);
    expect(g.order).toBeNull();
    expect(guardsOf(sim.state, hq.id).map((e) => e.id)).toEqual([b.id]);
  });

  it('guard request command: spawn point, or the launch building nearest to the structure', () => {
    const sim = new Simulation(world(), 1);
    const ctx = ctxOf(sim);
    const hq = Object.values(sim.state.entities).find((e) => e.defId === 'hq' && e.side === 'player')!;
    const unit = (id: string) => sim.defs.units.get(id)!;
    expect(guardSpawnCommand(sim.state, 'player', unit('tank'), hq.id, 'p1'))
      .toEqual({ type: 'spawnUnit', side: 'player', unitId: 'tank', spawnId: 'p1', guardId: hq.id });
    expect(guardSpawnCommand(sim.state, 'player', unit('tank'), hq.id, undefined)).toEqual({ error: 'noSpawn' });
    expect(guardSpawnCommand(sim.state, 'player', unit('jet'), hq.id, 'p1')).toEqual({ error: 'needsBuilding' });
    const far = placeStructure(ctx, 'player', 'field', 10, 1, true);
    const near = placeStructure(ctx, 'player', 'field', 3, 2, true);
    const cmd = guardSpawnCommand(sim.state, 'player', unit('jet'), hq.id, 'p1');
    expect(cmd).toEqual({ type: 'spawnUnit', side: 'player', unitId: 'jet', fromId: near.id, guardId: hq.id });
    void far;
    // the command works in the sim
    sim.state.sides.player.money = 1000;
    sim.enqueue(cmd as never);
    sim.step();
    expect(guardsOf(sim.state, hq.id).map((e) => e.defId)).toEqual(['jet']);
  });

  it('repair status: waiting after damage, repairing, paused without money', () => {
    const sim = new Simulation(world((w) => { w.rules!.repair = { delay: 5, rate: 0.1, costPerHp: 1 }; }), 1);
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'mg', 6, 1, true);
    const rc = () => repairStatus(makeStatContext(sim.world, sim.defs, sim.grid, sim.state), t);
    expect(rc()).toBeNull();
    t.hp = 50;
    t.lastDamagedAt = sim.state.time;
    expect(rc()).toEqual({ kind: 'waiting', s: 5 });
    sim.state.time += 6;
    sim.state.sides.player.money = 100;
    expect(rc()).toEqual({ kind: 'repairing' });
    sim.state.sides.player.money = 0;
    expect(rc()).toEqual({ kind: 'noMoney' });
    // materials repair on → money repair is off
    const sim2 = new Simulation(world((w) => {
      w.ammoTypes.push({ id: 'mat', name: 'Mat', damage: 0 });
      w.buildings.push({ id: 'fac', name: 'Fac', kind: 'factory', cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, produces: ['mat'], productionRate: 1, storage: 10 });
      w.rules!.construction = { materials: true, materialsAmmoType: 'mat' };
    }), 1);
    const t2 = placeStructure(ctxOf(sim2), 'player', 'mg', 6, 1, true);
    t2.hp = 10;
    expect(repairStatus(ctxOf(sim2), t2)).toBeNull();
  });
});

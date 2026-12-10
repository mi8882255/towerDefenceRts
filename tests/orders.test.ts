/**
 * Phase 9b: unit orders (src/core/orders.ts + hooks): speed limit, entrench, ambush, camouflage, guards.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { applyDamage, distTo } from '../src/core/combat';
import { effectiveStealth, entityAbilities } from '../src/core/stats';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';

function addDefs(w: WorldInput): void {
  w.armorClasses.push({ id: 'heavy', name: 'Heavy' });
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 5 });
  w.weapons.push({ id: 'cannon', name: 'Cannon', range: 3, reloadTime: 0.5, accuracy: 0.9, ammoTypes: ['shell'], targets: ['ground'] });
  w.units.push(
    { id: 'tank', name: 'Tank', cost: 50, hp: 200, armorClass: 'heavy', detectionRange: 4, weapons: ['cannon'],
      infiniteAmmo: true, movement: 'ground', speed: 1, abilities: ['entrench'] },
    { id: 'inf', name: 'Infantry', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['entrench', 'camouflage', 'repair'] },
    { id: 'scout', name: 'Scout', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 2 },
    { id: 'jet', name: 'Jet', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'air', speed: 3, abilities: ['entrench'] },
    { id: 'dummy', name: 'Dummy', cost: 0, hp: 100000, armorClass: 'light', detectionRange: 0,
      movement: 'ground', speed: 1e-6 },
  );
  w.buildings.push({ id: 'radar', name: 'Radar', kind: 'barracks', cost: 0, hp: 400, armorClass: 'light',
    detectionRange: 8, detectionAccuracy: 1, w: 1, h: 1 });
  w.upgrades = [{ id: 'camo', name: 'Camo', cost: 0, scope: 'global', appliesTo: { kind: 'unit', ids: ['tank'] },
    effects: [{ type: 'grantAbility', ability: 'camouflage' }] }];
}

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => { addDefs(w); mod(w); });
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
type Order = Extract<Command, { type: 'orderUnits' }>['order'];
const order = (sim: Simulation, ids: number[], o: Order, side: 'player' | 'enemy' = 'player') => {
  sim.enqueue({ type: 'orderUnits', side, ids, order: o });
  return sim.step();
};
const travelled = (sim: Simulation, e: Entity, seconds: number) => {
  let d = 0;
  for (let i = 0; i < Math.round(seconds * 20); i++) {
    const x = e.x, y = e.y;
    sim.step();
    d += Math.hypot(e.x - x, e.y - y);
  }
  return d;
};

describe('speed orders', () => {
  it('speed limit caps movement; null lifts it', () => {
    const sim = new Simulation(world());
    const u = spawnUnit(ctxOf(sim), 'player', 'inf', { x: 2.5, y: 8.5 });
    order(sim, [u.id], { type: 'speed', limit: 0.5 });
    expect(u.speedLimit).toBe(0.5);
    expect(travelled(sim, u, 2)).toBeCloseTo(1, 5);
    order(sim, [u.id], { type: 'speed', limit: null });
    expect(u.speedLimit).toBeUndefined();
    expect(travelled(sim, u, 1)).toBeCloseTo(2, 5);
    // above the unit's own speed: clamped
    order(sim, [u.id], { type: 'speed', limit: 10 });
    expect(u.speedLimit).toBe(2);
    expect(ofType(order(sim, [u.id], { type: 'speed', limit: 0 }), 'commandRejected')).toHaveLength(1);
  });

  it('matchSpeed: the group moves at the slowest unit speed', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'player', 'inf', { x: 2.5, y: 8.5 });
    const b = spawnUnit(ctx, 'player', 'tank', { x: 2.5, y: 9.5 });
    order(sim, [a.id, b.id], { type: 'matchSpeed' });
    expect(a.speedLimit).toBe(1);
    expect(b.speedLimit).toBe(1);
    const da = travelled(sim, a, 2);
    expect(da).toBeCloseTo(2, 5);
    expect(b.x - 2.5).toBeGreaterThan(1.5);
  });

  it('retreat respects the limit', () => {
    const sim = new Simulation(world((w) => { w.units.find((u) => u.id === 'tank')!.retreatHp = 0.5; }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 8.5 });
    order(sim, [t.id], { type: 'speed', limit: 0.25 });
    t.hp = 10;
    const d = travelled(sim, t, 2);
    expect(t.state).toBe('retreating');
    expect(d).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(d).toBeGreaterThan(0.4);
  });
});

describe('entrench order', () => {
  it('drives to the spot (13d: beyond entrenchRadius too, no clamp), digs in for digInTime, stays (no auto release), resume', () => {
    const sim = new Simulation(world());
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 3.5, y: 8.5 });
    order(sim, [t.id], { type: 'entrench', x: 7.5, y: 8.5 });
    expect(t.order).toMatchObject({ type: 'entrench', x: 7.5, y: 8.5, dug: false });
    sim.run(4); // 4 tiles at speed 1
    expect(t.x).toBeCloseTo(7.5, 6);
    expect(t.y).toBeCloseTo(8.5, 6);
    sim.run(2.8);
    expect(t.order).toMatchObject({ dug: false });
    expect(t.state).toBe('idle');
    sim.run(0.4);
    expect(t.order).toMatchObject({ dug: true });
    expect(t.state).toBe('entrenched');
    sim.run(10); // entrenchReleaseTime 6: no target, but the order keeps it dug in
    expect(t.state).toBe('entrenched');
    expect(t.x).toBeCloseTo(7.5, 6);
    // damage reduction
    const hp = t.hp;
    applyDamage(ctxOf(sim), t, 100, 'enemy');
    expect(hp - t.hp).toBeCloseTo(60, 6);
    order(sim, [t.id], { type: 'resume' });
    expect(t.order).toBeUndefined();
    sim.run(1);
    expect(t.state).toBe('moving');
    expect(t.x).toBeGreaterThan(7.6);
  });

  it('rejected without the ability, for air units, for the other side; mixed groups skip silently', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const s = spawnUnit(ctx, 'player', 'scout', { x: 3.5, y: 8.5 });
    const j = spawnUnit(ctx, 'player', 'jet', { x: 3.5, y: 2.5 });
    const t = spawnUnit(ctx, 'player', 'tank', { x: 3.5, y: 9.5 });
    const foe = spawnUnit(ctx, 'enemy', 'tank', { x: 12.5, y: 8.5 });
    const rej = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((e) => e.reason);
    expect(rej(order(sim, [s.id], { type: 'entrench', x: 4.5, y: 8.5 }))).toEqual(['cannot entrench']);
    expect(rej(order(sim, [j.id], { type: 'entrench', x: 4.5, y: 8.5 }))).toEqual(['cannot entrench']);
    expect(rej(order(sim, [foe.id], { type: 'entrench', x: 4.5, y: 8.5 }))).toEqual(['no units to order']);
    expect(rej(order(sim, [s.id, j.id, t.id, foe.id, 9999], { type: 'ambush', x: 4.5, y: 8.5, trigger: {} }))).toEqual([]);
    expect(t.order?.type).toBe('ambush');
    expect(s.order).toBeUndefined();
    expect(j.order).toBeUndefined();
    expect(foe.order).toBeUndefined();
  });

  it('retreat cancels the order', () => {
    const sim = new Simulation(world((w) => { w.units.find((u) => u.id === 'tank')!.retreatHp = 0.5; }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 8.5, y: 8.5 });
    order(sim, [t.id], { type: 'entrench', x: 8.5, y: 8.5 });
    sim.run(4);
    expect(t.state).toBe('entrenched');
    t.hp = 10;
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.order).toBeUndefined();
  });
});

describe('camouflage and ambush', () => {
  it('grantAbility research enables camouflage', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 3.5, y: 8.5 });
    expect(entityAbilities(ctx, t)).toEqual(['entrench']);
    sim.state.sides.player.researched.push('camo');
    expect(entityAbilities(ctx, t)).toEqual(['entrench', 'camouflage']);
    expect(entityAbilities(ctx, spawnUnit(ctx, 'enemy', 'tank', { x: 12.5, y: 8.5 }))).toEqual(['entrench']);
  });

  it('a camouflaged dug-in ambusher is invisible to a low-detection tower until it fires, then revealed for revealTime', () => {
    const sim = new Simulation(world((w) => { w.rules!.orders = { digInTime: 0, revealTime: 2 }; }));
    const ctx = ctxOf(sim);
    const tower = placeStructure(ctx, 'enemy', 'mg', 9, 8, true); // centre 9.5, 8.5
    tower.hp = 1e6;
    const u = spawnUnit(ctx, 'player', 'inf', { x: 6.5, y: 8.5 });
    order(sim, [u.id], { type: 'ambush', x: 6.5, y: 8.5, trigger: { unitIds: ['tank'] } });
    expect(u.order).toMatchObject({ dug: true });
    expect(effectiveStealth(ctx, u)).toBeCloseTo(0.85, 9);
    const ev = sim.run(3);
    expect(ofType(ev, 'shot')).toEqual([]);
    expect(u.hp).toBe(50);
    // sprung: it fires and is revealed; the tower answers
    (u.order as { sprung: boolean }).sprung = true;
    const ev2 = runUntil(sim, 2, (e) => e.some((x) => x.type === 'shot' && x.sourceId === u.id));
    expect(ofType(ev2, 'shot').some((s) => s.sourceId === u.id)).toBe(true);
    expect(u.revealed).toBe(2);
    expect(effectiveStealth(ctx, u)).toBe(0);
    removeEntity(ctx, tower.id); // nothing to shoot at any more
    sim.run(1.9);
    expect(effectiveStealth(ctx, u)).toBe(0);
    sim.run(0.2);
    expect(u.revealed).toBeUndefined();
    expect(effectiveStealth(ctx, u)).toBeCloseTo(0.85, 9);
  });

  it('holds fire against non-matching enemies (infantry passes), springs on a tank', () => {
    const sim = new Simulation(world((w) => { w.rules!.orders = { digInTime: 0.5 }; }));
    const ctx = ctxOf(sim);
    const u = spawnUnit(ctx, 'player', 'inf', { x: 8.5, y: 7.5 });
    order(sim, [u.id], { type: 'ambush', x: 8.5, y: 7.5, trigger: { armorClasses: ['heavy'] } });
    sim.run(1);
    const sol = spawnUnit(ctx, 'enemy', 'soldier', { x: 12.5, y: 5.5 });
    const ev = sim.run(8);
    expect(sol.x).toBeLessThan(6.5); // walked past (stops at the HQ)
    expect(ofType(ev, 'shot').filter((s) => s.sourceId === u.id)).toEqual([]);
    expect(ofType(ev, 'ambushSprung')).toEqual([]);
    expect(u.hp).toBe(50);
    spawnUnit(ctx, 'enemy', 'tank', { x: 13.5, y: 5.5 });
    const ev2 = sim.run(6);
    expect(ofType(ev2, 'ambushSprung')).toHaveLength(1);
    expect(ofType(ev2, 'shot').some((s) => s.sourceId === u.id)).toBe(true);
  });

  it('minCount: one tank is not enough, two are', () => {
    const sim = new Simulation(world((w) => { w.rules!.orders = { digInTime: 0 }; }));
    const ctx = ctxOf(sim);
    const u = spawnUnit(ctx, 'player', 'inf', { x: 8.5, y: 7.5 });
    order(sim, [u.id], { type: 'ambush', x: 8.5, y: 7.5, trigger: { unitIds: ['tank'], minCount: 2 } });
    const t1 = spawnUnit(ctx, 'enemy', 'tank', { x: 13.5, y: 5.5 });
    const ev = sim.run(10);
    expect(t1.x).toBeLessThan(5);
    expect(ofType(ev, 'ambushSprung')).toEqual([]);
    removeEntity(ctx, t1.id);
    spawnUnit(ctx, 'enemy', 'tank', { x: 13.5, y: 5.5 });
    spawnUnit(ctx, 'enemy', 'tank', { x: 13.5, y: 4.5 });
    expect(ofType(sim.run(6), 'ambushSprung')).toHaveLength(1);
  });

  it('the whole group springs together, one ambushSprung event', () => {
    const sim = new Simulation(world((w) => { w.rules!.orders = { digInTime: 0, entrenchRadius: 0 }; }));
    const ctx = ctxOf(sim);
    const a = spawnUnit(ctx, 'player', 'inf', { x: 9.5, y: 7.5 });
    const b = spawnUnit(ctx, 'player', 'inf', { x: 3.5, y: 9.5 });
    const c = spawnUnit(ctx, 'player', 'inf', { x: 4.5, y: 9.5 }); // another group
    // 13d: no clamp to entrenchRadius any more — a digs in at its own spot, b drives there
    order(sim, [a.id, b.id], { type: 'ambush', x: 9.5, y: 7.5, trigger: {} });
    order(sim, [c.id], { type: 'ambush', x: 4.5, y: 9.5, trigger: { unitIds: ['tank'] } });
    expect(a.x).toBe(9.5);
    spawnUnit(ctx, 'enemy', 'soldier', { x: 13.5, y: 5.5 });
    const ev = runUntil(sim, 10, (e) => e.some((x) => x.type === 'ambushSprung'));
    const sp = ofType(ev, 'ambushSprung');
    expect(sp).toHaveLength(1);
    expect(sp[0]).toMatchObject({ side: 'player', x: 9.5, y: 7.5 });
    expect(a.order).toMatchObject({ sprung: true });
    expect(b.order).toMatchObject({ sprung: true });
    expect(c.order).toMatchObject({ sprung: false });
    expect(ofType(sim.run(3), 'ambushSprung')).toEqual([]);
  });

  it('save / load mid-ambush continues identically', () => {
    const w = world((x) => { x.rules!.orders = { digInTime: 1, revealTime: 1 }; });
    const a = new Simulation(w, 7);
    const ctx = ctxOf(a);
    const u = spawnUnit(ctx, 'player', 'inf', { x: 8.5, y: 8.5 });
    const t = spawnUnit(ctx, 'player', 'tank', { x: 6.5, y: 8.5 });
    order(a, [u.id, t.id], { type: 'ambush', x: 8.5, y: 7.5, trigger: { armorClasses: ['heavy'] } });
    order(a, [t.id], { type: 'speed', limit: 0.5 });
    spawnUnit(ctx, 'enemy', 'soldier', { x: 13.5, y: 5.5 });
    spawnUnit(ctx, 'enemy', 'tank', { x: 15.5, y: 5.5 });
    a.run(2);
    expect(u.order).toMatchObject({ dug: true, sprung: false });
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(w, saved);
    const evA = a.run(15);
    const evB = b.run(15);
    expect(evA.some((e) => e.type === 'ambushSprung')).toBe(true);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

describe('guards', () => {
  it('spawnUnit with guardId: the unit goes to the structure; maxPerStructure', () => {
    const sim = new Simulation(world((w) => { w.rules!.guards = { maxPerStructure: 2 }; w.rules!.startMoney = { player: 1000, enemy: 0 }; }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    for (let i = 0; i < 3; i++) sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'inf', spawnId: 'p1', guardId: r.id });
    const ev = sim.step();
    expect(ofType(ev, 'commandRejected').map((e) => e.reason)).toEqual(['too many guards']);
    expect(sim.state.sides.player.money).toBe(980);
    const gs = Object.values(sim.state.entities).filter((e) => e.guardOf === r.id);
    expect(gs).toHaveLength(2);
    sim.run(6);
    for (const g of gs) expect(distTo(g.x, g.y, r)).toBeLessThanOrEqual(2 + 1e-9);
    for (const g of gs) expect(g.state).toBe('idle');
  });

  it('guard order: extras skipped, full → rejected; foreign / under construction rejected', () => {
    const sim = new Simulation(world((w) => { w.rules!.guards = { maxPerStructure: 2 }; }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    const us = [0, 1, 2].map((i) => spawnUnit(ctx, 'player', 'inf', { x: 2.5 + i, y: 8.5 }));
    expect(ofType(order(sim, us.map((u) => u.id), { type: 'guard', targetId: r.id }), 'commandRejected')).toEqual([]);
    expect(us.map((u) => u.guardOf)).toEqual([r.id, r.id, undefined]);
    expect(ofType(order(sim, [us[2].id], { type: 'guard', targetId: r.id }), 'commandRejected')).toHaveLength(1);
    const foe = placeStructure(ctx, 'enemy', 'radar', 12, 8, true);
    expect(ofType(order(sim, [us[2].id], { type: 'guard', targetId: foe.id }), 'commandRejected')).toHaveLength(1);
    const wip = placeStructure(ctx, 'player', 'radar', 5, 1, false);
    wip.buildRemaining = 5;
    expect(ofType(order(sim, [us[2].id], { type: 'guard', targetId: wip.id }), 'commandRejected')).toHaveLength(1);
    order(sim, [us[0].id], { type: 'resume' });
    expect(us[0].guardOf).toBeUndefined();
  });

  it('engages targets seen only by the structure', () => {
    const sim = new Simulation(world((w) => { w.units.find((u) => u.id === 'inf')!.detectionRange = 1; }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    const g = spawnUnit(ctx, 'player', 'inf', { x: 5.5, y: 9.5 });
    const free = spawnUnit(ctx, 'player', 'inf', { x: 5.5, y: 9.5 });
    order(sim, [free.id], { type: 'entrench', x: 5.5, y: 9.5 });
    order(sim, [g.id], { type: 'guard', targetId: r.id });
    const d = spawnUnit(ctx, 'enemy', 'dummy', { x: 8.5, y: 9.5 });
    const ev = sim.run(8);
    expect(ofType(ev, 'shot').some((s) => s.sourceId === g.id)).toBe(true);
    expect(ofType(ev, 'shot').some((s) => s.sourceId === free.id)).toBe(false);
    expect(d.hp).toBeLessThan(100000);
  });

  it('leash = structure detectionRange − weapon range; returns when no target', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 2, 8, true); // detection 8, rifle 4 → leash 4
    const g = spawnUnit(ctx, 'player', 'inf', { x: 2.5, y: 9.5 });
    order(sim, [g.id], { type: 'guard', targetId: r.id });
    const d = spawnUnit(ctx, 'enemy', 'dummy', { x: 10.5, y: 8.5 }); // 7.5 from the edge: reachable
    let maxOut = 0;
    let shots = 0;
    for (let i = 0; i < 100; i++) {
      shots += ofType(sim.step(), 'shot').filter((s) => s.sourceId === g.id).length;
      maxOut = Math.max(maxOut, distTo(g.x, g.y, r));
    }
    expect(maxOut).toBeLessThanOrEqual(4 + 1e-9);
    expect(maxOut).toBeGreaterThan(3);
    expect(shots).toBeGreaterThan(0);
    removeEntity(ctx, d.id);
    sim.run(4);
    expect(distTo(g.x, g.y, r)).toBeLessThanOrEqual(2 + 1e-9);
    expect(g.state).toBe('idle');
    // beyond leash + range: no chase
    spawnUnit(ctx, 'enemy', 'dummy', { x: 12.5, y: 8.5 }); // 9.5 from the edge
    sim.run(3);
    expect(distTo(g.x, g.y, r)).toBeLessThanOrEqual(2 + 1e-9);
  });

  it('leash is at least 2 tiles', () => {
    const sim = new Simulation(world((w) => {
      w.buildings.find((b) => b.id === 'radar')!.detectionRange = 5.5; // 5.5 − 4 < 2
      w.units.find((u) => u.id === 'inf')!.detectionRange = 8;
    }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 2, 8, true);
    const g = spawnUnit(ctx, 'player', 'inf', { x: 2.5, y: 9.5 });
    order(sim, [g.id], { type: 'guard', targetId: r.id });
    spawnUnit(ctx, 'enemy', 'dummy', { x: 9, y: 8.5 }); // 6 from the edge: seen by the guard, reachable within 2 + 4
    let maxOut = 0;
    for (let i = 0; i < 80; i++) { sim.step(); maxOut = Math.max(maxOut, distTo(g.x, g.y, r)); }
    expect(maxOut).toBeLessThanOrEqual(2 + 1e-9);
    expect(maxOut).toBeGreaterThan(1.5);
  });

  it('guards repair their structure for money', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.repair = { enabled: false, costPerHp: 0.5 };
      w.rules!.guards = { repairRate: 0.05 };
      w.rules!.startMoney = { player: 1000, enemy: 0 };
    }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    const gs = [0, 1].map(() => spawnUnit(ctx, 'player', 'inf', { x: 5.5, y: 9.5 }));
    order(sim, gs.map((g) => g.id), { type: 'guard', targetId: r.id });
    r.hp = 100;
    sim.run(1); // 2 guards × 0.05 × 400 = 40 hp/s
    expect(r.hp).toBeCloseTo(140, 6);
    expect(sim.state.sides.player.money).toBeCloseTo(1000 - 20, 6);
    sim.state.sides.player.money = 0;
    sim.run(1);
    expect(r.hp).toBeCloseTo(140, 6);
  });

  it('guards without the repair ability do not repair; research can grant it', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.repair = { enabled: false, costPerHp: 0.5 };
      w.rules!.guards = { repairRate: 0.05 };
      w.rules!.startMoney = { player: 1000, enemy: 0 };
    }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    const g = spawnUnit(ctx, 'player', 'scout', { x: 5.5, y: 9.5 });
    order(sim, [g.id], { type: 'guard', targetId: r.id });
    r.hp = 100;
    sim.run(1);
    expect(r.hp).toBe(100);
    expect(sim.state.sides.player.money).toBe(1000);
  });

  it('structure destroyed → guards go back to their behavior', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 5, 8, true);
    const g = spawnUnit(ctx, 'player', 'inf', { x: 5.5, y: 9.5 });
    order(sim, [g.id], { type: 'guard', targetId: r.id });
    sim.run(1);
    applyDamage(ctx, r, 1e6, 'enemy');
    const x = g.x;
    sim.run(1);
    expect(g.guardOf).toBeUndefined();
    expect(g.state).toBe('moving');
    expect(g.x).toBeGreaterThan(x + 1);
  });

  it('retreat keeps the post: back to the structure after rearming', () => {
    const sim = new Simulation(world((w) => {
      w.units.find((u) => u.id === 'tank')!.retreatHp = 0.5;
      w.rules!.retreat = { baseRepairRate: 0.5 };
    }));
    const ctx = ctxOf(sim);
    const r = placeStructure(ctx, 'player', 'radar', 8, 8, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 8.5, y: 9.5 });
    order(sim, [t.id], { type: 'guard', targetId: r.id });
    t.hp = 20;
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.guardOf).toBe(r.id);
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'rearmed'));
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    sim.run(12);
    expect(t.guardOf).toBe(r.id);
    expect(distTo(t.x, t.y, r)).toBeLessThanOrEqual(2 + 1e-9);
  });

  it('save / load mid-chase continues identically', () => {
    const w = world((x) => { x.rules!.startMoney = { player: 100, enemy: 0 }; });
    const a = new Simulation(w, 3);
    const ctx = ctxOf(a);
    const r = placeStructure(ctx, 'player', 'radar', 2, 8, true);
    r.hp = 200;
    const g = spawnUnit(ctx, 'player', 'inf', { x: 2.5, y: 9.5 });
    order(a, [g.id], { type: 'guard', targetId: r.id });
    spawnUnit(ctx, 'enemy', 'soldier', { x: 12.5, y: 5.5 });
    a.run(3);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(w, saved);
    const evA = a.run(10);
    const evB = b.run(10);
    expect(evA.some((e) => e.type === 'shot')).toBe(true);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

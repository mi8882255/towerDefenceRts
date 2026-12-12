/**
 * Phase 17a (core): timed local upgrades (upgradeTime / materials), addTruck (depots as truck homes), productionSlots,
 * orders.entrenchCamo / springOnDamage, artillery.clearanceIgnoresDugIn, depot stockTarget, playtest #5 fixes
 * (retreat after a finished move, retreat reason / resume on the way, production at an unfinished / lost site,
 * builders sent to a rally point are recruited).
 */
import { describe, expect, it } from 'vitest';
import { WorldSchema, type Side, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { applyDamage } from '../src/core/combat';
import { onFired } from '../src/core/orders';
import { materialsNeed } from '../src/core/construction';
import { camoActive, effectiveStealth } from '../src/core/stats';
import { stateHash } from '../src/core/hash';
import { ctxOf, runUntil } from './helpers/sim-helpers';

const W = 40, H = 14;

function world17(mod: (w: WorldInput) => void = () => {}) {
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase17a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'mat', name: 'Materials', damage: 0 },
      { id: 'shell', name: 'Shell', damage: 50, splashRadius: 3 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground'] },
      { id: 'howitzer', name: 'Howitzer', range: 15, minRange: 4, reloadTime: 0.5, projectileSpeed: 0, accuracy: 0.5,
        ammoTypes: ['shell'], targets: ['ground'], fireArc: 360, indirect: true, scatter: 1, friendlyFire: true },
    ],
    towers: [
      { id: 'post', name: 'Post', cost: 50, hp: 300, armorClass: 'light', detectionRange: 4, weapons: ['gun'], ammoCapacity: 50 },
    ],
    units: [
      { id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'],
        ammoCapacity: 20, movement: 'ground', speed: 2, retreatAmmo: 0.3, fuel: 100, retreatFuel: 0.2 },
      { id: 'truck', name: 'Truck', cost: 30, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', speed: 5, behavior: 'supply', cargo: 40 },
      { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['gun'],
        infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['build'], requiresBuilding: 'barracks', produceTime: 1 },
      { id: 'trooper', name: 'Trooper', cost: 20, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['gun'],
        infiniteAmmo: true, movement: 'ground', speed: 2, requiresBuilding: 'barracks', produceTime: 2 },
      { id: 'sniper', name: 'Sniper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 6, weapons: ['gun'],
        infiniteAmmo: true, movement: 'ground', speed: 1, abilities: ['entrench', 'camouflage'] },
      { id: 'arty', name: 'Arty', cost: 400, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['howitzer'],
        infiniteAmmo: true, movement: 'ground', speed: 1 },
      { id: 'scout', name: 'Scout', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 8, weapons: [], movement: 'ground', speed: 2 },
      { id: 'dummy', name: 'Dummy', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 0, weapons: [],
        movement: 'ground', speed: 2, entrenchedDamageTaken: 1 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'mat'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 3, maxExtraTrucks: 2 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 100, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, buildTime: 2, upgrades: ['fortify', 'paint'],
        truckUnit: 'truck', truckCount: 0, truckRebuildTime: 2, maxExtraTrucks: 1 },
      { id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 100, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, buildTime: 4, crew: 1 },
    ],
    upgrades: [
      { id: 'fortify', name: 'Fortify', cost: 80, scope: 'local', upgradeTime: 4,
        appliesTo: { kind: 'building', ids: ['depot'] }, effects: [{ type: 'stat', stat: 'hp', op: 'add', value: 200 }] },
      { id: 'paint', name: 'Paint', cost: 10, scope: 'local',
        appliesTo: { kind: 'building', ids: ['depot'] }, effects: [{ type: 'stat', stat: 'storage', op: 'add', value: 10 }] },
    ],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H,
      rows: Array.from({ length: H }, () => '.'.repeat(W)),
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 7.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 7.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: H - 2 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      income: { player: 0, enemy: 0 }, winOnWavesCleared: false, startMoney: { player: 1000, enemy: 1000 },
      logistics: { maxServiceDistance: 0, topUpStructures: false }, repair: { enabled: false },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const matsOn = (w: WorldInput) => { w.rules!.construction = { materials: true, materialsAmmoType: 'mat' }; };
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const byDef = (sim: Simulation, defId: string, side: Side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const order = (sim: Simulation, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: o });
const total = (a: Record<string, number>) => Object.values(a).reduce((s, v) => s + v, 0);
function hold(sim: Simulation, side: Side, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  e.order = { type: 'hold', x, y };
  e.state = 'idle';
  return e;
}

// ---------------------------------------------------------------- 1. timed local upgrades

describe('17a.1 timed local upgrades', () => {
  it('pays up front, one at a time, effects (hp delta, weapons) and "upgraded" only when the time is over', () => {
    const sim = new Simulation(world17());
    const d = placeStructure(ctxOf(sim), 'player', 'depot', 10, 4, true);
    d.hp = 150; // damaged: the hp increase is added on top
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    sim.step();
    expect(sim.state.sides.player.money).toBeCloseTo(920, 0);
    expect(d.upgrading).toEqual({ upgradeId: 'fortify', remaining: 4 - 1 / 20, materialsNeeded: 0 });
    expect(d.upgrades).toEqual([]);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'paint' });
    expect(rejected(sim.step())).toEqual(['already upgrading']);
    expect(sim.state.sides.player.money).toBeCloseTo(920, 0);
    const ev = runUntil(sim, 5, (e) => ofType(e, 'upgraded').length > 0);
    expect(ofType(ev, 'upgraded')).toEqual([{ type: 'upgraded', entityId: d.id, upgradeId: 'fortify' }]);
    expect(sim.state.time).toBeCloseTo(4, 6);
    expect(d.upgrading).toBeUndefined();
    expect(d.upgrades).toEqual(['fortify']);
    expect(d.hp).toBe(350);
    // instant upgrades still apply at once
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'paint' });
    sim.step();
    expect(d.upgrades).toEqual(['fortify', 'paint']);
  });

  it('a timed upgrade on a site under construction is rejected', () => {
    const sim = new Simulation(world17());
    const d = placeStructure(ctxOf(sim), 'player', 'depot', 10, 4, false);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    expect(rejected(sim.step())).toEqual(['structure is under construction']);
  });

  it('materials: requested from trucks; progress capped by the delivered fraction; done when all are in', () => {
    const sim = new Simulation(world17((w) => { matsOn(w); w.upgrades![0].materials = 100; }));
    const ctx = ctxOf(sim);
    const d = placeStructure(ctx, 'player', 'depot', 10, 4, true);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    sim.step();
    expect(d.upgrading?.materialsNeeded).toBe(100);
    expect(d.upgrading?.remaining).toBe(4); // nothing delivered: no progress
    expect(materialsNeed(ctxOf(sim), d)).toEqual({ kind: 'construct', units: 100 });
    d.materials = 25;
    sim.run(3);
    expect(d.materials).toBeUndefined();
    expect(d.upgrading!.materialsNeeded).toBe(75);
    expect(d.upgrading!.remaining).toBeCloseTo(3, 6); // 25 % of the time
    d.materials = 75;
    const ev = runUntil(sim, 4, (e) => ofType(e, 'upgraded').length > 0);
    expect(ofType(ev, 'upgraded')).toHaveLength(1);
    expect(d.upgrades).toEqual(['fortify']);
  });

  it('materials: a factory truck brings them (integration)', () => {
    const sim = new Simulation(world17((w) => { matsOn(w); w.upgrades![0].materials = 60; }));
    const ctx = ctxOf(sim);
    const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
    f.ammo = { mat: 500 };
    const d = placeStructure(ctx, 'player', 'depot', 14, 6, true);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    const ev = runUntil(sim, 40, (e) => ofType(e, 'upgraded').length > 0);
    expect(ofType(ev, 'delivered').some((x) => x.toId === d.id)).toBe(true);
    expect(d.upgrades).toEqual(['fortify']);
    expect(f.ammo.mat).toBeLessThanOrEqual(440);
  });

  it('materials rule off: upgrade materials are ignored (time only)', () => {
    const sim = new Simulation(world17((w) => { w.upgrades![0].materials = 100; }));
    const d = placeStructure(ctxOf(sim), 'player', 'depot', 10, 4, true);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    sim.step();
    expect(d.upgrading?.materialsNeeded).toBe(0);
    runUntil(sim, 5, (e) => ofType(e, 'upgraded').length > 0);
    expect(d.upgrades).toEqual(['fortify']);
  });

  it('sold mid-upgrade: sellRefund × (cost + the upgrade in progress); save / load continues exactly', () => {
    const sim = new Simulation(world17());
    const d = placeStructure(ctxOf(sim), 'player', 'depot', 10, 4, true);
    sim.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d.id, upgradeId: 'fortify' });
    sim.run(1);
    const saved = JSON.parse(JSON.stringify(sim.state)) as GameState;
    const copy = Simulation.fromState(sim.world, saved);
    sim.run(4);
    copy.run(4);
    expect(stateHash(copy.state)).toBe(stateHash(sim.state));
    expect(copy.state.entities[d.id].upgrades).toEqual(['fortify']);

    const s2 = new Simulation(world17());
    const d2 = placeStructure(ctxOf(s2), 'player', 'depot', 10, 4, true);
    s2.enqueue({ type: 'upgradeEntity', side: 'player', entityId: d2.id, upgradeId: 'fortify' });
    s2.run(1);
    s2.enqueue({ type: 'sell', side: 'player', entityId: d2.id });
    s2.step();
    expect(s2.state.sides.player.money).toBeCloseTo(920 + 0.5 * (100 + 80), 0);
  });
});

// ---------------------------------------------------------------- 2. addTruck

describe('17a.2 addTruck', () => {
  it('pays the truck cost, the new truck appears after truckRebuildTime; limit maxExtraTrucks', () => {
    const sim = new Simulation(world17());
    const f = placeStructure(ctxOf(sim), 'player', 'factory', 2, 6, true);
    sim.step();
    expect(byDef(sim, 'truck')).toHaveLength(1);
    sim.enqueue({ type: 'addTruck', side: 'player', entityId: f.id });
    sim.enqueue({ type: 'addTruck', side: 'player', entityId: f.id });
    sim.step();
    expect(sim.state.sides.player.money).toBeCloseTo(940, 0);
    expect(f.extraTrucks).toBe(2);
    sim.enqueue({ type: 'addTruck', side: 'player', entityId: f.id });
    expect(rejected(sim.step())).toEqual(['truck limit reached']);
    expect(byDef(sim, 'truck')).toHaveLength(1);
    sim.run(3);
    expect(byDef(sim, 'truck')).toHaveLength(2);
    sim.run(3);
    expect(byDef(sim, 'truck')).toHaveLength(3);
    expect(f.trucks).toHaveLength(3);
    // a lost one is rebuilt too
    const [t] = byDef(sim, 'truck');
    applyDamage(ctxOf(sim), t, 1000, 'enemy');
    sim.run(3.1);
    expect(byDef(sim, 'truck')).toHaveLength(3);
  });

  it('rejections: no truckUnit / maxExtraTrucks 0, under construction, not yours', () => {
    const sim = new Simulation(world17());
    const ctx = ctxOf(sim);
    const b = placeStructure(ctx, 'player', 'barracks', 2, 6, true);
    const site = placeStructure(ctx, 'player', 'depot', 10, 6, false);
    const foe = placeStructure(ctx, 'enemy', 'factory', 30, 6, true);
    for (const id of [b.id, site.id, foe.id]) sim.enqueue({ type: 'addTruck', side: 'player', entityId: id });
    expect(rejected(sim.step())).toEqual(['cannot add trucks here', 'structure is under construction', 'not your entity']);
  });

  it('a depot with truckUnit is a home: its truck loads there and serves a consumer', () => {
    const sim = new Simulation(world17());
    const ctx = ctxOf(sim);
    const d = placeStructure(ctx, 'player', 'depot', 10, 6, true);
    d.ammo = { ap: 100 };
    sim.enqueue({ type: 'addTruck', side: 'player', entityId: d.id });
    sim.run(2.1);
    const [t] = byDef(sim, 'truck');
    expect(t?.homeId).toBe(d.id);
    const post = placeStructure(ctxOf(sim), 'player', 'post', 20, 6, true);
    post.ammo = {};
    const ev = runUntil(sim, 20, (e) => ofType(e, 'delivered').length > 0);
    expect(ofType(ev, 'delivered')).toMatchObject([{ truckId: t.id, toId: post.id }]);
    expect(d.ammo.ap).toBeLessThan(100);
  });
});

// ---------------------------------------------------------------- 3. productionSlots

describe('17a.3 productionSlots', () => {
  const run = (slots: number) => {
    const sim = new Simulation(world17((w) => {
      w.rules!.production = { enabled: true };
      w.buildings!.find((b) => b.id === 'barracks')!.productionSlots = slots;
    }));
    const b = placeStructure(ctxOf(sim), 'player', 'barracks', 4, 6, true);
    for (let i = 0; i < 3; i++) sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id, hold: true });
    const times: number[] = [];
    for (let i = 0; i < 20 * 7; i++) for (const e of sim.step()) if (e.type === 'spawned') times.push(sim.state.tick);
    return times;
  };
  it('default 1: one at a time; 2: two at once', () => {
    expect(run(1)).toEqual([40, 80, 120]);
    expect(run(2)).toEqual([40, 40, 80]);
  });
});

// ---------------------------------------------------------------- 4–6. orders / artillery rules

describe('17a.4 entrenchCamo', () => {
  const dug = (on: boolean) => {
    const sim = new Simulation(world17((w) => { w.rules!.orders = { entrenchCamo: on }; }));
    const e = spawnUnit(ctxOf(sim), 'player', 'sniper', { x: 10.5, y: 6.5 });
    e.order = { type: 'entrench', x: 10.5, y: 6.5, dug: true, digLeft: 0 };
    e.state = 'entrenched';
    return { sim, e };
  };
  it('off: an entrenched camouflage unit is visible; on: hidden until it fires (revealTime)', () => {
    const off = dug(false);
    expect(effectiveStealth(ctxOf(off.sim), off.e)).toBe(0);
    const on = dug(true);
    const ctx = ctxOf(on.sim);
    expect(effectiveStealth(ctx, on.e)).toBe(0.85);
    expect(camoActive(ctx, on.e)).toBe(true);
    onFired(ctx, on.e);
    expect(on.e.revealed).toBe(4);
    expect(effectiveStealth(ctx, on.e)).toBe(0);
    // not yet dug in: no camouflage
    const s = dug(true);
    (s.e.order as { dug: boolean }).dug = false;
    expect(effectiveStealth(ctxOf(s.sim), s.e)).toBe(0);
  });
  it('fires freely while dug in and the shot reveals it (integration)', () => {
    const on = dug(true);
    hold(on.sim, 'enemy', 'dummy', 13.5, 6.5);
    const ev = runUntil(on.sim, 3, (e) => ofType(e, 'shot').length > 0);
    expect(ofType(ev, 'shot')[0].sourceId).toBe(on.e.id);
    expect(on.e.revealed).toBeGreaterThan(0);
  });
});

describe('17a.5 springOnDamage', () => {
  const setup = (on: boolean) => {
    const sim = new Simulation(world17((w) => { w.rules!.orders = { springOnDamage: on }; }));
    const mk = (x: number) => {
      const e = spawnUnit(ctxOf(sim), 'player', 'sniper', { x, y: 6.5 });
      e.order = { type: 'ambush', x, y: 6.5, dug: true, digLeft: 0, trigger: { minCount: 5 }, group: 7, sprung: false };
      e.state = 'entrenched';
      return e;
    };
    return { sim, a: mk(10.5), b: mk(11.5) };
  };
  it('enemy damage springs the whole group once; friendly fire / rule off do not', () => {
    const on = setup(true);
    const ev: GameEvent[] = [];
    applyDamage(ctxOf(on.sim, ev), on.a, 1, 'player');
    expect(on.a.order).toMatchObject({ sprung: false });
    applyDamage(ctxOf(on.sim, ev), on.a, 1, 'enemy');
    expect(on.a.order).toMatchObject({ sprung: true });
    expect(on.b.order).toMatchObject({ sprung: true });
    applyDamage(ctxOf(on.sim, ev), on.b, 1, 'enemy');
    expect(ofType(ev, 'ambushSprung')).toEqual([{ type: 'ambushSprung', side: 'player', group: 7, x: 10.5, y: 6.5 }]);
    const off = setup(false);
    applyDamage(ctxOf(off.sim), off.a, 1, 'enemy');
    expect(off.a.order).toMatchObject({ sprung: false });
  });
});

describe('17a.6 clearanceIgnoresDugIn', () => {
  const shots = (ignore: boolean, dugIn: boolean) => {
    const sim = new Simulation(world17((w) => { w.rules!.artillery = { autoTargetClearance: 4, clearanceIgnoresDugIn: ignore }; }));
    const a = hold(sim, 'player', 'arty', 2.5, 7.5);
    hold(sim, 'enemy', 'dummy', 12.5, 7.5);
    const s = hold(sim, 'player', 'scout', 12.5, 10.5);
    if (dugIn) { s.order = { type: 'entrench', x: 12.5, y: 10.5, dug: true, digLeft: 0 }; s.state = 'entrenched'; }
    return ofType(sim.run(3), 'shot').filter((x) => x.sourceId === a.id).length;
  };
  it('own dug-in spotter near the target does not hold automatic fire back (only with the rule)', () => {
    expect(shots(false, true)).toBe(0);
    expect(shots(true, false)).toBe(0);
    expect(shots(true, true)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- 8. depot stock target

describe('17a.8 depot stockTarget', () => {
  const setup = (target: number | null | undefined) => {
    const sim = new Simulation(world17());
    const ctx = ctxOf(sim);
    const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
    f.ammo = { ap: 1000 };
    const d = placeStructure(ctx, 'player', 'depot', 20, 6, true);
    hold(sim, 'player', 'tank', 22.5, 9.5); // uses ap near the depot (fuel rule off)
    if (target !== undefined) sim.enqueue({ type: 'setStockTarget', side: 'player', entityId: d.id, fraction: target });
    return { sim, d };
  };
  it('command: own completed depot only; clamped 0..1; null clears; non-finite rejected', () => {
    const { sim, d } = setup(undefined);
    const site = placeStructure(ctxOf(sim), 'player', 'depot', 30, 2, false);
    const f = byDef(sim, 'factory')[0];
    const cmds: Command[] = [
      { type: 'setStockTarget', side: 'player', entityId: d.id, fraction: 2 },
      { type: 'setStockTarget', side: 'player', entityId: d.id, fraction: Number.NaN },
      { type: 'setStockTarget', side: 'player', entityId: f.id, fraction: 0.5 },
      { type: 'setStockTarget', side: 'player', entityId: site.id, fraction: 0.5 },
      { type: 'setStockTarget', side: 'enemy', entityId: d.id, fraction: 0.5 },
    ];
    for (const c of cmds) sim.enqueue(c);
    expect(rejected(sim.step())).toEqual(['invalid stock target', 'not a depot', 'not your entity']);
    expect(d.stockTarget).toBe(1);
    expect(site.stockTarget).toBe(0.5); // 19a: a site keeps it for when it is completed
    sim.enqueue({ type: 'setStockTarget', side: 'player', entityId: d.id, fraction: null });
    sim.step();
    expect(d.stockTarget).toBeUndefined();
  });
  it('default: asks below 60 % of the per-type share, fills up to it (two 40 loads = 80); 0.3 → only up to 30; 0 → nothing', () => {
    const def = setup(undefined);
    def.sim.run(30);
    expect(total(def.d.ammo)).toBe(80);
    const low = setup(0.3);
    low.sim.run(30);
    expect(total(low.d.ammo)).toBe(30);
    const none = setup(0);
    none.sim.run(30);
    expect(total(none.d.ammo)).toBe(0);
  });
});

// ---------------------------------------------------------------- 7. playtest #5 fixes

describe('17a.7 playtest #5 fixes', () => {
  const retreatWorld = (mod: (w: WorldInput) => void = () => {}) => world17((w) => {
    w.rules!.fuel = { enabled: true, ammoType: 'fuel' };
    w.rules!.retreat = { resumeFraction: 0.9, resumeFuelFraction: 0.6, maxWait: 1000 };
    mod(w);
  });

  it('a: a move that called off a retreat is done → the low unit retreats again; a hold keeps it (trucks top it up)', () => {
    const sim = new Simulation(retreatWorld());
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'factory', 1, 10, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 20.5, y: 6.5 });
    t.ammo = { ap: 2 };
    sim.step();
    expect(t.state).toBe('retreating');
    order(sim, [t.id], { type: 'move', x: 24.5, y: 6.5, attack: false });
    const ev = runUntil(sim, 5, () => t.order?.type === 'move' && t.order.arrived);
    expect(ofType(ev, 'retreat')).toEqual([]);
    expect(t.retreatReason).toBe('ammo');
    expect(ofType(sim.run(0.1), 'retreat')).toEqual([{ type: 'retreat', entityId: t.id, reason: 'ammo' }]);
    expect(t.state).toBe('retreating');
    // an explicit hold: stays (suppressed), served by trucks below full
    order(sim, [t.id], { type: 'hold' });
    expect(ofType(sim.run(1), 'retreat')).toEqual([]);
    expect(t.order?.type).toBe('hold');
    // resume: back to its behaviour — the trigger works again
    order(sim, [t.id], { type: 'resume' });
    expect(ofType(sim.run(0.1), 'retreat')).toHaveLength(1);
  });

  it('b: refilled on the way — ammo full, fuel above its trigger → stops retreating; fuel low → the reason becomes fuel', () => {
    const sim = new Simulation(retreatWorld());
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'factory', 1, 10, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 30.5, y: 6.5 });
    t.ammo = { ap: 2 };
    t.fuel = 47;
    sim.step();
    expect(t.retreatReason).toBe('ammo');
    t.ammo = { ap: 20 }; // a truck refilled it (fuel 47 % < resume 60 % but > trigger 20 %)
    const ev = sim.run(0.1);
    expect(ofType(ev, 'rearmed')).toHaveLength(1);
    expect(t.state).not.toBe('retreating');
    expect(t.retreatReason).toBeUndefined();

    const u = spawnUnit(ctx, 'player', 'tank', { x: 30.5, y: 9.5 });
    u.ammo = { ap: 2 };
    sim.step();
    expect(u.retreatReason).toBe('ammo');
    u.ammo = { ap: 20 };
    u.fuel = 15;
    sim.step();
    expect(u.state).toBe('retreating');
    expect(u.retreatReason).toBe('fuel');
  });

  // 22a.10: an explicit fromId at an own unfinished site keeps the item there (was: moved to a completed one of that def)
  it('c: an item at an unfinished site waits for it (22a: not moved to a completed one); alone it starts when finished', () => {
    const sim = new Simulation(world17((w) => { w.rules!.production = { enabled: true }; }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'barracks', 10, 6, false);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: site.id, hold: true });
    sim.run(3);
    expect(sim.state.sides.player.production).toHaveLength(1); // waits: no other barracks
    expect(byDef(sim, 'trooper')).toHaveLength(0);
    placeStructure(ctxOf(sim), 'player', 'barracks', 4, 6, true);
    sim.step();
    expect(sim.state.sides.player.production![0]).toMatchObject({ fromId: site.id, site: String(site.id) });
    sim.run(2.1);
    expect(byDef(sim, 'trooper')).toHaveLength(0);

    // alone: waits, then starts once its site completes (construction without crews: 4 s)
    const s2 = new Simulation(world17((w) => { w.rules!.production = { enabled: true }; }));
    const b2 = placeStructure(ctxOf(s2), 'player', 'barracks', 10, 6, false);
    s2.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b2.id, hold: true });
    runUntil(s2, 10, (e) => ofType(e, 'spawned').length > 0);
    expect(s2.state.time).toBeCloseTo(6, 1);
    expect(byDef(s2, 'trooper')).toHaveLength(1);
  });

  it('d: a builder launched to a building rally point is recruited for a site lacking crew', () => {
    const sim = new Simulation(world17((w) => {
      w.rules!.construction = { crews: { enabled: true, guardAfter: false } };
    }));
    const ctx = ctxOf(sim);
    const b = placeStructure(ctx, 'player', 'barracks', 4, 6, true);
    sim.enqueue({ type: 'setBuildingRally', side: 'player', entityId: b.id, point: { x: 30.5, y: 2.5 } });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'sapper', fromId: b.id });
    sim.step();
    const [s] = byDef(sim, 'sapper');
    expect(s.order).toMatchObject({ type: 'move', rally: true });
    const site = placeStructure(ctxOf(sim), 'player', 'post', 12, 10, false);
    sim.step();
    expect(s.buildingAt).toBe(site.id);
    expect(s.order).toBeUndefined();
    runUntil(sim, 20, (e) => ofType(e, 'built').length > 0);
    expect(site.buildRemaining).toBe(0);
    // an ordinary move order is still not recruited
    const t = spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 6.5, y: 2.5 });
    order(sim, [t.id], { type: 'move', x: 30.5, y: 2.5, attack: false });
    const site2 = placeStructure(ctxOf(sim), 'player', 'post', 12, 2, false);
    sim.step();
    expect(t.buildingAt).toBeUndefined();
    expect(site2.buildRemaining).toBeGreaterThan(0);
  });
});

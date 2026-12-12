/*
 * Phase 22a: fixes from the 02-huge playtests H, I and self-play sp-1 / sp-2 (ARCHITECTURE.md "22a — решения").
 * Open 80x16 world like phase19a / 21a (RTS features on: rules.production) — phase 22 changes apply only there (stats.rtsRules).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { applyDamage, ATTACKED_EVENT_GAP } from '../src/core/combat';
import { REFILL_CAP, depotShares } from '../src/core/logistics';
import { STRAND_MAX_MUL } from '../src/core/sustain';
import { isKnownReason } from '../src/i18n/reasons';
import { ctxOf, runUntil } from './helpers/sim-helpers';

const W = 80, H = 16;

function world22(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase22a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'mats', name: 'Materials', damage: 0, cost: 1 },
      { id: 'he', name: 'HE', damage: 10 },
      { id: 'bullet', name: 'Bullet', damage: 5, cost: 0.1 },
      { id: 'missile', name: 'Missile', damage: 30, cost: 1 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 30, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
      { id: 'rifle', name: 'Rifle', range: 3, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['ground'] },
      { id: 'pod', name: 'Pod', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['missile', 'he'], targets: ['ground'] },
      { id: 'shell', name: 'Shell', range: 12, minRange: 2, reloadTime: 1, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true,
        scatter: 1, friendlyFire: true },
    ],
    towers: [
      { id: 'bunker', name: 'Bunker', cost: 50, hp: 200, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        buildTime: 10, crew: 1, materials: 100 },
    ],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 50, fuelUse: 1, retreatFuel: 0.25, retreatAmmo: 0, abilities: ['entrench'] },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.3 },
      { id: 'buggy', name: 'Buggy', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['rifle'], ammoCapacity: 200,
        movement: 'ground', mobility: 'wheeled', speed: 3, fuel: 50, fuelUse: 1, retreatFuel: 0.25, retreatAmmo: 0 },
      { id: 'striker', name: 'Striker', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['pod'], ammoCapacity: 12,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.3, requiresBuilding: 'airfield' },
      { id: 'mortar', name: 'Mortar', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['shell'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 1, fuel: 50, fuelUse: 1 },
      { id: 'sapper', name: 'Sapper', cost: 0, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        movement: 'ground', mobility: 'foot', speed: 4, abilities: ['build'] },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 5, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'mats', 'he', 'missile', 'bullet'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'refinery', name: 'Refinery', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 50, produces: ['fuel', 'mats'], storage: 400, truckCount: 0 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, buildTime: 2 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 200, rearmRate: 20 },
      { id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 10, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, buildTime: 5, materials: 0 },
      { id: 'plant', name: 'Plant', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 40, produces: ['ap', 'he'], storage: 1000, truckCount: 0 },
      { id: 'hangar', name: 'Hangar', kind: 'airfield', cost: 10, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, locked: true },
    ],
    upgrades: [
      { id: 'flight', name: 'Flight', cost: 10, researchTime: 5, scope: 'global', effects: [{ type: 'unlock', defId: 'hangar' }] },
      { id: 'jets', name: 'Jets', cost: 10, researchTime: 5, scope: 'global', requires: ['flight'],
        effects: [{ type: 'stat', stat: 'speed', op: 'mul', value: 1.1 }] },
    ],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 10000, enemy: 0 },
      income: { player: 0, enemy: 0 },
      winOnWavesCleared: false,
      production: { enabled: true },
      fuel: { enabled: true, ammoType: 'fuel' },
      construction: { materials: true, materialsAmmoType: 'mats', repair: false },
      logistics: { maxServiceDistance: 0 },
      retreat: { maxWait: 5, resumeFraction: 0.9, resumeFuelFraction: 0.7 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string, side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const order = (sim: Simulation, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: o });
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);

function unitAt(sim: Simulation, defId: string, x: number, y: number, side: 'player' | 'enemy' = 'player'): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  holdHere(e, true);
  return e;
}

/** A sim with a factory at (2, 4) holding `stock` (its truck parked there), plus extra structures. */
function setup(stock: Record<string, number>, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(world22((w) => {
    w.map!.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 4 });
    mod?.(w);
  }));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  sim.step();
  return { sim, ctx: ctxOf(sim), f };
}
const noTrucks = (w: WorldInput) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; };


const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------------------------------------------------------------- 1. airfields

describe('22a.1 airfields stock fuel + the preferred ammo of the side\'s aircraft', () => {
  it('without a stock target: fuel and missiles arrive, HE (a fallback type of the pod) is not delivered and old HE is scrapped', () => {
    const { sim } = setup({ he: 500, missile: 500, fuel: 500 }, (w) => {
      w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 12, y: 4 });
    });
    const af = byDef(sim, 'airfield')[0];
    af.ammo = { he: 150 };
    const s = unitAt(sim, 'striker', af.x, af.y);
    s.ammo = { he: 12 }; // full of the fallback type: it asks for nothing itself
    sim.run(60);
    expect(af.ammo.missile ?? 0).toBeGreaterThan(0);
    expect(af.ammo.fuel ?? 0).toBeGreaterThan(0);
    expect(af.ammo.he ?? 0).toBeLessThan(150);
  });

  it('an airfield with no aircraft asks for nothing', () => {
    const { sim } = setup({ missile: 500, fuel: 500 }, (w) => { w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 12, y: 4 }); });
    const af = byDef(sim, 'airfield')[0];
    sim.run(30);
    expect(af.ammo).toEqual({});
  });

  it('an aircraft re-ordered while refuelling keeps filling up and leaves only when full', () => {
    const { sim } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 12, y: 4 }); });
    const af = byDef(sim, 'airfield')[0];
    af.ammo = { fuel: 200, missile: 50 };
    const s = unitAt(sim, 'striker', af.x, af.y);
    s.fuel = 40;
    s.ammo = { missile: 12 };
    sim.run(0.5); // parked (system hold at its airfield)
    order(sim, [s.id], { type: 'move', x: 40.5, y: 8.5, attack: false });
    sim.step();
    expect(s.state).toBe('rearming');
    expect(s.order).toMatchObject({ type: 'move', x: 40.5 });
    runUntil(sim, 20, () => s.state !== 'rearming');
    expect(s.fuel!).toBeGreaterThan(99); // as full as a truck could make it
    sim.run(2);
    expect(dist(s, af)).toBeGreaterThan(2);
  });
});

// ---------------------------------------------------------------- 2. depot shares

describe('22a.2 depot shares in unit refills, fuel weighted, refill-capped', () => {
  it('a buggy (200 bullets) + a tank near a depot: fuel gets most of it, bullets little', () => {
    const { sim, ctx } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    const b = unitAt(sim, 'buggy', 33.5, 5.5); b.ammo = { bullet: 200 };
    const t = unitAt(sim, 'tank', 33.5, 6.5); t.ammo = { ap: 20 };
    const sh = depotShares(ctx, d);
    expect(sh.fuel).toBeGreaterThan(60);
    expect(sh.bullet).toBeLessThan(20);
    expect(sh.ap).toBeLessThan(20);
  });

  it('a type is capped at REFILL_CAP refills of its consumers; the excess goes to the others', () => {
    const { sim, ctx } = setup({}, (w) => {
      noTrucks(w);
      w.buildings!.find((x) => x.id === 'depot')!.storage = 400;
      w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 });
    });
    const d = byDef(sim, 'depot')[0];
    const a = unitAt(sim, 'arty', 33.5, 5.5); a.ammo = { he: 20 };
    const t = unitAt(sim, 'tank', 33.5, 6.5); t.ammo = { ap: 20 };
    const sh = depotShares(ctx, d);
    expect(sh.he).toBeCloseTo(REFILL_CAP * 20, 6);
    expect(sh.ap).toBeCloseTo(REFILL_CAP * 20, 6);
    expect(sh.fuel).toBeCloseTo(REFILL_CAP * 50, 6);
  });

  it('a depot short of room scraps a type nobody near uses (refund)', () => {
    const { sim } = setup({ fuel: 500, ap: 500 }, (w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    d.ammo = { bullet: 95 };
    for (let i = 0; i < 3; i++) { const t = unitAt(sim, 'tank', 33.5, 5.5 + i); t.ammo = { ap: 20 }; }
    sim.run(60);
    expect(d.ammo.bullet ?? 0).toBeLessThan(95);
    expect(d.ammo.fuel ?? 0).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- setStockTypes

describe('22a setStockTypes', () => {
  it('validates: own depot / airfield (plans too), known types the side uses; null / [] = automatic', () => {
    const { sim, ctx } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    const f = byDef(sim, 'factory')[0];
    unitAt(sim, 'tank', 33.5, 5.5);
    const plan = placeStructure(ctx, 'player', 'depot', 50, 4, false);
    const cmd = (entityId: number, types: string[] | null): Command => ({ type: 'setStockTypes', side: 'player', entityId, types });
    sim.enqueue(cmd(d.id, ['fuel', 'ap', 'fuel']));
    sim.enqueue(cmd(f.id, ['fuel']));
    sim.enqueue(cmd(d.id, ['mats']));
    sim.enqueue(cmd(d.id, ['nope']));
    sim.enqueue(cmd(plan.id, ['fuel']));
    expect(rejected(sim.step())).toEqual(['not a depot', 'unknown ammo type', 'unknown ammo type']);
    expect(isKnownReason('unknown ammo type')).toBe(true);
    expect(d.stockTypes).toEqual(['fuel', 'ap']);
    expect(plan.stockTypes).toEqual(['fuel']);
    sim.enqueue(cmd(d.id, []));
    sim.step();
    expect(d.stockTypes).toBeUndefined();
  });

  it('a depot keeping only fuel asks for fuel (even with no demand near) and refuses other cargo', () => {
    const { sim } = setup({ fuel: 500, ap: 500 }, (w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    unitAt(sim, 'tank', 60.5, 5.5); // the side uses ap + fuel, far from the depot
    sim.enqueue({ type: 'setStockTypes', side: 'player', entityId: d.id, types: ['fuel'] });
    sim.run(40);
    expect(d.ammo.fuel ?? 0).toBeGreaterThan(50);
    expect(d.ammo.ap ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------- 3. auto production by consumers' capacity

describe('22a.3 auto production follows the side\'s capacity per type', () => {
  it('four tanks (ap) and one howitzer (he): the plant makes far more ap than he', () => {
    const { sim } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'plant', side: 'player', x: 20, y: 10 }); });
    const p = byDef(sim, 'plant')[0];
    for (let i = 0; i < 4; i++) { const t = unitAt(sim, 'tank', 40.5, 3.5 + i); t.ammo = { ap: 20 }; }
    const a = unitAt(sim, 'arty', 40.5, 9.5); a.ammo = { he: 20 };
    sim.run(10);
    expect(p.ammo.ap ?? 0).toBeGreaterThan(2 * (p.ammo.he ?? 0));
  });
});

// ---------------------------------------------------------------- 4. / 5. base re-pick, empty strand

describe('22a.4 / 22a.5 retreat base re-pick, empty-tank strand', () => {
  it('a stranded unit switches to a nearer supplying base that appears (recheck every BASE_RECHECK s)', () => {
    const { sim, ctx } = setup({ fuel: 500, ap: 500 }, noTrucks);
    const t = unitAt(sim, 'tank', 40.5, 5.5);
    t.order = undefined;
    t.fuel = 12; // below retreatFuel 12.5; the factory is ~37 tiles away
    sim.run(1);
    expect(t.state).toBe('retreating');
    expect(t.strandedFuel).toBeDefined();
    const d = placeStructure(ctx, 'player', 'depot', 46, 4, true);
    d.ammo = { fuel: 80 };
    runUntil(sim, 11, () => t.rearmAtId === d.id);
    expect(t.rearmAtId).toBe(d.id);
    expect(t.strandedFuel).toBeUndefined();
    runUntil(sim, 20, (ev) => ofType(ev, 'rearmed').length > 0);
    expect(t.fuel!).toBeGreaterThan(30);
    expect(dist(t, d)).toBeLessThan(4);
  });

  it('an empty-tank strand stops "retreating" after STRAND_MAX_MUL × maxWait: a give-up hold, no new retreat', () => {
    const { sim } = setup({ fuel: 500 }, noTrucks);
    const t = unitAt(sim, 'tank', 60.5, 5.5);
    t.order = undefined;
    t.fuel = 0;
    sim.run(1);
    expect(t.state).toBe('retreating');
    sim.run(STRAND_MAX_MUL * 5 + 1);
    expect(t.state).not.toBe('retreating');
    expect(t.order).toMatchObject({ type: 'hold', system: true });
    expect(t.retreatReason).toBe('fuel');
    expect(ofType(sim.run(10), 'retreat')).toEqual([]);
  });
});

// ---------------------------------------------------------------- 6. bombard

describe('22a.6 bombard', () => {
  it('a group bombard: members out of range drive into range (order.at); refused only when none can', () => {
    const { sim } = setup({}, noTrucks);
    const near = unitAt(sim, 'mortar', 30.5, 5.5);
    const far = unitAt(sim, 'mortar', 10.5, 5.5);
    order(sim, [near.id, far.id], { type: 'bombard', x: 40.5, y: 5.5 });
    expect(rejected(sim.step())).toEqual([]);
    expect(near.order).toMatchObject({ type: 'bombard', x: 40.5 });
    expect(far.order).toMatchObject({ type: 'bombard', x: 40.5 });
    expect((far.order as { at?: { x: number } }).at!.x).toBeGreaterThan(27);
    runUntil(sim, 40, () => far.order?.type === 'bombard' && !far.order.at);
    expect(dist(far, { x: 40.5, y: 5.5 })).toBeLessThanOrEqual(12 + 1e-6);
    // nobody can move (dry tanks) and nobody is in range: refused
    const dry = unitAt(sim, 'mortar', 5.5, 10.5);
    dry.fuel = 0;
    order(sim, [dry.id], { type: 'bombard', x: 40.5, y: 10.5 });
    expect(rejected(sim.step())).toEqual(['point is out of range']);
  });

  it('holds fire while an own non-entrenched unit is near the point; a dug-in one does not stop it', () => {
    const { sim } = setup({}, noTrucks);
    const m = unitAt(sim, 'mortar', 30.5, 5.5);
    m.ammo = { he: 20 };
    const t = unitAt(sim, 'tank', 39.5, 5.5);
    order(sim, [m.id], { type: 'bombard', x: 40.5, y: 5.5 });
    const ev = sim.run(5);
    expect(ofType(ev, 'shot').filter((s) => s.sourceId === m.id)).toEqual([]);
    order(sim, [t.id], { type: 'entrench', x: 39.5, y: 5.5 });
    sim.run(4); // dug in (digInTime 3 by default? at least done within 4 s)
    const ev2 = sim.run(5);
    expect(ofType(ev2, 'shot').filter((s) => s.sourceId === m.id).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- 7. regroup after rearming

describe('22a.7 after rearming, a far attack becomes a regroup at the retreat start', () => {
  it('an attack-move unit retreats dry, rearms at the base, drives back to where it turned and holds there', () => {
    const { sim } = setup({ ap: 500, fuel: 500 }, noTrucks);
    const t = unitAt(sim, 'tank', 10.5, 5.5);
    order(sim, [t.id], { type: 'move', x: 75.5, y: 5.5, attack: true });
    runUntil(sim, 30, () => t.x >= 30);
    const turn = { x: t.x, y: t.y };
    t.ammo = {};
    runUntil(sim, 60, (ev) => ofType(ev, 'rearmed').some((r) => r.entityId === t.id));
    expect(t.order).toMatchObject({ type: 'move', attack: true });
    expect(dist(t.order as { x: number; y: number }, turn)).toBeLessThan(1.5);
    runUntil(sim, 40, () => t.order?.type === 'move' && t.order.arrived);
    expect(dist(t, turn)).toBeLessThan(1.5);
    sim.run(3);
    expect(dist(t, turn)).toBeLessThan(1.5); // holds there, no march on to (75, 5)
  });
});

// ---------------------------------------------------------------- 8. assist

describe('22a.8 holding units help allies under fire nearby', () => {
  it('a tank on hold drives up to an enemy shooting an own unit 7 tiles away, then goes back', () => {
    const { sim } = setup({}, noTrucks);
    const t = unitAt(sim, 'tank', 33.5, 5.5);
    order(sim, [t.id], { type: 'hold' });
    unitAt(sim, 'sapper', 37.5, 5.5);
    const e = unitAt(sim, 'tank', 40.5, 5.5, 'enemy');
    e.hp = 30;
    sim.step();
    sim.run(3);
    expect(t.x).toBeGreaterThan(34);
    runUntil(sim, 20, () => !sim.state.entities[e.id]);
    expect(sim.state.entities[e.id]).toBeUndefined();
    sim.run(6);
    expect(dist(t, { x: 33.5, y: 5.5 })).toBeLessThan(0.5);
  });
});

// ---------------------------------------------------------------- 9. structureAttacked

describe('22a.9 structureAttacked', () => {
  it('reported once per structure per ATTACKED_EVENT_GAP s', () => {
    const { sim } = setup({});
    const hq = byDef(sim, 'hq')[0];
    const ev: GameEvent[] = [];
    applyDamage(ctxOf(sim, ev), hq, 1, 'enemy');
    applyDamage(ctxOf(sim, ev), hq, 1, 'enemy');
    expect(ofType(ev, 'structureAttacked')).toEqual([{ type: 'structureAttacked', entityId: hq.id, defId: 'hq', side: 'player', x: hq.x, y: hq.y }]);
    sim.run(ATTACKED_EVENT_GAP);
    applyDamage(ctxOf(sim, ev), hq, 1, 'enemy');
    expect(ofType(ev, 'structureAttacked')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- 10. / 11. production, queue

describe('22a.10 / 22a.11 production and queue', () => {
  it('a queued build waits for the research that unlocks it; a research waits for its running requirement', () => {
    const { sim } = setup({});
    sim.enqueue({ type: 'research', side: 'player', upgradeId: 'flight' });
    sim.step();
    sim.enqueue({ type: 'queue', side: 'player', cmd: { type: 'build', side: 'player', defId: 'hangar', x: 20, y: 10 } });
    sim.enqueue({ type: 'queue', side: 'player', cmd: { type: 'research', side: 'player', upgradeId: 'jets' } });
    const ev = sim.run(8);
    expect(rejected(ev)).toEqual([]);
    expect(byDef(sim, 'hangar')).toHaveLength(1);
    expect(sim.state.sides.player.researching.map((r) => r.upgradeId)).toEqual(['jets']);
  });

  it('an item ordered from an own unfinished barracks waits for it although another one is complete', () => {
    const { sim, ctx } = setup({}, (w) => {
      const u = w.units!.find((x) => x.id === 'sapper')!;
      u.requiresBuilding = 'barracks';
      u.produceTime = 2;
    });
    const site = placeStructure(ctx, 'player', 'barracks', 20, 6, false);
    placeStructure(ctx, 'player', 'barracks', 30, 6, true);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'sapper', fromId: site.id, hold: true });
    sim.run(2);
    expect(sim.state.sides.player.production?.[0]).toMatchObject({ fromId: site.id });
  });
});

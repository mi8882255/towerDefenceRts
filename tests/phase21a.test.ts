/*
 * Phase 21a: fixes from the 02-huge verification playtest G (ARCHITECTURE.md "21a — решения").
 * Same open 80x16 world as phase19a (RTS features on: rules.production) — phase 21 changes apply only there (stats.rtsRules).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { applyDamage } from '../src/core/combat';
import { depotShares } from '../src/core/logistics';
import { CREW_FAR_WAIT, CREW_FIRE_PAUSE, CREW_RADIUS } from '../src/core/construction';
import { GIVEUP_RETRY } from '../src/core/sustain';
import { distTo } from '../src/core/combat';
import { ctxOf, runUntil } from './helpers/sim-helpers';

const W = 80, H = 16;

function world21(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase21a' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'mats', name: 'Materials', damage: 0, cost: 1 },
      { id: 'he', name: 'HE', damage: 10 },
      { id: 'bullet', name: 'Bullet', damage: 5 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 30, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
      { id: 'rifle', name: 'Rifle', range: 3, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['ground'] },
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
      { id: 'sapper', name: 'Sapper', cost: 0, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
        movement: 'ground', mobility: 'foot', speed: 4, abilities: ['build'] },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 5, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'mats'], storage: 2000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'refinery', name: 'Refinery', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 50, produces: ['fuel', 'mats'], storage: 400, truckCount: 0 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 100, buildTime: 2 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 200, rearmRate: 20 },
      { id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 10, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, buildTime: 5, materials: 0 },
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
  const sim = new Simulation(world21((w) => {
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

// ---------------------------------------------------------------- 1. stranded with fuel left

describe('21a.1 a stranded unit with fuel left does not wait forever', () => {
  it('an ordered resupply whose base is beyond its fuel ends after maxWait — back to its order', () => {
    const { sim } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'depot', side: 'player', x: 74, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    d.ammo = { fuel: 80, ap: 20 };
    const t = unitAt(sim, 'tank', 40.5, 5.5);
    t.fuel = 20; // the depot is ~34 tiles away
    order(sim, [t.id], { type: 'resupply' });
    sim.run(1);
    expect(t.state).toBe('retreating');
    expect(t.strandedFuel).toBeDefined();
    sim.run(6); // maxWait 5
    expect(t.state).not.toBe('retreating');
    expect(t.retreatReason).toBeUndefined();
    expect(t.order).toMatchObject({ type: 'hold', system: true }); // its order before the trip
  });

  it('a stranded retreat for fuel gives up (system hold, reason kept) and retries once a base is in reach', () => {
    const { sim, ctx } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'depot', side: 'player', x: 74, y: 4 }); });
    byDef(sim, 'depot')[0].ammo = { fuel: 90 };
    const t = unitAt(sim, 'tank', 40.5, 5.5);
    t.fuel = 10; // ≤ retreatFuel 0.25 × 50
    sim.run(1);
    expect(t.state).toBe('retreating');
    expect(t.strandedFuel).toBeDefined();
    sim.run(6);
    expect(t.order).toMatchObject({ type: 'hold', system: true });
    expect(t.retreatReason).toBe('fuel');
    expect(t.resupplyRetryAt).toBeGreaterThan(sim.state.time);
    // a depot with fuel appears within reach: the next retry drives there
    const near = placeStructure(ctx, 'player', 'depot', 46, 4, true);
    near.ammo = { fuel: 90 };
    const ev = runUntil(sim, GIVEUP_RETRY + 2, (e) => e.some((x) => x.type === 'retreat' && x.entityId === t.id));
    expect(ofType(ev, 'retreat').some((x) => x.entityId === t.id)).toBe(true);
    expect(t.rearmAtId).toBe(near.id);
    sim.run(10);
    expect(t.fuel!).toBeGreaterThan(30);
    expect(t.order?.type).toBe('hold'); // the hold is resumed afterwards
  });
});

// ---------------------------------------------------------------- 5. give-up hold retried

describe('21a.5 a dry unit on a give-up hold retries resupply', () => {
  it('ammo 0 on a system hold with the ammo reason kept → retreats to a base it can reach', () => {
    const { sim } = setup({ ap: 200, fuel: 200 }, noTrucks);
    const t = unitAt(sim, 'tank', 30.5, 5.5);
    t.ammo = {};
    t.retreatReason = 'ammo'; // as after a give-up (old save: no resupplyRetryAt)
    const ev = runUntil(sim, 2, (e) => e.some((x) => x.type === 'retreat'));
    expect(ofType(ev, 'retreat').map((x) => x.entityId)).toContain(t.id);
    sim.run(30);
    expect(t.ammo.ap ?? 0).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------- 2. aircraft go home

describe('21a.2 aircraft without a target fly home and park', () => {
  const air = (w: WorldInput) => { noTrucks(w); w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 10, y: 10 }); };

  it('a system hold in the field → flies to the airfield and parks', () => {
    const { sim } = setup({}, air);
    const af = byDef(sim, 'airfield')[0];
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 40.5, y: 5.5 });
    holdHere(j, true);
    const f0 = j.fuel!;
    sim.run(15);
    expect(dist(j, af)).toBeLessThan(0.01);
    expect(j.state).toBe('idle');
    const f1 = j.fuel!;
    sim.run(5);
    expect(j.fuel!).toBeGreaterThanOrEqual(f1); // parked: no fuel burnt
    expect(f1).toBeLessThan(f0);
  });

  it('the attack target died → home and park (the same system hold)', () => {
    const { sim } = setup({}, air);
    const af = byDef(sim, 'airfield')[0];
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 40.5, y: 5.5 });
    const foe = unitAt(sim, 'tank', 45.5, 5.5, 'enemy');
    order(sim, [j.id], { type: 'attack', targetId: foe.id });
    sim.step();
    foe.hp = 0;
    delete sim.state.entities[foe.id];
    sim.run(15);
    expect(dist(j, af)).toBeLessThan(0.01);
  });

  it('a player hold stays where it was given (circles)', () => {
    const { sim } = setup({}, air);
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: 40.5, y: 5.5 });
    order(sim, [j.id], { type: 'hold' });
    sim.run(10);
    expect(dist(j, { x: 40.5, y: 5.5 })).toBeLessThan(5);
  });
});

// ---------------------------------------------------------------- 3. far attack orders not resumed, escort

describe('21a.3 resumed orders after rearming', () => {
  it('an attack-move farther than RESUME_ATTACK_MAX → system hold near the base; a near one resumes', () => {
    const { sim } = setup({ ap: 500, fuel: 500 }, noTrucks);
    const a = unitAt(sim, 'tank', 8.5, 6.5);
    const b = unitAt(sim, 'tank', 8.5, 8.5);
    order(sim, [a.id], { type: 'move', x: 75, y: 6, attack: true });
    order(sim, [b.id], { type: 'move', x: 30, y: 8, attack: true });
    sim.step();
    a.ammo = { ap: 2 }; b.ammo = { ap: 2 };
    order(sim, [a.id, b.id], { type: 'resupply' });
    const ev = runUntil(sim, 30, (e) => ofType(e, 'rearmed').length > 0 && a.retreatReason === undefined && b.retreatReason === undefined);
    expect(ofType(ev, 'rearmed').length).toBeGreaterThan(0);
    expect(a.order).toMatchObject({ type: 'hold', system: true });
    expect(b.order).toMatchObject({ type: 'move', x: 30 });
  });

  it('guard of an own unit = escort: follows it', () => {
    const { sim } = setup({}, noTrucks);
    const lead = unitAt(sim, 'tank', 10.5, 5.5);
    const esc = unitAt(sim, 'tank', 10.5, 8.5);
    order(sim, [esc.id], { type: 'guard', targetId: lead.id });
    expect(rejected(sim.step())).toEqual([]);
    expect(esc.guardOf).toBe(lead.id);
    order(sim, [lead.id], { type: 'move', x: 30, y: 5, attack: false });
    sim.run(15);
    expect(lead.x).toBeGreaterThan(29);
    expect(dist(esc, lead)).toBeLessThanOrEqual(3);
    // the escorted unit is gone → the escort holds (system), it doesn't march off
    delete sim.state.entities[lead.id];
    sim.run(1);
    expect(esc.guardOf).toBeUndefined();
    expect(esc.order).toMatchObject({ type: 'hold', system: true });
  });

  it('guard of itself is rejected', () => {
    const { sim } = setup({}, noTrucks);
    const t = unitAt(sim, 'tank', 10.5, 5.5);
    order(sim, [t.id], { type: 'guard', targetId: t.id });
    expect(rejected(sim.step())).toEqual(['invalid guard target']);
  });
});

// ---------------------------------------------------------------- 4. builders

describe('21a.4 builders: no far walks, pull back under fire', () => {
  const crews = (w: WorldInput) => {
    noTrucks(w);
    w.rules!.construction = { materials: false, crews: { enabled: true, recruitRadius: 10 }, plans: { enabled: true } };
  };

  it('the far fallback takes no builder beyond 2 × recruitRadius', () => {
    const { sim, ctx } = setup({}, crews);
    const s = unitAt(sim, 'sapper', 60.5, 5.5);
    placeStructure(ctx, 'player', 'bunker', 20, 5, false, true);
    sim.run(CREW_FAR_WAIT + 5);
    expect(s.buildingAt).toBeUndefined();
  });

  it('a crew under enemy fire pulls back and returns after CREW_FIRE_PAUSE s without damage', () => {
    const { sim, ctx } = setup({}, crews);
    const s = unitAt(sim, 'sapper', 21.5, 3.5);
    const site = placeStructure(ctx, 'player', 'bunker', 20, 5, false, true);
    runUntil(sim, 20, () => site.hp > 0 && s.state === 'building');
    expect(site.hp).toBeGreaterThan(0);
    const left0 = site.buildRemaining;
    applyDamage(ctxOf(sim), site, 1, 'enemy');
    sim.run(4);
    expect(distTo(s.x, s.y, site)).toBeGreaterThan(CREW_RADIUS + 1);
    const left1 = site.buildRemaining;
    sim.run(5);
    expect(site.buildRemaining).toBeCloseTo(left1, 6); // no progress while away
    expect(left1).toBeLessThanOrEqual(left0);
    sim.run(CREW_FIRE_PAUSE);
    expect(s.buildingAt === site.id || site.buildRemaining <= 0).toBe(true);
    expect(site.buildRemaining).toBeLessThan(left1);
  });
});

// ---------------------------------------------------------------- 6 / 7. stock

describe('21a.6 / 21a.7 stock targets and shares', () => {
  it('setStockTarget on an airfield is accepted and it asks for fuel + its aircraft ammo', () => {
    const { sim } = setup({ ap: 500, fuel: 500 }, (w) => { w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 20, y: 10 }); });
    const af = byDef(sim, 'airfield')[0];
    af.ammo = {};
    spawnUnit(ctxOf(sim), 'player', 'jet', { x: 21, y: 11 });
    sim.enqueue({ type: 'setStockTarget', side: 'player', entityId: af.id, fraction: 0.5 });
    expect(rejected(sim.step())).toEqual([]);
    sim.run(40);
    expect(af.ammo.fuel ?? 0).toBeGreaterThan(0);
    const tot = Object.values(af.ammo).reduce((a, b) => a + b, 0);
    expect(tot).toBeLessThanOrEqual(100 + 1e-6); // 0.5 × 200
  });

  it('depot shares follow what nearby units lack (fuel-short tanks → mostly fuel)', () => {
    const { sim, ctx } = setup({}, (w) => { noTrucks(w); w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 4 }); });
    const d = byDef(sim, 'depot')[0];
    for (let i = 0; i < 4; i++) { const t = unitAt(sim, 'tank', 33.5 + i, 7.5); t.fuel = 5; }
    const sh = depotShares(ctx, d);
    expect(sh.fuel).toBeGreaterThan(0.85 * 100);
    expect(sh.ap).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- 8. spawn without rally, queue

describe('21a.8 spawn / queue', () => {
  it('spawnUnit with no hold / rally → system hold where it appears; march keeps the old behaviour', () => {
    const { sim } = setup({}, noTrucks);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', spawnId: 'p1' });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', spawnId: 'p1', march: true });
    expect(rejected(sim.step())).toEqual([]);
    const [a, b] = byDef(sim, 'tank').sort((x, y) => x.id - y.id);
    expect(a.order).toMatchObject({ type: 'hold', system: true });
    expect(b.order).toBeUndefined();
  });

  it('an unaffordable queue head lets the next affordable item run', () => {
    const { sim } = setup({}, (w) => {
      noTrucks(w);
      w.units!.find((u) => u.id === 'tank')!.cost = 50000;
      w.units!.find((u) => u.id === 'sapper')!.cost = 10;
    });
    const q = (unitId: string): Command => ({ type: 'queue', side: 'player', cmd: { type: 'spawnUnit', side: 'player', unitId, spawnId: 'p1' } });
    sim.enqueue(q('tank'));
    sim.enqueue(q('sapper'));
    sim.run(1);
    expect(byDef(sim, 'sapper').length).toBe(1);
    expect(byDef(sim, 'tank').length).toBe(0);
    expect(sim.state.sides.player.queue?.length).toBe(1);
  });
});

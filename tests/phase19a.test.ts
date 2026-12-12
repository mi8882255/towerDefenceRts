/*
 * Phase 19a: fixes from the huge-map playtests C–F (ARCHITECTURE.md "19a — решения").
 * Open 80x16 grass map, fuel + construction materials on, land trucks; RTS features on (rules.production) — phase 19
 * behaviour changes apply only there (stats.rtsRules), classic TD worlds stay byte-identical.
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { SUPPLY_BLOCK_MAX } from '../src/core/logistics';
import { CREW_FAR_WAIT } from '../src/core/construction';
import { isKnownReason, localizeReason } from '../src/i18n/reasons';
import { ctxOf, runUntil } from './helpers/sim-helpers';

const W = 80, H = 16;

function world19(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase19a' },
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
  const sim = new Simulation(world19((w) => {
    w.map!.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 4 });
    mod?.(w);
  }));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { ...stock };
  sim.step();
  return { sim, ctx: ctxOf(sim), f };
}
const noTrucks = (w: WorldInput) => { w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0; };

// ---------------------------------------------------------------- 1. stranded with a full tank

describe('19a.1 a stranded unit that cannot take more fuel stops waiting', () => {
  it('a retreat for ammo beyond reach with a full tank → system hold, the reason stays, no bounce', () => {
    const { sim } = setup({}, noTrucks);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 70.5, y: 6.5 });
    t.ammo = {};
    t.fuel = 49.6; // a truck can't add a whole unit
    const ev = sim.run(1);
    expect(ofType(ev, 'retreat')).toHaveLength(1);
    expect(t.state).not.toBe('retreating');
    expect(t.strandedFuel).toBeUndefined();
    expect(t.order).toMatchObject({ type: 'hold', system: true });
    expect(t.retreatReason).toBe('ammo');
    expect(ofType(sim.run(5), 'retreat')).toEqual([]);
    expect(t.x).toBeCloseTo(70.5, 6);
  });

  it('an ordered resupply that strands with a full tank ends — the unit goes back to its move order', () => {
    const { sim } = setup({}, noTrucks);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 70.5, y: 6.5 });
    order(sim, [t.id], { type: 'move', x: 72.5, y: 6.5, attack: false });
    runUntil(sim, 5, () => t.order?.type === 'move' && t.order.arrived);
    t.fuel = 49.5;
    t.ammo = { ap: 10 };
    order(sim, [t.id], { type: 'resupply' });
    sim.run(1);
    expect(t.state).not.toBe('retreating');
    expect(t.retreatReason).toBeUndefined();
    expect(t.order).toMatchObject({ type: 'move', x: 72.5 });
  });

  it('at a base, a reason that no longer triggers follows the one that does (ammo full, fuel low → fuel)', () => {
    const { sim } = setup({}, noTrucks);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 6.5, y: 5.5 });
    t.ammo = {};
    sim.run(0.5);
    expect(t.state).toBe('rearming');
    t.ammo = { ap: 20 };
    t.fuel = 3;
    sim.step();
    expect(t.retreatReason).toBe('fuel');
  });
});

// ---------------------------------------------------------------- 2. auto production

describe('19a.2 auto production stays within storage; materials capped; recycling', () => {
  it('a big construction request does not fill a refinery with materials — fuel keeps being made', () => {
    const sim = new Simulation(world19((w) => { w.map!.structures!.push({ defId: 'refinery', side: 'player', x: 2, y: 8 }); }));
    const r = byDef(sim, 'refinery')[0];
    const ctx = ctxOf(sim);
    for (const x of [20, 30, 40, 50, 60]) placeStructure(ctx, 'player', 'bunker', x, 10, false);
    unitAt(sim, 'tank', 40.5, 3.5); // uses fuel
    sim.run(20);
    expect(r.ammo.mats ?? 0).toBeLessThanOrEqual(200 + 1);
    expect(r.ammo.fuel ?? 0).toBeGreaterThan(150);
  });

  it('a full factory pinned to fuel scraps stored materials (refund) to make it', () => {
    const sim = new Simulation(world19((w) => { w.map!.structures!.push({ defId: 'refinery', side: 'player', x: 2, y: 8 }); }));
    const r = byDef(sim, 'refinery')[0];
    r.ammo = { mats: 400 };
    sim.enqueue({ type: 'setProduction', side: 'player', entityId: r.id, ammoTypeId: 'fuel' });
    const money = sim.state.sides.player.money;
    sim.run(2);
    expect(r.ammo.fuel ?? 0).toBeGreaterThan(50);
    expect(r.ammo.mats).toBeLessThan(350);
    expect((r.ammo.fuel ?? 0) + (r.ammo.mats ?? 0)).toBeLessThanOrEqual(400);
    expect(sim.state.sides.player.money).toBeGreaterThan(money - 1e-6); // materials refunded (fuel costs 0)
  });
});

// ---------------------------------------------------------------- 3. orders survive a retreat

describe('19a.3 a retreat keeps entrench / bombard orders (RTS)', () => {
  it('an entrenched tank out of ammo rearms, drives back and digs in at its spot again', () => {
    const { sim } = setup({ ap: 500, fuel: 500 }, noTrucks);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 20.5, y: 6.5 });
    order(sim, [t.id], { type: 'entrench', x: 22.5, y: 6.5 });
    runUntil(sim, 10, () => t.state === 'entrenched');
    t.ammo = {};
    sim.step();
    expect(t.state).toBe('retreating');
    expect(t.order).toMatchObject({ type: 'entrench', dug: false, x: 22.5 });
    runUntil(sim, 60, () => t.state === 'entrenched');
    expect(t.state).toBe('entrenched');
    expect(t.x).toBeCloseTo(22.5, 6);
    expect(t.ammo.ap).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------- 4. aircraft park

describe('19a.4 aircraft park at their airfield', () => {
  const air = (w: WorldInput) => { noTrucks(w); w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 10, y: 10 }); };

  it('a plane holding at its airfield parks there: no fuel burnt', () => {
    const { sim } = setup({}, air);
    const af = byDef(sim, 'airfield')[0];
    const j = unitAt(sim, 'jet', af.x + 1, af.y);
    sim.run(20);
    expect(j.x).toBeCloseTo(af.x, 6);
    expect(j.y).toBeCloseTo(af.y, 6);
    expect(j.state).toBe('idle');
    expect(j.fuel).toBeGreaterThan(98);
  });

  it('relaunches only with a full tank; an order beyond a round trip is dropped (parks instead of looping)', () => {
    const { sim } = setup({}, air);
    const af = byDef(sim, 'airfield')[0];
    af.ammo = { fuel: 200 };
    const j = spawnUnit(ctxOf(sim), 'player', 'jet', { x: af.x, y: af.y });
    order(sim, [j.id], { type: 'move', x: 70.5, y: 11, attack: false }); // 59 tiles: 2.25 × 59 > 100
    sim.step();
    j.fuel = 20;
    runUntil(sim, 10, () => j.state === 'rearming');
    expect(j.state).toBe('rearming');
    runUntil(sim, 10, () => j.state !== 'rearming');
    expect(j.fuel).toBeGreaterThan(99);
    expect(j.order).toMatchObject({ type: 'hold', system: true });
    sim.run(10);
    expect(j.x).toBeCloseTo(af.x, 6);
    expect(j.fuel).toBeGreaterThan(99);
  });
});

// ---------------------------------------------------------------- 5. visible stationary enemies are danger

describe('19a.5 trucks avoid visible stationary enemy units', () => {
  it('no truck drives past a held enemy tank, even when the consumer starves', () => {
    const { sim } = setup({ ap: 500 });
    const e = unitAt(sim, 'tank', 25.5, 5.5, 'enemy');
    e.ammo = {}; // harmless here, still a threat
    unitAt(sim, 'sapper', 21.8, 5.5); // sees it (detection 4), out of its rifle range (3)
    const t = unitAt(sim, 'tank', 50.5, 5.5);
    order(sim, [t.id], { type: 'hold' }); // stays (a player hold: no retreat), trucks top it up
    sim.step();
    t.ammo = {};
    const ev = sim.run(SUPPLY_BLOCK_MAX + 10);
    expect(ofType(ev, 'delivered').filter((d) => d.toId === t.id)).toEqual([]);
    expect(t.supplyBlocked).toBe(true);
  });
});

// ---------------------------------------------------------------- 6. orders call a retreat off

describe('19a.6 move / entrench call a fuel retreat off; only a dry one is refused', () => {
  it('entrench during a fuel retreat is taken', () => {
    const { sim } = setup({}, noTrucks);
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 40.5, y: 6.5 });
    t.fuel = 10;
    sim.step();
    expect(t.state).toBe('retreating');
    order(sim, [t.id], { type: 'entrench', x: 41.5, y: 6.5 });
    expect(rejected(sim.step())).toEqual([]);
    expect(t.order).toMatchObject({ type: 'entrench' });
    expect(t.state).not.toBe('retreating');
    t.fuel = 0;
    t.order = undefined;
    sim.step();
    expect(t.state).toBe('retreating');
    order(sim, [t.id], { type: 'move', x: 45.5, y: 6.5, attack: false });
    expect(rejected(sim.step())).toEqual(['out of fuel']);
    expect(isKnownReason('out of fuel')).toBe(true);
  });
});

// ---------------------------------------------------------------- 7 / 15. depot limits, pre-stocking

describe('19a.7 / 19a.15 depots without demand', () => {
  it('a surplus push into a depot with no demand near is limited to an even share per type', () => {
    const { sim } = setup({ ap: 1900 }, (w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 10 }); });
    const d = byDef(sim, 'depot')[0];
    d.ammo = {};
    unitAt(sim, 'tank', 70.5, 2.5); // the side uses ap (+ fuel) — far from the depot
    runUntil(sim, 30, (ev) => ev.some((x) => x.type === 'delivered' && x.toId === d.id));
    expect(d.ammo.ap ?? 0).toBeGreaterThan(0);
    expect(d.ammo.ap ?? 0).toBeLessThanOrEqual(50); // 100 storage / {ap, fuel}
  });

  it('a depot with an explicit stock target is stocked even with no demand near (even split × target)', () => {
    const { sim } = setup({ ap: 500, fuel: 500 }, (w) => { w.map!.structures!.push({ defId: 'depot', side: 'player', x: 30, y: 10 }); });
    const d = byDef(sim, 'depot')[0];
    d.ammo = {};
    unitAt(sim, 'tank', 70.5, 2.5);
    sim.enqueue({ type: 'setStockTarget', side: 'player', entityId: d.id, fraction: 0.8 });
    sim.run(40);
    // 21a: split by the side's demand (not evenly) — both types stocked, within the target
    expect(d.ammo.ap ?? 0).toBeGreaterThan(0);
    expect(d.ammo.fuel ?? 0).toBeGreaterThan(0);
    expect((d.ammo.ap ?? 0) + (d.ammo.fuel ?? 0)).toBeGreaterThanOrEqual(60);
    expect((d.ammo.ap ?? 0) + (d.ammo.fuel ?? 0)).toBeLessThanOrEqual(80);
  });
});

// ---------------------------------------------------------------- 8. dispatch

describe('19a.8 dispatch: loaded idle trucks first, no long hauls for top-ups, no chasing aircraft', () => {
  it('an idle truck with cargo next to the consumer serves it, not the empty lower-id truck', () => {
    const { sim, f } = setup({ ap: 500 });
    const t = unitAt(sim, 'tank', 50.5, 5.5);
    const loaded = spawnUnit(ctxOf(sim), 'player', 'truck', { x: 48.5, y: 5.5 });
    loaded.homeId = f.id; loaded.state = 'idle'; loaded.deliverToId = null; loaded.ammo = { ap: 50 };
    const empty = byDef(sim, 'truck').find((x) => x !== loaded)!;
    expect(empty.id).toBeLessThan(loaded.id);
    t.ammo = {};
    sim.run(1);
    expect(loaded.deliverToId).toBe(t.id);
    expect(empty.deliverToId ?? null).toBeNull();
  });

  it('a reserve top-up above the threshold is not served from a far source; below it, it is', () => {
    const { sim } = setup({ ap: 500 });
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 60.5, y: 5.5 });
    order(sim, [t.id], { type: 'hold' });
    sim.step();
    t.ammo = { ap: 15 };
    const truck = byDef(sim, 'truck')[0];
    sim.run(2);
    expect(truck.deliverToId ?? null).toBeNull();
    t.ammo = { ap: 5 };
    sim.run(2);
    expect(truck.deliverToId).toBe(t.id);
  });

  it('a land truck does not chase a flying aircraft', () => {
    const { sim } = setup({ ap: 500, fuel: 500 });
    const j = unitAt(sim, 'jet', 30.5, 5.5);
    j.ammo = {};
    j.fuel = 60;
    const truck = byDef(sim, 'truck')[0];
    sim.run(2);
    expect(truck.deliverToId ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------- 10 / 11. targets

describe('19a.10 / 19a.11 targeting', () => {
  it('a construction site without progress is not fired at automatically; once work began it is', () => {
    const { sim, ctx } = setup({}, noTrucks);
    const site = placeStructure(ctx, 'player', 'bunker', 40, 5, false);
    const e = unitAt(sim, 'tank', 44.5, 5.5, 'enemy');
    const hp = site.hp;
    sim.run(3);
    expect(site.hp).toBe(hp);
    site.materials = 100;
    sim.run(3);
    expect(site.hp).toBeLessThan(hp + 30);
    expect(ofType(sim.run(3), 'shot').some((s) => s.sourceId === e.id)).toBe(true);
  });

  it('fog off: a bombard order at a point nobody sees is taken (no spotter needed)', () => {
    const { sim } = setup({}, noTrucks);
    const a = unitAt(sim, 'arty', 10.5, 5.5);
    a.ammo = { he: 20 };
    order(sim, [a.id], { type: 'bombard', x: 35.5, y: 5.5 });
    expect(rejected(sim.step())).toEqual([]);
    expect(a.order).toMatchObject({ type: 'bombard' });
  });
});

// ---------------------------------------------------------------- 12. crews

describe('19a.12 far construction and builders moved by hand', () => {
  const crews = (w: WorldInput) => {
    noTrucks(w);
    w.rules!.construction = { materials: false, crews: { enabled: true, recruitRadius: 10 }, plans: { enabled: true } };
  };

  it('a site with no builder within recruitRadius takes the nearest free one after CREW_FAR_WAIT s', () => {
    const { sim, ctx } = setup({}, crews);
    const s = unitAt(sim, 'sapper', 36.5, 5.5); // 21a: beyond recruitRadius (10), within 2 × recruitRadius
    const site = placeStructure(ctx, 'player', 'bunker', 20, 5, false, true);
    sim.run(CREW_FAR_WAIT - 2);
    expect(s.buildingAt).toBeUndefined();
    sim.run(3);
    expect(s.buildingAt).toBe(site.id);
  });

  it('a pool builder given a plain move is recruitable again once it has arrived', () => {
    const { sim, ctx } = setup({}, crews);
    const s = unitAt(sim, 'sapper', 40.5, 5.5);
    order(sim, [s.id], { type: 'move', x: 30.5, y: 5.5, attack: false });
    sim.step();
    expect(s.order).toMatchObject({ type: 'move', crew: true });
    runUntil(sim, 10, () => s.order?.type === 'move' && s.order.arrived);
    const site = placeStructure(ctx, 'player', 'bunker', 32, 8, false, true);
    sim.run(1);
    expect(s.buildingAt).toBe(site.id);
  });
});

// ---------------------------------------------------------------- 13. formations

describe('19a.13 group orders spread around the point', () => {
  it('four tanks moved to one point get four distinct spots, the first one the point itself', () => {
    const { sim } = setup({}, noTrucks);
    const ts = [0, 1, 2, 3].map((k) => unitAt(sim, 'tank', 10.5 + k, 3.5));
    order(sim, ts.map((t) => t.id), { type: 'move', x: 30.5, y: 8.5, attack: false });
    sim.step();
    const spots = ts.map((t) => (t.order?.type === 'move' ? `${t.order.x},${t.order.y}` : ''));
    expect(new Set(spots).size).toBe(4);
    expect(spots[0]).toBe('30.5,8.5');
    sim.run(15);
    expect(new Set(ts.map((t) => `${t.x},${t.y}`)).size).toBe(4);
  });
});

// ---------------------------------------------------------------- 14 / 16. commands on sites, plan limit

describe('19a.14 / 19a.16 site commands, plan limit reason', () => {
  it('setStockTarget / setBuildingRally are taken on a plan and kept', () => {
    const sim = new Simulation(world19((w) => { w.rules!.construction = { plans: { enabled: true } }; }));
    const ctx = ctxOf(sim);
    const d = placeStructure(ctx, 'player', 'depot', 20, 5, false, true);
    const b = placeStructure(ctx, 'player', 'barracks', 30, 5, false, true);
    sim.enqueue({ type: 'setStockTarget', side: 'player', entityId: d.id, fraction: 0.4 });
    sim.enqueue({ type: 'setBuildingRally', side: 'player', entityId: b.id, point: { x: 50, y: 3 } });
    expect(rejected(sim.step())).toEqual([]);
    expect(d.stockTarget).toBe(0.4);
    expect(b.rallyPoint).toEqual({ x: 50, y: 3 });
  });

  it('too many plans names the limit and is translated', () => {
    const r = 'too many plans (max 4)';
    expect(isKnownReason(r)).toBe(true);
    expect(localizeReason(r, 'ru')).toContain('4');
    expect(localizeReason(r, 'en')).toContain('4');
  });
});

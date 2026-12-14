/*
 * Phase 25h item 10 (pt3 P/O/Q/N): airfields got no fuel while ground units had needs. Starving airfields are served at the
 * urgent tier (one truck at a time, ahead of the other urgent ones after AIR_STARVE_WAIT s or with supplyPriority high), a
 * supply link refinery → airfield delivers, aircraft pick / move on to a stocked airfield. Open 80x16 RTS world (rules.production).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { AIR_STARVE_WAIT } from '../src/core/logistics';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 16;

function world(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25h-air' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [
      { id: 'ap', name: 'AP', damage: 10 },
      { id: 'fuel', name: 'Fuel', damage: 0 },
      { id: 'missile', name: 'Missile', damage: 30, cost: 1 },
    ],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'pod', name: 'Pod', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['missile'], targets: ['ground'] },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], ammoCapacity: 20,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 50, fuelUse: 1, retreatFuel: 0.25, retreatAmmo: 0 },
      { id: 'striker', name: 'Striker', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['pod'], ammoCapacity: 12,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.3, requiresBuilding: 'airfield' },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 5, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['ap', 'fuel', 'missile'], storage: 5000,
        truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'refinery', name: 'Refinery', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['fuel'], storage: 400, truckCount: 0 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 200, rearmRate: 20 },
    ],
    upgrades: [],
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
      logistics: { maxServiceDistance: 0, supplyLinks: true, priorities: true },
      retreat: { maxWait: 5, resumeFraction: 0.9, resumeFuelFraction: 0.7 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const byDef = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === 'player');
const cmd = (sim: Simulation, c: Command): GameEvent[] => { sim.enqueue(c); return sim.step(); };

function unitAt(sim: Simulation, defId: string, x: number, y: number, system = true): Entity {
  const e = spawnUnit(ctxOf(sim), 'player', defId, { x, y });
  holdHere(e, system);
  return e;
}

/**
 * One truck at a factory (2, 4) full of fuel; a parked striker draining airfield (40, 4); four tanks on a player hold near the
 * factory kept at 5 fuel (urgent, and they never stop asking). Steps up to `secs`; returns the time the airfield first got a
 * delivery (Infinity = never) and the rounds it got.
 */
function starveRun(opts: { prio?: boolean; link?: boolean; secs: number }) {
  const sim = new Simulation(world((w) => {
    w.map!.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 4 }, { defId: 'airfield', side: 'player', x: 40, y: 4 });
    if (opts.link) w.map!.structures!.push({ defId: 'refinery', side: 'player', x: 36, y: 8 });
  }));
  const f = byDef(sim, 'factory')[0];
  f.ammo = { fuel: 4000, missile: 500, ap: 500 };
  const af = byDef(sim, 'airfield')[0];
  af.ammo = { missile: 40 };
  const ref = opts.link ? byDef(sim, 'refinery')[0] : null;
  if (ref) ref.ammo = { fuel: 400 };
  const s = unitAt(sim, 'striker', af.x, af.y);
  s.fuel = 20;
  s.ammo = { missile: 12 };
  const tanks = [6, 8, 10, 12].map((x) => unitAt(sim, 'tank', x + 0.5, 9.5, false));
  for (const t of tanks) t.fuel = 5;
  if (opts.prio) cmd(sim, { type: 'setSupplyPriority', side: 'player', entityIds: [af.id], priority: 'high' });
  if (ref) expect(cmd(sim, { type: 'setSupplyLink', side: 'player', fromId: ref.id, toId: af.id })
    .filter((e) => e.type === 'commandRejected')).toEqual([]);
  let first = Infinity, rounds = 0, toTanks = 0;
  const t0 = sim.state.time;
  const n = Math.round(opts.secs * sim.world.rules.tickRate);
  for (let i = 0; i < n; i++) {
    for (const t of tanks) t.fuel = Math.min(t.fuel!, 5);
    for (const ev of sim.step()) {
      if (ev.type !== 'delivered') continue;
      if (ev.toId === af.id) { rounds += ev.rounds; first = Math.min(first, sim.state.time - t0); }
      else if (tanks.some((t) => t.id === ev.toId)) toTanks++;
    }
  }
  return { sim, af, s, ref, first, rounds, toTanks };
}

describe('25h.10 starving airfields get fuel while ground units need it', () => {
  it('a starving airfield gets deliveries despite urgent ground demand; the ground units are still served', () => {
    const r = starveRun({ secs: AIR_STARVE_WAIT + 60 });
    expect(r.rounds).toBeGreaterThan(0);
    expect(r.first).toBeGreaterThanOrEqual(AIR_STARVE_WAIT - 1); // normal priority: only after it has starved a while
    expect(r.toTanks).toBeGreaterThan(3); // not inverted: the single truck kept serving the tanks too
    expect(r.s.fuel!).toBeGreaterThan(20);
  });

  it('supplyPriority high lifts a starving airfield above the urgent ground units right away', () => {
    const r = starveRun({ prio: true, secs: 40 });
    expect(r.first).toBeLessThan(30);
    expect(r.rounds).toBeGreaterThan(0);
  });

  it('a supply link refinery → airfield delivers from the refinery', () => {
    const r = starveRun({ link: true, secs: AIR_STARVE_WAIT + 60 });
    expect(r.rounds).toBeGreaterThan(0);
    expect(r.ref!.ammo.fuel ?? 0).toBeLessThan(400); // loaded at the linked refinery, not the factory
  });

  it('a delivery ends a store\'s danger timer (supplyBlockedSince)', () => {
    const r = starveRun({ prio: true, secs: 1 });
    r.af.supplyBlockedSince = r.sim.state.time;
    const n = Math.round(40 * r.sim.world.rules.tickRate);
    let got = false;
    for (let i = 0; i < n && !got; i++) got = r.sim.step().some((e) => e.type === 'delivered' && e.toId === r.af.id);
    expect(got).toBe(true);
    expect(r.af.supplyBlockedSince).toBeUndefined();
  });
});

describe('25h.10 aircraft prefer a stocked airfield', () => {
  /** Airfields A (14, 4) empty and B (30, 4) stocked, no trucks. */
  function twoFields() {
    const sim = new Simulation(world((w) => {
      w.buildings!.find((b) => b.id === 'factory')!.truckCount = 0;
      w.map!.structures!.push({ defId: 'airfield', side: 'player', x: 14, y: 4 }, { defId: 'airfield', side: 'player', x: 30, y: 4 });
    }));
    const [a, b] = byDef(sim, 'airfield').sort((p, q) => p.x - q.x);
    a.ammo = {};
    b.ammo = { fuel: 200, missile: 60 };
    sim.step();
    return { sim, a, b };
  }

  /** A striker rearming at airfield `at` for fuel, below its retreat level (it never gives up waiting there). */
  function grounded(sim: Simulation, at: Entity): Entity {
    const s = unitAt(sim, 'striker', at.x, at.y);
    s.fuel = 25;
    s.ammo = { missile: 12 };
    s.state = 'rearming';
    s.rearmAtId = at.id;
    s.retreatReason = 'fuel';
    s.rearmIdle = 0;
    delete s.order;
    return s;
  }

  it('going home for fuel, it picks the stocked airfield it reaches over the nearer empty one', () => {
    const { sim, a, b } = twoFields();
    const s = unitAt(sim, 'striker', a.x + 2, a.y + 3);
    s.fuel = 28;
    s.ammo = { missile: 12 };
    sim.run(1);
    expect(s.state).toBe('retreating');
    expect(s.rearmAtId).toBe(b.id);
  });

  it('an aircraft rearming at an empty airfield moves on to a stocked one after maxWait and refuels there', () => {
    const { sim, a, b } = twoFields();
    const s = grounded(sim, a);
    sim.run(sim.world.rules.retreat.maxWait + 1);
    expect(s.rearmAtId).toBe(b.id);
    let closest = Infinity;
    for (let i = 0; i < 15 * sim.world.rules.tickRate; i++) { sim.step(); closest = Math.min(closest, Math.hypot(s.x - b.x, s.y - b.y)); }
    expect(closest).toBeLessThan(0.5);
    expect(s.fuel!).toBeGreaterThan(60);
    expect(b.ammo.fuel ?? 0).toBeLessThan(200);
  });

  it('no stocked airfield in reach: it keeps waiting at its own', () => {
    const { sim, a, b } = twoFields();
    b.ammo = {};
    const s = grounded(sim, a);
    sim.run(12);
    expect(s.state).toBe('rearming');
    expect(s.rearmAtId).toBe(a.id);
  });
});

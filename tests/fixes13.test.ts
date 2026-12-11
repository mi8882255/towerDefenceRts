/**
 * Phase 13c (camouflaged structures) and 13d (attack-target order, playtest fixes 1–8).
 * Each fix test follows the shape of its playtest repro.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Side, WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { applyDamage } from '../src/core/combat';
import { dangerView, markDanger } from '../src/core/danger';
import { computeVisibility } from '../src/core/visibility';
import { SUPPLY_BLOCK_MAX } from '../src/core/logistics';
import { buildAiView } from '../src/ai/view';
import { ctxOf, quietWorld, runUntil } from './helpers/sim-helpers';
import { tinyWorldInput } from './helpers/tiny-world';

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const order = (sim: Simulation, side: Side, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side, ids, order: o });
const byDef = (sim: Simulation, id: string, side?: Side) =>
  Object.values(sim.state.entities).filter((e) => e.defId === id && (!side || e.side === side));
const shotsBy = (ev: GameEvent[], id: number) => ofType(ev, 'shot').filter((s) => s.sourceId === id);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);

// ---------------------------------------------------------------- 13c camouflaged structures

function camoWorld(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.rules!.construction = { camoRevealRange: 2 };
    w.rules!.orders = { revealTime: 2 };
    w.towers!.push(
      { id: 'nest', name: 'Hidden nest', cost: 50, hp: 1000, armorClass: 'light', detectionRange: 5,
        weapons: ['rifle'], ammoCapacity: 50, camouflage: true },
      { id: 'post', name: 'Post', cost: 50, hp: 1000, armorClass: 'light', detectionRange: 5,
        weapons: ['rifle'], ammoCapacity: 50 },
    );
    w.buildings!.push({ id: 'cache', name: 'Cache', kind: 'depot', cost: 50, hp: 200, armorClass: 'light',
      detectionRange: 0, w: 1, h: 1, storage: 50, camouflage: true });
    w.units!.push({ id: 'seer', name: 'Seer', cost: 10, hp: 20, armorClass: 'light', detectionRange: 4,
      detectionAccuracy: 0.9, weapons: ['rifle'], infiniteAmmo: true, movement: 'road', speed: 1 });
    mod(w);
  });
}

/** Player tower at tile (6, 2) (centre 6.5, 2.5); an enemy unit holding at (x, y). */
function camoSetup(towerId: string, x: number, y: number, unitId = 'soldier', towerAmmo = false) {
  const sim = new Simulation(camoWorld());
  const ctx = ctxOf(sim);
  const t = placeStructure(ctx, 'player', towerId, 6, 2, true);
  if (!towerAmmo) t.ammo = {};
  const u = spawnUnit(ctx, 'enemy', unitId, { x, y });
  order(sim, 'enemy', [u.id], { type: 'hold' });
  return { sim, t, u };
}

describe('13c camouflaged structures', () => {
  it('hidden: not targeted, not in the enemy fog view, AI view or danger view; a plain tower is', () => {
    const plain = camoSetup('post', 6.5, 5.5);
    expect(shotsBy(plain.sim.run(3), plain.u.id).length).toBeGreaterThan(0);

    const { sim, t, u } = camoSetup('nest', 6.5, 5.5); // 3 tiles away, camoRevealRange 2
    const ev = sim.run(3);
    expect(shotsBy(ev, u.id)).toEqual([]);
    expect(t.hp).toBe(1000);
    expect(computeVisibility(sim, 'enemy', 'vision').entities.has(t.id)).toBe(false);
    expect(computeVisibility(sim, 'player', 'vision').entities.has(t.id)).toBe(true); // own: always
    const view = buildAiView(sim, 'enemy'); // fog off: still not leaked
    expect(view.enemy.towers.nest).toBeUndefined();
    expect(dangerView(ctxOf(sim), 'enemy').threats).toEqual([]);
    expect(buildAiView(plain.sim, 'enemy').enemy.towers.post).toBe(1);
  });

  it('revealed while an enemy unit is within camoRevealRange, hidden again when it leaves', () => {
    const { sim, t, u } = camoSetup('nest', 6.5, 4.0); // 1.5 tiles
    const ev = sim.run(2);
    expect(t.revealed).toBeGreaterThan(0);
    expect(shotsBy(ev, u.id).length).toBeGreaterThan(0);
    expect(computeVisibility(sim, 'enemy', 'vision').entities.has(t.id)).toBe(true);
    removeEntity(ctxOf(sim), u.id);
    sim.step();
    expect(t.revealed).toBeUndefined();
    const u2 = spawnUnit(ctxOf(sim), 'enemy', 'soldier', { x: 6.5, y: 5.5 });
    order(sim, 'enemy', [u2.id], { type: 'hold' });
    expect(shotsBy(sim.run(2), u2.id)).toEqual([]);
  });

  it('revealed for revealTime after it fires; a detector (accuracy >= camoStealth) sees it anyway', () => {
    const { sim, t, u } = camoSetup('nest', 6.5, 5.5, 'soldier', true);
    u.hp = 1e6; // survives the nest's fire
    const ev = runUntil(sim, 3, (e) => shotsBy(e, t.id).length > 0);
    expect(shotsBy(ev, t.id).length).toBe(1);
    expect(t.revealed).toBeCloseTo(2, 6);
    expect(shotsBy(sim.run(1.5), u.id).length).toBeGreaterThan(0); // fires back while revealed
    t.ammo = {}; // stops firing → hidden again after revealTime
    sim.run(2.5);
    expect(t.revealed).toBeUndefined();
    expect(shotsBy(sim.run(2), u.id)).toEqual([]);

    const det = camoSetup('nest', 6.5, 5.5, 'seer');
    expect(shotsBy(det.sim.run(3), det.u.id).length).toBeGreaterThan(0);
  });

  it('a hidden cache (no weapons) is not an assault goal; it is found only up close', () => {
    const sim = new Simulation(camoWorld());
    const ctx = ctxOf(sim);
    const cache = placeStructure(ctx, 'player', 'cache', 9, 6, true); // right next to the road
    const u = spawnUnit(ctx, 'enemy', 'soldier', { x: 15.5, y: 5.5 });
    sim.run(1);
    expect(u.goalId).not.toBe(cache.id); // heads for the HQ
    runUntil(sim, 10, () => u.x < 10);
    expect(cache.revealed).toBeGreaterThan(0); // passing by within 2 tiles reveals it
  });
});

// ---------------------------------------------------------------- 13d attack order

function attackWorld(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.weapons!.push({ id: 'knife', name: 'Knife', range: 1, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['ground'] },
      { id: 'flak', name: 'Flak', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['bullet'], targets: ['air'] });
    w.units!.push(
      { id: 'gunner', name: 'Gunner', cost: 10, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1 },
      { id: 'stabber', name: 'Stabber', cost: 10, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['knife'],
        infiniteAmmo: true, movement: 'ground', speed: 0.5 },
      { id: 'aa', name: 'AA', cost: 10, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['flak'],
        infiniteAmmo: true, movement: 'ground', speed: 1 },
    );
    mod(w);
  });
}

describe('13d attack-target order', () => {
  it('fires only at the target while it is in range, then holds where it stands', () => {
    const sim = new Simulation(attackWorld());
    const ctx = ctxOf(sim);
    const g = spawnUnit(ctx, 'player', 'gunner', { x: 5.5, y: 8.5 });
    const near = spawnUnit(ctx, 'enemy', 'soldier', { x: 7.5, y: 8.5 });
    const far = spawnUnit(ctx, 'enemy', 'soldier', { x: 8.5, y: 9.5 });
    near.hp = far.hp = 1e6;
    order(sim, 'enemy', [near.id, far.id], { type: 'hold' });
    order(sim, 'player', [g.id], { type: 'attack', targetId: far.id });
    for (let i = 0; i < 40; i++) {
      sim.step();
      expect(g.weapons[0].targetId === null || g.weapons[0].targetId === far.id).toBe(true);
    }
    expect(g.order).toEqual({ type: 'attack', targetId: far.id });
    expect(g.state).toBe('engaging');
    const at = { x: g.x, y: g.y };
    far.hp = 1;
    runUntil(sim, 5, () => !sim.state.entities[far.id]);
    sim.step();
    expect(g.order).toEqual({ type: 'hold', ...at, system: true }); // 18a: a game-issued hold
  });

  it('drives to a target out of range; a target that leaves sight → attack-move to its last known spot, then holds', () => {
    // 14a.3: "sight" of a stealth-0 target is the side's vision — only with fog on (fog off = always seen).
    const sim = new Simulation(attackWorld((w) => { w.rules!.fog = 'vision'; }));
    const ctx = ctxOf(sim);
    const s = spawnUnit(ctx, 'player', 'stabber', { x: 2.5, y: 8.5 });
    const t = spawnUnit(ctx, 'enemy', 'soldier', { x: 6.5, y: 8.5 });
    order(sim, 'enemy', [t.id], { type: 'move', x: 15.5, y: 8.5, attack: false });
    order(sim, 'player', [s.id], { type: 'attack', targetId: t.id });
    sim.step();
    expect(s.order).toMatchObject({ type: 'attack' });
    runUntil(sim, 10, () => s.order?.type !== 'attack');
    const o = s.order!;
    expect(o).toMatchObject({ type: 'move', attack: true, arrived: false });
    if (o.type !== 'move') throw new Error('move');
    expect(Math.hypot(o.x - s.x, o.y - s.y)).toBeGreaterThan(5 - 1e-6); // just out of its sight
    expect(Math.hypot(o.x - t.x, o.y - t.y)).toBeLessThan(1.1); // ~where it was last seen
    const spot = { x: o.x, y: o.y };
    runUntil(sim, 30, () => s.order?.type === 'move' && s.order.arrived);
    expect(s.order).toMatchObject({ type: 'move', arrived: true });
    expect(s.x).toBeCloseTo(spot.x, 1);
  });

  it('rejects own / dead / unknown targets, hidden ones and units that cannot hit it', () => {
    const sim = new Simulation(attackWorld((w) => {
      w.towers!.push({ id: 'nest', name: 'Nest', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0, camouflage: true });
    }));
    const ctx = ctxOf(sim);
    const g = spawnUnit(ctx, 'player', 'gunner', { x: 5.5, y: 8.5 });
    const aa = spawnUnit(ctx, 'player', 'aa', { x: 5.5, y: 7.5 });
    const e = spawnUnit(ctx, 'enemy', 'soldier', { x: 8.5, y: 8.5 });
    const nest = placeStructure(ctx, 'enemy', 'nest', 12, 0, true);
    order(sim, 'player', [g.id], { type: 'attack', targetId: aa.id });
    order(sim, 'player', [g.id], { type: 'attack', targetId: 9999 });
    order(sim, 'player', [g.id], { type: 'attack', targetId: nest.id });
    order(sim, 'player', [aa.id], { type: 'attack', targetId: e.id });
    expect(rejected(sim.step())).toEqual(['invalid attack target', 'invalid attack target', 'target is not visible', 'cannot attack this target']);
  });
});

// ---------------------------------------------------------------- 13d playtest fixes

function fixWorld(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.rules!.startMoney = { player: 0, enemy: 0 };
    w.ammoTypes!.push({ id: 'shell', name: 'Shell', damage: 5 }, { id: 'fuel', name: 'Fuel', damage: 0 });
    w.weapons!.push({ id: 'cannon', name: 'Cannon', range: 3, reloadTime: 0.5, accuracy: 0.9, ammoTypes: ['shell'], targets: ['ground'] });
    w.units!.push(
      { id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['cannon'],
        ammoCapacity: 10, movement: 'ground', speed: 1, fuel: 20, fuelUse: 0.1, abilities: ['entrench'] },
      { id: 'jeep', name: 'Jeep', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 2 },
      { id: 'jet', name: 'Jet', cost: 80, hp: 50, armorClass: 'light', detectionRange: 3, weapons: ['cannon'],
        ammoCapacity: 10, movement: 'air', speed: 2, fuel: 30, fuelUse: 1, requiresBuilding: 'airfield' },
      { id: 'truck', name: 'Truck', cost: 0, hp: 30, armorClass: 'light', detectionRange: 0,
        movement: 'ground', speed: 3, behavior: 'supply', cargo: 50 },
    );
    w.buildings!.push(
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 1, h: 1, produces: ['shell', 'bullet', 'fuel'], productionRate: 0, storage: 300, truckUnit: 'truck', truckCount: 1, rearmRate: 20 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0,
        w: 2, h: 1, storage: 100, rearmRate: 10 },
      { id: 'lab', name: 'Lab', kind: 'lab', cost: 100, hp: 200, armorClass: 'light', detectionRange: 0, w: 1, h: 1, buildTime: 10 },
    );
    (w.upgrades ??= []).push({ id: 'optics', name: 'Optics', scope: 'global', cost: 50, researchTime: 5,
      effects: [{ type: 'stat', stat: 'detectionRange', op: 'add', value: 1 }] });
    mod(w);
  });
}
const fuelOn = (w: WorldInput) => { w.rules!.fuel = { enabled: true, ammoType: 'fuel' }; };

describe('13d playtest fixes', () => {
  it('1: a dry unit at a base without stock waits past maxWait instead of leaving the map; no base at all → leaves', () => {
    const sim = new Simulation(fixWorld((w) => { w.rules!.retreat = { maxWait: 2 }; }));
    const ctx = ctxOf(sim);
    const f = placeStructure(ctx, 'player', 'factory', 2, 8, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 9.5, y: 8.5 });
    t.ammo = {};
    runUntil(sim, 20, () => t.state === 'rearming');
    expect(t.rearmAtId).toBe(f.id);
    const ev = sim.run(10); // well past maxWait, empty factory, its truck has nothing to bring
    expect(ofType(ev, 'departed')).toEqual([]);
    expect(t.state).toBe('rearming');
    f.ammo = { shell: 50 };
    expect(ofType(runUntil(sim, 10, (e) => e.some((x) => x.type === 'rearmed')), 'rearmed')).toHaveLength(1);

    const none = new Simulation(fixWorld((w) => {
      w.rules!.retreat = { maxWait: 2 };
      w.map.structures = w.map.structures!.filter((s) => s.side !== 'enemy'); // the enemy has no base at all
    }));
    const e = spawnUnit(ctxOf(none), 'enemy', 'tank', { x: 9.5, y: 8.5 });
    e.ammo = {};
    expect(ofType(runUntil(none, 30, (x) => x.some((y) => y.type === 'departed')), 'departed')).toHaveLength(1);
  });

  it('2: factory surplus goes to an airfield only in the types its aircraft use, plus fuel', () => {
    const run = (fuel: boolean) => {
      const sim = new Simulation(fixWorld(fuel ? fuelOn : () => {}));
      const ctx = ctxOf(sim);
      const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
      f.ammo = { bullet: 150, shell: 60, fuel: 60 };
      const af = placeStructure(ctx, 'player', 'airfield', 5, 6, true);
      runUntil(sim, 20, (e) => e.some((x) => x.type === 'delivered'));
      return af.ammo;
    };
    // the most plentiful type (bullet) is not used by jets: it is not pushed
    expect(run(false)).toEqual({ shell: 50 });
    const withFuel = run(true);
    expect(withFuel.bullet).toBeUndefined();
    expect((withFuel.shell ?? 0) + (withFuel.fuel ?? 0)).toBe(50);
  });

  describe('3: danger does not starve supply', () => {
    /** 48×10 map, road on row 5; factory at the west end, a dry tower far east. */
    function longWorld(mod: (w: WorldInput) => void = () => {}) {
      return fixWorld((w) => {
        w.map.width = 48;
        w.map.rows = w.map.rows.map((r) => (r.includes('=') ? '='.repeat(48) : '.'.repeat(48)));
        w.map.buildZones = [];
        w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: 47.5, y: 5.5 }];
        w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: 46, y: 8 }];
        w.rules!.logistics = { maxServiceDistance: 0 };
        mod(w);
      });
    }

    it('a remembered spot inside the own base does not block short runs (raid into the base)', () => {
      const sim = new Simulation(fixWorld());
      const ctx = ctxOf(sim);
      const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
      f.ammo = { bullet: 100 };
      const mg = placeStructure(ctx, 'player', 'mg', 6, 7, true);
      mg.ammo = {};
      markDanger(ctx, 'player', 6.5, 6.5); // a truck was hit right next to the tower, inside the base
      const ev = runUntil(sim, 10, (e) => e.some((x) => x.type === 'delivered'));
      expect(ofType(ev, 'delivered')[0]?.toId).toBe(mg.id);
      expect(sim.state.danger!.player).toHaveLength(1); // still remembered
    });

    it('out of the base: blocks (supplyBlocked) for SUPPLY_BLOCK_MAX s, then the truck goes anyway', () => {
      const sim = new Simulation(longWorld());
      const ctx = ctxOf(sim);
      const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
      f.ammo = { bullet: 200 };
      const mg = placeStructure(ctx, 'player', 'mg', 40, 6, true);
      mg.ammo = {};
      sim.state.danger = { player: [{ x: 28.5, y: 5.5, until: 1000 }], enemy: [] };
      const ev = sim.run(SUPPLY_BLOCK_MAX - 2);
      expect(ofType(ev, 'delivered')).toEqual([]);
      expect(mg.supplyBlocked).toBe(true);
      expect(mg.supplyBlockedSince).toBeDefined();
      const ev2 = runUntil(sim, 30, (e) => e.some((x) => x.type === 'delivered'));
      expect(ofType(ev2, 'delivered')[0]?.toId).toBe(mg.id);
      sim.run(10); // full again: the starving mark is cleared
      expect(mg.supplyBlockedSince).toBeUndefined();
    });

    it('out of the base: a delivering truck still turns back when its route becomes dangerous', () => {
      const sim = new Simulation(longWorld());
      const ctx = ctxOf(sim);
      const f = placeStructure(ctx, 'player', 'factory', 2, 6, true);
      f.ammo = { bullet: 200 };
      const mg = placeStructure(ctx, 'player', 'mg', 40, 6, true);
      mg.ammo = {};
      runUntil(sim, 10, () => byDef(sim, 'truck')[0]?.state === 'delivering');
      markDanger(ctx, 'player', 28.5, 5.5);
      sim.step();
      expect(byDef(sim, 'truck')[0].state).toBe('returning');
      expect(mg.supplyBlocked).toBe(true);
    });
  });

  it('4: move / attack / hold call off a retreat (no silent skip); a fuel retreat goes on, with a reason', () => {
    const sim = new Simulation(fixWorld(fuelOn));
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'factory', 1, 8, true);
    const t = spawnUnit(ctx, 'player', 'tank', { x: 9.5, y: 8.5 });
    t.ammo = {};
    sim.step();
    expect(t.state).toBe('retreating');
    order(sim, 'player', [t.id], { type: 'move', x: 12.5, y: 8.5, attack: false });
    const ev = runUntil(sim, 4, () => t.order?.type === 'move' && t.order.arrived);
    expect(rejected(ev)).toEqual([]);
    expect(ofType(ev, 'retreat')).toEqual([]); // no bouncing back on the way: the ammo reason stays suppressed
    expect(t.retreatReason).toBe('ammo');
    expect(t.x).toBeCloseTo(12.5, 6);
    // Phase 17 (playtest #5): the move is done — the dry unit retreats again.
    expect(ofType(sim.run(0.1), 'retreat')).toHaveLength(1);
    order(sim, 'player', [t.id], { type: 'hold' });
    expect(rejected(sim.run(1))).toEqual([]);
    expect(t.order).toMatchObject({ type: 'hold' });

    const u = spawnUnit(ctx, 'player', 'tank', { x: 9.5, y: 1.5 });
    u.fuel = 1;
    sim.step();
    expect(u.retreatReason).toBe('fuel');
    // 19a: a fuel retreat is called off by a move too, unless the tank is empty ('out of fuel')
    u.fuel = 0;
    order(sim, 'player', [u.id], { type: 'move', x: 9.5, y: 3.5, attack: false });
    expect(rejected(sim.step())).toEqual(['out of fuel']);
    expect(u.state).toBe('retreating');
    // 18a: an explicit hold is taken by a fuel retreat too
    order(sim, 'player', [u.id], { type: 'hold' });
    expect(rejected(sim.step())).toEqual([]);
    expect(u.order).toMatchObject({ type: 'hold' });
  });

  it('5: entrench / ambush beyond entrenchRadius → drives to the spot and digs in there', () => {
    const sim = new Simulation(fixWorld((w) => { w.rules!.orders = { entrenchRadius: 2, digInTime: 0.5 }; }));
    const t = spawnUnit(ctxOf(sim), 'player', 'tank', { x: 2.5, y: 8.5 });
    order(sim, 'player', [t.id], { type: 'entrench', x: 10.5, y: 8.5 });
    runUntil(sim, 15, () => t.state === 'entrenched');
    expect(t.order).toMatchObject({ type: 'entrench', x: 10.5, y: 8.5, dug: true });
    expect(t.x).toBeCloseTo(10.5, 6);
  });

  it('6: queued research needing a lab waits while the lab is being built; dropped with no lab site', () => {
    const sim = new Simulation(fixWorld((w) => { w.rules!.startMoney = { player: 1000, enemy: 1000 }; }));
    const lab = placeStructure(ctxOf(sim), 'player', 'lab', 6, 8, false); // under construction
    sim.enqueue({ type: 'queue', side: 'player', cmd: { type: 'research', side: 'player', upgradeId: 'optics' } });
    sim.enqueue({ type: 'queue', side: 'enemy', cmd: { type: 'research', side: 'enemy', upgradeId: 'optics' } });
    const ev = sim.run(2);
    expect(rejected(ev)).toEqual(['requires a lab']); // the enemy has no lab site
    expect(sim.state.sides.player.queue).toHaveLength(1);
    runUntil(sim, 30, () => lab.buildRemaining <= 0);
    sim.run(0.2);
    expect(sim.state.sides.player.queue).toBeUndefined();
    expect(sim.state.sides.player.researching.map((r) => r.upgradeId)).toEqual(['optics']);
  });

  it('7: matchSpeed is released when the slow units are gone and by a later move; kept with a move in the same tick', () => {
    const sim = new Simulation(fixWorld());
    const ctx = ctxOf(sim);
    const slow = spawnUnit(ctx, 'player', 'tank', { x: 2.5, y: 8.5 });
    const fast = spawnUnit(ctx, 'player', 'jeep', { x: 3.5, y: 8.5 });
    order(sim, 'player', [slow.id, fast.id], { type: 'matchSpeed' });
    order(sim, 'player', [slow.id, fast.id], { type: 'move', x: 12.5, y: 8.5, attack: false });
    sim.step();
    expect(fast.speedLimit).toBe(1);
    sim.run(1);
    expect(fast.speedLimit).toBe(1);
    applyDamage(ctx, slow, 1000, 'enemy'); // the slow one dies
    sim.step();
    expect(fast.speedLimit).toBeUndefined();

    const fast2 = spawnUnit(ctx, 'player', 'jeep', { x: 3.5, y: 1.5 });
    const slow2 = spawnUnit(ctx, 'player', 'tank', { x: 2.5, y: 1.5 });
    order(sim, 'player', [slow2.id, fast2.id], { type: 'matchSpeed' });
    sim.step();
    expect(fast2.speedLimit).toBe(1);
    order(sim, 'player', [fast2.id], { type: 'move', x: 12.5, y: 1.5, attack: true });
    sim.step();
    expect(fast2.speedLimit).toBeUndefined();
    expect(slow2.speedLimit).toBe(1); // still its own group's slowest
  });
});

// ---------------------------------------------------------------- 8: tools/duel.ts

describe('8: tools/duel.ts', () => {
  it('accepts phase 12/13 commands; spent counts a queued build when it is paid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'duel13-'));
    const w = tinyWorldInput();
    w.waves = [];
    w.rules = { startMoney: { player: 150, enemy: 0 }, income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
    w.units!.push({ id: 'gunner', name: 'Gunner', cost: 10, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 1 });
    writeFileSync(join(dir, 'w.json'), JSON.stringify(w));
    const game = join(dir, 'g');
    const tsx = join(process.cwd(), 'node_modules', '.bin', 'tsx');
    const run = (...a: string[]) => execFileSync(tsx, ['tools/duel.ts', ...a], { encoding: 'utf8' });
    run('init', join(dir, 'w.json'), '--side', 'player', '--seed', '1', '--out', game);
    const cmds = [
      { type: 'spawnUnit', unitId: 'gunner', spawnId: 'p1' },
      { type: 'queue', cmd: { type: 'build', defId: 'mg', x: 5, y: 1 } },
      { type: 'queue', cmd: { type: 'build', defId: 'mg', x: 5, y: 7 } },
      { type: 'unqueue', index: 1 },
    ];
    const out = run('step', game, '--cmds', JSON.stringify(cmds), '--sec', '1');
    expect(out).not.toContain('(duel)');
    let meta = JSON.parse(readFileSync(join(game, 'meta.json'), 'utf8'));
    expect(meta.stats.spent).toBe(110); // gunner 10 + the first queued mg (100) paid at once; the second was unqueued
    const gunner = Object.values(JSON.parse(readFileSync(join(game, 'state.json'), 'utf8')).entities as Record<string, Entity>)
      .find((e) => e.defId === 'gunner')!;
    const orders = [
      { type: 'orderUnits', ids: [gunner.id], order: { type: 'move', x: 4.5, y: 8.5 } },
      { type: 'orderUnits', ids: [gunner.id], order: { type: 'hold' } },
      { type: 'orderUnits', ids: [gunner.id], order: { type: 'resupply' } },
      { type: 'orderUnits', ids: [gunner.id], order: { type: 'attack', targetId: 2 } },
      { type: 'queue', cmd: { type: 'build', defId: 'mg', x: 6, y: 1 } },
      { type: 'cancelProduction', index: 0 },
    ];
    const out2 = run('step', game, '--cmds', JSON.stringify(orders), '--sec', '1');
    expect(out2).not.toContain('(duel)');
    meta = JSON.parse(readFileSync(join(game, 'meta.json'), 'utf8'));
    expect(meta.stats.spent).toBe(110); // the new queued mg waits for money: not spent yet
  }, 60000);
});

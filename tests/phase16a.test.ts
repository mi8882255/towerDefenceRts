/**
 * Phase 16a (core): terrain camouflage (camoRevealMul, orders.camoRevealRange, camoDenyRadius), terrain works
 * (BuildingKind 'terrain'), artillery friendlyDugInMul / autoTargetClearance, guardMaxNonCombat,
 * logistics.constructionTrucks, building rally points (setBuildingRally), retreat ended by an en-route refill.
 */
import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { placeStructure, planCount, spawnUnit } from '../src/core/economy';
import { WorldSchema, type Side, type WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { camoActive, camoHidden, effectiveStealth } from '../src/core/stats';
import { groundCost, terrainAt } from '../src/core/grid';
import { stateHash } from '../src/core/hash';
import { validateWorld } from '../src/core/validate';
import { tinyWorldInput } from './helpers/tiny-world';
import { ctxOf } from './helpers/sim-helpers';

const W = 24, H = 12;

/**
 * 24×12 map: grass, a road on row 5 (x 0..15, camouflage impossible), forest at x 4..7 / y 1..3 (camo ×0.4),
 * sand at x 10..11 / y 1..2 (camo ×1.6), a rock wall at x = 16 (all rows). No build zones, HQs in the corners.
 */
function rows(): string[] {
  const out: string[] = [];
  for (let y = 0; y < H; y++) {
    let r = '';
    for (let x = 0; x < W; x++) {
      if (x === 16) r += '#';
      else if (y === 5 && x < 16) r += '=';
      else if (x >= 4 && x <= 7 && y >= 1 && y <= 3) r += 'f';
      else if (x >= 10 && x <= 11 && y >= 1 && y <= 2) r += 's';
      else r += '.';
    }
    out.push(r);
  }
  return out;
}

function input(mod: (w: WorldInput) => void = () => {}): WorldInput {
  const w = tinyWorldInput();
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false, startMoney: { player: 5000, enemy: 5000 } };
  w.terrainTypes = [
    { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' },
    { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, buildable: false, camoRevealMul: null, color: '#aa9' },
    { id: 'forest', char: 'f', name: 'Forest', groundCost: 2, buildable: false, camoRevealMul: 0.4, color: '#262' },
    { id: 'sand', char: 's', name: 'Sand', groundCost: 1, camoRevealMul: 1.6, color: '#dc8' },
    { id: 'rock', char: '#', name: 'Rock', groundCost: null, buildable: false, color: '#666' },
  ];
  w.map.width = W; w.map.height = H;
  w.map.rows = rows();
  w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }];
  w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: H - 2 }];
  w.map.buildZones = [];
  w.towers.push({ id: 'nest', name: 'Nest', cost: 50, hp: 300, armorClass: 'light', detectionRange: 5, weapons: [], camouflage: true });
  w.units.push(
    { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['build'] },
    { id: 'grunt', name: 'Grunt', cost: 10, hp: 50, armorClass: 'light', detectionRange: 6, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 2 },
    { id: 'sniper', name: 'Sniper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 6, weapons: [],
      movement: 'ground', speed: 1, abilities: ['entrench', 'camouflage'] },
  );
  w.buildings.push(
    { id: 'roadworks', name: 'Road works', kind: 'terrain', cost: 20, hp: 50, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, buildTime: 2, crew: 1, terrainWork: { to: 'road', from: ['grass', 'forest'] } },
    { id: 'clearing', name: 'Clearing', kind: 'terrain', cost: 30, hp: 50, armorClass: 'light', detectionRange: 0,
      w: 2, h: 2, buildTime: 2, crew: 2, terrainWork: { to: 'grass', from: ['forest'] } },
    { id: 'breach', name: 'Breach', kind: 'terrain', cost: 30, hp: 50, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, buildTime: 1, crew: 1, terrainWork: { to: 'grass', from: ['rock'] } },
    { id: 'store', name: 'Store', kind: 'depot', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0,
      w: 1, h: 1, buildTime: 1, crew: 3 },
  );
  mod(w);
  return w;
}
const world = (mod: (w: WorldInput) => void = () => {}) => WorldSchema.parse(input(mod));

/** A unit that holds its spot. */
function unit(sim: Simulation, side: Side, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  e.order = { type: 'hold', x, y, system: true }; // 18a: a game-style hold (stays put; retreats / recruit as before)
  e.state = 'idle';
  return e;
}
/** A dug-in camouflaged ambusher (holds fire). */
function ambusher(sim: Simulation, side: Side, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), side, 'sniper', { x, y });
  e.order = { type: 'ambush', x, y, dug: true, digLeft: 0, trigger: { minCount: 1 }, group: 1, sprung: false };
  e.state = 'entrenched';
  return e;
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const build = (sim: Simulation, defId: string, x: number, y: number, side: Side = 'player') =>
  sim.enqueue({ type: 'build', side, defId, x, y });
const byDef = (sim: Simulation, defId: string, side: Side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const tid = (sim: Simulation, x: number, y: number) => terrainAt(sim.grid, sim.defs, x, y).id;

// ---------------------------------------------------------------- 1. terrain camouflage

describe('16a.1 camouflage and terrain', () => {
  it('camoRevealMul null (road): camouflage does not work there; missing = works as before', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const onRoad = placeStructure(ctx, 'player', 'nest', 2, 5, true);
    const onGrass = placeStructure(ctx, 'player', 'nest', 2, 8, true);
    expect(camoHidden(ctx, onRoad)).toBe(false);
    expect(effectiveStealth(ctx, onRoad)).toBe(0);
    expect(camoActive(ctx, onRoad)).toBe(false);
    expect(camoHidden(ctx, onGrass)).toBe(true);
    expect(effectiveStealth(ctx, onGrass)).toBe(0.85);
    const a = ambusher(sim, 'player', 3.5, 5.5);
    const b = ambusher(sim, 'player', 3.5, 9.5);
    expect(effectiveStealth(ctx, a)).toBe(0);
    expect(camoActive(ctx, a)).toBe(false);
    expect(effectiveStealth(ctx, b)).toBe(0.85);
    expect(camoActive(ctx, b)).toBe(true);
  });

  it('structures: rules.construction.camoRevealRange × camoRevealMul of the centre tile (forest 0.4, sand 1.6)', () => {
    const sim = new Simulation(world((w) => { w.rules!.construction = { camoRevealRange: 3 }; }));
    const ctx = ctxOf(sim);
    const forest = placeStructure(ctx, 'player', 'nest', 5, 2, true);   // centre (5.5, 2.5): forest, r = 1.2
    const sand = placeStructure(ctx, 'player', 'nest', 10, 1, true);    // centre (10.5, 1.5): sand, r = 4.8
    const grass = placeStructure(ctx, 'player', 'nest', 2, 9, true);    // grass, r = 3
    unit(sim, 'enemy', 'sniper', 7.5, 2.5);   // 2 from the forest nest
    unit(sim, 'enemy', 'sniper', 14.5, 1.5);  // 4 from the sand nest
    unit(sim, 'enemy', 'sniper', 4.5, 9.5);   // 2 from the grass nest
    sim.step();
    expect(forest.revealed).toBeUndefined();
    expect(sand.revealed).toBeGreaterThan(0);
    expect(grass.revealed).toBeGreaterThan(0);
    // closer in the forest: revealed
    unit(sim, 'enemy', 'sniper', 6.5, 2.5);
    sim.step();
    expect(forest.revealed).toBeGreaterThan(0);
  });

  it('rules.orders.camoRevealRange: an enemy unit nearby reveals a dug-in camouflaged unit (default 0: not)', () => {
    for (const range of [0, 3]) {
      const sim = new Simulation(world((w) => { w.rules!.orders = { camoRevealRange: range }; }));
      const a = ambusher(sim, 'player', 3.5, 9.5);
      unit(sim, 'enemy', 'sniper', 5.5, 9.5); // 2 tiles away, sees 6 tiles but detectionAccuracy 0
      const forest = ambusher(sim, 'player', 5.5, 2.5); // ×0.4 → 1.2: the enemy 2 tiles off doesn't reveal it
      unit(sim, 'enemy', 'sniper', 7.5, 2.5);
      sim.step();
      const ctx = ctxOf(sim);
      if (range === 0) {
        expect(a.revealed).toBeUndefined();
        expect(effectiveStealth(ctx, a)).toBe(0.85);
      } else {
        expect(a.revealed).toBeGreaterThan(0);
        expect(effectiveStealth(ctx, a)).toBe(0);
        expect(camoActive(ctx, a)).toBe(false);
      }
      expect(forest.revealed).toBeUndefined();
      expect(effectiveStealth(ctx, forest)).toBe(0.85);
    }
  });

  it('camoDenyRadius: no camouflage near a completed enemy structure (not a site, plan or terrain work)', () => {
    const mk = (deny: number) => {
      const sim = new Simulation(world((w) => { w.rules!.construction = { camoDenyRadius: deny }; }));
      const ctx = ctxOf(sim);
      const nest = placeStructure(ctx, 'player', 'nest', 3, 8, true); // centre (3.5, 8.5)
      const amb = ambusher(sim, "player", 3.5, 11.5);
      return { sim, ctx, nest, amb };
    };
    // a completed enemy tower 2.5 tiles from the nest, 3.2 from the ambusher
    const off = mk(0);
    placeStructure(off.ctx, 'enemy', 'mg', 6, 8, true);
    expect(camoHidden(off.ctx, off.nest)).toBe(true);

    const on = mk(3);
    const mg = placeStructure(on.ctx, 'enemy', 'mg', 6, 8, true);
    expect(camoHidden(on.ctx, on.nest)).toBe(false);
    expect(effectiveStealth(on.ctx, on.nest)).toBe(0);
    expect(camoActive(on.ctx, on.amb)).toBe(true); // 3.5 > 3
    expect(effectiveStealth(on.ctx, on.amb)).toBe(0.85);
    const mg2 = placeStructure(on.ctx, 'enemy', 'mg', 4, 11, true); // 0.5 from the ambusher
    expect(camoActive(on.ctx, on.amb)).toBe(false);
    expect(effectiveStealth(on.ctx, on.amb)).toBe(0);
    // own structures don't deny
    void mg; void mg2;
    const own = mk(3);
    placeStructure(own.ctx, 'player', 'mg', 6, 8, true);
    expect(camoHidden(own.ctx, own.nest)).toBe(true);
    // under construction, a plan, a terrain work site: no denial
    const site = mk(3);
    placeStructure(site.ctx, 'enemy', 'mg', 6, 8, false);
    placeStructure(site.ctx, 'enemy', 'mg', 4, 7, false, true);
    placeStructure(site.ctx, 'enemy', 'roadworks', 3, 9, false);
    expect(camoHidden(site.ctx, site.nest)).toBe(true);
    expect(camoActive(site.ctx, site.amb)).toBe(true);
  });
});

// ---------------------------------------------------------------- 2. terrain works

describe('16a.2 terrain works', () => {
  it('validate: kind terrain needs terrainWork, refs must exist, cannot be pre-placed', () => {
    expect(validateWorld(input()).errors).toEqual([]);
    const a = input((w) => { delete (w.buildings.find((b) => b.id === 'roadworks') as { terrainWork?: unknown }).terrainWork; });
    expect(validateWorld(a).errors.some((e) => e.includes('terrainWork') && e.includes("required for kind 'terrain'"))).toBe(true);
    const b = input((w) => { w.buildings.find((x) => x.id === 'roadworks')!.terrainWork = { to: 'lava', from: ['grass', 'mud'] }; });
    const errs = validateWorld(b).errors;
    expect(errs.some((e) => e.endsWith("terrainWork.to: unknown terrain type 'lava'"))).toBe(true);
    expect(errs.some((e) => e.endsWith("terrainWork.from[1]: unknown terrain type 'mud'"))).toBe(true);
    const c = input((w) => { w.map.structures!.push({ defId: 'roadworks', side: 'player', x: 3, y: 8 }); });
    expect(validateWorld(c).errors.some((e) => e.startsWith('map.structures[2].defId'))).toBe(true);
  });

  it('placement: every tile in `from` (buildable ignored), not over structures / other works, build zones apply', () => {
    const sim = new Simulation(world());
    build(sim, 'roadworks', 3, 8);        // grass
    build(sim, 'roadworks', 5, 2);        // forest (not buildable): fine for a work
    build(sim, 'roadworks', 10, 1);       // sand: not in from
    build(sim, 'clearing', 7, 3);         // half forest, half grass
    build(sim, 'roadworks', 0, 0);        // HQ
    // 18a: specific reasons
    expect(rejected(sim.step())).toEqual(['terrain not buildable', 'terrain not buildable', 'occupied']);
    const work = byDef(sim, 'roadworks').find((e) => e.tile!.x === 3)!;
    expect(work.buildRemaining).toBeGreaterThan(0);
    build(sim, 'roadworks', 3, 8);        // another work on it
    build(sim, 'nest', 3, 8);             // a structure on it
    build(sim, 'nest', 3, 8, 'enemy');    // the site is visible: the enemy can't build there either
    expect(rejected(sim.step())).toEqual(['occupied', 'occupied', 'occupied']);
    build(sim, 'nest', 9, 9);
    sim.step();
    build(sim, 'roadworks', 9, 9);        // a work on a structure
    expect(rejected(sim.step())).toEqual(['occupied']);
    // build zones
    const z = new Simulation(world((w) => { w.map.buildZones = [{ side: 'player', rect: { x: 0, y: 0, w: 8, h: 12 } }]; }));
    build(z, 'roadworks', 3, 8);
    build(z, 'roadworks', 9, 8);
    expect(rejected(z.step())).toEqual(['outside build zone']);
  });

  it('does not block movement; plans count against maxTerrainPlans, not maxPlans', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.construction = { plans: { enabled: true, maxPlans: 1 }, maxTerrainPlans: 2, crews: { enabled: true } };
    }));
    build(sim, 'roadworks', 3, 8);
    build(sim, 'roadworks', 3, 9);
    build(sim, 'nest', 9, 9);
    expect(rejected(sim.step())).toEqual([]);
    build(sim, 'roadworks', 3, 10);
    build(sim, 'nest', 9, 10);
    expect(rejected(sim.step())).toEqual(['too many plans (max 2)', 'too many plans (max 1)']);
    const ctx = ctxOf(sim);
    expect(planCount(ctx, 'player')).toBe(1);
    expect(planCount(ctx, 'player', true)).toBe(2);
    // a started site (plans off) is not in the grid either
    const s2 = new Simulation(world());
    build(s2, 'clearing', 4, 1);
    s2.step();
    const site = byDef(s2, 'clearing')[0];
    expect(site.planned).toBeUndefined();
    expect(s2.grid.occupancy[1 * W + 4]).toBe(0);
    expect(groundCost(s2.grid, s2.defs, 4.5, 1.5)).toBe(2);
    const g = unit(s2, 'player', 'grunt', 2.5, 1.5);
    s2.enqueue({ type: 'orderUnits', side: 'player', ids: [g.id], order: { type: 'move', x: 6.5, y: 1.5, attack: false } });
    s2.run(4);
    expect(g.x).toBeCloseTo(6.5, 3);
  });

  it('completion: the entity vanishes, tiles change, terrainEdits recorded, grid.version bumped, crew goes free (no guards)', () => {
    const sim = new Simulation(world((w) => {
      w.rules!.construction = { crews: { enabled: true, guardAfter: true }, guardKeepBuilders: 0 };
    }));
    const s1 = unit(sim, 'player', 'sapper', 3.5, 3.5);
    const s2 = unit(sim, 'player', 'sapper', 3.5, 0.5);
    build(sim, 'clearing', 4, 1);
    sim.step();
    const site = byDef(sim, 'clearing')[0];
    const money = sim.state.sides.player.money;
    const v0 = sim.grid.version;
    const terrain0 = sim.grid.terrain;
    let ev: GameEvent[] = [];
    for (let i = 0; i < 200 && sim.state.entities[site.id]; i++) ev = sim.step();
    expect(sim.state.entities[site.id]).toBeUndefined();
    expect(ofType(ev, 'built').map((b) => b.entityId)).toContain(site.id);
    expect(ofType(ev, 'destroyed')).toEqual([]);
    for (const [x, y] of [[4, 1], [5, 1], [4, 2], [5, 2]]) expect(tid(sim, x, y)).toBe('grass');
    expect(tid(sim, 6, 1)).toBe('forest');
    expect(sim.state.terrainEdits).toEqual({ [1 * W + 4]: 'grass', [1 * W + 5]: 'grass', [2 * W + 4]: 'grass', [2 * W + 5]: 'grass' });
    expect(sim.grid.version).toBeGreaterThan(v0);
    expect(sim.grid.terrain).not.toBe(terrain0); // replaced, so identity-keyed caches see it
    expect(sim.state.sides.player.money).toBe(money);
    for (const s of [s1, s2]) {
      expect(s.guardOf).toBeUndefined();
      expect(s.buildingAt).toBeUndefined();
      expect(s.order?.type).toBe('hold');
    }
  });

  it('a breach through rock opens a route; saves keep the edit (load / fromState), a new game does not', () => {
    const mk = () => new Simulation(world((w) => { w.rules!.construction = { crews: { enabled: true } }; }));
    const sim = mk();
    const g = unit(sim, 'player', 'grunt', 14.5, 8.5);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [g.id], order: { type: 'move', x: 18.5, y: 8.5, attack: false } });
    sim.run(2);
    expect(g.x).toBeLessThan(16);
    unit(sim, 'player', 'sapper', 15.5, 9.5);
    build(sim, 'breach', 16, 8);
    sim.run(4);
    expect(tid(sim, 16, 8)).toBe('grass');
    // the stuck grunt retries its route and gets through
    sim.run(6);
    expect(g.x).toBeCloseTo(18.5, 3);

    const saved: GameState = JSON.parse(JSON.stringify(sim.state));
    const loaded = Simulation.fromState(sim.world, saved);
    expect(tid(loaded, 16, 8)).toBe('grass');
    expect(groundCost(loaded.grid, loaded.defs, 16.5, 8.5)).toBe(1);
    const other = mk();
    other.loadState(saved);
    expect(tid(other, 16, 8)).toBe('grass');
    for (let i = 0; i < 40; i++) { sim.step(); loaded.step(); }
    expect(stateHash(loaded.state)).toBe(stateHash(sim.state));
    expect(tid(new Simulation(sim.world), 16, 8)).toBe('rock');
    // loading a state without edits restores the plain map
    other.loadState(new Simulation(sim.world).state);
    expect(tid(other, 16, 8)).toBe('rock');
  });

  it('a site is not picked by automatic fire (an attack order may still name it); never camouflaged; no guards', () => {
    const sim = new Simulation(world((w) => {
      w.buildings.find((b) => b.id === 'roadworks')!.camouflage = true;
      w.rules!.construction = { crews: { enabled: true } }; // no builders: it stays a site
    }));
    build(sim, 'roadworks', 3, 8);
    sim.step();
    const site = byDef(sim, 'roadworks')[0];
    const ctx = ctxOf(sim);
    expect(camoHidden(ctx, site)).toBe(false);
    const g = unit(sim, 'enemy', 'grunt', 5.5, 8.5);
    const ev = sim.run(3);
    expect(sim.state.entities[site.id]).toBe(site);
    expect(ofType(ev, 'damage').filter((d) => d.entityId === site.id)).toEqual([]);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [unit(sim, 'player', 'grunt', 1.5, 8.5).id], order: { type: 'guard', targetId: site.id } });
    expect(rejected(sim.step())).toEqual(['invalid guard target']);
    sim.enqueue({ type: 'orderUnits', side: 'enemy', ids: [g.id], order: { type: 'attack', targetId: site.id } });
    const ev2 = sim.run(3);
    expect(ofType(ev2, 'damage').some((d) => d.entityId === site.id)).toBe(true);
  });
});

// ---------------------------------------------------------------- 3. artillery

const AW = 40, AH = 15;
function artWorld(mod: (w: WorldInput) => void = () => {}) {
  const w = tinyWorldInput();
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
  w.map.width = AW; w.map.height = AH;
  w.map.rows = Array.from({ length: AH }, () => '.'.repeat(AW));
  w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 7.5 }, { id: 'e1', side: 'enemy', x: AW - 0.5, y: 7.5 }];
  w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: AW - 2, y: AH - 2 }];
  w.map.buildZones = [];
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 50, splashRadius: 3 });
  w.weapons.push({
    id: 'howitzer', name: 'Howitzer', range: 15, minRange: 4, reloadTime: 0.5, projectileSpeed: 0, accuracy: 0.5,
    ammoTypes: ['shell'], targets: ['ground'], fireArc: 360, indirect: true, scatter: 1, friendlyFire: true,
  });
  w.units.push(
    { id: 'arty', name: 'Arty', cost: 400, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['howitzer'],
      infiniteAmmo: true, movement: 'ground', speed: 1 },
    { id: 'scout', name: 'Scout', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 8, weapons: [], movement: 'ground', speed: 2 },
    { id: 'dummy', name: 'Dummy', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 0, weapons: [],
      movement: 'ground', speed: 2, entrenchedDamageTaken: 1 },
  );
  w.towers.push({ id: 'post', name: 'Post', cost: 50, hp: 100000, armorClass: 'light', detectionRange: 0, weapons: [] });
  mod(w);
  return WorldSchema.parse(w);
}
const lost = (e: Entity, max = 100000) => max - e.hp;

describe('16a.3 artillery: friendlyDugInMul, autoTargetClearance', () => {
  it('friendly fire on own dug-in units and own structures × friendlyDugInMul (others unchanged)', () => {
    const run = (mul: number) => {
      const sim = new Simulation(artWorld((w) => { w.rules!.artillery = { friendlyDugInMul: mul }; }), 7);
      const a = unit(sim, 'player', 'arty', 2.5, 7.5);
      const scout = unit(sim, 'player', 'scout', 12.5, 9.5);
      const dug = spawnUnit(ctxOf(sim), 'player', 'dummy', { x: 12.5, y: 7.5 });
      dug.order = { type: 'entrench', x: 12.5, y: 7.5, dug: true, digLeft: 0 };
      dug.state = 'entrenched';
      const open = unit(sim, 'player', 'dummy', 12.5, 6.5);
      const post = placeStructure(ctxOf(sim), 'player', 'post', 13, 8, true);
      sim.enqueue({ type: 'orderUnits', side: 'player', ids: [a.id], order: { type: 'bombard', x: 12.5, y: 7.5 } });
      sim.run(4);
      return { dug: lost(dug), open: lost(open), post: lost(post), scout: lost(scout) };
    };
    const full = run(1), quarter = run(0.25);
    expect(full.dug).toBeGreaterThan(0);
    expect(full.post).toBeGreaterThan(0);
    expect(quarter.dug).toBeCloseTo(full.dug * 0.25, 6);
    expect(quarter.post).toBeCloseTo(full.post * 0.25, 6);
    expect(quarter.open).toBe(full.open);
    expect(quarter.scout).toBe(full.scout);
  });

  it('automatic / watch targets with an own entity within the clearance are skipped; bombard ignores it', () => {
    const mk = (clear: number) => {
      const sim = new Simulation(artWorld((w) => { w.rules!.artillery = { autoTargetClearance: clear }; }));
      const a = unit(sim, 'player', 'arty', 2.5, 7.5);
      unit(sim, 'enemy', 'dummy', 12.5, 7.5);
      unit(sim, 'player', 'scout', 12.5, 10.5); // 3 tiles from the target, sees it
      return { sim, a };
    };
    const shots = (ev: GameEvent[], id: number) => ofType(ev, 'shot').filter((s) => s.sourceId === id).length;
    const near = mk(4);
    expect(shots(near.sim.run(3), near.a.id)).toBe(0);
    const far = mk(2);
    expect(shots(far.sim.run(3), far.a.id)).toBeGreaterThan(0);
    const off = mk(0);
    expect(shots(off.sim.run(3), off.a.id)).toBeGreaterThan(0);
    // watch zone: skipped too
    const w = mk(4);
    w.sim.enqueue({ type: 'orderUnits', side: 'player', ids: [w.a.id], order: { type: 'watch', x: 12.5, y: 7.5, radius: 2 } });
    expect(shots(w.sim.run(3), w.a.id)).toBe(0);
    // explicit bombard: fires anyway
    const b = mk(4);
    b.sim.enqueue({ type: 'orderUnits', side: 'player', ids: [b.a.id], order: { type: 'bombard', x: 12.5, y: 7.5 } });
    expect(shots(b.sim.run(3), b.a.id)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- 4. guardMaxNonCombat

describe('16a.4 guardMaxNonCombat', () => {
  const guardsOf = (sim: Simulation, id: number) => Object.values(sim.state.entities).filter((e) => e.guardOf === id).length;
  const finish = (gm: number | undefined, defId: string) => {
    const sim = new Simulation(world((w) => {
      w.rules!.construction = { crews: { enabled: true, guardAfter: true }, guardKeepBuilders: 0,
        ...(gm !== undefined ? { guardMaxNonCombat: gm } : {}) };
      w.towers.find((t) => t.id === 'mg')!.crew = 3;
    }));
    for (const y of [7.5, 8.5, 9.5]) unit(sim, 'player', 'sapper', 2.5, y);
    build(sim, defId, 4, 8);
    sim.step();
    const site = byDef(sim, defId)[0];
    for (let i = 0; i < 300 && site.buildRemaining > 0; i++) sim.step();
    expect(site.buildRemaining).toBe(0);
    return guardsOf(sim, site.id);
  };
  it('a structure without weapons gets at most guardMaxNonCombat builder-guards; armed ones as before', () => {
    expect(finish(undefined, 'store')).toBe(3);
    expect(finish(1, 'store')).toBe(1);
    expect(finish(0, 'store')).toBe(0);
    expect(finish(1, 'mg')).toBe(3);
  });
});

// ---------------------------------------------------------------- 5. constructionTrucks

describe('16a.5 logistics.constructionTrucks', () => {
  const mk = (n: number) => {
    const sim = new Simulation(world((w) => {
      w.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0 });
      w.units.push({ id: 'truck', name: 'Truck', cost: 20, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', speed: 4, behavior: 'supply', cargo: 100 });
      w.buildings.push({ id: 'fac', name: 'Factory', kind: 'factory', cost: 100, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, produces: ['bullet', 'mats'], productionRate: 0, storage: 1000, truckUnit: 'truck', truckCount: 1 });
      w.buildings.find((b) => b.id === 'store')!.materials = 100;
      w.map.structures!.push({ defId: 'fac', side: 'player', x: 2, y: 7 });
      w.rules!.construction = { materials: true, materialsAmmoType: 'mats' };
      w.rules!.logistics = { constructionTrucks: n, topUpStructures: false };
    }));
    const ctx = ctxOf(sim);
    const fac = byDef(sim, 'fac')[0];
    fac.ammo = { bullet: 100 };
    const mg = placeStructure(ctx, 'player', 'mg', 7, 8, true);
    mg.ammo = {};
    build(sim, 'store', 9, 10);
    sim.step();
    const site = byDef(sim, 'store')[0];
    return { sim, fac, mg, site, truck: () => byDef(sim, 'truck')[0] };
  };

  it('off: the truck takes the ammo job while the site waits for materials nobody has', () => {
    const t = mk(0);
    t.sim.run(1);
    expect(t.truck().deliverToId).toBe(t.mg.id);
  });

  it('on: the reserved truck waits for construction materials, then serves the site first', () => {
    const t = mk(1);
    t.sim.run(1);
    expect(t.truck().deliverToId ?? null).toBe(null);
    expect(t.truck().state).toBe('idle');
    t.fac.ammo.mats = 100;
    t.sim.run(1);
    expect(t.truck().deliverToId).toBe(t.site.id);
    // once the site has all it needs, the truck goes back to ordinary work
    for (let i = 0; i < 400 && (t.site.materials ?? 0) < 100 && t.site.buildRemaining > 0; i++) t.sim.step();
    t.sim.run(8);
    expect(t.site.buildRemaining).toBe(0);
    expect(Object.keys(t.mg.ammo).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- 6. building rally points

describe('16a.6 building rally points', () => {
  const rallyWorld = (mod: (w: WorldInput) => void = () => {}) => world((w) => {
    w.buildings.push({ id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 100, hp: 300, armorClass: 'light',
      detectionRange: 0, w: 2, h: 2, buildTime: 5 });
    w.units.push({ id: 'trooper', name: 'Trooper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
      infiniteAmmo: true, movement: 'ground', speed: 2, requiresBuilding: 'barracks', produceTime: 1 });
    w.map.structures!.push({ defId: 'barracks', side: 'player', x: 2, y: 8 });
    mod(w);
  });
  const set = (sim: Simulation, entityId: number, point: { x: number; y: number } | null, side: Side = 'player') =>
    sim.enqueue({ type: 'setBuildingRally', side, entityId, point } as Command);
  const troopers = (sim: Simulation) => byDef(sim, 'trooper');

  it('setBuildingRally: own completed barracks / airfield only, point in the map; null clears', () => {
    const sim = new Simulation(rallyWorld());
    const b = byDef(sim, 'barracks')[0];
    const hq = byDef(sim, 'hq')[0];
    set(sim, b.id, { x: 10, y: 3 }, 'enemy');
    set(sim, hq.id, { x: 10, y: 3 });
    set(sim, b.id, { x: 30, y: 3 });
    // (the two sides' commands apply in a per-tick coin order)
    expect(rejected(sim.step()).sort()).toEqual(['invalid launch building', 'not your entity', 'point is outside the map']);
    build(sim, 'barracks', 6, 8);
    sim.step();
    set(sim, byDef(sim, 'barracks').find((e) => e.id !== b.id)!.id, { x: 10, y: 3 });
    set(sim, b.id, { x: 10.5, y: 3.5 });
    expect(rejected(sim.step())).toEqual([]); // 19a: a site takes a rally point too
    expect(byDef(sim, 'barracks').find((e) => e.id !== b.id)!.rallyPoint).toEqual({ x: 10, y: 3 });
    expect(b.rallyPoint).toEqual({ x: 10.5, y: 3.5 });
    set(sim, b.id, null);
    sim.step();
    expect(b.rallyPoint).toBeUndefined();
  });

  it('launched units (instant spawn and timed production) move to the point; hold / guard requests win; save keeps it', () => {
    const sim = new Simulation(rallyWorld());
    const b = byDef(sim, 'barracks')[0];
    set(sim, b.id, { x: 10.5, y: 3.5 });
    sim.step();
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id, hold: true });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id, guardId: b.id });
    sim.step();
    const [t1, t2, t3] = troopers(sim);
    expect(t1.order).toEqual({ type: 'move', x: 10.5, y: 3.5, attack: true, arrived: false, rally: true });
    expect(t2.order?.type).toBe('hold');
    expect(t3.order).toBeUndefined();
    expect(t3.guardOf).toBe(b.id);
    sim.run(8);
    expect(Math.hypot(t1.x - 10.5, t1.y - 3.5)).toBeLessThan(1e-3);
    expect(t1.order).toMatchObject({ type: 'move', arrived: true });

    const saved: GameState = JSON.parse(JSON.stringify(sim.state));
    const loaded = Simulation.fromState(sim.world, saved);
    expect(loaded.state.entities[b.id].rallyPoint).toEqual({ x: 10.5, y: 3.5 });

    const prod = new Simulation(rallyWorld((w) => { w.rules!.production = { enabled: true }; }));
    const pb = byDef(prod, 'barracks')[0];
    set(prod, pb.id, { x: 12.5, y: 9.5 });
    prod.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: pb.id });
    prod.run(1.5);
    expect(troopers(prod)[0].order).toMatchObject({ type: 'move', x: 12.5, y: 9.5 });
  });

  it('takes precedence over the side rally point (rules.squads); without it the squad rally applies', () => {
    const sim = new Simulation(rallyWorld((w) => { w.rules!.squads = { enabled: true }; }));
    const b = byDef(sim, 'barracks')[0];
    sim.enqueue({ type: 'setRally', side: 'player', point: { x: 6.5, y: 10.5 } });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id });
    sim.step();
    expect(troopers(sim)[0].state).toBe('holding');
    set(sim, b.id, { x: 10.5, y: 3.5 });
    sim.step();
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'trooper', fromId: b.id });
    sim.step();
    const t = troopers(sim)[1];
    expect(t.state).not.toBe('holding');
    expect(t.order).toMatchObject({ type: 'move', x: 10.5, y: 3.5 });
  });
});

// ---------------------------------------------------------------- 7. retreat ended by an en-route refill

describe('16a.7 retreat: a unit refilled on the way stops retreating', () => {
  it('state / retreatReason are cleared (rearmed) once the trigger is gone and it is ready', () => {
    const sim = new Simulation(world((w) => {
      w.units.push({ id: 'rifleman', name: 'Rifleman', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4,
        weapons: ['rifle'], ammoCapacity: 20, retreatAmmo: 0.3, movement: 'ground', speed: 0.5 });
      w.buildings.push({ id: 'dep', name: 'Depot', kind: 'depot', cost: 100, hp: 300, armorClass: 'light', detectionRange: 0,
        w: 1, h: 1, storage: 100 });
      w.map.structures!.push({ defId: 'dep', side: 'player', x: 1, y: 10 });
    }));
    const u = unit(sim, 'player', 'rifleman', 12.5, 9.5);
    u.ammo = { bullet: 2 };
    sim.step();
    expect(u.state).toBe('retreating');
    expect(u.retreatReason).toBe('ammo');
    sim.run(1);
    expect(u.state).toBe('retreating');
    u.ammo = { bullet: 20 }; // a truck filled it on the way
    const ev = sim.step();
    expect(u.state).not.toBe('retreating');
    expect(u.retreatReason).toBeUndefined();
    expect(u.rearmAtId).toBeUndefined();
    expect(ofType(ev, 'rearmed').map((r) => r.entityId)).toEqual([u.id]);
    // half full (above the trigger, below resumeFraction 0.9): keeps going to the base
    const u2 = unit(sim, 'player', 'rifleman', 12.5, 10.5);
    u2.ammo = { bullet: 2 };
    sim.step();
    expect(u2.state).toBe('retreating');
    u2.ammo = { bullet: 10 };
    sim.step();
    expect(u2.state).toBe('retreating');
  });
});

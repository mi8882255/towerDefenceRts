/**
 * Phase 14a.1 / 14a.4 / 14a.5: construction plans (rules.construction.plans), guardKeepBuilders, production at a
 * launch building still under construction, trucks bought at a factory.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { computeVisibility } from '../src/core/visibility';
import { groundCost } from '../src/core/grid';
import { planWaits } from '../src/core/construction';
import { buildAiView } from '../src/ai/view';
import { hiddenFromViewer } from '../src/ui/site';
import { isKnownReason, localizeReason } from '../src/i18n/reasons';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

type Opts = { plans?: boolean; crews?: boolean; materials?: boolean; maxPlans?: number; zones?: boolean };

/** Tiny world: 'bunker' tower (1×1, buildTime 10, crew 1), sappers (build), a materials factory with a truck. */
function world(o: Opts = {}, mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0 });
    w.towers.push({ id: 'bunker', name: 'Bunker', cost: 100, hp: 200, armorClass: 'light', detectionRange: 5,
      weapons: ['rifle'], ammoCapacity: 50, buildTime: 10, crew: 1, materials: o.materials ? 100 : 0 });
    w.units.push(
      { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['build'] },
      { id: 'grunt', name: 'Grunt', cost: 10, hp: 50, armorClass: 'light', detectionRange: 6, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 2 },
      { id: 'truck', name: 'Truck', cost: 20, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'road', speed: 4, behavior: 'supply', cargo: 100 },
    );
    w.buildings.push({ id: 'fac', name: 'Factory', kind: 'factory', cost: 100, hp: 300, armorClass: 'light', detectionRange: 0,
      w: 2, h: 2, produces: ['mats'], productionRate: 0, storage: 1000, truckUnit: 'truck', truckCount: o.materials ? 1 : 0 });
    if (o.materials) w.map.structures!.push({ defId: 'fac', side: 'player', x: 2, y: 6 });
    w.rules!.startMoney = { player: 1000, enemy: 1000 };
    w.rules!.construction = {
      plans: { enabled: o.plans ?? true, maxPlans: o.maxPlans ?? 4 },
      crews: { enabled: o.crews ?? true },
      ...(o.materials ? { materials: true, materialsAmmoType: 'mats' } : {}),
    };
    if (o.zones === false) w.map.buildZones = [];
    mod(w);
  });
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const build = (sim: Simulation, x: number, y: number, side: 'player' | 'enemy' = 'player', defId = 'bunker') =>
  sim.enqueue({ type: 'build', side, defId, x, y });
const byDef = (sim: Simulation, defId: string, side = 'player'): Entity[] =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);
const occ = (sim: Simulation, x: number, y: number) => sim.grid.occupancy[y * sim.grid.width + x];

/** A plan of the player at tile (3, 8); returns it after the build tick. */
function planAt(sim: Simulation, x = 3, y = 8): Entity {
  build(sim, x, y);
  expect(rejected(sim.step())).toEqual([]);
  return byDef(sim, 'bunker').find((e) => e.tile!.x === x && e.tile!.y === y)!;
}

describe('plans: a plan is only a mark', () => {
  it('build makes a plan: money charged, hp 0, not in the grid, waits for a builder', () => {
    const sim = new Simulation(world());
    const p = planAt(sim);
    expect(sim.state.sides.player.money).toBe(900);
    expect(p.planned).toBe(true);
    expect(p.hp).toBe(0);
    expect(p.buildRemaining).toBe(10);
    expect(occ(sim, 3, 8)).toBe(0);
    expect(groundCost(sim.grid, sim.defs, 3, 8)).not.toBeNull();
    sim.run(5);
    expect(p.planned).toBe(true);
    expect(planWaits(ctxOf(sim), p)).toEqual(['builder']);
  });

  it('invisible to the enemy: combat, fog (off and vision), AiView, UI hidden; visible to its own side', () => {
    const sim = new Simulation(world({}, (w) => { w.rules!.fog = 'vision'; }));
    const p = planAt(sim, 5, 4);
    // an enemy gunner right next to it and an enemy tower in range
    const g = spawnUnit(ctxOf(sim), 'enemy', 'grunt', { x: 6.5, y: 4.5 });
    g.order = { type: 'hold', x: 6.5, y: 4.5 };
    placeStructure(ctxOf(sim), 'enemy', 'mg', 7, 3, true);
    const ev = sim.run(5);
    expect(sim.state.entities[p.id]).toBe(p);
    expect(ofType(ev, 'damage').some((d) => d.entityId === p.id)).toBe(false);
    expect(ofType(ev, 'shot').length).toBe(0);
    expect(g.weapons.every((w) => w.targetId !== p.id)).toBe(true);
    const ctx = ctxOf(sim);
    for (const fog of ['off', 'vision', 'territory'] as const) {
      expect(computeVisibility(sim, 'enemy', fog).entities.has(p.id)).toBe(false);
      expect(computeVisibility(sim, 'player', fog).entities.has(p.id)).toBe(true);
    }
    expect(hiddenFromViewer(ctx, 'enemy', p)).toBe(true);
    expect(hiddenFromViewer(ctx, 'player', p)).toBe(false);
    const ev2 = buildAiView(sim, 'enemy');
    expect(JSON.stringify(ev2.enemy)).not.toContain(`"id":${p.id},`);
    expect(JSON.stringify(ev2.enemy)).not.toContain('bunker');
    // without fog too
    const nofog = new Simulation(world());
    const q = planAt(nofog, 5, 4);
    spawnUnit(ctxOf(nofog), 'enemy', 'grunt', { x: 6.5, y: 4.5 }).order = { type: 'hold', x: 6.5, y: 4.5 };
    nofog.run(1);
    expect(JSON.stringify(buildAiView(nofog, 'enemy').enemy)).not.toContain('bunker');
    const mine = buildAiView(nofog, 'player').mine.structures.find((s) => s.id === q.id)!;
    expect(mine.plan).toEqual(['builder']);
    expect(mine.hp).toBeUndefined();
    // an attack order on it is refused like on a dead target
    nofog.enqueue({ type: 'orderUnits', side: 'enemy', ids: [byDef(nofog, 'grunt', 'enemy')[0].id], order: { type: 'attack', targetId: q.id } });
    expect(rejected(nofog.step())).toEqual(['invalid attack target']);
  });

  it('does not block movement: own units walk through it', () => {
    // a wall of plans across rows 6..9 at x = 5 (crews on, no builders: they stay plans)
    const s2 = new Simulation(world());
    for (const y of [6, 7, 8, 9]) build(s2, 5, y);
    s2.step();
    const plans = byDef(s2, 'bunker');
    expect(plans.length).toBe(4);
    const u = spawnUnit(ctxOf(s2), 'player', 'grunt', { x: 3.5, y: 7.5 });
    // 18a: (7, 7) is rock — a move there would snap to a passable tile; go next to it
    s2.enqueue({ type: 'orderUnits', side: 'player', ids: [u.id], order: { type: 'move', x: 8.5, y: 7.5, attack: false } });
    s2.run(4);
    expect(u.x).toBeCloseTo(8.5, 3);
    expect(u.y).toBeCloseTo(7.5, 3);
    expect(plans.every((p) => p.planned)).toBe(true);
  });

  it('reserves placement: own builds cannot overlap it; an enemy unaware of it may build there → the plan is refunded', () => {
    const sim = new Simulation(world({ zones: false }, (w) => {
      w.buildings.push({ id: 'big', name: 'Big', kind: 'depot', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0, w: 2, h: 2, buildTime: 5 });
    }));
    const p = planAt(sim, 5, 8);
    build(sim, 5, 8);
    build(sim, 4, 7, 'player', 'big');
    expect(rejected(sim.step())).toEqual(['occupied', 'occupied']); // 18a: specific reason
    expect(sim.state.sides.player.money).toBe(900);
    // enemy: plans on, so an enemy build is a plan too — it doesn't block the player plan; let it start (crew on site)
    build(sim, 5, 8, 'enemy');
    expect(rejected(sim.step())).toEqual([]);
    const ep = byDef(sim, 'bunker', 'enemy')[0];
    spawnUnit(ctxOf(sim), 'enemy', 'sapper', { x: 5.5, y: 6.6 });
    sim.run(2);
    expect(ep.planned).toBeUndefined();
    expect(occ(sim, 5, 8)).toBe(ep.id);
    expect(sim.state.entities[p.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(1000);
  });

  it('sell of a plan refunds everything (a built structure still gets sellRefund)', () => {
    const sim = new Simulation(world());
    const p = planAt(sim);
    sim.enqueue({ type: 'sell', side: 'player', entityId: p.id });
    expect(rejected(sim.step())).toEqual([]);
    expect(sim.state.entities[p.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(1000);
  });

  it('maxPlans: further builds are refused (queued ones wait for a free slot)', () => {
    const sim = new Simulation(world({ maxPlans: 2 }));
    build(sim, 2, 8); build(sim, 4, 8); build(sim, 6, 8);
    expect(rejected(sim.step())).toEqual(['too many plans (max 2)']);
    expect(sim.state.sides.player.money).toBe(800);
    sim.enqueue({ type: 'queue', side: 'player', cmd: { type: 'build', side: 'player', defId: 'bunker', x: 6, y: 8 } });
    sim.run(1);
    expect(sim.state.sides.player.queue?.length).toBe(1);
    // a builder arrives at the first plan → it starts → the queued build becomes a plan
    spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 2.5, y: 7.2 });
    sim.run(1);
    expect(sim.state.sides.player.queue).toBeUndefined();
    expect(byDef(sim, 'bunker').filter((e) => e.planned).length).toBe(2);
  });
});

describe('plans: start', () => {
  it('starts when a builder is at the site: constructionStarted, hp = hpStartFraction, grid blocked, then normal construction', () => {
    const sim = new Simulation(world());
    const p = planAt(sim);
    const s = spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 3.5, y: 1.5 });
    const ev: GameEvent[] = [];
    let startTick = -1;
    for (let i = 0; i < 200 && startTick < 0; i++) {
      const e = sim.step();
      ev.push(...e);
      if (ofType(e, 'constructionStarted').length) startTick = sim.state.tick;
    }
    expect(ofType(ev, 'constructionStarted')).toEqual([{ type: 'constructionStarted', entityId: p.id }]);
    expect(s.buildingAt).toBe(p.id);
    expect(p.planned).toBeUndefined();
    expect(p.hp).toBeCloseTo(20, 9); // 0.1 × 200
    expect(p.buildRemaining).toBe(10);
    expect(occ(sim, 3, 8)).toBe(p.id);
    sim.run(5);
    expect(p.buildRemaining).toBeCloseTo(5, 6);
    expect(p.hp).toBeCloseTo(20 + 0.5 * 180, 6);
    const done = sim.run(6);
    expect(ofType(done, 'built').map((b) => b.entityId)).toEqual([p.id]);
  });

  it('a unit in the footprint holds the start until it leaves; a builder on the spot steps out by itself', () => {
    const sim = new Simulation(world());
    const p = planAt(sim);
    const g = spawnUnit(ctxOf(sim), 'player', 'grunt', { x: 3.5, y: 8.5 });
    g.order = { type: 'hold', x: 3.5, y: 8.5 };
    spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 3.5, y: 7.2 });
    sim.run(3);
    expect(p.planned).toBe(true);
    expect(planWaits(ctxOf(sim), p)).toEqual(['units']);
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [g.id], order: { type: 'move', x: 6.5, y: 8.5, attack: false } });
    const ev = sim.run(3);
    expect(ofType(ev, 'constructionStarted').map((e) => e.entityId)).toEqual([p.id]);

    const sim2 = new Simulation(world());
    const p2 = planAt(sim2);
    const s2 = spawnUnit(ctxOf(sim2), 'player', 'sapper', { x: 3.5, y: 8.5 }); // standing on the plan
    const ev2 = sim2.run(3);
    expect(ofType(ev2, 'constructionStarted').map((e) => e.entityId)).toEqual([p2.id]);
    expect(Math.floor(s2.x) === 3 && Math.floor(s2.y) === 8).toBe(false);
  });

  it('crews off, materials off: the plan starts at once', () => {
    const sim = new Simulation(world({ crews: false }));
    build(sim, 3, 8);
    const ev = sim.step(); // construction runs after the commands: the plan starts in the same tick
    const p = byDef(sim, 'bunker')[0];
    expect(p.planned).toBeUndefined();
    expect(ofType(ev, 'constructionStarted').map((e) => e.entityId)).toEqual([p.id]);
    expect(p.buildRemaining).toBe(10);
    sim.run(10);
    expect(p.buildRemaining).toBe(0);
  });

  it('materials, crews off: waits for the first truckload, trucks deliver to the plan, then it is built', () => {
    const sim = new Simulation(world({ crews: false, materials: true }));
    sim.step();
    const fac = byDef(sim, 'fac')[0];
    fac.ammo = { mats: 50 };
    const p = planAt(sim, 5, 8);
    sim.run(0.5);
    expect(p.planned).toBe(true);
    expect(planWaits(ctxOf(sim), p)).toEqual(['materials']);
    const ev: GameEvent[] = [];
    for (let i = 0; i < 60 * 20 && !ev.some((e) => e.type === 'constructionStarted'); i++) ev.push(...sim.step());
    expect(ofType(ev, 'delivered').some((d) => d.toId === p.id)).toBe(true);
    expect(p.planned).toBeUndefined();
    fac.ammo.mats = 200;
    const done = sim.run(40);
    expect(ofType(done, 'built').map((e) => e.entityId)).toEqual([p.id]);
  });

  it('materials + crews: needs both a builder and materials', () => {
    const sim = new Simulation(world({ materials: true }));
    sim.step();
    const p = planAt(sim, 5, 8);
    spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 5.5, y: 7.2 });
    sim.run(2);
    expect(planWaits(ctxOf(sim), p)).toEqual(['materials']);
    p.materials = 10;
    const ev = sim.run(0.2);
    expect(ofType(ev, 'constructionStarted').map((e) => e.entityId)).toEqual([p.id]);
  });
});

describe('plans: rules off = old behavior', () => {
  it('build places a site at once (hp, grid, sellRefund), no plan and no constructionStarted', () => {
    const sim = new Simulation(world({ plans: false }));
    build(sim, 3, 8);
    const ev = sim.step();
    const t = byDef(sim, 'bunker')[0];
    expect(t.planned).toBeUndefined();
    expect(t.hp).toBeCloseTo(20, 9);
    expect(occ(sim, 3, 8)).toBe(t.id);
    expect(ofType(ev, 'constructionStarted')).toEqual([]);
    build(sim, 5, 8); build(sim, 6, 8); build(sim, 2, 8); build(sim, 7, 8); build(sim, 1, 8);
    expect(rejected(sim.step())).toEqual([]); // no maxPlans
    sim.enqueue({ type: 'sell', side: 'player', entityId: t.id });
    sim.step();
    expect(sim.state.sides.player.money).toBe(1000 - 600 + 50);
  });
});

describe('plans: saves and fairness', () => {
  it('save / load mid-plan continues exactly', () => {
    const sim = new Simulation(world({ materials: true }));
    sim.step();
    byDef(sim, 'fac')[0].ammo = { mats: 300 };
    build(sim, 5, 8);
    build(sim, 6, 9);
    spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 5.5, y: 1.5 });
    spawnUnit(ctxOf(sim), 'player', 'grunt', { x: 6.5, y: 9.5 });
    sim.run(1.5);
    expect(byDef(sim, 'bunker').every((p) => p.planned)).toBe(true);
    const saved = JSON.parse(JSON.stringify(sim.state)) as GameState;
    const copy = Simulation.fromState(sim.world, saved);
    expect(Array.from(copy.grid.occupancy)).toEqual(Array.from(sim.grid.occupancy));
    const a: GameEvent[] = [], b: GameEvent[] = [];
    for (let i = 0; i < 40 * 20; i++) { a.push(...sim.step()); b.push(...copy.step()); }
    expect(ofType(a, 'constructionStarted').length).toBeGreaterThan(0);
    expect(b).toEqual(a);
    expect(JSON.stringify(copy.state)).toBe(JSON.stringify(sim.state));
  });

  it('mirrored sides: plans start and finish on the same tick for both orders of creation', () => {
    for (const first of ['player', 'enemy'] as const) {
      const sim = new Simulation(world());
      const cmds: Command[] = [
        { type: 'build', side: 'player', defId: 'bunker', x: 3, y: 1 },
        { type: 'build', side: 'enemy', defId: 'bunker', x: 12, y: 8 },
      ];
      for (const c of first === 'player' ? cmds : cmds.reverse()) sim.enqueue(c);
      sim.step();
      const ctx = ctxOf(sim);
      const units = [
        () => spawnUnit(ctx, 'player', 'sapper', { x: 1.5, y: 1.5 }),
        () => spawnUnit(ctx, 'enemy', 'sapper', { x: 14.5, y: 8.5 }),
      ];
      for (const f of first === 'player' ? units : units.reverse()) f();
      const started = new Map<string, number>(), built = new Map<string, number>();
      for (let i = 0; i < 20 * 20; i++) {
        for (const e of sim.step()) {
          if (e.type === 'constructionStarted') started.set(sim.state.entities[e.entityId].side, sim.state.tick);
          if (e.type === 'built') built.set(sim.state.entities[e.entityId].side, sim.state.tick);
        }
      }
      expect(started.get('player')).toBeDefined();
      expect(started.get('player')).toBe(started.get('enemy'));
      expect(built.get('player')).toBeDefined();
      expect(built.get('player')).toBe(built.get('enemy'));
    }
  });
});

describe('guardKeepBuilders (14a.4)', () => {
  function crewOf3(keep: number | undefined) {
    const sim = new Simulation(world({ plans: false }, (w) => {
      w.towers.find((t) => t.id === 'bunker')!.crew = 3;
      w.rules!.guards = { maxPerStructure: 5 };
      if (keep !== undefined) (w.rules!.construction as { guardKeepBuilders?: number }).guardKeepBuilders = keep;
    }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'bunker', 3, 8, false);
    const crew = [0, 1, 2].map((i) => spawnUnit(ctx, 'player', 'sapper', { x: 2.5 + i, y: 9.5 }));
    sim.run(11);
    expect(site.buildRemaining).toBe(0);
    return { site, crew };
  }

  it('default 1: one builder of the crew stays free (the highest id), the rest guard', () => {
    const { site, crew } = crewOf3(undefined);
    expect(crew.map((c) => c.guardOf)).toEqual([site.id, site.id, undefined]);
    expect(crew[2].order?.type).toBe('hold');
  });

  it('0: everyone guards (old behavior); 3: nobody', () => {
    expect(crewOf3(0).crew.every((c) => c.guardOf !== undefined)).toBe(true);
    expect(crewOf3(3).crew.every((c) => c.guardOf === undefined && c.order?.type === 'hold')).toBe(true);
  });
});

describe('production at a launch site under construction (14a.5)', () => {
  function prodWorld(production = true, plans = false) {
    return world({ plans, crews: plans }, (w) => {
      w.units.push({ id: 'tank', name: 'Tank', cost: 50, hp: 100, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, produceTime: 5, requiresBuilding: 'barracks' });
      w.units.find((u) => u.id === 'truck')!.produceTime = 2;
      w.buildings.push({ id: 'barracks', name: 'Barracks', kind: 'barracks', cost: 100, hp: 200, armorClass: 'light',
        detectionRange: 0, w: 1, h: 1, buildTime: 4 });
      w.rules!.production = { enabled: production };
    });
  }

  it('the order waits in production until the building is finished, then counts down', () => {
    const sim = new Simulation(prodWorld());
    const b = placeStructure(ctxOf(sim), 'player', 'barracks', 3, 8, false);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', fromId: b.id, hold: true });
    expect(rejected(sim.step())).toEqual([]);
    expect(sim.state.sides.player.production?.[0].left).toBe(5);
    sim.run(3);
    expect(sim.state.sides.player.production?.[0].left).toBe(5); // not counting yet
    let built = -1, spawned = -1;
    for (let i = 0; i < 20 * 20 && spawned < 0; i++) {
      for (const e of sim.step()) {
        if (e.type === 'built') built = sim.state.tick;
        if (e.type === 'spawned' && sim.state.entities[e.entityId]?.defId === 'tank') spawned = sim.state.tick;
      }
    }
    expect(built).toBeGreaterThan(0);
    expect(spawned - built).toBe(5 * 20);
  });

  it('a planned launch building works too; selling it refunds the item', () => {
    const sim = new Simulation(prodWorld(true, true));
    sim.enqueue({ type: 'build', side: 'player', defId: 'barracks', x: 3, y: 8 });
    sim.step();
    const b = byDef(sim, 'barracks')[0];
    expect(b.planned).toBe(true);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', fromId: b.id });
    expect(rejected(sim.step())).toEqual([]);
    expect(sim.state.sides.player.money).toBe(850);
    sim.enqueue({ type: 'sell', side: 'player', entityId: b.id });
    sim.run(0.1);
    expect(sim.state.sides.player.production).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(1000);
  });

  it('production off (or no fromId): refused as before', () => {
    const sim = new Simulation(prodWorld(false));
    const b = placeStructure(ctxOf(sim), 'player', 'barracks', 3, 8, false);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank', fromId: b.id });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'tank' });
    expect(rejected(sim.step())).toEqual(['invalid launch building', 'requires Barracks']);
  });

  it('a truck bought with fromId of an own factory drives out of it and calls it home', () => {
    const sim = new Simulation(prodWorld(false));
    const f = placeStructure(ctxOf(sim), 'player', 'fac', 3, 7, true);
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'truck', fromId: f.id });
    expect(rejected(sim.step())).toEqual([]);
    const t = byDef(sim, 'truck')[0];
    expect(t.homeId).toBe(f.id);
    expect(Math.hypot(t.x - f.x, t.y - f.y)).toBeLessThan(3); // the road next to it, not the spawn point (0.5, 5.5)
    // not a factory → refused
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'truck', fromId: byDef(sim, 'hq')[0].id });
    expect(rejected(sim.step())).toEqual(['invalid launch building']);
    // timed: produced at the factory
    const sim2 = new Simulation(prodWorld(true));
    const f2 = placeStructure(ctxOf(sim2), 'player', 'fac', 3, 7, true);
    sim2.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'truck', fromId: f2.id });
    sim2.step();
    expect(sim2.state.sides.player.production?.[0]).toMatchObject({ unitId: 'truck', fromId: f2.id, site: String(f2.id) });
    sim2.run(2.1);
    const t2 = byDef(sim2, 'truck')[0];
    expect(t2.homeId).toBe(f2.id);
    expect(Math.hypot(t2.x - f2.x, t2.y - f2.y)).toBeLessThan(3);
  });
});

describe('i18n', () => {
  it('too many plans is translated', () => {
    expect(isKnownReason('too many plans')).toBe(true);
    for (const l of ['en', 'ru', 'uk'] as const) expect(localizeReason('too many plans', l)).not.toBe('too many plans');
  });
});

/**
 * Phase 13a: construction crews (rules.construction.crews) — progress by builders present, deterministic
 * recruit, the construct order, guardAfter, rules off = old behavior.
 */
import { describe, it, expect } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

type CrewRules = { enabled?: boolean; recruit?: boolean; guardAfter?: boolean };

function world(crews: CrewRules = { enabled: true }, mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.units.push(
      { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1, abilities: ['build'] },
      { id: 'grunt', name: 'Grunt', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'],
        infiniteAmmo: true, movement: 'ground', speed: 1 },
    );
    w.towers[0].buildTime = 10;
    w.towers[0].crew = 2;
    w.rules!.startMoney = { player: 1000, enemy: 1000 };
    w.rules!.construction = { crews };
    mod(w);
  });
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const order = (sim: Simulation, ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) =>
  sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: o });
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);

/** A tower site at tile (3, 8) (player zone) and `n` sappers standing next to it. */
function siteWith(n: number, crews: CrewRules = { enabled: true }) {
  const sim = new Simulation(world(crews));
  const ctx = ctxOf(sim);
  const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
  const crew: Entity[] = [];
  for (let i = 0; i < n; i++) crew.push(spawnUnit(ctx, 'player', 'sapper', { x: 3.5 + (i % 2), y: 9.5 }));
  return { sim, site, crew };
}

describe('crews: progress', () => {
  it('speed scales with builders present: min(n, crew) / crew of the base speed', () => {
    const one = siteWith(1), two = siteWith(2);
    one.sim.run(5);
    two.sim.run(5);
    expect(one.site.buildRemaining).toBeCloseTo(7.5, 6);
    expect(two.site.buildRemaining).toBeCloseTo(5, 6);
    expect(one.crew[0].buildingAt).toBe(one.site.id);
    expect(one.crew[0].state).toBe('building');
  });

  it('builders beyond the crew do not speed it up', () => {
    const two = siteWith(2), four = siteWith(4);
    two.sim.run(4);
    four.sim.run(4);
    expect(four.site.buildRemaining).toBeCloseTo(two.site.buildRemaining, 9);
    expect(four.crew.every((c) => c.buildingAt === four.site.id)).toBe(false); // recruit takes only `crew`
  });

  it('no builders = no progress, one engineer stall event', () => {
    const { sim, site } = siteWith(0);
    const ev = sim.run(5);
    expect(site.buildRemaining).toBe(10);
    expect(ofType(ev, 'constructionStalled')).toEqual([{ type: 'constructionStalled', entityId: site.id, reason: 'engineer' }]);
  });

  it('a builder walking to the site is not a stall; progress starts once it arrives', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const s = spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 0.5 });
    const ev = sim.run(3);
    expect(ofType(ev, 'constructionStalled')).toEqual([]);
    expect(s.buildingAt).toBe(site.id);
    expect(site.buildRemaining).toBe(10);
    sim.run(10);
    expect(s.state).toBe('building');
    expect(site.buildRemaining).toBeLessThan(10);
  });

  it('materials still gate progress with builders present', () => {
    const sim = new Simulation(world({ enabled: true }, (w) => {
      w.towers[0].materials = 100;
      w.rules!.construction = { crews: { enabled: true }, materials: true, materialsAmmoType: 'bullet' };
    }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 9.5 });
    spawnUnit(ctx, 'player', 'sapper', { x: 4.5, y: 9.5 });
    const ev = sim.run(2);
    expect(site.buildRemaining).toBe(10);
    expect(ofType(ev, 'constructionStalled').map((s) => s.reason)).toEqual(['materials']);
    site.materials = 50; // half the materials → half the build
    sim.run(20);
    expect(site.buildRemaining).toBeCloseTo(5, 6);
    site.materials = 50;
    const done = sim.run(10);
    expect(site.buildRemaining).toBe(0);
    expect(ofType(done, 'built').map((b) => b.entityId)).toEqual([site.id]);
  });
});

describe('crews: recruit', () => {
  it('sites (by id) take the nearest free builders up to their crew, deterministically', () => {
    const run = () => {
      const sim = new Simulation(world());
      const ctx = ctxOf(sim);
      const a = placeStructure(ctx, 'player', 'mg', 3, 8, false);
      const b = placeStructure(ctx, 'player', 'mg', 6, 1, false);
      const far = spawnUnit(ctx, 'player', 'sapper', { x: 7.5, y: 0.5 });   // nearest to b
      const n1 = spawnUnit(ctx, 'player', 'sapper', { x: 2.5, y: 9.5 });    // near a
      const n2 = spawnUnit(ctx, 'player', 'sapper', { x: 4.5, y: 9.5 });    // near a (same distance as n1)
      const n3 = spawnUnit(ctx, 'player', 'sapper', { x: 5.5, y: 8.5 });   // a bit farther from a
      const moving = spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 7.5 }); // nearest of all, but has a move order
      const grunt = spawnUnit(ctx, 'player', 'grunt', { x: 3.5, y: 9.5 });  // no build ability
      order(sim, [moving.id], { type: 'move', x: 1.5, y: 8.5, attack: false });
      sim.step();
      return { a, b, far, n1, n2, n3, moving, grunt };
    };
    const r = run();
    expect(r.n1.buildingAt).toBe(r.a.id);
    expect(r.n2.buildingAt).toBe(r.a.id);
    expect(r.far.buildingAt).toBe(r.b.id);
    expect(r.n3.buildingAt).toBe(r.b.id); // a is full; b takes the nearest remaining
    expect(r.moving.buildingAt).toBeUndefined();
    expect(r.grunt.buildingAt).toBeUndefined();
    const again = run();
    expect([again.n1, again.n2, again.n3, again.far].map((e) => e.buildingAt))
      .toEqual([r.n1, r.n2, r.n3, r.far].map((e) => e.buildingAt));
  });

  it('holding builders are free, guards are not; recruit off = nobody is sent', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    const guard = spawnUnit(ctx, 'player', 'sapper', { x: 2.5, y: 8.5 });
    order(sim, [guard.id], { type: 'guard', targetId: hq.id });
    const holder = spawnUnit(ctx, 'player', 'sapper', { x: 5.5, y: 9.5 });
    order(sim, [holder.id], { type: 'hold' });
    sim.step();
    expect(holder.order?.type).toBe('hold');
    const site = placeStructure(ctxOf(sim), 'player', 'mg', 3, 8, false);
    sim.step();
    // 18a: an explicit (player) hold keeps the builder out of recruiting; a game-issued (system) hold is free
    expect(holder.buildingAt).toBeUndefined();
    (holder.order as { system?: boolean }).system = true;
    sim.step();
    expect(guard.buildingAt).toBeUndefined();
    expect(guard.guardOf).toBe(hq.id);
    expect(holder.buildingAt).toBe(site.id);
    expect(holder.order).toBeUndefined();

    const off = siteWith(2, { enabled: true, recruit: false });
    off.sim.run(3);
    expect(off.crew.map((c) => c.buildingAt)).toEqual([undefined, undefined]);
    expect(off.site.buildRemaining).toBe(10);
  });
});

describe('crews: construct order', () => {
  it('ordered builders join the site (beyond the crew too), other orders take them off', () => {
    const sim = new Simulation(world({ enabled: true, recruit: false }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const s = [0, 1, 2].map((i) => spawnUnit(ctx, 'player', 'sapper', { x: 1.5 + i, y: 0.5 }));
    const grunt = spawnUnit(ctx, 'player', 'grunt', { x: 1.5, y: 1.5 });
    order(sim, s.map((e) => e.id), { type: 'hold' });
    sim.step();
    order(sim, [...s.map((e) => e.id), grunt.id], { type: 'construct', siteId: site.id });
    sim.step();
    expect(s.map((e) => e.buildingAt)).toEqual([site.id, site.id, site.id]);
    expect(s.every((e) => e.order === undefined)).toBe(true);
    expect(grunt.buildingAt).toBeUndefined();
    sim.run(12);
    expect(s.every((e) => e.state === 'building')).toBe(true);
    order(sim, [s[2].id], { type: 'hold' });
    sim.step();
    expect(s[2].buildingAt).toBeUndefined();
    expect(s[2].order?.type).toBe('hold');
  });

  it('rejections: crews off, not a site, no builders', () => {
    const sim = new Simulation(world({ enabled: true, recruit: false }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const done = placeStructure(ctx, 'player', 'mg', 5, 8, true);
    const enemySite = placeStructure(ctx, 'enemy', 'mg', 10, 8, false);
    const s = spawnUnit(ctx, 'player', 'sapper', { x: 1.5, y: 0.5 });
    const g = spawnUnit(ctx, 'player', 'grunt', { x: 1.5, y: 1.5 });
    order(sim, [s.id], { type: 'construct', siteId: done.id });
    order(sim, [s.id], { type: 'construct', siteId: enemySite.id });
    order(sim, [g.id], { type: 'construct', siteId: site.id });
    expect(rejected(sim.step())).toEqual(['invalid construction site', 'invalid construction site', 'cannot build']);

    const off = new Simulation(world({ enabled: false }));
    const octx = ctxOf(off);
    const osite = placeStructure(octx, 'player', 'mg', 3, 8, false);
    const os = spawnUnit(octx, 'player', 'sapper', { x: 1.5, y: 0.5 });
    order(off, [os.id], { type: 'construct', siteId: osite.id });
    expect(rejected(off.step())).toEqual(['crews are disabled']);
  });
});

describe('crews: completion', () => {
  it('guardAfter: builders become guards up to maxPerStructure, the rest hold where they stand', () => {
    const sim = new Simulation(world({ enabled: true }, (w) => { w.rules!.guards = { maxPerStructure: 1 }; }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const a = spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 9.5 });
    const b = spawnUnit(ctx, 'player', 'sapper', { x: 4.5, y: 9.5 });
    const ev = sim.run(11);
    expect(ofType(ev, 'built').map((e) => e.entityId)).toEqual([site.id]);
    expect(a.guardOf).toBe(site.id);
    expect(a.buildingAt).toBeUndefined();
    expect(b.guardOf).toBeUndefined();
    expect(b.buildingAt).toBeUndefined();
    expect(b.order?.type).toBe('hold');
  });

  it('guardAfter off: all builders hold; freed builders are recruited by the next site', () => {
    const sim = new Simulation(world({ enabled: true, guardAfter: false }));
    const ctx = ctxOf(sim);
    const site = placeStructure(ctx, 'player', 'mg', 3, 8, false);
    const a = spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 9.5 });
    const b = spawnUnit(ctx, 'player', 'sapper', { x: 4.5, y: 9.5 });
    sim.run(11);
    expect(site.buildRemaining).toBe(0);
    expect([a, b].map((e) => [e.guardOf, e.order?.type])).toEqual([[undefined, 'hold'], [undefined, 'hold']]);
    const next = placeStructure(ctxOf(sim), 'player', 'mg', 5, 8, false);
    sim.step();
    expect([a.buildingAt, b.buildingAt]).toEqual([next.id, next.id]);
  });
});

describe('crews: rules off and saves', () => {
  it('crews disabled: construction runs on its own in buildTime, builders are not touched', () => {
    const { sim, site, crew } = siteWith(2, { enabled: false });
    const sapper = spawnUnit(ctxOf(sim), 'player', 'sapper', { x: 1.5, y: 9.5 });
    const ev = sim.run(10.05);
    expect(site.buildRemaining).toBe(0);
    expect(ofType(ev, 'built').length).toBe(1);
    expect([...crew, sapper].every((c) => c.buildingAt === undefined)).toBe(true);
  });

  it('save / load mid-construction continues exactly', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    placeStructure(ctx, 'player', 'mg', 3, 8, false);
    placeStructure(ctx, 'player', 'mg', 6, 1, false);
    for (let i = 0; i < 3; i++) spawnUnit(ctx, 'player', 'sapper', { x: 1.5 + i * 2, y: 4.5 });
    sim.run(4);
    const saved = JSON.parse(JSON.stringify(sim.state)) as GameState;
    const copy = Simulation.fromState(sim.world, saved);
    sim.run(12);
    copy.run(12);
    expect(JSON.stringify(copy.state)).toBe(JSON.stringify(sim.state));
  });
});

/**
 * Phase 15a: artillery — indirect fire via spotters, scatter landing, splash / friendly fire, minRange,
 * autoTarget, bombard order (units) / setFireTarget (towers), scatter upgrade, stealth, saves, fairness.
 */
import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import { spawnUnit, placeStructure } from '../src/core/economy';
import { WorldSchema, type Side, type WorldInput } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { camoHidden, effectiveStealth, entityStat, weaponStat } from '../src/core/stats';
import { computeVisibility } from '../src/core/visibility';
import { buildAiView } from '../src/ai/view';
import { tinyWorldInput } from './helpers/tiny-world';
import { ctxOf } from './helpers/sim-helpers';

const W = 40, H = 15;

/** Open map, HQs in far corners (detectionRange 0), artillery defs. */
function artWorld(mod: (w: WorldInput) => void = () => {}) {
  const w = tinyWorldInput();
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
  w.map.width = W; w.map.height = H;
  w.map.rows = Array.from({ length: H }, () => '.'.repeat(W));
  w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 7.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 7.5 }];
  w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: H - 2 }];
  w.map.buildZones = [
    { side: 'player', rect: { x: 0, y: 0, w: W / 2, h: H } },
    { side: 'enemy', rect: { x: W / 2, y: 0, w: W / 2, h: H } },
  ];
  w.ammoTypes.push({ id: 'shell', name: 'Shell', damage: 50, splashRadius: 1.5 });
  w.weapons.push({
    id: 'howitzer', name: 'Howitzer', range: 15, minRange: 4, reloadTime: 0.5, projectileSpeed: 0, accuracy: 0.5,
    ammoTypes: ['shell'], targets: ['ground'], fireArc: 360, indirect: true, scatter: 2, friendlyFire: true,
  });
  w.units.push(
    { id: 'arty', name: 'Arty', cost: 400, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['howitzer'],
      infiniteAmmo: true, movement: 'ground', speed: 1 },
    { id: 'scout', name: 'Scout', cost: 10, hp: 100, armorClass: 'light', detectionRange: 8, detectionAccuracy: 0.5,
      weapons: [], movement: 'ground', speed: 2 },
    { id: 'dummy', name: 'Dummy', cost: 10, hp: 100000, armorClass: 'light', detectionRange: 0, weapons: [],
      movement: 'ground', speed: 2 },
  );
  w.units.push({ id: 'sniper', name: 'Hidden scout', cost: 10, hp: 100, armorClass: 'light', detectionRange: 8,
    weapons: [], movement: 'ground', speed: 1, abilities: ['entrench', 'camouflage'] });
  w.towers.push({ id: 'nest', name: 'Observation nest', cost: 50, hp: 300, armorClass: 'light', detectionRange: 8,
    weapons: [], camouflage: true });
  w.towers.push({ id: 'battery', name: 'Battery', cost: 500, hp: 300, armorClass: 'light', detectionRange: 3,
    weapons: ['howitzer'], infiniteAmmo: true, turnRate: 3600 });
  w.upgrades = [
    { id: 'tables', name: 'Ballistic tables', cost: 0, scope: 'global', appliesTo: { kind: 'any', ids: [] },
      effects: [{ type: 'stat', stat: 'scatter', op: 'mul', value: 0.5 }] },
    { id: 'recon', name: 'Artillery recon', cost: 0, scope: 'global', appliesTo: { kind: 'any', ids: [] },
      effects: [{ type: 'grantAbility', ability: 'blindFire' }] },
  ];
  mod(w);
  return WorldSchema.parse(w);
}

/** Spawns a unit that holds its spot (no wandering towards the enemy HQ). */
function unit(sim: Simulation, side: Side, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  e.order = { type: 'hold', x, y };
  e.state = 'idle';
  return e;
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const shotsBy = (ev: GameEvent[], id: number) => ofType(ev, 'shot').filter((s) => s.sourceId === id);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const bombard = (sim: Simulation, side: Side, ids: number[], x: number, y: number) =>
  sim.enqueue({ type: 'orderUnits', side, ids, order: { type: 'bombard', x, y } });
const radii = (ev: GameEvent[], id: number, x: number, y: number) => shotsBy(ev, id).map((s) => Math.hypot(s.tx - x, s.ty - y));

describe('15a indirect fire and spotters', () => {
  it('a spotter lets artillery fire beyond its own detection; without one it stays silent', () => {
    const alone = new Simulation(artWorld());
    const a1 = unit(alone, 'player', 'arty', 5.5, 7.5);
    unit(alone, 'enemy', 'dummy', 15.5, 7.5); // 10 tiles: in range 15, beyond detection 3
    expect(shotsBy(alone.run(3), a1.id)).toEqual([]);

    const spotted = new Simulation(artWorld());
    const a2 = unit(spotted, 'player', 'arty', 5.5, 7.5);
    const d = unit(spotted, 'enemy', 'dummy', 15.5, 7.5);
    unit(spotted, 'player', 'scout', 10.5, 7.5); // sees 5 tiles away
    const ev = spotted.run(3);
    expect(shotsBy(ev, a2.id).length).toBeGreaterThan(0);
    expect(d.hp).toBeLessThan(100000);
  });

  it('autoTarget off: only what it sees itself', () => {
    const sim = new Simulation(artWorld((w) => { w.rules!.artillery = { autoTarget: false }; }));
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 15.5, 7.5);
    unit(sim, 'player', 'scout', 10.5, 7.5);
    expect(shotsBy(sim.run(3), a.id)).toEqual([]);
  });

  it('a stealthy target needs a spotter that detects it', () => {
    const run = (acc: number) => {
      const sim = new Simulation(artWorld((w) => {
        w.units!.find((u) => u.id === 'dummy')!.stealth = 0.6;
        w.units!.find((u) => u.id === 'scout')!.detectionAccuracy = acc;
      }));
      const a = unit(sim, 'player', 'arty', 5.5, 7.5);
      unit(sim, 'enemy', 'dummy', 15.5, 7.5);
      unit(sim, 'player', 'scout', 10.5, 7.5);
      return shotsBy(sim.run(3), a.id).length;
    };
    expect(run(0.5)).toBe(0);
    expect(run(0.9)).toBeGreaterThan(0);
  });

  it('scatter: uniform within scatter × own / spotter multiplier around the target', () => {
    const own = new Simulation(artWorld((w) => { w.units!.find((u) => u.id === 'arty')!.detectionRange = 20; }));
    const a1 = unit(own, 'player', 'arty', 5.5, 7.5);
    unit(own, 'enemy', 'dummy', 15.5, 7.5);
    const r1 = radii(own.run(40), a1.id, 15.5, 7.5);
    expect(r1.length).toBeGreaterThan(50);
    expect(Math.max(...r1)).toBeLessThanOrEqual(2 + 1e-9);
    expect(Math.max(...r1)).toBeGreaterThan(1.6);
    // uniform over the disc: mean radius 2/3 R
    expect(r1.reduce((s, r) => s + r, 0) / r1.length).toBeCloseTo(4 / 3, 0);

    const sp = new Simulation(artWorld());
    const a2 = unit(sp, 'player', 'arty', 5.5, 7.5);
    unit(sp, 'enemy', 'dummy', 15.5, 7.5);
    unit(sp, 'player', 'scout', 10.5, 7.5);
    const r2 = radii(sp.run(40), a2.id, 15.5, 7.5);
    expect(Math.max(...r2)).toBeLessThanOrEqual(3 + 1e-9); // × spotterScatterMul 1.5
    expect(Math.max(...r2)).toBeGreaterThan(2.2);
  });

  it('the scatter upgrade (stat scatter × 0.5) tightens the landing circle', () => {
    const sim = new Simulation(artWorld((w) => { w.units!.find((u) => u.id === 'arty')!.detectionRange = 20; }));
    sim.state.sides.player.researched.push('tables');
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 15.5, 7.5);
    expect(weaponStat(ctxOf(sim), a, 'howitzer', 'scatter')).toBeCloseTo(1, 9);
    const r = radii(sim.run(20), a.id, 15.5, 7.5);
    expect(r.length).toBeGreaterThan(10);
    expect(Math.max(...r)).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('a moving target escapes a slow shell; a standing one is hit', () => {
    const go = (moving: boolean) => {
      const sim = new Simulation(artWorld((w) => {
        const h = w.weapons!.find((x) => x.id === 'howitzer')!;
        h.scatter = 0; h.projectileSpeed = 2; h.reloadTime = 100;
        w.units!.find((u) => u.id === 'arty')!.detectionRange = 20;
      }));
      unit(sim, 'player', 'arty', 5.5, 7.5);
      const d = unit(sim, 'enemy', 'dummy', 15.5, 7.5);
      sim.step(); // fires at once (hold), shell 5 s in flight
      expect(sim.state.projectiles.length).toBe(1);
      if (moving) sim.enqueue({ type: 'orderUnits', side: 'enemy', ids: [d.id], order: { type: 'move', x: 15.5, y: 1.5, attack: false } });
      sim.run(6);
      return d.hp;
    };
    expect(go(false)).toBeLessThan(100000);
    expect(go(true)).toBe(100000);
  });

  it('minRange: no fire at targets inside the dead zone', () => {
    const sim = new Simulation(artWorld((w) => { w.units!.find((u) => u.id === 'arty')!.detectionRange = 20; }));
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 8.5, 7.5); // 3 < minRange 4
    expect(shotsBy(sim.run(3), a.id)).toEqual([]);
  });

  it('friendly fire: the splash hurts own units (and only with friendlyFire)', () => {
    const go = (ff: boolean) => {
      const sim = new Simulation(artWorld((w) => {
        const h = w.weapons!.find((x) => x.id === 'howitzer')!;
        h.scatter = 0; h.friendlyFire = ff;
        w.units!.find((u) => u.id === 'arty')!.detectionRange = 20;
      }));
      unit(sim, 'player', 'arty', 5.5, 7.5);
      const e = unit(sim, 'enemy', 'dummy', 15.5, 7.5);
      const mine = unit(sim, 'player', 'dummy', 16, 7.5); // 0.5 from the enemy (inside splash 1.5)
      sim.run(2);
      expect(e.hp).toBeLessThan(100000);
      return mine.hp;
    };
    expect(go(true)).toBeLessThan(100000);
    expect(go(false)).toBe(100000);
  });

  it('autoTarget picks the target with the most enemies in splash radius (ties: lowest id)', () => {
    const sim = new Simulation(artWorld((w) => {
      w.units!.find((u) => u.id === 'arty')!.detectionRange = 20;
      w.weapons!.find((x) => x.id === 'howitzer')!.scatter = 0;
    }));
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 12.5, 2.5); // a lone one, lowest id
    const c1 = unit(sim, 'enemy', 'dummy', 15.5, 11.5);
    unit(sim, 'enemy', 'dummy', 16.5, 11.5);
    unit(sim, 'enemy', 'dummy', 15.5, 12.5);
    const ev = sim.step();
    const s = shotsBy(ev, a.id);
    expect(s.length).toBe(1);
    expect(a.weapons[0].targetId).toBe(c1.id);
    expect([s[0].tx, s[0].ty]).toEqual([15.5, 11.5]);
    // determinism: the same setup picks the same target
    const again = new Simulation(artWorld((w) => {
      w.units!.find((u) => u.id === 'arty')!.detectionRange = 20;
      w.weapons!.find((x) => x.id === 'howitzer')!.scatter = 0;
    }));
    const a2 = unit(again, 'player', 'arty', 5.5, 7.5);
    unit(again, 'enemy', 'dummy', 12.5, 2.5);
    unit(again, 'enemy', 'dummy', 15.5, 11.5);
    unit(again, 'enemy', 'dummy', 16.5, 11.5);
    unit(again, 'enemy', 'dummy', 15.5, 12.5);
    again.step();
    expect(a2.weapons[0].targetId).toBe(c1.id);
  });
});

describe('15a bombard order and setFireTarget', () => {
  it('bombard a seen point: holds position, fires there; other units ignore the order', () => {
    const sim = new Simulation(artWorld());
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    const s = unit(sim, 'player', 'scout', 10.5, 7.5);
    bombard(sim, 'player', [a.id, s.id], 14.5, 7.5); // seen by the scout (4 tiles)
    const ev = sim.run(5);
    expect(rejected(ev)).toEqual([]);
    expect(a.order).toEqual({ type: 'bombard', x: 14.5, y: 7.5 });
    expect(s.order?.type).toBe('hold');
    expect([a.x, a.y]).toEqual([5.5, 7.5]);
    const r = radii(ev, a.id, 14.5, 7.5);
    expect(r.length).toBeGreaterThan(5);
    expect(Math.max(...r)).toBeLessThanOrEqual(3 + 1e-9); // spotter × 1.5
    // resume cancels
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: [a.id], order: { type: 'resume' } });
    sim.step();
    expect(a.order).toBeUndefined();
  });

  it('blind bombard: rejected without blindFire, allowed after research with × blindScatterMul', () => {
    const sim = new Simulation(artWorld());
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    bombard(sim, 'player', [a.id], 15.5, 7.5); // nobody sees it
    expect(rejected(sim.run(0.1))).toEqual(['no spotter sees the target']); // 18a: reason renamed
    expect(a.order?.type).toBe('hold');

    sim.state.sides.player.researched.push('recon');
    bombard(sim, 'player', [a.id], 15.5, 7.5);
    const ev = sim.run(40);
    expect(rejected(ev)).toEqual([]);
    const r = radii(ev, a.id, 15.5, 7.5);
    expect(r.length).toBeGreaterThan(50);
    expect(Math.max(...r)).toBeLessThanOrEqual(6 + 1e-9); // × 3
    expect(Math.max(...r)).toBeGreaterThan(4.5);
  });

  it('bombard rejections: no artillery, out of range, inside minRange, outside the map', () => {
    const sim = new Simulation(artWorld());
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    const s = unit(sim, 'player', 'scout', 20.5, 7.5);
    bombard(sim, 'player', [s.id], 10.5, 7.5);
    bombard(sim, 'player', [a.id], 25.5, 7.5);
    bombard(sim, 'player', [a.id], 7.5, 7.5);
    bombard(sim, 'player', [a.id], -1, 7.5);
    expect(rejected(sim.step())).toEqual(['no artillery', 'point is out of range', 'point is out of range', 'point is outside the map']);
  });

  it('tower setFireTarget: checks, fires at the point, null = automatic', () => {
    const sim = new Simulation(artWorld());
    const ctx = ctxOf(sim);
    const t = placeStructure(ctx, 'player', 'battery', 5, 7, true);
    const mg = placeStructure(ctx, 'player', 'mg', 5, 3, true);
    const set = (entityId: number, point: { x: number; y: number } | null): Command =>
      ({ type: 'setFireTarget', side: 'player', entityId, point });
    sim.enqueue(set(mg.id, { x: 10, y: 7 }));
    sim.enqueue(set(t.id, { x: 15.5, y: 7.5 })); // nobody sees it
    sim.enqueue({ type: 'setFireTarget', side: 'enemy', entityId: t.id, point: null });
    expect(rejected(sim.step())).toEqual(['no artillery', 'no spotter sees the target', 'not your entity']); // 18a: reason renamed
    expect(t.fireTarget).toBeUndefined();

    unit(sim, 'player', 'scout', 10.5, 7.5);
    sim.enqueue(set(t.id, { x: 15.5, y: 7.5 }));
    const ev = sim.run(5);
    expect(rejected(ev)).toEqual([]);
    expect(t.fireTarget).toEqual({ x: 15.5, y: 7.5 });
    const r = radii(ev, t.id, 15.5, 7.5);
    expect(r.length).toBeGreaterThan(5);
    expect(Math.max(...r)).toBeLessThanOrEqual(3 + 1e-9);

    sim.enqueue(set(t.id, null));
    expect(rejected(sim.step())).toEqual([]);
    expect(t.fireTarget).toBeUndefined();
    expect(shotsBy(sim.run(3), t.id)).toEqual([]); // nothing to shoot automatically

    // blind fire for towers: a global grantAbility (appliesTo any) gives it
    sim.state.sides.player.researched.push('recon');
    sim.enqueue(set(t.id, { x: 12.5, y: 13.5 }));
    expect(rejected(sim.step())).toEqual([]);
    expect(t.fireTarget).toEqual({ x: 12.5, y: 13.5 });
  });

  it('AI view shows indirect weapons compactly', () => {
    const sim = new Simulation(artWorld());
    const v = buildAiView(sim, 'player');
    expect(v.units.find((u) => u.id === 'arty')?.ind).toEqual([15, 4, 2]);
    expect(v.towers.find((t) => t.id === 'battery')?.ind).toEqual([15, 4, 2]);
    expect(v.units.find((u) => u.id === 'soldier')?.ind).toBeUndefined();
  });
});

describe('15a determinism and fairness', () => {
  it('save / load mid-bombardment continues identically', () => {
    const a = new Simulation(artWorld((w) => { w.weapons!.find((x) => x.id === 'howitzer')!.projectileSpeed = 3; }), 7);
    const p = unit(a, 'player', 'arty', 5.5, 7.5);
    unit(a, 'player', 'scout', 10.5, 7.5);
    unit(a, 'enemy', 'dummy', 15.5, 7.5);
    unit(a, 'enemy', 'dummy', 14.5, 8.5);
    a.state.sides.player.researched.push('recon');
    bombard(a, 'player', [p.id], 18.5, 5.5);
    a.run(3);
    expect(a.state.projectiles.length).toBeGreaterThan(0);
    const b = Simulation.fromState(a.world, JSON.parse(JSON.stringify(a.state)) as GameState);
    const evA = a.run(8), evB = b.run(8);
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
  });

  it('mirrored artillery duel: both sides fire on the same tick and win about equally, whoever was created first', () => {
    const duel = (seed: number, first: Side) => {
      const sim = new Simulation(artWorld((w) => {
        w.units!.find((u) => u.id === 'arty')!.detectionRange = 20;
        w.weapons!.find((x) => x.id === 'howitzer')!.reloadTime = 2;
      }), seed);
      const ids: Record<Side, number> = { player: 0, enemy: 0 };
      for (const side of first === 'player' ? ['player', 'enemy'] as const : ['enemy', 'player'] as const) {
        ids[side] = unit(sim, side, 'arty', side === 'player' ? 12.5 : W - 12.5, 7.5).id;
      }
      return { sim, ids };
    };
    for (const first of ['player', 'enemy'] as const) {
      const { sim, ids } = duel(1, first);
      const ev = sim.step();
      expect(ofType(ev, 'shot').map((s) => s.sourceId).sort()).toEqual([ids.player, ids.enemy].sort());
    }
    const won: Record<string, number> = { player: 0, enemy: 0, draw: 0 };
    for (const first of ['player', 'enemy'] as const) {
      for (let seed = 1; seed <= 30; seed++) {
        const { sim, ids } = duel(seed, first);
        let res = 'draw';
        for (let t = 0; t < 20 * 120; t++) {
          sim.step();
          const p = !!sim.state.entities[ids.player], e = !!sim.state.entities[ids.enemy];
          if (!p || !e) { res = p ? 'player' : e ? 'enemy' : 'draw'; break; }
        }
        won[res]++;
      }
    }
    expect(won.player).toBeGreaterThan(15);
    expect(won.enemy).toBeGreaterThan(15);
  });
});

describe('15d watch zone and the price of camouflage', () => {
  const sharp = (w: WorldInput) => {
    w.weapons!.find((x) => x.id === 'howitzer')!.scatter = 0;
    w.rules!.construction = { camoRevealRange: 0.5 };
  };
  const watch = (sim: Simulation, ids: number[], x: number, y: number, radius: number) =>
    sim.enqueue({ type: 'orderUnits', side: 'player', ids, order: { type: 'watch', x, y, radius } });

  it('watch: fires only at enemies detected inside the zone', () => {
    const sim = new Simulation(artWorld((w) => { sharp(w); w.units!.find((u) => u.id === 'arty')!.detectionRange = 20; }));
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 12.5, 3.5); // outside, lower id, would be picked automatically
    const inside = unit(sim, 'enemy', 'dummy', 15.5, 8.5);
    watch(sim, [a.id], 15, 7.5, 2);
    const ev = sim.run(3);
    expect(rejected(ev)).toEqual([]);
    expect(a.order).toEqual({ type: 'watch', x: 15, y: 7.5, radius: 2 });
    const s = shotsBy(ev, a.id);
    expect(s.length).toBeGreaterThan(2);
    for (const x of s) expect([x.tx, x.ty]).toEqual([inside.x, inside.y]);
    expect([a.x, a.y]).toEqual([5.5, 7.5]);
  });

  it('watch: silent without vision in the zone (never blind), radius limit, towers via watchRadius', () => {
    const sim = new Simulation(artWorld(sharp));
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    unit(sim, 'enemy', 'dummy', 15.5, 7.5);
    sim.state.sides.player.researched.push('recon'); // even with blindFire
    watch(sim, [a.id], 15, 7.5, 5); // > maxWatchRadius 4
    expect(rejected(sim.step())).toEqual(['invalid watch radius']);
    watch(sim, [a.id], 15, 7.5, 3);
    const ev = sim.run(3);
    expect(rejected(ev)).toEqual([]);
    expect(shotsBy(ev, a.id)).toEqual([]);

    const t = placeStructure(ctxOf(sim), 'player', 'battery', 5, 10, true);
    sim.enqueue({ type: 'setFireTarget', side: 'player', entityId: t.id, point: { x: 15, y: 7.5 }, watchRadius: 3 });
    expect(rejected(sim.step())).toEqual([]);
    expect([t.fireTarget, t.fireWatchRadius]).toEqual([{ x: 15, y: 7.5 }, 3]);
    expect(shotsBy(sim.run(3), t.id)).toEqual([]); // nobody sees the zone
    unit(sim, 'player', 'scout', 10.5, 7.5);
    expect(shotsBy(sim.run(3), t.id).length).toBeGreaterThan(0);
    sim.enqueue({ type: 'setFireTarget', side: 'player', entityId: t.id, point: null });
    sim.step();
    expect([t.fireTarget, t.fireWatchRadius]).toEqual([undefined, undefined]);
  });

  it('camouflaged spotters (nest, dug-in ambush scout) stay hidden while the artillery fires on what they see', () => {
    const sim = new Simulation(artWorld(sharp));
    const ctx = ctxOf(sim);
    const a = unit(sim, 'player', 'arty', 5.5, 3.5);
    const nest = placeStructure(ctx, 'player', 'nest', 10, 7, true);
    const amb = unit(sim, 'player', 'sniper', 10.5, 1.5);
    amb.order = { type: 'ambush', x: 10.5, y: 1.5, dug: true, digLeft: 0, trigger: { minCount: 1 }, group: 1, sprung: false };
    amb.state = 'entrenched';
    const d1 = unit(sim, 'enemy', 'dummy', 15.5, 7.5); // seen by the nest only
    unit(sim, 'enemy', 'dummy', 16.5, 1.5); // seen by the ambush scout only
    watch(sim, [a.id], 16, 4.5, 4);
    let s = shotsBy(sim.run(3), a.id);
    expect(s.length).toBeGreaterThan(0);
    expect(s.every((x) => x.ty === 7.5)).toBe(true); // tie → lower id
    sim.enqueue({ type: 'orderUnits', side: 'enemy', ids: [d1.id], order: { type: 'move', x: 15.5, y: 14.5, attack: false } });
    s = shotsBy(sim.run(4), a.id);
    expect(s.some((x) => x.ty === 1.5)).toBe(true);
    expect(camoHidden(ctx, nest)).toBe(true);
    expect(nest.revealed).toBeUndefined();
    expect(amb.revealed).toBeUndefined();
    expect(effectiveStealth(ctx, amb)).toBe(sim.world.rules.orders.camoStealth);
    const seen = computeVisibility(sim, 'enemy', 'vision').entities;
    expect(seen.has(nest.id) || seen.has(amb.id)).toBe(false);
  });

  it('camoDetectionMul: hidden spotters see less', () => {
    const go = (mul: number) => {
      const sim = new Simulation(artWorld((w) => { sharp(w); w.rules!.orders = { camoDetectionMul: mul }; }));
      const ctx = ctxOf(sim);
      const a = unit(sim, 'player', 'arty', 5.5, 3.5);
      const nest = placeStructure(ctx, 'player', 'nest', 10, 7, true);
      unit(sim, 'enemy', 'dummy', 16.5, 7.5); // 6 tiles from the nest
      const plain = placeStructure(ctx, 'player', 'mg', 3, 12, true);
      return { range: entityStat(ctx, nest, 'detectionRange'), plain: entityStat(ctx, plain, 'detectionRange'), shots: shotsBy(sim.run(3), a.id).length };
    };
    const full = go(1), cut = go(0.5);
    expect(full.range).toBe(8);
    expect(cut.range).toBe(4);
    expect(cut.plain).toBe(5); // not camouflaged: unaffected
    expect(full.shots).toBeGreaterThan(0);
    expect(cut.shots).toBe(0);
  });

  it('friendly fire: shells on the zone also hit the own camouflaged spotter next to it', () => {
    const sim = new Simulation(artWorld(sharp));
    const ctx = ctxOf(sim);
    const a = unit(sim, 'player', 'arty', 5.5, 7.5);
    const nest = placeStructure(ctx, 'player', 'nest', 14, 7, true); // centre 14.5, 7.5
    const d = unit(sim, 'enemy', 'dummy', 15.5, 7.5); // 1 tile from the nest, inside splash 1.5
    watch(sim, [a.id], 15.5, 7.5, 1);
    sim.run(2);
    expect(d.hp).toBeLessThan(100000);
    expect(nest.hp).toBeLessThan(300);
    expect(camoHidden(ctx, nest)).toBe(true); // hurt, still hidden
  });
});

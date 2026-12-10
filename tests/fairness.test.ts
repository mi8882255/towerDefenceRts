/**
 * Order fairness (ARCHITECTURE 11f): on a mirrored setup, which side's entities got the lower ids (were
 * created / enqueued first) must not decide fights, paths or contested builds.
 */
import { describe, expect, it } from 'vitest';
import { Simulation, coinSide } from '../src/core/sim';
import { spawnUnit } from '../src/core/economy';
import { findPath } from '../src/core/pathfinding';
import { WorldSchema, type Side, type WorldInput } from '../src/core/schema';
import type { GameEvent, GameState } from '../src/core/types';
import { tinyWorldInput } from './helpers/tiny-world';
import { ctxOf } from './helpers/sim-helpers';

const W = 30, H = 11;

/** Open map, mirrored about x = W/2: road on row 5, HQs in the top corners, a shared 2x2 zone in the middle. */
function mirroredWorld(mod: (w: WorldInput) => void = () => {}) {
  const w = tinyWorldInput();
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false };
  w.map.width = W; w.map.height = H;
  w.map.rows = Array.from({ length: H }, (_, y) => (y === 5 ? '='.repeat(W) : '.'.repeat(W)));
  w.map.spawns = [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }];
  w.map.structures = [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }];
  w.map.buildZones = [
    { side: 'player', rect: { x: 0, y: 0, w: W / 2, h: H } },
    { side: 'enemy', rect: { x: W / 2, y: 0, w: W / 2, h: H } },
    { side: 'player', rect: { x: W / 2 - 1, y: 8, w: 2, h: 2 } },
    { side: 'enemy', rect: { x: W / 2 - 1, y: 8, w: 2, h: 2 } },
  ];
  w.units[0].movement = 'ground';
  mod(w);
  return WorldSchema.parse(w);
}

/** n soldiers per side at mirrored spots; `first` side is created first (gets the lower ids). */
function battle(seed: number, first: Side, n: number, mod?: (w: WorldInput) => void) {
  const sim = new Simulation(mirroredWorld(mod), seed);
  const ctx = ctxOf(sim);
  const ids: Record<Side, number[]> = { player: [], enemy: [] };
  for (const side of first === 'player' ? ['player', 'enemy'] as const : ['enemy', 'player'] as const) {
    for (let i = 0; i < n; i++) {
      const y = 5.5 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.7;
      const dx = 6.5 + (i % 3) * 0.3;
      ids[side].push(spawnUnit(ctx, side, 'soldier', { x: side === 'player' ? dx : W - dx, y }).id);
    }
  }
  return { sim, ids };
}

function winner(sim: Simulation): Side | 'draw' {
  for (let t = 0; t < 20 * 120; t++) {
    sim.step();
    const alive = (s: Side) => Object.values(sim.state.entities).some((e) => e.kind === 'unit' && e.side === s);
    const p = alive('player'), e = alive('enemy');
    if (!p || !e) return p ? 'player' : e ? 'enemy' : 'draw';
  }
  return 'draw';
}

const shots = (ev: GameEvent[]) => ev.filter((e): e is Extract<GameEvent, { type: 'shot' }> => e.type === 'shot');

describe('order fairness (11f)', () => {
  it('mirrored 1v1: whichever side is created first, both reach range and fire on the same tick from mirrored spots', () => {
    for (const first of ['player', 'enemy'] as const) {
      const { sim, ids } = battle(1, first, 1, (w) => { w.units[0].speed = 1.3; });
      let ev: GameEvent[] = [];
      for (let t = 0; t < 400 && !shots(ev).length; t++) ev = sim.step();
      const p = sim.state.entities[ids.player[0]], e = sim.state.entities[ids.enemy[0]];
      expect(p.x).toBeCloseTo(W - e.x, 9);
      expect(p.y).toBeCloseTo(e.y, 9);
      expect(p.state).toBe(e.state);
      expect(shots(ev).map((s) => s.sourceId).sort()).toEqual([ids.player[0], ids.enemy[0]].sort());
    }
  });

  it('hitscan fire is simultaneous: a unit killed this tick still fires this tick', () => {
    for (const first of ['player', 'enemy'] as const) {
      // one hit kills (damage 10 vs 10 hp); both open fire on the same tick
      const { sim, ids } = battle(3, first, 1, (w) => { w.units[0].hp = 10; w.weapons[0].accuracy = 1; });
      for (let t = 0; t < 400; t++) {
        const ev = sim.step();
        const dead = ev.filter((e) => e.type === 'destroyed').map((e) => (e as { entityId: number }).entityId);
        if (!dead.length) continue;
        const fired = new Set(shots(ev).map((s) => s.sourceId));
        for (const id of dead) expect(fired.has(id)).toBe(true);
        expect([...ids.player, ...ids.enemy].every((id) => fired.has(id))).toBe(true);
        return;
      }
      throw new Error('nobody died');
    }
  });

  it('mirrored 6v6 over 50 seeds: wins do not follow creation order', () => {
    for (const mod of [undefined, (w: WorldInput) => { w.weapons[0].projectileSpeed = 8; w.ammoTypes[0].splashRadius = 1; }]) {
      const wins = (first: Side) => {
        const c = { player: 0, enemy: 0, draw: 0 };
        for (let seed = 1; seed <= 50; seed++) c[winner(battle(seed, first, 6, mod).sim)]++;
        return c;
      };
      const pf = wins('player'), ef = wins('enemy');
      // the first-created side does not win systematically more (before 11f: 10 : 90 with enemy first)
      const firstWins = pf.player + ef.enemy, secondWins = pf.enemy + ef.player;
      expect(Math.abs(firstWins - secondWins)).toBeLessThanOrEqual(15);
      // and neither side does
      expect(Math.abs(pf.player + ef.player - (pf.enemy + ef.enemy))).toBeLessThanOrEqual(15);
    }
  });

  it('paths between mirrored endpoints are mirrored, also for points on tile borders (footprint centres)', () => {
    const sim = new Simulation(mirroredWorld((w) => {
      w.map.rows = w.map.rows.map((r, y) => (y === 3 || y === 7 ? r.slice(0, 10) + '##' + r.slice(12, 18) + '##' + r.slice(20) : r));
    }));
    const pts = [{ x: 3, y: 1 }, { x: 6.5, y: 8.5 }, { x: 9, y: 4 }, { x: 12.5, y: 2.5 }, { x: 4, y: 7.5 }];
    for (const m of ['ground', 'road'] as const) {
      for (const a of pts) {
        for (const b of pts) {
          const mb = { x: W - b.x, y: b.y };
          const p = findPath(sim.grid, sim.defs, m, a, mb);
          const q = findPath(sim.grid, sim.defs, m, { x: W - a.x, y: a.y }, b);
          expect(q?.map((v) => ({ x: W - v.x, y: v.y }))).toEqual(p);
        }
      }
    }
  });

  it('a contested build tile goes to the per-tick coin, not to whoever was enqueued first', () => {
    const won: Record<Side, number> = { player: 0, enemy: 0 };
    for (let seed = 1; seed <= 40; seed++) {
      const owners = (['player', 'enemy'] as const).map((firstEnqueued) => {
        const sim = new Simulation(mirroredWorld((w) => { w.rules!.startMoney = { player: 500, enemy: 500 }; }), seed);
        const order: Side[] = firstEnqueued === 'player' ? ['player', 'enemy'] : ['enemy', 'player'];
        for (const side of order) sim.enqueue({ type: 'build', side, defId: 'mg', x: W / 2 - 1, y: 8 });
        sim.step();
        return Object.values(sim.state.entities).find((e) => e.kind === 'tower')!.side;
      });
      expect(owners[0]).toBe(owners[1]);
      won[owners[0]]++;
    }
    expect(won.player).toBeGreaterThan(10);
    expect(won.enemy).toBeGreaterThan(10);
  });

  it('coinSide is fair and only reads the state', () => {
    const st = { rngState: 42, tick: 0 } as GameState;
    let p = 0;
    for (let t = 0; t < 2000; t++) { st.tick = t; if (coinSide(st) === 'player') p++; }
    expect(st.rngState).toBe(42);
    expect(Math.abs(p - 1000)).toBeLessThan(100);
  });

  it('save / load mid-battle continues identically', () => {
    const { sim: a } = battle(5, 'enemy', 6);
    a.run(6);
    const b = Simulation.fromState(a.world, JSON.parse(JSON.stringify(a.state)) as GameState);
    const evA = a.run(10), evB = b.run(10);
    expect(evA.some((e) => e.type === 'destroyed')).toBe(true);
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
  });
});

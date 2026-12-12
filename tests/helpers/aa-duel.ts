/**
 * Phase 20a balance harness: n anti-air units (or one tower) of the RTS demo world vs one attack plane ordered to attack
 * them, on an open grass field with fog off. Deterministic per seed (the seed drives hit rolls and the approach angle).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WorldSchema, type World } from '../../src/core/schema';
import { Simulation } from '../../src/core/sim';
import { placeStructure, spawnUnit } from '../../src/core/economy';
import { holdHere } from '../../src/core/orders';
import { entityStat } from '../../src/core/stats';
import { ctxOf } from './sim-helpers';

const S = 48;

export function aaWorld(): World {
  const base = JSON.parse(readFileSync(resolve(__dirname, '../../src/content/default-world.json'), 'utf8'));
  const grass = base.terrainTypes.find((t: { id: string }) => t.id === 'grass').char;
  return WorldSchema.parse({
    ...base,
    meta: { name: 'aa-duel' },
    map: {
      width: S, height: S, rows: Array.from({ length: S }, () => grass.repeat(S)),
      spawns: [{ id: 'p', side: 'player', x: 0.5, y: 0.5 }, { id: 'e', side: 'enemy', x: S - 0.5, y: S - 0.5 }],
      structures: [], buildZones: [],
    },
    waves: [],
    rules: { ...base.rules, fog: 'off', winOnWavesCleared: false },
    ai: { enemy: 'none', thinkInterval: 10, personality: '' },
  });
}

export interface DuelResult { killed: boolean; ammoLeft: number; aaLost: number; time: number }

/** `aa` = unit def id (n of them, spaced 1.5 tiles) or 'flak_tower' (one tower). */
export function aaDuel(world: World, aa: string, n: number, seed: number, maxTime = 150): DuelResult {
  const sim = new Simulation(world, seed);
  const ctx = ctxOf(sim);
  const c = S / 2;
  const mine = aa === 'flak_tower'
    ? [placeStructure(ctx, 'player', 'flak_tower', c - 1, c - 1, true)]
    : Array.from({ length: n }, (_, i) => { const e = spawnUnit(ctx, 'player', aa, { x: c + (i - (n - 1) / 2) * 1.5, y: c }); holdHere(e); return e; });
  const cap = mine.reduce((a, e) => a + entityStat(ctx, e, 'ammoCapacity'), 0);
  const ang = (seed * 137.5 * Math.PI) / 180;
  const plane = spawnUnit(ctx, 'enemy', 'attack_plane', { x: c + Math.cos(ang) * 18, y: c + Math.sin(ang) * 18 });
  sim.enqueue({ type: 'orderUnits', side: 'enemy', ids: [plane.id], order: { type: 'attack', targetId: mine[0].id } });
  const total = () => mine.reduce((a, e) => a + Object.values(e.ammo).reduce((x, y) => x + y, 0), 0);
  const n0 = Math.round(maxTime * world.rules.tickRate);
  for (let i = 0; i < n0; i++) {
    sim.step();
    const p = sim.state.entities[plane.id];
    const alive = mine.filter((e) => sim.state.entities[e.id]);
    if (!p || !alive.length) break;
    // gone home: out of every AA's reach and leaving
    if (p.state === 'retreating' && alive.every((e) => Math.hypot(e.x - p.x, e.y - p.y) > 12)) break;
  }
  return {
    killed: !sim.state.entities[plane.id] || sim.state.entities[plane.id].hp <= 0,
    ammoLeft: cap > 0 ? total() / cap : 0,
    aaLost: mine.filter((e) => !sim.state.entities[e.id]).length,
    time: sim.state.time,
  };
}

export function aaStats(world: World, aa: string, n: number, seeds: number) {
  let kills = 0, ammoK = 0, lost = 0;
  for (let s = 1; s <= seeds; s++) {
    const r = aaDuel(world, aa, n, s);
    lost += r.aaLost;
    if (r.killed) { kills++; ammoK += r.ammoLeft; }
  }
  return { killRate: kills / seeds, ammoLeftWhenKilled: kills ? ammoK / kills : NaN, aaLostAvg: lost / seeds };
}

/**
 * Wave spawning. Unit k of group g in wave w spawns at `w.at + k * g.interval` at the wave's
 * spawn point. Progress lives in state.waveProgress[w].spawned[g]. Wave units cost nothing.
 */
import type { SimContext } from './types';
import { spawnUnit } from './economy';

const EPS = 1e-9;

export function updateWaves(ctx: SimContext): void {
  const st = ctx.state;
  ctx.world.waves.forEach((wave, wi) => {
    if (st.time + EPS < wave.at) return;
    const prog = (st.waveProgress[wi] ??= { spawned: wave.groups.map(() => 0) });
    const sp = ctx.world.map.spawns.find((s) => s.id === wave.spawnId);
    if (!sp) return;
    wave.groups.forEach((g, gi) => {
      while ((prog.spawned[gi] ?? 0) < g.count && st.time + EPS >= wave.at + (prog.spawned[gi] ?? 0) * g.interval) {
        prog.spawned[gi] = (prog.spawned[gi] ?? 0) + 1;
        spawnUnit(ctx, wave.side, g.unitId, { x: sp.x, y: sp.y });
      }
    });
  });
}

/** True when every group of every wave has spawned all its units. */
export function wavesExhausted(ctx: SimContext): boolean {
  return ctx.world.waves.every((w, wi) =>
    w.groups.every((g, gi) => (ctx.state.waveProgress[wi]?.spawned[gi] ?? 0) >= g.count));
}

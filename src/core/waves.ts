/**
 * Wave spawning. Unit k of group g in wave w spawns at `w.at + k * g.interval` at the wave's
 * spawn point. Progress lives in state.waveProgress[w].spawned[g]. Wave units cost nothing.
 *
 * Wave builds (`wave.builds`) are placed for the wave side on the first tick with time ≥ wave.at
 * (derived from state.time alone, so no extra saved state): free, construction starts (not instant),
 * placement checked with canPlace (build zones and needsResource apply); a blocked spot is skipped with a
 * 'commandRejected' event carrying a synthetic 'build' command.
 */
import type { Command, SimContext } from './types';
import { ownPlanAt, placeStructure, spawnUnit, terrainWorkAt } from './economy';
import { footprint } from './defs';
import { canPlace } from './grid';

const EPS = 1e-9;

export function updateWaves(ctx: SimContext): void {
  const st = ctx.state;
  ctx.world.waves.forEach((wave, wi) => {
    if (st.time + EPS < wave.at) return;
    if (wave.builds.length && (st.tick === 0 || (st.tick - 1) * ctx.dt + EPS < wave.at)) placeBuilds(ctx, wi);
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

function placeBuilds(ctx: SimContext, wi: number): void {
  const wave = ctx.world.waves[wi];
  for (const b of wave.builds) {
    const command: Command = { type: 'build', side: wave.side, defId: b.defId, x: b.x, y: b.y };
    const fp = footprint(ctx.defs, b.defId);
    if (!fp) { ctx.events.push({ type: 'commandRejected', command, reason: 'unknown structure' }); continue; }
    if (!canPlace(ctx.grid, ctx.defs, ctx.world, wave.side, b.x, b.y, fp.w, fp.h, b.defId) ||
        ownPlanAt(ctx, wave.side, b.x, b.y, fp.w, fp.h) || // 14a: own plans reserve their spot
        terrainWorkAt(ctx, b.x, b.y, fp.w, fp.h)) { // phase 16: terrain work sites aren't in the grid
      ctx.events.push({ type: 'commandRejected', command, reason: 'cannot place here' });
      continue;
    }
    placeStructure(ctx, wave.side, b.defId, b.x, b.y, false);
  }
}

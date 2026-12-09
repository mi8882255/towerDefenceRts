/**
 * Simulation orchestrator. One step() = one fixed tick:
 * commands → economy → waves → logistics → units → combat → projectiles → outcome.
 */
import type { Side, World } from './schema';
import type { Command, DefIndex, GameEvent, GameState, Grid, SimContext } from './types';
import { buildDefIndex } from './defs';
import { createGrid } from './grid';
import { makeRng } from './rng';
import { SpatialHash } from './spatial';
import { applyCommand, placeStructure, updateEconomy } from './economy';
import { updateWaves, wavesExhausted } from './waves';
import { updateLogistics } from './logistics';
import { updateUnits } from './movement';
import { updateCombat, updateProjectiles } from './combat';

const SPATIAL_CELL = 4;

export class Simulation {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  state: GameState;
  private queue: Command[] = [];
  private spatial = new SpatialHash(SPATIAL_CELL);
  /** sides that had an HQ at game start (only those can lose by HQ destruction) */
  private hadHq: Record<Side, boolean> = { player: false, enemy: false };

  constructor(world: World, seed = 1) {
    this.world = world;
    this.defs = buildDefIndex(world);
    this.grid = createGrid(world, this.defs);
    this.state = {
      tick: 0,
      time: 0,
      nextId: 1,
      rngState: seed | 0,
      entities: {},
      projectiles: [],
      sides: {
        player: { money: world.rules.startMoney.player, researched: [], researching: [] },
        enemy: { money: world.rules.startMoney.enemy, researched: [], researching: [] },
      },
      waveProgress: world.waves.map((w) => ({ spawned: w.groups.map(() => 0) })),
      outcome: 'playing',
    };
    const ctx = this.context([]);
    for (const s of world.map.structures) placeStructure(ctx, s.side, s.defId, s.x, s.y, true);
    for (const side of ['player', 'enemy'] as const) this.hadHq[side] = this.hasHq(side);
  }

  enqueue(cmd: Command): void {
    this.queue.push(cmd);
  }

  private context(events: GameEvent[]): SimContext {
    return {
      world: this.world, defs: this.defs, grid: this.grid, state: this.state,
      dt: 1 / this.world.rules.tickRate, events, rng: makeRng(this.state),
    };
  }

  private rebuildSpatial(): void {
    this.spatial.clear();
    for (const e of Object.values(this.state.entities)) this.spatial.insert(e);
  }

  private hasHq(side: Side): boolean {
    return Object.values(this.state.entities).some((e) =>
      e.side === side && e.kind === 'building' && this.defs.buildings.get(e.defId)?.kind === 'hq');
  }

  step(): GameEvent[] {
    if (this.state.outcome !== 'playing') return [];
    const events: GameEvent[] = [];
    const ctx = this.context(events);

    const cmds = this.queue;
    this.queue = [];
    for (const c of cmds) applyCommand(ctx, c);

    updateEconomy(ctx);
    updateWaves(ctx);
    updateLogistics(ctx);
    this.rebuildSpatial();
    updateUnits(ctx, this.spatial);
    this.rebuildSpatial();
    updateCombat(ctx, this.spatial);
    updateProjectiles(ctx, this.spatial);

    this.checkOutcome(ctx);
    this.state.tick++;
    this.state.time = this.state.tick * ctx.dt;
    return events;
  }

  private checkOutcome(ctx: SimContext): void {
    let outcome: GameState['outcome'] = 'playing';
    if (this.hadHq.player && !this.hasHq('player')) outcome = 'lost';
    else if (this.hadHq.enemy && !this.hasHq('enemy')) outcome = 'won';
    else if (this.world.rules.winOnWavesCleared && this.world.waves.some((w) => w.side === 'enemy') &&
      wavesExhausted(ctx) &&
      !Object.values(this.state.entities).some((e) => e.side === 'enemy' && e.kind === 'unit' &&
        this.defs.units.get(e.defId)?.behavior !== 'supply')) {
      outcome = 'won';
    }
    if (outcome !== 'playing') {
      this.state.outcome = outcome;
      ctx.events.push({ type: 'outcome', outcome });
    }
  }

  run(seconds: number): GameEvent[] {
    const n = Math.round(seconds * this.world.rules.tickRate);
    const out: GameEvent[] = [];
    for (let i = 0; i < n && this.state.outcome === 'playing'; i++) out.push(...this.step());
    return out;
  }
}

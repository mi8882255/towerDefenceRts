/**
 * Simulation orchestrator. One step() = one fixed tick:
 * commands (sides in coinSide order) → [phase 24: paused → pause bookkeeping + outcome only] → queues (same order) → production (same order) → economy → construction → upkeep (income, repair) → waves → transports → formations → logistics → sustain → units → combat → projectiles → outcome.
 */
import type { Side, World } from './schema';
import type { Command, DefIndex, GameEvent, GameState, Grid, SimContext } from './types';
import { buildDefIndex } from './defs';
import { createGrid, occupy, resetTerrain } from './grid';
import { makeRng } from './rng';
import { SpatialHash } from './spatial';
import { applyCommand, placeStructure, updateEconomy, updateProduction, updateQueue } from './economy';
import { isTerrainWork } from './stats';
import { updateConstruction } from './construction';
import { updateUpkeep } from './upkeep';
import { updateWaves, wavesExhausted } from './waves';
import { updateLogistics } from './logistics';
import { updateFormations } from './formations';
import { updateTransports } from './transport';
import { updateUnits } from './movement';
import { outOfBattle, updateSustain } from './sustain';
import { updateCombat, updateProjectiles } from './combat';
import { endAgreed, updatePause } from './planning';
import { scoreVerdict } from './score';

const SPATIAL_CELL = 4;
/** Unit behaviours that don't count as remaining enemies for the waves-cleared win. */
const NON_COMBAT = new Set(['supply', 'engineer']);

/** GameState plus bookkeeping not yet in the contract (see syncGridVersion). */
type SavedState = GameState & { gridVersion?: number };

/**
 * Per-tick fair coin from (rngState, tick), without advancing the RNG: the side that goes first where
 * the two sides' actions are applied one after the other (ARCHITECTURE 11f).
 */
export function coinSide(st: GameState): Side {
  let h = (st.rngState ^ Math.imul(st.tick + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return h & 1 ? 'enemy' : 'player';
}

export class Simulation {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  state: GameState;
  private queue: Command[] = [];
  private spatial = new SpatialHash(SPATIAL_CELL);
  /** sides that had an HQ at game start (only those can lose by HQ destruction); derived from the world */
  private hadHq: Record<Side, boolean>;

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
      danger: { player: [], enemy: [] },
    };
    const ctx = this.context([]);
    for (const s of world.map.structures) placeStructure(ctx, s.side, s.defId, s.x, s.y, true);
    this.hadHq = { player: false, enemy: false };
    for (const s of world.map.structures) {
      if (this.defs.buildings.get(s.defId)?.kind === 'hq') this.hadHq[s.side] = true;
    }
    this.syncGridVersion();
  }

  /** Builds a simulation that continues from a saved state (deep-copied). */
  static fromState(world: World, state: GameState): Simulation {
    const sim = new Simulation(world);
    sim.loadState(state);
    return sim;
  }

  /**
   * Replaces the current state with a deep copy of `state` (e.g. JSON from a save).
   * The grid occupancy is rebuilt from structure entities. Pending commands (enqueued, not yet stepped) are
   * kept (12c.3): they apply on the next step of the loaded state, as if enqueued after the load. They are not
   * part of GameState — a save taken between enqueue and step must persist pendingCommands() itself.
   */
  loadState(state: GameState): void {
    const st = structuredClone(state) as SavedState;
    st.danger ??= { player: [], enemy: [] };
    this.state = st;
    // Phase 16: the map with the finished terrain works of this state (none = the plain map, e.g. a restart).
    resetTerrain(this.grid, this.world, this.defs, st.terrainEdits);
    this.grid.occupancy.fill(0);
    const ctx = this.context([]);
    for (const e of Object.values(st.entities)) {
      // 14a: plans don't block; phase 16: terrain works neither
      if (e.tile && !e.planned && !isTerrainWork(ctx, e)) occupy(this.grid, e.id, e.tile.x, e.tile.y, e.tile.w, e.tile.h);
    }
    // Paths remember the grid version they were computed for, so the version must survive too.
    if (typeof st.gridVersion === 'number') {
      this.grid.version = st.gridVersion;
    } else {
      let v = 0;
      for (const e of Object.values(st.entities)) v = Math.max(v, e.pathVersion ?? 0);
      this.grid.version = v;
    }
  }

  /**
   * Mirrors grid.version into the state so saves restore it exactly.
   */
  private syncGridVersion(): void {
    (this.state as SavedState).gridVersion = this.grid.version;
  }

  enqueue(cmd: Command): void {
    this.queue.push(cmd);
  }

  /** Commands enqueued but not yet applied (a copy), e.g. to persist them with a mid-tick save. */
  pendingCommands(): Command[] {
    return structuredClone(this.queue);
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
      e.side === side && e.kind === 'building' && !e.planned && this.defs.buildings.get(e.defId)?.kind === 'hq');
  }

  step(): GameEvent[] {
    if (this.state.outcome !== 'playing') return [];
    const events: GameEvent[] = [];
    const ctx = this.context(events);

    const cmds = this.queue;
    this.queue = [];
    // Commands of the two sides apply in a per-tick seeded order, not in enqueue order (lockstep always
    // enqueues player first): whose command gets a contested build tile is a coin flip (ARCHITECTURE 11f).
    const first = coinSide(this.state);
    for (const c of cmds) if (c.side === first) applyCommand(ctx, c);
    for (const c of cmds) if (c.side !== first) applyCommand(ctx, c);
    // Phase 24: a planning pause (incl. one a command of this frame started) — pause bookkeeping only: no system runs,
    // tick / time stay, pausedFrames counts the frame. Ending by score ("Enough" from both) is checked during a pause too.
    if (this.state.pause) {
      updatePause(ctx);
      this.state.pausedFrames = (this.state.pausedFrames ?? 0) + 1;
      this.checkOutcome(ctx, true);
      this.syncGridVersion();
      return events;
    }
    // Phase 12: each side's queue (commands waiting for money), same order.
    updateQueue(ctx, first);
    updateQueue(ctx, first === 'player' ? 'enemy' : 'player');
    // Phase 13b: timed unit production (units appear in the same coin order).
    updateProduction(ctx, first);
    updateProduction(ctx, first === 'player' ? 'enemy' : 'player');

    updateEconomy(ctx);
    updateConstruction(ctx);
    updateUpkeep(ctx);
    updateWaves(ctx);
    updateTransports(ctx); // phase 20a: reserved / emptied transports, riders follow
    updateFormations(ctx); // phase 25: triggers, formation tasks → orders (no-op without formations)
    updateLogistics(ctx);
    updateSustain(ctx);
    this.rebuildSpatial();
    updateUnits(ctx, this.spatial);
    this.rebuildSpatial();
    updateCombat(ctx, this.spatial);
    updateProjectiles(ctx, this.spatial);

    this.checkOutcome(ctx);
    this.state.tick++;
    this.state.time = this.state.tick * ctx.dt;
    this.syncGridVersion();
    return events;
  }

  /** `paused`: a paused frame (time does not advance; otherwise the time after this step counts for the limit). */
  private checkOutcome(ctx: SimContext, paused = false): void {
    let outcome: GameState['outcome'] = 'playing';
    let endedBy: GameState['endedBy'];
    const lostHq = (side: Side) => this.hadHq[side] && !this.hasHq(side);
    const pLost = lostHq('player'), eLost = lostHq('enemy');
    // Both HQs fell on the same tick (simultaneous fire): the per-tick coin decides, not the side.
    if (pLost && eLost) outcome = coinSide(this.state) === 'player' ? 'won' : 'lost';
    else if (pLost) outcome = 'lost';
    else if (eLost) outcome = 'won';
    else if (this.world.rules.winOnWavesCleared && this.world.waves.some((w) => w.side === 'enemy') &&
      wavesExhausted(ctx) &&
      // Retreating / rearming enemy units don't hold the win back.
      !Object.values(this.state.entities).some((e) => e.side === 'enemy' && e.kind === 'unit' && !outOfBattle(e) &&
        !NON_COMBAT.has(this.defs.units.get(e.defId)?.behavior ?? ''))) {
      outcome = 'won';
    } else {
      // Phase 24: time limit (state.time after this step ≥ rules.limit.time), then "Enough" asked by both sides.
      const limit = this.world.rules.limit;
      const now = paused ? this.state.time : (this.state.tick + 1) * ctx.dt;
      if (limit && limit.time > 0 && now >= limit.time - 1e-9) {
        outcome = limit.onTime === 'draw' ? 'draw' : scoreVerdict(ctx);
        endedBy = 'time';
      } else if (endAgreed(this.state)) {
        outcome = scoreVerdict(ctx);
        endedBy = 'agreed';
      }
    }
    if (outcome !== 'playing') {
      this.state.outcome = outcome;
      if (endedBy) this.state.endedBy = endedBy;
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

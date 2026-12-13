/**
 * AiRunner: drives an AiController from the game loop (outside the deterministic core).
 * Call onStep(events) after every sim.step(): every `thinkInterval` seconds of SIM time it builds
 * the view, awaits think() and enqueues the commands; a think still in flight makes it skip the
 * next one. It also turns the outcome of AI commands into chat messages.
 */
import type { Side } from '../core/schema';
import type { Command, GameEvent } from '../core/types';
import { respondToPause } from './pause';
import { buildAiView } from './view';
import type { AiMode } from './settings';
import type { AiController, AiSimRef } from './types';

export type ChatKind = 'ai' | 'system' | 'error';
export interface ChatMessage {
  kind: ChatKind;
  text: string;
  /** game time, s */
  time: number;
  /** speaker shown before 'ai' messages (default: the panel's speaker) */
  who?: string;
}

export interface AiRunnerSim extends AiSimRef {
  enqueue(cmd: Command): void;
}

export interface AiRunnerOptions {
  sim: AiRunnerSim;
  side?: Side;
  mode: AiMode;
  controller: AiController;
  /** seconds of game time between thinks */
  thinkInterval: number;
  onMessage?: (m: ChatMessage) => void;
  /** name used in chat / system messages (default 'Enemy') */
  label?: string;
  /** speaker of 'ai' messages (default: unset, the chat panel's own speaker) */
  speaker?: string;
  /** first think after this many seconds (default min(3, interval)) */
  firstThinkAfter?: number;
}

export interface AiRunnerStats {
  mode: AiMode;
  thinks: number;
  /** thinks skipped because the previous one was still running */
  skipped: number;
  /** commands enqueued / rejected by the simulation / dropped by the LLM validator */
  commands: number;
  rejected: number;
  dropped: number;
  /** thinks answered by the fallback controller */
  fallbacks: number;
  lastLatencyMs: number;
  lastError: string;
  lastRejectReasons: string[];
}

export class AiRunner {
  readonly side: Side;
  readonly label: string;
  readonly stats: AiRunnerStats;
  private nextAt: number;
  private busy = false;
  private disposed = false;
  private pending = new Set<Command>();
  private failing = false;

  constructor(private opts: AiRunnerOptions) {
    this.side = opts.side ?? 'enemy';
    this.label = opts.label ?? 'Enemy';
    this.stats = {
      mode: opts.mode, thinks: 0, skipped: 0, commands: 0, rejected: 0, dropped: 0, fallbacks: 0,
      lastLatencyMs: 0, lastError: '', lastRejectReasons: [],
    };
    this.nextAt = opts.sim.state.time + (opts.firstThinkAfter ?? Math.min(3, opts.thinkInterval));
    const income = opts.sim.world.rules.income[this.side];
    if (!(income > 0)) {
      this.msg('system', `${this.label} AI has no income in this world (rules.income.${this.side} = ${income}): it can only spend its starting money and bounties.`);
    }
  }

  get thinking(): boolean {
    return this.busy;
  }

  dispose(): void {
    this.disposed = true;
  }

  private msg(kind: ChatKind, text: string): void {
    const m: ChatMessage = { kind, text, time: this.opts.sim.state.time };
    if (kind === 'ai' && this.opts.speaker) m.who = this.opts.speaker;
    this.opts.onMessage?.(m);
  }

  /** Call after each simulation step with that step's events. */
  onStep(events: GameEvent[]): void {
    if (this.disposed) return;
    if (this.pending.size) this.settle(events);
    const st = this.opts.sim.state;
    // phase 24c: planning-pause / "Enough" answers every frame (game time stands still in a pause), not via the controller
    for (const c of respondToPause(st, this.side)) this.opts.sim.enqueue(c);
    if (st.outcome !== 'playing' || st.time < this.nextAt) return;
    this.nextAt = st.time + this.opts.thinkInterval;
    if (this.busy) {
      this.stats.skipped++;
      return;
    }
    void this.think();
  }

  /** Runs one think now (tests / tools); resolves when its commands are enqueued. */
  async think(): Promise<void> {
    if (this.busy || this.disposed) return;
    this.busy = true;
    const { sim, controller } = this.opts;
    try {
      const view = buildAiView(sim, this.side);
      const d = await controller.think(view);
      if (this.disposed) return;
      this.stats.thinks++;
      const meta = d.meta;
      if (meta?.latencyMs !== undefined) this.stats.lastLatencyMs = meta.latencyMs;
      if (meta?.source === 'fallback') {
        this.stats.fallbacks++;
        this.stats.lastError = meta.error ?? '';
        if (!this.failing) {
          this.failing = true;
          this.msg('error', `LLM AI unavailable (${meta.error ?? 'error'}) — the scripted AI plays instead until it answers again.`);
        }
      } else if (meta?.source === 'llm' && !meta.error && this.failing) {
        this.failing = false;
        this.msg('system', 'LLM AI is back online.');
      }
      if (meta?.dropped?.length) {
        this.stats.dropped += meta.dropped.length;
        // over-budget wishes are routine for an LLM: count them, don't spam the chat
        const bad = meta.dropped.filter((r) => !/cannot afford/.test(r));
        if (bad.length) this.msg('system', `AI: ignored ${bad.length} invalid command(s): ${bad.slice(0, 3).join('; ')}`);
      }
      if (d.say) this.msg('ai', d.say);
      for (const c of d.commands) {
        if (c.side !== this.side) continue; // controllers must only command their own side
        sim.enqueue(c);
        this.pending.add(c);
        this.stats.commands++;
      }
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      this.stats.lastError = m;
      if (!this.failing) {
        this.failing = true;
        this.msg('error', `AI error: ${m}`);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Matches enqueued commands with the step's rejections and reports what the AI did. */
  private settle(events: GameEvent[]): void {
    const rejected = new Map<Command, string>();
    for (const ev of events) if (ev.type === 'commandRejected' && this.pending.has(ev.command)) rejected.set(ev.command, ev.reason);
    const { defs } = this.opts.sim;
    const built: string[] = [];
    const sent: Record<string, number> = {};
    const research: string[] = [];
    for (const c of this.pending) {
      if (rejected.has(c)) continue;
      if (c.type === 'build') built.push((defs.towers.get(c.defId) ?? defs.buildings.get(c.defId))?.name ?? c.defId);
      else if (c.type === 'spawnUnit') { const n = defs.units.get(c.unitId)?.name ?? c.unitId; sent[n] = (sent[n] ?? 0) + 1; }
      else if (c.type === 'research') research.push(defs.upgrades.get(c.upgradeId)?.name ?? c.upgradeId);
    }
    this.pending.clear();
    if (built.length) this.msg('system', `${this.label} started building ${built.join(', ')}.`);
    const nSent = Object.values(sent).reduce((a, b) => a + b, 0);
    if (nSent) this.msg('system', `${this.label} sent ${nSent} unit(s): ${Object.entries(sent).map(([n, k]) => (k > 1 ? `${k}× ${n}` : n)).join(', ')}.`);
    if (research.length) this.msg('system', `${this.label} started research: ${research.join(', ')}.`);
    if (rejected.size) {
      this.stats.rejected += rejected.size;
      const reasons: Record<string, number> = {};
      for (const r of rejected.values()) reasons[r] = (reasons[r] ?? 0) + 1;
      this.stats.lastRejectReasons = Object.keys(reasons);
      this.msg('system', `${this.label} AI: ${rejected.size} command(s) rejected (${Object.entries(reasons).map(([r, k]) => (k > 1 ? `${r} ×${k}` : r)).join(', ')}).`);
    }
  }
}

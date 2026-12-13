/**
 * Deterministic lockstep (phase 8b). Both clients run the same Simulation; only commands travel.
 *
 * Before stepping tick T a client sends its input for tick T + inputDelay (even when empty), so
 * every tick has exactly one input packet per side. Tick T executes only when both packets for T
 * are present (ticks < inputDelay are implicitly empty); commands are enqueued player first,
 * then enemy (the core applies the two sides in a per-tick seeded order, so this gives no edge;
 * ARCHITECTURE 11f). Every `hashInterval` ticks both sides exchange stateHash() to detect desyncs.
 * Transport-agnostic: `send` and `receive` carry protocol messages (see protocol.ts).
 * Phase 24: inputs are keyed by frame = tick + pausedFrames (a planning pause steps frames without advancing the tick); the
 * protocol's `tick` fields (input / hash) carry this frame. Without pauses frame = tick.
 */
import type { Side } from '../core/schema';
import type { Command, GameEvent, GameState } from '../core/types';
import { stateHash } from '../core/hash';
import { HASH_INTERVAL, INPUT_DELAY, otherSide, type ClientMsg, type ServerMsg } from './protocol';

export interface LockstepSim {
  state: GameState;
  enqueue(cmd: Command): void;
  step(): GameEvent[];
}

export interface LockstepOptions {
  sim: LockstepSim;
  localSide: Side;
  send: (m: ClientMsg) => void;
  inputDelay?: number;
  hashInterval?: number;
  onDesync?: (tick: number, local: number, remote: number) => void;
  onChat?: (text: string) => void;
  onPeerLeft?: () => void;
  onError?: (message: string) => void;
}

const MAX_CMDS_PER_TICK = 64;

/** Phase 24: the lockstep frame index of a state (tick + frames stepped while paused). */
export function frameOf(state: GameState): number {
  return state.tick + (state.pausedFrames ?? 0);
}

export class Lockstep {
  readonly localSide: Side;
  readonly remoteSide: Side;
  readonly inputDelay: number;
  readonly hashInterval: number;
  /** first detected desync (null = in sync so far) */
  desync: { tick: number; local: number; remote: number } | null = null;
  /** number of hash checks that matched */
  hashChecks = 0;
  peerLeft = false;
  private local: Command[] = [];
  private inputs = new Map<number, Partial<Record<Side, Command[]>>>();
  /** highest tick whose local input has been sent */
  private sentThrough: number;
  private localHashes = new Map<number, number>();
  private remoteHashes = new Map<number, number>();
  /** ticks before this one need no packets (start tick + delay) */
  private firstTick: number;

  constructor(private opts: LockstepOptions) {
    this.localSide = opts.localSide;
    this.remoteSide = otherSide(opts.localSide);
    this.inputDelay = Math.max(1, opts.inputDelay ?? INPUT_DELAY);
    this.hashInterval = Math.max(1, opts.hashInterval ?? HASH_INTERVAL);
    this.firstTick = frameOf(opts.sim.state) + this.inputDelay;
    this.sentThrough = this.firstTick - 1;
  }

  /** Buffers a local command; it is sent with the next input packet. Commands for the other side are dropped. */
  queue(cmd: Command): void {
    if (cmd.side !== this.localSide) return;
    this.local.push(cmd);
  }

  /** Sends the local input packets due up to the current tick + delay. */
  flush(): void {
    const due = frameOf(this.opts.sim.state) + this.inputDelay;
    while (this.sentThrough < due) {
      const tick = ++this.sentThrough;
      const cmds = this.local.splice(0, MAX_CMDS_PER_TICK);
      this.slot(tick)[this.localSide] = cmds;
      this.opts.send({ t: 'input', tick, cmds });
    }
  }

  private slot(tick: number): Partial<Record<Side, Command[]>> {
    let s = this.inputs.get(tick);
    if (!s) this.inputs.set(tick, (s = {}));
    return s;
  }

  private has(tick: number, side: Side): boolean {
    if (tick < this.firstTick) return true;
    return this.inputs.get(tick)?.[side] !== undefined;
  }


  /** True when the current tick can execute (flushes local input first). */
  ready(): boolean {
    if (this.peerLeft || this.opts.sim.state.outcome !== 'playing') return false;
    this.flush();
    const t = frameOf(this.opts.sim.state);
    return this.has(t, 'player') && this.has(t, 'enemy');
  }

  /** Which side's packet the current tick is waiting for, or null. */
  waitingFor(): Side | null {
    const t = frameOf(this.opts.sim.state);
    if (!this.has(t, this.remoteSide)) return this.remoteSide;
    if (!this.has(t, this.localSide)) return this.localSide;
    return null;
  }

  /** Executes the current tick if both inputs are present; returns its events, or null when stalled. */
  step(): GameEvent[] | null {
    if (!this.ready()) return null;
    const { sim } = this.opts;
    const t = frameOf(sim.state);
    const slot = this.inputs.get(t);
    this.inputs.delete(t);
    for (const c of slot?.player ?? []) sim.enqueue(c);
    for (const c of slot?.enemy ?? []) sim.enqueue(c);
    const events = sim.step();
    const now = frameOf(sim.state);
    if (now % this.hashInterval === 0) {
      const h = stateHash(sim.state);
      this.localHashes.set(now, h);
      this.opts.send({ t: 'hash', tick: now, hash: h });
      this.checkHash(now);
    }
    return events;
  }

  private checkHash(tick: number): void {
    const a = this.localHashes.get(tick);
    const b = this.remoteHashes.get(tick);
    if (a === undefined || b === undefined) return;
    this.localHashes.delete(tick);
    this.remoteHashes.delete(tick);
    if (a === b) {
      this.hashChecks++;
    } else if (!this.desync) {
      this.desync = { tick, local: a, remote: b };
      this.opts.onDesync?.(tick, a, b);
    }
  }

  /** Feeds a message from the relay; returns false for messages the lockstep doesn't handle. */
  receive(m: ServerMsg): boolean {
    switch (m.t) {
      case 'input': {
        if (!Number.isInteger(m.tick) || !Array.isArray(m.cmds)) return true;
        if (m.tick < frameOf(this.opts.sim.state)) return true; // stale / duplicate
        const slot = this.slot(m.tick);
        if (slot[this.remoteSide] !== undefined) return true;
        slot[this.remoteSide] = m.cmds
          .filter((c) => c && typeof c === 'object' && c.side === this.remoteSide)
          .slice(0, MAX_CMDS_PER_TICK);
        return true;
      }
      case 'hash':
        if (Number.isInteger(m.tick) && typeof m.hash === 'number') {
          this.remoteHashes.set(m.tick, m.hash);
          this.checkHash(m.tick);
        }
        return true;
      case 'chat':
        if (typeof m.text === 'string') this.opts.onChat?.(m.text.slice(0, 500));
        return true;
      case 'peerLeft':
        this.peerLeft = true;
        this.opts.onPeerLeft?.();
        return true;
      case 'error':
        this.opts.onError?.(m.message);
        return true;
      default:
        return false;
    }
  }

  sendChat(text: string): void {
    const t = text.trim().slice(0, 500);
    if (t) this.opts.send({ t: 'chat', text: t });
  }
}

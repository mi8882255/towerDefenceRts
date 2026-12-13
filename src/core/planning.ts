/**
 * Phase 24: planning pauses and the "Enough" request (commands pause / pauseRequest / endByScore, per-frame pause bookkeeping).
 *
 * While state.pause is set, Simulation.step() applies commands, then calls updatePause and nothing else (no system runs,
 * tick / time stay, pausedFrames grows). A pause started by a command of this frame takes effect in this very frame.
 *   budget   `pause start` (needs own budget left): the starter is not ready, the other side is; every frame each side that is
 *            not ready spends dt of its budget, at 0 it is forced ready; the other side may `unready` (plans on its own budget).
 *   request  `pauseRequest ask` + the other side's `accept`: free, both not ready, `left` = requestSeconds counts down; `ask`
 *            during it asks for an extension, `accept` adds requestSeconds. Ends when both are ready or `left` reaches 0.
 *   resume   set by the "continue later" loader (startResumePause): free, no timer, ends when both are ready.
 * All pause transitions (forced ready, timer, both ready → resumed) happen in updatePause, so the frame that ends a pause is
 * still a paused frame; systems run again from the next frame.
 */
import type { Side } from './schema';
import type { Command, GameState, PauseState, SimContext } from './types';
import { scoreRulesOn } from './score';

const other = (s: Side): Side => (s === 'player' ? 'enemy' : 'player');
const SIDES: Side[] = ['player', 'enemy'];

/** Planning budget left for `side`, seconds (missing state.pauseBudget = the full rules budget). */
export function pauseBudgetLeft(ctx: SimContext, side: Side): number {
  return ctx.state.pauseBudget?.[side] ?? ctx.world.rules.planning.budget;
}

function beginPause(ctx: SimContext, pause: PauseState): void {
  ctx.state.pause = pause;
  delete ctx.state.pauseRequest;
  ctx.events.push(pause.by ? { type: 'paused', kind: pause.kind, by: pause.by } : { type: 'paused', kind: pause.kind });
}

function endPause(ctx: SimContext): void {
  delete ctx.state.pause;
  ctx.events.push({ type: 'resumed' });
}

/**
 * The "continue later" loader: the loaded game starts in a 'resume' pause (both not ready, no timer) until both sides say
 * `pause ready`. Works whatever rules.planning says (the ready command needs only a running pause).
 */
export function startResumePause(state: GameState): void {
  state.pause = { kind: 'resume', ready: { player: false, enemy: false } };
  delete state.pauseRequest;
}

/** `pause` command: start a budget pause / ready / unready. */
export function pauseCommand(ctx: SimContext, cmd: Extract<Command, { type: 'pause' }>): string | null {
  const st = ctx.state;
  const p = st.pause;
  if (cmd.action === 'start') {
    if (!ctx.world.rules.planning?.enabled) return 'planning pauses disabled';
    if (p) return 'pause already running';
    if (pauseBudgetLeft(ctx, cmd.side) <= 0) return 'no pause budget left';
    st.pauseBudget ??= { player: ctx.world.rules.planning.budget, enemy: ctx.world.rules.planning.budget };
    const ready = { player: true, enemy: true };
    ready[cmd.side] = false;
    beginPause(ctx, { kind: 'budget', by: cmd.side, ready });
    return null;
  }
  if (!p) return 'no pause running';
  if (cmd.action === 'ready') {
    p.ready[cmd.side] = true;
    return null;
  }
  if (cmd.action === 'unready') {
    if (p.kind === 'budget' && pauseBudgetLeft(ctx, cmd.side) <= 0) return 'no pause budget left';
    p.ready[cmd.side] = false;
    return null;
  }
  return 'unknown command';
}

/** `pauseRequest` command: ask for an agreed pause (or an extension of the running one) / accept / decline. */
export function pauseRequestCommand(ctx: SimContext, cmd: Extract<Command, { type: 'pauseRequest' }>): string | null {
  const st = ctx.state;
  const rules = ctx.world.rules.planning;
  if (!rules?.enabled) return 'planning pauses disabled';
  const p = st.pause;
  if (p && p.kind !== 'request') return 'pause already running';
  switch (cmd.action) {
    case 'ask':
      if (p) {
        if (p.extendBy === other(cmd.side)) { p.left = (p.left ?? 0) + rules.requestSeconds; delete p.extendBy; return null; }
        p.extendBy = cmd.side;
        ctx.events.push({ type: 'pauseAsked', side: cmd.side, what: 'extend' });
        return null;
      }
      // both asked: as good as an accept
      if (st.pauseRequest === other(cmd.side)) {
        beginPause(ctx, { kind: 'request', by: st.pauseRequest, ready: { player: false, enemy: false }, left: rules.requestSeconds });
        return null;
      }
      st.pauseRequest = cmd.side;
      ctx.events.push({ type: 'pauseAsked', side: cmd.side, what: 'pause' });
      return null;
    case 'accept':
      if (p) {
        if (p.extendBy !== other(cmd.side)) return 'no pause request';
        p.left = (p.left ?? 0) + rules.requestSeconds;
        delete p.extendBy;
        return null;
      }
      if (st.pauseRequest !== other(cmd.side)) return 'no pause request';
      beginPause(ctx, { kind: 'request', by: st.pauseRequest, ready: { player: false, enemy: false }, left: rules.requestSeconds });
      return null;
    case 'decline':
      // the other side's request is refused, or the asker takes its own back
      if (p) {
        if (p.extendBy === undefined) return 'no pause request';
        delete p.extendBy;
        return null;
      }
      if (st.pauseRequest === undefined) return 'no pause request';
      delete st.pauseRequest;
      return null;
  }
  return 'unknown command';
}

/** `endByScore` command ("Enough"): the game ends with a score verdict once both sides asked (Simulation.checkOutcome). */
export function endByScoreCommand(ctx: SimContext, cmd: Extract<Command, { type: 'endByScore' }>): string | null {
  const st = ctx.state;
  if (!scoreRulesOn(ctx.world.rules)) return 'score ending disabled';
  const list = st.endRequest ?? [];
  if (cmd.action === 'ask') {
    if (list.includes(cmd.side)) return null;
    st.endRequest = SIDES.filter((s) => s === cmd.side || list.includes(s));
    ctx.events.push({ type: 'pauseAsked', side: cmd.side, what: 'end' });
    return null;
  }
  if (cmd.action === 'cancel') {
    const rest = list.filter((s) => s !== cmd.side);
    if (rest.length) st.endRequest = rest;
    else delete st.endRequest;
    return null;
  }
  return 'unknown command';
}

/** Both sides asked to end by score. */
export function endAgreed(st: GameState): boolean {
  return !!st.endRequest && SIDES.every((s) => st.endRequest!.includes(s));
}

/** One paused frame of bookkeeping (after the frame's commands): budget drain / forced ready, request timer, resume. */
export function updatePause(ctx: SimContext): void {
  const st = ctx.state;
  const p = st.pause;
  if (!p) return;
  if (p.kind === 'budget') {
    const budget = (st.pauseBudget ??= { player: ctx.world.rules.planning.budget, enemy: ctx.world.rules.planning.budget });
    for (const s of SIDES) {
      if (p.ready[s]) continue;
      budget[s] -= ctx.dt;
      if (budget[s] <= 1e-9) { budget[s] = 0; p.ready[s] = true; }
    }
  } else if (p.kind === 'request') {
    p.left = (p.left ?? 0) - ctx.dt;
    if (p.left <= 1e-9) { endPause(ctx); return; }
  }
  if (p.ready.player && p.ready.enemy) endPause(ctx);
}

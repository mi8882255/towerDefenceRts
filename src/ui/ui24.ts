/** Phase 24b: pure UI helpers for planning pauses, the time limit, "Enough" and the score summary. No DOM. */
import { scoreOf } from '../core/score';
import type { RulesDef as Rules, Side } from '../core/schema';
import type { DefIndex, GameState, Outcome, ScoreBreakdown } from '../core/types';

/** rules.planning.enabled */
export function planningOn(rules: Pick<Rules, 'planning'> | undefined): boolean {
  return !!rules?.planning?.enabled;
}
/** rules.limit.time > 0 */
export function limitOn(rules: Pick<Rules, 'limit'> | undefined): boolean {
  return (rules?.limit?.time ?? 0) > 0;
}
/** Score is tracked (core keeps state.score only then) -> the summary and "Enough" make sense. */
export function scoreOn(rules: Pick<Rules, 'planning' | 'limit'> | undefined, state?: Pick<GameState, 'score'>): boolean {
  return planningOn(rules) || limitOn(rules) || !!state?.score;
}

/** m:ss, or h:mm:ss from one hour; negative / NaN -> 0:00 */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const ss = r.toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Planning budget left of a side, seconds (missing in the state = the full rules.planning.budget). */
export function budgetLeft(state: Pick<GameState, 'pauseBudget'>, rules: Pick<Rules, 'planning'>, side: Side): number {
  return Math.max(0, state.pauseBudget?.[side] ?? rules.planning?.budget ?? 0);
}

/** Game time left before the limit, or null when there is no limit. */
export function timeLeft(state: Pick<GameState, 'time'>, rules: Pick<Rules, 'limit'>): number | null {
  const lim = rules.limit?.time ?? 0;
  return lim > 0 ? Math.max(0, lim - state.time) : null;
}

const other = (s: Side): Side => (s === 'player' ? 'enemy' : 'player');

export interface PauseView {
  /** a pause is running */
  active: boolean;
  kind: 'budget' | 'request' | 'resume' | null;
  by: Side | null;
  /** local side said ready / the other did */
  mineReady: boolean;
  otherReady: boolean;
  /** request pause: seconds left */
  left: number | null;
  /** controls available to the local side (null side = spectator: none) */
  canStart: boolean;
  canReady: boolean;
  canUnready: boolean;
  /** "Ask for pause" (no pause running) / "Ask for more time" (request pause running) */
  canAsk: boolean;
  canExtend: boolean;
  /** the other side asked for a pause / an extension: show accept / decline */
  incoming: 'pause' | 'extend' | null;
  /** the local side's own ask is waiting for an answer */
  waiting: 'pause' | 'extend' | null;
}

/** Everything the pause controls need, derived from the state only (so it is right after a load too). */
export function pauseView(state: GameState, rules: Pick<Rules, 'planning'>, me: Side | null): PauseView {
  const on = planningOn(rules);
  const p = state.pause;
  const v: PauseView = {
    active: !!p, kind: p?.kind ?? null, by: p?.by ?? null, mineReady: false, otherReady: false, left: p?.left ?? null,
    canStart: false, canReady: false, canUnready: false, canAsk: false, canExtend: false, incoming: null, waiting: null,
  };
  if (!me) return v;
  if (p) {
    v.mineReady = !!p.ready?.[me];
    v.otherReady = !!p.ready?.[other(me)];
    v.canReady = !v.mineReady;
    v.canUnready = v.mineReady;
    if (p.kind === 'request') {
      if (p.extendBy === me) v.waiting = 'extend';
      else if (p.extendBy) v.incoming = 'extend';
      else v.canExtend = on;
    }
  } else if (on) {
    v.canStart = budgetLeft(state, rules, me) > 0;
    if (state.pauseRequest === me) v.waiting = 'pause';
    else if (state.pauseRequest) v.incoming = 'pause';
    else v.canAsk = true;
  }
  return v;
}

export interface EndView {
  /** the "Enough" button is shown */
  show: boolean;
  /** the local side already asked (waiting + cancel) */
  mineAsked: boolean;
  /** the other side asked (accept prompt) */
  otherAsked: boolean;
}
/** "Enough" (endByScore) state of the local side. vsAi: the ask ends the game at once, so no waiting state shows. */
export function endView(state: GameState, rules: Pick<Rules, 'planning' | 'limit'>, me: Side | null): EndView {
  const req = state.endRequest ?? [];
  const show = !!me && state.outcome === 'playing' && scoreOn(rules, state);
  return { show, mineAsked: !!me && req.includes(me), otherAsked: !!me && req.includes(other(me)) };
}

/** Score breakdown of a side (core scoreOf). */
export function scoreSummary(state: GameState, defs: DefIndex, side: Side): ScoreBreakdown {
  return scoreOf({ defs, state }, side);
}

export type Verdict = 'win' | 'loss' | 'draw';
/** Outcome (player's point of view) seen by `side` (null = spectator = player). */
export function verdictOf(outcome: Outcome, side: Side | null): Verdict | null {
  if (outcome === 'draw') return 'draw';
  if (outcome === 'playing') return null;
  const winner: Side = outcome === 'won' ? 'player' : 'enemy';
  return winner === (side ?? 'player') ? 'win' : 'loss';
}

/** i18n key of the verdict line: "by score: ..." for time / agreed endings, plain otherwise. */
export function verdictKey(v: Verdict, endedBy: GameState['endedBy']): string {
  return endedBy ? `end24.byScore.${v}` : `end24.${v}`;
}

/** Whether the end summary (score table) shows: any ending of a game that tracks score. */
export function showSummary(state: Pick<GameState, 'score' | 'endedBy' | 'outcome'>): boolean {
  return state.outcome !== 'playing' && (!!state.score || !!state.endedBy);
}

/** Banner text key for the pause kind. */
export function pauseKindKey(kind: 'budget' | 'request' | 'resume'): string {
  return `pz24.kind.${kind}`;
}

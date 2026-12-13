/**
 * Phase 24c: the computer side never blocks the human. Pure per-frame responder (no thinking, no model):
 * call it after every sim.step() — also while the game is paused, when game time (and so the AI think interval) stands still.
 * It says `pause ready` (never `unready`), accepts any pending pause / extension request of the other side and
 * answers an "Enough" (endByScore) ask of the other side with its own ask. It never starts a pause or asks for one.
 */
import type { Side } from '../core/schema';
import type { Command, GameState } from '../core/types';

export function respondToPause(state: GameState, side: Side): Command[] {
  const out: Command[] = [];
  if (state.outcome !== 'playing') return out;
  const other: Side = side === 'player' ? 'enemy' : 'player';
  const p = state.pause;
  if (p) {
    if (!p.ready[side]) out.push({ type: 'pause', side, action: 'ready' });
    if (p.extendBy === other) out.push({ type: 'pauseRequest', side, action: 'accept' });
  } else if (state.pauseRequest === other) {
    out.push({ type: 'pauseRequest', side, action: 'accept' });
  }
  const er = state.endRequest;
  if (er && er.includes(other) && !er.includes(side)) out.push({ type: 'endByScore', side, action: 'ask' });
  return out;
}

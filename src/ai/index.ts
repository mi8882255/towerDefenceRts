/** AI entry point: picks the controller from world + app settings and wraps it in an AiRunner (any side). */
import type { Side } from '../core/schema';
import { LlmAi } from './llm';
import { AiRunner, type AiRunnerSim, type ChatMessage } from './runner';
import { ScriptedAi } from './scripted';
import { effectiveAiMode, effectiveThinkInterval, type AiMode, type AiSettings } from './settings';

export type { AiController, AiDecision, AiView } from './types';
export { AiRunner, type ChatMessage } from './runner';

export interface SideAiOptions {
  /** controller mode instead of the world/settings choice */
  mode?: AiMode;
  /** chat label (default 'Enemy' / 'Player') */
  label?: string;
  /** speaker of the AI's chat lines */
  speaker?: string;
}

/** An AiRunner for `side`, or null when the effective mode is 'none'. */
export function createSideAi(
  sim: AiRunnerSim, side: Side, settings: AiSettings, onMessage?: (m: ChatMessage) => void, opts: SideAiOptions = {},
): AiRunner | null {
  const mode = opts.mode ?? effectiveAiMode(sim.world, settings);
  if (mode === 'none') return null;
  const scripted = new ScriptedAi({ language: settings.language });
  const controller = mode === 'llm'
    ? new LlmAi({ side, sim, settings, fallback: scripted })
    : scripted;
  return new AiRunner({
    sim, side, mode, controller, thinkInterval: effectiveThinkInterval(sim.world, settings), onMessage,
    label: opts.label ?? (side === 'enemy' ? 'Enemy' : 'Player'), speaker: opts.speaker,
  });
}

/** An AiRunner for the enemy side, or null when the enemy AI is off. */
export function createEnemyAi(sim: AiRunnerSim, settings: AiSettings, onMessage?: (m: ChatMessage) => void): AiRunner | null {
  return createSideAi(sim, 'enemy', settings, onMessage);
}

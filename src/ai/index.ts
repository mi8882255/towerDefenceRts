/** Enemy AI entry point: picks the controller from world + app settings and wraps it in an AiRunner. */
import { LlmAi } from './llm';
import { AiRunner, type AiRunnerSim, type ChatMessage } from './runner';
import { ScriptedAi } from './scripted';
import { effectiveAiMode, effectiveThinkInterval, type AiSettings } from './settings';

export type { AiController, AiDecision, AiView } from './types';
export { AiRunner, type ChatMessage } from './runner';

/** An AiRunner for the enemy side, or null when the enemy AI is off. */
export function createEnemyAi(sim: AiRunnerSim, settings: AiSettings, onMessage?: (m: ChatMessage) => void): AiRunner | null {
  const mode = effectiveAiMode(sim.world, settings);
  if (mode === 'none') return null;
  const scripted = new ScriptedAi({ language: settings.language });
  const controller = mode === 'llm'
    ? new LlmAi({ side: 'enemy', sim, settings, fallback: scripted })
    : scripted;
  return new AiRunner({ sim, side: 'enemy', mode, controller, thinkInterval: effectiveThinkInterval(sim.world, settings), onMessage });
}

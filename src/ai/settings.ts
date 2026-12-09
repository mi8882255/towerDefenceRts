/**
 * Application-level AI settings (localStorage). Never stored in the world file: a world is shared
 * with friends, while endpoint / model / API key belong to this machine.
 */
import type { AiConfig, World } from '../core/schema';

export type EnemyAiOverride = 'world' | AiConfig['enemy'];
export type AiMode = AiConfig['enemy'];

export interface AiSettings {
  /** 'world' = use world.ai.enemy */
  enemyOverride: EnemyAiOverride;
  /** OpenAI-compatible server base URL (with or without /v1) */
  endpoint: string;
  model: string;
  /** optional bearer token */
  apiKey: string;
  /** language of the AI's chat messages (English name, e.g. "Russian") */
  language: string;
  /** seconds between thinks; null = world.ai.thinkInterval */
  thinkInterval: number | null;
  /** LLM request timeout, ms */
  timeoutMs: number;
}

export const AI_SETTINGS_KEY = 'td.aiSettings.v1';

export const DEFAULT_AI_SETTINGS: Readonly<AiSettings> = Object.freeze({
  enemyOverride: 'world',
  endpoint: 'http://localhost:1234',
  model: '',
  apiKey: '',
  language: 'Russian',
  thinkInterval: null,
  timeoutMs: 20000,
});

export const AI_LANGUAGES = ['Russian', 'English', 'Ukrainian', 'German', 'French', 'Spanish', 'Polish', 'Portuguese', 'Italian', 'Chinese', 'Japanese'];

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Fills missing / malformed fields with defaults. */
export function normalizeAiSettings(raw: unknown): AiSettings {
  const d = DEFAULT_AI_SETTINGS;
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, def: string, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : def);
  const override = ['world', 'none', 'scripted', 'llm'].includes(o.enemyOverride as string) ? o.enemyOverride as EnemyAiOverride : d.enemyOverride;
  const ti = typeof o.thinkInterval === 'number' && Number.isFinite(o.thinkInterval) && o.thinkInterval >= 1 ? Math.min(600, o.thinkInterval) : null;
  const to = typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs) ? Math.min(120000, Math.max(2000, o.timeoutMs)) : d.timeoutMs;
  return {
    enemyOverride: override,
    endpoint: str(o.endpoint, d.endpoint).trim() || d.endpoint,
    model: str(o.model, d.model, 300).trim(),
    apiKey: str(o.apiKey, d.apiKey, 1000).trim(),
    language: str(o.language, d.language, 60).trim() || d.language,
    thinkInterval: ti,
    timeoutMs: to,
  };
}

export function loadAiSettings(storage: StorageLike | null = defaultStorage()): AiSettings {
  if (!storage) return { ...DEFAULT_AI_SETTINGS };
  try {
    const s = storage.getItem(AI_SETTINGS_KEY);
    return normalizeAiSettings(s ? JSON.parse(s) : {});
  } catch {
    return { ...DEFAULT_AI_SETTINGS };
  }
}

export function saveAiSettings(s: AiSettings, storage: StorageLike | null = defaultStorage()): void {
  storage?.setItem(AI_SETTINGS_KEY, JSON.stringify(normalizeAiSettings(s)));
}

/** Which controller drives the enemy: the settings override, else the world's choice. */
export function effectiveAiMode(world: World, s: AiSettings): AiMode {
  return s.enemyOverride === 'world' ? world.ai.enemy : s.enemyOverride;
}

export function effectiveThinkInterval(world: World, s: AiSettings): number {
  return s.thinkInterval ?? world.ai.thinkInterval;
}

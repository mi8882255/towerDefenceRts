/// <reference types="vite/client" />
/**
 * Arcade (phase 8c/8d): ordered levels from src/content/arcade/*.json (sorted by file name),
 * progress in localStorage `td.arcade.v1` (completed level ids = file names without .json).
 * A level is open when it is the first one or the previous one is completed.
 */
import type { World } from '../core/schema';
import { validateWorld } from '../core/validate';

export const ARCADE_KEY = 'td.arcade.v1';

export interface ArcadeLevel {
  /** file name without extension, e.g. "01-basics" */
  id: string;
  world?: World;
  errors: string[];
}

const files = import.meta.glob('../content/arcade/*.json', { eager: true, import: 'default' }) as Record<string, unknown>;

/** Levels from raw modules (path → JSON), sorted by file name and validated. */
export function levelsFrom(modules: Record<string, unknown>): ArcadeLevel[] {
  return Object.keys(modules)
    .sort((a, b) => fileId(a).localeCompare(fileId(b)))
    .map((path) => {
      const r = validateWorld(modules[path]);
      return r.ok && r.world ? { id: fileId(path), world: r.world, errors: [] } : { id: fileId(path), errors: r.errors };
    });
}

function fileId(path: string): string {
  return (path.split('/').pop() ?? path).replace(/\.json$/i, '');
}

let cache: ArcadeLevel[] | null = null;
export function arcadeLevels(): ArcadeLevel[] {
  return (cache ??= levelsFrom(files));
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;
function storage(): StorageLike | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export interface ArcadeProgress { completed: string[] }

/** `key`: the localStorage key of the series (arcade; simple mode uses its own). */
export function loadProgress(s: StorageLike | null = storage(), key = ARCADE_KEY): ArcadeProgress {
  try {
    const o = JSON.parse(s?.getItem(key) ?? '{}') as Partial<ArcadeProgress>;
    return { completed: Array.isArray(o.completed) ? o.completed.filter((x): x is string => typeof x === 'string') : [] };
  } catch {
    return { completed: [] };
  }
}

export function markCompleted(id: string, s: StorageLike | null = storage(), key = ARCADE_KEY): ArcadeProgress {
  const p = loadProgress(s, key);
  if (!p.completed.includes(id)) p.completed.push(id);
  try { s?.setItem(key, JSON.stringify(p)); } catch { /* no storage */ }
  return p;
}

/** Level i is open: the first one, or the previous one is completed (or this one already is). */
export function isLevelOpen(levels: ArcadeLevel[], i: number, p: ArcadeProgress): boolean {
  if (i <= 0) return true;
  return p.completed.includes(levels[i].id) || p.completed.includes(levels[i - 1].id);
}

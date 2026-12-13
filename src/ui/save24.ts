/**
 * Phase 24b: "continue later" saves — a running game (world, seed, GameState, pending commands, launch options)
 * in localStorage or a downloaded file; sanitising of saves / network setups (untrusted input).
 */
import { startResumePause } from '../core/planning';
import type { Side, World } from '../core/schema';
import type { Command, GameState } from '../core/types';
import { asFogOption, asVictoryOption, type LaunchOptions, type SideControl } from '../net/protocol';
import { parseWorld } from './sim-factory';

export const SAVE24_KEY = 'td.save24.v1';
export const SAVE24_VERSION = 1;
const MAX_PENDING = 2000;

export interface Save24 {
  v: number;
  savedAt: number;
  world: unknown;
  seed: number;
  state: GameState;
  pending: Command[];
  launch: LaunchOptions;
  /** side of the client that saved (net games) */
  side: Side | null;
}

export interface LoadedSave {
  world: World;
  seed: number;
  state: GameState;
  pending: Command[];
  launch: LaunchOptions;
  side: Side | null;
  savedAt: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isSide = (s: unknown): s is Side => s === 'player' || s === 'enemy';

/** JSON round-trip without the prototype-polluting keys. */
function clean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v), (k, val) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : val)) as T;
}

/** A GameState from untrusted JSON, or null. Checks the shape the sim relies on; the game still must be `playing`. */
export function sanitizeState(raw: unknown): GameState | null {
  if (!isObj(raw)) return null;
  const st = clean(raw) as Record<string, any>;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (!num(st.tick) || !num(st.time) || !num(st.nextId) || !num(st.rngState)) return null;
  if (!isObj(st.entities) || !Array.isArray(st.projectiles) || !isObj(st.sides)) return null;
  if (!isObj(st.sides.player) || !isObj(st.sides.enemy) || !num(st.sides.player.money) || !num(st.sides.enemy.money)) return null;
  if (!Array.isArray(st.waveProgress)) return null;
  if (st.outcome !== 'playing') return null;
  for (const k in st.entities) {
    const e = st.entities[k];
    if (!isObj(e) || !num(e.id) || typeof e.defId !== 'string' || !isSide(e.side) || !num(e.hp) || !num(e.x) || !num(e.y)) return null;
  }
  if (st.pause !== undefined && !isObj(st.pause)) delete st.pause;
  return st as unknown as GameState;
}

/** Pending commands from untrusted JSON: only plain objects with a type and a valid side. */
export function sanitizePending(raw: unknown): Command[] {
  if (!Array.isArray(raw)) return [];
  const out: Command[] = [];
  for (const c of raw.slice(0, MAX_PENDING)) {
    if (isObj(c) && typeof c.type === 'string' && isSide(c.side)) out.push(clean(c) as unknown as Command);
  }
  return out;
}

function control(v: unknown, d: SideControl): SideControl {
  return v === 'human' || v === 'ai' || v === 'remote' ? v : d;
}
export function sanitizeLaunch(raw: unknown): LaunchOptions {
  const o = isObj(raw) ? raw : {};
  return {
    player: control(o.player, 'human'), enemy: control(o.enemy, 'ai'),
    waves: o.waves === 'off' ? 'off' : 'world', fog: asFogOption(o.fog), victory: asVictoryOption(o.victory),
  };
}

/** Network setup state / pending (both optional); a bad state is dropped entirely (-> error to the caller). */
export function sanitizeSetupResume(setup: { state?: unknown; pending?: unknown }): { state: GameState; pending: Command[] } | null | 'bad' {
  if (setup.state === undefined) return null;
  const state = sanitizeState(setup.state);
  return state ? { state, pending: sanitizePending(setup.pending) } : 'bad';
}

/** Builds the save record of a running game. */
export function makeSave(g: { world: unknown; seed: number; state: GameState; pending: Command[]; launch: LaunchOptions; side: Side | null }, now = Date.now()): Save24 {
  return { v: SAVE24_VERSION, savedAt: now, world: g.world, seed: g.seed, state: g.state, pending: g.pending, launch: g.launch, side: g.side };
}

/** Validates a parsed save (storage or file): version, world (full validation), state, pending, launch. */
export function parseSave(raw: unknown): { save?: LoadedSave; errors: string[] } {
  if (!isObj(raw) || raw.v !== SAVE24_VERSION) return { errors: ['not a saved game (version)'] };
  const w = parseWorld(clean(raw.world));
  if (!w.world) return { errors: w.errors.length ? w.errors : ['invalid world'] };
  const state = sanitizeState(raw.state);
  if (!state) return { errors: ['invalid game state'] };
  const seed = typeof raw.seed === 'number' && Number.isFinite(raw.seed) ? raw.seed | 0 : 1;
  return {
    errors: [],
    save: {
      world: w.world, seed, state, pending: sanitizePending(raw.pending), launch: sanitizeLaunch(raw.launch),
      side: isSide(raw.side) ? raw.side : null, savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    },
  };
}

export function parseSaveText(text: string): { save?: LoadedSave; errors: string[] } {
  try { return parseSave(JSON.parse(text)); } catch (e) { return { errors: [`not JSON: ${String(e)}`] }; }
}

/** localStorage; false = no storage / quota exceeded (offer the file download). */
export function storeSave(s: Save24): boolean {
  try { localStorage.setItem(SAVE24_KEY, JSON.stringify(s)); return true; } catch { return false; }
}
export function loadStoredSave(): { save?: LoadedSave; errors: string[] } | null {
  let text: string | null = null;
  try { text = localStorage.getItem(SAVE24_KEY); } catch { return null; }
  return text ? parseSaveText(text) : null;
}
export function clearStoredSave(): void {
  try { localStorage.removeItem(SAVE24_KEY); } catch { /* no storage */ }
}

/** Browser download of the save as a .json file. */
export function downloadSave(s: Save24, name = 'td-save'): void {
  const blob = new Blob([JSON.stringify(s)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** A loaded game starts in a 'resume' pause until both sides say ready (core startResumePause; pending end asks are dropped too). */
export function resumePause(state: GameState): void {
  startResumePause(state);
  delete state.endRequest;
}

/**
 * Network protocol (phase 8b): JSON text frames over a WebSocket to the relay (`/relay`).
 * The relay only pairs two clients in a room and forwards game frames; the simulation runs on
 * both clients in lockstep (only commands travel).
 *
 * client -> relay:  host, join, input, hash, chat, leave
 * relay -> client:  room, start, error, peerLeft, + forwarded input/hash/chat from the peer
 */
import type { Side } from '../core/schema';
import type { Command } from '../core/types';

export const PROTOCOL_VERSION = 1;
/** ticks between the moment a command is issued and the tick it executes on */
export const INPUT_DELAY = 5;
/** ticks between state-hash exchanges */
export const HASH_INTERVAL = 100;

export type WavesOption = 'world' | 'off';
/** phase 10a: fog of war at launch ('world' = the world's rules.fog) */
export type FogOption = 'world' | 'off' | 'territory' | 'vision';
/** victory condition at launch: 'world' = rules.winOnWavesCleared; 'hq' = only the enemy HQ; 'survive' = also outlast the waves */
export type VictoryOption = 'world' | 'hq' | 'survive';
export type SideControl = 'human' | 'ai' | 'remote';

/** Launch options: how a game is run (not part of the world). */
export interface LaunchOptions {
  player: SideControl;
  enemy: SideControl;
  waves: WavesOption;
  /** default 'world' */
  fog?: FogOption;
  /** default 'world' */
  victory?: VictoryOption;
}

/** What the host sends at room creation and the guest receives on join. */
export interface GameSetup {
  /** the World object (plain JSON; the guest validates it) */
  world: unknown;
  seed: number;
  waves: WavesOption;
  /** phase 10a (optional: older hosts send none = 'world') */
  fog?: FogOption;
  victory?: VictoryOption;
  /** phase 24b: a saved game to continue (GameState + commands enqueued but not yet stepped); the guest sanitises both */
  state?: unknown;
  pending?: unknown;
}

const FOG_OPTIONS: readonly FogOption[] = ['world', 'off', 'territory', 'vision'];
const VICTORY_OPTIONS: readonly VictoryOption[] = ['world', 'hq', 'survive'];
/** Sanitises an untrusted fog option (unknown -> 'world'). */
export function asFogOption(v: unknown): FogOption {
  return FOG_OPTIONS.includes(v as FogOption) ? (v as FogOption) : 'world';
}
/** Sanitises an untrusted victory option (unknown -> 'world'). */
export function asVictoryOption(v: unknown): VictoryOption {
  return VICTORY_OPTIONS.includes(v as VictoryOption) ? (v as VictoryOption) : 'world';
}

export type ClientMsg =
  | { t: 'host'; v: number; setup: GameSetup }
  | { t: 'join'; v: number; code: string }
  | { t: 'input'; tick: number; cmds: Command[] }
  | { t: 'hash'; tick: number; hash: number }
  | { t: 'chat'; text: string }
  | { t: 'leave' };

export type ServerMsg =
  /** to the host: room created, share the code */
  | { t: 'room'; code: string }
  /** to both: the game starts; `side` is the receiver's side */
  | { t: 'start'; side: Side; setup: GameSetup; code: string }
  | { t: 'error'; message: string }
  | { t: 'peerLeft' }
  | { t: 'input'; tick: number; cmds: Command[] }
  | { t: 'hash'; tick: number; hash: number }
  | { t: 'chat'; text: string };

/** Frames forwarded verbatim from one peer to the other. */
export const FORWARDED = new Set(['input', 'hash', 'chat']);

export function otherSide(s: Side): Side {
  return s === 'player' ? 'enemy' : 'player';
}

/** Default relay URL: the page's own origin (dev/preview/serve), or '' when there is none (file:// in Electron). */
export function defaultRelayUrl(loc: { protocol: string; host: string } | undefined = typeof location !== 'undefined' ? location : undefined): string {
  if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:') || !loc.host) return '';
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/relay`;
}

/**
 * Normalises a user-typed server address: "192.168.1.5:5173" -> "ws://192.168.1.5:5173/relay",
 * "http://host:8080" -> "ws://host:8080/relay", full ws(s) URLs are kept (path defaults to /relay).
 */
export function normalizeRelayUrl(input: string): string {
  let s = input.trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) s = s.replace(/^http/i, 'ws');
  else if (!/^wss?:\/\//i.test(s)) s = `ws://${s}`;
  try {
    const u = new URL(s);
    if (u.pathname === '/' || u.pathname === '') u.pathname = '/relay';
    return u.toString();
  } catch {
    return '';
  }
}

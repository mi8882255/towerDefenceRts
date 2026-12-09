/** Deterministic PRNG (mulberry32). State lives in GameState.rngState so saves/replays stay exact. */
import type { GameState } from './types';

export function makeRng(state: GameState): () => number {
  return () => {
    let t = (state.rngState = (state.rngState + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

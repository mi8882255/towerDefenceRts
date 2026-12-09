/**
 * Deterministic state hash for lockstep desync detection (phase 8b).
 * FNV-1a (32-bit) over a canonical walk of the JSON-like GameState: object keys sorted,
 * `undefined` fields skipped (as JSON would), numbers hashed by their float64 bytes
 * (both peers run the same code on the same JS engine, so floats are bit-identical).
 */
import type { GameState } from './types';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const f64 = new Float64Array(1);
const bytes = new Uint8Array(f64.buffer);

class Fnv {
  h = FNV_OFFSET;
  byte(b: number): void {
    this.h = Math.imul(this.h ^ (b & 0xff), FNV_PRIME);
  }
  num(n: number): void {
    f64[0] = n;
    for (let i = 0; i < 8; i++) this.byte(bytes[i]);
  }
  str(s: string): void {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      this.byte(c);
      this.byte(c >>> 8);
    }
    this.byte(0xff); // terminator so "ab","c" != "a","bc"
  }
}

function walk(f: Fnv, v: unknown): void {
  if (v === null) { f.byte(1); return; }
  switch (typeof v) {
    case 'number': f.byte(2); f.num(v); return;
    case 'string': f.byte(3); f.str(v); return;
    case 'boolean': f.byte(v ? 4 : 5); return;
    case 'undefined': f.byte(6); return;
    case 'object': break;
    default: f.byte(7); return;
  }
  if (Array.isArray(v)) {
    f.byte(8);
    f.num(v.length);
    for (const x of v) walk(f, x);
    return;
  }
  if (ArrayBuffer.isView(v)) {
    const a = v as unknown as ArrayLike<number>;
    f.byte(9);
    f.num(a.length);
    for (let i = 0; i < a.length; i++) f.num(a[i]);
    return;
  }
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  f.byte(10);
  f.num(keys.length);
  for (const k of keys) {
    f.str(k);
    walk(f, o[k]);
  }
}

/** 32-bit unsigned hash of the whole game state; equal states give equal hashes regardless of key order. */
export function stateHash(state: GameState): number {
  const f = new Fnv();
  walk(f, state);
  return f.h >>> 0;
}

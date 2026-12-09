import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isKnownReason, localizeReason } from '../src/i18n/reasons';

const CORE = join(__dirname, '../src/core');

/** String / template literals at the start of `s` (one or more, e.g. a ternary's tail). */
const LIT = /(['`])((?:\\.|(?!\1).)*)\1/g;

/**
 * Every rejection reason the core can produce, as found in its source:
 *  - literals in `return …` statements (`return '…'`, `return \`…\``, `return ok ? null : '…'`) inside functions declared to
 *    return a reason (`): string | null` / `): Entity | string`);
 *  - `reason: '…'` in `commandRejected` event pushes and `const reason = … '…'` assignments.
 * Template literals keep their `${…}` parts (replaced by a sample value before checking).
 */
function coreReasons(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const file of readdirSync(CORE).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(join(CORE, file), 'utf8');
    // functions returning a reason: body = from the signature to the next top-level `}`
    const sig = /^(?:export )?function \w+\([^)]*\): (?:string \| null|Entity \| string) \{$/gm;
    for (let m; (m = sig.exec(src));) {
      const end = src.indexOf('\n}', m.index);
      const body = src.slice(m.index, end);
      for (const r of body.matchAll(/\breturn\b([^;\n]*)/g)) {
        for (const l of r[1].matchAll(LIT)) out.push({ file, text: l[2] });
      }
    }
    for (const line of src.split('\n')) {
      if (line.includes("'commandRejected'")) {
        for (const r of line.matchAll(/reason: (['`])((?:\\.|(?!\1).)*)\1/g)) out.push({ file, text: r[2] });
      }
      const assign = /\bconst reason = (.*)$/.exec(line);
      if (assign) for (const l of assign[1].matchAll(LIT)) out.push({ file, text: l[2] });
    }
  }
  return out;
}

/** A concrete sample of a reason (template `${…}` parts → a placeholder name). */
const sample = (text: string) => text.replace(/\$\{[^}]*\}/g, 'Airfield');

describe('command-rejection reasons', () => {
  const reasons = coreReasons();

  it('the scan finds the core reasons', () => {
    const texts = new Set(reasons.map((r) => r.text));
    // sanity: the scanner sees reasons from each producer and the dynamic template
    for (const r of ['not enough money', 'role', 'no units to order', 'too many guards', 'cannot place here', 'unknown structure',
      'invalid launch building', 'structure is under construction']) {
      expect(texts.has(r), r).toBe(true);
    }
    expect([...texts].some((t) => t.startsWith('requires ${'))).toBe(true);
    expect(texts.size).toBeGreaterThanOrEqual(37); // 36 fixed reasons + the `requires ${…}` template (Dec 2026)
  });

  it('every core reason is localised in ru and uk (no fallback to the raw string)', () => {
    const missing: string[] = [];
    for (const { file, text } of reasons) {
      const s = sample(text);
      if (!isKnownReason(s)) { missing.push(`${file}: ${text}`); continue; }
      for (const lang of ['ru', 'uk'] as const) {
        const loc = localizeReason(s, lang);
        if (loc === s || !/[а-яіїєґ]/i.test(loc)) missing.push(`${file} [${lang}]: ${text} → ${loc}`);
      }
      expect(localizeReason(s, 'en')).not.toBe('');
    }
    expect(missing).toEqual([]);
  });

  it('dynamic reasons: def names via patterns, localised by nameOf', () => {
    expect(localizeReason('requires Airfield', 'en')).toBe('requires Airfield');
    expect(localizeReason('requires Airfield', 'ru')).toBe('нужно: Airfield');
    expect(localizeReason('requires Airfield', 'uk', (n) => (n === 'Airfield' ? 'Аеродром' : n))).toBe('потрібно: Аеродром');
    expect(localizeReason('requires heli_pad', 'ru', (n) => n.toUpperCase())).toBe('нужно: HELI_PAD');
    // the static "requires a lab" wins over the pattern
    expect(localizeReason('requires a lab', 'uk')).toBe('потрібна лабораторія');
    expect(localizeReason('point is outside the map', 'ru')).toBe('точка за пределами карты');
    expect(localizeReason('point is outside the map', 'uk')).toBe('точка поза межами мапи');
  });

  it('unknown reasons fall back to the raw string', () => {
    expect(localizeReason('something new', 'ru')).toBe('something new');
    expect(localizeReason('constructor', 'uk')).toBe('constructor');
    expect(isKnownReason('something new')).toBe(false);
  });
});

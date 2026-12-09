import { describe, expect, it } from 'vitest';
import { validateWorld } from '../src/core/validate';
import { parseImport, template, worldToJson } from '../src/editor/io';

describe('editor template', () => {
  it('validates', () => {
    const r = validateWorld(template());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it('has both HQs and a 40x24 grass map', () => {
    const t = template();
    expect(t.map.width).toBe(40);
    expect(t.map.height).toBe(24);
    expect(t.map.rows.every((r) => /^\.{40}$/.test(r))).toBe(true);
    expect(t.map.structures?.map((s) => s.side).sort()).toEqual(['enemy', 'player']);
  });
  it('round-trips through export/import', () => {
    const r = parseImport(worldToJson(template('X')));
    expect(r.fatal).toBeUndefined();
    expect(r.validation.ok).toBe(true);
    expect(r.raw?.meta.name).toBe('X');
  });
  it('import keeps invalid-but-object worlds raw', () => {
    const r = parseImport('{"formatVersion":1}');
    expect(r.raw).toBeDefined();
    expect(r.validation.ok).toBe(false);
    expect(parseImport('nope').fatal).toBeDefined();
  });
});

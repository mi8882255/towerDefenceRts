import { describe, it, expect } from 'vitest';
import world from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';

describe('default world', () => {
  it('validates', () => {
    const r = validateWorld(world);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

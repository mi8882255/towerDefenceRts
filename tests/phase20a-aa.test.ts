/*
 * Phase 20a: mobile anti-air balance guard (ARCHITECTURE.md "20a — решения"). 40 seeded duels on an open field, fog off,
 * data of the RTS demo world (src/content/default-world.json): a pair of AA units vs one attack plane ordered to attack them.
 * Intent (user): a column can defend itself, planes can still strike if they commit; one AA unit alone is not enough;
 * mobile AA is weaker than the stationary flak tower. Wide bands on purpose — a guard against drift, not a tuning target.
 */
import { describe, it, expect } from 'vitest';
import { aaStats, aaWorld } from './helpers/aa-duel';

const SEEDS = 40;
const world = aaWorld();
const weapon = (id: string) => world.weapons.find((w) => w.id === id)!;

describe('20a mobile AA vs one attack plane', () => {
  it('range: flak tower > SPAA > MANPADS', () => {
    expect(weapon('flak_gun').range).toBeGreaterThan(weapon('spaa_gun').range);
    expect(weapon('spaa_gun').range).toBeGreaterThan(weapon('manpads_launcher').range);
  });

  for (const aa of ['spaa', 'manpads']) {
    it(`${aa}: a pair downs the plane in 25–75 % of duels spending a good part of its ammo; one alone rarely`, () => {
      const pair = aaStats(world, aa, 2, SEEDS);
      const one = aaStats(world, aa, 1, SEEDS);
      expect(pair.killRate).toBeGreaterThanOrEqual(0.25);
      expect(pair.killRate).toBeLessThanOrEqual(0.75);
      expect(pair.ammoLeftWhenKilled).toBeLessThanOrEqual(0.75);
      expect(one.killRate).toBeLessThanOrEqual(0.15);
      expect(one.killRate).toBeLessThan(pair.killRate);
    });
  }

  it('one flak tower does at least as well as one mobile AA unit', () => {
    const tower = aaStats(world, 'flak_tower', 1, SEEDS);
    expect(tower.killRate).toBeGreaterThanOrEqual(aaStats(world, 'spaa', 1, SEEDS).killRate);
    expect(tower.killRate).toBeGreaterThanOrEqual(aaStats(world, 'manpads', 1, SEEDS).killRate);
  });
});

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateWorld } from '../src/core/validate';
import { references } from './helpers/world-refs';

const dir = fileURLToPath(new URL('../src/content/simple/', import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

describe('simple-mode levels', () => {
  it('are numbered 01..NN in order: the defense series, then the assault series', () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
    files.forEach((f, i) => expect(f).toMatch(new RegExp(`^${String(i + 1).padStart(2, '0')}-[a-z0-9-]+\\.json$`)));
    const roles = files.map((f) => validateWorld(JSON.parse(readFileSync(dir + f, 'utf8'))).world!.rules.roles.player);
    const firstUnits = roles.indexOf('units');
    expect(firstUnits).toBeGreaterThanOrEqual(3);
    expect(roles.slice(0, firstUnits).every((r) => r === 'structures')).toBe(true);
    expect(roles.slice(firstUnits).every((r) => r === 'units')).toBe(true);
    expect(roles.length - firstUnits).toBeGreaterThanOrEqual(3);
  });

  for (const f of files) {
    describe(f, () => {
      const r = validateWorld(JSON.parse(readFileSync(dir + f, 'utf8')));

      it('validates', () => {
        expect(r.errors).toEqual([]);
        expect(r.ok).toBe(true);
      });

      it('is simple mode: infinite ammo, roles set, no fuel', () => {
        const w = r.world!;
        expect(w.rules.infiniteAmmo).toBe(true);
        expect(w.rules.fuel.enabled).toBe(false);
        expect(['structures', 'units']).toContain(w.rules.roles.player);
        if (w.rules.roles.player === 'structures') {
          // classic TD: the enemy only comes in waves, the player cannot send anyone
          expect(w.ai.enemy).toBe('none');
          expect(w.rules.winOnWavesCleared).toBe(true);
        } else {
          // assault: a fortified enemy that only builds; the win is its HQ, its waves punish an idle player
          expect(w.rules.roles.enemy).toBe('structures');
          expect(w.rules.winOnWavesCleared).toBe(false);
          expect(w.map.structures.filter((s) => s.side === 'enemy' && w.towers.some((t) => t.id === s.defId)).length).toBeGreaterThanOrEqual(3);
          // the player cannot build, so every unit it may send launches without a building it lacks
          const own = new Set(w.map.structures.filter((s) => s.side === 'player').map((s) => s.defId));
          for (const u of w.units) if (u.requiresBuilding && !u.locked) expect(own.has(u.requiresBuilding), u.id).toBe(true);
          expect(w.map.spawns.some((s) => s.side === 'player')).toBe(true);
        }
        expect(w.waves.some((x) => x.groups.length > 0)).toBe(true);
      });

      it('uses only defs it defines', () => {
        const w = r.world!;
        const ids = {
          towers: new Set(w.towers.map((x) => x.id)), units: new Set(w.units.map((x) => x.id)),
          buildings: new Set(w.buildings.map((x) => x.id)), weapons: new Set(w.weapons.map((x) => x.id)),
          ammoTypes: new Set(w.ammoTypes.map((x) => x.id)), upgrades: new Set(w.upgrades.map((x) => x.id)),
        };
        const missing = references(w).filter(({ coll, id }) => coll === 'structures'
          ? !ids.towers.has(id) && !ids.buildings.has(id) && !ids.units.has(id)
          : !ids[coll].has(id));
        expect(missing).toEqual([]);
        // no ammo logistics in simple mode: no factories, no trucks
        expect(w.buildings.some((b) => b.kind === 'factory')).toBe(false);
        expect(w.units.some((u) => u.behavior === 'supply')).toBe(false);
      });

      it('has a briefing and translations', () => {
        const w = r.world!;
        expect(w.meta.briefing.length).toBeGreaterThan(40);
        for (const lang of ['ru', 'uk']) {
          const l = w.meta.loc[lang];
          expect(l?.name && l.description && l.briefing, `${f} meta.loc.${lang}`).toBeTruthy();
        }
        for (const d of [...w.towers, ...w.units, ...w.buildings]) {
          for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.name && d.loc[lang]?.description, `${d.id} loc.${lang}`).toBeTruthy();
        }
      });
    });
  }
});

describe('simple mode menu helpers (ui/simple.ts)', async () => {
  const { simpleLevels, simpleSeries, nextInSeries, simpleWorld } = await import('../src/ui/simple');
  it('splits the levels into the two series and chains each one', () => {
    const s = simpleSeries(simpleLevels());
    expect(s.defense.length).toBeGreaterThanOrEqual(3);
    expect(s.assault.length).toBeGreaterThanOrEqual(3);
    expect(nextInSeries(s.defense[0].id)?.id).toBe(s.defense[1].id);
    expect(nextInSeries(s.defense[s.defense.length - 1].id)).toBeUndefined(); // the series ends, no jump into the other one
  });
  it('simpleWorld: infinite ammo and the player role on a copy', () => {
    const base = validateWorld(JSON.parse(readFileSync(fileURLToPath(new URL('../src/content/default-world.json', import.meta.url)), 'utf8'))).world!;
    const w = simpleWorld(base, 'units');
    expect(w.rules.infiniteAmmo).toBe(true);
    expect(w.rules.roles).toEqual({ player: 'units', enemy: base.rules.roles.enemy });
    expect(base.rules.infiniteAmmo).toBe(false);
    expect(base.rules.roles.player).toBe('full');
    expect(validateWorld(JSON.parse(JSON.stringify(w))).ok).toBe(true);
  });
});

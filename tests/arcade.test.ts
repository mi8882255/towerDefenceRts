import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateWorld } from '../src/core/validate';
import type { World } from '../src/core/schema';

const dir = fileURLToPath(new URL('../src/content/arcade/', import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

/** Every id the world refers to, by collection (what validateWorld resolves, spelled out). */
function references(w: World): { coll: 'towers' | 'units' | 'buildings' | 'weapons' | 'ammoTypes' | 'upgrades' | 'structures'; id: string; at: string }[] {
  const out: ReturnType<typeof references> = [];
  w.waves.forEach((wv, i) => {
    wv.groups.forEach((g) => out.push({ coll: 'units', id: g.unitId, at: `waves[${i}]` }));
    wv.builds.forEach((b) => out.push({ coll: 'structures', id: b.defId, at: `waves[${i}].builds` }));
  });
  w.map.structures.forEach((s, i) => out.push({ coll: 'structures', id: s.defId, at: `map.structures[${i}]` }));
  for (const d of [...w.towers, ...w.units, ...w.buildings]) {
    d.weapons.forEach((id) => out.push({ coll: 'weapons', id, at: d.id }));
    ('upgrades' in d ? d.upgrades : []).forEach((id) => out.push({ coll: 'upgrades', id, at: d.id }));
  }
  for (const u of w.units) if (u.requiresBuilding) out.push({ coll: 'buildings', id: u.requiresBuilding, at: u.id });
  for (const b of w.buildings) {
    if (b.truckUnit) out.push({ coll: 'units', id: b.truckUnit, at: b.id });
    b.produces.forEach((id) => out.push({ coll: 'ammoTypes', id, at: b.id }));
  }
  for (const wp of w.weapons) wp.ammoTypes.forEach((id) => out.push({ coll: 'ammoTypes', id, at: wp.id }));
  for (const up of w.upgrades) {
    up.requires.forEach((id) => out.push({ coll: 'upgrades', id, at: up.id }));
    for (const f of up.effects) {
      if (f.type === 'addWeapon') out.push({ coll: 'weapons', id: f.weaponId, at: up.id });
      if (f.type === 'addAmmoType') out.push({ coll: 'ammoTypes', id: f.ammoTypeId, at: up.id });
      if (f.type === 'unlock') out.push({ coll: 'structures', id: f.defId, at: up.id }); // (or a unit: checked below)
    }
  }
  if (w.rules.fuel.enabled && w.rules.fuel.ammoType) out.push({ coll: 'ammoTypes', id: w.rules.fuel.ammoType, at: 'rules.fuel' });
  return out;
}

describe('arcade levels', () => {
  it('are numbered 01..NN in order', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    files.forEach((f, i) => expect(f).toMatch(new RegExp(`^${String(i + 1).padStart(2, '0')}-[a-z0-9-]+\\.json$`)));
  });

  for (const f of files) {
    describe(f, () => {
      const raw = JSON.parse(readFileSync(dir + f, 'utf8'));
      const r = validateWorld(raw);

      it('validates', () => {
        expect(r.errors).toEqual([]);
        expect(r.ok).toBe(true);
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
      });

      it('offers buildings that need deposits only where the player has free deposit tiles', () => {
        const w = r.world!;
        if (!w.buildings.some((b) => b.needsResource)) return;
        const ore = new Set(w.terrainTypes.filter((t) => t.resource).map((t) => t.char));
        const zones = w.map.buildZones.filter((z) => z.side === 'player').map((z) => z.rect);
        let n = 0;
        w.map.rows.forEach((row, y) => [...row].forEach((c, x) => {
          if (ore.has(c) && zones.some((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h)) n++;
        }));
        expect(n).toBeGreaterThanOrEqual(2);
      });

      it('is a short wave level with briefing and translations', () => {
        const w = r.world!;
        expect(w.rules.winOnWavesCleared).toBe(true);
        expect(w.waves.some((x) => x.side === 'enemy' && x.groups.length > 0)).toBe(true);
        expect(Math.max(...w.waves.map((x) => x.at))).toBeLessThanOrEqual(300);
        expect(w.meta.briefing.length).toBeGreaterThan(40);
        for (const lang of ['ru', 'uk']) {
          const l = w.meta.loc[lang];
          expect(l?.name && l.description && l.briefing, `${f} meta.loc.${lang}`).toBeTruthy();
        }
        for (const d of [...w.towers, ...w.units, ...w.buildings]) {
          expect(d.description, d.id).not.toBe('');
          for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.name && d.loc[lang]?.description, `${d.id} loc.${lang}`).toBeTruthy();
        }
        for (const d of [...w.armorClasses, ...w.ammoTypes, ...w.weapons, ...w.terrainTypes, ...w.upgrades]) {
          for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.name, `${d.id} loc.${lang}.name`).toBeTruthy();
        }
        for (const u of w.upgrades) for (const lang of ['ru', 'uk']) expect(u.loc[lang]?.description, `${u.id} loc.${lang}.description`).toBeTruthy();
      });
    });
  }
});

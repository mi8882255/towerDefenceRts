import { describe, expect, it } from 'vitest';
import { validateWorld } from '../src/core/validate';
import { buildDefIndex } from '../src/core/defs';
import { tinyWorld, tinyWorldInput } from './helpers/tiny-world';

const errorsOf = (mut: (w: any) => void): string[] => {
  const w: any = tinyWorldInput();
  mut(w);
  const r = validateWorld(w);
  expect(r.ok).toBe(false);
  expect(r.world).toBeUndefined();
  return r.errors;
};

describe('validateWorld', () => {
  it('accepts the tiny world and applies defaults', () => {
    const r = validateWorld(tinyWorldInput());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.world!.rules.tickRate).toBe(20);
    expect(r.world!.upgrades).toEqual([]);
  });

  it('reports zod errors with paths', () => {
    const errs = errorsOf((w) => { w.weapons[0].accuracy = 2; });
    expect(errs.some((e) => e.startsWith('weapons[0].accuracy:'))).toBe(true);
  });

  it('rejects non-objects', () => {
    expect(validateWorld(null).ok).toBe(false);
    expect(validateWorld('x').ok).toBe(false);
  });

  it('detects unknown ammo in weapons', () => {
    const errs = errorsOf((w) => { w.weapons[0].ammoTypes.push('x'); });
    expect(errs).toContain("weapons[0].ammoTypes[1]: unknown ammo type 'x'");
  });

  it('detects unknown armor class, weapon, upgrade refs', () => {
    const errs = errorsOf((w) => {
      w.towers[0].armorClass = 'nope';
      w.units[0].weapons = ['laser'];
      w.towers[0].upgrades = ['u9'];
      w.ammoTypes[0].vsArmor = { heavy: 2 };
    });
    expect(errs).toContain("towers[0].armorClass: unknown armor class 'nope'");
    expect(errs).toContain("units[0].weapons[0]: unknown weapon 'laser'");
    expect(errs).toContain("towers[0].upgrades[0]: unknown upgrade 'u9'");
    expect(errs).toContain("ammoTypes[0].vsArmor.heavy: unknown armor class 'heavy'");
  });

  it('detects bad building refs', () => {
    const errs = errorsOf((w) => {
      w.buildings.push({
        id: 'fac', name: 'F', kind: 'factory', cost: 1, hp: 1, armorClass: 'light',
        detectionRange: 0, produces: ['shell'], truckUnit: 'truck',
      });
    });
    expect(errs).toContain("buildings[1].produces[0]: unknown ammo type 'shell'");
    expect(errs).toContain("buildings[1].truckUnit: unknown unit 'truck'");
  });

  it('detects bad upgrade refs', () => {
    const errs = errorsOf((w) => {
      w.upgrades = [{
        id: 'u1', name: 'U', cost: 1, scope: 'global', requires: ['u0'],
        appliesTo: { kind: 'tower', ids: ['soldier'] },
        effects: [
          { type: 'addWeapon', weaponId: 'w' },
          { type: 'addAmmoType', ammoTypeId: 'a' },
          { type: 'unlock', defId: 'd' },
          { type: 'unlock', defId: 'mg' },
        ],
      }];
    });
    expect(errs).toEqual([
      "upgrades[0].requires[0]: unknown upgrade 'u0'",
      "upgrades[0].appliesTo.ids[0]: unknown tower 'soldier'",
      "upgrades[0].effects[0].weaponId: unknown weapon 'w'",
      "upgrades[0].effects[1].ammoTypeId: unknown ammo type 'a'",
      "upgrades[0].effects[2].defId: unknown tower/unit/building 'd'",
    ]);
  });

  it('detects duplicate ids and terrain chars', () => {
    const errs = errorsOf((w) => {
      w.weapons.push({ ...w.weapons[0] });
      w.terrainTypes.push({ ...w.terrainTypes[0], id: 'grass2' });
      w.buildings[0].id = 'mg'; // collides with tower id
      w.map.structures = [];
    });
    expect(errs).toContain("weapons[1].id: duplicate id 'rifle'");
    expect(errs).toContain("terrainTypes[4].char: duplicate terrain char '.'");
    expect(errs.some((e) => e.includes("'mg' is also used in towers"))).toBe(true);
  });

  it('checks map dimensions and chars', () => {
    const errs = errorsOf((w) => {
      w.map.rows[2] = w.map.rows[2].slice(1);
      w.map.rows[3] = 'X' + w.map.rows[3].slice(1);
      w.map.rows.pop();
    });
    expect(errs).toContain('map.rows: expected 10 rows, got 9');
    expect(errs).toContain('map.rows[2]: expected 16 chars, got 15');
    expect(errs).toContain("map.rows[3]: unknown terrain char 'X'");
  });

  it('checks spawns, structures and build zones', () => {
    const errs = errorsOf((w) => {
      w.map.spawns.push({ id: 's3', side: 'enemy', x: 16, y: 2 });
      w.map.structures.push({ defId: 'hq', side: 'enemy', x: 15, y: 0 });
      w.map.structures.push({ defId: 'wall', side: 'enemy', x: 1, y: 1 });
      w.map.structures.push({ defId: 'mg', side: 'player', x: 1, y: 4 });
      w.map.buildZones.push({ side: 'enemy', rect: { x: 10, y: 5, w: 10, h: 1 } });
    });
    expect(errs).toContain('map.spawns[2]: (16, 2) is out of map bounds');
    expect(errs).toContain('map.structures[2]: footprint 2x2 at (15, 0) is out of map bounds');
    expect(errs).toContain("map.structures[3].defId: unknown tower/building 'wall'");
    expect(errs).toContain('map.structures[4]: overlaps map.structures[0] at (1, 4)');
    expect(errs).toContain('map.buildZones[2].rect: rect is out of map bounds');
  });

  it('checks wave refs', () => {
    const errs = errorsOf((w) => {
      w.waves = [{ at: 0, spawnId: 'zz', groups: [{ unitId: 'tank', count: 1 }] }];
    });
    expect(errs).toEqual([
      "waves[0].spawnId: unknown spawn 'zz'",
      "waves[0].groups[0].unitId: unknown unit 'tank'",
    ]);
  });
});

describe('buildDefIndex', () => {
  it('indexes defs by id and terrain by char', () => {
    const d = buildDefIndex(tinyWorld());
    expect(d.weapons.get('rifle')!.range).toBe(4);
    expect(d.buildings.get('hq')!.kind).toBe('hq');
    expect(d.terrainByChar.get('=')).toBe(1);
    expect(d.terrainTypes[d.terrainByChar.get('~')!].id).toBe('water');
  });
});

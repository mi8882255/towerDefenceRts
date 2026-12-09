import { describe, expect, it } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { validateWorld } from '../src/core/validate';
import { buildDefIndex } from '../src/core/defs';
import type { GameState } from '../src/core/types';
import { buildHelpCard, encyclopediaGroups } from '../src/ui/help';
import { levelsFrom, isLevelOpen } from '../src/ui/arcade';
import { tinyWorldInput } from './helpers/tiny-world';

function world() {
  const w = tinyWorldInput() as any;
  w.armorClasses.push({ id: 'heavy', name: 'Heavy' }, { id: 'air', name: 'Aircraft' });
  w.ammoTypes.push({ id: 'ap', name: 'AP shell', damage: 40, vsArmor: { heavy: 2, light: 0.5 }, splashRadius: 1 });
  w.ammoTypes.push({ id: 'fuel', name: 'Fuel', damage: 0 });
  w.weapons.push({ id: 'aa', name: 'AA gun', range: 6, minRange: 1, reloadTime: 0.5, accuracy: 0.6, ammoTypes: ['bullet'], targets: ['air'] });
  w.towers[0].description = 'Cheap machine gun.';
  w.towers[0].loc = { ru: { name: 'Пулемёт', description: 'Дешёвый пулемёт.' } };
  w.units.push({
    id: 'heli', name: 'Gunship', cost: 300, hp: 80, armorClass: 'air', detectionRange: 6, weapons: ['rifle'],
    ammoCapacity: 40, movement: 'air', speed: 3, fuel: 100, fuelUse: 2, retreatHp: 0.3, locked: true, requiresBuilding: 'field',
  });
  w.buildings.push({
    id: 'field', name: 'Airfield', kind: 'airfield', cost: 200, hp: 300, armorClass: 'heavy', detectionRange: 3, storage: 100,
  }, {
    id: 'fac', name: 'Refinery', kind: 'factory', cost: 200, hp: 300, armorClass: 'heavy', detectionRange: 3,
    storage: 200, productionRate: 2, produces: ['fuel'],
  });
  w.towers.push({ id: 'at', name: 'AT gun', cost: 150, hp: 120, armorClass: 'heavy', detectionRange: 6, weapons: ['rifle', 'aa'], ammoCapacity: 30 });
  w.weapons[0].ammoTypes = ['bullet', 'ap'];
  w.upgrades = [
    { id: 'avia', name: 'Aviation', cost: 100, scope: 'global', effects: [{ type: 'unlock', defId: 'heli' }] },
    { id: 'armor', name: 'Armor', cost: 50, scope: 'global', appliesTo: { kind: 'tower', ids: ['mg'] }, effects: [{ type: 'stat', stat: 'hp', op: 'add', value: 50 }] },
  ];
  w.rules = { fuel: { enabled: true, ammoType: 'fuel' } };
  const r = validateWorld(w as WorldInput);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

function world9() {
  const w = tinyWorldInput() as any;
  w.ammoTypes.push({ id: 'fuel', name: 'Fuel', damage: 0 });
  w.units.push({
    id: 'tank', name: 'Tank', cost: 200, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['rifle'],
    ammoCapacity: 20, movement: 'ground', speed: 1, fuel: 100, fuelPerShot: 2, abilities: ['entrench'],
  });
  w.buildings.push({
    id: 'mine', name: 'Mine', kind: 'extractor', cost: 150, hp: 200, armorClass: 'light', detectionRange: 2,
    income: 3, needsResource: true,
  }, {
    id: 'ref', name: 'Refinery', kind: 'factory', cost: 200, hp: 300, armorClass: 'light', detectionRange: 3,
    storage: 200, productionRate: 2, produces: ['fuel'],
  });
  w.upgrades = [
    { id: 'camo', name: 'Camouflage nets', cost: 100, scope: 'global', appliesTo: { kind: 'unit', ids: ['tank'] }, effects: [{ type: 'grantAbility', ability: 'camouflage' }] },
    { id: 'towerCamo', name: 'Tower camo', cost: 100, scope: 'global', appliesTo: { kind: 'tower', ids: [] }, effects: [{ type: 'grantAbility', ability: 'entrench' }] },
  ];
  w.rules = { fuel: { enabled: true, ammoType: 'fuel' } };
  const r = validateWorld(w as WorldInput);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

function stateWith(researched: string[]): GameState {
  return {
    tick: 0, time: 0, nextId: 1, rngState: 1, entities: {}, projectiles: [], waveProgress: [], outcome: 'playing',
    sides: { player: { money: 0, researched, researching: [] }, enemy: { money: 0, researched: [], researching: [] } },
  };
}

describe('help card', () => {
  const w = world();
  const defs = buildDefIndex(w);

  it('describes a tower: weapons, ammo, armor effectiveness, localisation', () => {
    const c = buildHelpCard({ world: w, defs }, 'mg', null, 'en')!;
    expect(c.kind).toBe('tower');
    expect(c.name).toBe('MG Tower');
    expect(c.description).toBe('Cheap machine gun.');
    expect(c.weapons).toHaveLength(1);
    const rifle = c.weapons[0];
    expect(rifle.range).toBe(4);
    expect(rifle.targets).toEqual(['ground']);
    expect(rifle.ammo.map((a) => a.id)).toEqual(['bullet', 'ap']);
    expect(rifle.ammo[1].splash).toBe(1);
    const heavy = c.vsArmor.find((r) => r.armorId === 'heavy')!;
    expect(heavy.mul).toBe(2);
    expect(c.vsArmor.find((r) => r.armorId === 'light')!.mul).toBe(1); // bullet = 1 beats AP 0.5
    expect(c.weakTo).toEqual([]);
    const ru = buildHelpCard({ world: w, defs }, 'mg', null, 'ru')!;
    expect(ru.name).toBe('Пулемёт');
    expect(ru.description).toBe('Дешёвый пулемёт.');
    // uk has no translation → base fields
    expect(buildHelpCard({ world: w, defs }, 'mg', null, 'uk')!.name).toBe('MG Tower');
  });

  it('applies the viewing side research only', () => {
    const st = stateWith(['armor']);
    expect(buildHelpCard({ world: w, defs, state: st }, 'mg', 'player', 'en')!.hp).toBe(150);
    expect(buildHelpCard({ world: w, defs, state: st }, 'mg', 'enemy', 'en')!.hp).toBe(100);
    expect(buildHelpCard({ world: w, defs, state: st }, 'mg', null, 'en')!.hp).toBe(100);
  });

  it('unit: movement, fuel, retreat, launch building, lock and unlocking research', () => {
    const c = buildHelpCard({ world: w, defs }, 'heli', 'player', 'en')!;
    expect(c.unit!.movement).toBe('air');
    expect(c.unit!.layer).toBe('air');
    expect(c.unit!.fuel).toEqual({ capacity: 100, use: 2, ammoName: 'Fuel' });
    expect(c.unit!.retreat).toEqual({ ammo: 0, fuel: 0.25, hp: 0.3 });
    expect(c.unit!.launchFrom).toEqual({ id: 'field', name: 'Airfield' });
    expect(c.locked).toBe(true);
    expect(c.available).toBe(false);
    expect(c.unlockedBy).toEqual([{ id: 'avia', name: 'Aviation', researched: false }]);
    const after = buildHelpCard({ world: w, defs, state: stateWith(['avia']) }, 'heli', 'player', 'en')!;
    expect(after.available).toBe(true);
    // infinite-ammo soldier never retreats for ammo
    expect(buildHelpCard({ world: w, defs }, 'soldier', null, 'en')!.unit!.retreat!.ammo).toBeNull();
  });

  it('weapon details: minRange, air targets, vulnerability of own armor', () => {
    const c = buildHelpCard({ world: w, defs }, 'at', null, 'en')!;
    const aa = c.weapons.find((x) => x.id === 'aa')!;
    expect(aa.minRange).toBe(1);
    expect(aa.targets).toEqual(['air']);
    expect(aa.dps).toBeCloseTo((10 * 0.6) / 0.5, 5);
    expect(c.weakTo.map((x) => x.id)).toEqual(['ap']);
  });

  it('buildings: storage, production, launches, rearm', () => {
    const f = buildHelpCard({ world: w, defs }, 'field', null, 'en')!;
    expect(f.building!.kind).toBe('airfield');
    expect(f.building!.storage).toBe(100);
    expect(f.building!.launches).toEqual([{ id: 'heli', name: 'Gunship' }]);
    expect(f.building!.rearmRate).toBe(20);
    const r = buildHelpCard({ world: w, defs }, 'fac', null, 'en')!;
    expect(r.building!.produces).toEqual([{ id: 'fuel', name: 'Fuel' }]);
    expect(r.building!.productionRate).toBe(2);
    expect(r.weapons).toEqual([]);
    expect(r.vsArmor).toEqual([]);
    expect(buildHelpCard({ world: w, defs }, 'nope', null)).toBeNull();
  });

  it('phase 9: abilities (innate / by research), fuelPerShot, income, needsResource, guards', () => {
    const w9 = world9();
    const d9 = buildDefIndex(w9);
    const tank = buildHelpCard({ world: w9, defs: d9 }, 'tank', null, 'en')!;
    expect(tank.unit!.abilities).toEqual([
      { id: 'entrench', innate: true, grantedBy: [] },
      { id: 'camouflage', innate: false, grantedBy: [{ id: 'camo', name: 'Camouflage nets', researched: false }] },
    ]);
    expect(tank.unit!.fuelPerShot).toBe(2);
    expect(tank.unit!.canGuard).toBe(true);
    const researched = buildHelpCard({ world: w9, defs: d9, state: stateWith(['camo']) }, 'tank', 'player', 'en')!;
    expect(researched.unit!.abilities[1].grantedBy[0].researched).toBe(true);
    // grantAbility for other ids does not apply; soldiers have none
    expect(buildHelpCard({ world: w9, defs: d9 }, 'soldier', null, 'en')!.unit!.abilities).toEqual([]);
    const mine = buildHelpCard({ world: w9, defs: d9 }, 'mine', null, 'en')!;
    expect(mine.building!.income).toBe(3);
    expect(mine.building!.needsResource).toBe(true);
    expect(mine.structure!.maxGuards).toBe(6);
    expect(buildHelpCard({ world: w9, defs: d9 }, 'mg', null, 'en')!.structure!.maxGuards).toBe(6);
    // guards off → no guard info; fuel off → no fuelPerShot
    const off = validateWorld({ ...(w9 as any), rules: { ...(w9 as any).rules, guards: { enabled: false }, fuel: { enabled: false } } }).world!;
    const d0 = buildDefIndex(off);
    expect(buildHelpCard({ world: off, defs: d0 }, 'mine', null, 'en')!.structure!.maxGuards).toBeUndefined();
    const t0 = buildHelpCard({ world: off, defs: d0 }, 'tank', null, 'en')!;
    expect(t0.unit!.canGuard).toBe(false);
    expect(t0.unit!.fuelPerShot).toBeUndefined();
  });

  it('encyclopedia groups every def', () => {
    const g = encyclopediaGroups(w, 'en');
    expect(g.map((x) => x.kind)).toEqual(['tower', 'unit', 'building']);
    expect(g[1].entries.map((e) => e.id)).toEqual(['soldier', 'heli']);
    expect(g[1].entries[1].locked).toBe(true);
  });
});

describe('arcade helpers', () => {
  it('sorts by file name, validates, unlocks sequentially', () => {
    const good = tinyWorldInput();
    const levels = levelsFrom({ '../content/arcade/02-b.json': good, '../content/arcade/01-a.json': good, '../content/arcade/03-c.json': { bad: 1 } });
    expect(levels.map((l) => l.id)).toEqual(['01-a', '02-b', '03-c']);
    expect(levels[0].world).toBeDefined();
    expect(levels[2].world).toBeUndefined();
    expect(levels[2].errors.length).toBeGreaterThan(0);
    expect(isLevelOpen(levels, 0, { completed: [] })).toBe(true);
    expect(isLevelOpen(levels, 1, { completed: [] })).toBe(false);
    expect(isLevelOpen(levels, 1, { completed: ['01-a'] })).toBe(true);
    expect(levelsFrom({})).toEqual([]);
  });
});

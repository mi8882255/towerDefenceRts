import { describe, it, expect } from 'vitest';
import world from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';

describe('default world', () => {
  it('validates', () => {
    const r = validateWorld(world);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  // Content rules of the demo (ARCHITECTURE.md "8c").
  const w = validateWorld(world).world!;
  const unit = (id: string) => w.units.find((u) => u.id === id)!;

  it('every tower / unit / building has a description and ru / uk texts; the world a briefing', () => {
    for (const d of [...w.towers, ...w.units, ...w.buildings]) {
      expect(d.description, d.id).not.toBe('');
      for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.name && d.loc[lang]?.description, `${d.id} loc.${lang}`).toBeTruthy();
    }
    expect(w.meta.briefing).not.toBe('');
    for (const lang of ['ru', 'uk']) expect(w.meta.loc[lang]?.briefing, `meta.loc.${lang}`).toBeTruthy();
  });

  it('armor classes / ammo / weapons / terrain have ru / uk names; upgrades also ru / uk descriptions', () => {
    for (const d of [...w.armorClasses, ...w.ammoTypes, ...w.weapons, ...w.terrainTypes, ...w.upgrades]) {
      for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.name, `${d.id} loc.${lang}.name`).toBeTruthy();
    }
    for (const u of w.upgrades) for (const lang of ['ru', 'uk']) expect(u.loc[lang]?.description, `${u.id} loc.${lang}.description`).toBeTruthy();
  });

  it('aircraft: locked, launched from an airfield, unlocked by research, far pricier than infantry', () => {
    const planes = w.units.filter((u) => u.movement === 'air' && u.behavior !== 'supply');
    expect(planes.length).toBeGreaterThan(0);
    for (const p of planes) {
      expect(p.locked, p.id).toBe(true);
      expect(p.requiresBuilding, p.id).toBe('airfield');
      expect(p.cost, p.id).toBeGreaterThanOrEqual(15 * unit('infantry').cost);
      expect(w.upgrades.some((u) => u.scope === 'global' && u.effects.some((f) => f.type === 'unlock' && f.defId === p.id)), p.id).toBe(true);
    }
    const airfield = w.buildings.find((b) => b.kind === 'airfield')!;
    expect(airfield.storage).toBeGreaterThan(0);
    expect(airfield.rearmRate).toBeGreaterThan(0);
  });

  it('only anti-air weapons list air targets; infantry has infinite short-range rifles', () => {
    for (const wp of w.weapons) {
      if (!wp.targets.includes('air')) continue;
      const vsAir = Math.max(...wp.ammoTypes.map((a) => w.ammoTypes.find((t) => t.id === a)!.vsArmor.air ?? 1));
      expect(vsAir, wp.id).toBeGreaterThanOrEqual(1);
    }
    const inf = unit('infantry');
    expect(inf.infiniteAmmo).toBe(true);
    expect(Math.max(...inf.weapons.map((id) => w.weapons.find((x) => x.id === id)!.range))).toBeLessThanOrEqual(3.5);
  });

  // Phase 9c (ARCHITECTURE.md "9c контент — решения").
  const tower = (id: string) => w.towers.find((t) => t.id === id)!;
  const inZone = (side: string, x: number, y: number) =>
    w.map.buildZones.some((z) => z.side === side && x >= z.rect.x && x < z.rect.x + z.rect.w && y >= z.rect.y && y < z.rect.y + z.rect.h);

  it('ore deposits in both halves (and shared ones); an extractor that needs them; the player starts with one', () => {
    const ore = w.terrainTypes.filter((t) => t.resource).map((t) => t.char);
    expect(ore.length).toBeGreaterThan(0);
    const tiles: [number, number][] = [];
    w.map.rows.forEach((r, y) => [...r].forEach((c, x) => { if (ore.includes(c)) tiles.push([x, y]); }));
    for (const side of ['player', 'enemy']) expect(tiles.filter(([x, y]) => inZone(side, x, y)).length, side).toBeGreaterThanOrEqual(6);
    expect(tiles.some(([x, y]) => inZone('player', x, y) && inZone('enemy', x, y))).toBe(true); // contested
    const ex = w.buildings.filter((b) => b.kind === 'extractor');
    expect(ex.length).toBeGreaterThan(0);
    for (const b of ex) { expect(b.needsResource).toBe(true); expect(b.income).toBeGreaterThan(0); }
    expect(w.map.structures.some((s) => s.side === 'player' && ex.some((b) => b.id === s.defId))).toBe(true);
  });

  it('a gentle start: more money, free towers, small first waves, no raiders in the first two minutes', () => {
    expect(w.rules.startMoney.player).toBeGreaterThanOrEqual(700);
    expect(w.map.structures.filter((s) => s.side === 'player' && w.towers.some((t) => t.id === s.defId)).length).toBeGreaterThanOrEqual(3);
    const first = [...w.waves].sort((a, b) => a.at - b.at)[0];
    expect(first.at).toBeGreaterThanOrEqual(20);
    expect(first.groups.reduce((a, g) => a + g.count, 0)).toBeLessThanOrEqual(6);
    for (const wv of w.waves) if (wv.at < 120) for (const g of wv.groups) expect(unit(g.unitId).behavior, `wave at ${wv.at}`).not.toBe('raider');
  });

  it('infantry is much slower than vehicles; tanks burn fuel when firing and run dry in a long fight', () => {
    for (const id of ['apc', 'tank', 'buggy']) expect(unit('infantry').speed, id).toBeLessThanOrEqual(0.6 * unit(id).speed);
    expect(unit('tank').fuelPerShot).toBeGreaterThan(0);
    expect(unit('tank').fuel).toBeLessThanOrEqual(100);
  });

  it('towers hold several times a mobile unit\'s ammo, start low and stockpile; repair is cheap enough', () => {
    for (const [t, u] of [['mg_nest', 'buggy'], ['cannon_tower', 'tank'], ['missile_tower', 'attack_plane']]) {
      expect(tower(t).ammoCapacity, t).toBeGreaterThanOrEqual(3 * unit(u).ammoCapacity);
    }
    expect(w.rules.startAmmo.builtStructures).toBeLessThanOrEqual(0.35);
    expect(w.rules.logistics.topUpStructures).toBe(true);
    expect(w.rules.repair.enabled).toBe(true);
    for (const t of w.towers) expect(t.hp * w.rules.repair.costPerHp, t.id).toBeLessThan(0.5 * t.cost);
  });

  it('ground combat units can dig in on order; camouflage is a lab research for them', () => {
    for (const id of ['infantry', 'apc', 'tank']) expect(unit(id).abilities, id).toContain('entrench');
    for (const u of w.units) if (u.behavior === 'supply' || u.movement === 'air') expect(u.abilities, u.id).toEqual([]);
    const camo = w.upgrades.filter((u) => u.effects.some((f) => f.type === 'grantAbility' && f.ability === 'camouflage'));
    expect(camo.length).toBe(1);
    expect(camo[0].scope).toBe('global');
    expect(camo[0].appliesTo).toEqual({ kind: 'unit', ids: ['infantry', 'apc', 'tank'] });
    expect(w.buildings.some((b) => b.kind === 'lab')).toBe(true);
  });

  it('fuel is on: a factory makes it, vehicles and aircraft burn it', () => {
    expect(w.rules.fuel.enabled).toBe(true);
    const ft = w.rules.fuel.ammoType!;
    expect(w.buildings.some((b) => b.kind === 'factory' && b.produces.includes(ft))).toBe(true);
    for (const id of ['tank', 'apc', 'buggy', 'attack_plane', 'bomber', 'stealth_drone']) expect(unit(id).fuel, id).toBeGreaterThan(0);
    expect(unit('infantry').retreatAmmo).toBeNull();
    expect(unit('tank').retreatAmmo).toBeGreaterThan(0);
    expect(w.rules.squads.enabled).toBe(false);
  });

  // Phase 11c: the sides are equal.
  it('mirror-symmetric: equal money / income, mirrored tiles, structures and spawns; every wave has a player-side copy', () => {
    expect(w.rules.startMoney.player).toBe(w.rules.startMoney.enemy);
    expect(w.rules.income.player).toBe(w.rules.income.enemy);
    const rows = w.map.rows;
    for (const r of rows) expect(r).toBe([...r].reverse().join(''));
    const size = (id: string) => w.buildings.find((d) => d.id === id)?.w ?? 1; // towers are 1x1
    const key = (side: string) => w.map.structures.filter((s) => s.side === side)
      .map((s) => `${s.defId}@${side === 'player' ? s.x : w.map.width - s.x - size(s.defId)},${s.y}`).sort();
    expect(key('enemy')).toEqual(key('player'));
    const sp = (side: string) => w.map.spawns.filter((s) => s.side === side).map((s) => `${side === 'player' ? s.x : w.map.width - 1 - s.x},${s.y}`).sort();
    expect(sp('enemy')).toEqual(sp('player'));
    const sig = (side: string) => w.waves.filter((v) => v.side === side).map((v) => `${v.at}:${v.spawnId.slice(2)}:${JSON.stringify(v.groups)}`).sort();
    expect(sig('player')).toEqual(sig('enemy'));
    expect(sig('enemy').length).toBeGreaterThan(0);
    expect(w.rules.winOnWavesCleared).toBe(false);
  });
});

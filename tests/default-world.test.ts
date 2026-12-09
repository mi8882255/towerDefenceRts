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

  it('fuel is on: a factory makes it, vehicles and aircraft burn it', () => {
    expect(w.rules.fuel.enabled).toBe(true);
    const ft = w.rules.fuel.ammoType!;
    expect(w.buildings.some((b) => b.kind === 'factory' && b.produces.includes(ft))).toBe(true);
    for (const id of ['tank', 'apc', 'buggy', 'attack_plane', 'bomber', 'stealth_drone']) expect(unit(id).fuel, id).toBeGreaterThan(0);
    expect(unit('infantry').retreatAmmo).toBeNull();
    expect(unit('tank').retreatAmmo).toBeGreaterThan(0);
    expect(w.rules.squads.enabled).toBe(false);
  });
});

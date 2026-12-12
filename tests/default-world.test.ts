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
    // phase 13e: no build zones (build anywhere) — the halves of the map stand in for the zones
    const half = (side: string, x: number) => (side === 'player' ? x < w.map.width / 2 : x >= w.map.width / 2);
    for (const side of ['player', 'enemy']) expect(tiles.filter(([x, y]) => (w.map.buildZones.length ? inZone(side, x, y) : half(side, x))).length, side).toBeGreaterThanOrEqual(6);
    expect(tiles.some(([x, y]) => Math.abs(x - w.map.width / 2) <= 6)).toBe(true); // contested: by the river
    const ex = w.buildings.filter((b) => b.kind === 'extractor');
    expect(ex.length).toBeGreaterThan(0);
    for (const b of ex) { expect(b.needsResource).toBe(true); expect(b.income).toBeGreaterThan(0); }
    expect(w.map.structures.some((s) => s.side === 'player' && ex.some((b) => b.id === s.defId))).toBe(true);
  });

  it('a gentle start: more money, free towers, small first waves, no raiders in the first two minutes', () => {
    expect(w.rules.startMoney.player).toBeGreaterThanOrEqual(700);
    expect(w.map.structures.filter((s) => s.side === 'player' && w.towers.some((t) => t.id === s.defId)).length).toBeGreaterThanOrEqual(3);
    const first = [...w.waves].filter((x) => x.at > 0).sort((a, b) => a.at - b.at)[0]; // (at 0: the starting builders)
    expect(first.at).toBeGreaterThanOrEqual(20);
    expect(first.groups.reduce((a, g) => a + g.count, 0)).toBeLessThanOrEqual(6);
    for (const wv of w.waves) if (wv.at < 120) for (const g of wv.groups) expect(unit(g.unitId).behavior, `wave at ${wv.at}`).not.toBe('raider');
  });

  it('RTS rules (13e): build anywhere with crews and materials, timed production, the start builders, new field / hidden defs', () => {
    expect(w.map.buildZones).toEqual([]);
    expect(w.rules.construction.crews.enabled).toBe(true);
    expect(w.rules.construction.materials).toBe(true);
    expect(w.rules.production.enabled).toBe(true);
    expect(w.ammoTypes.some((a) => a.id === w.rules.construction.materialsAmmoType)).toBe(true);
    for (const f of w.buildings.filter((b) => b.kind === 'factory')) expect(f.produces).toContain('materials');
    expect(unit('infantry').abilities).toContain('build');
    expect(unit('infantry').produceTime).toBeGreaterThanOrEqual(2);
    expect(unit('infantry').produceTime).toBeLessThanOrEqual(3);
    for (const id of ['buggy', 'apc']) expect(unit(id).produceTime, id).toBeGreaterThanOrEqual(12);
    expect(unit('supply_truck').produceTime).toBe(10);
    expect(unit('tank').produceTime).toBeGreaterThanOrEqual(25);
    expect(unit('attack_plane').produceTime).toBe(45);
    // (phase 15b: the artillery battery is the slow, 3-man exception)
    for (const t of w.towers.filter((x) => x.id !== 'artillery_battery')) { expect(t.buildTime, t.id).toBeGreaterThanOrEqual(30); expect(t.buildTime, t.id).toBeLessThanOrEqual(90); expect(t.crew).toBe(2); }
    expect(w.towers.find((t) => t.id === 'flak_tower')!.buildTime).toBeGreaterThanOrEqual(40);
    for (const b of w.buildings.filter((x) => x.kind !== 'hq' && x.kind !== 'terrain' && x.id !== 'field_depot')) { expect(b.buildTime, b.id).toBeGreaterThanOrEqual(40); expect(b.buildTime, b.id).toBeLessThanOrEqual(120); }
    // starting builders: a free wave at 0 per side that starts two sites
    for (const side of ['player', 'enemy']) {
      const s = w.waves.find((x) => x.at === 0 && x.side === side)!;
      expect(s.builds.length).toBe(2);
      expect(s.groups[0].count).toBe(4);
      expect(w.units.find((u) => u.id === s.groups[0].unitId)!.abilities).toContain('build');
    }
    // field depot / cache depot / ambush nest / AT post: cheap, quick, hidden where meant, texts in ru / uk
    const fd = w.buildings.find((b) => b.id === 'field_depot')!, cd = w.buildings.find((b) => b.id === 'cache_depot')!, dp = w.buildings.find((b) => b.id === 'depot')!;
    expect(fd.kind).toBe('depot');
    expect(fd.cost).toBeLessThan(dp.cost); expect(fd.storage).toBeLessThan(dp.storage); expect(fd.hp).toBeLessThan(dp.hp); expect(fd.crew).toBe(2);
    expect(fd.camouflage).toBe(false);
    // phase 17d: the field depot is fast and fragile, fortified by a timed local upgrade; trucks can be homed at depots and factories; two barracks slots
    expect(fd.buildTime).toBeLessThanOrEqual(30); expect(fd.hp).toBeLessThanOrEqual(150); expect(fd.maxExtraTrucks).toBeGreaterThan(0); expect(fd.truckUnit).toBe('supply_truck');
    const fort = w.upgrades.find((u) => u.id === 'fortify_depot')!;
    expect(fd.upgrades).toContain('fortify_depot');
    expect(fort.scope).toBe('local'); expect(fort.upgradeTime).toBeGreaterThanOrEqual(45); expect(fort.materials).toBeGreaterThan(0);
    expect(fort.effects).toEqual(expect.arrayContaining([expect.objectContaining({ stat: 'hp', op: 'mul', value: 3 }), expect.objectContaining({ stat: 'storage', op: 'mul', value: 2 })]));
    for (const b of w.buildings.filter((x) => x.kind === 'factory')) expect(b.maxExtraTrucks, b.id).toBeGreaterThanOrEqual(4);
    expect(w.buildings.find((b) => b.kind === 'barracks')!.productionSlots).toBe(2);
    expect(w.rules.orders.entrenchCamo && w.rules.orders.springOnDamage && w.rules.artillery.clearanceIgnoresDugIn).toBe(true);
    expect(cd.camouflage).toBe(true); expect(cd.cost).toBeGreaterThan(fd.cost);
    for (const id of ['ambush_nest', 'at_post']) expect(w.towers.find((t) => t.id === id)!.camouflage, id).toBe(true);
    expect(w.towers.find((t) => t.id === 'ambush_nest')!.weapons).toEqual(['mg']); // short range: hunts trucks and infantry
    for (const t of w.towers.filter((x) => x.camouflage)) expect(t.hp, t.id).toBeLessThan(w.towers.find((x) => x.id === 'cannon_tower')!.hp);
  });

  it('infantry is much slower than vehicles; tanks burn fuel when firing and run dry in a long fight', () => {
    for (const id of ['apc', 'tank', 'buggy']) expect(unit('infantry').speed, id).toBeLessThanOrEqual(0.6 * unit(id).speed);
    expect(unit('tank').fuelPerShot).toBeGreaterThan(0);
    expect(unit('tank').fuel).toBeLessThanOrEqual(130);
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

  it('phase 14b: faster factories, production research I/II, plans and resume-fuel rules', () => {
    const b = (id: string) => w.buildings.find((x) => x.id === id)!;
    expect([b('refinery').productionRate, b('ammo_factory').productionRate, b('munitions_plant').productionRate]).toEqual([5, 6, 3]);
    const r1 = w.upgrades.find((u) => u.id === 'research_fast_production_1')!;
    const r2 = w.upgrades.find((u) => u.id === 'research_fast_production_2')!;
    expect(r2.requires).toEqual([r1.id]);
    expect(w.upgrades.some((u) => u.id === 'research_fast_factory')).toBe(false);
    expect(w.rules.construction.plans).toEqual({ enabled: true, maxPlans: 8 }); // phase 20a: 4 → 8
    expect(w.rules.construction.guardKeepBuilders).toBe(2);
    expect(w.rules.retreat.resumeFuelFraction).toBe(0.7);
  });
});

/**
 * Phase 15b: artillery content (tools/demo-defs.json + RTS overlay) — defs sanity, TD worlds untouched, and scripted
 * balance scenarios on the demo's real defs: a howitzer with a spotter beats a tower cluster slowly, loses to a fast raid,
 * and two howitzers do not trivially kill a defended HQ.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import demo from '../src/content/default-world.json';
import { Simulation } from '../src/core/sim';
import { spawnUnit, placeStructure } from '../src/core/economy';
import { WorldSchema, type Side } from '../src/core/schema';
import type { Entity } from '../src/core/types';
import { ctxOf } from './helpers/sim-helpers';

const W = 60, H = 20;

/** The demo's defs on an open map; no waves / income / fog; HQs far apart (player 0,9 — enemy at the far edge). */
function arena(mod: (w: any) => void = () => {}) {
  const w: any = structuredClone(demo);
  w.waves = [];
  w.rules = { income: { player: 0, enemy: 0 }, winOnWavesCleared: false, orders: { camoDetectionMul: 0.8 } };
  w.map = {
    width: W, height: H, rows: Array.from({ length: H }, () => '.'.repeat(W)), roads: [],
    spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 9.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 9.5 }],
    structures: [{ defId: 'hq', side: 'player', x: 0, y: 9 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 9 }], buildZones: [],
  };
  // an unarmed observer (a tank's hull and sight, no gun: a gun would do the artillery's work and confound the scenarios)
  const t = structuredClone(w.units.find((u: any) => u.id === 'tank'));
  w.units.push({ ...t, id: 'observer', name: 'Observer', weapons: [], ammoCapacity: 0, locked: false, requiresBuilding: undefined, loc: {} });
  mod(w);
  return WorldSchema.parse(w);
}

function unit(sim: Simulation, side: Side, defId: string, x: number, y: number, hold = true): Entity {
  const e = spawnUnit(ctxOf(sim), side, defId, { x, y });
  if (hold) { e.order = { type: 'hold', x, y }; e.state = 'idle'; }
  return e;
}
const tower = (sim: Simulation, side: Side, defId: string, x: number, y: number) => {
  const e = placeStructure(ctxOf(sim), side, defId, x, y, true);
  for (const k of Object.keys(e.ammo)) e.ammo[k] = 1e6;
  return e;
};
const alive = (sim: Simulation, es: Entity[]) => es.filter((e) => (sim.state.entities[e.id]?.hp ?? 0) > 0).length;
const hp = (sim: Simulation, e: Entity) => sim.state.entities[e.id]?.hp ?? 0;

describe('15b artillery content', () => {
  const w = arena();
  const unitDef = (id: string) => w.units.find((u) => u.id === id)!;

  it('defs: howitzer / battery / shells / research as designed, all with ru + uk texts', () => {
    const h = unitDef('howitzer');
    expect(h.locked).toBe(true);
    expect(h.cost).toBeGreaterThanOrEqual(400);
    expect(h.hp).toBeLessThanOrEqual(300);
    expect(h.mobility).toBe('tracked');
    expect(h.produceTime).toBeGreaterThanOrEqual(30);
    const gun = w.weapons.find((x) => x.id === 'howitzer_gun')!;
    expect(gun).toMatchObject({ indirect: true, friendlyFire: true, minRange: 4, range: 15, scatter: 2.5 });
    expect(gun.reloadTime).toBeGreaterThanOrEqual(6);
    expect(gun.ammoTypes).toEqual(['artillery_shells']);
    const bat = w.towers.find((t) => t.id === 'artillery_battery')!;
    expect(bat.locked).toBe(true);
    expect(bat.crew).toBe(3);
    expect(w.weapons.find((x) => x.id === 'battery_gun')!.range).toBe(16);
    // shells: only the shell works makes them
    const makers = w.buildings.filter((b) => b.produces.includes('artillery_shells')).map((b) => b.id);
    expect(makers).toEqual(['munitions_plant']);
    const shells = w.ammoTypes.find((a) => a.id === 'artillery_shells')!;
    expect(shells.cost).toBeGreaterThanOrEqual(5 * w.ammoTypes.find((a) => a.id === 'he_shells')!.cost);
    const unlock = w.upgrades.find((u) => u.id === 'research_artillery')!;
    expect(unlock.effects.map((e: any) => e.defId).sort()).toEqual(['artillery_battery', 'howitzer']);
    const recon = w.upgrades.find((u) => u.id === 'research_artillery_recon')!;
    expect(recon.requires).toEqual(['research_artillery']);
    expect(recon.effects).toEqual([{ type: 'grantAbility', ability: 'blindFire' }]);
    expect(w.upgrades.find((u) => u.id === 'research_ballistic_tables')!.effects).toEqual([{ type: 'stat', stat: 'scatter', op: 'mul', value: 0.7 }]);
    for (const d of [h, bat, ...['artillery_shells'].map((i) => w.ammoTypes.find((a) => a.id === i)!), ...['research_artillery', 'research_artillery_recon', 'research_ballistic_tables'].map((i) => w.upgrades.find((u) => u.id === i)!)]) {
      for (const lang of ['ru', 'uk']) expect((d as any).loc[lang]?.name, `${d.id} ${lang}`).toBeTruthy();
    }
    for (const d of [h, bat]) for (const lang of ['ru', 'uk']) expect(d.loc[lang]?.description, `${d.id} ${lang}`).toMatch(/watch|setFireTarget|корректировщ|коригувальн/);
    expect(w.rules.orders.camoDetectionMul).toBe(0.8);
  });

  it('TD levels (arcade 01–05, 07–08, simple) have no artillery content and keep camoDetectionMul 1', () => {
    for (const dir of ['arcade', 'simple']) {
      for (const f of readdirSync(new URL(`../src/content/${dir}`, import.meta.url))) {
        const raw = readFileSync(new URL(`../src/content/${dir}/${f}`, import.meta.url), 'utf8');
        const j = JSON.parse(raw);
        const rts = !!j.rules?.construction?.crews?.enabled;
        if (rts) continue;
        expect(raw, f).not.toMatch(/artillery|howitzer/);
        expect(j.rules?.orders?.camoDetectionMul, f).toBeUndefined();
      }
    }
  });
});

describe('15b artillery balance (scripted scenarios, demo defs)', () => {
  // A cluster of four MG nests (range 4, sight 4.5) at x = 40; the spotter is an unarmed observer (sight 5, 850 hp) 4.4-4.7 tiles off: it sees every
  // nest and none can shoot it. Anything with a bigger gun (a cannon tower sees 8) would kill a spotter before it spots: that is the
  // artillery's real price. The howitzer stands 9 tiles behind the spotter.
  const cluster = (sim: Simulation) => [8, 9, 11, 12].map((y) => tower(sim, 'enemy', 'mg_nest', 40, y));
  const spotter = (sim: Simulation) => unit(sim, 'player', 'observer', 36.2, 10.5);
  const fullAmmo = (e: Entity) => { for (const k of Object.keys(e.ammo)) e.ammo[k] = 1e6; };

  it('a howitzer with a spotter grinds down a tower cluster — slowly (needs many minutes, not seconds)', () => {
    const sim = new Simulation(arena());
    const towers = cluster(sim);
    const h = unit(sim, 'player', 'howitzer', 27, 10.5);
    fullAmmo(h); // an endless truck line: the best case for the artillery
    spotter(sim);
    sim.run(60);
    expect(alive(sim, towers), 'not wiped in the first minute').toBeGreaterThanOrEqual(2);
    sim.run(1440);
    expect(hp(sim, h), 'the howitzer was never reached').toBeGreaterThan(0);
    expect(alive(sim, towers), 'wiped in twenty-five minutes').toBe(0);
  });

  it('without a spotter the howitzer (4 tiles of its own sight) does nothing against that cluster', () => {
    const sim = new Simulation(arena());
    const towers = cluster(sim);
    const h = unit(sim, 'player', 'howitzer', 27, 10.5);
    fullAmmo(h);
    sim.run(120);
    expect(alive(sim, towers)).toBe(towers.length);
  });

  it('its shells run out: 8 rounds are not enough to clear the cluster', () => {
    const sim = new Simulation(arena());
    const towers = cluster(sim);
    const h = unit(sim, 'player', 'howitzer', 27, 10.5);
    spotter(sim);
    sim.run(200);
    expect(Object.values(h.ammo).reduce((s, n) => s + n, 0)).toBe(0);
    expect(alive(sim, towers)).toBeGreaterThanOrEqual(2);
  });

  it('a fast raid (buggies) kills the howitzer before the cluster is gone', () => {
    const sim = new Simulation(arena());
    const towers = cluster(sim);
    const h = unit(sim, 'player', 'howitzer', 27, 10.5);
    fullAmmo(h);
    spotter(sim);
    const raiders = [0, 1, 2].map((i) => unit(sim, 'enemy', 'buggy', 55, 6 + 3 * i, false));
    for (const r of raiders) r.order = { type: 'attackMove', x: 27, y: 10 } as any;
    sim.run(90);
    expect(hp(sim, h)).toBe(0);
    expect(alive(sim, towers)).toBeGreaterThanOrEqual(3);
  });

  it('two howitzers do not trivially kill an HQ defended by towers and guards', () => {
    const sim = new Simulation(arena());
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'hq')!;
    const guards = [tower(sim, 'enemy', 'cannon_tower', 53, 7), tower(sim, 'enemy', 'cannon_tower', 53, 12), tower(sim, 'enemy', 'mg_nest', 52, 10)];
    for (let i = 0; i < 4; i++) unit(sim, 'enemy', 'infantry', 54.5, 8 + i);
    const h1 = unit(sim, 'player', 'howitzer', 45, 8);
    const h2 = unit(sim, 'player', 'howitzer', 45, 12);
    // the worst case for the defence: an invulnerable spotter 5 tiles from the HQ (a real one dies to the cannon towers in seconds)
    const sp = unit(sim, 'player', 'observer', 55.5, 10.5);
    sp.hp = 1e9;
    const start = hq.hp;
    sim.run(200); // both are dry long before (2 × 8 shells at 7 s)
    expect(Object.values(h1.ammo).concat(Object.values(h2.ammo)).reduce((s, n) => s + n, 0)).toBe(0);
    expect(hp(sim, hq)).toBeGreaterThan(start * 0.5);
    expect(alive(sim, guards)).toBeGreaterThanOrEqual(2);
  });

  it('even ordered to bombard the HQ point itself, 2 × 8 shells leave most of it standing', () => {
    const sim = new Simulation(arena());
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'hq')!;
    tower(sim, 'enemy', 'cannon_tower', 53, 7);
    unit(sim, 'enemy', 'infantry', 54.5, 8.5);
    const hs = [unit(sim, 'player', 'howitzer', 45, 8), unit(sim, 'player', 'howitzer', 45, 12)];
    unit(sim, 'player', 'observer', 55.5, 10.5).hp = 1e9;
    sim.enqueue({ type: 'orderUnits', side: 'player', ids: hs.map((h) => h.id), order: { type: 'bombard', x: hq.x, y: hq.y } });
    sim.run(200);
    expect(hs.every((h) => Object.values(h.ammo).reduce((a, n) => a + n, 0) === 0)).toBe(true);
    expect(hp(sim, hq)).toBeGreaterThan(1500 * 0.4);
    expect(hp(sim, hq)).toBeLessThan(1500); // ... but it does hurt
  });
});

/** Phase 14d UI helpers: plans (info, quota, placement block), depot stock rows, truck units, i18n. */
import { describe, expect, it } from 'vitest';
import type { WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import { placeStructure, spawnUnit } from '../src/core/economy';
import { depotInfo, planBlock, planInfo, planQuota, siteAt, truckUnits } from '../src/ui/site';
import { structureInfoKey } from '../src/ui/hud-orders';
import { t, setLang } from '../src/i18n';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

function world(mod: (w: WorldInput) => void = () => {}) {
  return quietWorld((w) => {
    w.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0 });
    w.towers.push({ id: 'bunker', name: 'Bunker', cost: 100, hp: 200, armorClass: 'light', detectionRange: 5, weapons: ['rifle'], ammoCapacity: 50, buildTime: 10, crew: 1 });
    w.units.push(
      { id: 'sapper', name: 'Sapper', cost: 10, hp: 50, armorClass: 'light', detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true, movement: 'ground', speed: 2, abilities: ['build'] },
      { id: 'truck', name: 'Truck', cost: 20, hp: 50, armorClass: 'light', detectionRange: 0, movement: 'road', speed: 4, behavior: 'supply', cargo: 100 },
    );
    w.buildings.push({ id: 'depot', name: 'Depot', kind: 'depot', cost: 50, hp: 100, armorClass: 'light', detectionRange: 0, w: 2, h: 2, storage: 200 });
    w.rules!.startMoney = { player: 1000, enemy: 1000 };
    w.rules!.construction = { plans: { enabled: true, maxPlans: 2 }, crews: { enabled: true } };
    mod(w);
  });
}

describe('14d plans', () => {
  it('planInfo / planQuota / planBlock', () => {
    const sim = new Simulation(world());
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 3, y: 8 });
    sim.step();
    const ctx = ctxOf(sim);
    const p = Object.values(sim.state.entities).find((e) => e.planned)!;
    expect(planInfo(ctx, p)).toEqual({ waits: ['builder'], refund: 100 });
    expect(planQuota(ctx, 'player')).toEqual({ n: 1, max: 2 });
    expect(planBlock(ctx, 'player', 3, 8, 1, 1)).toBe('overlap');
    expect(planBlock(ctx, 'player', 3, 6, 1, 1)).toBeNull();
    expect(planBlock(ctx, 'enemy', 3, 8, 1, 1)).toBeNull();
    expect(siteAt(sim.state, sim.defs, 'player', 3.5, 8.5)?.id).toBe(p.id);
    const k = structureInfoKey(sim as never, p);
    spawnUnit(ctx, 'player', 'sapper', { x: 3.5, y: 9.5 });
    sim.run(2);
    expect(planInfo(ctxOf(sim), p)).toBeNull(); // started
    expect(structureInfoKey(sim as never, p)).not.toBe(k);
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 3, y: 6 });
    sim.step();
    sim.enqueue({ type: 'build', side: 'player', defId: 'bunker', x: 4, y: 8 });
    sim.step();
    expect(planQuota(ctxOf(sim), 'player')).toEqual({ n: 2, max: 2 });
    expect(planBlock(ctxOf(sim), 'player', 5, 7, 1, 1)).toBe('limit');
  });

  it('plans off: no quota, no block', () => {
    const sim = new Simulation(world((w) => { w.rules!.construction = { crews: { enabled: true } }; }));
    expect(planQuota(ctxOf(sim), 'player')).toBeNull();
    expect(planBlock(ctxOf(sim), 'player', 3, 8, 1, 1)).toBeNull();
  });
});

describe('14d depots and trucks', () => {
  it('depot rows: used types with share, request state; unused stock listed', () => {
    const sim = new Simulation(world());
    const ctx = ctxOf(sim);
    const d = placeStructure(ctx, 'player', 'depot', 3, 8, true);
    expect(depotInfo(ctx, d)!.rows).toEqual([]);
    placeStructure(ctx, 'player', 'bunker', 5, 8, true);
    sim.step(); // depotUsedTypes is memoised per tick
    d.ammo = {};
    const di = depotInfo(ctxOf(sim), d)!;
    expect(di.capacity).toBe(200);
    expect(di.rows.length).toBeGreaterThan(0);
    expect(di.rows.every((r) => r.used && r.requesting && !r.filled)).toBe(true);
    expect(di.requesting).toBe(true);
    for (const r of di.rows) d.ammo[r.type] = r.share;
    const full = depotInfo(ctxOf(sim), d)!;
    expect(full.rows.every((r) => r.filled && !r.requesting)).toBe(true);
    expect(depotInfo(ctxOf(sim), Object.values(sim.state.entities).find((e) => e.defId === 'bunker')!)).toBeNull();
  });

  it('truckUnits', () => {
    const sim = new Simulation(world());
    expect(truckUnits(sim.world.units).map((u) => u.id)).toEqual(['truck']);
  });
});

describe('14d i18n', () => {
  it('keys exist in en/ru/uk', () => {
    for (const l of ['en', 'ru', 'uk'] as const) {
      setLang(l);
      for (const k of ['plan.cancel', 'plan.count', 'plan.waitBuilder', 'plan.ghostLimit', 'depot.filled', 'truck.title', 'ev.constructionStarted']) {
        expect(t(k, { n: 1, max: 2, name: 'x' })).not.toBe(k);
      }
    }
    setLang('en');
  });
});

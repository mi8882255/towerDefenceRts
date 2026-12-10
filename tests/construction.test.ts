import { describe, expect, it } from 'vitest';
import { Simulation } from '../src/core/sim';
import type { WorldInput } from '../src/core/schema';
import type { Entity, GameEvent, GameState } from '../src/core/types';
import { applyDamage } from '../src/core/combat';
import { removeEntity } from '../src/core/economy';
import { validateWorld } from '../src/core/validate';
import { ctxOf, makeWorld, quietWorld, runUntil } from './helpers/sim-helpers';
import { tinyWorldInput } from './helpers/tiny-world';

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) =>
  ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);

const byDef = (sim: Simulation, defId: string): Entity[] =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId);

/** Materials world: 'mats' ammo, a factory making it with one road truck, mg needs 200 mats. */
function withMaterials(w: WorldInput, opts: { factory?: boolean } = {}): void {
  w.ammoTypes.push({ id: 'mats', name: 'Materials', damage: 0 });
  w.towers[0].materials = 200;
  w.towers[0].buildTime = 4;
  w.units.push({
    id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
    movement: 'road', speed: 4, behavior: 'supply', cargo: 100,
  });
  w.buildings.push({
    id: 'fac', name: 'Factory', kind: 'factory', cost: 100, hp: 300, armorClass: 'light', detectionRange: 0,
    w: 2, h: 2, produces: ['mats', 'bullet'], productionRate: 0, storage: 1000, truckUnit: 'truck', truckCount: 1,
  });
  if (opts.factory !== false) w.map.structures!.push({ defId: 'fac', side: 'player', x: 2, y: 6 });
  w.rules!.construction = { materials: true, materialsAmmoType: 'mats' };
}

/** Engineers world: ground engineers kept by the player HQ. */
function withEngineers(w: WorldInput, count: number, rebuild = 15): void {
  w.units.push({
    id: 'eng', name: 'Engineer', cost: 0, hp: 20, armorClass: 'light', detectionRange: 0,
    movement: 'ground', speed: 2, behavior: 'engineer',
  });
  const hq = w.buildings.find((b) => b.id === 'hq')!;
  hq.engineerUnit = 'eng';
  hq.engineerCount = count;
  hq.engineerRebuildTime = rebuild;
  w.rules!.construction = { ...(w.rules!.construction ?? {}), requireEngineers: true };
}

const playerEngs = (sim: Simulation): Entity[] => byDef(sim, 'eng').filter((e) => e.side === 'player');

function factoryOf(sim: Simulation): Entity {
  return byDef(sim, 'fac')[0];
}

describe('construction: hp growth', () => {
  it('starts at hpStartFraction and grows with progress; damage taken stays taken', () => {
    const sim = new Simulation(quietWorld());
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    sim.step();
    const t = byDef(sim, 'mg')[0];
    // 10% + one tick of progress (0.05 s of 3 s) × 90%
    expect(t.hp).toBeCloseTo(10 + (0.05 / 3) * 90, 6);
    sim.run(1.45); // 1.5 s built in total → 10 + 45
    expect(t.hp).toBeCloseTo(55, 6);
    applyDamage(ctxOf(sim), t, 20, 'enemy');
    const ev = sim.run(1.6);
    expect(ofType(ev, 'built').map((e) => e.entityId)).toEqual([t.id]);
    expect(t.hp).toBeCloseTo(80, 6);
  });

  it('pre-placed structures and hpStartFraction 1 keep full hp', () => {
    const sim = new Simulation(quietWorld((w) => { w.rules!.construction = { hpStartFraction: 1 }; }));
    expect(byDef(sim, 'hq').every((h) => h.hp === 500)).toBe(true);
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    sim.step();
    expect(byDef(sim, 'mg')[0].hp).toBe(100);
  });
});

describe('construction: materials', () => {
  it('without deliveries the build stalls (event once) and resumes when materials arrive', () => {
    const sim = new Simulation(quietWorld((w) => withMaterials(w, { factory: false })));
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    const ev = sim.run(5);
    const t = byDef(sim, 'mg')[0];
    expect(t.buildRemaining).toBe(4);
    expect(t.hp).toBeCloseTo(10, 6);
    expect(ofType(ev, 'constructionStalled')).toEqual([{ type: 'constructionStalled', entityId: t.id, reason: 'materials' }]);

    // Half the materials → half the build, then a new stall.
    t.materials = 100;
    const ev2 = sim.run(4);
    expect(t.buildRemaining).toBeCloseTo(2, 6);
    expect(t.materials ?? 0).toBeLessThan(1e-6);
    expect(ofType(ev2, 'constructionStalled')).toHaveLength(1);
    t.materials = 100;
    const ev3 = sim.run(2.1);
    expect(ofType(ev3, 'built').map((e) => e.entityId)).toEqual([t.id]);
    expect(t.hp).toBeCloseTo(100, 6);
  });

  it('trucks deliver materials from a factory and the structure completes', () => {
    const sim = new Simulation(quietWorld((w) => withMaterials(w)));
    sim.step();
    factoryOf(sim).ammo = { mats: 400 };
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 5, y: 7 });
    sim.step();
    const t = byDef(sim, 'mg')[0];
    const ev = runUntil(sim, 60, (e) => e.some((x) => x.type === 'built'));
    expect(ofType(ev, 'built').map((e) => e.entityId)).toEqual([t.id]);
    const deliveries = ofType(ev, 'delivered').filter((d) => d.toId === t.id);
    expect(deliveries.reduce((n, d) => n + d.rounds, 0)).toBe(200);
    expect(factoryOf(sim).ammo.mats).toBe(200);
  });

  it('several trucks deliver materials to one site in parallel', () => {
    const run = (trucks: number) => {
      const sim = new Simulation(quietWorld((w) => {
        withMaterials(w);
        w.rules!.offRoad = false; // 12f: legacy road trucks (long trips make the parallel speed-up measurable)
        w.towers[0].materials = 300;
        w.towers[0].buildTime = 2;
        w.buildings.find((b) => b.id === 'fac')!.truckCount = trucks;
        w.units.find((u) => u.id === 'truck')!.speed = 0.5;
      }));
      sim.step();
      factoryOf(sim).ammo = { mats: 1000 };
      sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 7, y: 8 });
      sim.step();
      const site = byDef(sim, 'mg')[0];
      sim.run(1);
      const assigned = Object.values(sim.state.entities).filter((e) => e.defId === 'truck' && e.deliverToId === site.id);
      const t0 = sim.state.time;
      const deliveredAt: number[] = [];
      let built = false;
      for (let i = 0; i < 2400 && !built; i++) {
        const ev = sim.step();
        for (const x of ev) if (x.type === 'delivered' && x.toId === site.id) deliveredAt.push(sim.state.time);
        built = ev.some((x) => x.type === 'built' && x.entityId === site.id);
      }
      expect(built).toBe(true);
      return { assigned: assigned.length, time: sim.state.time - t0, left: factoryOf(sim).ammo.mats, deliveredAt };
    };
    const one = run(1);
    const three = run(3);
    expect(one.assigned).toBe(1);
    expect(three.assigned).toBe(3);
    // one truck: three round trips; three trucks: all 300 arrive together
    expect(one.deliveredAt).toHaveLength(3);
    expect(three.deliveredAt).toHaveLength(3);
    expect(new Set(three.deliveredAt).size).toBe(1);
    expect(three.time).toBeLessThan(one.time - 5);
    expect(three.left).toBe(700);
  });

  it('construction sites are served before ammo consumers', () => {
    const sim = new Simulation(quietWorld((w) => {
      withMaterials(w);
      w.map.structures!.push({ defId: 'mg', side: 'player', x: 4, y: 4 }); // close, needs ammo
    }));
    const tower = byDef(sim, 'mg')[0];
    tower.ammo = {};
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 6, y: 8 }); // farther away
    sim.step();
    factoryOf(sim).ammo = { mats: 100, bullet: 100 };
    const site = byDef(sim, 'mg').find((e) => e.buildRemaining > 0)!;
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'delivered'));
    const d = ofType(ev, 'delivered');
    expect(d[0]).toMatchObject({ toId: site.id, rounds: 100 });
    expect(site.materials).toBeGreaterThan(0);
    // the ammo consumer is served afterwards
    const ev2 = runUntil(sim, 30, (e) => e.some((x) => x.type === 'delivered'));
    expect(ofType(ev2, 'delivered')[0]).toMatchObject({ toId: tower.id });
  });

  it('repair: damaged structures get materials and regain hp', () => {
    const sim = new Simulation(quietWorld((w) => {
      withMaterials(w);
      w.map.structures!.push({ defId: 'mg', side: 'player', x: 4, y: 4 });
    }));
    const tower = byDef(sim, 'mg')[0];
    tower.hp = 40; // 60 missing → 12 materials at 5 hp each
    sim.step();
    factoryOf(sim).ammo = { mats: 100 };
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'repaired'));
    expect(ofType(ev, 'delivered')[0]).toMatchObject({ toId: tower.id, rounds: 12 });
    const rep = ofType(ev, 'repaired');
    expect(rep).toHaveLength(1);
    expect(rep[0].entityId).toBe(tower.id);
    expect(rep[0].hp).toBeCloseTo(60, 6);
    expect(tower.hp).toBeCloseTo(100, 6);
    expect(tower.materials).toBeUndefined();
    expect(factoryOf(sim).ammo.mats).toBe(88);
  });

  it('repair is applied gradually, not at once', () => {
    const sim = new Simulation(quietWorld((w) => {
      withMaterials(w);
      w.map.structures!.push({ defId: 'mg', side: 'player', x: 4, y: 4 });
      w.towers[0].hp = 1000;
    }));
    const tower = byDef(sim, 'mg')[0];
    tower.hp = 100;
    tower.materials = 100;
    sim.step();
    expect(tower.hp).toBeGreaterThan(100);
    expect(tower.hp).toBeLessThan(150);
    sim.run(2);
    expect(tower.hp).toBeCloseTo(600, 6);
    expect(tower.materials).toBeUndefined();
  });

  it('no repair without the repair rule', () => {
    const sim = new Simulation(quietWorld((w) => {
      withMaterials(w);
      w.rules!.construction!.repair = false;
      w.rules!.repair = { enabled: false } as never; // no repair for money either (phase 9a)
      w.map.structures!.push({ defId: 'mg', side: 'player', x: 4, y: 4 });
    }));
    const tower = byDef(sim, 'mg')[0];
    tower.hp = 40;
    sim.step();
    factoryOf(sim).ammo = { mats: 100 };
    const ev = sim.run(10);
    expect(ofType(ev, 'delivered')).toEqual([]);
    expect(tower.hp).toBe(40);
  });

  it('selling a site refunds cost × sellRefund, materials are lost', () => {
    const sim = new Simulation(quietWorld((w) => withMaterials(w, { factory: false })));
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    sim.step();
    const t = byDef(sim, 'mg')[0];
    t.materials = 50;
    sim.enqueue({ type: 'sell', side: 'player', entityId: t.id });
    sim.step();
    expect(sim.state.entities[t.id]).toBeUndefined();
    expect(sim.state.sides.player.money).toBe(450);
  });
});

describe('construction: engineers', () => {
  const buildTime = (sim: Simulation, x: number, y: number): number => {
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x, y });
    const t0 = sim.state.time;
    runUntil(sim, 60, (e) => e.some((x) => x.type === 'built'));
    return sim.state.time - t0;
  };

  it('no engineer → stalls with reason engineer', () => {
    const sim = new Simulation(quietWorld((w) => withEngineers(w, 0)));
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    const ev = sim.run(5);
    const t = byDef(sim, 'mg')[0];
    expect(t.buildRemaining).toBe(3);
    expect(ofType(ev, 'constructionStalled')).toEqual([{ type: 'constructionStalled', entityId: t.id, reason: 'engineer' }]);
  });

  it('the HQ keeps engineers; one walks to the site and builds it', () => {
    const sim = new Simulation(quietWorld((w) => withEngineers(w, 1)));
    sim.step();
    const engs = playerEngs(sim);
    expect(engs).toHaveLength(1);
    expect(byDef(sim, 'hq').find((h) => h.side === 'player')!.engineers).toEqual([engs[0].id]);
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 6, y: 1 });
    sim.step();
    const t = byDef(sim, 'mg')[0];
    expect(t.buildRemaining).toBe(3); // the engineer is not there yet
    const ev = runUntil(sim, 30, (e) => e.some((x) => x.type === 'built'));
    expect(ofType(ev, 'built').map((e) => e.entityId)).toEqual([t.id]);
    expect(ofType(ev, 'constructionStalled')).toEqual([]); // engineer on its way is not a stall
    expect(engs[0].state).toBe('building');
    sim.run(1);
    expect(engs[0].state).toBe('idle');
    // engineers never shoot and are skipped by movement.ts
    expect(ofType(ev, 'shot')).toEqual([]);
  });

  it('two engineers build faster than one', () => {
    const one = buildTime(new Simulation(quietWorld((w) => withEngineers(w, 1))), 6, 1);
    const two = buildTime(new Simulation(quietWorld((w) => withEngineers(w, 2))), 6, 1);
    expect(two).toBeLessThan(one - 1);
  });

  it('a killed engineer is replaced after engineerRebuildTime', () => {
    const sim = new Simulation(quietWorld((w) => withEngineers(w, 1, 2)));
    sim.step();
    const hq = byDef(sim, 'hq').find((h) => h.side === 'player')!;
    const eng = playerEngs(sim)[0];
    applyDamage(ctxOf(sim), eng, 100, 'enemy');
    expect(sim.state.entities[eng.id]).toBeUndefined();
    expect(hq.engineers).toEqual([]);
    sim.run(1.5);
    expect(playerEngs(sim)).toHaveLength(0);
    const ev = sim.run(1);
    expect(ofType(ev, 'spawned')).toHaveLength(1);
    expect(hq.engineers).toHaveLength(1);
  });

  it('engineers and materials together', () => {
    const sim = new Simulation(quietWorld((w) => { withMaterials(w); withEngineers(w, 1); }));
    sim.step();
    factoryOf(sim).ammo = { mats: 400 };
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 5, y: 7 });
    sim.step();
    const t = byDef(sim, 'mg')[0];
    const ev = runUntil(sim, 60, (e) => e.some((x) => x.type === 'built'));
    expect(ofType(ev, 'built').map((e) => e.entityId)).toEqual([t.id]);
    expect(factoryOf(sim).ammo.mats).toBe(200);
  });

  it('engineers are valid targets', () => {
    const sim = new Simulation(quietWorld((w) => withEngineers(w, 1)));
    sim.step();
    const eng = playerEngs(sim)[0];
    // an enemy soldier next to the engineer shoots it
    sim.state.sides.enemy.money = 100;
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'soldier', spawnId: 'e1' });
    sim.step();
    const soldier = byDef(sim, 'soldier')[0];
    soldier.x = eng.x + 1; soldier.y = eng.y;
    const ev = sim.run(3);
    expect(ofType(ev, 'shot').some((s) => s.sourceId === soldier.id)).toBe(true);
  });
});

describe('wave builds', () => {
  it('places wave builds at wave time (free, under construction); blocked spots are rejected', () => {
    const sim = new Simulation(quietWorld((w) => {
      w.waves = [{ at: 1, spawnId: 'e1', builds: [{ defId: 'mg', x: 10, y: 1 }, { defId: 'mg', x: 10, y: 5 }] }];
    }));
    const ev = sim.run(1.5);
    const mgs = byDef(sim, 'mg');
    expect(mgs).toHaveLength(1);
    expect(mgs[0]).toMatchObject({ side: 'enemy', tile: { x: 10, y: 1, w: 1, h: 1 } });
    expect(mgs[0].buildRemaining).toBeGreaterThan(2);
    expect(sim.state.sides.enemy.money).toBe(0);
    expect(ofType(ev, 'commandRejected')).toEqual([{
      type: 'commandRejected', reason: 'cannot place here',
      command: { type: 'build', side: 'enemy', defId: 'mg', x: 10, y: 5 },
    }]);
    sim.run(5);
    expect(byDef(sim, 'mg')).toHaveLength(1);
  });

  it('a wave at time 0 builds on the first tick', () => {
    const sim = new Simulation(quietWorld((w) => {
      w.waves = [{ at: 0, spawnId: 'e1', builds: [{ defId: 'mg', x: 10, y: 1 }] }];
    }));
    sim.step();
    expect(byDef(sim, 'mg')).toHaveLength(1);
  });
});

describe('validation', () => {
  const errs = (mod: (w: WorldInput) => void) => {
    const w = tinyWorldInput();
    mod(w);
    return validateWorld(w).errors;
  };

  it('accepts the phase 6 setups used in these tests', () => {
    expect(errs((w) => { w.rules = {}; withMaterials(w); withEngineers(w, 1); })).toEqual([]);
  });

  it('materials need a materialsAmmoType produced by a factory', () => {
    expect(errs((w) => { w.rules = { construction: { materials: true } }; }))
      .toEqual(['rules.construction.materialsAmmoType: required when rules.construction.materials is on']);
    expect(errs((w) => { w.rules = { construction: { materials: true, materialsAmmoType: 'bullet' } }; }))
      .toEqual(["rules.construction.materialsAmmoType: no factory produces 'bullet'"]);
    expect(errs((w) => { w.rules = { construction: { materialsAmmoType: 'nope' } }; }))
      .toEqual(["rules.construction.materialsAmmoType: unknown ammo type 'nope'"]);
  });

  it('engineerUnit must be an engineer', () => {
    expect(errs((w) => { w.buildings[0].engineerUnit = 'soldier'; }))
      .toEqual(["buildings[0].engineerUnit: unit 'soldier' is not an engineer (behavior must be 'engineer')"]);
    expect(errs((w) => { w.buildings[0].engineerUnit = 'nope'; }))
      .toEqual(["buildings[0].engineerUnit: unknown unit 'nope'"]);
  });

  it('waves need groups or builds; builds must be known and in bounds', () => {
    expect(errs((w) => { w.waves = [{ at: 1, spawnId: 'e1' }]; }))
      .toEqual(['waves[0]: a wave needs at least one unit group or build']);
    expect(errs((w) => { w.waves = [{ at: 1, spawnId: 'e1', builds: [{ defId: 'hq', x: 15, y: 0 }, { defId: 'x', x: 0, y: 0 }] }]; }))
      .toEqual([
        'waves[0].builds[0]: footprint 2x2 at (15, 0) is out of map bounds',
        "waves[0].builds[1].defId: unknown tower/building 'x'",
      ]);
  });
});

describe('defaults off', () => {
  it('no engineers or materials bookkeeping in a default world', () => {
    const sim = new Simulation(makeWorld((w) => {
      const hq = w.buildings[0];
      w.units.push({ id: 'eng', name: 'E', cost: 0, hp: 5, armorClass: 'light', detectionRange: 0, movement: 'ground', speed: 1, behavior: 'engineer' });
      hq.engineerUnit = 'eng';
      hq.engineerCount = 2;
      w.towers[0].materials = 500;
    }));
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    const ev = sim.run(3.5);
    expect(byDef(sim, 'eng')).toHaveLength(0);
    expect(ofType(ev, 'built')).toHaveLength(1);
    expect(ofType(ev, 'constructionStalled')).toEqual([]);
  });
});

describe('save / load with construction rules on', () => {
  it('round-trips mid-construction with materials and engineers', () => {
    const world = quietWorld((w) => { withMaterials(w); withEngineers(w, 2, 3); });
    const a = new Simulation(world, 3);
    a.step();
    a.state.entities[byDef(a, 'fac')[0].id].ammo = { mats: 250 };
    a.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 5, y: 7 });
    a.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 6, y: 1 });
    a.run(4);
    // kill one engineer so a rebuild timer is pending at save time
    const ctx = ctxOf(a);
    removeEntity(ctx, playerEngs(a)[0].id);
    a.run(1);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(world, saved);
    const evA = a.run(40);
    const evB = b.run(40);
    expect(ofType(evA, 'built').length).toBeGreaterThan(0);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

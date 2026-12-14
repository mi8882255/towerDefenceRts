/*
 * Phase 25g: losses counts members that joined later; triggers overriding each other in one tick are reported (ARCHITECTURE.md "Фаза 25g").
 * Open 80x30 grass world, RTS (rules.production), rules.formations on, fuel rule on (tanks and the jet burn fuel).
 */
import { describe, it, expect } from 'vitest';
import { WorldSchema, type WorldInput } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Command, Entity, Formation, FormationTask, GameEvent, TriggerCondition } from '../src/core/types';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { applyDamage } from '../src/core/combat';
import { eventToast } from '../src/ui/ui25';
import { ctxOf } from './helpers/sim-helpers';

const W = 80, H = 30;

function world25f(mod: (w: WorldInput) => void = () => {}) {
  const rows = Array.from({ length: H }, () => '.'.repeat(W));
  const w: WorldInput = {
    formatVersion: 1,
    meta: { name: 'phase25f' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'ap', name: 'AP', damage: 10 }, { id: 'he', name: 'HE', damage: 10 }, { id: 'fuel', name: 'Fuel', damage: 0 }],
    weapons: [
      { id: 'gun', name: 'Gun', range: 4, reloadTime: 1, accuracy: 1, ammoTypes: ['ap'], targets: ['ground', 'air'] },
      { id: 'how', name: 'Howitzer', range: 20, minRange: 2, reloadTime: 2, accuracy: 1, ammoTypes: ['he'], targets: ['ground'], indirect: true },
    ],
    towers: [],
    units: [
      { id: 'tank', name: 'Tank', cost: 0, hp: 300, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 2, fuel: 100, fuelUse: 0.1, retreatFuel: 0.2, abilities: ['entrench'] },
      { id: 'arty', name: 'Arty', cost: 0, hp: 100, armorClass: 'light', detectionRange: 3, weapons: ['how'], infiniteAmmo: true,
        movement: 'ground', mobility: 'tracked', speed: 1 },
      { id: 'jet', name: 'Jet', cost: 0, hp: 100, armorClass: 'light', detectionRange: 5, weapons: ['gun'], infiniteAmmo: true,
        movement: 'air', speed: 4, fuel: 100, fuelUse: 1, retreatFuel: 0.25 },
      { id: 'truck', name: 'Truck', cost: 0, hp: 50, armorClass: 'light', detectionRange: 0,
        movement: 'ground', mobility: 'wheeled', speed: 3, behavior: 'supply', cargo: 100 },
    ],
    buildings: [
      { id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 5000, armorClass: 'light', detectionRange: 0, w: 2, h: 2 },
      { id: 'factory', name: 'Factory', kind: 'factory', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, productionRate: 0, produces: ['fuel'], storage: 2000, truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 },
      { id: 'depot', name: 'Depot', kind: 'depot', cost: 0, hp: 200, armorClass: 'light', detectionRange: 0, w: 2, h: 2, storage: 100 },
      { id: 'airfield', name: 'Airfield', kind: 'airfield', cost: 0, hp: 1000, armorClass: 'light', detectionRange: 0,
        w: 2, h: 2, storage: 200, rearmRate: 20, buildTime: 5 },
    ],
    upgrades: [],
    terrainTypes: [{ id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' }],
    map: {
      width: W, height: H, rows,
      spawns: [{ id: 'p1', side: 'player', x: 0.5, y: 5.5 }, { id: 'e1', side: 'enemy', x: W - 0.5, y: 5.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 0, y: 0 }, { defId: 'hq', side: 'enemy', x: W - 2, y: 0 }],
      buildZones: [],
    },
    waves: [],
    rules: {
      startMoney: { player: 0, enemy: 0 }, income: { player: 0, enemy: 0 }, winOnWavesCleared: false,
      production: { enabled: true },
      logistics: { maxServiceDistance: 0, attachments: true },
      fuel: { enabled: true, ammoType: 'fuel' },
      formations: { enabled: true, maxFormations: 20, maxTriggers: 40 },
    },
  };
  mod(w);
  return WorldSchema.parse(w);
}

const ofType = <T extends GameEvent['type']>(ev: GameEvent[], t: T) => ev.filter((e): e is Extract<GameEvent, { type: T }> => e.type === t);
const rejected = (ev: GameEvent[]) => ofType(ev, 'commandRejected').map((r) => r.reason);
const cmd = (sim: Simulation, ...cs: Command[]) => { for (const c of cs) sim.enqueue(c); return sim.step(); };
const byDef = (sim: Simulation, defId: string) => Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === 'player');

function unitAt(sim: Simulation, defId: string, x: number, y: number): Entity {
  const e = spawnUnit(ctxOf(sim), 'player', defId, { x, y });
  holdHere(e, true);
  return e;
}
const forms = (sim: Simulation): Formation[] => sim.state.formations?.player ?? [];
function create(sim: Simulation, name: string, units: Entity[], task: FormationTask | null = null): Formation {
  const ev = cmd(sim, { type: 'createFormation', side: 'player', name, unitIds: units.map((u) => u.id), task });
  expect(rejected(ev)).toEqual([]);
  return forms(sim)[forms(sim).length - 1];
}
const live = (sim: Simulation, e: Entity) => sim.state.entities[e.id];
const trig = (sim: Simulation, when: TriggerCondition, then: { formationId: number; task: FormationTask }[]) =>
  rejected(cmd(sim, { type: 'addTrigger', side: 'player', trigger: { when, then } }));
const lastTrig = (sim: Simulation) => sim.state.triggers!.player[sim.state.triggers!.player.length - 1];
const mv = (x: number, y: number, onArrival: 'hold' | 'entrench' | 'clear' = 'hold'): FormationTask => ({ type: 'move', x, y, attack: true, onArrival });
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe('phase 25g', () => {
  const kill = (sim: Simulation, e: Entity) => applyDamage(ctxOf(sim), live(sim, e), 1e6, 'enemy');
  it('losses: reinforcements join the base — 2 of 4 originals dead out of 8 is 25 %, not 50 %', () => {
    const sim = new Simulation(world25f());
    const orig = [0, 1, 2, 3].map((i) => unitAt(sim, 'tank', 10, 5 + i * 2));
    const f = create(sim, 'A', orig);
    const b = create(sim, 'B', [unitAt(sim, 'tank', 40, 25)]);
    expect(trig(sim, { type: 'losses', formationId: f.id, fraction: 0.5 }, [{ formationId: b.id, task: { type: 'hold' } }])).toEqual([]);
    const t = lastTrig(sim);
    const extra = [0, 1, 2, 3].map((i) => unitAt(sim, 'tank', 14, 5 + i * 2));
    expect(rejected(cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, addIds: extra.map((e) => e.id) } as Command))).toEqual([]);
    kill(sim, orig[0]); kill(sim, orig[1]);
    for (let i = 0; i < 5; i++) sim.step();
    expect(t.firedAt).toBeUndefined();
    expect(t.base!.length).toBe(8);
    kill(sim, extra[0]); kill(sim, extra[1]);
    for (let i = 0; i < 5; i++) sim.step();
    expect(t.firedAt).toBeDefined();
  });
  it('losses on an emptied formation fires once its later members die', () => {
    const sim = new Simulation(world25f());
    const u0 = unitAt(sim, 'tank', 20, 5);
    const f = create(sim, 'A', [u0]);
    cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, removeIds: [u0.id] } as Command);
    expect(f.unitIds).toEqual([]);
    const b = create(sim, 'B', [unitAt(sim, 'tank', 40, 25)]);
    expect(trig(sim, { type: 'losses', formationId: f.id, fraction: 0.5 }, [{ formationId: b.id, task: { type: 'hold' } }])).toEqual([]);
    const t = lastTrig(sim);
    const us = [unitAt(sim, 'tank', 10, 5), unitAt(sim, 'tank', 10, 8)];
    cmd(sim, { type: 'editFormation', side: 'player', formationId: f.id, addIds: us.map((e) => e.id) } as Command);
    kill(sim, us[0]);
    for (let i = 0; i < 5; i++) sim.step();
    expect(t.firedAt).toBeDefined();
  });
  it('two triggers firing in one tick with different tasks for a formation: the later one reports the override', () => {
    const sim = new Simulation(world25f());
    const f = create(sim, 'A', [unitAt(sim, 'tank', 10, 5)]);
    const g = create(sim, 'G', [unitAt(sim, 'tank', 10, 20)]);
    expect(trig(sim, { type: 'time', at: 2 }, [{ formationId: f.id, task: { type: 'hold' } }])).toEqual([]);
    const t1 = lastTrig(sim);
    expect(trig(sim, { type: 'time', at: 2 }, [{ formationId: f.id, task: mv(30, 5) }])).toEqual([]);
    const t2 = lastTrig(sim);
    expect(trig(sim, { type: 'time', at: 2 }, [{ formationId: g.id, task: { type: 'hold' } }])).toEqual([]);
    const t3 = lastTrig(sim);
    const evs: GameEvent[] = [];
    for (let i = 0; i < 60 && t3.firedAt === undefined; i++) evs.push(...sim.step());
    const fired = ofType(evs, 'triggerFired');
    expect(fired.find((e) => e.triggerId === t1.id)?.overrides).toBeUndefined();
    expect(fired.find((e) => e.triggerId === t2.id)?.overrides).toEqual([t1.id]);
    expect(fired.find((e) => e.triggerId === t3.id)?.overrides).toBeUndefined();
    expect(f.task).toMatchObject({ type: 'move' });
    const toast = eventToast(fired.find((e) => e.triggerId === t2.id)!, 'player', sim.state, new Map(), 0);
    expect(toast).toMatchObject({ key: 'fm25.toast.override', kind: 'warn' });
  });
});

import { describe, it, expect, vi } from 'vitest';
import rawWorld from '../src/content/default-world.json';
import rawDuel from '../src/content/duel/01-crossroads.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { canPlace } from '../src/core/grid';
import type { World } from '../src/core/schema';
import type { Command, GameEvent } from '../src/core/types';
import { buildAiView } from '../src/ai/view';
import { ScriptedAi } from '../src/ai/scripted';
import { LlmAi, parseLlmReply, validateAiCommands } from '../src/ai/llm';
import { AiRunner, type ChatMessage } from '../src/ai/runner';
import { fetchTransport } from '../src/ai/transport';
import {
  DEFAULT_AI_SETTINGS, effectiveAiMode, effectiveThinkInterval, loadAiSettings, saveAiSettings, type AiSettings,
} from '../src/ai/settings';
import type { AiController } from '../src/ai/types';

function defaultWorld(mod: (w: World) => void = () => {}): World {
  const r = validateWorld(structuredClone(rawWorld));
  if (!r.world) throw new Error(r.errors.join('\n'));
  mod(r.world);
  return r.world;
}

const LLM_SETTINGS: AiSettings = { ...DEFAULT_AI_SETTINGS, model: 'test-model', timeoutMs: 2000 };

function chatReply(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status: 200 });
}

describe('buildAiView', () => {
  it('is small and describes the default world for the enemy', () => {
    const sim = new Simulation(defaultWorld());
    const v = buildAiView(sim, 'enemy');
    const size = JSON.stringify(v).length;
    expect(size).toBeLessThan(4864); // phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
    expect(size).toBeGreaterThan(1000);
    expect(v.side).toBe('enemy');
    expect(v.money).toBe(sim.world.rules.startMoney.enemy);
    expect(v.hq).not.toBeNull();
    expect(v.enemyHq).not.toBeNull();
    expect(v.spawns).toEqual(sim.world.map.spawns.filter((s) => s.side === 'enemy').map((s) => s.id));
    expect(v.airArmor.length).toBeGreaterThan(0);
    // at least one buildable tower shoots aircraft, and its dps says so
    expect(v.towers.some((t) => v.airArmor.some((a) => (t.dps[a] ?? 0) > 0))).toBe(true);
    // own structures only, with ids that exist
    for (const s of v.mine.structures) expect(sim.state.entities[s.id].side).toBe('enemy');
    expect(v.mine.structures.some((s) => s.producing !== undefined)).toBe(true);
    // spots are valid build tiles for the enemy
    expect(v.spots.tower.length).toBeGreaterThan(0);
    for (const s of [...v.spots.tower, ...v.spots.base]) expect(canPlace(sim.grid, sim.defs, sim.world, 'enemy', s.x, s.y, 1, 1)).toBe(true);
    for (const b of v.spots.building) for (const [x, y] of b.at) expect(canPlace(sim.grid, sim.defs, sim.world, 'enemy', x, y, b.w, b.h)).toBe(true);
    // locked defs are not offered; research list is non-empty
    expect(v.towers.find((t) => sim.defs.towers.get(t.id)!.locked)).toBeUndefined();
    expect(v.research.length).toBeGreaterThan(0);
    // 12c.4: entries are marked when a lab is still missing
    for (const r of v.research) expect(r.needsLab).toBe(v.needsLab && !v.hasLab ? true : undefined);
    // view must not mutate the simulation
    const before = JSON.stringify(sim.state);
    buildAiView(sim, 'player');
    expect(JSON.stringify(sim.state)).toBe(before);
  });

  it('stays small mid-game and reports visible opponent units', () => {
    const sim = new Simulation(defaultWorld());
    // player units marching towards the enemy
    for (let i = 0; i < 6; i++) sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'infantry', spawnId: 'p_main' });
    sim.run(40);
    const v = buildAiView(sim, 'enemy');
    expect(JSON.stringify(v).length).toBeLessThan(4864); // phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
    expect(v.enemy.units.infantry).toBeGreaterThan(0);
    expect(v.enemy.groups.reduce((a, g) => a + g.n, 0)).toBe(Object.values(v.enemy.units).reduce((a, b) => a + b, 0));
  });
});

describe('ScriptedAi', () => {
  it('plays the enemy for 3 minutes with commands the simulation accepts', async () => {
    const world = defaultWorld((w) => {
      w.ai = { enemy: 'scripted', thinkInterval: 5, personality: '' };
      w.rules.income.enemy = 8;
    });
    const sim = new Simulation(world);
    const startStructures = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.kind !== 'unit').length;
    const msgs: ChatMessage[] = [];
    const runner = new AiRunner({
      sim, mode: 'scripted', controller: new ScriptedAi({ random: () => 0 }), thinkInterval: 5, onMessage: (m) => msgs.push(m),
    });
    const enemyCmds: GameEvent[] = [];
    const n = 180 * world.rules.tickRate;
    for (let i = 0; i < n && sim.state.outcome === 'playing'; i++) {
      const ev = sim.step();
      for (const e of ev) if (e.type === 'commandRejected' && e.command.side === 'enemy') enemyCmds.push(e);
      runner.onStep(ev);
      while (runner.thinking) await Promise.resolve();
    }
    expect(runner.stats.thinks).toBeGreaterThan(20);
    expect(runner.stats.commands).toBeGreaterThan(3);
    // nearly everything it asks for is accepted
    expect(runner.stats.rejected).toBeLessThanOrEqual(Math.max(1, runner.stats.commands * 0.2));
    expect(runner.stats.rejected).toBe(enemyCmds.length);
    const nowStructures = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.kind !== 'unit').length;
    if (process.env.AIDBG) console.log(msgs.map((m) => `${m.time.toFixed(0)} ${m.kind} ${m.text}`).join('\n'));
    expect(nowStructures).toBeGreaterThan(startStructures);
    expect(msgs.some((m) => m.text.startsWith('Enemy started building'))).toBe(true);
    expect(msgs.some((m) => m.kind === 'ai')).toBe(true); // random() = 0 -> taunts
  });

  it('builds anti-air when the opponent fields aircraft (chosen by dps, not id)', () => {
    const sim = new Simulation(defaultWorld((w) => {
      w.rules.startMoney.enemy = 2000;
      // the demo locks aircraft behind research and an airfield: launch them from the spawn here
      const plane = w.units.find((u) => u.id === 'attack_plane')!;
      plane.locked = false;
      delete plane.requiresBuilding;
    }));
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'attack_plane', spawnId: 'p_main' });
    sim.enqueue({ type: 'spawnUnit', side: 'player', unitId: 'attack_plane', spawnId: 'p_main' });
    sim.state.sides.player.money = 5000;
    sim.run(1);
    const v = buildAiView(sim, 'enemy');
    expect(v.enemy.air).toBe(2);
    // pretend the enemy has no anti-air yet
    v.mine.structures = v.mine.structures.filter((s) => !v.towers.find((t) => t.id === s.def && v.airArmor.some((a) => t.dps[a])));
    const d = new ScriptedAi({ random: () => 1 }).decide(v);
    const builds = d.commands.filter((c) => c.type === 'build');
    expect(builds.length).toBeGreaterThan(0);
    const first = builds[0] as { defId: string };
    const info = v.towers.find((t) => t.id === first.defId)!;
    expect(v.airArmor.some((a) => (info.dps[a] ?? 0) > 0)).toBe(true);
    expect(d.say).toBeUndefined();
  });
});

describe('launch buildings and fuel (AI)', () => {
  const enemyOf = (sim: Simulation, defId: string) =>
    Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.defId === defId).sort((a, b) => a.id - b.id);
  const sell = (sim: Simulation, id: number) => { sim.enqueue({ type: 'sell', side: 'enemy', entityId: id }); sim.step(); };

  /** Runs the enemy ScriptedAi through an AiRunner; returns the runner and every enemy command the sim saw. */
  async function play(sim: Simulation, seconds: number, ai = new ScriptedAi({ random: () => 1 })) {
    const runner = new AiRunner({ sim, mode: 'scripted', controller: ai, thinkInterval: 5 });
    const rejected: string[] = [];
    const spawns: Command[] = [];
    const orig = sim.enqueue.bind(sim);
    sim.enqueue = (c) => { if (c.type === 'spawnUnit' && c.side === 'enemy') spawns.push(c); orig(c); };
    const n = seconds * sim.world.rules.tickRate;
    for (let i = 0; i < n && sim.state.outcome === 'playing'; i++) {
      const ev = sim.step();
      for (const e of ev) if (e.type === 'commandRejected' && e.command.side === 'enemy') rejected.push(`${e.command.type}: ${e.reason}`);
      runner.onStep(ev);
      while (runner.thinking) await Promise.resolve();
    }
    return { runner, rejected, spawns };
  }

  it('the view lists launch buildings per unit and the fuel situation', () => {
    const sim = new Simulation(defaultWorld());
    const barracks = enemyOf(sim, 'barracks')[0];
    let v = buildAiView(sim, 'enemy');
    const tank = v.units.find((u) => u.id === 'tank')!;
    expect(tank.needs).toBe('barracks');
    expect(v.launch).toEqual({ barracks: [barracks.id] });
    expect(tank.fuel).toBe(sim.defs.units.get('tank')!.fuel);
    expect(v.fuel).toMatchObject({ type: 'fuel', units: 0, low: 0, dry: 0, makers: 1 });
    // a fuel-burning unit low on fuel shows up in fuel and in ammoNeed
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'tank', fromId: barracks.id });
    sim.step();
    const t = enemyOf(sim, 'tank')[0];
    t.fuel = 10;
    sell(sim, barracks.id);
    v = buildAiView(sim, 'enemy');
    expect(v.launch.barracks).toEqual([]);
    expect(v.fuel).toMatchObject({ units: 1, low: 1, dry: 0 });
    expect(v.ammoNeed.fuel).toBeGreaterThan(0.5);
    expect(JSON.stringify(v).length).toBeLessThan(4864); // phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
    // fuel off: no fuel info, no tanks
    const off = buildAiView(new Simulation(defaultWorld((w) => { w.rules.fuel.enabled = false; })), 'enemy');
    expect(off.fuel).toBeUndefined();
    expect(off.units.some((u) => u.fuel)).toBe(false);
  });

  it('sends units only from its own launch buildings (fromId spread over them), no rejected commands', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.startMoney.enemy = 3000; w.rules.income.enemy = 10; }));
    const first = enemyOf(sim, 'barracks')[0];
    const v0 = buildAiView(sim, 'enemy');
    const spot = v0.spots.building.find((b) => b.w === first.tile!.w && b.h === first.tile!.h)!.at[0];
    sim.enqueue({ type: 'build', side: 'enemy', defId: 'barracks', x: spot[0], y: spot[1] });
    sim.run(30);
    const both = enemyOf(sim, 'barracks').map((e) => e.id);
    expect(both).toHaveLength(2);
    const { rejected, spawns } = await play(sim, 120);
    expect(rejected).toEqual([]);
    const launched = spawns.filter((c) => c.type === 'spawnUnit' && sim.defs.units.get(c.unitId)!.requiresBuilding);
    expect(launched.length).toBeGreaterThan(2);
    for (const c of launched) expect(c).toMatchObject({ fromId: expect.any(Number) });
    expect(new Set(launched.map((c) => (c as { fromId: number }).fromId))).toEqual(new Set(both));
  });

  it('without barracks it sends nothing that needs them and builds barracks when it can afford them', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.income.enemy = 2; }));
    sell(sim, enemyOf(sim, 'barracks')[0].id);
    sim.state.sides.enemy.money = 0;
    // poor: nothing sent, nothing rejected
    const poor = await play(sim, 60);
    expect(poor.rejected).toEqual([]);
    expect(poor.spawns).toEqual([]);
    // rich: rebuilds barracks, then launches from them
    sim.state.sides.enemy.money = 2000;
    const rich = await play(sim, 120);
    expect(rich.rejected).toEqual([]);
    expect(enemyOf(sim, 'barracks')).toHaveLength(1);
    expect(rich.spawns.length).toBeGreaterThan(0);
  });

  it('keeps factories automatic (the refinery making fuel), builds a refinery if missing', () => {
    const sim = new Simulation(defaultWorld());
    const refinery = enemyOf(sim, 'refinery')[0];
    const v = buildAiView(sim, 'enemy');
    const ai = new ScriptedAi({ random: () => 1 });
    const prodFor = (d: { commands: Command[] }, id: number) => d.commands.filter((c) => c.type === 'setProduction' && c.entityId === id);
    // full and producing, no fuel units in the field yet: stays on
    const full = structuredClone(v);
    const rs = full.mine.structures.find((s) => s.id === refinery.id)!;
    rs.stock = 100; rs.producing = 'fuel';
    full.ammoNeed = {};
    expect(prodFor(ai.decide(full), refinery.id)).toEqual([]);
    // automatic (null) makes fuel too: left alone
    rs.producing = null;
    expect(prodFor(ai.decide(full), refinery.id)).toEqual([]);
    // a mixed factory pinned to one type goes back to automatic
    const fac = full.mine.structures.find((s) => s.def === 'ammo_factory')!;
    fac.producing = 'he_shells';
    expect(prodFor(ai.decide(full), fac.id)).toEqual([{ type: 'setProduction', side: 'enemy', entityId: fac.id, ammoTypeId: null }]);
    // no refinery: builds one (the most specialised factory making fuel)
    const none = structuredClone(v);
    none.mine.structures = none.mine.structures.filter((s) => s.id !== refinery.id);
    none.fuel = { ...none.fuel!, makers: 0, making: 0 };
    none.money = 1000; none.time = 60;
    const builds = ai.decide(none).commands.filter((c) => c.type === 'build');
    expect(builds[0]).toMatchObject({ type: 'build', defId: 'refinery' });
  });

  it('in a long game the enemy refinery keeps running and its units keep fuel', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.income.enemy = 8; w.rules.startMoney.player = 0; w.rules.income.player = 0; }));
    const refinery = enemyOf(sim, 'refinery')[0];
    const { rejected } = await play(sim, 300);
    expect(rejected).toEqual([]);
    expect([null, undefined, 'fuel']).toContain(sim.state.entities[refinery.id]?.producing); // automatic or fuel
    const tanks = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.fuel !== undefined);
    expect(tanks.filter((e) => e.fuel! > 0).length).toBeGreaterThanOrEqual(tanks.length / 2);
  });

  it('LLM validation launches units needing a building from an own finished one', () => {
    const sim = new Simulation(defaultWorld());
    sim.state.sides.enemy.money = 5000;
    const barracks = enemyOf(sim, 'barracks')[0];
    const playerBarracks = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'barracks')!;
    const raw = [
      { type: 'spawnUnit', unitId: 'tank', fromId: barracks.id },
      { type: 'spawnUnit', unitId: 'apc', fromId: playerBarracks.id }, // not mine: my first barracks instead
      { type: 'spawnUnit', unitId: 'infantry', spawnId: 'e_main' },     // spawnId ignored
    ];
    let r = validateAiCommands(raw, sim, 'enemy');
    expect(r.dropped).toEqual([]);
    expect(r.commands.map((c) => (c as { fromId?: number }).fromId)).toEqual([barracks.id, barracks.id, barracks.id]);
    for (const c of r.commands) sim.enqueue(c);
    expect(sim.step().filter((e) => e.type === 'commandRejected')).toEqual([]);
    sell(sim, barracks.id);
    r = validateAiCommands(raw, sim, 'enemy');
    expect(r.commands).toEqual([]);
    expect(r.dropped).toEqual(['spawnUnit: tank needs a finished barracks', 'spawnUnit: apc needs a finished barracks', 'spawnUnit: infantry needs a finished barracks']);
  });
});

describe('deposits, extractors and unit orders (AI, phase 9c)', () => {
  const isRes = (sim: Simulation, x: number, y: number) => !!sim.defs.terrainTypes[sim.grid.terrain[y * sim.grid.width + x]].resource;

  it('the view offers extractor spots over deposits, keeps other spots off them, counts building income', () => {
    const sim = new Simulation(defaultWorld());
    for (const side of ['enemy', 'player'] as const) {
      const v = buildAiView(sim, side);
      const ex = v.buildings.find((b) => b.res)!;
      expect(ex).toMatchObject({ kind: 'extractor', res: true });
      expect(ex.income).toBeGreaterThan(0);
      const spots = v.spots.resource.find((r) => r.def === ex.id)!;
      expect(spots.at.length).toBeGreaterThan(0);
      for (const [x, y] of spots.at) expect(canPlace(sim.grid, sim.defs, sim.world, side, x, y, ex.w, ex.h, ex.id)).toBe(true);
      for (const t of [...v.spots.tower, ...v.spots.base]) expect(isRes(sim, t.x, t.y)).toBe(false);
      for (const b of v.spots.building) for (const [x, y] of b.at) {
        for (let ty = y; ty < y + b.h; ty++) for (let tx = x; tx < x + b.w; tx++) expect(isRes(sim, tx, ty)).toBe(false);
      }
      // passive income + standing income buildings (the player starts with an extractor)
      const own = Object.values(sim.state.entities).filter((e) => e.side === side && e.kind === 'building')
        .reduce((a, e) => a + (sim.defs.buildings.get(e.defId)?.income ?? 0), 0);
      expect(v.income).toBeCloseTo(sim.world.rules.income[side] + own, 5);
    }
    expect(buildAiView(sim, 'player').income).toBeGreaterThan(sim.world.rules.income.player);
  });

  it('lists my ground units in squads (ids for orders) with their abilities', () => {
    const sim = new Simulation(defaultWorld());
    const barracks = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'barracks')!;
    sim.state.sides.enemy.money = 1000;
    for (let i = 0; i < 3; i++) sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: i ? 'infantry' : 'tank', fromId: barracks.id });
    sim.run(2);
    const v = buildAiView(sim, 'enemy');
    const ids = v.mine.squads.flatMap((q) => q.ids);
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(sim.state.entities[id]).toMatchObject({ side: 'enemy', kind: 'unit' });
    expect(v.units.find((u) => u.id === 'tank')!.ab).toContain('entrench');
    expect(v.units.find((u) => u.id === 'buggy')!.ab).toBeUndefined();
  });

  it('the scripted AI builds extractors on its free deposits early, nothing rejected', async () => {
    const sim = new Simulation(defaultWorld());
    const runner = new AiRunner({ sim, mode: 'scripted', controller: new ScriptedAi({ random: () => 1 }), thinkInterval: 5 });
    const rejected: string[] = [];
    for (let i = 0; i < 90 * sim.world.rules.tickRate; i++) {
      const ev = sim.step();
      for (const e of ev) if (e.type === 'commandRejected' && e.command.side === 'enemy') rejected.push(`${e.command.type}: ${e.reason}`);
      runner.onStep(ev);
      while (runner.thinking) await Promise.resolve();
    }
    expect(rejected).toEqual([]);
    const ex = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && sim.defs.buildings.get(e.defId)?.kind === 'extractor');
    expect(ex.length).toBeGreaterThan(0);
    for (const e of ex) {
      let covers = false;
      for (let y = e.tile!.y; y < e.tile!.y + e.tile!.h; y++) for (let x = e.tile!.x; x < e.tile!.x + e.tile!.w; x++) covers ||= isRes(sim, x, y);
      expect(covers).toBe(true);
    }
  });

  it('LLM validation: orderUnits keeps my combat units and well-formed orders only', () => {
    const sim = new Simulation(defaultWorld());
    const barracks = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'barracks')!;
    sim.state.sides.enemy.money = 1000;
    for (let i = 0; i < 2; i++) sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'tank', fromId: barracks.id });
    sim.run(1);
    const tanks = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.defId === 'tank').map((e) => e.id);
    const truck = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'supply_truck')!.id;
    const playerHq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!.id;
    const raw = [
      { type: 'orderUnits', ids: [...tanks, truck, playerHq, tanks[0]], order: { type: 'matchSpeed' } }, // only the tanks, once
      { type: 'orderUnits', ids: tanks, order: { type: 'ambush', x: 44, y: 17, trigger: { armorClasses: ['armored'], minCount: 2 } } },
      { type: 'orderUnits', ids: tanks, order: { type: 'speed', limit: 0.5 } },
      { type: 'orderUnits', ids: [truck], order: { type: 'resume' } },                       // no combat units
      { type: 'orderUnits', ids: tanks, order: { type: 'entrench', x: 999, y: 3 } },         // off the map
      { type: 'orderUnits', ids: tanks, order: { type: 'ambush', x: 44, y: 17, trigger: { armorClasses: ['dragons'] } } },
      { type: 'orderUnits', ids: tanks, order: { type: 'guard', targetId: playerHq } },       // not my structure
      { type: 'orderUnits', ids: tanks, order: { type: 'fly' } },
    ];
    const { commands, dropped } = validateAiCommands(raw, sim, 'enemy', 10);
    expect(commands).toEqual([
      { type: 'orderUnits', side: 'enemy', ids: tanks, order: { type: 'matchSpeed' } },
      { type: 'orderUnits', side: 'enemy', ids: tanks, order: { type: 'ambush', x: 44, y: 17, trigger: { armorClasses: ['armored'], minCount: 2 } } },
      { type: 'orderUnits', side: 'enemy', ids: tanks, order: { type: 'speed', limit: 0.5 } },
    ]);
    expect(dropped).toHaveLength(5);
    for (const c of commands) sim.enqueue(c);
    expect(sim.step().filter((e) => e.type === 'commandRejected')).toEqual([]);
  });
});

describe('LlmAi parsing and validation', () => {
  it('parses fenced JSON, reasoning blocks and prose; rejects garbage', () => {
    const r = parseLlmReply('<think>let me think {"no":1}</think>Sure!\n```json\n{"commands":[{"type":"research","upgradeId":"x"}],"say":"Привет"}\n```\nGood luck');
    expect(r.commands).toHaveLength(1);
    expect(r.say).toBe('Привет');
    expect(parseLlmReply('Here: {"commands": [], "say": "a } in a string"} trailing').say).toBe('a } in a string');
    expect(parseLlmReply('[{"type":"sell","entityId":3}]').commands).toHaveLength(1);
    expect(() => parseLlmReply('I will build a tower.')).toThrow();
    expect(() => parseLlmReply('{broken json')).toThrow();
    expect(() => parseLlmReply('')).toThrow();
  });

  it('drops invalid commands, forces the side and caps the count', () => {
    const sim = new Simulation(defaultWorld());
    const v = buildAiView(sim, 'enemy');
    const spot = v.spots.tower[0];
    const factory = v.mine.structures.find((s) => s.producing !== undefined)!;
    const playerHq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
    const barracks = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'barracks')!;
    const raw: unknown[] = [
      { type: 'build', side: 'player', defId: 'mg_nest', x: spot.x, y: spot.y },       // ok, side forced
      { type: 'build', defId: 'mg_nest', x: spot.x, y: spot.y },                       // same tile again
      { type: 'build', defId: 'mg_nest', x: 50, y: 17 },                                // road tile
      { type: 'build', defId: 'mg_nest', x: 5, y: 5 },                                  // player's zone
      { type: 'build', defId: 'missile_tower', x: v.spots.tower[1].x, y: v.spots.tower[1].y }, // locked
      { type: 'build', defId: 'hq', x: 40, y: 2 },
      { type: 'spawnUnit', unitId: 'supply_heli' },                                    // locked
      { type: 'spawnUnit', unitId: 'dragon', spawnId: 'e_main' },
      { type: 'sell', entityId: playerHq.id },
      { type: 'nuke' },
      'garbage',
      { type: 'setProduction', entityId: String(factory.id), ammoTypeId: 'he_shells' },  // ok, numeric string id
      { type: 'spawnUnit', unitId: 'infantry' },                                         // ok, from my barracks
      { type: 'research', upgradeId: 'research_missiles' },                              // ok
      { type: 'spawnUnit', unitId: 'tank', spawnId: 'e_main' },                          // ok
      { type: 'spawnUnit', unitId: 'apc', spawnId: 'e_main' },                           // over the cap
    ];
    sim.state.sides.enemy.money = 5000;
    const { commands, dropped } = validateAiCommands(raw, sim, 'enemy', 5);
    expect(commands).toHaveLength(5);
    expect(commands.every((c) => c.side === 'enemy')).toBe(true);
    expect(commands[0]).toEqual({ type: 'build', side: 'enemy', defId: 'mg_nest', x: spot.x, y: spot.y });
    expect(commands[1]).toEqual({ type: 'setProduction', side: 'enemy', entityId: factory.id, ammoTypeId: 'he_shells' });
    expect(commands[2]).toEqual({ type: 'spawnUnit', side: 'enemy', unitId: 'infantry', fromId: barracks.id });
    expect(dropped).toHaveLength(raw.length - 5);
    expect(dropped.at(-1)).toMatch(/limit/);
    // everything kept is accepted by the simulation
    for (const c of commands) sim.enqueue(c);
    const ev = sim.step();
    // (validation leaves money and the lab requirement to the simulation)
    expect(ev.filter((e) => e.type === 'commandRejected').map((e) => (e as { reason: string }).reason)).toEqual(['requires a lab']);
  });

  it('drops commands the side cannot afford (in order)', () => {
    const sim = new Simulation(defaultWorld());
    const tank = sim.defs.units.get('tank')!.cost;
    sim.state.sides.enemy.money = tank + 40;
    const raw = [
      { type: 'spawnUnit', unitId: 'tank', spawnId: 'e_main' },      // -> 40 left
      { type: 'spawnUnit', unitId: 'apc', spawnId: 'e_main' },       // 110: dropped
      { type: 'spawnUnit', unitId: 'infantry', spawnId: 'e_main' },  // 30 -> 10 left
    ];
    const { commands, dropped } = validateAiCommands(raw, sim, 'enemy');
    expect(commands.map((c) => (c as { unitId: string }).unitId)).toEqual(['tank', 'infantry']);
    expect(dropped).toEqual(['spawnUnit: cannot afford apc']);
  });

  it('thinks via a mocked OpenAI-compatible endpoint', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.ai.personality = 'pirate'; }));
    const v = buildAiView(sim, 'enemy');
    const spot = v.spots.tower[0];
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      urls.push(url);
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) return new Response('{"error":"response_format not supported"}', { status: 400 });
      return chatReply('```json\n' + JSON.stringify({
        commands: [{ type: 'build', side: 'player', defId: 'mg_nest', x: spot.x, y: spot.y }, { type: 'bogus' }],
        say: 'Твои башни — металлолом!',
      }) + '\n```');
    });
    const ai = new LlmAi({ side: 'enemy', sim, settings: { ...LLM_SETTINGS, endpoint: 'http://llm.test:1234/v1/' }, transport: fetchTransport(fetchMock as unknown as typeof fetch) });
    const d = await ai.think(v);
    expect(urls[0]).toBe('http://llm.test:1234/v1/chat/completions');
    expect(bodies[0].response_format).toBeDefined();
    expect(bodies[1].response_format).toBeUndefined(); // retried without it
    expect(bodies[1].model).toBe('test-model');
    const msgs = bodies[1].messages as { role: string; content: string }[];
    expect(msgs[0].content).toContain('pirate');
    expect(msgs[0].content).toContain('Russian');
    expect(msgs[1].content).toContain('"spawns"');
    expect(d.meta?.source).toBe('llm');
    expect(d.say).toBe('Твои башни — металлолом!');
    expect(d.commands).toEqual([{ type: 'build', side: 'enemy', defId: 'mg_nest', x: spot.x, y: spot.y }]);
    expect(d.meta?.dropped).toHaveLength(1);
    // remembers that response_format is unsupported
    await ai.think(v);
    expect(bodies[2].response_format).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('falls back to the scripted AI on garbage, HTTP errors and timeouts', async () => {
    const sim = new Simulation(defaultWorld());
    const v = buildAiView(sim, 'enemy');
    const fallback: AiController = { think: async () => ({ commands: [{ type: 'research', side: 'enemy', upgradeId: 'research_missiles' }], meta: { source: 'scripted' } }) };

    const garbage = new LlmAi({ side: 'enemy', sim, settings: LLM_SETTINGS, fallback, transport: fetchTransport((async () => chatReply('I refuse to answer in JSON.')) as unknown as typeof fetch) });
    const d1 = await garbage.think(v);
    expect(d1.meta?.source).toBe('fallback');
    expect(d1.meta?.error).toMatch(/no JSON/);
    expect(d1.commands).toHaveLength(1);

    const http = new LlmAi({ side: 'enemy', sim, settings: LLM_SETTINGS, fallback, transport: fetchTransport((async () => new Response('boom', { status: 500 })) as unknown as typeof fetch) });
    expect((await http.think(v)).meta?.error).toMatch(/HTTP 500/);

    const hang = (async (_url: string, init: RequestInit) => new Promise<Response>((_, rej) => {
      init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
    const slow = new LlmAi({ side: 'enemy', sim, settings: { ...LLM_SETTINGS, timeoutMs: 60 }, fallback, transport: fetchTransport(hang) });
    const p = slow.think(v);
    // a second think while the first is in flight does not start another request
    const busy = await slow.think(v);
    expect(busy.commands).toEqual([]);
    const d3 = await p;
    expect(d3.meta?.source).toBe('fallback');
    expect(d3.meta?.error).toMatch(/timed out/);
    expect(slow.inFlight).toBe(false);
  });

  it('picks the first chat model when none is configured', async () => {
    const sim = new Simulation(defaultWorld());
    const seen: string[] = [];
    const fetchMock = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'nomic-embed-text' }, { id: 'qwen-x' }] }));
      seen.push(JSON.parse(String(init.body)).model);
      return chatReply('{"commands":[],"say":""}');
    }) as unknown as typeof fetch;
    const ai = new LlmAi({ side: 'enemy', sim, settings: { ...LLM_SETTINGS, model: '' }, transport: fetchTransport(fetchMock) });
    const d = await ai.think(buildAiView(sim, 'enemy'));
    expect(seen).toEqual(['qwen-x']);
    expect(d.meta?.source).toBe('llm');
    expect(d.say).toBeUndefined();
  });
});

describe('AiRunner', () => {
  it('notes a world without enemy income once, reports rejected commands', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.income.enemy = 0; w.rules.startMoney.enemy = 0; }));
    const msgs: ChatMessage[] = [];
    const controller: AiController = { think: async () => ({ commands: [{ type: 'spawnUnit', side: 'enemy', unitId: 'tank', spawnId: 'e_main' }] }) };
    const runner = new AiRunner({ sim, mode: 'scripted', controller, thinkInterval: 1, onMessage: (m) => msgs.push(m) });
    expect(msgs.filter((m) => /no income/.test(m.text))).toHaveLength(1);
    await runner.think();
    runner.onStep(sim.step());
    expect(runner.stats.rejected).toBe(1);
    expect(msgs.at(-1)?.text).toMatch(/1 command\(s\) rejected \(not enough money\)/);
  });

  it('skips a think while the previous one is still running', async () => {
    const sim = new Simulation(defaultWorld());
    let release!: () => void;
    let calls = 0;
    const controller: AiController = { think: () => { calls++; return new Promise((r) => { release = () => r({ commands: [] }); }); } };
    const runner = new AiRunner({ sim, mode: 'llm', controller, thinkInterval: 1, firstThinkAfter: 0 });
    for (let i = 0; i < 20 * 5; i++) runner.onStep(sim.step());
    expect(calls).toBe(1);
    expect(runner.stats.skipped).toBeGreaterThanOrEqual(3);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(runner.thinking).toBe(false);
    for (let i = 0; i < 20 * 2; i++) runner.onStep(sim.step());
    expect(calls).toBe(2);
  });
});

describe('AI settings', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
  };

  it('defaults, normalisation and round trip', () => {
    const st = mem();
    expect(loadAiSettings(st)).toEqual(DEFAULT_AI_SETTINGS);
    expect(DEFAULT_AI_SETTINGS.endpoint).toBe('http://localhost:1234');
    expect(DEFAULT_AI_SETTINGS.language).toBe('Russian');
    expect(DEFAULT_AI_SETTINGS.enemyOverride).toBe('world');
    expect(DEFAULT_AI_SETTINGS.timeoutMs).toBe(20000);
    st.setItem('td.aiSettings.v1', '{not json');
    expect(loadAiSettings(st)).toEqual(DEFAULT_AI_SETTINGS);
    st.setItem('td.aiSettings.v1', JSON.stringify({ enemyOverride: 'skynet', thinkInterval: -5, timeoutMs: 10, endpoint: '  ' }));
    const n = loadAiSettings(st);
    expect(n.enemyOverride).toBe('world');
    expect(n.thinkInterval).toBeNull();
    expect(n.timeoutMs).toBe(2000);
    expect(n.endpoint).toBe(DEFAULT_AI_SETTINGS.endpoint);
    const s: AiSettings = { ...DEFAULT_AI_SETTINGS, enemyOverride: 'llm', model: 'm', apiKey: 'k', thinkInterval: 7 };
    saveAiSettings(s, st);
    expect(loadAiSettings(st)).toEqual(s);
    expect(loadAiSettings(null)).toEqual(DEFAULT_AI_SETTINGS);
  });

  it('override vs world setting', () => {
    const w = defaultWorld((x) => { x.ai = { enemy: 'scripted', thinkInterval: 12, personality: '' }; });
    expect(effectiveAiMode(w, DEFAULT_AI_SETTINGS)).toBe('scripted');
    expect(effectiveAiMode(w, { ...DEFAULT_AI_SETTINGS, enemyOverride: 'none' })).toBe('none');
    expect(effectiveThinkInterval(w, DEFAULT_AI_SETTINGS)).toBe(12);
    expect(effectiveThinkInterval(w, { ...DEFAULT_AI_SETTINGS, thinkInterval: 3 })).toBe(3);
    expect(effectiveAiMode(defaultWorld(), DEFAULT_AI_SETTINGS)).toBe('none');
  });
});

describe('ScriptedAi strike plan (phase 11e)', () => {
  const duel = (mod: (w: World) => void = () => {}): World => {
    const r = validateWorld(structuredClone(rawDuel));
    if (!r.world) throw new Error(r.errors.join('\n'));
    mod(r.world);
    return r.world;
  };
  const every = 10;

  /** Both sides scripted (or only `sides`), headless; returns every command per side and the rejected ones. */
  function duelGame(sim: Simulation, seconds: number, sides: ('player' | 'enemy')[] = ['player', 'enemy']) {
    const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
    const tr = sim.world.rules.tickRate;
    const sent: Record<string, Command[]> = { player: [], enemy: [] };
    const rejected: string[] = [];
    for (let i = 0; i < seconds * tr && sim.state.outcome === 'playing'; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        for (const s of sides) for (const c of ais[s].decide(buildAiView(sim, s)).commands) { sent[s].push(c); sim.enqueue(c); }
      }
      for (const e of sim.step()) if (e.type === 'commandRejected') rejected.push(`${e.command.side} ${e.command.type}: ${e.reason}`);
    }
    return { sent, rejected, ais };
  }

  type Orders = Extract<Command, { type: 'orderUnits' }>[];
  const ordersOf = (cmds: Command[]) => cmds.filter((c) => c.type === 'orderUnits') as Orders;

  it('stages with hold, launches a speed-matched wave with move / resume orders, every command valid over 600 s', () => {
    const sim = new Simulation(duel(), 1);
    const { sent, rejected } = duelGame(sim, 600);
    expect(rejected).toEqual([]);
    for (const s of ['player', 'enemy']) {
      const spawns = sent[s].filter((c) => c.type === 'spawnUnit') as Extract<Command, { type: 'spawnUnit' }>[];
      expect(spawns.length).toBeGreaterThan(3);
      const orders = ordersOf(sent[s]);
      // units wait at home (dug in where they can, else holding) until they are sent
      expect(orders.some((c) => c.order.type === 'entrench') || spawns.some((c) => c.hold === true)).toBe(true);
      // the group is speed-matched right before it is sent (resume = the direct lane, move = through a lane waypoint)
      const m = orders.findIndex((c) => c.order.type === 'matchSpeed');
      expect(m).toBeGreaterThanOrEqual(0);
      expect(['resume', 'move']).toContain(orders[m + 1].order.type);
      expect(orders[m + 1].ids.join()).toBe(orders[m].ids.join());
      expect(orders[m].ids.length).toBeGreaterThanOrEqual(3);
    }
  }, 60000);

  /** One AI alone (the opponent is idle, no waves) until its home reserve (units holding) is `n` strong. */
  function reserveGame(n: number, seed = 5) {
    const sim = new Simulation(duel((w) => { w.waves = []; }), seed);
    const ai = new ScriptedAi({ tauntChance: 0 });
    const tr = sim.world.rules.tickRate;
    for (let i = 0; i < 400 * tr; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        const v = buildAiView(sim, 'enemy');
        if ((v.mine.army ?? []).filter((a) => a.o === 'h' || a.o === 'e').length >= n && (ai as unknown as { waves: unknown[] }).waves.length === 0) return { sim, ai, v };
        for (const c of ai.decide(v).commands) sim.enqueue(c);
      }
      sim.step();
    }
    throw new Error('no reserve built');
  }

  it('recalls its reserve with attack-move to the threat when the HQ is attacked', () => {
    const { v, ai } = reserveGame(3);
    const hold = (v.mine.army ?? []).filter((a) => a.o === 'h' || a.o === 'e').map((a) => a.id);
    const hq = v.mine.structures.find((s) => Math.abs(s.x + 0.5 - v.hq!.x) <= 0.6 && Math.abs(s.y + 0.5 - v.hq!.y) <= 0.6)!;
    const threat = { x: Math.round(v.hq!.x) + 6, y: Math.round(v.hq!.y), n: 4, types: { infantry: 4 }, near: true as const };
    const hit = structuredClone(v);
    hit.mine.structures.find((s) => s.id === hq.id)!.attacked = true;
    hit.enemy.groups = [threat];
    const recall = ordersOf(ai.decide(hit).commands).find((c) => c.order.type === 'move');
    expect(recall).toBeTruthy();
    expect(recall!.order).toMatchObject({ type: 'move', attack: true, x: threat.x, y: threat.y });
    expect(recall!.ids.some((id) => hold.includes(id))).toBe(true);
    // ... and never launches a wave while defending
    const out = ai.decide(hit).commands;
    expect(out.some((c) => c.type === 'orderUnits' && c.order.type === 'matchSpeed')).toBe(false);
    // all clear for a while: the defenders hold where they stand (the home reserve again)
    const calm = structuredClone(v);
    calm.time += 60;
    expect(ordersOf(ai.decide(calm).commands).some((c) => c.order.type === 'hold' && c.ids.some((id) => hold.includes(id)))).toBe(true);
  });

  it('sends units that are low on ammo / fuel to resupply', () => {
    const { v, ai } = reserveGame(2);
    const a = v.mine.army!.find((u) => u.o === 'h' || u.o === 'e')!;
    const low = structuredClone(v);
    low.mine.army!.find((u) => u.id === a.id)!.lw = true;
    low.time += 130; // (reserve units are left to the trucks in the first minutes)
    const r = ordersOf(ai.decide(low).commands).find((c) => c.order.type === 'resupply');
    expect(r?.ids).toContain(a.id);
    // not again right away
    const again = ordersOf(ai.decide(low).commands).find((c) => c.order.type === 'resupply' && c.ids.includes(a.id));
    expect(again).toBeUndefined();
  });

  it('switches lane after a failed push (a wave that is wiped marks its lane)', () => {
    const sim = new Simulation(duel((w) => { w.waves = []; }), 4);
    const ai = new ScriptedAi({ tauntChance: 0 });
    const tr = sim.world.rules.tickRate;
    const lanes = [{ c: 90 }, { c: 120, w: [48, 32] as [number, number] }];
    const sends: { t: number; cmd: Orders[number] }[] = [];
    let wiped = false;
    for (let i = 0; i < 700 * tr && sends.length < 2; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        const v = buildAiView(sim, 'enemy');
        v.lanes = lanes;
        const cmds = ai.decide(v).commands;
        for (const c of cmds) sim.enqueue(c);
        const go = ordersOf(cmds).find((c) => c.order.type === 'resume' || (c.order.type === 'move' && c.order.attack && c.order.x === 48));
        if (go) sends.push({ t: sim.state.time, cmd: go });
        if (go && !wiped) {
          wiped = true;
          for (const id of go.ids) delete sim.state.entities[id]; // the push dies at once
        }
      }
      sim.step();
    }
    expect(sends.length).toBe(2);
    expect(sends[0].cmd.order.type).toBe('resume'); // the direct lane first
    expect(sends[1].cmd.order).toMatchObject({ type: 'move', attack: true, x: 48, y: 32 }); // then the other corridor
    expect((ai as unknown as { laneFailures: number }).laneFailures).toBe(1);
  });

  it('a wave goes through its lane waypoint with attack-move, then resumes the march', () => {
    const sim = new Simulation(duel((w) => { w.waves = []; }), 4);
    const ai = new ScriptedAi({ tauntChance: 0 });
    const tr = sim.world.rules.tickRate;
    const sent: Orders = [];
    for (let i = 0; i < 500 * tr; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        const v = buildAiView(sim, 'enemy');
        v.lanes = [{ c: 120, w: [48, 32] }, { c: 130 }];
        const cmds = ai.decide(v).commands;
        for (const c of cmds) { sim.enqueue(c); }
        sent.push(...ordersOf(cmds));
        // pretend the wave reached its waypoint (the units' positions are what the view reports)
        const via = sent.find((c) => c.order.type === 'move' && c.order.x === 48);
        if (via && !sent.some((c) => c.order.type === 'resume')) for (const id of via.ids) { const e = sim.state.entities[id]; if (e) { e.x = 48; e.y = 32; } }
      }
      sim.step();
    }
    const via = sent.findIndex((c) => c.order.type === 'move' && c.order.x === 48);
    expect(via).toBeGreaterThan(-1);
    expect(sent.slice(via + 1).some((c) => c.order.type === 'resume')).toBe(true);
  });

  it('queues a tower it cannot afford yet, and takes it back when the cap shrinks', () => {
    const sim = new Simulation(duel((w) => { w.waves = []; }), 6);
    const v = buildAiView(sim, 'enemy');
    const ai = new ScriptedAi({ tauntChance: 0 });
    v.money = 60; // short of a tower, but its price is within a minute's income
    v.mine.structures.find((s) => s.def === 'mg_nest')!.attacked = true; // under fire: one more tower wanted
    const out = ai.decide(v).commands;
    const q = out.find((c) => c.type === 'queue');
    expect(q).toBeTruthy();
    {
      expect(q).toMatchObject({ type: 'queue', cmd: { type: 'build' } });
      // the next think sees it in the queue: no second one for the same spot
      const v2 = structuredClone(v);
      const c = (q as Extract<Command, { type: 'queue' }>).cmd as Extract<Command, { type: 'build' }>;
      v2.queue = [`build:${c.defId}:${c.x}:${c.y}`];
      expect(ai.decide(v2).commands.filter((x) => x.type === 'queue')).toEqual([]);
      // the cap shrinks (the threat is gone, the towers it asked for are no longer wanted): the queued tower is taken back
      const v3 = structuredClone(v2);
      v3.time += 600;
      v3.mine.structures.find((s) => s.def === 'mg_nest')!.attacked = undefined;
      const fresh = new ScriptedAi({ tauntChance: 0 });
      v3.queue = [`build:${c.defId}:${c.x}:${c.y}`, `build:${c.defId}:${c.x + 1}:${c.y}`, `build:${c.defId}:${c.x + 2}:${c.y}`];
      expect(fresh.decide(v3).commands.some((x) => x.type === 'unqueue')).toBe(true);
    }
  });

  it('mirrored sides decide mirrored on a mirrored start (first minute)', () => {
    const sim = new Simulation(duel((w) => { w.waves = []; }), 1);
    const W = sim.world.map.width;
    const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
    const tr = sim.world.rules.tickRate;
    const p0 = buildAiView(sim, 'player'), e0 = buildAiView(sim, 'enemy');
    expect(e0.lanes?.length).toBe(p0.lanes?.length);
    p0.lanes?.forEach((l, i) => {
      expect(e0.lanes![i].c).toBe(l.c);
      if (l.w) expect(Math.abs(e0.lanes![i].w![0] - (W - l.w[0]))).toBeLessThanOrEqual(3);
    });
    let n = 0;
    for (let i = 0; i < 90 * tr; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        const p = ais.player.decide(buildAiView(sim, 'player')).commands, e = ais.enemy.decide(buildAiView(sim, 'enemy')).commands;
        expect(e.map((c) => c.type)).toEqual(p.map((c) => c.type));
        p.forEach((c, k) => {
          const d = e[k];
          if (c.type === 'build' && d.type === 'build') {
            expect(d.defId).toBe(c.defId);
            const w = sim.defs.buildings.get(c.defId)?.w ?? 1;
            expect(d.x).toBe(W - w - c.x);
            expect(d.y).toBe(c.y);
          }
          if (c.type === 'spawnUnit' && d.type === 'spawnUnit') expect(d.unitId).toBe(c.unitId);
          n++;
        });
        for (const c of [...p, ...e]) sim.enqueue(c);
      }
      sim.step();
    }
    expect(n).toBeGreaterThan(3);
  });

  it('keeps its towers capped when nothing threatens it', () => {
    // the opponent never acts and has no waves: a lone AI must not turtle up
    const sim = new Simulation(duel((w) => { w.waves = []; }), 3);
    const { rejected } = duelGame(sim, 600, ['enemy']);
    expect(rejected).toEqual([]);
    const towers = Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.kind === 'tower').length;
    expect(towers).toBeLessThanOrEqual(5);
    // ... but it has built an army to use
    expect(Object.values(sim.state.entities).filter((e) => e.side === 'enemy' && e.kind === 'unit').length).toBeGreaterThan(3);
  });

  it('the view mirrors for symmetric sides (ties go to the spot nearer the opponent)', () => {
    const sim = new Simulation(duel(), 1);
    const W = sim.world.map.width;
    const p = buildAiView(sim, 'player'), e = buildAiView(sim, 'enemy');
    expect(e.hq!.x).toBeCloseTo(W - p.hq!.x, 5);
    expect(e.spots.resource.map((r) => r.at.length)).toEqual(p.spots.resource.map((r) => r.at.length));
    const mirrorX = (x: number, w: number) => W - w - x;
    const b = (v: typeof p) => v.spots.building.map((s) => ({ w: s.w, at: s.at.map(([x, y]) => [v.side === 'player' ? x : mirrorX(x, s.w), y]) }));
    expect(b(e)).toEqual(b(p));
  });

  it('a view exposes the army for the plan (not part of LLM prompts)', () => {
    const sim = new Simulation(duel(), 1);
    const v = buildAiView(sim, 'player');
    expect(v.mine.army).toEqual([]);
    expect(v.enemy.structs).toBeGreaterThan(0);
    expect(v.enemy.hqHp).toBe(100);
  });
});

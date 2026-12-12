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

/** The shipped demo world as it is (phase 13: RTS rules - crews, timed production, materials, build anywhere). */
function rtsWorld(mod: (w: World) => void = () => {}): World {
  const r = validateWorld(structuredClone(rawWorld));
  if (!r.world) throw new Error(r.errors.join('\n'));
  mod(r.world);
  return r.world;
}

/** The demo world with the phase 13 rules off and build zones back (the pre-13 game these tests were written for). */
function defaultWorld(mod: (w: World) => void = () => {}): World {
  return rtsWorld((w) => {
    w.rules.construction.crews.enabled = false;
    w.rules.construction.materials = false;
    w.rules.production.enabled = false;
    const z = (side: 'player' | 'enemy', x: number, y: number, ww: number, h: number) => ({ side, rect: { x, y, w: ww, h } });
    // (phase 16: the demo is 72 wide: zones are taken from the width — the halves up to the river, the shared strips at its ends)
    const half = w.map.width / 2, bank = Math.floor(half) - 3, hh = w.map.height;
    w.map.buildZones = [z('player', 0, 0, bank, hh), z('enemy', w.map.width - bank, 0, bank, hh), z('player', bank - 3, 0, 12, 5), z('enemy', bank - 3, 0, 12, 5), z('player', bank - 3, hh - 5, 12, 5), z('enemy', bank - 3, hh - 5, 12, 5)];
    mod(w);
  });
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
    expect(size).toBeLessThan(6600); // phase 17d: +buildings xt / sl; phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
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
    expect(JSON.stringify(v).length).toBeLessThan(7000); // phase 20a: +2 AA unit defs (spaa, manpads); phase 17d: +buildings xt / sl; phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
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
    expect(JSON.stringify(v).length).toBeLessThan(6600); // phase 17d: +buildings xt / sl; phase 11c: both sides own the same larger base; 12d: a bigger map (longer coordinates)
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
    for (const c of launched) expect(both).toContain((c as { fromId: number }).fromId);
  });

  it('without barracks it sends nothing that needs them and builds barracks when it can afford them', async () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.income.enemy = 2; }));
    for (const e of enemyOf(sim, 'extractor')) sell(sim, e.id); // (the demo starts with extractors: they would pay for a truck)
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
    // (13: the refinery makes fuel and construction materials) pinned to fuel it goes back to automatic
    const full = structuredClone(v);
    const rs = full.mine.structures.find((s) => s.id === refinery.id)!;
    rs.stock = 100; rs.producing = 'fuel';
    full.ammoNeed = {};
    expect(prodFor(ai.decide(full), refinery.id)).toEqual([{ type: 'setProduction', side: 'enemy', entityId: refinery.id, ammoTypeId: null }]);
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
    expect(ids.length).toBeGreaterThanOrEqual(3);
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
      { type: 'build', defId: 'mg_nest', x: 70, y: 44 },                                // road tile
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
  const rtsDuel = (mod: (w: World) => void = () => {}): World => {
    const r = validateWorld(structuredClone(rawDuel));
    if (!r.world) throw new Error(r.errors.join('\n'));
    mod(r.world);
    return r.world;
  };
  /** The duel with the phase 13 rules off and its build zones back (what the 11e / 12e tests were written for). */
  const duel = (mod: (w: World) => void = () => {}): World => rtsDuel((w) => {
    w.rules.construction.crews.enabled = false;
    w.rules.construction.materials = false;
    w.rules.production.enabled = false;
    const z = (side: 'player' | 'enemy', x: number, y: number, ww: number, h: number) => ({ side, rect: { x, y, w: ww, h } });
    w.map.buildZones = [z('player', 0, 0, 43, 65), z('enemy', 53, 0, 43, 65), z('player', 43, 1, 2, 2), z('enemy', 43, 1, 2, 2), z('player', 51, 1, 2, 2), z('enemy', 51, 1, 2, 2)];
    mod(w);
  });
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

  it('stages with hold, launches a speed-matched wave with move / resume orders, every command valid over 900 s', () => {
    const sim = new Simulation(duel(), 1);
    const { sent, rejected } = duelGame(sim, 900);
    expect(rejected).toEqual([]);
    for (const s of ['player', 'enemy']) {
      const spawns = sent[s].filter((c) => c.type === 'spawnUnit') as Extract<Command, { type: 'spawnUnit' }>[];
      expect(spawns.length).toBeGreaterThan(3);
      const orders = ordersOf(sent[s]);
      // units wait at home (dug in where they can, else holding) until they are sent
      expect(orders.some((c) => c.order.type === 'entrench') || spawns.some((c) => c.hold === true)).toBe(true);
      // the group is speed-matched right before it is sent (resume = the direct lane, move = through a lane waypoint)
      // 18a: logistics changes shift the timing — the first group may be a pair; look at the first real wave (≥ 3)
      const m = orders.findIndex((c) => c.order.type === 'matchSpeed' && c.ids.length >= 3);
      expect(m).toBeGreaterThanOrEqual(0);
      expect(['resume', 'move']).toContain(orders[m + 1].order.type);
      expect(orders[m + 1].ids.join()).toBe(orders[m].ids.join());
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
        v.enemy.trucks = []; // no truck hunts (14a.3: a hunt is a lasting attack order now) — keep the reserve whole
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

describe('ScriptedAi phase 13 (crews, timed production, field depots, nests, ambush, attack orders)', () => {
  const rtsDuel = (mod: (w: World) => void = () => {}): World => {
    const r = validateWorld(structuredClone(rawDuel));
    if (!r.world) throw new Error(r.errors.join('\n'));
    mod(r.world);
    return r.world;
  };
  type Priv = {
    owned: Set<number>; launched: Set<number>; builders: Set<number>;
    waves: { ids: Set<number>; n0: number; lane: null; wps: []; wp: number; at: number }[];
    stats: { depots: number; nests: number; ambushers: number; hunts: number; attacks: number; cancels: number; builders: number; constructs: number };
  };
  const priv = (ai: ScriptedAi) => ai as unknown as Priv;
  const ordersOf = (cmds: Command[]) => cmds.filter((c): c is Extract<Command, { type: 'orderUnits' }> => c.type === 'orderUnits');
  const every = 10;

  /** Both sides scripted on the RTS duel (no world waves); records views, commands and rejections. */
  function game(seconds: number, sides: ('player' | 'enemy')[] = ['player', 'enemy'], seed = 1) {
    const sim = new Simulation(rtsDuel((w) => { w.waves = []; }), seed);
    const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
    const tr = sim.world.rules.tickRate;
    const sent: Record<string, Command[]> = { player: [], enemy: [] };
    const views: ReturnType<typeof buildAiView>[] = [];
    const rejected: string[] = [];
    for (let i = 0; i < seconds * tr && sim.state.outcome === 'playing'; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        for (const s of sides) {
          const v = buildAiView(sim, s);
          if (s === 'player') views.push(v);
          for (const c of ais[s].decide(v).commands) { sent[s].push(c); sim.enqueue(c); }
        }
      }
      for (const e of sim.step()) if (e.type === 'commandRejected') rejected.push(`${e.command.side} ${e.command.type}: ${e.reason}`);
    }
    return { sim, ais, sent, views, rejected };
  }

  /** A mid-game view of the player on the RTS duel with a marching wave, builders at home and the army list set up. */
  function staged() {
    const sim = new Simulation(rtsDuel((w) => { w.waves = []; }), 1);
    sim.run(100);
    const v = buildAiView(sim, 'player');
    v.time = 300; v.money = 3000;
    const ai = new ScriptedAi({ tauntChance: 0 });
    return { sim, v, ai };
  }

  it('the view offers the RTS places: route, field depots, nests, supply units and key buildings', () => {
    const { v } = staged();
    expect(v.rts).toMatchObject({ crews: true });
    expect(v.rts?.prod).toBeGreaterThan(0);
    expect(v.route!.length).toBeGreaterThan(2);
    expect(v.spots.field?.some((f) => f.def === 'field_depot' && f.at.length > 0)).toBe(true);
    expect(v.spots.nest?.[0].def).toBeTruthy();
    expect(v.enemy.bldgs?.[0].k).toBe('hq');
    expect(v.units.find((u) => u.id === 'tank')!.pt).toBeGreaterThan(0);
    expect(v.units.find((u) => u.id === 'infantry')!.ab).toContain('build');
  });

  it('plans production ahead: every launch site keeps a short queue, nothing is rejected', () => {
    const { views, sent, rejected } = game(300, ['player']);
    expect(rejected).toEqual([]);
    let busy = 0;
    for (const v of views) {
      const load = new Map<string, number>();
      for (const p of v.production ?? []) { const site = p.split('@')[1].split(':')[0]; load.set(site, (load.get(site) ?? 0) + 1); }
      for (const n of load.values()) expect(n).toBeLessThanOrEqual(2 + 1); // 2 queued per site (+1 if a builder was ordered in the same think)
      if (load.size) busy++;
    }
    expect(busy).toBeGreaterThanOrEqual(3);
    expect(sent.player.some((c) => c.type === 'spawnUnit')).toBe(true);
  }, 60000);

  it('cancels queued units when the plan shrinks (latest first, never the one being made)', () => {
    const { v, ai } = staged();
    v.production = Array.from({ length: 16 }, () => 'tank@7:28');
    v.mine.army = [];
    const cancels = ai.decide(v).commands.filter((c): c is Extract<Command, { type: 'cancelProduction' }> => c.type === 'cancelProduction');
    expect(cancels.length).toBeGreaterThan(0);
    expect(cancels.map((c) => c.index)).toEqual([...cancels.map((c) => c.index)].sort((a, b) => b - a));
    expect(cancels.every((c) => c.index > 0)).toBe(true);
    expect(priv(ai).stats.cancels).toBe(cancels.length);
  });

  it('builds a forward field depot behind the marching army when builders are at hand, and the crew builds it', () => {
    const { sim, v, ai } = staged();
    const route = v.route!;
    const mid = route[Math.floor(route.length / 2)];
    const army = [9001, 9002, 9003].map((id, i) => ({ id, def: 'tank', x: mid[0] + i, y: mid[1], o: 'a' as const }));
    const builders = [9101, 9102].map((id, i) => ({ id, def: 'infantry', x: v.hq!.x + i, y: v.hq!.y, o: 'h' as const, bld: true as const }));
    v.mine.army = [...army, ...builders];
    priv(ai).launched = new Set(army.map((a) => a.id));
    // phase 14c: the depot goes behind the staged group (the wave's staging point, dug in) and 20..35 route tiles past my last depot
    const pts = [[v.hq!.x, v.hq!.y], ...route.slice(0, Math.floor(route.length / 2) + 1)];
    let arc = 0;
    for (let i = 1; i < pts.length; i++) arc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const sp = { x: mid[0], y: mid[1], arc: arc + 8 };
    const mkWave = () => ({ ids: new Set(army.map((a) => a.id)), n0: 3, lane: null, wps: [], wp: 0, at: 200, sp, dug: true, dugAt: 190 });
    priv(ai).waves = [mkWave() as never];
    priv(ai).builders = new Set(builders.map((b) => b.id));
    const cmds = ai.decide(v).commands;
    const b = cmds.find((c): c is Extract<Command, { type: 'build' }> => c.type === 'build' && c.defId === 'field_depot');
    expect(b).toBeTruthy();
    expect(v.spots.field!.find((f) => f.def === 'field_depot')!.at.some(([x, y]) => x === b!.x && y === b!.y)).toBe(true);
    expect(priv(ai).stats.depots).toBe(1);
    // the sim accepts it, and builders sent with construct join the site's crew
    sim.state.sides.player.money = 3000;
    sim.enqueue(b!);
    const ev = sim.step();
    expect(ev.filter((e) => e.type === 'commandRejected')).toEqual([]);
    const site = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'field_depot')!;
    const v2 = buildAiView(sim, 'player');
    const s2 = v2.mine.structures.find((s) => s.id === site.id)!;
    expect(s2.building).toBe(true);
    expect(s2.crew).toBe('0/2');
    // with no builder at hand it buys some instead of building
    const v3 = structuredClone(v);
    v3.mine.army = army;
    const ai3 = new ScriptedAi({ tauntChance: 0 });
    priv(ai3).launched = new Set(army.map((a) => a.id));
    priv(ai3).waves = [mkWave() as never];
    const c3 = ai3.decide(v3).commands;
    expect(c3.some((c) => c.type === 'build' && c.defId === 'field_depot')).toBe(false);
    expect(c3.some((c) => c.type === 'spawnUnit' && c.unitId === 'infantry' && c.hold === true)).toBe(true);
    // idle builders go to a site that lacks its crew with a construct order
    const v4 = structuredClone(v);
    v4.mine.structures.push({ id: site.id, def: 'field_depot', x: 40, y: 20, building: true, done: 0, crew: '0/2' });
    v4.mine.army = [...builders, ...[9201, 9202, 9203].map((id) => ({ id, def: 'tank', x: 41, y: 21, o: 'h' as const }))]; // an escort stands at the site (14c)
    const ai4 = new ScriptedAi({ tauntChance: 0 });
    priv(ai4).builders = new Set(builders.map((x) => x.id));
    const o4 = ordersOf(ai4.decide(v4).commands).find((c) => c.order.type === 'construct');
    expect(o4?.order).toEqual({ type: 'construct', siteId: site.id });
    expect(o4?.ids.sort()).toEqual([9101, 9102]);
  });

  it('ambushes supply units: camouflaged units dug in where they pass, hunters on exposed ones, a nest near a busy route', () => {
    const { v, ai } = staged();
    const here = [50, 30];
    const reserve = [8001, 8002, 8003, 8004].map((id, i) => ({ id, def: 'infantry', x: here[0] + i, y: here[1] + 1, o: 'h' as const })); // standing at the busy spot: the sites are escorted
    const builders = [9101, 9102].map((id, i) => ({ id, def: 'infantry', x: Math.round(v.hq!.x) + i, y: Math.round(v.hq!.y) + 2, o: 'h' as const, bld: true as const }));
    const caps = structuredClone(v);
    for (const u of caps.units) if (u.id === 'infantry') u.ab = [...(u.ab ?? []), 'camouflage'];
    priv(ai).owned = new Set(reserve.map((r) => r.id));
    priv(ai).builders = new Set(builders.map((b) => b.id));
    (priv(ai) as unknown as { frontArc: () => number }).frontArc = () => Infinity; // phase 14c: sites must be behind my front: here, the front is far ahead
    let ambush: Extract<Command, { type: 'orderUnits' }> | undefined;
    let nest: Extract<Command, { type: 'build' }> | undefined;
    let hunt: Extract<Command, { type: 'orderUnits' }> | undefined;
    for (let k = 0; k < 6; k++) {
      const view = structuredClone(caps);
      view.time = 300 + 10 * k;
      view.mine.army = [...reserve, ...builders];
      view.enemy.trucks = [[7001, here[0] + (k % 2), here[1]]];
      view.enemy.truckDefs = ['supply_truck'];
      const cmds = ai.decide(view).commands;
      ambush ??= ordersOf(cmds).find((c) => c.order.type === 'ambush');
      hunt ??= ordersOf(cmds).find((c) => c.order.type === 'attack');
      nest ??= cmds.find((c): c is Extract<Command, { type: 'build' }> => c.type === 'build' && c.defId === v.spots.nest![0].def);
    }
    expect(hunt?.order).toEqual({ type: 'attack', targetId: 7001 });
    expect(priv(ai).stats.hunts).toBeGreaterThanOrEqual(1);
    // (the hunters are special: the ambushers come from the rest of the reserve)
    expect(ambush?.order).toMatchObject({ type: 'ambush', trigger: { unitIds: ['supply_truck'], minCount: 1 } });
    if (ambush?.order.type === 'ambush') expect(Math.hypot(ambush.order.x - here[0], ambush.order.y - here[1])).toBeLessThanOrEqual(HEAT_TOL);
    expect(nest).toBeTruthy();
    expect(Math.hypot(nest!.x - here[0], nest!.y - here[1])).toBeLessThanOrEqual(14);
  });

  it('focuses key buildings in reach with attack orders (the HQ first), only with strikers', () => {
    const { v, ai } = staged();
    const army = [9001, 9002, 9003].map((id, i) => ({ id, def: i < 2 ? 'tank' : 'infantry', x: 80, y: 30 + i, o: 'a' as const }));
    v.mine.army = army;
    priv(ai).owned = new Set(army.map((a) => a.id));
    priv(ai).launched = new Set(army.map((a) => a.id));
    priv(ai).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 3, lane: null, wps: [], wp: 0, at: 250 }];
    v.enemy.groups = [];
    v.enemy.bldgs = [{ id: 555, def: 'depot', x: 86, y: 30, k: 'depot' }, { id: 556, def: 'hq', x: 90, y: 32, k: 'hq' }];
    const atk = ordersOf(ai.decide(v).commands).filter((c) => c.order.type === 'attack');
    expect(atk.length).toBeGreaterThan(0);
    expect(atk[0].order).toEqual({ type: 'attack', targetId: 556 });
    expect(atk.flatMap((c) => c.ids).every((id) => [9001, 9002, 9003].includes(id))).toBe(true);
    expect(priv(ai).stats.attacks).toBeGreaterThan(0);
    // a defended target is left alone
    const { v: w, ai: ai2 } = staged();
    w.mine.army = army;
    priv(ai2).owned = new Set(army.map((a) => a.id));
    priv(ai2).launched = new Set(army.map((a) => a.id));
    priv(ai2).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 3, lane: null, wps: [], wp: 0, at: 250 }];
    w.enemy.groups = [{ x: 88, y: 31, n: 9, types: { tank: 9 } }];
    w.enemy.bldgs = v.enemy.bldgs;
    expect(ordersOf(ai2.decide(w).commands).some((c) => c.order.type === 'attack')).toBe(false);
  });

  it('starts no tower where an opponent group stands', () => {
    const sim = new Simulation(defaultWorld((w) => { w.rules.startMoney.enemy = 4000; }));
    const v = buildAiView(sim, 'enemy');
    v.time = 200;
    const s = v.spots.tower[0];
    expect(s).toBeTruthy();
    v.enemy.groups = [{ x: s.x, y: s.y, n: 5, types: { tank: 5 }, near: true }];
    const ai = new ScriptedAi({ tauntChance: 0 });
    const builds = ai.decide(v).commands.filter((c): c is Extract<Command, { type: 'build' }> => c.type === 'build' && v.towers.some((t) => t.id === c.defId));
    for (const b of builds) expect(Math.hypot(b.x - s.x, b.y - s.y)).toBeGreaterThan(10);
  });

  it('plays 600 s of the RTS duel against itself with no rejected command', () => {
    const { rejected, sent, ais } = game(600);
    expect(rejected).toEqual([]);
    expect(sent.player.length).toBeGreaterThan(10);
    expect(sent.enemy.length).toBeGreaterThan(10);
    expect(priv(ais.player).stats.builders + priv(ais.enemy).stats.builders).toBeGreaterThan(0);
  }, 90000);

  it('mirrored sides decide mirrored on the RTS duel (first minute)', () => {
    const sim = new Simulation(rtsDuel((w) => { w.waves = []; }), 1);
    const W = sim.world.map.width;
    const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
    const tr = sim.world.rules.tickRate;
    let n = 0;
    for (let i = 0; i < 90 * tr; i++) {
      if (i > 0 && i % (every * tr) === 0) {
        const p = ais.player.decide(buildAiView(sim, 'player')).commands, e = ais.enemy.decide(buildAiView(sim, 'enemy')).commands;
        expect(e.map((c) => c.type)).toEqual(p.map((c) => c.type));
        p.forEach((c, k) => {
          const d = e[k];
          if (c.type === 'spawnUnit' && d.type === 'spawnUnit') expect(d.unitId).toBe(c.unitId);
          if (c.type === 'build' && d.type === 'build') { expect(d.defId).toBe(c.defId); n++; }
        });
        for (const c of [...p, ...e]) sim.enqueue(c);
      }
      sim.step();
    }
    expect(n).toBeGreaterThanOrEqual(0);
  });

  it('LLM validation: attack, construct, cancelProduction', () => {
    const sim = new Simulation(rtsDuel((w) => { w.waves = []; }), 1);
    const mine = Object.values(sim.state.entities).filter((e) => e.side === 'enemy');
    const unit = mine.find((e) => e.kind === 'unit');
    const foe = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.kind !== 'unit')!;
    sim.state.sides.enemy.money = 3000;
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'infantry', fromId: mine.find((e) => e.defId === 'barracks')!.id });
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'tank', fromId: mine.find((e) => e.defId === 'barracks')!.id });
    sim.run(15);
    expect(sim.state.sides.enemy.production?.length).toBeGreaterThanOrEqual(1);
    const army = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.defId === 'infantry') ?? unit!;
    const raw = [
      { type: 'orderUnits', ids: [army.id], order: { type: 'attack', targetId: foe.id } },
      { type: 'orderUnits', ids: [army.id], order: { type: 'attack', targetId: army.id } },
      { type: 'orderUnits', ids: [army.id], order: { type: 'construct', siteId: 999999 } },
      { type: 'cancelProduction', index: 0 },
      { type: 'cancelProduction', index: 5 },
    ];
    const r = validateAiCommands(raw, sim, 'enemy');
    expect(r.commands.map((c) => c.type)).toEqual(['orderUnits', 'cancelProduction']);
    expect(r.dropped).toHaveLength(3);
  });
});

const HEAT_TOL = 8;

describe('ScriptedAi phase 14c (logistics scaling, HQ defence, staging, plans)', () => {
  const rtsDuel = (): World => {
    const r = validateWorld(structuredClone(rawDuel));
    if (!r.world) throw new Error(r.errors.join('\n'));
    r.world.waves = [];
    return r.world;
  };
  type Priv = {
    owned: Set<number>; launched: Set<number>; builders: Set<number>; waves: { ids: Set<number>; sp?: { x: number; y: number; arc: number } }[];
    stats: { trucks: number; planCancels: number; defends: number; stages: number; addTrucks: number };
  };
  const priv = (ai: ScriptedAi) => ai as unknown as Priv;
  const ordersOf = (cmds: Command[]) => cmds.filter((c): c is Extract<Command, { type: 'orderUnits' }> => c.type === 'orderUnits');
  function staged() {
    const sim = new Simulation(rtsDuel(), 1);
    sim.run(100);
    const v = buildAiView(sim, 'player');
    v.time = 300; v.money = 3000;
    return { sim, v, ai: new ScriptedAi({ tauntChance: 0 }) };
  }
  const tanks = (n: number, x: number, y: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) => ({ id: 7000 + i, def: 'tank', x: x + (i % 4), y: y + Math.floor(i / 4), o: 'h' as const, ...extra }));

  it('the view carries the truck to buy, fuel use and per-unit fuel', () => {
    const { v } = staged();
    expect(v.truck).toMatchObject({ id: 'supply_truck' });
    expect(v.truck!.n).toBeGreaterThan(0);
    expect(v.units.find((u) => u.id === 'tank')!.fu).toBeGreaterThan(0);
    expect(v.rts?.plans).toBeGreaterThan(0);
  });

  it('phase 17d: lagging deliveries buy trucks with addTruck (a depot near the front first); a calm forward depot is fortified, the front one gets a lower stock target', () => {
    const { v, ai } = staged();
    v.truck!.n = 9;
    v.mine.army = tanks(6, 30, 30, { lw: true });
    for (const a of v.mine.army) priv(ai).owned.add(a.id);
    const fdef = v.buildings.find((b) => b.id === 'field_depot')!;
    expect(fdef.xt).toBeGreaterThan(0);
    const fac = v.mine.structures.find((s) => v.buildings.find((b) => b.id === s.def)?.kind === 'factory')!;
    v.mine.structures.push({ id: 90001, def: 'field_depot', x: Math.round(v.hq!.x + 40), y: Math.round(v.hq!.y), hp: 100 } as never);
    const cmds = ai.decide(v).commands;
    const add = cmds.filter((c) => c.type === 'addTruck') as Extract<Command, { type: 'addTruck' }>[];
    expect(add.length).toBeGreaterThan(0);
    expect(add[0].entityId).toBe(90001); // the forward depot first
    expect(fac).toBeTruthy();
    expect(priv(ai).stats).toMatchObject({ addTrucks: add.length });
    // fortify (calm) + stock target (front depot)
    expect(cmds.some((c) => c.type === 'upgradeEntity' && c.entityId === 90001 && c.upgradeId === 'fortify_depot')).toBe(true);
    expect(cmds.some((c) => c.type === 'setStockTarget' && c.entityId === 90001 && c.fraction === 0.5)).toBe(true);
  });

  it('phase 17d: a staged group spreads over holding slots along the route instead of one tile', () => {
    const { v, ai } = staged();
    const army = tanks(12, 60, 60, { o: 'a', arr: true });
    v.mine.army = army;
    for (const a of army) { priv(ai).owned.add(a.id); priv(ai).launched.add(a.id); }
    const g0 = v.route![1];
    priv(ai).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 12, lane: null, wps: [], wp: 0, at: 200, sp: { x: g0[0], y: g0[1], arc: 40 } } as never];
    const cmds = ai.decide(v).commands;
    const digs = ordersOf(cmds).filter((c) => c.order.type === 'entrench');
    expect(digs.length).toBeGreaterThan(1);
    expect(new Set(digs.map((c) => JSON.stringify([(c.order as { x: number }).x, (c.order as { y: number }).y]))).size).toBeGreaterThan(1);
  });

  it('buys supply trucks from a factory: at least 8, then one per 2.5 armoured units, none past the target', () => {
    const { v, ai } = staged();
    v.truck!.n = 3;
    v.mine.army = tanks(30, 30, 30);
    const cmds = ai.decide(v).commands;
    const buy = cmds.filter((c) => c.type === 'spawnUnit' && c.unitId === 'supply_truck');
    expect(buy.length).toBeGreaterThan(0);
    for (const c of buy) {
      expect(c.type === 'spawnUnit' && c.fromId).toBeTruthy();
      expect(v.mine.structures.find((s) => s.id === (c as { fromId: number }).fromId)!.def).toMatch(/factory|refinery|munitions/);
    }
    expect(priv(ai).stats.trucks).toBe(buy.length + cmds.filter((c) => c.type === 'addTruck').length); // phase 17d: addTruck at homes with room
    // 30 tanks want 12 trucks: with 12 there is nothing to buy; with few armoured units the minimum of 8 holds
    const v2 = structuredClone(v);
    v2.truck!.n = 12;
    expect(new ScriptedAi({ tauntChance: 0 }).decide(v2).commands.some((c) => (c.type === 'spawnUnit' && c.unitId === 'supply_truck') || c.type === 'addTruck')).toBe(false);
    const v3 = structuredClone(v);
    v3.mine.army = tanks(2, 30, 30);
    v3.truck!.n = 8;
    expect(new ScriptedAi({ tauntChance: 0 }).decide(v3).commands.some((c) => c.type === 'spawnUnit' && c.unitId === 'supply_truck')).toBe(false);
    v3.truck!.n = 6;
    expect(new ScriptedAi({ tauntChance: 0 }).decide(v3).commands.some((c) => c.type === 'spawnUnit' && c.unitId === 'supply_truck')).toBe(true);
  });

  it('a hit HQ recalls every unit within 30 tiles (held, dug in, not bought by the AI) to attack the threat', () => {
    const { v, ai } = staged();
    const hq = v.mine.structures.find((s) => Math.abs(s.x + 0.5 - v.hq!.x) <= 0.6 && Math.abs(s.y + 0.5 - v.hq!.y) <= 0.6)!;
    hq.attacked = true;
    const hx = Math.round(v.hq!.x), hy = Math.round(v.hq!.y);
    v.mine.army = [
      ...tanks(4, hx + 8, hy, { o: 'h' as const }), // held near the HQ
      { id: 7100, def: 'tank', x: hx + 20, y: hy + 5, o: 'e' as const, held: true as const }, // dug in
      { id: 7101, def: 'tank', x: hx + 60, y: hy, o: 'h' as const }, // too far
    ];
    v.enemy.groups = [{ x: hx + 12, y: hy + 3, n: 3, types: { tank: 3 }, near: true }];
    const cmds = ordersOf(ai.decide(v).commands).filter((c) => c.order.type === 'move' && c.order.attack);
    const ids = new Set(cmds.flatMap((c) => c.ids));
    for (const id of [7000, 7001, 7002, 7003, 7100]) expect(ids.has(id)).toBe(true);
    expect(ids.has(7101)).toBe(false);
    expect(priv(ai).stats.defends).toBeGreaterThanOrEqual(5);
  });

  it('a wave leaves only with the units whose fuel reaches the staging point; a dry reserve stays home', () => {
    const run = (f: number) => {
      const { v, ai } = staged();
      v.mine.army = tanks(40, Math.round(v.hq!.x) + 3, Math.round(v.hq!.y) + 3, { f });
      priv(ai).owned = new Set(v.mine.army.map((a) => a.id));
      v.time = 700; v.enemy.groups = [];
      const cmds = ai.decide(v).commands;
      return { ai, cmds };
    };
    const dry = run(15);
    expect(dry.ai && priv(dry.ai).waves.length).toBe(0);
    const full = run(120);
    expect(priv(full.ai).waves.length).toBe(1);
    const w = priv(full.ai).waves[0];
    expect(w.sp).toBeTruthy(); // marches to a staging point, then digs in
    expect(ordersOf(full.cmds).some((c) => c.order.type === 'move' && c.order.attack && c.order.x === w.sp!.x)).toBe(true);
  });

  it('no forward depot while the staged group is not far enough ahead of my last depot', () => {
    const { v, ai } = staged();
    const mid = v.route![Math.floor(v.route!.length / 2)];
    const army = [9001, 9002, 9003].map((id, i) => ({ id, def: 'tank', x: mid[0] + i, y: mid[1], o: 'a' as const }));
    const builders = [9101, 9102].map((id, i) => ({ id, def: 'infantry', x: v.hq!.x + i, y: v.hq!.y, o: 'h' as const, bld: true as const }));
    v.mine.army = [...army, ...builders];
    priv(ai).launched = new Set(army.map((a) => a.id));
    priv(ai).builders = new Set(builders.map((b) => b.id));
    priv(ai).waves = [{ ids: new Set(army.map((a) => a.id)), n0: 3, lane: null, wps: [], wp: 0, at: 200, sp: { x: mid[0], y: mid[1], arc: 12 }, dug: true } as never];
    expect(ai.decide(v).commands.some((c) => c.type === 'build' && c.defId === 'field_depot')).toBe(false);
  });

  it('sells a stale forward plan for the refund, and keeps open sites within maxPlans', () => {
    const { v, ai } = staged();
    const hx = v.hq!.x;
    v.mine.structures.push({ id: 99999, def: 'field_depot', x: Math.round(hx) + 40, y: Math.round(v.hq!.y), building: true, plan: ['builder'], crew: '0/2' });
    expect(ai.decide(v).commands.some((c) => c.type === 'sell')).toBe(false); // just seen
    const v2 = structuredClone(v);
    v2.time = 300 + 350;
    const sold = ai.decide(v2).commands.find((c) => c.type === 'sell');
    expect(sold).toMatchObject({ type: 'sell', entityId: 99999 });
    expect(priv(ai).stats.planCancels).toBe(1);
    // plans at the limit: no new build is started
    const v3 = structuredClone(v);
    v3.rts!.plans = 1;
    const cmds = new ScriptedAi({ tauntChance: 0 }).decide(v3).commands;
    expect(cmds.filter((c) => c.type === 'build')).toEqual([]);
  });

  it('plays 600 s on the RTS duel with nothing rejected (trucks, plans, staging)', () => {
    const sim = new Simulation(rtsDuel(), 2);
    const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
    const tr = sim.world.rules.tickRate;
    const rejected: string[] = [];
    for (let i = 0; i < 600 * tr && sim.state.outcome === 'playing'; i++) {
      if (i > 0 && i % (10 * tr) === 0) for (const s of ['player', 'enemy'] as const) for (const c of ais[s].decide(buildAiView(sim, s)).commands) sim.enqueue(c);
      for (const e of sim.step()) if (e.type === 'commandRejected') rejected.push(`${e.command.side} ${e.command.type}: ${e.reason}`);
    }
    expect(rejected).toEqual([]);
    expect(ais.player.stats.trucks + ais.enemy.stats.trucks).toBeGreaterThan(0);
  }, 120_000);
});

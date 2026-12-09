import { describe, it, expect, vi } from 'vitest';
import rawWorld from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { canPlace } from '../src/core/grid';
import type { World } from '../src/core/schema';
import type { GameEvent } from '../src/core/types';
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
    expect(size).toBeLessThan(4096);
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
    expect(JSON.stringify(v).length).toBeLessThan(4096);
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
    const raw: unknown[] = [
      { type: 'build', side: 'player', defId: 'mg_nest', x: spot.x, y: spot.y },       // ok, side forced
      { type: 'build', defId: 'mg_nest', x: spot.x, y: spot.y },                       // same tile again
      { type: 'build', defId: 'mg_nest', x: 50, y: 17 },                                // road tile
      { type: 'build', defId: 'mg_nest', x: 5, y: 5 },                                  // player's zone
      { type: 'build', defId: 'missile_tower', x: v.spots.tower[1].x, y: v.spots.tower[1].y }, // locked
      { type: 'build', defId: 'hq', x: 40, y: 2 },
      { type: 'spawnUnit', unitId: 'tank', spawnId: 'p_main' },                         // player's spawn
      { type: 'spawnUnit', unitId: 'dragon', spawnId: 'e_main' },
      { type: 'sell', entityId: playerHq.id },
      { type: 'nuke' },
      'garbage',
      { type: 'setProduction', entityId: String(factory.id), ammoTypeId: 'he_shells' },  // ok, numeric string id
      { type: 'spawnUnit', unitId: 'infantry' },                                         // ok, default spawn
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
    expect(commands[2]).toEqual({ type: 'spawnUnit', side: 'enemy', unitId: 'infantry', spawnId: v.spawns[0] });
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

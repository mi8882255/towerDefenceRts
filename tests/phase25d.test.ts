/*
 * Phase 25d: text -> plan (src/ai/plan-llm.ts): prompt, reply parsing, validation / pick resolution, two-stage apply (no network: the transport is mocked).
 */
import { describe, it, expect } from 'vitest';
import huge from '../src/content/duel/02-huge.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { spawnUnit } from '../src/core/economy';
import type { Command } from '../src/core/types';
import { ctxOf } from './helpers/sim-helpers';
import {
  buildPlaces, buildPlanData, buildPlanMessages, compilePlan, mapCreated, parsePlanReply, planFromText, resolveUnitType, stage1, stage2, type PlanCtx,
} from '../src/ai/plan-llm';
import type { HttpTransport } from '../src/ai/transport';

function scenario() {
  const r = validateWorld(structuredClone(huge));
  if (!r.world) throw new Error(r.errors.join('\n'));
  const sim = new Simulation(r.world, 1);
  const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && e.defId === 'hq')!;
  const ids: Record<string, number[]> = {};
  const mk = (d: string, n: number, dx: number) => { ids[d] = []; for (let i = 0; i < n; i++) ids[d].push(spawnUnit(ctxOf(sim), 'player', d, { x: hq.x + dx + i * 0.5, y: hq.y + 6 + (i % 3) }).id); };
  mk('tank', 8, 4); mk('infantry', 5, 12); mk('supply_truck', 3, 8); mk('howitzer', 3, 20); mk('bomber', 1, 2);
  return { sim, ids, rules: r.world.rules };
}
const ctxFor = (sim: Simulation, selection: number[] = []): PlanCtx => ({ sim, side: 'player', selection });
const j = (x: unknown) => JSON.stringify(x);

describe('phase 25d: prompt', () => {
  it('lists the schema, units by type, selection, formations and places', () => {
    const { sim, ids } = scenario();
    const places = buildPlaces(sim, 'player');
    expect(places.map((p) => p.name)).toEqual(expect.arrayContaining(['my HQ', 'enemy HQ']));
    expect(places.some((p) => p.name.startsWith('ford'))).toBe(true);
    const msgs = buildPlanMessages(ctxFor(sim, ids.tank.slice(0, 2)), 'собери танки');
    expect(msgs[0].content).toContain('"op":"create"');
    expect(msgs[0].content).toContain('Example 1');
    const u = msgs[1].content;
    expect(u).toContain('tank: 8, free 8');
    expect(u).toContain('infantry: 5, free 5');
    expect(u).toContain('SELECTED (2): tank x2');
    expect(u).toContain('PLACES:');
    expect(u).toContain('ORDER: собери танки');
    expect(u).not.toMatch(/apiKey|Bearer/);
    expect(u.length).toBeLessThan(4000);
  });
  it('shows existing formations and marks units in formations as not free', () => {
    const { sim, ids } = scenario();
    sim.enqueue({ type: 'createFormation', side: 'player', name: 'Old', unitIds: ids.tank.slice(0, 3) });
    sim.step();
    const data = buildPlanData(ctxFor(sim));
    expect(data).toMatch(/"Old" id \d+: tank x3/);
    expect(data).toContain('tank: 8, free 5');
  });
});

describe('phase 25d: parser', () => {
  it('accepts fenced / think-wrapped / bare-array replies and rejects junk', () => {
    expect(parsePlanReply('```json\n{"commands":[{"op":"hold"}],"notes":"ok"}\n```').notes).toBe('ok');
    expect(parsePlanReply('<think>hmm {"a":1}</think>Sure: {"commands":[{"op":"disband","formation":"A"}]}').commands).toHaveLength(1);
    expect(parsePlanReply('[{"op":"disband","formation":"A"}]').commands).toHaveLength(1);
    expect(() => parsePlanReply('no json here')).toThrow(/no JSON/);
    expect(() => parsePlanReply('{"x":1}')).toThrow(/no commands/);
  });
});

describe('phase 25d: validation and picks', () => {
  it('resolves picks deterministically: nearest first, never reuses units, warns on shortage', () => {
    const { sim, ids, rules } = scenario();
    const raw = [
      { op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 3, near: [0, 0] } }, { pick: { type: 'Infantry', count: 2 } }, { pick: { type: 'howitzers', count: 9 } }] },
      { op: 'create', name: 'Bravo', units: [{ pick: { type: 'tank', count: 20, near: [0, 0] } }] },
    ];
    const a = compilePlan(raw, ctxFor(sim), rules);
    const b = compilePlan(raw, ctxFor(sim), rules);
    expect(j(a.steps)).toBe(j(b.steps));
    expect(a.dropped).toEqual([]);
    const [alpha, bravo] = a.steps;
    if (alpha.op !== 'create' || bravo.op !== 'create') throw new Error('shape');
    expect(alpha.unitIds.length).toBe(3 + 2 + 3);
    expect(alpha.warn).toMatch(/only 3 of 9 howitzer/);
    expect(new Set([...alpha.unitIds, ...bravo.unitIds]).size).toBe(alpha.unitIds.length + bravo.unitIds.length);
    expect(bravo.unitIds.length).toBe(5); // 8 tanks - 3
    expect(bravo.warn).toMatch(/only 5 of 20/);
    // nearest to (0,0) first: ids ascending by distance
    const tanks = ids.tank.map((id) => sim.state.entities[id]).sort((p, q) => (p.x ** 2 + p.y ** 2) - (q.x ** 2 + q.y ** 2) || p.id - q.id).slice(0, 3).map((e) => e.id);
    expect(alpha.unitIds.filter((id) => ids.tank.includes(id))).toEqual(tanks);
  });
  it('near "selected" and unselected-first: selected units are preferred', () => {
    const { sim, ids, rules } = scenario();
    const sel = [ids.tank[6], ids.tank[7]];
    const p = compilePlan([{ op: 'create', name: 'S', units: [{ pick: { type: 'tank', count: 2 } }] }], ctxFor(sim, sel), rules);
    const s = p.steps[0];
    if (s.op !== 'create') throw new Error('shape');
    expect(new Set(s.unitIds)).toEqual(new Set(sel));
  });
  it('skips units already in a formation, foreign ids, unknown types / places / refs, bad task shapes, duplicate names', () => {
    const { sim, ids, rules } = scenario();
    sim.enqueue({ type: 'createFormation', side: 'player', name: 'Old', unitIds: ids.tank });
    sim.step();
    const enemy = Object.values(sim.state.entities).find((e) => e.side === 'enemy' && e.kind === 'unit') ?? Object.values(sim.state.entities).find((e) => e.side === 'enemy')!;
    const p = compilePlan([
      { op: 'create', name: 'T', units: [{ pick: { type: 'tank', count: 2 } }] },                       // all tanks taken
      { op: 'create', name: 'X', units: [{ ids: [enemy.id, 999999] }] },                              // not ours
      { op: 'create', name: 'U', units: [{ pick: { type: 'dragon', count: 1 } }] },                   // unknown type
      { op: 'create', name: 'old', units: [{ pick: { type: 'infantry', count: 1 } }] },               // duplicate name (case-insens)
      { op: 'create', name: 'Ok', units: [{ pick: { type: 'infantry', count: 2 } }], task: { type: 'move', to: 'atlantis' } }, // bad place -> task dropped, formation kept
      { op: 'create', name: 'Far', units: [{ pick: { type: 'infantry', count: 1 } }], task: { type: 'move', to: [9999, 5] } },
      { op: 'task', formation: 'Nope', task: { type: 'hold' } },
      { op: 'task', formation: 'Old', task: { type: 'fly' } },
      { op: 'task', formation: 'Old', task: { type: 'escort', formation: 'Old' } },
      { op: 'trigger', when: { type: 'arrived', formation: 'Ghost' }, then: [{ formation: 'Old', task: { type: 'hold' } }] },
      { op: 'trigger', when: { type: 'time', at: 60 }, then: [] },
      { op: 'removeTrigger', id: 4242 },
      { op: 'sing' },
      'garbage',
    ], ctxFor(sim), rules);
    const names = p.steps.map((s) => (s.op === 'create' ? s.name : s.op));
    expect(names).toEqual(['Ok', 'Far']);
    const ok = p.steps[0];
    if (ok.op !== 'create') throw new Error('shape');
    expect(ok.task).toBeNull();
    expect(ok.warn).toMatch(/unknown place/);
    expect(p.dropped.length).toBe(12);
    expect(p.dropped.join('\n')).toMatch(/outside the map|no units/);
  });
  it('forward refs to plan-created formations, place names and time strings', () => {
    const { sim, rules } = scenario();
    const place = buildPlaces(sim, 'player').find((x) => x.name.startsWith('ford'))!;
    const p = compilePlan([
      { op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 2 } }], task: { type: 'move', to: place.name, attack: false, onArrival: 'clear', radius: 99 } },
      { op: 'create', name: 'Fire', units: [{ pick: { type: 'howitzer', count: 2 } }], task: { type: 'escort', formation: 'alpha' } },
      { op: 'trigger', name: 'go', when: { type: 'arrived', formation: 'Alpha' }, then: [{ formation: 'Fire', task: { type: 'support', formation: 'Alpha' } }] },
      { op: 'trigger', when: { type: 'time', at: '2:30' }, then: [{ formation: 'Alpha', task: { type: 'hold' } }] },
      { op: 'trigger', when: { type: 'losses', formation: 'Alpha', fraction: 30 }, then: [{ formation: 'Fire', task: { type: 'hold' } }] },
    ], ctxFor(sim), rules);
    expect(p.dropped).toEqual([]);
    const [a, f, t1, t2, t3] = p.steps;
    if (a.op !== 'create' || f.op !== 'create' || t1.op !== 'trigger' || t2.op !== 'trigger' || t3.op !== 'trigger') throw new Error('shape');
    expect(a.task).toEqual({ type: 'move', x: place.x, y: place.y, attack: false, onArrival: 'clear', radius: 30 });
    expect(f.task).toEqual({ type: 'escort', formationId: a.vid });
    expect(t1.when).toEqual({ type: 'arrived', formationId: a.vid, x: place.x, y: place.y }); // 25e: tied to Alpha's move goal in the plan
    expect(t2.when).toEqual({ type: 'time', at: 150 });
    expect(t3.when).toMatchObject({ type: 'losses', fraction: 0.3 });
  });
  it('resolveUnitType: ids, plurals and names', () => {
    const { sim } = scenario();
    expect(resolveUnitType('Tanks', sim)).toBe('tank');
    expect(resolveUnitType('supply truck', sim)).toBe('supply_truck');
    expect(resolveUnitType('Танк', sim, () => 'x')).toBeNull();
    expect(resolveUnitType('Танк', sim, (id) => (id === 'tank' ? 'Танк' : id))).toBe('tank');
  });
});

describe('phase 25d: apply (two stages) on a real simulation', () => {
  it('creates formations, then tasks and triggers with the new ids', () => {
    const { sim, ids, rules } = scenario();
    const plan = compilePlan([
      { op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 4 } }, { pick: { type: 'infantry', count: 2 } }], task: { type: 'move', to: [60, 150], attack: false, onArrival: 'entrench' } },
      { op: 'create', name: 'Fire', units: [{ pick: { type: 'howitzer', count: 3 } }], task: { type: 'escort', formation: 'Alpha' } },
      { op: 'create', name: 'Sup', units: [{ pick: { type: 'supply_truck', count: 2 } }], task: { type: 'supply', formation: 'Alpha' } },
      { op: 'trigger', name: 'Fire up', when: { type: 'contact', formation: 'Alpha' }, then: [{ formation: 'Fire', task: { type: 'support', formation: 'Alpha' } }] },
    ], ctxFor(sim), rules);
    expect(plan.dropped).toEqual([]);
    const all = new Set(plan.steps.map((_, i) => i));
    const before = new Set<number>();
    const c1 = stage1(plan.steps, all, 'player', sim.state);
    expect(c1.map((c) => c.type)).toEqual(['createFormation', 'createFormation', 'createFormation']);
    expect((c1[0] as Extract<Command, { type: 'createFormation' }>).task).toMatchObject({ type: 'move', attack: false });
    expect((c1[1] as Extract<Command, { type: 'createFormation' }>).task).toBeUndefined(); // needs Alpha's id
    for (const c of c1) sim.enqueue(c);
    sim.step();
    const { map, missing } = mapCreated(plan.steps, all, before, sim.state, 'player');
    expect(missing).toEqual([]);
    const { commands, skipped } = stage2(plan.steps, all, 'player', map);
    expect(skipped).toEqual([]);
    expect(commands.map((c) => c.type)).toEqual(['setFormationTask', 'setFormationTask', 'addTrigger']);
    for (const c of commands) sim.enqueue(c);
    sim.step();
    const fs = sim.state.formations!.player;
    const alpha = fs.find((f) => f.name === 'Alpha')!, fire = fs.find((f) => f.name === 'Fire')!, sup = fs.find((f) => f.name === 'Sup')!;
    expect(alpha.unitIds.length).toBe(6);
    expect(fire.task).toEqual({ type: 'escort', formationId: alpha.id });
    expect(sup.task).toEqual({ type: 'supply', formationId: alpha.id });
    const tr = sim.state.triggers!.player[0];
    expect(tr.when).toEqual({ type: 'contact', formationId: alpha.id });
    expect(tr.then).toEqual([{ formationId: fire.id, task: { type: 'support', formationId: alpha.id } }]);
    expect(ids.tank.filter((id) => sim.state.entities[id].formation === alpha.id).length).toBe(4);
  });
  it('unticked create: dependents are skipped, not sent with a wrong id', () => {
    const { sim, rules } = scenario();
    const plan = compilePlan([
      { op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 2 } }] },
      { op: 'create', name: 'Fire', units: [{ pick: { type: 'howitzer', count: 1 } }], task: { type: 'escort', formation: 'Alpha' } },
    ], ctxFor(sim), rules);
    const chosen = new Set([1]);
    const c1 = stage1(plan.steps, chosen, 'player', sim.state);
    for (const c of c1) sim.enqueue(c);
    sim.step();
    const { map } = mapCreated(plan.steps, chosen, new Set(), sim.state, 'player');
    const { commands, skipped } = stage2(plan.steps, chosen, 'player', map);
    expect(commands).toEqual([]);
    expect(skipped).toEqual(['Fire: task']);
  });
});

describe('phase 25d: request (mocked transport)', () => {
  it('sends the prompt with the settings key and returns a compiled plan; errors are readable', async () => {
    const { sim, rules } = scenario();
    const seen: { url: string; headers?: Record<string, string>; body?: string }[] = [];
    const reply = { commands: [{ op: 'create', name: 'Alpha', units: [{ pick: { type: 'tank', count: 2 } }] }], notes: 'hi' };
    const transport: HttpTransport = async (req) => { seen.push(req); return { ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${j(reply)}\n\`\`\`` } }] }) }; };
    const r = await planFromText('собери 2 танка', ctxFor(sim), rules, { settings: { endpoint: 'http://x:1', model: 'm', apiKey: 'k', timeoutMs: 5000 }, transport, extraBody: { reasoning_effort: 'none' } });
    expect(r.steps).toHaveLength(1);
    expect(r.notes).toBe('hi');
    expect(seen[0].url).toBe('http://x:1/v1/chat/completions');
    expect(seen[0].headers?.Authorization).toBe('Bearer k');
    const body = JSON.parse(seen[0].body!);
    expect(body.model).toBe('m');
    expect(body.reasoning_effort).toBe('none');
    expect(body.messages[1].content).toContain('ORDER: собери 2 танка');
    const bad: HttpTransport = async () => ({ ok: false, status: 500, body: 'boom' });
    await expect(planFromText('x', ctxFor(sim), rules, { settings: { endpoint: 'http://x:1', model: 'm', apiKey: '', timeoutMs: 5000 }, transport: bad })).rejects.toThrow(/HTTP 500/);
    const junk: HttpTransport = async () => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: 'sorry' } }] }) });
    await expect(planFromText('x', ctxFor(sim), rules, { settings: { endpoint: 'http://x:1', model: 'm', apiKey: '', timeoutMs: 5000 }, transport: junk })).rejects.toThrow(/no JSON/);
  });
});

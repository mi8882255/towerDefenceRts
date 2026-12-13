/*
 * Phase 25c: tools + AI for formations (ARCHITECTURE.md "25c — решения"): tools/duel.ts accepts the six formation commands and
 * prints FORMATIONS / TRIGGERS; ScriptedAi({ formations: true }) runs committed assault groups as formations, off = no formation commands.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import huge from '../src/content/duel/02-huge.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import type { Command } from '../src/core/types';
import { buildAiView } from '../src/ai/view';
import { ScriptedAi } from '../src/ai/scripted';
import { spawnUnit } from '../src/core/economy';
import { holdHere } from '../src/core/orders';
import { ctxOf } from './helpers/sim-helpers';

const world = () => { const r = validateWorld(structuredClone(huge)); if (!r.world) throw new Error(r.errors.join('\n')); return r.world; };
const FORM_TYPES = new Set(['createFormation', 'editFormation', 'disbandFormation', 'setFormationTask', 'addTrigger', 'removeTrigger']);
const isForm = (c: Command) => FORM_TYPES.has(c.type);

describe('phase 25c: tools/duel.ts', () => {
  it('accepts formation commands and prints FORMATIONS / TRIGGERS', () => {
    const dir = mkdtempSync(join(tmpdir(), 'duel25c-'));
    const duel = (...a: string[]) => execFileSync('npx', ['tsx', 'tools/duel.ts', ...a], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 1 << 26 });
    duel('init', 'src/content/duel/02-huge.json', '--side', 'player', '--seed', '1', '--out', dir, '--selfplay');
    duel('step', dir, '--sec', '40', '--cmds', JSON.stringify([{ type: 'spawnUnit', unitId: 'infantry', fromId: 7 }, { type: 'spawnUnit', unitId: 'infantry', fromId: 7 }]));
    const view = JSON.parse(duel('view', dir)) as { mine: { army: { id: number }[] }; forms?: unknown };
    expect(view.forms).toBeTruthy();
    const ids = view.mine.army.slice(0, 3).map((a) => a.id);
    expect(ids.length).toBeGreaterThan(1);
    const out1 = duel('step', dir, '--sec', '2', '--cmds', JSON.stringify([
      { type: 'createFormation', name: 'Alpha', unitIds: ids, task: { type: 'move', x: 60, y: 60, attack: false, onArrival: 'entrench' } },
      { type: 'createFormation', name: 'Bravo', unitIds: [999999] },
      { type: 'setFormationTask', formationId: 12345, task: { type: 'hold' } },
    ]));
    expect(out1).toMatch(/FORMATIONS\(1\): Alpha#(\d+) \[\d+: .*\] \w+ task move 60,60 avoid then entrench/);
    expect(out1).toContain('(duel) no unitIds mine/alive');
    expect(out1).toContain('(duel) formationId 12345 is not mine');
    const fid = Number(/Alpha#(\d+)/.exec(out1)![1]);
    const out2 = duel('step', dir, '--sec', '2', '--cmds', JSON.stringify([
      { type: 'createFormation', name: 'Arty', unitIds: [] },
      { type: 'addTrigger', trigger: { name: 'go', when: { type: 'arrived', formationId: fid }, then: [{ formationId: fid, task: { type: 'hold' } }] } },
    ]));
    expect(out2).toMatch(/TRIGGERS\(1\): T\d+ "go" when Alpha#\d+ arrived at 60,60 -> Alpha#\d+: hold \[waiting\]/);
    // the other side has none: no section (status --as enemy)
    expect(duel('status', dir, '--as', 'enemy')).not.toContain('FORMATIONS');
    expect(duel('status', dir)).toContain('FORMATIONS(1)');
    expect(readFileSync(join(dir, 'world.json'), 'utf8')).toContain('"formations":{"enabled":true');
  }, 180000);
});

describe('phase 25c: ScriptedAi formations option', () => {
  const setup = (on: boolean) => {
    const sim = new Simulation(world());
    const hq = Object.values(sim.state.entities).find((e) => e.side === 'player' && sim.defs.buildings.get(e.defId)?.kind === 'hq')!;
    ['tank', 'tank', 'apc', 'tank', 'apc'].forEach((d, i) => holdHere(spawnUnit(ctxOf(sim), 'player', d, { x: hq.x + 4 + i, y: hq.y + 4 }), true));
    const ai = new ScriptedAi({ tauntChance: 0, random: () => 0, formations: on });
    const v = buildAiView(sim, 'player');
    const ids = (v.mine.army ?? []).map((a) => a.id);
    (ai as unknown as { waves: unknown[] }).waves = [{ ids: new Set(ids), n0: ids.length, lane: null, wps: [], wp: 0, at: 0, committed: true }];
    return { sim, ai, v, ids };
  };
  type Priv = { formStep: (v: unknown, cmds: Command[], full: () => boolean, ud: Map<string, unknown>, by: Map<number, unknown>, aa: Map<string, string>) => void };

  it('on: a committed wave becomes an Assault formation (move + clear on the opponent HQ), once', () => {
    const { sim, ai, v, ids } = setup(true);
    expect(v.forms?.max).toBeGreaterThan(0);
    const step = (view: typeof v): Command[] => {
      const cmds: Command[] = [];
      (ai as unknown as Priv).formStep(view, cmds, () => false, new Map(view.units.map((u) => [u.id, u])), new Map((view.mine.army ?? []).map((a) => [a.id, a])), new Map());
      return cmds;
    };
    const c1 = step(v);
    const mk = c1.find((c) => c.type === 'createFormation');
    expect(mk).toMatchObject({ name: 'Assault 1', task: { type: 'move', attack: true, onArrival: 'clear' } });
    for (const c of c1) sim.enqueue(c);
    sim.step();
    const f = sim.state.formations!.player.find((x) => x.name === 'Assault 1')!;
    expect(f.unitIds.length).toBeGreaterThan(1);
    expect(f.unitIds.length).toBeLessThanOrEqual(ids.length);
    const v2 = buildAiView(sim, 'player');
    expect(v2.forms!.list.map((x) => x.name)).toContain('Assault 1');
    expect(step(v2).filter((c) => c.type === 'createFormation' && c.name === 'Assault 1')).toEqual([]); // not again
    // the wave is gone: its formations are disbanded
    (ai as unknown as { waves: unknown[] }).waves = [];
    expect(step(v2).some((c) => c.type === 'disbandFormation' && c.formationId === f.id)).toBe(true);
  });

  it('off: decide() issues no formation commands (also with a committed wave); the view lists none of them', () => {
    const { ai, v } = setup(false);
    const d = ai.decide({ ...v, time: 400 });
    expect(d.commands.filter(isForm)).toEqual([]);
    expect(ai.formsMade).toBe(0);
  });

  it('on: decide() with a committed wave creates the formation', () => {
    const { ai, v } = setup(true);
    const d = ai.decide({ ...v, time: 400 });
    expect(d.commands.some((c) => c.type === 'createFormation' && c.name === 'Assault 1')).toBe(true);
    expect(ai.formsMade).toBe(1);
  });
});

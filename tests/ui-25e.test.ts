import { beforeAll, describe, expect, it } from 'vitest';
import { setLang } from '../src/i18n';
import { UI25_DICT } from '../src/i18n/dict-ui25';
import {
  addMembersCommand, conditionText, formationOverlay, joinCommand, moveGoalOf, nameTooLong, newTaskDraft, newTriggerDraft, removeMembersCommand,
  taskFromDraft, taskSummary, triggerFromDraft, visibleTriggers,
} from '../src/ui/ui25';

const F = (id: number, name: string, unitIds: number[], task: any = null): any => ({ id, name, unitIds, task, status: 'idle' });
const unit = (id: number, x = 0, y = 0): any => ({ id, kind: 'unit', side: 'player', hp: 10, x, y });
const rules: any = { formations: { enabled: true } };
const state = (): any => ({
  time: 0, entities: { 1: unit(1), 2: unit(2, 4, 4), 3: unit(3, 8, 8) },
  formations: { player: [F(10, 'Alpha', [1], { type: 'move', x: 30, y: 20, attack: true, onArrival: 'hold' }), F(11, 'Bravo', [2], { type: 'bombard', x: 5, y: 6 })], enemy: [] },
  triggers: { player: [], enemy: [] },
});
const nm = (id: number) => (id === 10 ? 'Alpha' : `#${id}`);
beforeAll(() => setLang('en'));

describe('25e tasks', () => {
  it('bombard and support followDist: summary + draft', () => {
    expect(taskSummary({ type: 'bombard', x: 5.4, y: 6 }, nm)).toBe('Bombard 5,6');
    expect(taskSummary({ type: 'support', formationId: 10, followDist: 12 }, nm)).toBe('Support Alpha · 12 tiles behind');
    const ctx = { formations: state().formations.player, width: 50, height: 50 };
    const b = newTaskDraft('bombard');
    expect(taskFromDraft(b, ctx)).toEqual({ ok: false, err: 'fm25.err.noPoint' });
    b.x = 5; b.y = 6;
    expect(taskFromDraft(b, ctx)).toEqual({ ok: true, value: { type: 'bombard', x: 5, y: 6 } });
    b.x = 99;
    expect(taskFromDraft(b, ctx)).toEqual({ ok: false, err: 'fm25.err.outside' });
    const s = { ...newTaskDraft('support'), formationId: 10, followDist: 8 };
    expect(taskFromDraft(s, ctx)).toEqual({ ok: true, value: { type: 'support', formationId: 10, followDist: 8 } });
    expect(taskFromDraft({ ...s, followDist: undefined }, ctx)).toEqual({ ok: true, value: { type: 'support', formationId: 10 } });
    expect(taskFromDraft({ ...s, followDist: 500 }, ctx)).toEqual({ ok: false, err: 'fm25.err.follow' });
  });
});

describe('25e conditions', () => {
  it('texts', () => {
    expect(conditionText({ type: 'arrived', formationId: 10 }, nm)).toBe('Alpha arrived');
    expect(conditionText({ type: 'arrived', formationId: 10, x: 30, y: 20, minFraction: 0.8 }, nm)).toBe('Alpha arrived at (30,20) (≥ 80% of members)');
    expect(conditionText({ type: 'ready', formationId: 10, fraction: 0.7 }, nm)).toContain('ready');
    expect(conditionText({ type: 'supplyLow', formationId: 10, fraction: 0.3 }, nm)).toBe('Alpha supplies < 30%');
  });
  it('arrived auto-fills the move goal; ready / supplyLow fraction', () => {
    const st = state();
    const d = { ...newTriggerDraft(), cond: 'arrived' as const, formationId: 10, minPercent: 80, then: [{ formationId: 11, task: { ...newTaskDraft('hold') } }] };
    const r: any = triggerFromDraft('player', d, st, rules);
    expect(r.value.trigger.when).toEqual({ type: 'arrived', formationId: 10, x: 30, y: 20, minFraction: 0.8 });
    const noGoal: any = triggerFromDraft('player', { ...d, formationId: 11, minPercent: 0 }, st, rules);
    expect(noGoal.value.trigger.when).toEqual({ type: 'arrived', formationId: 11 });
    expect(triggerFromDraft('player', { ...d, minPercent: 200 }, st, rules)).toEqual({ ok: false, err: 'fm25.err.percent' });
    const rd: any = triggerFromDraft('player', { ...d, cond: 'ready', fracPct: 70 }, st, rules);
    expect(rd.value.trigger.when).toEqual({ type: 'ready', formationId: 10, fraction: 0.7 });
    const sl: any = triggerFromDraft('player', { ...d, cond: 'supplyLow', fracPct: 25 }, st, rules);
    expect(sl.value.trigger.when).toEqual({ type: 'supplyLow', formationId: 10, fraction: 0.25 });
    expect(triggerFromDraft('player', { ...d, cond: 'ready', fracPct: 0 }, st, rules)).toEqual({ ok: false, err: 'fm25.err.percent' });
  });
  it('moveGoalOf', () => {
    const l = state().formations.player;
    expect(moveGoalOf(l, 10)).toEqual({ x: 30, y: 20 });
    expect(moveGoalOf(l, 11)).toBeNull();
    expect(moveGoalOf(l, undefined)).toBeNull();
  });
});

describe('25e members / join / list', () => {
  it('addIds / removeIds', () => {
    const st = state(), f = st.formations.player[0];
    expect(addMembersCommand('player', f, [1, 2, 3, 99], st)).toEqual({ ok: true, value: { type: 'editFormation', side: 'player', formationId: 10, addIds: [2, 3] } });
    expect(addMembersCommand('player', f, [1], st)).toEqual({ ok: false, err: 'fm25.err.noUnits' });
    expect(removeMembersCommand('player', f, [1, 2])).toEqual({ ok: true, value: { type: 'editFormation', side: 'player', formationId: 10, removeIds: [1] } });
    expect(removeMembersCommand('player', f, [2])).toEqual({ ok: false, err: 'fm25.err.noMembersSel' });
  });
  it('setJoinFormation', () => {
    expect(joinCommand('player', 7, 10)).toEqual({ type: 'setJoinFormation', side: 'player', buildingId: 7, formationId: 10 });
    expect((joinCommand('player', 7, null) as any).formationId).toBeNull();
  });
  it('fired triggers hidden by default', () => {
    const l: any[] = [{ id: 1 }, { id: 2, firedAt: 5 }];
    expect(visibleTriggers(l, false).map((x) => x.id)).toEqual([1]);
    expect(visibleTriggers(l, true).map((x) => x.id)).toEqual([1, 2]);
  });
  it('name warning', () => {
    expect(nameTooLong('a'.repeat(24))).toBe(false);
    expect(nameTooLong(`  ${'a'.repeat(25)} `)).toBe(true);
  });
});

describe('25e overlay', () => {
  it('bombard marker and arrived goal', () => {
    const st = state();
    st.triggers.player = [{ id: 1, when: { type: 'arrived', formationId: 10, x: 30, y: 20 }, then: [{ formationId: 11, task: { type: 'hold' } }] },
      { id: 2, firedAt: 3, when: { type: 'arrived', formationId: 10, x: 1, y: 1 }, then: [] }];
    const ov = formationOverlay(st, 'player', new Set())!;
    expect(ov.marks.find((m) => m.id === 11)!.goal).toMatchObject({ x: 5, y: 6, bombard: true });
    expect(ov.triggerGoals).toEqual([{ x: 30, y: 20 }]);
    expect(ov.links.some((l) => l.kind === 'trigger')).toBe(true);
  });
});

describe('25e dict parity', () => {
  it('en / ru / uk have the same keys and placeholders', () => {
    const keys = (l: 'en' | 'ru' | 'uk') => Object.keys(UI25_DICT[l]).sort();
    expect(keys('ru')).toEqual(keys('en'));
    expect(keys('uk')).toEqual(keys('en'));
    for (const k of Object.keys(UI25_DICT.en)) {
      const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
      expect(ph(UI25_DICT.ru[k]), k).toBe(ph(UI25_DICT.en[k]));
      expect(ph(UI25_DICT.uk[k]), k).toBe(ph(UI25_DICT.en[k]));
    }
    for (const k of ['fm25.task.bombard', 'fm25.cond.ready', 'fm25.join', 'fm25.showDone']) expect(UI25_DICT.en[k]).toBeTruthy();
  });
});

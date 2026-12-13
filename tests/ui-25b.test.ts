import { beforeAll, describe, expect, it } from 'vitest';
import { setLang } from '../src/i18n';
import { UI25_DICT } from '../src/i18n/dict-ui25';
import {
  conditionText, createCommand, defaultName, eventToast, formationByIndex, formationOverlay, membersCommand, newTaskDraft, newTriggerDraft,
  parseClock, renameCommand, taskFromDraft, taskSummary, triggerFromDraft, triggerText, formationsOn,
} from '../src/ui/ui25';

const F = (id: number, name: string, unitIds: number[], task: any = null, status: any = 'idle'): any => ({ id, name, unitIds, task, status });
const unit = (id: number, x = 0, y = 0, side = 'player'): any => ({ id, kind: 'unit', side, hp: 10, x, y });
const rules: any = { formations: { enabled: true, maxFormations: 3, maxTriggers: 1 } };
const mk = (o: any = {}): any => ({
  time: 0, entities: { 1: unit(1, 0, 0), 2: unit(2, 10, 0), 3: unit(3, 0, 10, 'enemy') },
  formations: { player: [F(10, 'Alpha', [1]), F(11, 'Bravo', [2])], enemy: [] }, triggers: { player: [], enemy: [] }, ...o,
});
const nm = (id: number) => (id === 10 ? 'Alpha' : id === 11 ? 'Bravo' : `#${id}`);

beforeAll(() => setLang('en'));

describe('names', () => {
  it('default names skip used ones, localized, then numbered', () => {
    expect(defaultName([], 'en')).toBe('Alpha');
    expect(defaultName(['alpha', 'Bravo'], 'en')).toBe('Charlie');
    expect(defaultName([], 'ru')).toBe('Альфа');
    const all = Array.from({ length: 26 }, (_, i) => defaultName(Array.from({ length: i }, (_, j) => defaultName([], 'en') && ''), 'en'));
    expect(all[0]).toBe('Alpha');
    const used: string[] = [];
    for (let i = 0; i < 27; i++) used.push(defaultName(used, 'en'));
    expect(used[26]).toBe('Group 27');
  });
  it('flag', () => { expect([formationsOn(rules), formationsOn({ formations: { enabled: false } } as any), formationsOn(undefined)]).toEqual([true, false, false]); });
});

describe('texts', () => {
  it('task summaries', () => {
    expect(taskSummary(null, nm)).toBe('No task');
    expect(taskSummary({ type: 'move', x: 40.4, y: 12, attack: true, onArrival: 'entrench' }, nm)).toBe('Move to 40,12 · attack · then entrench');
    expect(taskSummary({ type: 'move', x: 1, y: 2, attack: false, onArrival: 'clear', radius: 8 }, nm)).toBe('Move to 1,2 · avoid contact · then clear area · radius 8');
    expect(taskSummary({ type: 'escort', formationId: 10 }, nm)).toBe('Escort Alpha');
    expect(taskSummary({ type: 'support', formationId: 99 }, nm)).toBe('Support #99');
    expect(taskSummary({ type: 'hold' }, nm)).toBe('Hold position');
  });
  it('conditions and triggers', () => {
    expect(conditionText({ type: 'arrived', formationId: 10 }, nm)).toBe('Alpha arrived');
    expect(conditionText({ type: 'losses', formationId: 11, fraction: 0.35 }, nm)).toBe('Bravo lost ≥ 35%');
    expect(conditionText({ type: 'time', at: 605 }, nm)).toBe('time ≥ 10:05');
    expect(conditionText({ type: 'enemyNear', x: 5.2, y: 6, radius: 9 }, nm)).toBe('enemy near 5,6 (r 9)');
    const tr: any = { id: 1, when: { type: 'contact', formationId: 10 }, then: [{ formationId: 11, task: { type: 'escort', formationId: 10 } }] };
    expect(triggerText(tr, nm)).toBe('When Alpha in contact → Bravo: Escort Alpha');
  });
  it('clock parsing', () => {
    expect([parseClock('5:00'), parseClock('1:02:03'), parseClock('90'), parseClock('5:75'), parseClock('x'), parseClock('')]).toEqual([300, 3723, 90, null, null, null]);
  });
});

describe('commands from input', () => {
  const st = mk();
  it('createFormation validates name, units, limits, duplicates', () => {
    expect(createCommand('player', ' Delta ', [1, 3, 99], st, { formations: { maxFormations: 5 } } as any)).toEqual({ ok: true, value: { type: 'createFormation', side: 'player', name: 'Delta', unitIds: [1] } });
    expect(createCommand('player', '  ', [1], st, rules)).toMatchObject({ ok: false, err: 'fm25.err.noName' });
    expect(createCommand('player', 'X', [3], st, rules)).toMatchObject({ ok: false, err: 'fm25.err.noUnits' });
    expect(createCommand('player', 'alpha', [1], st, rules)).toMatchObject({ ok: false, err: 'fm25.err.dupName' });
    expect(createCommand('player', 'Z'.repeat(40), [1], mk({ formations: { player: [F(10, 'a', [])], enemy: [] } }), rules)).toMatchObject({ ok: true, value: { name: 'Z'.repeat(24) } });
    expect(createCommand('player', 'N', [1], mk({ formations: { player: [F(10, 'a', []), F(11, 'b', []), F(12, 'c', [])], enemy: [] } }), rules)).toMatchObject({ err: 'fm25.err.maxFormations' });
  });
  it('rename and members', () => {
    const f = st.formations.player[0];
    expect(renameCommand('player', f, 'Bravo', st)).toMatchObject({ ok: false, err: 'fm25.err.dupName' });
    expect(renameCommand('player', f, 'Alpha 2', st)).toEqual({ ok: true, value: { type: 'editFormation', side: 'player', formationId: 10, name: 'Alpha 2' } });
    expect(membersCommand('player', f, [2], st)).toEqual({ ok: true, value: { type: 'editFormation', side: 'player', formationId: 10, unitIds: [2] } });
    expect(membersCommand('player', f, [], st)).toMatchObject({ ok: false });
  });
  it('task drafts', () => {
    const ctx = { formations: st.formations.player, self: 10, width: 100, height: 100 };
    expect(taskFromDraft(newTaskDraft('move'), ctx)).toMatchObject({ ok: false, err: 'fm25.err.noPoint' });
    expect(taskFromDraft({ ...newTaskDraft('move'), x: 500, y: 1 }, ctx)).toMatchObject({ err: 'fm25.err.outside' });
    expect(taskFromDraft({ ...newTaskDraft('move'), x: 5, y: 6, attack: false, onArrival: 'entrench' }, ctx)).toEqual({ ok: true, value: { type: 'move', x: 5, y: 6, attack: false, onArrival: 'entrench' } });
    expect(taskFromDraft({ ...newTaskDraft('move'), x: 5, y: 6, onArrival: 'clear', radius: 12 }, ctx)).toMatchObject({ value: { radius: 12 } });
    expect(taskFromDraft({ ...newTaskDraft('move'), x: 5, y: 6, onArrival: 'clear', radius: 0 }, ctx)).toMatchObject({ err: 'fm25.err.radius' });
    expect(taskFromDraft({ ...newTaskDraft('escort'), formationId: 10 }, ctx)).toMatchObject({ err: 'fm25.err.self' });
    expect(taskFromDraft({ ...newTaskDraft('escort'), formationId: 11 }, ctx)).toEqual({ ok: true, value: { type: 'escort', formationId: 11 } });
    expect(taskFromDraft(newTaskDraft('supply'), ctx)).toMatchObject({ err: 'fm25.err.noTarget' });
    expect(taskFromDraft(newTaskDraft('none'), ctx)).toEqual({ ok: true, value: null });
    expect(taskFromDraft(newTaskDraft('hold'), ctx)).toEqual({ ok: true, value: { type: 'hold' } });
  });
  it('trigger drafts', () => {
    const d = newTriggerDraft();
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.noCondFormation' });
    d.formationId = 10;
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.noThenFormation' });
    d.then = [{ formationId: 11, task: { ...newTaskDraft('escort'), formationId: 10 } }];
    d.name = ' go ';
    expect(triggerFromDraft('player', d, st, rules)).toEqual({ ok: true, value: { type: 'addTrigger', side: 'player', trigger: { name: 'go', when: { type: 'arrived', formationId: 10 }, then: [{ formationId: 11, task: { type: 'escort', formationId: 10 } }] } } });
    d.cond = 'losses'; d.percent = 30; d.name = '';
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ value: { trigger: { when: { type: 'losses', fraction: 0.3 } } } });
    d.percent = 0;
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.percent' });
    d.cond = 'time'; d.time = '2:30';
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ value: { trigger: { when: { type: 'time', at: 150 } } } });
    d.time = 'soon';
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.time' });
    d.cond = 'enemyNear';
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.noPoint' });
    d.x = 4; d.y = 5;
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ value: { trigger: { when: { type: 'enemyNear', x: 4, y: 5, radius: 10 } } } });
    d.then = [];
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.noThen' });
    d.then = [{ formationId: 11, task: newTaskDraft('none') }];
    expect(triggerFromDraft('player', d, st, rules)).toMatchObject({ err: 'fm25.err.noTask' });
    const full = mk({ triggers: { player: [{ id: 5 }], enemy: [] } });
    expect(triggerFromDraft('player', d, full, rules)).toMatchObject({ err: 'fm25.err.maxTriggers' });
  });
});

describe('overlay', () => {
  it('centroids, goal, links, pending trigger hints', () => {
    const st = mk({
      formations: { player: [F(10, 'Alpha', [1, 2], { type: 'move', x: 50, y: 5, attack: true, onArrival: 'clear', radius: 6 }), F(11, 'Bravo', [2], { type: 'escort', formationId: 10 }), F(12, 'Gone', [77])], enemy: [] },
      triggers: { player: [{ id: 1, when: { type: 'arrived', formationId: 10 }, then: [{ formationId: 11, task: { type: 'hold' } }] }, { id: 2, firedAt: 3, when: { type: 'contact', formationId: 10 }, then: [{ formationId: 11, task: { type: 'hold' } }] }, { id: 3, when: { type: 'enemyNear', x: 9, y: 9, radius: 4 }, then: [{ formationId: 10, task: { type: 'hold' } }] }], enemy: [] },
    });
    const ov = formationOverlay(st, 'player', new Set([1, 2]))!;
    expect(ov.marks.map((m) => m.name)).toEqual(['Alpha', 'Bravo']);
    expect(ov.marks[0]).toMatchObject({ x: 5, y: 0, count: 2, selected: true, goal: { x: 50, y: 5, radius: 6 } });
    expect(ov.marks[1].selected).toBe(true);
    expect(ov.links.map((l) => l.kind)).toEqual(['escort', 'trigger', 'trigger']);
    expect(ov.circles).toEqual([{ x: 9, y: 9, radius: 4 }]);
    expect(formationOverlay(st, null, new Set())).toBeNull();
    expect(formationOverlay(mk({ formations: undefined }), 'player', new Set())).toBeNull();
  });
  it('hotkey index', () => {
    const l = [F(1, 'a', []), F(2, 'b', [])];
    expect([formationByIndex(l, 2)?.id, formationByIndex(l, 3)]).toEqual([2, null]);
  });
});

describe('toasts', () => {
  const st = mk({ triggers: { player: [{ id: 1, name: 'Push', when: { type: 'time', at: 5 }, then: [] }], enemy: [] } });
  it('trigger fired uses name', () => {
    expect(eventToast({ type: 'triggerFired', side: 'player', triggerId: 1 }, 'player', st, new Map(), 0)).toMatchObject({ key: 'fm25.toast.trigger', params: { name: 'Push' } });
    expect(eventToast({ type: 'triggerFired', side: 'enemy', triggerId: 1 }, 'player', st, new Map(), 0)).toBeNull();
    expect(eventToast({ type: 'triggerFired', side: 'player', triggerId: 1 }, null, st, new Map(), 0)).toBeNull();
  });
  it('status toasts are limited to arrived / engaged and throttled', () => {
    const last = new Map<string, number>();
    const ev: any = { type: 'formationStatus', side: 'player', formationId: 10, status: 'engaged' };
    expect(eventToast(ev, 'player', st, last, 1000)).toMatchObject({ key: 'fm25.toast.engaged', params: { f: 'Alpha' }, kind: 'warn' });
    expect(eventToast(ev, 'player', st, last, 2000)).toBeNull();
    expect(eventToast(ev, 'player', st, last, 10000)).not.toBeNull();
    expect(eventToast({ ...ev, status: 'moving' }, 'player', st, last, 99999)).toBeNull();
    expect(eventToast({ ...ev, status: 'arrived' }, 'player', st, last, 2000)).toMatchObject({ key: 'fm25.toast.arrived', kind: 'good' });
  });
});

describe('dictionary', () => {
  it('ru / uk cover every en key', () => {
    const en = Object.keys(UI25_DICT.en).sort();
    expect(Object.keys(UI25_DICT.ru).sort()).toEqual(en);
    expect(Object.keys(UI25_DICT.uk).sort()).toEqual(en);
  });
});

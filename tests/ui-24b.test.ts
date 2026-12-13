import { describe, expect, it } from 'vitest';
import {
  budgetLeft, clock, endView, limitOn, pauseView, planningOn, scoreOn, scoreSummary, showSummary, timeLeft, verdictKey, verdictOf,
} from '../src/ui/ui24';
import {
  makeSave, parseSave, parseSaveText, resumePause, sanitizeLaunch, sanitizePending, sanitizeSetupResume, sanitizeState,
} from '../src/ui/save24';
import { UI24_DICT } from '../src/i18n/dict-ui24';
import { getDefaultWorld } from '../src/ui/sim-factory';
import { Simulation } from '../src/core/sim';

const rules = (o: any = {}): any => ({ planning: { enabled: false, budget: 600, requestSeconds: 300 }, limit: { time: 0, onTime: 'score' }, ...o });
const on = rules({ planning: { enabled: true, budget: 600, requestSeconds: 300 } });
const st = (o: any = {}): any => ({ tick: 0, time: 0, outcome: 'playing', entities: {}, ...o });

describe('flags and clocks', () => {
  it('rule flags', () => {
    expect([planningOn(rules()), planningOn(on), limitOn(rules()), limitOn(rules({ limit: { time: 7200, onTime: 'score' } }))]).toEqual([false, true, false, true]);
    expect(scoreOn(rules())).toBe(false);
    expect(scoreOn(rules(), st({ score: {} }))).toBe(true);
    expect(scoreOn(on)).toBe(true);
  });
  it('clock formats m:ss and h:mm:ss, clamps', () => {
    expect([clock(0), clock(65), clock(599.9), clock(3600), clock(7325), clock(-5), clock(NaN)]).toEqual(['0:00', '1:05', '9:59', '1:00:00', '2:02:05', '0:00', '0:00']);
  });
  it('budget and time left', () => {
    expect(budgetLeft(st(), on, 'player')).toBe(600);
    expect(budgetLeft(st({ pauseBudget: { player: 12.5, enemy: 0 } }), on, 'player')).toBe(12.5);
    expect(budgetLeft(st({ pauseBudget: { player: -3, enemy: 0 } }), on, 'player')).toBe(0);
    expect(timeLeft(st({ time: 100 }), rules())).toBeNull();
    expect(timeLeft(st({ time: 100 }), rules({ limit: { time: 7200, onTime: 'score' } }))).toBe(7100);
    expect(timeLeft(st({ time: 8000 }), rules({ limit: { time: 7200, onTime: 'score' } }))).toBe(0);
  });
});

describe('pauseView', () => {
  it('no pause: start needs budget, ask / incoming / waiting from pauseRequest', () => {
    expect(pauseView(st(), on, 'player')).toMatchObject({ active: false, canStart: true, canAsk: true, incoming: null, waiting: null });
    expect(pauseView(st({ pauseBudget: { player: 0, enemy: 5 } }), on, 'player').canStart).toBe(false);
    expect(pauseView(st({ pauseRequest: 'enemy' }), on, 'player')).toMatchObject({ incoming: 'pause', canAsk: false });
    expect(pauseView(st({ pauseRequest: 'player' }), on, 'player')).toMatchObject({ waiting: 'pause', canAsk: false });
    expect(pauseView(st(), rules(), 'player')).toMatchObject({ canStart: false, canAsk: false });
    expect(pauseView(st(), on, null)).toMatchObject({ canStart: false, canAsk: false });
  });
  it('budget pause: ready / unready by side', () => {
    const s = st({ pause: { kind: 'budget', by: 'player', ready: { player: false, enemy: true } } });
    expect(pauseView(s, on, 'player')).toMatchObject({ active: true, kind: 'budget', canReady: true, canUnready: false, otherReady: true, canStart: false });
    expect(pauseView(s, on, 'enemy')).toMatchObject({ canReady: false, canUnready: true, mineReady: true });
  });
  it('request pause: extension ask / incoming / waiting, countdown', () => {
    const base = { kind: 'request', by: 'player', ready: { player: false, enemy: false }, left: 120 };
    expect(pauseView(st({ pause: base }), on, 'enemy')).toMatchObject({ canExtend: true, left: 120 });
    expect(pauseView(st({ pause: { ...base, extendBy: 'player' } }), on, 'enemy')).toMatchObject({ incoming: 'extend', canExtend: false });
    expect(pauseView(st({ pause: { ...base, extendBy: 'player' } }), on, 'player')).toMatchObject({ waiting: 'extend', canExtend: false });
  });
});

describe('Enough / verdict / summary', () => {
  it('endView: shown while playing with score rules, tracks both asks', () => {
    expect(endView(st(), on, 'player')).toEqual({ show: true, mineAsked: false, otherAsked: false });
    expect(endView(st({ endRequest: ['enemy'] }), on, 'player')).toMatchObject({ mineAsked: false, otherAsked: true });
    expect(endView(st({ endRequest: ['player'] }), on, 'player').mineAsked).toBe(true);
    expect(endView(st(), rules(), 'player').show).toBe(false);
    expect(endView(st({ outcome: 'won' }), on, 'player').show).toBe(false);
    expect(endView(st(), on, null).show).toBe(false);
  });
  it('verdicts incl. draw and the by-score key', () => {
    expect([verdictOf('won', 'player'), verdictOf('won', 'enemy'), verdictOf('lost', 'player'), verdictOf('draw', 'enemy'), verdictOf('playing', 'player'), verdictOf('won', null)])
      .toEqual(['win', 'loss', 'loss', 'draw', null, 'win']);
    expect(verdictKey('draw', 'time')).toBe('end24.byScore.draw');
    expect(verdictKey('win', undefined)).toBe('end24.win');
  });
  it('summary shows for ended games that keep score or ended by time / agreement', () => {
    expect(showSummary({ outcome: 'playing', score: {} } as any)).toBe(false);
    expect(showSummary({ outcome: 'won', score: {} } as any)).toBe(true);
    expect(showSummary({ outcome: 'lost', endedBy: 'time' } as any)).toBe(true);
    expect(showSummary({ outcome: 'lost' } as any)).toBe(false);
  });
  it('scoreSummary: killed / lost from the tally, assets from living finished entities, half weight', () => {
    const defs: any = { units: new Map([['tank', { cost: 100 }]]), towers: new Map(), buildings: new Map(), upgrades: new Map() };
    const e = (id: number, o: any = {}): any => ({ id, kind: 'unit', defId: 'tank', side: 'player', hp: 5, buildRemaining: 0, upgrades: [], ...o });
    const state = st({
      score: { player: { killed: 300, lost: 50 }, enemy: { killed: 50, lost: 300 } },
      entities: { 1: e(1), 2: e(2), 3: e(3, { hp: 0 }), 4: e(4, { side: 'enemy' }) },
    });
    expect(scoreSummary(state, defs, 'player')).toEqual({ killed: 300, lost: 50, assets: 200, total: 400 });
    expect(scoreSummary(state, defs, 'enemy')).toEqual({ killed: 50, lost: 300, assets: 100, total: 100 });
  });
});

describe('saves and setups (untrusted input)', () => {
  const world = getDefaultWorld().world;
  const sim = new Simulation(world, 3);
  for (let i = 0; i < 5; i++) sim.step();
  const rec = () => JSON.parse(JSON.stringify(makeSave({ world, seed: 3, state: sim.state, pending: [{ type: 'pause', side: 'player', action: 'start' }], launch: { player: 'human', enemy: 'ai', waves: 'world' }, side: 'player' }, 1234)));

  it('round-trips a real state and world', () => {
    const r = parseSave(rec());
    expect(r.errors).toEqual([]);
    expect(r.save!.state.tick).toBe(5);
    expect(r.save!.pending).toHaveLength(1);
    expect(r.save!.launch).toMatchObject({ player: 'human', enemy: 'ai', fog: 'world', victory: 'world' });
    expect(r.save!.side).toBe('player');
    // loads into a simulation that goes on
    const sim2 = Simulation.fromState(r.save!.world, r.save!.state);
    expect(() => sim2.step()).not.toThrow();
  });
  it('rejects bad version / world / state', () => {
    expect(parseSave(null).save).toBeUndefined();
    expect(parseSave({ ...rec(), v: 99 }).save).toBeUndefined();
    expect(parseSave({ ...rec(), world: { nope: 1 } }).save).toBeUndefined();
    expect(parseSave({ ...rec(), state: { tick: 'x' } }).save).toBeUndefined();
    expect(parseSaveText('{bad').errors[0]).toMatch(/not JSON/);
    const finished = rec();
    finished.state.outcome = 'won';
    expect(parseSave(finished).save).toBeUndefined();
  });
  it('sanitizeState checks entities and drops __proto__ keys', () => {
    const good = JSON.parse(JSON.stringify(sim.state));
    expect(sanitizeState(good)).not.toBeNull();
    const bad = JSON.parse(JSON.stringify(sim.state));
    bad.entities[999] = { id: 999, defId: 5 };
    expect(sanitizeState(bad)).toBeNull();
    const poisoned = JSON.parse(JSON.stringify(sim.state).replace(/^\{/, '{"__proto__":{"x":1},'));
    expect(({} as any).x).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(sanitizeState(poisoned)!, '__proto__')).toBe(false);
  });
  it('sanitizePending keeps plain commands with a valid side, caps the count', () => {
    const many = Array.from({ length: 5000 }, () => ({ type: 'x', side: 'player' }));
    expect(sanitizePending([{ type: 'pause', side: 'enemy' }, { type: 5, side: 'player' }, { type: 'a', side: 'zzz' }, null, 'str'])).toHaveLength(1);
    expect(sanitizePending(many).length).toBe(2000);
    expect(sanitizePending('nope')).toEqual([]);
  });
  it('sanitizeLaunch defaults unknown values', () => {
    expect(sanitizeLaunch({ player: 'weird', enemy: 'remote', waves: 'x', fog: 'zz' })).toEqual({ player: 'human', enemy: 'remote', waves: 'world', fog: 'world', victory: 'world' });
    expect(sanitizeLaunch(7).enemy).toBe('ai');
  });
  it('sanitizeSetupResume: absent = null, valid = state + pending, junk = bad', () => {
    expect(sanitizeSetupResume({})).toBeNull();
    const ok = sanitizeSetupResume({ state: JSON.parse(JSON.stringify(sim.state)), pending: [{ type: 'pause', side: 'player', action: 'start' }] });
    expect(ok).not.toBe('bad');
    expect((ok as any).pending).toHaveLength(1);
    expect(sanitizeSetupResume({ state: 'x' })).toBe('bad');
  });
  it('resumePause starts both sides not ready and drops pending asks', () => {
    const s: any = { pauseRequest: 'player', endRequest: ['enemy'], pause: { kind: 'budget', ready: { player: true, enemy: true } } };
    resumePause(s);
    expect(s).toEqual({ pause: { kind: 'resume', ready: { player: false, enemy: false } } });
  });
});

describe('dictionary', () => {
  it('ru / uk cover every en key', () => {
    const en = Object.keys(UI24_DICT.en).sort();
    expect(Object.keys(UI24_DICT.ru).sort()).toEqual(en);
    expect(Object.keys(UI24_DICT.uk).sort()).toEqual(en);
  });
});

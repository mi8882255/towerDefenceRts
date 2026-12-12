import { describe, expect, it } from 'vitest';
import {
  attachLines, attachSplit, attachedAmong, canPrioritize, groupPriority, isAttachableTruck, linkCycle, linkInfo, linkLines,
  priorityOf, supplyFlags, supplySig, supplyTruckCount, validLinkTarget,
} from '../src/ui/ui23';
import { UI23_DICT } from '../src/i18n/dict-ui23';

const unit = (id: number, defId: string, o: any = {}): any => ({ id, kind: 'unit', defId, side: 'player', hp: 10, x: id, y: 0, buildRemaining: 0, ...o });
const bld = (id: number, defId: string, o: any = {}): any => ({ id, kind: 'building', defId, side: 'player', hp: 10, x: id, y: 0, buildRemaining: 0, ...o });
const defs: any = {
  units: new Map<string, any>([
    ['truck', { behavior: 'supply', bulkOnly: false }], ['heavy', { behavior: 'supply', bulkOnly: true }], ['tank', { behavior: 'assault' }],
  ]),
  buildings: new Map<string, any>([
    ['factory', { kind: 'factory', storage: 100, weapons: [] }], ['depot', { kind: 'depot', storage: 50, weapons: [] }],
    ['airfield', { kind: 'airfield', storage: 20, weapons: [] }], ['hq', { kind: 'hq', storage: 0, weapons: [] }], ['bunker', { kind: 'barracks', storage: 0, weapons: ['mg'] }],
  ]),
  towers: new Map<string, any>([['gun', { weapons: ['cannon'] }]]),
};
const mk = (...es: any[]): any => ({ entities: Object.fromEntries(es.map((e) => [e.id, e])) });

describe('attach', () => {
  it('splits selection into attachable trucks and units; heavy and loaded excluded', () => {
    const st = mk(unit(1, 'truck'), unit(2, 'heavy'), unit(3, 'tank'), unit(4, 'truck', { carrying: [] }), unit(5, 'tank', { side: 'enemy' }));
    expect(attachSplit(defs, st, 'player', [1, 2, 3, 4, 5])).toEqual({ trucks: [1], units: [3] });
    expect(isAttachableTruck(defs.units.get('heavy'))).toBe(false);
  });
  it('counts trucks attached to a group, lists attached among selection', () => {
    const st = mk(unit(1, 'truck', { attachedTo: [3, 4] }), unit(2, 'truck'), unit(3, 'tank'), unit(4, 'tank'));
    expect(supplyTruckCount(st, 'player', [3])).toBe(1);
    expect(supplyTruckCount(st, 'player', [])).toBe(0);
    expect(attachedAmong(st, 'player', [1, 2])).toEqual([1]);
  });
  it('lines go to the group centroid and never self-delivery', () => {
    const st = mk(unit(1, 'truck', { attachedTo: [3, 5], deliverToId: 1 }), unit(3, 'tank', { x: 0, y: 0 }), unit(5, 'tank', { x: 4, y: 2 }), unit(9, 'truck', { side: 'enemy', attachedTo: [3] }));
    expect(attachLines(st, 'player')).toEqual([{ fromId: 1, x: 2, y: 1, kind: 'attach' }]);
    expect(attachLines(st, null)).toEqual([]);
  });
});

describe('supply links', () => {
  it('valid targets: depot / airfield, own, finished, no self, no cycle', () => {
    const st = mk(bld(1, 'factory'), bld(2, 'depot'), bld(3, 'airfield'), bld(4, 'hq'), bld(5, 'depot', { buildRemaining: 3 }), bld(6, 'depot', { side: 'enemy' }), bld(7, 'factory'));
    const ok = (to: number) => validLinkTarget(defs, st, 'player', 1, st.entities[to]);
    expect([ok(2), ok(3), ok(4), ok(5), ok(6), ok(7), ok(1)]).toEqual([true, true, false, false, false, false, false]);
    st.entities[2].supplyLink = 1;
    expect(linkCycle(st, 1, 2)).toBe(true);
    expect(ok(2)).toBe(false);
  });
  it('info and arrows', () => {
    const st = mk(bld(1, 'factory', { supplyLink: 2 }), bld(2, 'depot', { supplyLink: 3 }), bld(3, 'depot'), bld(4, 'factory', { supplyLink: 3 }));
    expect(linkInfo(st, st.entities[3])).toEqual({ feeds: null, fedBy: [2, 4] });
    expect(linkInfo(st, st.entities[2]).feeds).toBe(3);
    expect(linkLines(st, 'player').map((l) => [l.fromId, l.toId])).toEqual([[1, 2], [2, 3], [4, 3]]);
  });
});

describe('priority and flags', () => {
  it('who can be prioritized', () => {
    const st = mk(unit(1, 'tank'), unit(2, 'truck'), bld(3, 'depot'), bld(4, 'hq'), bld(5, 'bunker'), unit(6, 'tank', { side: 'enemy' }));
    expect([1, 2, 3, 4, 5, 6].map((i) => canPrioritize(defs, st.entities[i], 'player'))).toEqual([true, false, true, false, true, false]);
  });
  it('group state and default', () => {
    const st = mk(unit(1, 'tank', { supplyPriority: 'high' }), unit(2, 'tank', { supplyPriority: 'high' }), unit(3, 'tank'));
    expect(priorityOf(st.entities[3])).toBe('normal');
    expect(groupPriority(st, [1, 2])).toBe('high');
    expect(groupPriority(st, [1, 3])).toBe('mixed');
    expect(supplySig(st, [1])).not.toBe(supplySig(st, [3]));
  });
  it('flags default off', () => {
    expect(supplyFlags(undefined)).toEqual({ attachments: false, supplyLinks: false, priorities: false });
    expect(supplyFlags({ attachments: true }).attachments).toBe(true);
  });
});

describe('dict', () => {
  it('en / ru / uk have the same keys', () => {
    const k = (l: 'en' | 'ru' | 'uk') => Object.keys(UI23_DICT[l]).sort();
    expect(k('ru')).toEqual(k('en'));
    expect(k('uk')).toEqual(k('en'));
  });
});

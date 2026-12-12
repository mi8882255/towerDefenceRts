import { describe, expect, it } from 'vitest';
import { activeAlert, foldAlert, ownAttackEvents, pendingOrder, selectedStockTypes, sortOptions, toggleStockType } from '../src/ui/ui22';
import { UI22_DICT } from '../src/i18n/dict-ui22';

const ev = (entityId: number, defId: string, side = 'player'): any => ({ type: 'structureAttacked', entityId, defId, side, x: entityId, y: 2 });
const isHq = (d: string) => d === 'hq';

describe('under attack alerts', () => {
  it('keeps only own structure events', () => {
    const r = ownAttackEvents([ev(1, 'hq'), ev(2, 'depot', 'enemy'), { type: 'tick' } as any], 'player', isHq);
    expect(r).toEqual([{ id: 1, defId: 'hq', x: 1, y: 2, hq: true }]);
  });
  it('announces the first, coalesces a burst, always announces the HQ', () => {
    const a = foldAlert(null, ownAttackEvents([ev(5, 'depot')], 'player', isHq), 10);
    expect(a.announce?.id).toBe(5);
    const b = foldAlert(a.alert, ownAttackEvents([ev(6, 'tower')], 'player', isHq), 11);
    expect(b.announce).toBeNull();
    expect(b.alert?.count).toBe(2);
    const c = foldAlert(b.alert, ownAttackEvents([ev(1, 'hq')], 'player', isHq), 12);
    expect(c.announce?.hq).toBe(true);
    const d = foldAlert(c.alert, ownAttackEvents([ev(7, 'tower')], 'player', isHq), 13);
    expect(d.alert?.hq).toBe(true);
    expect(d.announce).toBeNull();
  });
  it('same structure refreshes; alert expires; new one after a pause is announced', () => {
    const a = foldAlert(null, [{ id: 5, defId: 'depot', x: 1, y: 1, hq: false }], 0).alert;
    expect(foldAlert(a, [{ id: 5, defId: 'depot', x: 3, y: 1, hq: false }], 2).alert).toMatchObject({ x: 3, count: 1, at: 2 });
    expect(activeAlert(a, 100)).toBeNull();
    expect(foldAlert(a, [{ id: 9, defId: 'tower', x: 0, y: 0, hq: false }], 20).announce?.id).toBe(9);
  });
});

describe('stock types', () => {
  it('toggles; empty = automatic', () => {
    expect(toggleStockType(undefined, 'fuel')).toEqual(['fuel']);
    expect(toggleStockType(['fuel'], 'he')).toEqual(['fuel', 'he']);
    expect(toggleStockType(['fuel'], 'fuel')).toBeNull();
  });
  it('drops stale selections, sorts by name', () => {
    expect(selectedStockTypes({ stockTypes: ['a', 'z'] }, ['a', 'b'])).toEqual(['a']);
    expect(sortOptions(['b', 'a'], (x) => ({ a: 'Zeta', b: 'Alpha' } as any)[x])).toEqual(['b', 'a']);
  });
});

describe('rearming with an order', () => {
  it('describes the pending order only while rearming', () => {
    const mv: any = { state: 'rearming', order: { type: 'move', x: 3.4, y: 5, attack: true, arrived: false } };
    expect(pendingOrder(mv)).toEqual({ kind: 'attackMove', at: '3, 5' });
    expect(pendingOrder({ ...mv, state: 'moving' })).toBeNull();
    expect(pendingOrder({ state: 'rearming', order: { type: 'attack', targetId: 7 } } as any)).toEqual({ kind: 'attack', targetId: 7 });
    expect(pendingOrder({ state: 'rearming', order: { type: 'hold' } } as any)).toBeNull();
    expect(pendingOrder({ state: 'rearming' } as any)).toBeNull();
  });
  it('dictionary covers all languages', () => {
    const k = Object.keys(UI22_DICT.en);
    for (const l of ['ru', 'uk'] as const) expect(Object.keys(UI22_DICT[l]).sort()).toEqual([...k].sort());
  });
});

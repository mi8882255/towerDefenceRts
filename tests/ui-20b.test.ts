import { describe, expect, it } from 'vitest';
import type { DefIndex, Entity, GameState } from '../src/core/types';
import { boardHint, boardableIds, isFootDef, isTransportDef, nearestTransport, passengerCounts, seatInfo, transportBadge, unloadable } from '../src/ui/ui20';
import { dictionaries } from '../src/i18n';

const udefs: Record<string, any> = {
  inf: { id: 'inf', movement: 'ground', mobility: 'foot', behavior: 'combat', passengers: 0 },
  eng: { id: 'eng', movement: 'ground', mobility: 'foot', behavior: 'engineer', passengers: 0 },
  tank: { id: 'tank', movement: 'ground', mobility: 'tracked', behavior: 'combat', passengers: 0 },
  truck: { id: 'truck', movement: 'road', mobility: 'wheeled', behavior: 'supply', passengers: 4 },
  heli: { id: 'heli', movement: 'air', behavior: 'combat', passengers: 4 },
};
const defs = { units: new Map(Object.entries(udefs)) } as unknown as DefIndex;
const ent = (id: number, defId: string, x: number, o: Partial<Entity> = {}): Entity =>
  ({ id, defId, kind: 'unit', side: 'player', hp: 10, x, y: 0, ...o }) as Entity;
const mk = (list: Entity[], embarked: Entity[] = []): GameState => ({
  entities: Object.fromEntries(list.map((e) => [e.id, e])),
  embarked: Object.fromEntries(embarked.map((e) => [e.id, e])),
}) as unknown as GameState;

describe('ui20 transport helpers', () => {
  it('def predicates', () => {
    expect(isTransportDef(udefs.truck)).toBe(true);
    expect(isTransportDef(udefs.heli)).toBe(false);
    expect(isTransportDef(udefs.inf)).toBe(false);
    expect(isFootDef(udefs.inf)).toBe(true);
    expect(isFootDef(udefs.eng)).toBe(false);
    expect(isFootDef(udefs.tank)).toBe(false);
  });
  it('boardableIds keeps own foot units only', () => {
    const st = mk([ent(1, 'inf', 0), ent(2, 'tank', 0), ent(3, 'inf', 0, { side: 'enemy' }), ent(4, 'truck', 0), ent(5, 'inf', 0)]);
    expect(boardableIds(defs, st, 'player', [1, 2, 3, 4, 5, 99], 5)).toEqual([1]);
  });
  it('seatInfo / boardHint count seated and walking', () => {
    const tr = ent(10, 'truck', 5, { carrying: [1] });
    const st = mk([tr, ent(2, 'inf', 0, { boarding: 10 }), ent(3, 'inf', 0)]);
    const si = seatInfo(defs, st, tr);
    expect(si).toEqual({ cap: 4, seated: 1, walking: 1, free: 2 });
    expect(boardHint(si, 5)).toEqual({ n: 4, cap: 4, full: false });
    expect(boardHint({ cap: 4, seated: 4, walking: 0, free: 0 }, 2)).toEqual({ n: 4, cap: 4, full: true });
  });
  it('nearestTransport skips full and enemy transports', () => {
    const full = ent(10, 'truck', 1, { carrying: [1, 2, 3, 4] });
    const far = ent(11, 'truck', 20);
    const foe = ent(12, 'truck', 2, { side: 'enemy' });
    const st = mk([ent(5, 'inf', 0), full, far, foe]);
    expect(nearestTransport(defs, st, 'player', [5])?.id).toBe(11);
    expect(nearestTransport(defs, st, 'player', [])).toBeNull();
  });
  it('passengerCounts / badge / unloadable', () => {
    const tr = ent(10, 'truck', 0, { carrying: [1, 2, 3] });
    const st = mk([tr, ent(11, 'truck', 0, { carrying: [] }), ent(12, 'truck', 0)], [ent(1, 'inf', 0), ent(2, 'inf', 0), ent(3, 'eng', 0)]);
    expect(passengerCounts(st, tr)).toEqual([{ defId: 'inf', n: 2 }, { defId: 'eng', n: 1 }]);
    expect(transportBadge(defs, tr)).toEqual({ n: 3, cap: 4 });
    expect(transportBadge(defs, st.entities[11])).toBeNull();
    expect(unloadable(defs, st, 'player', [10, 11, 12, 99])).toEqual([10]);
  });
  it('dictionary keys exist in all languages', () => {
    const d = dictionaries();
    for (const k of Object.keys(d.en).filter((x) => x.startsWith('tr20.') || x === 'ev.embarked' || x === 'ev.disembarked' || x === 'ev.passengersLost')) {
      expect(d.ru[k]).toBeTruthy();
      expect(d.uk[k]).toBeTruthy();
    }
  });
});

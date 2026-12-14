import { describe, it, expect } from 'vitest';
import { outcomeFor, enemyBuiltVisible, triggerFiredText, depotsLine, unknownSpawnMessage } from '../tools/duel-fmt';
import { formationOverlay } from '../src/ui/ui25';

describe('25h tools', () => {
  it('outcome is shown from my side', () => {
    expect(outcomeFor('won', 'player')).toBe('won');
    expect(outcomeFor('won', 'enemy')).toBe('lost');
    expect(outcomeFor('lost', 'enemy')).toBe('won');
    expect(outcomeFor('playing', 'enemy')).toBe('playing');
    expect(outcomeFor('draw', 'enemy')).toBe('draw');
  });
  it('enemy built only when visible', () => {
    expect(enemyBuiltVisible(null, 5)).toBe(true);
    expect(enemyBuiltVisible(new Set([5]), 5)).toBe(true);
    expect(enemyBuiltVisible(new Set([6]), 5)).toBe(false);
  });
  it('triggerFired text with overrides', () => {
    expect(triggerFiredText(405)).toBe('T405 fired');
    expect(triggerFiredText(405, [133, 7])).toBe('T405 fired (overrode T133,T7)');
  });
  it('DEPOTS line is compact and capped', () => {
    expect(depotsLine([{ id: 210, defId: 'depot', x: 75, y: 123, ammo: { ap: 30, fuel: 120 }, cap: 400 }])).toBe('DEPOTS(1): #210 depot 75,123 150/400 fuel 120 ap 30');
    expect(depotsLine([{ id: 1, defId: 'airfield', x: 1, y: 2, ammo: {}, cap: 100 }])).toContain('empty');
    const many = Array.from({ length: 50 }, (_, i) => ({ id: i, defId: 'depot', x: 1, y: 1, ammo: { ap: 5 }, cap: 10 }));
    const s = depotsLine(many, 200);
    expect(s.length).toBeLessThan(230);
    expect(s).toMatch(/\+\d+ more$/);
  });
  it('unknown spawn message lists valid spawns', () => {
    const m = unknownSpawnMessage(undefined, ['sp1', 'sp2']);
    expect(m).toContain('spawnId'); expect(m).toContain('fromId'); expect(m).toContain('sp1, sp2');
  });
  it('map label sits at the formation core, not the stragglers', () => {
    const u = (id: number, x: number, y: number): any => ({ id, kind: 'unit', side: 'player', hp: 10, x, y });
    const state: any = {
      time: 0, entities: { 1: u(1, 0, 0), 2: u(2, 1, 0), 3: u(3, 0, 1), 4: u(4, 80, 80) },
      formations: { player: [{ id: 10, name: 'A', unitIds: [1, 2, 3, 4], task: null, status: 'idle' }], enemy: [] },
      triggers: { player: [], enemy: [] },
    };
    const o = formationOverlay(state, 'player', new Set());
    expect(o!.marks[0].x).toBeLessThan(10);
  });
});

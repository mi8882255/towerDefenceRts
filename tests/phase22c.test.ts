import { describe, it, expect } from 'vitest';
import { ScriptedAi } from '../src/ai/scripted';
import type { AiView } from '../src/ai/types';

type Priv = { trackAir(v: AiView): number; aaBudget(): number };
const priv = (ai: ScriptedAi) => ai as unknown as Priv;
const view = (time: number, airIds: number[]): AiView => ({ time, enemy: { air: airIds.length, airIds } }) as unknown as AiView;

describe('phase 22c: rolling AA purchase budget', () => {
  it('is at least 2 and 1.5 x the distinct aircraft seen in 600 s', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    expect(priv(ai).aaBudget()).toBe(2);
    priv(ai).trackAir(view(10, [1, 2, 3, 4, 5, 6, 7, 8]));
    expect(priv(ai).aaBudget()).toBe(12);
    priv(ai).trackAir(view(400, [1]));
    expect(priv(ai).aaBudget()).toBe(12); // 300 s window already dropped them for aaWanted, the budget window still holds
    priv(ai).trackAir(view(620, []));
    expect(priv(ai).aaBudget()).toBe(2); // only #1 (seen at 400) remains: max(2, ceil(1.5))
  });
});

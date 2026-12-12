import { describe, it, expect } from 'vitest';
import { ScriptedAi } from '../src/ai/scripted';
import type { AiView } from '../src/ai/types';

type Priv = { trackAir(v: AiView): number; aaWanted(): number };
const priv = (ai: ScriptedAi) => ai as unknown as Priv;
const view = (time: number, airIds: number[]): AiView => ({ time, enemy: { air: airIds.length, airIds } }) as unknown as AiView;

describe('phase 21b: mobile AA is sized to distinct aircraft seen recently', () => {
  it('repeat sightings of the same aircraft do not raise the cap', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    for (let t = 0; t < 280; t += 2) priv(ai).trackAir(view(t, [1, 2, 3, 4]));
    expect(priv(ai).trackAir(view(280, [1, 2, 3, 4]))).toBe(4);
    expect(priv(ai).aaWanted()).toBe(6); // ceil(1.5 * 4)
  });

  it('hard cap, and nothing wanted once no air was seen for 300 s', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    priv(ai).trackAir(view(10, Array.from({ length: 40 }, (_, i) => i)));
    expect(priv(ai).aaWanted()).toBe(10);
    priv(ai).trackAir(view(200, []));
    expect(priv(ai).aaWanted()).toBe(10);
    priv(ai).trackAir(view(311, []));
    expect(priv(ai).aaWanted()).toBe(0);
  });

  it('aircraft that fade out of the window stop counting', () => {
    const ai = new ScriptedAi({ tauntChance: 0 });
    priv(ai).trackAir(view(0, [1, 2, 3, 4, 5, 6]));
    priv(ai).trackAir(view(400, [7, 8]));
    expect(priv(ai).aaWanted()).toBe(3);
  });
});

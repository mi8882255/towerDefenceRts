/** Pure report helpers of tools/duel.ts (phase 25h), split out so tests can import them (duel.ts runs main() on import). */
import type { Side } from '../src/core/schema';
import type { Outcome } from '../src/core/types';

/** The sim's outcome is from the player's side; show it from `me` (enemy victory = won for --side enemy). */
export function outcomeFor(outcome: Outcome, me: Side): Outcome {
  if (me === 'player' || outcome === 'playing' || outcome === 'draw') return outcome;
  return outcome === 'won' ? 'lost' : 'won';
}

/** "enemy built X" is reported only if the building is visible to my side (seen === null: fog off, everything visible). */
export function enemyBuiltVisible(seen: ReadonlySet<number> | null, entityId: number): boolean {
  return !seen || seen.has(entityId);
}

/** "T405 fired (overrode T133,T7)" */
export function triggerFiredText(triggerId: number, overrides?: readonly number[]): string {
  return `T${triggerId} fired` + (overrides?.length ? ` (overrode ${overrides.map((i) => 'T' + i).join(',')})` : '');
}

export interface DepotInfo { id: number; defId: string; x: number; y: number; ammo: Readonly<Record<string, number>>; cap: number }

/** `#210 depot 75,123 150/400 fuel 120 ap 30` per storage; the whole line is capped to maxLen characters. */
export function depotsLine(list: readonly DepotInfo[], maxLen = 600): string {
  const parts = list.map((d) => {
    const types = Object.entries(d.ammo).filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round(v)}`);
    const total = Object.values(d.ammo).reduce((a, b) => a + b, 0);
    return `#${d.id} ${d.defId} ${Math.round(d.x)},${Math.round(d.y)}` + (d.cap > 0 ? ` ${Math.round(total)}/${Math.round(d.cap)}` : '') + (types.length ? ' ' + types.join(' ') : ' empty');
  });
  let s = `DEPOTS(${list.length}): `;
  for (let i = 0; i < parts.length; i++) {
    const add = (i ? '; ' : '') + parts[i];
    if (s.length + add.length > maxLen) return s + `; +${parts.length - i} more`;
    s += add;
  }
  return parts.length ? s : s + '-';
}

/** Rejection text for a spawnUnit with an unknown / missing spawn: what is needed and which own spawns exist. */
export function unknownSpawnMessage(spawnId: unknown, ownSpawnIds: readonly string[]): string {
  return `unknown spawn ${JSON.stringify(spawnId ?? null)}: spawnUnit needs spawnId (one of my spawns: ${ownSpawnIds.join(', ') || 'none'}) or fromId (own factory, for trucks)`;
}

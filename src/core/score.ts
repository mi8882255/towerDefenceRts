/**
 * Phase 24: score of a side and the score verdict (time limit / "Enough").
 * total = killed + ASSET_WEIGHT × assets, where killed / lost come from the running tally (state.score, kept only when
 * rules.planning.enabled or rules.limit.time > 0 — see tallyDestroyed) and assets = cost of own living, finished entities.
 */
import type { RulesDef, Side } from './schema';
import type { DefIndex, Entity, GameState, Outcome, ScoreBreakdown, SimContext } from './types';

export const ASSET_WEIGHT = 0.5;

/** Anything with the def index and a state (SimContext, Simulation). */
export interface ScoreSource { defs: DefIndex; state: GameState }

const other = (s: Side): Side => (s === 'player' ? 'enemy' : 'player');

/** The tally is kept (and the score means something) only with planning pauses or a time limit. */
export function scoreRulesOn(rules: RulesDef): boolean {
  return !!rules.planning?.enabled || (rules.limit?.time ?? 0) > 0;
}

function defCost(defs: DefIndex, e: Entity): number {
  const d = e.kind === 'unit' ? defs.units.get(e.defId) : e.kind === 'tower' ? defs.towers.get(e.defId) : defs.buildings.get(e.defId);
  return d?.cost ?? 0;
}

/** Cost of an entity for the score: def cost + its local upgrades (bought ones; `inProgress` adds the one being installed). */
export function entityCost(defs: DefIndex, e: Entity, inProgress = true): number {
  let c = defCost(defs, e);
  for (const id of e.upgrades) c += defs.upgrades.get(id)?.cost ?? 0;
  if (inProgress && e.upgrading) c += defs.upgrades.get(e.upgrading.upgradeId)?.cost ?? 0;
  return c;
}

/**
 * Records a destroyed entity (combat kill, crash, passenger dying with its transport — not a sale / plan cancel / terrain work
 * finishing / departure): its cost goes to `lost` of its side and `killed` of the other side (any destruction counts for the
 * opponent, friendly fire and crashes included, so killed[A] = lost[B]). No-op unless scoreRulesOn; state.score is created
 * lazily so a classic TD state stays byte-identical.
 */
export function tallyDestroyed(ctx: SimContext, e: Entity): void {
  if (!scoreRulesOn(ctx.world.rules) || e.planned) return;
  const cost = entityCost(ctx.defs, e);
  const sc = (ctx.state.score ??= { player: { killed: 0, lost: 0 }, enemy: { killed: 0, lost: 0 } });
  sc[e.side].lost += cost;
  sc[other(e.side)].killed += cost;
}

/** A living, finished entity (no plan, no open site, no terrain work) counts for assets. */
function isAsset(defs: DefIndex, e: Entity): boolean {
  if (e.planned || e.hp <= 0) return false;
  if (e.kind !== 'unit' && e.buildRemaining > 0) return false;
  if (e.kind === 'building' && defs.buildings.get(e.defId)?.kind === 'terrain') return false;
  return true;
}

/** Score breakdown of `side` (embarked passengers count as assets). */
export function scoreOf(src: ScoreSource, side: Side): ScoreBreakdown {
  const t = src.state.score?.[side];
  const killed = t?.killed ?? 0, lost = t?.lost ?? 0;
  let assets = 0;
  for (const e of Object.values(src.state.entities)) if (e.side === side && isAsset(src.defs, e)) assets += entityCost(src.defs, e, false);
  for (const e of Object.values(src.state.embarked ?? {})) if (e.side === side && e.hp > 0) assets += entityCost(src.defs, e, false);
  return { killed, lost, assets, total: killed + ASSET_WEIGHT * assets };
}

/** Score verdict from the player's point of view: higher total wins, equal (within 1e-6) = draw. */
export function scoreVerdict(src: ScoreSource): Outcome {
  const p = scoreOf(src, 'player').total, e = scoreOf(src, 'enemy').total;
  if (Math.abs(p - e) <= 1e-6) return 'draw';
  return p > e ? 'won' : 'lost';
}

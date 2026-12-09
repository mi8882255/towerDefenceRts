/**
 * Upkeep of completed structures (ARCHITECTURE.md "Фаза 9" → 9a), run right after construction:
 *
 * Income: a completed building earns `building.income` money per second for its side.
 *
 * Repair for money (rules.repair.enabled): a completed, damaged structure that took no damage for
 * `delay` s (entity.lastDamagedAt, set by combat.applyDamage) regains `rate × max hp` per second,
 * paying `costPerHp` per hp; with too little money it repairs what the side can pay (nothing = pause).
 * The hp of one batch accumulate in entity.repairedHp and are reported in one 'repaired' event when
 * the structure is whole again or the batch is cut short by new damage.
 * With rules.construction.materials && construction.repair the materials repair (construction.ts)
 * takes precedence and this one is off.
 *
 * All state lives on entities (lastDamagedAt, repairedHp), so saves are exact.
 */
import type { Entity, SimContext } from './types';
import { entityStat } from './stats';

const EPS = 1e-9;

/** Repair for money is active (the materials repair path takes precedence). */
export function moneyRepairActive(ctx: SimContext): boolean {
  const r = ctx.world.rules;
  if (!r.repair.enabled || r.repair.rate <= 0) return false;
  return !(r.construction.materials && r.construction.repair);
}

export function updateUpkeep(ctx: SimContext): void {
  const repairOn = moneyRepairActive(ctx);
  for (const e of Object.values(ctx.state.entities)) {
    if (e.kind === 'unit' || e.hp <= 0 || e.buildRemaining > 0) continue;
    if (e.kind === 'building') {
      const income = ctx.defs.buildings.get(e.defId)?.income ?? 0;
      if (income > 0) ctx.state.sides[e.side].money += income * ctx.dt;
    }
    if (repairOn) repair(ctx, e);
  }
}

function flush(ctx: SimContext, e: Entity): void {
  if ((e.repairedHp ?? 0) > 0) ctx.events.push({ type: 'repaired', entityId: e.id, hp: e.repairedHp! });
  delete e.repairedHp;
}

function repair(ctx: SimContext, e: Entity): void {
  const rules = ctx.world.rules.repair;
  const maxHp = entityStat(ctx, e, 'hp');
  const missing = maxHp - e.hp;
  if (missing <= EPS) { flush(ctx, e); return; }
  // Damaged recently: wait (and close a batch the new damage interrupted).
  if (e.lastDamagedAt !== undefined && ctx.state.time + EPS < e.lastDamagedAt + rules.delay) { flush(ctx, e); return; }
  const side = ctx.state.sides[e.side];
  let hp = Math.min(missing, rules.rate * maxHp * ctx.dt);
  if (rules.costPerHp > 0) hp = Math.min(hp, Math.max(0, side.money) / rules.costPerHp);
  if (hp <= EPS) return; // no money: paused, the batch stays open
  e.hp = Math.min(maxHp, e.hp + hp);
  side.money = Math.max(0, side.money - hp * rules.costPerHp);
  e.repairedHp = (e.repairedHp ?? 0) + hp;
  if (maxHp - e.hp <= EPS) { e.hp = maxHp; flush(ctx, e); }
}

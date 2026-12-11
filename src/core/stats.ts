/**
 * Effective stats of entities with global (sides[side].researched) and local (entity.upgrades)
 * upgrades applied. All 'add' effects are applied first, then all 'mul' effects.
 *
 * Resolved modifier sets are memoised per GameState, keyed by (side, kind, defId, local upgrades)
 * and invalidated whenever either side's researched list grows. Pure function of inputs —
 * the memo never affects results, so determinism is preserved.
 */
import type { BuildingDef, Layer, Side, StatName, TowerDef, UnitAbility, UnitDef, UpgradeDef, WeaponDef } from './schema';
import type { World } from './schema';
import type { DefIndex, Entity, GameState, Grid, SimContext } from './types';

export type CombatantDef = TowerDef | UnitDef | BuildingDef;

const PROB_STATS: ReadonlySet<StatName> = new Set<StatName>(['accuracy', 'detectionAccuracy', 'evasion', 'stealth']);
const WEAPON_STATS: ReadonlySet<StatName> = new Set<StatName>(['range', 'reloadTime', 'accuracy', 'damageMul', 'projectileSpeed', 'scatter']);
const MIN_RELOAD = 0.01;

interface Mods {
  add: Map<StatName, number>;
  mul: Map<StatName, number>;
  weapons: string[];
  layers: Layer[];
  ammo: string[];
  abilities: UnitAbility[];
}

interface Memo { key: string; map: Map<string, Mods> }
const memos = new WeakMap<GameState, Memo>();

export function getDef(ctx: SimContext, e: Entity): CombatantDef {
  const d = e.kind === 'unit' ? ctx.defs.units.get(e.defId)
    : e.kind === 'tower' ? ctx.defs.towers.get(e.defId)
    : ctx.defs.buildings.get(e.defId);
  if (!d) throw new Error(`getDef: unknown ${e.kind} def '${e.defId}'`);
  return d;
}

/** Phase 10b: weapons of e never run dry — def.infiniteAmmo or the world rule rules.infiniteAmmo. */
export function hasInfiniteAmmo(ctx: SimContext, e: Entity): boolean {
  return ctx.world.rules.infiniteAmmo || getDef(ctx, e).infiniteAmmo;
}

/** rules.fuel is in effect (rules.infiniteAmmo switches the fuel rule off entirely). */
export function fuelRuleOn(rules: World['rules']): boolean {
  return rules.fuel.enabled && !rules.infiniteAmmo;
}

/**
 * 19a: the world uses RTS features (timed production, construction crews or plans). Phase 19 behaviour changes that
 * could alter a classic tower-defense game apply only here, so TD worlds stay byte-identical.
 */
export function rtsRules(rules: World['rules']): boolean {
  return rules.production.enabled || rules.construction.crews.enabled || rules.construction.plans.enabled;
}

function appliesTo(up: UpgradeDef, e: Entity): boolean {
  const a = up.appliesTo;
  if (a.kind !== 'any' && a.kind !== e.kind) return false;
  return a.ids.length === 0 || a.ids.includes(e.defId);
}

function modsFor(ctx: SimContext, e: Entity): Mods {
  const st = ctx.state;
  const validity = `${st.sides.player.researched.length},${st.sides.enemy.researched.length}`;
  let memo = memos.get(st);
  if (!memo || memo.key !== validity) {
    memo = { key: validity, map: new Map() };
    memos.set(st, memo);
  }
  const key = `${e.side}|${e.kind}|${e.defId}|${e.upgrades.join(',')}`;
  let m = memo.map.get(key);
  if (m) return m;

  m = { add: new Map(), mul: new Map(), weapons: [], layers: [], ammo: [], abilities: [] };
  const ids = [...st.sides[e.side].researched, ...e.upgrades];
  for (const id of ids) {
    const up = ctx.defs.upgrades.get(id);
    if (!up || !appliesTo(up, e)) continue;
    for (const fx of up.effects) {
      switch (fx.type) {
        case 'stat':
          if (fx.op === 'add') m.add.set(fx.stat, (m.add.get(fx.stat) ?? 0) + fx.value);
          else m.mul.set(fx.stat, (m.mul.get(fx.stat) ?? 1) * fx.value);
          break;
        case 'addWeapon': m.weapons.push(fx.weaponId); break;
        case 'addTargetLayer': if (!m.layers.includes(fx.layer)) m.layers.push(fx.layer); break;
        case 'addAmmoType': if (!m.ammo.includes(fx.ammoTypeId)) m.ammo.push(fx.ammoTypeId); break;
        case 'grantAbility': if (!m.abilities.includes(fx.ability)) m.abilities.push(fx.ability); break;
        case 'unlock': break;
      }
    }
  }
  memo.map.set(key, m);
  return m;
}

function finish(m: Mods, stat: StatName, base: number): number {
  let v = (base + (m.add.get(stat) ?? 0)) * (m.mul.get(stat) ?? 1);
  if (PROB_STATS.has(stat)) v = Math.min(1, Math.max(0, v));
  else if (stat === 'reloadTime') v = Math.max(MIN_RELOAD, v);
  else v = Math.max(0, v);
  return v;
}

function baseEntityStat(def: CombatantDef, stat: StatName): number {
  const v = (def as unknown as Record<string, unknown>)[stat];
  return typeof v === 'number' ? v : 0;
}

/** Effective entity-level stat (weapon stats return 0 base; use weaponStat for those). */
export function entityStat(ctx: SimContext, e: Entity, stat: StatName): number {
  const v = finish(modsFor(ctx, e), stat, baseEntityStat(getDef(ctx, e), stat));
  // 15d: camouflage costs vision — a hidden unit / structure sees camoDetectionMul × as far.
  if (stat === 'detectionRange' && ctx.world.rules.orders.camoDetectionMul !== 1 && camoActive(ctx, e)) {
    return v * ctx.world.rules.orders.camoDetectionMul;
  }
  return v;
}

/**
 * 15d: e is hidden by its own camouflage right now: a dug-in ambush unit with the camouflage ability, not revealed;
 * a camouflaged structure, not revealed (a plan is not counted — it sees nothing anyway).
 */
export function camoActive(ctx: SimContext, e: Entity): boolean {
  if (e.kind !== 'unit') return !e.planned && camoHidden(ctx, e);
  return unitCamoCandidate(ctx, e) && !((e.revealed ?? 0) > 0) && camoPossible(ctx, e);
}

/**
 * A dug-in ambush unit with the camouflage ability (revealed or not, whatever the terrain). Phase 17: with
 * rules.orders.entrenchCamo also one dug in on an entrench order (it fires freely; firing reveals it, orders.onFired).
 */
export function unitCamoCandidate(ctx: SimContext, e: Entity): boolean {
  const o = e.order;
  if (e.kind !== 'unit' || !o) return false;
  if (o.type !== 'ambush' && !(o.type === 'entrench' && ctx.world.rules.orders.entrenchCamo)) return false;
  return o.dug && entityAbilities(ctx, e).includes('camouflage');
}

/** Phase 16: a terrain work (building kind 'terrain': road laying, forest clearing — plan / site). */
export function isTerrainWork(ctx: SimContext, e: Entity): boolean {
  return e.kind === 'building' && ctx.defs.buildings.get(e.defId)?.kind === 'terrain';
}

/**
 * Phase 16: terrain camoRevealMul at the centre tile of e (missing = 1); null = camouflage is impossible there
 * (e.g. a road). Outside the map: 1.
 */
export function camoTerrainMul(ctx: SimContext, e: Entity): number | null {
  const g = ctx.grid;
  const tx = Math.floor(e.x), ty = Math.floor(e.y);
  if (tx < 0 || ty < 0 || tx >= g.width || ty >= g.height) return 1;
  const m = ctx.defs.terrainTypes[g.terrain[ty * g.width + tx]]?.camoRevealMul;
  return m === undefined ? 1 : m;
}

/**
 * Phase 16: e's camouflage can work where it stands: the terrain allows it (camoRevealMul not null) and no completed
 * enemy structure (not a plan / terrain work — they are not in the grid) is within rules.construction.camoDenyRadius
 * (edge distance; 0 = off). Uses grid occupancy around e, so it is cheap and depends only on the state.
 */
export function camoPossible(ctx: SimContext, e: Entity): boolean {
  if (camoTerrainMul(ctx, e) === null) return false;
  const r = ctx.world.rules.construction.camoDenyRadius;
  if (!(r > 0)) return true;
  const g = ctx.grid;
  const x0 = Math.max(0, Math.floor(e.x - r)), x1 = Math.min(g.width - 1, Math.floor(e.x + r));
  const y0 = Math.max(0, Math.floor(e.y - r)), y1 = Math.min(g.height - 1, Math.floor(e.y + r));
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) {
      const id = g.occupancy[ty * g.width + tx];
      if (id === 0 || id === e.id) continue;
      // the nearest point of this tile within r → the structure (its footprint covers the tile) is within r
      const dx = Math.max(0, tx - e.x, e.x - (tx + 1));
      const dy = Math.max(0, ty - e.y, e.y - (ty + 1));
      if (Math.hypot(dx, dy) > r + 1e-9) continue;
      const s = ctx.state.entities[id];
      if (s && s.side !== e.side && s.hp > 0 && s.buildRemaining <= 0 && !s.planned) return false;
    }
  }
  return true;
}

/** Effective weapon stat; non-weapon stats fall through to entityStat. */
export function weaponStat(ctx: SimContext, e: Entity, weaponId: string, stat: StatName): number {
  if (!WEAPON_STATS.has(stat)) return entityStat(ctx, e, stat);
  const w = ctx.defs.weapons.get(weaponId);
  if (!w) throw new Error(`weaponStat: unknown weapon '${weaponId}'`);
  return finish(modsFor(ctx, e), stat, w[stat as keyof WeaponDef] as number);
}

/** def.weapons followed by weapons added by upgrades (duplicates allowed: a second gun). */
export function entityWeapons(ctx: SimContext, e: Entity): string[] {
  const m = modsFor(ctx, e);
  const base = getDef(ctx, e).weapons;
  return m.weapons.length ? [...base, ...m.weapons] : base;
}

export function weaponTargets(ctx: SimContext, e: Entity, weaponId: string): Layer[] {
  const base = ctx.defs.weapons.get(weaponId)?.targets ?? [];
  const m = modsFor(ctx, e);
  if (!m.layers.length) return base;
  const out = [...base];
  for (const l of m.layers) if (!out.includes(l)) out.push(l);
  return out;
}

export function weaponAmmoTypes(ctx: SimContext, e: Entity, weaponId: string): string[] {
  const base = ctx.defs.weapons.get(weaponId)?.ammoTypes ?? [];
  const m = modsFor(ctx, e);
  if (!m.ammo.length) return base;
  const out = [...base];
  for (const a of m.ammo) if (!out.includes(a)) out.push(a);
  return out;
}

/** Phase 9: orders a unit may take — def.abilities plus abilities granted by matching upgrades (grantAbility). */
export function entityAbilities(ctx: SimContext, e: Entity): UnitAbility[] {
  if (e.kind !== 'unit') return [];
  const base = ctx.defs.units.get(e.defId)?.abilities ?? [];
  const m = modsFor(ctx, e);
  if (!m.abilities.length) return base;
  const out = [...base];
  for (const a of m.abilities) if (!out.includes(a)) out.push(a);
  return out;
}

/**
 * Phase 15: e may use `ability`. Units: entityAbilities. Towers / buildings have no def abilities, but a
 * matching upgrade's grantAbility applies to them too (e.g. blindFire researched for 'any' / 'tower').
 */
export function hasAbility(ctx: SimContext, e: Entity, ability: UnitAbility): boolean {
  if (e.kind === 'unit') return entityAbilities(ctx, e).includes(ability);
  return modsFor(ctx, e).abilities.includes(ability);
}

/**
 * Stealth as seen by observers. Phase 9: a camouflaged unit dug in on an ambush order and not revealed
 * (by firing) has max(stealth, rules.orders.camoStealth). Phase 13c: a camouflaged structure
 * (def.camouflage) has rules.orders.camoStealth unless revealed (fired within revealTime, or an enemy
 * unit within rules.construction.camoRevealRange — orders.updateAmbushes keeps `revealed`); other structures 0.
 */
export function effectiveStealth(ctx: SimContext, e: Entity): number {
  // Phase 14a: a construction plan is never seen by the enemy (no detector finds it).
  if (e.kind !== 'unit') return e.planned ? Infinity : camoHidden(ctx, e) ? ctx.world.rules.orders.camoStealth : 0;
  const s = entityStat(ctx, e, 'stealth');
  if (!unitCamoCandidate(ctx, e) || (e.revealed ?? 0) > 0) return s;
  if (!camoPossible(ctx, e)) return s; // phase 16: terrain / an enemy structure nearby
  return Math.max(s, ctx.world.rules.orders.camoStealth);
}

/** Phase 13c: a camouflaged structure (def.camouflage) currently hidden from the enemy (not revealed). */
export function camoHidden(ctx: SimContext, e: Entity): boolean {
  if (e.kind === 'unit') return false;
  if (e.planned) return true; // phase 14a: a plan is hidden from the enemy like a camouflaged position, always
  if ((e.revealed ?? 0) > 0) return false;
  const d = e.kind === 'tower' ? ctx.defs.towers.get(e.defId) : ctx.defs.buildings.get(e.defId);
  if (d?.camouflage !== true || isTerrainWork(ctx, e)) return false;
  return camoPossible(ctx, e); // phase 16
}

/** Not locked, or unlocked by a researched global upgrade of this side. */
export function isUnlocked(ctx: SimContext, side: Side, defId: string): boolean {
  const d = ctx.defs.towers.get(defId) ?? ctx.defs.units.get(defId) ?? ctx.defs.buildings.get(defId);
  if (!d) return false;
  if (!d.locked) return true;
  for (const id of ctx.state.sides[side].researched) {
    const up = ctx.defs.upgrades.get(id);
    if (up?.effects.some((fx) => fx.type === 'unlock' && fx.defId === defId)) return true;
  }
  return false;
}

/**
 * Read-only context for querying stats outside a tick (UI/HUD): dt 0, no events kept,
 * rng throws (stat queries never roll).
 */
export function makeStatContext(world: World, defs: DefIndex, grid: Grid, state: GameState): SimContext {
  return {
    world, defs, grid, state, dt: 0, events: [],
    rng: () => { throw new Error('makeStatContext: rng is not available outside the simulation'); },
  };
}

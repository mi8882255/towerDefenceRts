/** Phase 18b: pure UI helpers (fuel range preview, reach ring, build reject reason, stranded units, truck overview). No DOM. */
import type { RulesDef, UnitDef, World } from '../core/schema';
import type { DefIndex, Entity, EntityId, GameState, Grid } from '../core/types';
import { findPath } from '../core/pathfinding';
import { pathMode, routeCost } from '../core/terrain';

export type FuelState = 'ok' | 'low' | 'dry';
export interface FuelVerdict {
  state: FuelState;
  /** fuel left on arrival as a fraction of the tank, 0..1 (0 when dry) */
  pct: number;
  /** fuel the trip costs */
  burn: number;
}

/** Fuel burned on a route: length × terrain cost (core movement.ts) × fuelUse per tile. */
export function pathFuelCost(grid: Grid, defs: DefIndex, mode: Parameters<typeof routeCost>[2], from: { x: number; y: number }, path: { x: number; y: number }[], fuelUse: number): number {
  return routeCost(grid, defs, mode, from, path) * fuelUse;
}

/**
 * Verdict for a trip: dry = the tank empties before (or exactly on) arrival; low = arrives at or below the retreat
 * threshold (only when the retreat rule is on); ok otherwise.
 */
export function fuelVerdict(fuel: number, cap: number, burn: number, retreatFrac: number, retreatOn = true): FuelVerdict {
  if (cap <= 0) return { state: 'ok', pct: 1, burn };
  const left = fuel - burn;
  if (left <= 1e-6) return { state: 'dry', pct: 0, burn };
  const pct = Math.min(1, left / cap);
  const low = retreatOn && left <= retreatFrac * cap + 1e-6;
  return { state: low ? 'low' : 'ok', pct, burn };
}

const RANK: Record<FuelState, number> = { ok: 0, low: 1, dry: 2 };
/** Worst verdict of a group (dry > low > ok; ties: the smaller fuel left). */
export function worstVerdict(vs: readonly FuelVerdict[]): FuelVerdict | null {
  let w: FuelVerdict | null = null;
  for (const v of vs) if (!w || RANK[v.state] > RANK[w.state] || (RANK[v.state] === RANK[w.state] && v.pct < w.pct)) w = v;
  return w;
}

export interface FuelEnv { grid: Grid; defs: DefIndex; rules: RulesDef }

/** Whether the unit def burns fuel under the world rules. */
export function burnsFuel(rules: RulesDef, def: UnitDef | undefined): def is UnitDef {
  return !!def && rules.fuel.enabled && !rules.infiniteAmmo && def.fuel > 0 && def.fuelUse > 0;
}

/** Verdict of sending a unit with `fuel` (units of tank) from `from` to `to`; null = no fuel concern / no path. */
export function tripVerdict(env: FuelEnv, def: UnitDef | undefined, fuel: number, from: { x: number; y: number }, to: { x: number; y: number }): FuelVerdict | null {
  if (!burnsFuel(env.rules, def)) return null;
  const mode = pathMode(env.rules, def);
  const path = findPath(env.grid, env.defs, mode, from, to);
  if (!path) return null;
  return fuelVerdict(fuel, def.fuel, pathFuelCost(env.grid, env.defs, mode, from, path, def.fuelUse), def.retreatFuel, env.rules.retreat.enabled);
}

/** Group move: the worst verdict. One unit per def (the emptiest tank) is checked, at most `maxDefs` defs. */
export function groupVerdict(env: FuelEnv, state: GameState, ids: readonly EntityId[], to: { x: number; y: number }, maxDefs = 6): FuelVerdict | null {
  const best = new Map<string, Entity>();
  for (const id of ids) {
    const e = state.entities[id];
    if (!e || e.kind !== 'unit' || e.fuel === undefined) continue;
    const cur = best.get(e.defId);
    if (!cur || e.fuel < cur.fuel!) best.set(e.defId, e);
  }
  const vs: FuelVerdict[] = [];
  for (const e of best.values()) {
    if (vs.length >= maxDefs) break;
    const v = tripVerdict(env, env.defs.units.get(e.defId), e.fuel!, { x: e.x, y: e.y }, to);
    if (v) vs.push(v);
  }
  return worstVerdict(vs);
}

/** Rally point of a launch building: units it produces start with a full tank from the building centre. */
export function rallyVerdict(env: FuelEnv, buildingDefId: string, from: { x: number; y: number }, to: { x: number; y: number }): FuelVerdict | null {
  const vs: FuelVerdict[] = [];
  for (const u of env.defs.units.values()) {
    if (u.requiresBuilding !== buildingDefId) continue;
    const v = tripVerdict(env, u, u.fuel, from, to);
    if (v) vs.push(v);
  }
  return worstVerdict(vs);
}

/** Side rally point: units spawn at the side's spawn points; use the full tank from the nearest-to-target given origin. */
export function spawnVerdict(env: FuelEnv, origins: readonly { x: number; y: number }[], to: { x: number; y: number }): FuelVerdict | null {
  const vs: FuelVerdict[] = [];
  for (const o of origins) for (const u of env.defs.units.values()) {
    if (u.requiresBuilding || u.behavior === 'supply' || u.behavior === 'engineer') continue;
    const v = tripVerdict(env, u, u.fuel, o, to);
    if (v) vs.push(v);
  }
  return worstVerdict(vs);
}

/** Map-marker colour (r,g,b) by verdict. */
export const FUEL_RGB: Record<FuelState, string> = { ok: '95,211,95', low: '240,200,70', dry: '255,90,79' };

// ------------------------------------------------------------------ reach ring

export interface ReachRing { x: number; y: number; /** tiles on a road until empty */ empty: number; /** tiles until the retreat threshold */ retreat: number }
/** Approximate reachable radius on roads (terrain cost 1) of a unit; null for no fuel concern. */
export function reachRing(rules: RulesDef, def: UnitDef | undefined, e: Entity): ReachRing | null {
  if (!burnsFuel(rules, def) || e.fuel === undefined) return null;
  return {
    x: e.x, y: e.y,
    empty: e.fuel / def.fuelUse,
    retreat: Math.max(0, e.fuel - def.retreatFuel * def.fuel) / def.fuelUse,
  };
}

// ------------------------------------------------------------------ build reject reason

/** Why a plain building cannot stand at (x, y), as a core-style reason string ('cannot place here' = unspecific). */
export function placeBlockReason(grid: Grid, defs: DefIndex, world: World, side: string, x: number, y: number, w: number, h: number): string | null {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + w > grid.width || y + h > grid.height) return 'cannot place here';
  const zones = world.map.buildZones.filter((z) => z.side === side).map((z) => z.rect);
  let zone = false, occupied = false, terrain = false;
  for (let ty = y; ty < y + h; ty++) {
    for (let tx = x; tx < x + w; tx++) {
      const i = ty * grid.width + tx;
      if (grid.occupancy[i] !== 0) occupied = true;
      const t = defs.terrainTypes[grid.terrain[i]];
      if (!t.buildable || t.isRoad) terrain = true;
      if (zones.length > 0 && !zones.some((r) => tx >= r.x && tx < r.x + r.w && ty >= r.y && ty < r.y + r.h)) zone = true;
    }
  }
  if (terrain) return 'terrain not buildable';
  if (occupied) return 'occupied';
  if (zone) return 'outside build zone';
  return null;
}

// ------------------------------------------------------------------ stranded units

export interface Stranded { id: EntityId; x: number; y: number; kind: 'fuel' | 'ammo' }
/** Own living units with an empty tank (ground, fuel rule on) or empty magazines. Supply / engineer units are skipped for ammo. */
export function strandedUnits(state: GameState, defs: DefIndex, rules: RulesDef, side: string | null, infiniteAmmo: boolean): Stranded[] {
  const out: Stranded[] = [];
  if (!side) return out;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind !== 'unit' || e.side !== side || e.hp <= 0) continue;
    const d = defs.units.get(e.defId);
    if (!d) continue;
    if (e.fuel !== undefined && burnsFuel(rules, d) && e.fuel <= 1e-6 && e.state !== 'rearming') { out.push({ id: e.id, x: e.x, y: e.y, kind: 'fuel' }); continue; }
    if (!infiniteAmmo && !d.infiniteAmmo && d.ammoCapacity > 0 && d.behavior !== 'supply' && d.behavior !== 'engineer' && e.state !== 'rearming') {
      let a = 0;
      for (const t in e.ammo) a += e.ammo[t];
      if (a <= 0) out.push({ id: e.id, x: e.x, y: e.y, kind: 'ammo' });
    }
  }
  return out;
}

/** Next id of the list after `cur` (cycling); first when `cur` is not in it; null for an empty list. */
export function cycleNext(ids: readonly EntityId[], cur: EntityId | null): EntityId | null {
  if (!ids.length) return null;
  const i = cur === null ? -1 : ids.indexOf(cur);
  return ids[(i + 1) % ids.length];
}

// ------------------------------------------------------------------ trucks

export interface TruckStats { total: number; busy: number; returning: number; idle: number; /** every truck is working: they are the bottleneck */ saturated: boolean }
/** Busy / returning / idle supply trucks of a side. */
export function truckStats(state: GameState, defs: DefIndex, side: string | null): TruckStats {
  const s: TruckStats = { total: 0, busy: 0, returning: 0, idle: 0, saturated: false };
  if (!side) return s;
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.kind !== 'unit' || e.side !== side || e.hp <= 0 || defs.units.get(e.defId)?.behavior !== 'supply') continue;
    s.total++;
    if (e.state === 'loading' || e.state === 'delivering' || e.state === 'unloading') s.busy++;
    else if (e.state === 'returning') s.returning++;
    else s.idle++;
  }
  s.saturated = s.total > 0 && s.idle === 0 && s.returning === 0;
  return s;
}

/**
 * Construction, repair and engineers (ARCHITECTURE.md "Фаза 6" → 6a, `rules.construction`).
 *
 * Construction progress (structures with buildRemaining > 0), per tick:
 *   - speed = 1, or with requireEngineers: number of engineers present (≤ ENGINEER_MAX_CREW);
 *     no engineer present → no progress;
 *   - with materials (rules.construction.materials && def.materials > 0): progress is capped by
 *     the delivered stock — the progress fraction never exceeds consumed / def.materials;
 *     construction consumes entity.materials proportionally as it advances;
 *   - hp grows by (progress delta) × (1 − hpStartFraction) × max hp (increments, so damage taken
 *     during construction stays taken). placeStructure starts it at hpStartFraction × max hp.
 *   - blocked → one 'constructionStalled' per stall (reason tracked in entity.stalled).
 *
 * Repair (materials && repair): a completed damaged structure converts entity.materials (delivered by
 * trucks, see logistics.ts) into hp at REPAIR_MATERIALS_PER_SEC, repairHpPerMaterial hp per unit;
 * a 'repaired' event carries the hp restored once the stock runs out or the hp is full.
 *
 * Engineers (requireEngineers): completed hq/barracks with engineerUnit keep engineerCount engineers
 * alive (like factories keep trucks). Engineer state machine (driven here, skipped by movement.ts):
 *   idle     — every DISPATCH_INTERVAL picks the nearest own unfinished structure it can reach
 *   moving   — driving to it (deliverToId), road engineers to the nearest road tile within
 *              ENGINEER_ROAD_RADIUS, ground ones to the footprint, air ones to the centre
 *   building — standing next to it; counts as present while within engineerRadius()
 * Presence rule (one rule, by movement): edge distance ≤ ENGINEER_RADIUS (1.5 tiles), except
 * road engineers, which cannot leave the road: ≤ ENGINEER_ROAD_RADIUS (3 tiles, = SUPPLY_RADIUS).
 *
 * All bookkeeping lives on entities, so saves are exact. Two fields are not in types.ts yet
 * (proposed contract change): `stalled` and `repairedHp`, see ConstructionEntity.
 */
import type { Movement } from './schema';
import type { Entity, EntityId, SimContext, Vec2 } from './types';
import { findPath, nearestRoadTile } from './pathfinding';
import { distTo } from './combat';
import { moveAlongPath } from './movement';
import { spawnUnit } from './economy';
import { entityStat } from './stats';

/** Engineers count as present within this edge distance of the footprint (tiles). */
export const ENGINEER_RADIUS = 1.5;
/** Road engineers stop on the nearest road tile; they count as present within this distance. */
export const ENGINEER_ROAD_RADIUS = 3;
/** At most this many engineers speed up one structure. */
export const ENGINEER_MAX_CREW = 3;
/** Idle engineers look for work at most this often (seconds). */
export const ENGINEER_DISPATCH_INTERVAL = 0.5;
/** Repair speed: materials consumed per second (a 100-unit truckload over the 1.5 s unload time). */
export const REPAIR_MATERIALS_PER_SEC = 100 / 1.5;

const EPS = 1e-9;
/** Tolerance for accumulated float error in materials bookkeeping. */
const MAT_EPS = 1e-6;

/** Serialisable bookkeeping not (yet) in the Entity contract. */
export interface ConstructionEntity extends Entity {
  /** reason of the stall already reported by 'constructionStalled'; cleared when progress resumes */
  stalled?: 'materials' | 'engineer';
  /** hp restored since the last 'repaired' event */
  repairedHp?: number;
}

// ---------------------------------------------------------------- queries (also used by logistics)

function structureDef(ctx: SimContext, e: Entity): { buildTime: number; materials: number } | undefined {
  if (e.kind === 'tower') return ctx.defs.towers.get(e.defId);
  if (e.kind === 'building') return ctx.defs.buildings.get(e.defId);
  return undefined;
}

/** The materials ammo type when the materials rule is active, else null. */
export function materialsType(ctx: SimContext): string | null {
  const c = ctx.world.rules.construction;
  return c.materials && c.materialsAmmoType ? c.materialsAmmoType : null;
}

/** Materials needed for the whole construction of e (0 = construction is not gated by materials). */
function materialsRequired(ctx: SimContext, e: Entity): number {
  if (!materialsType(ctx)) return 0;
  return structureDef(ctx, e)?.materials ?? 0;
}

export function isEngineer(ctx: SimContext, e: Entity): boolean {
  return e.kind === 'unit' && ctx.defs.units.get(e.defId)?.behavior === 'engineer';
}

/**
 * Whole units of materials e wants delivered now, and why:
 * 'construct' — under construction and short of materials for the rest of the build;
 * 'repair'    — completed, damaged, repair on.
 */
export function materialsNeed(ctx: SimContext, e: Entity): { kind: 'construct' | 'repair'; units: number } | null {
  if (e.kind === 'unit' || e.hp <= 0 || !materialsType(ctx)) return null;
  const have = e.materials ?? 0;
  if (e.buildRemaining > 0) {
    const def = structureDef(ctx, e);
    const req = materialsRequired(ctx, e);
    if (!def || req <= 0 || def.buildTime <= 0) return null;
    const units = Math.ceil((e.buildRemaining / def.buildTime) * req - have - MAT_EPS);
    return units > 0 ? { kind: 'construct', units } : null;
  }
  const c = ctx.world.rules.construction;
  if (!c.repair || c.repairHpPerMaterial <= 0) return null;
  const missing = entityStat(ctx, e, 'hp') - e.hp;
  if (missing <= EPS) return null;
  const units = Math.ceil(missing / c.repairHpPerMaterial - have - MAT_EPS);
  return units > 0 ? { kind: 'repair', units } : null;
}

/** Initial hp of a structure whose construction starts now. */
export function startingHp(ctx: SimContext, maxHp: number): number {
  return maxHp * ctx.world.rules.construction.hpStartFraction;
}

// ---------------------------------------------------------------- per tick

export function updateConstruction(ctx: SimContext): void {
  const rules = ctx.world.rules.construction;
  if (rules.requireEngineers) {
    for (const b of Object.values(ctx.state.entities)) {
      if (b.kind === 'building' && b.buildRemaining <= 0 && b.hp > 0) maintainEngineers(ctx, b);
    }
    for (const e of Object.values(ctx.state.entities)) {
      if (isEngineer(ctx, e) && e.hp > 0) updateEngineer(ctx, e);
    }
  }
  const crews = rules.requireEngineers ? engineerCrews(ctx) : null;
  for (const e of Object.values(ctx.state.entities) as ConstructionEntity[]) {
    if (e.kind === 'unit' || e.hp <= 0) continue;
    if (e.buildRemaining > 0) progress(ctx, e, crews);
    else if ((e.materials ?? 0) > 0) repair(ctx, e);
  }
}

function stall(ctx: SimContext, e: ConstructionEntity, reason: 'materials' | 'engineer'): void {
  if (e.stalled === reason) return;
  e.stalled = reason;
  ctx.events.push({ type: 'constructionStalled', entityId: e.id, reason });
}

function progress(ctx: SimContext, e: ConstructionEntity, crews: Map<EntityId, { present: number; assigned: number }> | null): void {
  const def = structureDef(ctx, e);
  if (!def || def.buildTime <= 0) { e.buildRemaining = 0; ctx.events.push({ type: 'built', entityId: e.id }); return; }
  let dtBuild = ctx.dt;
  if (crews) {
    const crew = crews.get(e.id);
    const present = Math.min(ENGINEER_MAX_CREW, crew?.present ?? 0);
    if (present <= 0) {
      // Waiting for an engineer that is on its way is not a stall.
      if (!crew?.assigned) stall(ctx, e, 'engineer');
      return;
    }
    dtBuild *= present;
  }
  dtBuild = Math.min(dtBuild, e.buildRemaining);
  const req = materialsRequired(ctx, e);
  if (req > 0) {
    const have = e.materials ?? 0;
    // Materials still needed to finish; with enough stock (float tolerance) the build may complete.
    const needAll = (e.buildRemaining / def.buildTime) * req;
    const affordable = have >= needAll - MAT_EPS ? e.buildRemaining : (have / req) * def.buildTime;
    if (affordable <= EPS) { stall(ctx, e, 'materials'); return; }
    dtBuild = Math.min(dtBuild, affordable);
    e.materials = Math.max(0, have - (dtBuild / def.buildTime) * req);
  }
  const maxHp = entityStat(ctx, e, 'hp');
  e.hp = Math.min(maxHp, e.hp + (dtBuild / def.buildTime) * (1 - ctx.world.rules.construction.hpStartFraction) * maxHp);
  e.buildRemaining -= dtBuild;
  delete e.stalled;
  if (e.buildRemaining <= EPS) {
    e.buildRemaining = 0;
    if (req > 0 && (e.materials ?? 0) < MAT_EPS) delete e.materials;
    ctx.events.push({ type: 'built', entityId: e.id });
  }
}

function repair(ctx: SimContext, e: ConstructionEntity): void {
  const c = ctx.world.rules.construction;
  const have = e.materials ?? 0;
  const maxHp = entityStat(ctx, e, 'hp');
  const missing = maxHp - e.hp;
  let used = 0;
  if (materialsType(ctx) && c.repair && c.repairHpPerMaterial > 0 && missing > EPS) {
    used = Math.min(have, REPAIR_MATERIALS_PER_SEC * ctx.dt, missing / c.repairHpPerMaterial);
    const hp = used * c.repairHpPerMaterial;
    e.hp = Math.min(maxHp, e.hp + hp);
    e.repairedHp = (e.repairedHp ?? 0) + hp;
  }
  const left = have - used;
  e.materials = left;
  const done = left <= MAT_EPS || maxHp - e.hp <= EPS;
  if (done && (e.repairedHp ?? 0) > 0) {
    ctx.events.push({ type: 'repaired', entityId: e.id, hp: e.repairedHp! });
    delete e.repairedHp;
  }
  if (left <= MAT_EPS) delete e.materials;
}

// ---------------------------------------------------------------- engineers

function movementOf(ctx: SimContext, e: Entity): Movement {
  return ctx.defs.units.get(e.defId)?.movement ?? 'road';
}

/** Edge distance within which this engineer counts as present at a structure. */
export function engineerRadius(ctx: SimContext, eng: Entity): number {
  return movementOf(ctx, eng) === 'road' ? ENGINEER_ROAD_RADIUS : ENGINEER_RADIUS;
}

function atSite(ctx: SimContext, eng: Entity, site: Entity): boolean {
  return distTo(eng.x, eng.y, site) <= engineerRadius(ctx, eng) + EPS;
}

/** Per structure: engineers standing at it ('building') and engineers assigned to it at all. */
function engineerCrews(ctx: SimContext): Map<EntityId, { present: number; assigned: number }> {
  const m = new Map<EntityId, { present: number; assigned: number }>();
  for (const e of Object.values(ctx.state.entities)) {
    if (!isEngineer(ctx, e) || e.hp <= 0 || e.deliverToId == null) continue;
    const site = ctx.state.entities[e.deliverToId];
    if (!site) continue;
    let c = m.get(site.id);
    if (!c) { c = { present: 0, assigned: 0 }; m.set(site.id, c); }
    c.assigned++;
    if (e.state === 'building' && atSite(ctx, e, site)) c.present++;
  }
  return m;
}

function spawnEngineer(ctx: SimContext, home: Entity, unitId: string): void {
  const def = ctx.defs.units.get(unitId);
  if (!def) return;
  let at: Vec2 = { x: home.x, y: home.y };
  if (def.movement !== 'air') at = nearestRoadTile(ctx.grid, ctx.defs, at) ?? at;
  const e = spawnUnit(ctx, home.side, unitId, at);
  e.homeId = home.id;
  e.deliverToId = null;
  e.state = 'idle';
  delete e.path;
  (home.engineers ??= []).push(e.id);
}

function maintainEngineers(ctx: SimContext, b: Entity): void {
  const def = ctx.defs.buildings.get(b.defId);
  if (!def || (def.kind !== 'hq' && def.kind !== 'barracks')) return;
  if (!def.engineerUnit || def.engineerCount <= 0) return;
  if (b.engineers === undefined) {
    b.engineers = [];
    for (let i = 0; i < def.engineerCount; i++) spawnEngineer(ctx, b, def.engineerUnit);
    b.engineerRebuild = 0;
    return;
  }
  // removeEntity keeps `engineers` free of dead ids.
  if (b.engineers.length >= def.engineerCount) { b.engineerRebuild = 0; return; }
  if ((b.engineerRebuild ?? 0) <= EPS) b.engineerRebuild = def.engineerRebuildTime;
  b.engineerRebuild! -= ctx.dt;
  if (b.engineerRebuild! <= EPS) {
    spawnEngineer(ctx, b, def.engineerUnit);
    b.engineerRebuild = b.engineers.length < def.engineerCount ? def.engineerRebuildTime : 0;
  }
}

function setPath(ctx: SimContext, e: Entity, path: Vec2[]): void {
  e.path = path;
  e.pathIndex = 0;
  e.pathVersion = ctx.grid.version;
}

/** Path to a spot next to the site, or null if this engineer can't get within its radius. */
function routeToSite(ctx: SimContext, eng: Entity, site: Entity): Vec2[] | null {
  const mv = movementOf(ctx, eng);
  if (mv === 'air') return [{ x: site.x, y: site.y }];
  if (mv === 'road') {
    const p = nearestRoadTile(ctx.grid, ctx.defs, { x: site.x, y: site.y });
    if (!p || distTo(p.x, p.y, site) > ENGINEER_ROAD_RADIUS + EPS) return null;
    if (Math.floor(eng.x) === Math.floor(p.x) && Math.floor(eng.y) === Math.floor(p.y)) return [p];
    return findPath(ctx.grid, ctx.defs, mv, { x: eng.x, y: eng.y }, p);
  }
  // ground: path into the footprint (the goal structure is enterable), stop once within radius
  return findPath(ctx.grid, ctx.defs, mv, { x: eng.x, y: eng.y }, { x: site.x, y: site.y });
}

function goIdle(eng: Entity): void {
  eng.state = 'idle';
  eng.deliverToId = null;
  eng.goalId = null;
  delete eng.path;
  eng.pathIndex = 0;
}

function siteAlive(ctx: SimContext, id: EntityId | null | undefined): Entity | null {
  if (id == null) return null;
  const e = ctx.state.entities[id];
  return e && e.hp > 0 && e.buildRemaining > 0 ? e : null;
}

function updateEngineer(ctx: SimContext, eng: Entity): void {
  const site = siteAlive(ctx, eng.deliverToId);
  if (eng.state === 'moving' || eng.state === 'building') {
    if (!site || site.side !== eng.side) { goIdle(eng); eng.repathAt = ctx.state.time; }
  }
  switch (eng.state) {
    case 'moving': {
      if (atSite(ctx, eng, site!)) { arrive(eng); return; }
      if (!eng.path || (movementOf(ctx, eng) !== 'air' && eng.pathVersion !== ctx.grid.version)) {
        const r = routeToSite(ctx, eng, site!);
        if (!r) { goIdle(eng); return; }
        setPath(ctx, eng, r);
      }
      const done = moveAlongPath(ctx, eng, entityStat(ctx, eng, 'speed'));
      if (atSite(ctx, eng, site!)) arrive(eng);
      else if (done) goIdle(eng); // arrived but out of reach
      return;
    }
    case 'building':
      if (!atSite(ctx, eng, site!)) { eng.state = 'moving'; delete eng.path; }
      return;
    default: {
      if (eng.state !== 'idle') goIdle(eng);
      if (ctx.state.time + EPS < (eng.repathAt ?? 0)) return;
      eng.repathAt = ctx.state.time + ENGINEER_DISPATCH_INTERVAL;
      dispatchEngineer(ctx, eng);
    }
  }
}

function arrive(eng: Entity): void {
  eng.state = 'building';
  delete eng.path;
  eng.pathIndex = 0;
}

function dispatchEngineer(ctx: SimContext, eng: Entity): void {
  const cands: { e: Entity; d: number }[] = [];
  for (const e of Object.values(ctx.state.entities)) {
    if (e.side !== eng.side || e.kind === 'unit' || e.hp <= 0 || e.buildRemaining <= 0) continue;
    cands.push({ e, d: Math.hypot(e.x - eng.x, e.y - eng.y) });
  }
  cands.sort((a, b) => a.d - b.d || a.e.id - b.e.id);
  for (const { e: site } of cands) {
    eng.deliverToId = site.id;
    eng.goalId = site.id;
    if (atSite(ctx, eng, site)) { arrive(eng); return; }
    const r = routeToSite(ctx, eng, site);
    if (!r) continue;
    eng.state = 'moving';
    setPath(ctx, eng, r);
    return;
  }
  eng.deliverToId = null;
  eng.goalId = null;
}

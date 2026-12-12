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
 * Crews (phase 13a, rules.construction.crews.enabled): construction progresses only while builders (units
 * with the 'build' ability, Entity.buildingAt = site) stand within CREW_RADIUS of the footprint edge;
 * speed = min(present, def.crew) / def.crew (buildTime = at the full crew). No builder present and none
 * assigned → stall 'engineer'. recruit: every tick, sites (by id) short of def.crew assigned builders take the
 * nearest free own builders (no order or a hold order, not guarding / retreating / building; ties by id).
 * Builders are driven by updateBuilder (from movement.updateUnits, so they move simultaneously with the rest).
 * Completion: guardAfter → builders (by id) become guards up to rules.guards.maxPerStructure (phase 16: structures
 * without weapons up to rules.construction.guardMaxNonCombat; terrain works none); the rest hold where they stand
 * (free to be recruited again).
 * 18a: recruitable = no order, a game-issued (system) hold, or a rally move — a player hold is never taken. Optional
 * rules.construction.crews.recruitRadius; a straight walk through danger is skipped; a full crew swaps a still-walking
 * auto-recruited member for a free builder ≥ CREW_SWAP_MARGIN tiles closer. A builder whose site vanished holds (system).
 *
 * Terrain works (phase 16, building kind 'terrain'): plan / site like any structure (crews, materials, plans — counted
 * against maxTerrainPlans), but never in the grid (no blocking, units may stand on the plan). Finished: 'built', the
 * crew is released (no guards), the entity is removed and its tiles become terrainWork.to (economy.completeTerrainWork).
 *
 * Plans (phase 14a, rules.construction.plans): `build` only marks a plan (Entity.planned, hp 0, not in the grid, hidden
 * from the enemy). Each tick a plan starts (economy.startPlan: hp, grid, 'constructionStarted') once planWaits() is
 * empty: a builder of its crew present (crews), some materials delivered (materials), no ground unit on the footprint.
 * Recruit / construct / trucks treat a plan as a site. A plan whose spot got built over (by an enemy) is refunded.
 *
 * All bookkeeping lives on entities (stalled, repairedHp, materials, engineers, buildingAt...), so saves are exact.
 */
import type { Entity, EntityId, SimContext, Vec2 } from './types';
import { findPath, nearestRoadTile } from './pathfinding';
import { type PathMode, nearestPassableTile, pathMode } from './terrain';
import { distTo } from './combat';
import { computePath, moveAlongPath, takePathRequest } from './movement';
import { cancelPlan, completeTerrainWork, spawnUnit, startPlan, terrainWorkAt } from './economy';
import { groundCost } from './grid';
import { entityAbilities, entityStat, entityWeapons, isTerrainWork, rtsRules } from './stats';
import { assignGuard, holdHere } from './orders';
import { type DangerView, dangerView, routeDangerous } from './danger';

/** Engineers count as present within this edge distance of the footprint (tiles). */
export const ENGINEER_RADIUS = 1.5;
/** Road engineers stop on the nearest road tile; they count as present within this distance. */
export const ENGINEER_ROAD_RADIUS = 3;
/** At most this many engineers speed up one structure. */
export const ENGINEER_MAX_CREW = 3;
/** Idle engineers look for work at most this often (seconds). */
export const ENGINEER_DISPATCH_INTERVAL = 0.5;
/** Phase 13a: builders count as present at a site within this edge distance of the footprint (tiles). */
export const CREW_RADIUS = 1.5;
/** Builders retry an unreachable site this often (s). */
const CREW_REPATH = 1;
/** Repair speed: materials consumed per second (a 100-unit truckload over the 1.5 s unload time). */
export const REPAIR_MATERIALS_PER_SEC = 100 / 1.5;

const EPS = 1e-9;
/** Tolerance for accumulated float error in materials bookkeeping. */
const MAT_EPS = 1e-6;

// ---------------------------------------------------------------- queries (also used by logistics)

function structureDef(ctx: SimContext, e: Entity): { buildTime: number; materials: number; crew: number } | undefined {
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
  if (e.kind === 'unit' || (e.hp <= 0 && !e.planned) || !materialsType(ctx)) return null;
  const have = e.materials ?? 0;
  if (e.buildRemaining > 0) {
    const def = structureDef(ctx, e);
    const req = materialsRequired(ctx, e);
    if (!def || req <= 0 || def.buildTime <= 0) return null;
    const units = Math.ceil((e.buildRemaining / def.buildTime) * req - have - MAT_EPS);
    return units > 0 ? { kind: 'construct', units } : null;
  }
  // Phase 17: a timed local upgrade waiting for materials (economy.upgradeStep takes them before repair does).
  const up = e.upgrading;
  if (up && up.materialsNeeded > 0) {
    const units = Math.ceil(up.materialsNeeded - have - MAT_EPS);
    if (units > 0) return { kind: 'construct', units };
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
  let builders: Map<EntityId, { present: number; assigned: number }> | null = null;
  if (rules.crews.enabled) {
    if (rules.crews.recruit) recruitCrews(ctx);
    builders = builderCrews(ctx);
  }
  for (const e of Object.values(ctx.state.entities)) {
    if (e.planned) { tryStartPlan(ctx, e); continue; }
    if (e.kind === 'unit' || e.hp <= 0) continue;
    if (e.buildRemaining > 0) progress(ctx, e, crews, builders);
    else if ((e.materials ?? 0) > 0) repair(ctx, e);
  }
}

// ---------------------------------------------------------------- plans (phase 14a)

/** What a plan still waits for: a builder at the site (crews), the first materials, units out of its footprint. */
export type PlanWait = 'builder' | 'materials' | 'units';

/**
 * The plan's footprint is (partly) taken by a structure (an enemy built there, unaware of it). Phase 16: or by a
 * started terrain work site (not in the grid).
 */
function planSpotTaken(ctx: SimContext, e: Entity): boolean {
  const t = e.tile!, g = ctx.grid;
  for (let y = Math.max(0, t.y); y < Math.min(g.height, t.y + t.h); y++) {
    for (let x = Math.max(0, t.x); x < Math.min(g.width, t.x + t.w); x++) if (g.occupancy[y * g.width + x] !== 0) return true;
  }
  return terrainWorkAt(ctx, t.x, t.y, t.w, t.h, e) !== null;
}

function inFootprint(e: Entity, x: number, y: number): boolean {
  const t = e.tile;
  return !!t && x >= t.x && x < t.x + t.w && y >= t.y && y < t.y + t.h;
}

/**
 * Phase 14a: start conditions of a plan not met yet (empty = it starts). Crews on: ≥ 1 builder of its crew present;
 * materials on (def.materials > 0): some materials delivered; no living ground unit (either side) in the footprint.
 */
export function planWaits(ctx: SimContext, e: Entity): PlanWait[] {
  const out: PlanWait[] = [];
  if (ctx.world.rules.construction.crews.enabled) {
    let present = false;
    for (const u of Object.values(ctx.state.entities)) {
      if (u.buildingAt === e.id && u.side === e.side && isBuilder(ctx, u) && !rearming(u) &&
          distTo(u.x, u.y, e) <= CREW_RADIUS + EPS) { present = true; break; }
    }
    if (!present) out.push('builder');
  }
  if (materialsRequired(ctx, e) > 0 && (e.materials ?? 0) <= MAT_EPS) out.push('materials');
  if (isTerrainWork(ctx, e)) return out; // phase 16: a terrain work does not block, units may stand on it
  for (const u of Object.values(ctx.state.entities)) {
    if (u.kind === 'unit' && u.layer === 'ground' && u.hp > 0 && inFootprint(e, u.x, u.y)) { out.push('units'); break; }
  }
  return out;
}

/** A plan whose conditions are met becomes a construction site (progress from the next tick); built over → refunded. */
function tryStartPlan(ctx: SimContext, e: Entity): void {
  if (planSpotTaken(ctx, e)) { cancelPlan(ctx, e); return; }
  if (planWaits(ctx, e).length) return;
  startPlan(ctx, e);
}

function stall(ctx: SimContext, e: Entity, reason: 'materials' | 'engineer'): void {
  if (e.stalled === reason) return;
  e.stalled = reason;
  ctx.events.push({ type: 'constructionStalled', entityId: e.id, reason });
}

type Crews = Map<EntityId, { present: number; assigned: number }>;

function progress(ctx: SimContext, e: Entity, crews: Crews | null, builders: Crews | null): void {
  const def = structureDef(ctx, e);
  if (!def || def.buildTime <= 0) { e.buildRemaining = 0; finished(ctx, e, builders); return; }
  let dtBuild = ctx.dt;
  if (builders) {
    // Phase 13a: speed = min(present, crew) / crew; extra volunteers don't speed it up.
    const c = builders.get(e.id);
    const crew = Math.max(1, def.crew);
    const present = Math.min(crew, c?.present ?? 0);
    if (present <= 0) {
      if (!c?.assigned) stall(ctx, e, 'engineer');
      return;
    }
    dtBuild *= present / crew;
  }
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
    finished(ctx, e, builders);
  }
}

function finished(ctx: SimContext, e: Entity, builders: Crews | null): void {
  ctx.events.push({ type: 'built', entityId: e.id });
  if (builders) releaseCrew(ctx, e);
  // Phase 16: a terrain work vanishes, its tiles change ('built' is its only event; the entity is gone after it).
  if (isTerrainWork(ctx, e)) completeTerrainWork(ctx, e);
}

function repair(ctx: SimContext, e: Entity): void {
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

/** Path mode (12a: land engineers leave roads and walk up to the site; rules.offRoad = false: legacy road / ground). */
function movementOf(ctx: SimContext, e: Entity): PathMode {
  const def = ctx.defs.units.get(e.defId);
  return def ? pathMode(ctx.world.rules, def) : 'road';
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
  // land (ground / mobility): path into the footprint (the goal structure is enterable), stop once within radius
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
  return e && (e.hp > 0 || !!e.planned) && e.buildRemaining > 0 ? e : null;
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

// ---------------------------------------------------------------- crews (phase 13a)

/** A unit with the 'build' ability (def.abilities or a grantAbility research). */
export function isBuilder(ctx: SimContext, e: Entity): boolean {
  return e.kind === 'unit' && e.hp > 0 && entityAbilities(ctx, e).includes('build');
}

/** The own site under construction e works at, or null. */
function crewSite(ctx: SimContext, e: Entity): Entity | null {
  const s = siteAlive(ctx, e.buildingAt);
  return s && s.kind !== 'unit' && s.side === e.side ? s : null;
}

function rearming(e: Entity): boolean {
  return e.state === 'retreating' || e.state === 'rearming';
}

/** Per site: builders standing at it (within CREW_RADIUS, not retreating) and builders assigned to it. */
function builderCrews(ctx: SimContext): Crews {
  const m: Crews = new Map();
  for (const e of Object.values(ctx.state.entities)) {
    if (e.buildingAt === undefined || !isBuilder(ctx, e)) continue;
    const site = crewSite(ctx, e);
    if (!site) continue;
    let c = m.get(site.id);
    if (!c) { c = { present: 0, assigned: 0 }; m.set(site.id, c); }
    c.assigned++;
    if (!rearming(e) && distTo(e.x, e.y, site) <= CREW_RADIUS + EPS) c.present++;
  }
  return m;
}

/**
 * Free to be recruited: a builder with no order (or just holding a spot), not guarding / retreating / building / in a squad.
 * Phase 17 (playtest #5): a move to a building rally point (order.rally) counts as free too.
 */
function recruitable(ctx: SimContext, e: Entity): boolean {
  if (e.buildingAt !== undefined || e.guardOf !== undefined || e.boarding !== undefined || rearming(e) || e.state === 'holding') return false;
  // 18a: only a system hold (spawn hold, released crew, site gone...) — an explicit player hold keeps the builder where it is.
  // 19a: a pool builder's plain move (order.crew) once it has arrived, too.
  if (e.order && !(e.order.type === 'hold' && e.order.system) && !(e.order.type === 'move' && (e.order.rally || (e.order.crew && e.order.arrived)))) return false;
  return isBuilder(ctx, e);
}

/** Sends e to work at the site (construct order / recruit): drops its order, guard duty, navigation. */
export function joinCrew(e: Entity, siteId: EntityId): void {
  delete e.order;
  delete e.guardOf;
  delete e.boarding; // 20a
  delete e.revealed;
  delete e.entrenchIdle;
  e.buildingAt = siteId;
  e.state = 'moving';
  clearNav(e);
}

function clearNav(e: Entity): void {
  delete e.path;
  e.pathIndex = 0;
  delete e.pathVersion;
  delete e.repathAt;
  e.goalId = null;
}

/** 19a: seconds an empty crew waits for a free builder within recruitRadius before one from farther away is taken. */
export const CREW_FAR_WAIT = 20;
/** 21a: ...and that one is at most this × recruitRadius away (RTS). */
export const CREW_FAR_MUL = 2;
/** 21a: a site whose crew / itself took enemy damage within this many seconds is under fire — the crew pulls back. */
export const CREW_FIRE_PAUSE = 20;
/** 21a: the crew of a site under fire waits this many tiles beyond its footprint edge, toward the nearest own building. */
export const CREW_PULLBACK = 5;

/** Pure per-tick memo: site id → last enemy hit on it or its crew (crewHitAt). Never affects outcomes. */
const fireMemo = new WeakMap<object, { tick: number; hit: Map<EntityId, number> }>();

/**
 * 21a (RTS, crews; playtest G: crews at a site under fire were wiped twice): the site or one of its crew members took enemy
 * damage (crewHitAt, combat.applyDamage) within CREW_FIRE_PAUSE s.
 */
export function underFire(ctx: SimContext, site: Entity): boolean {
  if (!rtsRules(ctx.world.rules) || !ctx.world.rules.construction.crews.enabled) return false;
  let m = fireMemo.get(ctx.state);
  if (!m || m.tick !== ctx.state.tick) {
    m = { tick: ctx.state.tick, hit: new Map() };
    for (const e of Object.values(ctx.state.entities)) {
      if (e.crewHitAt === undefined) continue;
      const id = e.kind === 'unit' ? e.buildingAt : e.id;
      if (id !== undefined) m.hit.set(id, Math.max(m.hit.get(id) ?? -Infinity, e.crewHitAt));
    }
    fireMemo.set(ctx.state, m);
  }
  const t = m.hit.get(site.id);
  return t !== undefined && ctx.state.time - t < CREW_FIRE_PAUSE - EPS;
}

/**
 * 21a: where the crew of site waits while it is under fire: CREW_PULLBACK tiles beyond the footprint edge toward the nearest
 * own completed building (ties: lower id), the nearest tile the builder can enter; null = no own building (stays).
 */
function fallbackSpot(ctx: SimContext, site: Entity, e: Entity): Vec2 | null {
  let best: Entity | null = null, bd = Infinity;
  for (const b of Object.values(ctx.state.entities)) {
    if (b === site || b.side !== site.side || b.kind !== 'building' || b.hp <= 0 || b.planned || b.buildRemaining > 0) continue;
    const d = Math.hypot(b.x - site.x, b.y - site.y);
    if (d < bd - EPS) { best = b; bd = d; }
  }
  if (!best || bd <= EPS) return null;
  const half = site.tile ? Math.max(site.tile.w, site.tile.h) / 2 : 0;
  const k = Math.min(bd, half + CREW_PULLBACK) / bd;
  const g = ctx.grid;
  const p = {
    x: Math.min(g.width - 0.5, Math.max(0.5, site.x + (best.x - site.x) * k)),
    y: Math.min(g.height - 0.5, Math.max(0.5, site.y + (best.y - site.y) * k)),
  };
  const t = nearestPassableTile(g, ctx.defs, movementOf(ctx, e), p);
  return t ? { x: Math.floor(t.x) + 0.5, y: Math.floor(t.y) + 0.5 } : null;
}

/** 18a: a free builder this much closer (tiles) to a site replaces an auto-recruited crew member still walking there. */
export const CREW_SWAP_MARGIN = 10;

/**
 * Sites (by id) short of their crew take the nearest free own builders (ties by id). Deterministic.
 * 18a: only builders within rules.construction.crews.recruitRadius (straight line; missing = any) whose straight walk
 * to the site doesn't cross the side's danger (logistics marks / visible enemy towers and dug-in units, danger.ts);
 * a site whose crew is full but has an auto-recruited member still walking (not at the site) swaps him for a free
 * builder at least CREW_SWAP_MARGIN tiles closer (the released one holds where he is — free for other sites).
 */
function recruitCrews(ctx: SimContext): void {
  const ents = Object.values(ctx.state.entities);
  const sites = ents.filter((e) => e.kind !== 'unit' && (e.hp > 0 || e.planned) && e.buildRemaining > 0);
  if (!sites.length) return;
  const crewOf = new Map<EntityId, Entity[]>();
  for (const e of ents) {
    if (e.buildingAt === undefined || !isBuilder(ctx, e) || !crewSite(ctx, e)) continue;
    const c = crewOf.get(e.buildingAt);
    if (c) c.push(e); else crewOf.set(e.buildingAt, [e]);
  }
  const radius = ctx.world.rules.construction.crews.recruitRadius ?? Infinity;
  const views = new Map<Entity['side'], DangerView>();
  const safe = (e: Entity, site: Entity): boolean => {
    let v = views.get(e.side);
    if (!v) { v = dangerView(ctx, e.side); views.set(e.side, v); }
    return !routeDangerous(v, e.layer, e, [{ x: site.x, y: site.y }]);
  };
  let free: Entity[] | null = null;
  // 22a (RTS; playtest I: uneven crews): sites short of builders now; a free builder goes to the nearest of them — another site
  // skips it when one of these is CREW_SWAP_MARGIN tiles closer to it (and within recruitRadius)
  const rts = rtsRules(ctx.world.rules);
  const needy = rts ? sites.filter((x) => !underFire(ctx, x) && Math.max(1, structureDef(ctx, x)?.crew ?? 1) > (crewOf.get(x.id)?.length ?? 0)) : [];
  const closerNeed = (b: Entity, site: Entity, d: number): boolean =>
    needy.some((x) => x !== site && x.side === b.side && crewOf.get(x.id)?.length !== Math.max(1, structureDef(ctx, x)?.crew ?? 1) &&
      Math.hypot(b.x - x.x, b.y - x.y) + CREW_SWAP_MARGIN <= Math.min(d, radius) + EPS && safe(b, x));
  for (const site of sites) {
    const crew = crewOf.get(site.id) ?? [];
    if (underFire(ctx, site)) continue; // 21a: no new builders into a site under fire
    const want = Math.max(1, structureDef(ctx, site)?.crew ?? 1) - crew.length;
    const walking = crew.filter((m) => m.crewAuto && (rearming(m) || distTo(m.x, m.y, site) > CREW_RADIUS + EPS));
    if (want <= 0 && !walking.length) continue;
    free ??= ents.filter((e) => recruitable(ctx, e));
    const cands = free.filter((e) => e.side === site.side && e.buildingAt === undefined)
      .map((e) => ({ e, d: Math.hypot(e.x - site.x, e.y - site.y) }))
      .filter((c) => c.d <= radius + EPS)
      .sort((a, b) => a.d - b.d || a.e.id - b.e.id);
    let i = 0;
    const next = (maxD = Infinity): Entity | null => {
      while (i < cands.length && cands[i].d <= maxD + EPS) {
        const { e: c, d } = cands[i++];
        if (rts && closerNeed(c, site, d)) continue; // 22a
        if (safe(c, site)) return c;
      }
      return null;
    };
    let got = 0;
    for (let k = 0; k < want; k++) {
      const c = next();
      if (!c) break;
      joinCrew(c, site.id);
      c.crewAuto = true;
      got++;
    }
    // 19a (playtest C: a first depot far from the base sat at 10 % for ~120 s): an empty crew with no free builder within
    // recruitRadius for CREW_FAR_WAIT s takes the nearest free (safe) builder at any distance.
    // 22a (RTS; playtest I: a 2-builder site worked with 1 for minutes while idle builders stood just beyond the radius): a
    // short crew (not only an empty one) waits CREW_FAR_WAIT s, then takes the nearest free builder within CREW_FAR_MUL ×.
    if (radius < Infinity && want > 0 && (!crew.length || rtsRules(ctx.world.rules)) && !got) {
      site.crewWaitSince ??= ctx.state.time;
      if (ctx.state.time - site.crewWaitSince + EPS >= CREW_FAR_WAIT) {
        // 21a (playtest G: builders walked 160 tiles alone through contested ground and died): at most CREW_FAR_MUL ×
        // recruitRadius away, never into a site under fire
        const far = free.filter((e) => e.side === site.side && e.buildingAt === undefined)
          .map((e) => ({ e, d: Math.hypot(e.x - site.x, e.y - site.y) }))
          .filter((c) => !rtsRules(ctx.world.rules) || (c.d <= CREW_FAR_MUL * radius + EPS && !underFire(ctx, site)))
          .sort((a, b) => a.d - b.d || a.e.id - b.e.id)
          .find((c) => safe(c.e, site));
        if (far) { joinCrew(far.e, site.id); far.e.crewAuto = true; delete site.crewWaitSince; }
      }
    } else if (site.crewWaitSince !== undefined) delete site.crewWaitSince;
    if (want > 0) continue;
    // Full crew: swap the farthest walking auto-recruits for clearly closer free builders.
    walking.sort((a, b) => Math.hypot(b.x - site.x, b.y - site.y) - Math.hypot(a.x - site.x, a.y - site.y) || a.id - b.id);
    for (const m of walking) {
      const c = next(Math.hypot(m.x - site.x, m.y - site.y) - CREW_SWAP_MARGIN);
      if (!c) break;
      delete m.buildingAt;
      delete m.crewAuto;
      if (!rearming(m)) holdHere(m, true);
      joinCrew(c, site.id);
      c.crewAuto = true;
      // 22a (RTS; playtest H: bumped builders stood on a system hold mid-route): free for the next sites at once (this pass)
      if (rtsRules(ctx.world.rules) && !rearming(m)) free.push(m);
    }
  }
}

/**
 * Completion: builders become guards (guardAfter, up to maxPerStructure), the rest hold where they stand.
 * 14a.4: at least guardKeepBuilders of the crew (the highest ids) stay free for the next site.
 */
function releaseCrew(ctx: SimContext, site: Entity): void {
  delete site.crewWaitSince;
  delete site.crewFallback;
  delete site.crewHitAt;
  const rules = ctx.world.rules;
  const ents = Object.values(ctx.state.entities);
  let guards = 0;
  for (const e of ents) if (e.kind === 'unit' && e.guardOf === site.id) guards++;
  // Phase 16: a terrain work gets no guards; a structure without weapons at most guardMaxNonCombat.
  const canGuard = rules.construction.crews.guardAfter && rules.guards.enabled && !isTerrainWork(ctx, site);
  const gm = rules.construction.guardMaxNonCombat;
  const maxGuards = gm !== undefined && entityWeapons(ctx, site).length === 0
    ? Math.min(gm, rules.guards.maxPerStructure) : rules.guards.maxPerStructure;
  let crew = 0;
  for (const e of ents) if (e.kind === 'unit' && e.buildingAt === site.id && e.hp > 0) crew++;
  let toGuard = Math.max(0, crew - rules.construction.guardKeepBuilders);
  for (const e of ents) {
    if (e.kind !== 'unit' || e.buildingAt !== site.id) continue;
    delete e.buildingAt;
    delete e.crewAuto;
    if (e.hp <= 0) continue;
    if (canGuard && toGuard > 0 && guards < maxGuards) { assignGuard(e, site.id); guards++; toGuard--; continue; }
    if (rearming(e)) continue; // keeps retreating, then back to its behavior
    holdHere(e, true); // 18a: a system hold — free for the next recruit
  }
}

/** Nearest passable tile centre just outside the plan's footprint, straight out of one of its sides (ties: W, E, N, S). */
function planExit(ctx: SimContext, site: Entity, e: Entity): Vec2 | null {
  const t = site.tile!;
  const cx = Math.min(t.x + t.w - 0.5, Math.max(t.x + 0.5, Math.floor(e.x) + 0.5));
  const cy = Math.min(t.y + t.h - 0.5, Math.max(t.y + 0.5, Math.floor(e.y) + 0.5));
  const opts: Vec2[] = [{ x: t.x - 0.5, y: cy }, { x: t.x + t.w + 0.5, y: cy }, { x: cx, y: t.y - 0.5 }, { x: cx, y: t.y + t.h + 0.5 }];
  let best: Vec2 | null = null, bd = Infinity;
  for (const p of opts) {
    if (groundCost(ctx.grid, ctx.defs, p.x, p.y) === null) continue;
    const d = Math.hypot(p.x - e.x, p.y - e.y);
    if (d < bd - EPS) { best = p; bd = d; }
  }
  return best;
}

/** 21a: a crew member walks to its site's fallback spot fb (goalId = -site id: a path of its own) and waits there. */
function pullBack(ctx: SimContext, e: Entity, fb: Vec2, site: Entity): void {
  if (Math.hypot(fb.x - e.x, fb.y - e.y) <= 0.5) { if (e.state !== 'idle') clearNav(e); e.state = 'idle'; return; }
  e.state = 'moving';
  const goal = -site.id;
  const st = ctx.state;
  const needPath = e.pathVersion === undefined || e.goalId !== goal || e.pathVersion !== ctx.grid.version ||
    (!e.path && st.time >= (e.repathAt ?? 0) - EPS);
  if (needPath && (e.layer === 'air' || takePathRequest(ctx))) {
    e.path = computePath(ctx, e, fb) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = goal;
    e.repathAt = st.time + CREW_REPATH;
  }
  if (!e.path) { e.state = 'idle'; return; }
  if (moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'))) { clearNav(e); e.state = 'idle'; }
}

/**
 * Builder movement (movement.updateUnits, instead of its behavior): walk to the site, stand within
 * CREW_RADIUS ('building'; its weapons still fire). Returns false (buildingAt dropped) when the site is gone /
 * finished / crews are off: the unit goes back to its behavior.
 */
export function updateBuilder(ctx: SimContext, e: Entity): boolean {
  const on = ctx.world.rules.construction.crews.enabled;
  const site = on ? crewSite(ctx, e) : null;
  if (!site) {
    delete e.buildingAt;
    delete e.crewAuto;
    // 18a (playtest B1: a builder whose plan was sold marched off toward the enemy HQ): the site is gone — hold where it
    // stands (a system hold: free for the next recruit) instead of falling back to its assault behaviour.
    if (on && !rearming(e)) { holdHere(e, true); return true; }
    e.state = 'moving';
    clearNav(e);
    return false;
  }
  // 14a: a builder standing on its own plan steps out of the footprint (the plan can't start with units on it).
  if (site.planned && e.layer === 'ground' && inFootprint(site, e.x, e.y) && !isTerrainWork(ctx, site)) {
    const exit = planExit(ctx, site, e);
    if (exit) {
      e.state = 'moving';
      e.path = [exit]; e.pathIndex = 0; e.pathVersion = ctx.grid.version; e.goalId = site.id;
      moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
      return true;
    }
  }
  // 21a: the site / its crew is under fire — wait at the fallback spot until CREW_FIRE_PAUSE s pass without enemy damage
  if (underFire(ctx, site)) {
    site.crewFallback ??= fallbackSpot(ctx, site, e) ?? undefined;
    const fb = site.crewFallback;
    if (fb) { pullBack(ctx, e, fb, site); return true; }
  } else if (site.crewFallback) delete site.crewFallback;
  if (distTo(e.x, e.y, site) <= CREW_RADIUS + EPS) {
    if (e.state !== 'building') { clearNav(e); e.state = 'building'; }
    return true;
  }
  e.state = 'moving';
  const st = ctx.state;
  const air = e.layer === 'air';
  const needPath = e.pathVersion === undefined || e.goalId !== site.id ||
    (!air && e.pathVersion !== ctx.grid.version) || (!e.path && st.time >= (e.repathAt ?? 0) - EPS);
  if (needPath && (air || takePathRequest(ctx))) {
    e.path = computePath(ctx, e, { x: site.x, y: site.y }) ?? undefined;
    e.pathIndex = 0;
    e.pathVersion = ctx.grid.version;
    e.goalId = site.id;
    e.repathAt = st.time + CREW_REPATH;
  }
  if (!e.path) { e.state = 'idle'; return true; }
  moveAlongPath(ctx, e, entityStat(ctx, e, 'speed'));
  return true;
}

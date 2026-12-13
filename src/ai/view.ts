/**
 * buildAiView(sim, side): compact summary of the game for one side's AI (see AiView).
 * Read-only on the simulation: only queries stats/grid/pathfinding, never mutates state.
 */
import type { Layer, Side } from '../core/schema';
import type { Command, Entity, EntityKind, SimContext } from '../core/types';
import { canPlace } from '../core/grid';
import { unitMobility } from '../core/terrain';
import { findPath, nearestRoadTile } from '../core/pathfinding';
import { computeVisibility } from '../core/visibility';
import { distTo, entityDist } from '../core/combat';
import { CREW_RADIUS, planWaits } from '../core/construction';
import { attackLanes, lanePaths, routePath } from './lanes';
import {
  effectiveStealth, entityAbilities, entityStat, entityWeapons, fuelRuleOn, getDef, hasInfiniteAmmo, isUnlocked, makeStatContext, weaponAmmoTypes, weaponStat, weaponTargets,
} from '../core/stats';
import type {
  AiArmyUnit, AiBuildingInfo, AiEnemyGroup, AiFuelInfo, AiLocalUpgradeInfo, AiResearchInfo, AiSimRef, AiSpot, AiSquad, AiStructure,
  AiLogiTruck, AiTowerInfo, AiTruck, AiUnitInfo, AiView, Dps,
} from './types';

/** A tower must be this close (tiles, centre to road tile centre) to a road for trucks to resupply it. */
const ROAD_REACH = 2.5;
const MAX_TOWER_SPOTS = 5;
const MAX_BASE_SPOTS = 2;
const MAX_BUILDING_SPOTS = 2;
const MAX_STRUCTURES = 24;
const MAX_STRUCTURES_RTS = 72; // phase 18c: RTS worlds (crews / timed production): 16 depots + factories + plans alone passed 24 and the newest vanished from the view
const MAX_GROUPS = 6;
const MAX_SQUADS = 3;
const MAX_SQUAD_IDS = 6;
const MAX_RESOURCE_SPOTS = 2;
const MAX_ARMY = 160;
const GROUP_RADIUS = 4;

export const opponentOf = (side: Side): Side => (side === 'player' ? 'enemy' : 'player');

const r0 = (n: number) => Math.round(n);
const r1 = (n: number) => Math.round(n * 10) / 10;

function statCtx(sim: AiSimRef): SimContext {
  return makeStatContext(sim.world, sim.defs, sim.grid, sim.state);
}

/** Minimal entity to query effective def stats (global research of `side` applied, no local upgrades). */
function probe(side: Side, kind: EntityKind, defId: string): Entity {
  return {
    id: 0, kind, defId, side, x: 0, y: 0, layer: 'ground', hp: 0, angle: 0,
    weapons: [], ammo: {}, upgrades: [], buildRemaining: 0,
  };
}

/** armor class -> layers it occurs in (aircraft armor = air; everything else ground) */
export function armorLayers(sim: AiSimRef): Map<string, Set<Layer>> {
  const m = new Map<string, Set<Layer>>();
  const add = (ac: string, l: Layer) => { if (!m.has(ac)) m.set(ac, new Set()); m.get(ac)!.add(l); };
  for (const a of sim.world.armorClasses) m.set(a.id, new Set());
  for (const u of sim.world.units) add(u.armorClass, u.movement === 'air' ? 'air' : 'ground');
  for (const t of sim.world.towers) add(t.armorClass, 'ground');
  for (const b of sim.world.buildings) add(b.armorClass, 'ground');
  for (const s of m.values()) if (!s.size) s.add('ground');
  return m;
}

/** Effective dps of an entity (or a def probe) against every armor class it can hit. */
export function entityDps(ctx: SimContext, e: Entity, layers: Map<string, Set<Layer>>): { dps: Dps; range: number } {
  const dps: Dps = {};
  let range = 0;
  const det = entityStat(ctx, e, 'detectionRange');
  for (const w of entityWeapons(ctx, e)) {
    const targets = weaponTargets(ctx, e, w);
    const ammo = weaponAmmoTypes(ctx, e, w);
    const reload = weaponStat(ctx, e, w, 'reloadTime');
    const acc = weaponStat(ctx, e, w, 'accuracy');
    const mul = weaponStat(ctx, e, w, 'damageMul');
    range = Math.max(range, Math.min(weaponStat(ctx, e, w, 'range'), det));
    for (const [ac, ls] of layers) {
      if (!targets.some((l) => ls.has(l))) continue;
      let best = 0;
      for (const a of ammo) {
        const ad = ctx.defs.ammoTypes.get(a);
        if (ad) best = Math.max(best, ad.damage * (ad.vsArmor[ac] ?? 1));
      }
      const v = (best * mul * acc) / reload;
      if (v > 0) dps[ac] = (dps[ac] ?? 0) + v;
    }
  }
  // (negligible damage, under 0.5/s, is left out to keep the view small)
  for (const k of Object.keys(dps)) {
    if (dps[k] < 0.5) delete dps[k];
    else dps[k] = dps[k] >= 10 ? r0(dps[k]) : r1(dps[k]);
  }
  return { dps, range: r1(range) };
}

/** Phase 15: [range, minRange, scatter] of e's longest-range indirect weapon, or undefined. */
function indirectInfo(ctx: SimContext, e: Entity): [number, number, number] | undefined {
  let out: [number, number, number] | undefined;
  for (const w of entityWeapons(ctx, e)) {
    const d = ctx.defs.weapons.get(w);
    if (!d?.indirect) continue;
    const r = weaponStat(ctx, e, w, 'range');
    if (!out || r > out[0]) out = [r1(r), r1(d.minRange), r1(weaponStat(ctx, e, w, 'scatter'))];
  }
  return out;
}

function upgradeSummary(sim: AiSimRef, id: string): string {
  const up = sim.defs.upgrades.get(id);
  if (!up) return '';
  const fx = up.effects.map((f) => {
    switch (f.type) {
      case 'stat': return `${f.stat} ${f.op === 'mul' ? 'x' : '+'}${f.value}`;
      case 'addWeapon': return `+weapon ${f.weaponId}`;
      case 'addTargetLayer': return `+target ${f.layer}`;
      case 'addAmmoType': return `+ammo ${f.ammoTypeId}`;
      case 'unlock': return `unlock ${f.defId}`;
      case 'grantAbility': return `+order ${f.ability}`;
    }
  }).join(', ');
  if (up.effects.every((f) => f.type === 'unlock')) return fx;
  const who = up.appliesTo.ids.length ? up.appliesTo.ids.join(',') : up.appliesTo.kind === 'any' ? 'all' : `all ${up.appliesTo.kind}s`;
  return `${who}: ${fx}`;
}

function isHq(sim: AiSimRef, e: Entity): boolean {
  return e.kind === 'building' && sim.defs.buildings.get(e.defId)?.kind === 'hq';
}

function hqOf(sim: AiSimRef, side: Side): Entity | undefined {
  for (const k in sim.state.entities) {
    const e = sim.state.entities[k];
    if (e.side === side && isHq(sim, e)) return e;
  }
  return undefined;
}

/** Is tile (x, y) in `side`'s half of the map: its build zone, or nearer to its HQ when there are no zones. */
function zoneTest(sim: AiSimRef, side: Side): (x: number, y: number) => boolean {
  const zones = sim.world.map.buildZones.filter((z) => z.side === side).map((z) => z.rect);
  if (zones.length) {
    return (x, y) => zones.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
  }
  const mine = hqOf(sim, side), theirs = hqOf(sim, opponentOf(side));
  if (!mine) return () => true;
  if (!theirs) return () => true;
  return (x, y) => Math.hypot(x + 0.5 - mine.x, y + 0.5 - mine.y) <= Math.hypot(x + 0.5 - theirs.x, y + 0.5 - theirs.y);
}

/** Road routes from the opponent's spawns to my HQ: tile index -> weight. Cached per grid version. */
const routeCache = new WeakMap<object, { key: string; heat: Map<number, number> }>();
function routeHeat(sim: AiSimRef, side: Side, hq: Entity | undefined): Map<number, number> {
  const key = `${side}|${sim.grid.version}|${hq?.id ?? 0}`;
  const c = routeCache.get(sim.grid);
  if (c && c.key === key) return c.heat;
  const heat = new Map<number, number>();
  if (hq) {
    for (const sp of sim.world.map.spawns) {
      if (sp.side === side) continue;
      const path = findPath(sim.grid, sim.defs, 'road', { x: sp.x, y: sp.y }, { x: hq.x, y: hq.y });
      for (const p of path ?? []) {
        const i = Math.floor(p.y) * sim.grid.width + Math.floor(p.x);
        heat.set(i, Math.min(6, (heat.get(i) ?? 0) + 3));
      }
    }
  }
  routeCache.set(sim.grid, { key, heat });
  return heat;
}

/** Picks up to n items in order, skipping ones within `gap` tiles (Chebyshev) of an already picked one. */
function spread<T extends { x: number; y: number }>(sorted: T[], n: number, gap: number): T[] {
  const out: T[] = [];
  for (const s of sorted) {
    if (out.length >= n) break;
    if (out.some((o) => Math.max(Math.abs(o.x - s.x), Math.abs(o.y - s.y)) < gap)) continue;
    out.push(s);
  }
  return out;
}

function queueItem(c: Command): string {
  switch (c.type) {
    case 'build': return `build:${c.defId}:${c.x}:${c.y}`;
    case 'research': return `research:${c.upgradeId}`;
    case 'spawnUnit': return `unit:${c.unitId}`;
    case 'upgradeEntity': return `up:${c.upgradeId}:${c.entityId}`;
    default: return c.type;
  }
}

function countInto(rec: Record<string, number>, key: string, n = 1): void {
  rec[key] = (rec[key] ?? 0) + n;
}

export function buildAiView(sim: AiSimRef, side: Side): AiView {
  const { world, defs, grid, state } = sim;
  const ctx = statCtx(sim);
  const opp = opponentOf(side);
  const me = state.sides[side];
  const layers = armorLayers(sim);
  const airArmor = [...layers].filter(([, l]) => l.has('air')).map(([ac]) => ac);
  const hq = hqOf(sim, side);
  const enemyHq = hqOf(sim, opp);
  const inMyZone = zoneTest(sim, side);

  const all = Object.values(state.entities).sort((a, b) => a.id - b.id);
  const mineAll = all.filter((e) => e.side === side);
  const theirsAll = all.filter((e) => e.side === opp);
  // phase 10a: under fog of war the AI knows only the opponent entities its side sees (no memory)
  const fog = world.rules.fog;
  const seen = fog !== 'off' ? computeVisibility(sim, side, fog).entities : null;
  // phase 13c: without fog a hidden camouflaged structure is still unknown unless one of mine detects it
  const detects = (t: Entity) => {
    const stealth = effectiveStealth(ctx, t);
    return mineAll.some((o) => o.hp > 0 && o.buildRemaining <= 0 && entityStat(ctx, o, 'detectionAccuracy') >= stealth &&
      entityDist(o, t) <= entityStat(ctx, o, 'detectionRange'));
  };
  const theirs = seen ? theirsAll.filter((e) => seen.has(e.id))
    : theirsAll.filter((e) => e.kind === 'unit' || effectiveStealth(ctx, e) <= 0 || detects(e));

  // ---- who the opponent is shooting at (being hit is known even from hidden shooters)
  const attacked = new Set<number>();
  for (const e of theirsAll) for (const w of e.weapons) if (w.targetId != null) attacked.add(w.targetId);

  // phase 23c: the heavy (bulkOnly, roadOnly) truck of the world, if any
  const heavyDef = world.units.find((u) => u.behavior === 'supply' && u.bulkOnly && u.movement !== 'air' && isUnlocked(ctx, side, u.id));
  // ---- my structures
  const structures: AiStructure[] = [];
  const myUnits: Record<string, number> = {};
  const squadCl: { sx: number; sy: number; n: number; ids: number[]; types: Record<string, number>; dug: number }[] = [];
  let buildingIncome = 0;
  const army: AiArmyUnit[] = [];
  const fuelType = fuelRuleOn(world.rules) ? world.rules.fuel.ammoType : undefined;
  for (const e of mineAll) {
    if (e.kind === 'unit') {
      const u = defs.units.get(e.defId);
      if (u && u.behavior !== 'supply' && u.behavior !== 'engineer') {
        countInto(myUnits, e.defId);
        if (e.layer === 'ground' && army.length < MAX_ARMY) {
          const a: AiArmyUnit = { id: e.id, def: e.defId, x: r0(e.x), y: r0(e.y) };
          if (attacked.has(e.id)) a.hit = true;
          if (e.state === 'retreating' || e.state === 'rearming') a.away = true;
          else if (e.state === 'holding' || e.state === 'entrenched' || e.order?.type === 'entrench') a.held = true;
          const o = e.order;
          if (entityAbilities(ctx, e).includes('build')) { a.bld = true; if (e.buildingAt !== undefined) a.at = e.buildingAt; }
          if (fuelType && e.fuel !== undefined && u.fuel > 0) a.f = r0(e.fuel);
          if (o) {
            a.o = o.type === 'move' ? (o.attack ? 'a' : 'm') : o.type === 'hold' ? 'h' : o.type === 'attack' ? 't' : 'e';
            if (o.type === 'move' && o.arrived) a.arr = true;
          } else if (e.guardOf !== undefined) a.o = 'g';
          const cap = entityStat(ctx, e, 'ammoCapacity');
          let have = 0;
          for (const k in e.ammo) have += e.ammo[k];
          if ((cap > 0 && !hasInfiniteAmmo(ctx, e) && entityWeapons(ctx, e).length && have <= 0.25 * cap) ||
              (fuelType && e.fuel !== undefined && u.fuel > 0 && e.fuel <= 0.3 * u.fuel)) a.lw = true;
          army.push(a);
        }
        if (e.layer === 'ground') {
          let c = squadCl.find((c) => Math.hypot(c.sx / c.n - e.x, c.sy / c.n - e.y) <= GROUP_RADIUS);
          if (!c) { c = { sx: 0, sy: 0, n: 0, ids: [], types: {}, dug: 0 }; squadCl.push(c); }
          c.sx += e.x; c.sy += e.y; c.n++;
          c.ids.push(e.id);
          countInto(c.types, e.defId);
          if (e.state === 'entrenched') c.dug++;
        }
      }
      continue;
    }
    if (e.buildRemaining <= 0) buildingIncome += defs.buildings.get(e.defId)?.income ?? 0;
    const def = getDef(ctx, e);
    const maxHp = entityStat(ctx, e, 'hp');
    const s: AiStructure = { id: e.id, def: e.defId, x: r0(e.x - 0.5), y: r0(e.y - 0.5), hp: r0((100 * e.hp) / Math.max(1, maxHp)) };
    const b = defs.buildings.get(e.defId);
    let ammo = 0;
    for (const k in e.ammo) ammo += e.ammo[k];
    if (b?.kind === 'factory') {
      s.producing = e.producing ?? null;
      s.stock = r0((100 * ammo) / Math.max(1, entityStat(ctx, e, 'storage')));
    } else if (!hasInfiniteAmmo(ctx, e) && def.weapons.length) {
      const cap = entityStat(ctx, e, 'ammoCapacity');
      if (cap > 0) s.ammo = r0((100 * ammo) / cap);
    }
    if (e.planned) { delete s.hp; s.plan = planWaits(ctx, e); } // 14a: own plan, what it waits for
    if (e.buildRemaining > 0) {
      s.building = true;
      const bt = (def as { buildTime?: number }).buildTime ?? 0;
      if (bt > 0) s.done = r0(100 * (1 - e.buildRemaining / bt));
      if (world.rules.construction.crews.enabled) {
        let n = 0;
        for (const u of mineAll) if (u.buildingAt === e.id && u.hp > 0 && distTo(u.x, u.y, e) <= CREW_RADIUS + 1e-9) n++;
        s.crew = `${n}/${(def as { crew?: number }).crew ?? 1}`;
      }
    }
    if (attacked.has(e.id)) s.attacked = true;
    if (e.upgrades.length) s.ups = [...e.upgrades];
    if (e.extraTrucks) s.xt = e.extraTrucks;
    if (e.upgrading) s.upg = true;
    if (e.stockTarget !== undefined) s.tgt = e.stockTarget;
    // phase 23c: supply link / priority, and (heavy trucks in the world) how far a storage is from a road
    if (e.supplyLink !== undefined) s.ln = e.supplyLink;
    if (e.supplyPriority) s.pr = e.supplyPriority === 'high' ? 'h' : 'l';
    if (heavyDef && !e.planned && (b?.kind === 'depot' || b?.kind === 'factory' || b?.kind === 'airfield')) {
      const rt = nearestRoadTile(grid, defs, { x: e.x, y: e.y }, 12);
      s.rd = rt ? r1(Math.max(0, distTo(rt.x + 0.5, rt.y + 0.5, e))) : 99;
    }
    structures.push(s);
  }
  // when trimming keep buildings (HQ, factories, launch buildings: the AI acts on them), then attacked / damaged towers
  const isBuilding = (s: AiStructure) => Number(defs.buildings.has(s.def));
  const rtsView = world.rules.construction.crews.enabled || world.rules.production.enabled;
  // phase 18c: unfinished sites / plans stay in the view first
  structures.sort((a, b) => (rtsView ? Number(!!(b.building || b.plan)) - Number(!!(a.building || a.plan)) : 0) || isBuilding(b) - isBuilding(a) || Number(!!b.attacked) - Number(!!a.attacked) || (a.hp ?? 100) - (b.hp ?? 100) || a.id - b.id);
  structures.length = Math.min(structures.length, rtsView ? MAX_STRUCTURES_RTS : MAX_STRUCTURES);
  structures.sort((a, b) => a.id - b.id);
  for (const s of structures) if (s.hp === 100) delete s.hp; // undamaged: left out (keeps the view small)

  // ---- visible opponent units
  const observers = mineAll.filter((e) => e.buildRemaining <= 0).map((e) => ({
    x: e.x, y: e.y, r: entityStat(ctx, e, 'detectionRange'), acc: entityStat(ctx, e, 'detectionAccuracy'),
  }));
  const eUnits: Record<string, number> = {};
  const byArmor: Record<string, number> = {};
  let air = 0;
  const airIds: number[] = [];
  const raw: { x: number; y: number; air: boolean; def: string }[] = [];
  for (const e of theirs) {
    if (e.kind !== 'unit') continue;
    const u = defs.units.get(e.defId);
    if (!u || u.behavior === 'supply' || u.behavior === 'engineer') continue;
    const stealth = effectiveStealth(ctx, e);
    if (stealth > 0 && !observers.some((o) => o.acc >= stealth && Math.hypot(o.x - e.x, o.y - e.y) <= o.r)) continue;
    countInto(eUnits, e.defId);
    countInto(byArmor, u.armorClass);
    if (e.layer === 'air') { air++; airIds.push(e.id as number); }
    raw.push({ x: e.x, y: e.y, air: e.layer === 'air', def: e.defId });
  }
  const clusters: { sx: number; sy: number; n: number; air: boolean; types: Record<string, number> }[] = [];
  for (const u of raw) {
    let c = clusters.find((c) => c.air === u.air && Math.hypot(c.sx / c.n - u.x, c.sy / c.n - u.y) <= GROUP_RADIUS);
    if (!c) { c = { sx: 0, sy: 0, n: 0, air: u.air, types: {} }; clusters.push(c); }
    c.sx += u.x; c.sy += u.y; c.n++;
    countInto(c.types, u.def);
  }
  clusters.sort((a, b) => b.n - a.n);
  const groups: AiEnemyGroup[] = clusters.slice(0, MAX_GROUPS).map((c) => {
    const x = r0(c.sx / c.n), y = r0(c.sy / c.n);
    const g: AiEnemyGroup = { x, y, n: c.n, types: c.types };
    if (c.air) g.air = true;
    if (inMyZone(Math.min(grid.width - 1, Math.max(0, x)), Math.min(grid.height - 1, Math.max(0, y)))) g.near = true;
    return g;
  });

  // ---- opponent towers / anti-air; supply units and key buildings (targets for attack orders)
  const eTowers: Record<string, number> = {};
  let antiAir = 0;
  let eStructs = 0;
  const trucks: [number, number, number][] = [];
  const truckDefs = new Set<string>();
  const tpos: [number, number, number][] = [];
  for (const e of theirs) {
    if (e.kind === 'unit' && defs.units.get(e.defId)?.behavior === 'supply' && e.layer === 'ground' && e.hp > 0 && effectiveStealth(ctx, e) <= 0) {
      trucks.push([e.id, r0(e.x), r0(e.y)]);
      truckDefs.add(e.defId);
    }
  }
  const KIND_RANK: Record<string, number> = { hq: 0, factory: 1, depot: 2, airfield: 3 };
  const bldgs = theirs.filter((e) => e.kind === 'building' && e.buildRemaining <= 0 && e.hp > 0)
    .map((e) => ({ e, k: defs.buildings.get(e.defId)?.kind ?? 'other' }))
    .sort((a, b) => (KIND_RANK[a.k] ?? 9) - (KIND_RANK[b.k] ?? 9) || a.e.id - b.e.id).slice(0, 6)
    .map(({ e, k }) => ({ id: e.id, def: e.defId, x: r0(e.x - 0.5), y: r0(e.y - 0.5), k }));
  for (const e of theirs) {
    if (e.kind === 'unit') continue;
    eStructs++;
    if (e.kind === 'tower') {
      countInto(eTowers, e.defId);
      if (e.buildRemaining <= 0 && tpos.length < 8) {
        let r = 0;
        for (const w of entityWeapons(ctx, e)) r = Math.max(r, weaponStat(ctx, e, w, 'range'));
        tpos.push([r0(e.x), r0(e.y), r0(r)]);
      }
    }
    if (entityWeapons(ctx, e).some((w) => weaponTargets(ctx, e, w).includes('air'))) antiAir++;
  }

  // ---- defs available to me
  const crewsOn = world.rules.construction.crews.enabled;
  const prodOn = world.rules.production.enabled;
  const towers: AiTowerInfo[] = world.towers.filter((t) => isUnlocked(ctx, side, t.id)).map((t) => {
    const tp = probe(side, 'tower', t.id);
    const { dps, range } = entityDps(ctx, tp, layers);
    const info: AiTowerInfo = { id: t.id, cost: t.cost, hp: t.hp, range, dps };
    const ind = indirectInfo(ctx, tp);
    if (ind) info.ind = ind;
    if (t.camouflage) info.camo = true;
    if (crewsOn) info.crew = t.crew;
    return info;
  });
  const buildings: AiBuildingInfo[] = world.buildings.filter((b) => b.kind !== 'hq' && b.kind !== 'terrain' && isUnlocked(ctx, side, b.id)).map((b) => { // phase 16c: terrain works are the player's (the AI never builds them): not in the list
    const info: AiBuildingInfo = { id: b.id, cost: b.cost, kind: b.kind, w: b.w, h: b.h };
    if (b.kind === 'factory') info.produces = [...b.produces];
    if (b.income > 0) info.income = b.income;
    if (b.needsResource) info.res = true;
    if (b.camouflage) info.camo = true;
    if (crewsOn) info.crew = b.crew;
    if (b.maxExtraTrucks > 0 && b.truckUnit) info.xt = b.maxExtraTrucks;
    if (b.productionSlots > 1) info.sl = b.productionSlots;
    return info;
  });
  // completed own buildings by def (launch points for units with requiresBuilding)
  const launchFrom = new Map<string, number[]>();
  for (const e of mineAll) {
    if (e.kind !== 'building' || e.buildRemaining > 0) continue;
    if (!launchFrom.has(e.defId)) launchFrom.set(e.defId, []);
    launchFrom.get(e.defId)!.push(e.id);
  }
  const units: AiUnitInfo[] = world.units
    .filter((u) => u.behavior !== 'supply' && u.behavior !== 'engineer' && u.weapons.length > 0 && isUnlocked(ctx, side, u.id)) // (phase 16c: unarmed scouts such as the observer are not army)
    .map((u) => {
      const p = probe(side, 'unit', u.id);
      const info: AiUnitInfo = {
        id: u.id, cost: u.cost, hp: u.hp, speed: u.speed, move: u.movement, role: u.behavior, armor: u.armorClass,
        dps: entityDps(ctx, p, layers).dps,
      };
      const ab = entityAbilities(ctx, p);
      if (ab.length) info.ab = [...ab];
      if (fuelType && u.fuel > 0) { info.fuel = u.fuel; info.fu = u.fuelUse; }
      if (u.requiresBuilding) info.needs = u.requiresBuilding;
      if (prodOn) { const am = [...new Set(entityWeapons(ctx, p).map((w) => weaponAmmoTypes(ctx, p, w)[0]).filter((a): a is string => !!a))]; if (am.length) info.am = am; }
      if (prodOn && unitMobility(u) === 'foot') info.inf = true;
      if (prodOn && u.produceTime > 0) info.pt = u.produceTime;
      const ind = indirectInfo(ctx, p);
      if (ind) info.ind = ind;
      if (prodOn && unitMobility(u) === 'foot' && airArmor.some((ac) => (info.dps[ac] ?? 0) > 0)) info.foot = true; // (anti-air kind only: tells the AI which AA rides with infantry)
      return info;
    });
  const launch: Record<string, number[]> = {};
  for (const u of units) if (u.needs) launch[u.needs] = [...(launchFrom.get(u.needs) ?? [])];

  // ---- phase 14c: my supply trucks (the AI scales them with its armour) and the one to buy
  // (phase 23c: heavy trucks are neither the truck to buy nor counted with the regular ones)
  const truckDefs2 = world.units.filter((u) => u.behavior === 'supply' && u.movement !== 'air' && !u.requiresBuilding && !u.bulkOnly && isUnlocked(ctx, side, u.id)).sort((a, b) => a.cost - b.cost);
  let truckN = 0;
  for (const e of mineAll) if (e.kind === 'unit' && e.hp > 0 && defs.units.get(e.defId)?.behavior === 'supply' && !defs.units.get(e.defId)?.bulkOnly) truckN++;
  const truck = truckDefs2[0] ? { id: truckDefs2[0].id, cost: truckDefs2[0].cost, n: truckN } : undefined;

  const needsLab = world.buildings.some((b) => b.kind === 'lab');
  const hasLab = mineAll.some((e) => e.kind === 'building' && e.buildRemaining <= 0 && defs.buildings.get(e.defId)?.kind === 'lab');
  const research: AiResearchInfo[] = world.upgrades
    .filter((u) => u.scope === 'global' && !me.researched.includes(u.id) &&
      !me.researching.some((r) => r.upgradeId === u.id) && u.requires.every((q) => me.researched.includes(q)))
    .map((u) => ({ id: u.id, cost: u.cost, what: upgradeSummary(sim, u.id), ...(needsLab && !hasLab ? { needsLab: true as const } : {}) }));

  const localIds = new Map<string, string[]>();
  for (const d of [...world.towers, ...world.buildings]) {
    if (!isUnlocked(ctx, side, d.id)) continue;
    for (const u of d.upgrades) {
      if (defs.upgrades.get(u)?.scope !== 'local') continue;
      if (!localIds.has(u)) localIds.set(u, []);
      localIds.get(u)!.push(d.id);
    }
  }
  const localUpgrades: AiLocalUpgradeInfo[] = [...localIds].map(([id, forIds]) => {
    const up = defs.upgrades.get(id)!;
    const what = upgradeSummary(sim, id).replace(/^[^:]*: /, '');
    return { id, cost: up.cost, what, for: forIds };
  });

  // ---- ammo shortfall
  const ammoNeed: Record<string, number> = {};
  const airSupply = world.units.some((u) => u.behavior === 'supply' && u.movement === 'air' && isUnlocked(ctx, side, u.id));
  for (const e of mineAll) {
    if ((e.kind !== 'tower' && e.kind !== 'unit') || e.buildRemaining > 0) continue;
    if (e.layer === 'air' && !airSupply) continue; // nothing can resupply it
    if (hasInfiniteAmmo(ctx, e)) continue;
    const cap = entityStat(ctx, e, 'ammoCapacity');
    if (cap <= 0) continue;
    let have = 0;
    for (const k in e.ammo) have += e.ammo[k];
    const ws = entityWeapons(ctx, e);
    if (!ws.length) continue;
    for (const w of ws) {
      const t = weaponAmmoTypes(ctx, e, w)[0];
      // units are hard to resupply on the move: their shortfall counts less
      if (t) countInto(ammoNeed, t, (e.kind === 'unit' ? 0.3 : 1) * Math.max(0, cap - have) / cap / ws.length);
    }
  }
  // ---- fuel (rules.fuel): units' shortfall counts like ammo (in tanks), plus the stock kept in stores
  let fuel: AiFuelInfo | undefined;
  if (fuelType) {
    fuel = { type: fuelType, units: 0, low: 0, dry: 0, stock: 0, making: 0, makers: 0 };
    const threshold = world.rules.resupplyThreshold;
    for (const e of mineAll) {
      if (e.kind === 'unit') {
        const cap = defs.units.get(e.defId)?.fuel ?? 0;
        if (e.fuel === undefined || cap <= 0) continue;
        fuel.units++;
        if (e.fuel <= 0) fuel.dry++;
        if (e.fuel <= threshold * cap) {
          fuel.low++;
          countInto(ammoNeed, fuelType, (cap - e.fuel) / cap);
        } else countInto(ammoNeed, fuelType, (0.3 * (cap - e.fuel)) / cap);
        continue;
      }
      const b = defs.buildings.get(e.defId);
      if (!b) continue;
      if (b.kind === 'factory' && b.produces.includes(fuelType)) {
        fuel.makers++;
        if (e.buildRemaining <= 0 && (e.producing === fuelType || e.producing == null)) fuel.making++; // null = automatic
      }
      if (b.kind === 'factory' || b.kind === 'depot' || b.kind === 'airfield') fuel.stock += e.ammo[fuelType] ?? 0;
    }
    fuel.stock = r0(fuel.stock);
  }
  for (const k of Object.keys(ammoNeed)) {
    ammoNeed[k] = r1(ammoNeed[k]);
    if (ammoNeed[k] <= 0) delete ammoNeed[k];
  }

  // ---- build spots
  const W = grid.width;
  const zoneTiles: { x: number; y: number }[] = [];
  for (let y = 0; y < grid.height; y++) for (let x = 0; x < W; x++) if (inMyZone(x, y)) zoneTiles.push({ x, y });
  // phase 13: without build zones deposits up to 25 % further from my HQ than from the opponent's are mine to contest
  const contest = !world.map.buildZones.some((z) => z.side === side) && hq && enemyHq;
  const resTiles = contest
    ? (() => { const out: { x: number; y: number }[] = []; for (let y = 0; y < grid.height; y++) for (let x = 0; x < W; x++) if (Math.hypot(x + 0.5 - hq!.x, y + 0.5 - hq!.y) <= 1.25 * Math.hypot(x + 0.5 - enemyHq!.x, y + 0.5 - enemyHq!.y)) out.push({ x, y }); return out; })()
    : zoneTiles;
  const roadDist = (cx: number, cy: number, reach = ROAD_REACH) => {
    const r = nearestRoadTile(grid, defs, { x: cx, y: cy }, reach); // bounded: callers only compare with the reach
    return r ? Math.hypot(r.x - cx, r.y - cy) : Infinity;
  };
  const isRes = (x: number, y: number) => !!defs.terrainTypes[grid.terrain[y * W + x]]?.resource;
  const coversRes = (x: number, y: number, w: number, h: number) => {
    for (let ty = y; ty < y + h; ty++) for (let tx = x; tx < x + w; tx++) if (isRes(tx, ty)) return true;
    return false;
  };
  // (deposit tiles are kept free for the buildings that need them)
  const free1 = zoneTiles.filter((t) => canPlace(grid, defs, world, side, t.x, t.y, 1, 1) && !isRes(t.x, t.y) &&
    roadDist(t.x + 0.5, t.y + 0.5) <= ROAD_REACH);
  const ranges = towers.map((t) => t.range).filter((r) => r > 0).sort((a, b) => a - b);
  const R = ranges.length ? ranges[Math.floor(ranges.length / 2)] : 5;
  const heat = routeHeat(sim, side, hq);
  const hot: { x: number; y: number; w: number }[] = [];
  for (const [i, w] of heat) hot.push({ x: (i % W) + 0.5, y: Math.floor(i / W) + 0.5, w });
  for (const u of raw) if (!u.air) hot.push({ x: u.x, y: u.y, w: 2 });
  for (const s of structures) if (s.attacked) hot.push({ x: s.x + 0.5, y: s.y + 0.5, w: 4 });
  const myTowers = mineAll.filter((e) => e.kind === 'tower');
  const distHq = (x: number, y: number) => (hq ? Math.hypot(hq.x - x, hq.y - y) : 0);
  // Ties are broken by "nearer the opponent HQ" (then y): invariant under mirroring, so the two sides of a
  // symmetric map get mirrored choices (a plain x/y scan order would favour one side).
  const distFoe = (x: number, y: number) => (enemyHq ? Math.hypot(enemyHq.x - x, enemyHq.y - y) : 0);
  const scored: (AiSpot & { dr: number; df: number })[] = free1.map((t) => {
    const cx = t.x + 0.5, cy = t.y + 0.5;
    let s = 0;
    for (const h of hot) {
      const d = Math.hypot(h.x - cx, h.y - cy);
      if (d <= R) s += h.w * (1 - (0.5 * d) / R);
    }
    for (const o of myTowers) if (Math.hypot(o.x - cx, o.y - cy) < 1.5) s *= 0.6;
    return { x: t.x, y: t.y, s: r0(s), d: r0(distHq(cx, cy)), dr: distHq(cx, cy), df: distFoe(cx, cy) };
  });
  const towerSpots = spread(scored.filter((s) => s.s > 0).sort((a, b) => b.s - a.s || a.dr - b.dr || a.df - b.df || a.y - b.y), MAX_TOWER_SPOTS, 2).map(({ x, y, s, d }) => ({ x, y, s, d }));
  const baseSpots = hq ? spread([...scored].sort((a, b) => a.dr - b.dr || b.s - a.s || a.df - b.df || a.y - b.y).filter((s) => s.d >= 2.5), MAX_BASE_SPOTS, 2).map(({ x, y, s, d }) => ({ x, y, s, d })) : [];

  const sizes = new Map<string, { w: number; h: number; id: string }>();
  for (const b of buildings) if (!b.res) sizes.set(`${b.w}x${b.h}`, { w: b.w, h: b.h, id: b.id });
  const building = [...sizes.values()].map(({ w, h, id }) => {
    const cands: { x: number; y: number; d: number; df: number }[] = [];
    for (const t of zoneTiles) {
      if (!canPlace(grid, defs, world, side, t.x, t.y, w, h, id) || coversRes(t.x, t.y, w, h)) continue;
      const cx = t.x + w / 2, cy = t.y + h / 2;
      if (roadDist(cx, cy, ROAD_REACH + Math.max(w, h) / 2) > ROAD_REACH + Math.max(w, h) / 2) continue;
      cands.push({ x: t.x, y: t.y, d: distHq(cx, cy), df: distFoe(cx, cy) });
    }
    cands.sort((a, b) => a.d - b.d || a.df - b.df || a.y - b.y || a.x - b.x);
    const at = spread(cands, MAX_BUILDING_SPOTS, Math.max(w, h) + 1).map((c): [number, number] => [c.x, c.y]);
    return { w, h, at };
  });
  // over resource deposits (needsResource buildings: canPlace with the def id checks the deposit)
  const resource = buildings.filter((b) => b.res).map((b) => {
    const cands: { x: number; y: number; d: number; c: number; df: number }[] = [];
    for (const t of resTiles) {
      if (!canPlace(grid, defs, world, side, t.x, t.y, b.w, b.h, b.id)) continue;
      let c = 0;
      for (let ty = t.y; ty < t.y + b.h; ty++) for (let tx = t.x; tx < t.x + b.w; tx++) if (isRes(tx, ty)) c++;
      cands.push({ x: t.x, y: t.y, d: distHq(t.x + b.w / 2, t.y + b.h / 2), c, df: distFoe(t.x + b.w / 2, t.y + b.h / 2) });
    }
    // nearest first; a footprint covering more deposit tiles wins close calls (wastes fewer of them)
    cands.sort((p, q) => p.d - 3 * p.c - (q.d - 3 * q.c) || p.df - q.df || p.y - q.y || p.x - q.x);
    const at = spread(cands, MAX_RESOURCE_SPOTS, Math.max(b.w, b.h)).map((c): [number, number] => [c.x, c.y]);
    return { def: b.id, at };
  }).filter((r) => r.at.length);

  squadCl.sort((a, b) => b.n - a.n);
  const squads: AiSquad[] = squadCl.slice(0, MAX_SQUADS).map((c) => {
    const s: AiSquad = { x: r0(c.sx / c.n), y: r0(c.sy / c.n), ids: c.ids.slice(0, MAX_SQUAD_IDS), types: c.types };
    if (c.dug) s.dug = c.dug;
    return s;
  });

  const lanes = attackLanes(sim, side, hq, enemyHq, theirs);
  // ---- phase 13: build anywhere (no build zone for my side): the route to the opponent and places for field depots / nests along it
  let route: [number, number][] | undefined;
  let field: { def: string; at: [number, number, number][] }[] | undefined;
  let nest: { def: string; at: [number, number, number][] }[] | undefined;
  let alts: { route: [number, number][]; field?: { def: string; at: [number, number, number][] }[] }[] | undefined;
  let fwd: { def: string; at: [number, number, number][] }[] | undefined;
  if (hq && enemyHq && !world.map.buildZones.some((z) => z.side === side)) {
    // phase 17d: route points sampled every 8..14 tiles (long routes: 14), up to 40; the field depot / nest places of each
    const sample = (path: { x: number; y: number }[]): [number, number][] => {
      const pts: [number, number][] = [];
      let acc = 0;
      const gap = Math.min(14, Math.max(8, path.length / 8));
      for (let i = 1; i < path.length; i++) {
        acc += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
        if (acc < gap) continue;
        acc = 0;
        const p = path[i];
        if (Math.hypot(p.x - hq.x, p.y - hq.y) < 6 || Math.hypot(p.x - enemyHq.x, p.y - enemyHq.y) < 6) continue;
        pts.push([r0(p.x), r0(p.y)]);
      }
      return pts.slice(0, 40);
    };
    const depots = buildings.filter((b) => b.kind === 'depot' && !b.res).sort((a, b) => a.cost - b.cost);
    const defsF = [depots.find((b) => !b.camo), depots.find((b) => b.camo)].filter((b): b is AiBuildingInfo => !!b);
    const near = (rt: [number, number][], w: number, h: number, defId: string | undefined, k: number): [number, number, number] | undefined => {
      const [px, py] = rt[k];
      let best: { x: number; y: number; d: number; df: number } | undefined;
      for (let y = py - 5; y <= py + 5; y++) for (let x = px - 5; x <= px + 5; x++) {
        if (!canPlace(grid, defs, world, side, x, y, w, h, defId)) continue;
        const d = Math.hypot(x + w / 2 - px, y + h / 2 - py), df = distFoe(x + w / 2, y + h / 2);
        if (d < 1.5 || (best && (d > best.d + 1e-9 || (Math.abs(d - best.d) <= 1e-9 && (df > best.df + 1e-9 || (Math.abs(df - best.df) <= 1e-9 && (y > best.y || (y === best.y && x > best.x)))))))) continue;
        best = { x, y, d, df };
      }
      return best && [best.x, best.y, k];
    };
    const placesOf = (rt: [number, number][], w: number, h: number, id: string) => rt.map((_, k) => near(rt, w, h, id, k)).filter((q): q is [number, number, number] => !!q);
    const fieldOf = (rt: [number, number][]) => defsF.map((b) => ({ def: b.id, at: placesOf(rt, b.w, b.h, b.id) })).filter((q) => q.at.length);
    const pts = sample(routePath(sim, side, hq, enemyHq));
    if (pts.length) {
      route = pts;
      const f = fieldOf(pts);
      if (f.length) field = f;
      // phase 18c: places for a forward base on a long route (barracks, fuel factory, ammo factory): 2x2 footprints next to route points
      if (world.rules.construction.crews.enabled && pts.length >= 8) {
        const noRes = buildings.filter((b) => !b.res && !b.camo);
        const fuelF = noRes.filter((b) => b.kind === 'factory' && fuelType && b.produces?.includes(fuelType)).sort((a, b) => (a.produces?.length ?? 0) - (b.produces?.length ?? 0) || a.cost - b.cost)[0];
        const ammoF = noRes.filter((b) => b.kind === 'factory' && b.produces?.some((t) => t !== fuelType && t !== world.rules.construction.materialsAmmoType)).sort((a, b) => a.cost - b.cost)[0];
        const bar = noRes.filter((b) => b.kind === 'barracks').sort((a, b) => a.cost - b.cost)[0];
        const fw = [bar, fuelF, ammoF].filter((b): b is AiBuildingInfo => !!b).map((b) => ({ def: b.id, at: placesOf(pts, b.w, b.h, b.id) })).filter((q) => q.at.length);
        if (fw.length) fwd = fw;
      }
      const nestDef = [...towers].filter((t) => t.camo).sort((a, b) => a.cost - b.cost)[0];
      if (nestDef) {
        const at = placesOf(pts, 1, 1, nestDef.id);
        if (at.length) nest = [{ def: nestDef.id, at }];
      }
      // phase 17d: the other lanes as alternative routes (index = lane index); field depot places only
      const lp = lanePaths(sim, side, hq, enemyHq);
      if (lp.length > 1) {
        alts = lp.map((p, i) => {
          if (i === 0) return { route: pts, ...(field ? { field } : {}) };
          const rt = sample(p), fl = rt.length ? fieldOf(rt) : [];
          return { route: rt, ...(fl.length ? { field: fl } : {}) };
        });
      }
    }
  }
  // ---- phase 20c: my supply trucks (transport reservation, riders) and my units riding in a transport
  let myTrucks: AiTruck[] | undefined;
  let aboard: number[] | undefined;
  if (state.embarked) {
    const ids = Object.values(state.embarked).filter((e) => e.side === side).map((e) => e.id).sort((a, b) => a - b);
    if (ids.length) aboard = ids;
  }
  const seatsOf = (e: Entity) => defs.units.get(e.defId)?.passengers ?? 0;
  // (listed only while it matters: an open site / plan to ferry builders to, or a truck already reserved — keeps the view small)
  const trucksMatter = !!aboard || structures.some((q) => q.plan || q.crew) || mineAll.some((e) => e.carrying !== undefined);
  if (trucksMatter && mineAll.some((e) => e.kind === 'unit' && seatsOf(e) > 0)) {
    myTrucks = mineAll.filter((e) => e.kind === 'unit' && e.hp > 0 && e.layer === 'ground' && seatsOf(e) > 0 && defs.units.get(e.defId)?.behavior === 'supply').slice(0, 24).map((e) => {
      let cargo = 0;
      for (const k in e.ammo) cargo += e.ammo[k];
      return { id: e.id, x: r0(e.x), y: r0(e.y), idle: e.state === 'idle' && e.deliverToId == null && !e.order, res: e.carrying !== undefined, riders: [...(e.carrying ?? [])], cargo: r0(cargo), seats: seatsOf(e) };
    });
  }
  // ---- phase 23c: supply tools (rules.logistics attachments / supplyLinks / priorities, heavy trucks); scripted AI only
  let logi: AiView['logi'];
  const lr = world.rules.logistics;
  if (rtsView && (lr.attachments || lr.supplyLinks || lr.priorities || heavyDef)) {
    const lt: AiLogiTruck[] = [];
    let hn = 0;
    for (const e of mineAll) {
      if (e.kind !== 'unit' || e.hp <= 0 || e.layer !== 'ground') continue;
      const u = defs.units.get(e.defId);
      if (u?.behavior !== 'supply') continue;
      if (u.bulkOnly) hn++;
      if (lt.length >= 80) continue;
      let cargo = 0;
      for (const k in e.ammo) cargo += e.ammo[k];
      const t: AiLogiTruck = { id: e.id, x: r0(e.x), y: r0(e.y), c: r0((100 * cargo) / Math.max(1, u.cargo)) };
      if (u.bulkOnly) t.h = true;
      if (e.attachedTo?.length) t.a = e.attachedTo.length;
      if (e.carrying !== undefined) t.res = true;
      lt.push(t);
    }
    logi = {
      ...(lr.attachments ? { att: true as const } : {}), ...(lr.supplyLinks ? { links: true as const } : {}), ...(lr.priorities ? { prio: true as const } : {}),
      ...(heavyDef ? { heavy: { id: heavyDef.id, cost: heavyDef.cost, n: hn } } : {}),
      trucks: lt,
    };
  }
  return {
    side,
    time: r0(state.time),
    money: r0(me.money),
    income: r1(world.rules.income[side] + buildingIncome),
    hq: hq ? { x: r1(hq.x), y: r1(hq.y) } : null,
    enemyHq: enemyHq ? { x: r1(enemyHq.x), y: r1(enemyHq.y) } : null,
    airArmor,
    mine: { structures, units: myUnits, squads, army, ...(myTrucks?.length ? { trucks: myTrucks } : {}), ...(aboard ? { aboard } : {}) },
    enemy: {
      units: eUnits, byArmor, air, ...(airIds.length ? { airIds } : {}), groups, towers: eTowers, antiAir, structs: eStructs,
      ...(trucks.length ? { trucks: trucks.slice(0, 6), truckDefs: [...truckDefs] } : {}),
      ...(tpos.length ? { tpos } : {}),
      ...(bldgs.length ? { bldgs } : {}),
      ...(enemyHq && (!seen || seen.has(enemyHq.id)) ? { hqHp: r0((100 * enemyHq.hp) / Math.max(1, entityStat(ctx, enemyHq, 'hp'))) } : {}),
    },
    spots: { tower: towerSpots, base: baseSpots, building, resource, ...(field ? { field } : {}), ...(nest ? { nest } : {}), ...(fwd ? { fwd } : {}) },
    ...(route ? { route } : {}),
    ...(alts ? { alts } : {}),
    ...(crewsOn || prodOn ? { rts: { ...(crewsOn ? { crews: true as const } : {}), ...(prodOn ? { prod: world.rules.production.maxQueue } : {}), ...(world.rules.construction.plans.enabled ? { plans: world.rules.construction.plans.maxPlans } : {}) } } : {}),
    ...(truck ? { truck } : {}),
    towers, buildings, units, research,
    researching: me.researching.map((r) => r.upgradeId),
    needsLab, hasLab, localUpgrades, ammoNeed,
    spawns: world.map.spawns.filter((s) => s.side === side).map((s) => s.id),
    launch,
    ...(lanes.length ? { lanes } : {}),
    ...(me.queue?.length ? { queue: me.queue.map(queueItem) } : {}),
    ...(me.production?.length ? { production: me.production.map((p) => `${p.unitId}@${p.site}:${Math.ceil(p.left - 1e-9)}`) } : {}),
    ...(world.rules.squads.enabled ? { rally: { max: world.rules.squads.maxHolding, set: !!me.rally } } : {}),
    ...(fuel ? { fuel } : {}),
    ...(logi ? { logi } : {}),
    ...(world.rules.formations?.enabled ? { forms: {
      max: world.rules.formations.maxFormations, maxTriggers: world.rules.formations.maxTriggers, triggers: (state.triggers?.[side] ?? []).filter((t) => t.firedAt === undefined).length, // 25e: fired ones are outside the limit
      list: (state.formations?.[side] ?? []).map((f) => ({ id: f.id, name: f.name, ids: f.unitIds.filter((id) => (state.entities[id]?.hp ?? 0) > 0), task: f.task?.type ?? null, status: f.status })),
    } } : {}),
    ...(world.rules.roles[side] !== 'full' ? { role: world.rules.roles[side] as 'structures' | 'units' } : {}),
    ...(world.rules.infiniteAmmo ? { infiniteAmmo: true as const } : {}),
  };
}

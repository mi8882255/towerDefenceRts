/**
 * Unit help (phase 8d): pure data model of a help card for any tower / unit / building def,
 * generated from the world data with the viewing side's research applied (core/stats.ts on a
 * probe entity, like src/ai/view.ts). No DOM — rendered by help-view.ts, unit-tested directly.
 */
import type { BuildingKind, Layer, Mobility, Movement, Side, UnitAbility, UnitBehavior, World } from '../core/schema';
import type { DefIndex, Entity, EntityKind, GameState, SimContext } from '../core/types';
import {
  entityStat, entityWeapons, makeStatContext, weaponAmmoTypes, weaponStat, weaponTargets,
} from '../core/stats';
import { getLang, locDesc, locName, type Lang } from '../i18n';
import { unitMobility } from '../core/terrain';
import { mobilityTerrainCosts } from './terrain-info';

export interface HelpAmmo {
  id: string;
  name: string;
  /** damage per hit with the weapon's damageMul applied, before armor */
  damage: number;
  splash: number;
  /** armor class id -> multiplier (only entries != 1) */
  vsArmor: Record<string, number>;
}

export interface HelpWeapon {
  id: string;
  name: string;
  range: number;
  minRange: number;
  reload: number;
  accuracy: number;
  damageMul: number;
  /** 0 = hitscan */
  projectileSpeed: number;
  ammoPerShot: number;
  targets: Layer[];
  ammo: HelpAmmo[];
  /** first ammo damage × accuracy / reload (before armor) */
  dps: number;
  /** phase 15: indirect fire — shell scatter radii (tiles) when the gun sees the target itself / a spotter does / nobody does */
  indirect?: { scatter: number; spotter: number; blind: number; friendlyFire: boolean; friendlyDugInMul: number; autoTargetClearance: number };
}

export interface HelpArmorRow {
  armorId: string;
  name: string;
  /** best multiplier of any ammo of any weapon against the class (1 = neutral) */
  mul: number;
  /** best estimated dps against the class (accuracy, armor applied) */
  dps: number;
}

export interface HelpCard {
  id: string;
  kind: EntityKind;
  name: string;
  description: string;
  color: string;
  /** side whose research is applied (null = base values) */
  side: Side | null;
  cost: number;
  hp: number;
  /** base hp when research changed it */
  baseHp: number;
  armor: { id: string; name: string };
  detectionRange: number;
  detectionAccuracy: number;
  turnRate: number;
  ammoCapacity: number;
  infiniteAmmo: boolean;
  weapons: HelpWeapon[];
  /** per armor class of the world: what the weapons do against it (empty without weapons) */
  vsArmor: HelpArmorRow[];
  /** ammo types with a multiplier > 1 against this def's own armor (its threats) */
  weakTo: { id: string; name: string; mul: number }[];
  locked: boolean;
  /** available to `side` (not locked or unlocked by research); true when side is null and not locked */
  available: boolean;
  /** global upgrades that unlock it */
  unlockedBy: { id: string; name: string; researched: boolean }[];
  unit?: {
    movement: Movement;
    layer: Layer;
    behavior: UnitBehavior;
    speed: number;
    evasion: number;
    stealth: number;
    bounty: number;
    cargo: number;
    /** phase 13: seconds to produce one at its launch site (rules.production on; 0 = instant) */
    produceTime: number;
    /** present when rules.fuel is on and the unit needs fuel */
    fuel?: { capacity: number; use: number; ammoName: string };
    /** present when rules.retreat is on and the unit can retreat (not supply / engineer) */
    retreat?: { ammo: number | null; fuel: number | null; hp: number | null };
    /** launch building (requiresBuilding) */
    launchFrom?: { id: string; name: string };
    /** phase 9: orders it can take — innate (def.abilities) and/or granted by global research (grantAbility) */
    abilities: { id: UnitAbility; innate: boolean; grantedBy: { id: string; name: string; researched: boolean }[] }[];
    /** phase 9: fuel burned per shot (rules.fuel on, > 0) */
    fuelPerShot?: number;
    /** rules.guards on and a fighter: can be requested as / ordered to be a guard */
    canGuard: boolean;
    /** phase 12: how it crosses terrain (null: aircraft, or rules.offRoad off = classic road / ground movement) */
    mobility: Mobility | null;
    /** phase 12: terrain types it crosses at a cost other than 1 (null = impassable); empty without mobility */
    terrain: { id: string; name: string; cost: number | null }[];
  };
  structure?: {
    buildTime: number;
    materials: number;
    /** phase 13: builders for the full build speed (rules.construction.crews on), else 0 */
    crew: number;
    /** phase 13: hidden from the enemy until it fires / an enemy comes close */
    camouflage: boolean;
    /** local upgrades */
    upgrades: { id: string; name: string; cost: number }[];
    /** phase 9b+: rules.guards on — at most this many guards can be requested / ordered */
    maxGuards?: number;
  };
  building?: {
    kind: BuildingKind;
    w: number;
    h: number;
    storage: number;
    productionRate: number;
    produces: { id: string; name: string }[];
    truck?: { id: string; name: string; count: number };
    engineer?: { id: string; name: string; count: number };
    rearmRate: number;
    /** units that are launched from this building (their requiresBuilding) */
    launches: { id: string; name: string }[];
    /** phase 9: money per second while completed */
    income: number;
    /** phase 9: must cover a resource deposit tile */
    needsResource: boolean;
  };
}

export interface HelpContext {
  world: World;
  defs: DefIndex;
  /** live game state (research of `side` is read from it); omitted = nothing researched */
  state?: GameState;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

function emptyState(): GameState {
  return {
    tick: 0, time: 0, nextId: 1, rngState: 1, entities: {}, projectiles: [],
    sides: { player: { money: 0, researched: [], researching: [] }, enemy: { money: 0, researched: [], researching: [] } },
    waveProgress: [], outcome: 'playing',
  };
}

function statCtx(c: HelpContext, side: Side | null): SimContext {
  // stats never read the grid; a placeholder keeps the context well-formed
  const grid = { width: 0, height: 0, terrain: new Uint8Array(0), occupancy: new Int32Array(0), version: 0 };
  // side null: base values — a state with nothing researched
  return makeStatContext(c.world, c.defs, grid, side && c.state ? c.state : emptyState());
}

function probe(side: Side, kind: EntityKind, defId: string, layer: Layer): Entity {
  return {
    id: 0, kind, defId, side, x: 0, y: 0, layer, hp: 0, angle: 0,
    weapons: [], ammo: {}, upgrades: [], buildRemaining: 0,
  };
}

export function defKind(defs: DefIndex, defId: string): EntityKind | null {
  if (defs.towers.has(defId)) return 'tower';
  if (defs.units.has(defId)) return 'unit';
  if (defs.buildings.has(defId)) return 'building';
  return null;
}

/**
 * Help card of `defId` as seen by `side` (its researched global upgrades applied; null = base values).
 * Null for an unknown id.
 */
export function buildHelpCard(c: HelpContext, defId: string, side: Side | null, lang: Lang = getLang()): HelpCard | null {
  const { world, defs } = c;
  const kind = defKind(defs, defId);
  if (!kind) return null;
  const def = kind === 'tower' ? defs.towers.get(defId)! : kind === 'unit' ? defs.units.get(defId)! : defs.buildings.get(defId)!;
  const unitDef = kind === 'unit' ? defs.units.get(defId)! : undefined;
  const bDef = kind === 'building' ? defs.buildings.get(defId)! : undefined;
  const layer: Layer = unitDef?.movement === 'air' ? 'air' : 'ground';
  const ctx = statCtx(c, side);
  const e = probe(side ?? 'player', kind, defId, layer);
  const st = (s: Parameters<typeof entityStat>[2]) => round(entityStat(ctx, e, s));
  const researched = side ? ctx.state.sides[side].researched : [];

  const armorName = (id: string) => {
    const a = defs.armorClasses.get(id);
    return a ? locName(a, lang) : id;
  };
  const ammoName = (id: string) => {
    const a = defs.ammoTypes.get(id);
    return a ? locName(a, lang) : id;
  };
  const anyName = (id: string) => {
    const d = defs.towers.get(id) ?? defs.units.get(id) ?? defs.buildings.get(id);
    return d ? locName(d, lang) : id;
  };

  // ---- weapons
  const weapons: HelpWeapon[] = [];
  for (const wid of entityWeapons(ctx, e)) {
    const wd = defs.weapons.get(wid);
    if (!wd) continue;
    const mul = weaponStat(ctx, e, wid, 'damageMul');
    const reload = weaponStat(ctx, e, wid, 'reloadTime');
    const acc = weaponStat(ctx, e, wid, 'accuracy');
    const ammo: HelpAmmo[] = weaponAmmoTypes(ctx, e, wid).flatMap((aid) => {
      const a = defs.ammoTypes.get(aid);
      if (!a) return [];
      const vs: Record<string, number> = {};
      for (const [k, v] of Object.entries(a.vsArmor)) if (v !== 1) vs[k] = v;
      return [{ id: aid, name: locName(a, lang), damage: round(a.damage * mul), splash: a.splashRadius, vsArmor: vs }];
    });
    weapons.push({
      id: wid, name: locName(wd, lang),
      range: round(weaponStat(ctx, e, wid, 'range')), minRange: wd.minRange,
      reload: round(reload), accuracy: round(acc), damageMul: round(mul),
      projectileSpeed: round(weaponStat(ctx, e, wid, 'projectileSpeed')),
      ammoPerShot: wd.ammoPerShot,
      targets: weaponTargets(ctx, e, wid),
      ammo,
      dps: round(((ammo[0]?.damage ?? 0) * acc) / reload),
      indirect: wd.indirect ? (() => {
        const sc = weaponStat(ctx, e, wid, 'scatter'), art = world.rules.artillery;
        return { scatter: round(sc * art.ownSightScatterMul), spotter: round(sc * art.spotterScatterMul), blind: round(sc * art.blindScatterMul), friendlyFire: wd.friendlyFire, friendlyDugInMul: art.friendlyDugInMul, autoTargetClearance: art.autoTargetClearance };
      })() : undefined,
    });
  }

  // ---- effectiveness against every armor class
  const vsArmor: HelpArmorRow[] = !weapons.length ? [] : world.armorClasses.map((ac) => {
    let best = 0, dps = 0;
    for (const w of weapons) {
      let wBest = 0;
      for (const a of w.ammo) wBest = Math.max(wBest, a.vsArmor[ac.id] ?? 1);
      best = Math.max(best, wBest);
      const firstDmg = w.ammo.length ? Math.max(...w.ammo.map((a) => a.damage * (a.vsArmor[ac.id] ?? 1))) : 0;
      dps += (firstDmg * w.accuracy) / w.reload;
    }
    return { armorId: ac.id, name: locName(ac, lang), mul: round(best), dps: round(dps, 1) };
  });

  const weakTo = world.ammoTypes
    .filter((a) => (a.vsArmor[def.armorClass] ?? 1) > 1)
    .map((a) => ({ id: a.id, name: locName(a, lang), mul: a.vsArmor[def.armorClass] }))
    .sort((a, b) => b.mul - a.mul);

  const unlockedBy = world.upgrades
    .filter((u) => u.scope === 'global' && u.effects.some((f) => f.type === 'unlock' && f.defId === defId))
    .map((u) => ({ id: u.id, name: locName(u, lang), researched: researched.includes(u.id) }));

  const card: HelpCard = {
    id: defId, kind, name: locName(def, lang), description: locDesc(def, lang), color: def.color,
    side, cost: def.cost, hp: st('hp'), baseHp: def.hp,
    armor: { id: def.armorClass, name: armorName(def.armorClass) },
    detectionRange: st('detectionRange'), detectionAccuracy: st('detectionAccuracy'),
    turnRate: st('turnRate'), ammoCapacity: st('ammoCapacity'), infiniteAmmo: def.infiniteAmmo || world.rules.infiniteAmmo,
    weapons, vsArmor, weakTo,
    locked: def.locked,
    available: !def.locked || unlockedBy.some((u) => u.researched),
    unlockedBy,
  };

  const rules = world.rules;
  if (unitDef) {
    const fighter = unitDef.behavior !== 'supply' && unitDef.behavior !== 'engineer';
    card.unit = {
      movement: unitDef.movement, layer, behavior: unitDef.behavior,
      speed: st('speed'), evasion: st('evasion'), stealth: st('stealth'),
      bounty: unitDef.bounty, cargo: st('cargo'),
      produceTime: rules.production.enabled ? unitDef.produceTime : 0,
      abilities: unitAbilities(c, defId, researched, lang),
      canGuard: rules.guards.enabled && fighter,
      mobility: null, terrain: [],
    };
    const mob = unitMobility(unitDef);
    if (mob !== 'air' && rules.offRoad !== false) {
      card.unit.mobility = mob;
      card.unit.terrain = mobilityTerrainCosts(defs, mob).filter((x) => x.cost !== 1).map((x) => ({ id: x.id, name: locName(x.def, lang), cost: x.cost }));
    }
    const fuelOn = rules.fuel.enabled && !rules.infiniteAmmo; // phase 10b: infinite ammo switches fuel off
    if (fuelOn && unitDef.fuelPerShot > 0 && fighter) card.unit.fuelPerShot = unitDef.fuelPerShot;
    if (fuelOn && unitDef.fuel > 0 && fighter) {
      card.unit.fuel = { capacity: unitDef.fuel, use: unitDef.fuelUse, ammoName: rules.fuel.ammoType ? ammoName(rules.fuel.ammoType) : '' };
    }
    if (rules.retreat.enabled && fighter) {
      const ammoCounts = !card.infiniteAmmo && unitDef.ammoCapacity > 0 && weapons.length > 0;
      card.unit.retreat = {
        ammo: ammoCounts ? unitDef.retreatAmmo : null,
        fuel: card.unit.fuel ? unitDef.retreatFuel : null,
        hp: unitDef.retreatHp,
      };
    }
    if (unitDef.requiresBuilding) card.unit.launchFrom = { id: unitDef.requiresBuilding, name: anyName(unitDef.requiresBuilding) };
  } else {
    const sDef = (kind === 'tower' ? defs.towers.get(defId) : bDef)!;
    card.structure = {
      buildTime: sDef.buildTime,
      materials: rules.construction.materials ? sDef.materials : 0,
      crew: rules.construction.crews.enabled ? sDef.crew : 0,
      camouflage: sDef.camouflage,
      upgrades: sDef.upgrades.flatMap((uid) => {
        const u = defs.upgrades.get(uid);
        return u ? [{ id: uid, name: locName(u, lang), cost: u.cost }] : [];
      }),
    };
    if (rules.guards.enabled) card.structure.maxGuards = rules.guards.maxPerStructure;
  }
  if (bDef) {
    card.building = {
      kind: bDef.kind, w: bDef.w, h: bDef.h,
      storage: st('storage'), productionRate: st('productionRate'),
      produces: bDef.produces.map((id) => ({ id, name: ammoName(id) })),
      truck: bDef.truckUnit && bDef.truckCount > 0 ? { id: bDef.truckUnit, name: anyName(bDef.truckUnit), count: bDef.truckCount } : undefined,
      engineer: bDef.engineerUnit && bDef.engineerCount > 0 && rules.construction.requireEngineers
        ? { id: bDef.engineerUnit, name: anyName(bDef.engineerUnit), count: bDef.engineerCount } : undefined,
      rearmRate: bDef.kind === 'factory' || bDef.kind === 'depot' || (bDef.kind === 'airfield' && bDef.storage > 0) ? bDef.rearmRate : 0,
      launches: world.units.filter((u) => u.requiresBuilding === defId).map((u) => ({ id: u.id, name: locName(u, lang) })),
      income: bDef.income,
      needsResource: bDef.needsResource,
    };
  }
  return card;
}

const ABILITIES: readonly UnitAbility[] = ['entrench', 'camouflage', 'repair', 'build', 'blindFire'];

/** Abilities a unit def has innately or can get from global research (grantAbility with matching appliesTo). */
function unitAbilities(c: HelpContext, defId: string, researched: string[], lang: Lang): NonNullable<HelpCard['unit']>['abilities'] {
  const def = c.defs.units.get(defId);
  if (!def) return [];
  const out: NonNullable<HelpCard['unit']>['abilities'] = [];
  for (const id of ABILITIES) {
    const innate = def.abilities.includes(id);
    const grantedBy = c.world.upgrades
      .filter((u) => u.scope === 'global' && (u.appliesTo.kind === 'unit' || u.appliesTo.kind === 'any') &&
        (!u.appliesTo.ids.length || u.appliesTo.ids.includes(defId)) &&
        u.effects.some((f) => f.type === 'grantAbility' && f.ability === id))
      .map((u) => ({ id: u.id, name: locName(u, lang), researched: researched.includes(u.id) }));
    if (innate || grantedBy.length) out.push({ id, innate, grantedBy });
  }
  return out;
}

export interface EncyclopediaGroup {
  kind: EntityKind;
  entries: { id: string; name: string; color: string; locked: boolean }[];
}

/** All defs of the world grouped by kind (towers, units, buildings), in world order. */
export function encyclopediaGroups(world: World, lang: Lang = getLang()): EncyclopediaGroup[] {
  const e = (list: { id: string; name: string; color: string; locked: boolean; loc?: Record<string, { name?: string } | undefined> }[]) =>
    list.map((d) => ({ id: d.id, name: locName(d, lang), color: d.color, locked: d.locked }));
  return ([
    { kind: 'tower', entries: e(world.towers) },
    { kind: 'unit', entries: e(world.units) },
    { kind: 'building', entries: e(world.buildings) },
  ] as EncyclopediaGroup[]).filter((g) => g.entries.length > 0);
}

/**
 * ScriptedAi: rule-based opponent working only from the AiView (so it doubles as the LLM fallback).
 * Data-driven: towers/units are chosen by their dps against armor classes, never by id.
 *
 * Each think, in priority order:
 *   1. factories run on automatic production (by demand, phase 9a): a pinned one is put back to automatic,
 *   2. a lost factory is rebuilt (and a refinery when my units need fuel and I have none),
 *   3. anti-air near the HQ once the opponent has shown aircraft; cost-effective towers against the
 *      armor seen on the best traffic spots while the opponent is attacking (or the defence is thin),
 *   3b. income buildings (extractors, data-driven by `income` / `res`) on my free deposits while no enemy
 *      is near and no anti-air is being saved for,
 *   4. research when rich (building a lab first if research needs one),
 *   5. an ammo-capacity upgrade for a tower that keeps running dry,
 *   6. the strike plan (see `army`): spare money buys a balanced group (anti-structure strikers by dps vs the
 *      armor class only structures wear, escorts by dps vs what the opponent fields, anti-air if the opponent
 *      has aircraft) from my own launch buildings (`fromId` spread over them). The units wait (rules.squads
 *      rally point, else an entrench order where they were launched) until the group is worth `target`; then
 *      they are released together at matched speed and walk the roads to the opponent HQ, shooting whatever
 *      they meet. A missing launch building (barracks, airfield) is built when affordable.
 *   7. escalation: a wave that dies without hitting any opponent structure, or `ESCALATE_AFTER` s with no
 *      structure or HQ damage, raises `level` (bigger group, earlier research).
 * Towers are capped (`towerCap`): a few early, more only while opponent units are seen near my side.
 *
 * Phase 10b roles (view.role): 'structures' never sends units — it builds more towers over time and
 * buys their local upgrades; 'units' never builds — spare money goes into squads (even under pressure).
 * Every command is finally checked with core roleAllows. view.infiniteAmmo: no factory rebuilding.
 */
import type { Command, EntityId } from '../core/types';
import { roleAllows } from '../core/economy';
import type { AiController, AiDecision, AiTowerInfo, AiUnitInfo, AiView, Dps } from './types';

/** Can the unit be sent right now (no launch building needed, or I own a finished one)? */
export const launchable = (v: AiView, u: AiUnitInfo): boolean => !u.needs || (v.launch[u.needs]?.length ?? 0) > 0;

const RESERVE = 40;
const RICH = 300;
const MAX_COMMANDS = 16;
/** seconds without hurting the opponent (since the first launch) before the army plan escalates */
const ESCALATE_AFTER = 240;
/** cost of the group that is launched: BASE + PER_LEVEL * level + PER_SECOND * time */
const TARGET_BASE = 1800;
const TARGET_PER_LEVEL = 800;
const TARGET_PER_SECOND = 0.3;

const TAUNTS: Record<string, string[]> = {
  ru: [
    'Твоя оборона — как решето. Проверим?',
    'Мои танки уже прогревают моторы.',
    'Патроны не бесконечные, командир. Мои — почти.',
    'Сдавайся сейчас, сэкономишь нам обоим время.',
    'Слышишь гул? Это за тобой.',
    'Неплохая башенка. Была.',
    'Я посчитал твои грузовики. Хватит ненадолго.',
  ],
  en: [
    'Your defence looks like Swiss cheese. Shall we test it?',
    'My tanks are warming up their engines.',
    'Ammo is not infinite, commander. Mine almost is.',
    'Surrender now and save us both some time.',
    'Hear that rumble? It is coming for you.',
    'Nice little tower. Was.',
    'I counted your trucks. They will not last.',
  ],
};

export function tauntsFor(language: string | undefined): string[] {
  const l = (language ?? '').toLowerCase();
  return l.startsWith('ru') || l.includes('рус') ? TAUNTS.ru : TAUNTS.en;
}

export interface ScriptedAiOptions {
  /** language of taunts (default Russian) */
  language?: string;
  /** random source for taunts (default Math.random; the AI runs outside the deterministic core) */
  random?: () => number;
  /** chance to taunt after a notable action (default 0.25), at most once per `tauntCooldown` s */
  tauntChance?: number;
  tauntCooldown?: number;
}

const sum = (d: Dps, keys: Iterable<string>) => { let s = 0; for (const k of keys) s += d[k] ?? 0; return s; };

export class ScriptedAi implements AiController {
  private seenAir = 0;
  private seenArmor: Record<string, number> = {};
  private lastSayAt = -Infinity;
  private spawnIdx = 0;
  /** escalation level of the strike plan */
  private level = 0;
  private threat = 0;
  /** units I bought (claimed when they show up), and those of them that were released */
  private owned = new Set<number>();
  private launched = new Set<number>();
  private pending = new Map<string, number>();
  private waveAt = -1;
  private lastProgressAt = 0;
  private lastEscalateAt = 0;
  private prevStructs = Infinity;
  private prevHq = Infinity;
  private firstLaunchAt = Infinity;
  private target = 0;
  private stagedCost = 0;
  private launchIdx = 0;
  private readonly random: () => number;

  constructor(private opts: ScriptedAiOptions = {}) {
    this.random = opts.random ?? Math.random;
  }

  async think(view: AiView): Promise<AiDecision> {
    return this.decide(view);
  }

  /** Synchronous core of think(). */
  decide(v: AiView): AiDecision {
    const cmds: Command[] = [];
    const side = v.side;
    let money = v.money;
    const spend = (cost: number, keep = RESERVE) => {
      if (money - keep < cost) return false;
      money -= cost;
      return true;
    };
    const full = () => cmds.length >= MAX_COMMANDS;
    let notable = false;
    const role = v.role ?? 'full';
    const canBuild = role !== 'units';
    const canSend = role !== 'structures';

    // ---- memory of what the opponent fields (decays slowly)
    this.seenAir = Math.max(this.seenAir * 0.95, v.enemy.air);
    for (const k of Object.keys(this.seenArmor)) this.seenArmor[k] *= 0.95;
    for (const [ac, n] of Object.entries(v.enemy.byArmor)) this.seenArmor[ac] = Math.max(this.seenArmor[ac] ?? 0, n);

    const air = new Set(v.airArmor);
    const groundClasses = new Set<string>();
    for (const u of v.units) if (u.move !== 'air') groundClasses.add(u.armor);
    // threat weight per armor class: hit points seen (a tank weighs as much as ten riflemen)
    const hpOf: Record<string, number> = {};
    for (const ac of groundClasses) {
      const hs = v.units.filter((u) => u.armor === ac).map((u) => u.hp);
      hpOf[ac] = hs.reduce((a, b) => a + b, 0) / hs.length;
    }
    const weights: Record<string, number> = {};
    for (const ac of groundClasses) weights[ac] = 0.5 * hpOf[ac];
    for (const [ac, n] of Object.entries(this.seenArmor)) if (!air.has(ac)) weights[ac] = (weights[ac] ?? 0) + n * (hpOf[ac] ?? 100);
    const groundScore = (d: Dps) => { let s = 0; for (const [ac, w] of Object.entries(weights)) s += w * (d[ac] ?? 0); return s; };
    const airScore = (d: Dps) => sum(d, air);

    const towerInfo = new Map(v.towers.map((t) => [t.id, t]));
    const buildingInfo = new Map(v.buildings.map((b) => [b.id, b]));
    const myTowers = v.mine.structures.filter((s) => towerInfo.has(s.def));
    const isAA = (t: AiTowerInfo | undefined) => !!t && airScore(t.dps) > 0;

    // ---- fuel (rules.fuel): does anything of mine burn it (now or in the squads I'd send)?
    const fuel = v.fuel;
    const fuelType = fuel?.type;
    const fuelNeeded = !!fuel && (fuel.units > 0 || v.units.some((u) => u.fuel && launchable(v, u)));

    // ---- 1. production: factories stay on automatic (by demand); a pinned one goes back to automatic
    for (const s of v.mine.structures) {
      const b = buildingInfo.get(s.def);
      if (!b?.produces || s.building || s.producing == null) continue;
      if (b.produces.length > 1) cmds.push({ type: 'setProduction', side, entityId: s.id, ammoTypeId: null });
    }

    // ---- 2. no factory: rebuild one first
    const factories = v.mine.structures.filter((s) => buildingInfo.get(s.def)?.kind === 'factory');
    const factoryDef = v.buildings.filter((b) => b.kind === 'factory').sort((a, b) => (b.produces?.length ?? 0) - (a.produces?.length ?? 0) || a.cost - b.cost)[0];
    const usedSpots = new Set<string>();
    const buildingSpot = (w: number, h: number) => {
      const at = v.spots.building.find((b) => b.w === w && b.h === h)?.at.find(([x, y]) => !usedSpots.has(`${x},${y}`));
      if (at) usedSpots.add(`${at[0]},${at[1]}`);
      return at;
    };
    if (canBuild && !v.infiniteAmmo && !factories.length && factoryDef && v.mine.structures.length > 0) {
      const at = buildingSpot(factoryDef.w, factoryDef.h);
      if (at && spend(factoryDef.cost, 0)) {
        cmds.push({ type: 'build', side, defId: factoryDef.id, x: at[0], y: at[1] });
        notable = true;
      }
    }
    // my units burn fuel but nothing of mine can make it: a refinery (the most specialised fuel factory)
    let noFuel = !!fuel && fuel.makers === 0;
    if (canBuild && fuelType && noFuel && fuelNeeded && factories.length && (fuel!.units > 0 || v.time >= 30)) {
      const ref = v.buildings.filter((b) => b.kind === 'factory' && b.produces?.includes(fuelType))
        .sort((a, b) => (a.produces?.length ?? 0) - (b.produces?.length ?? 0) || a.cost - b.cost)[0];
      const at = ref && buildingSpot(ref.w, ref.h);
      if (ref && at && spend(ref.cost, 0)) {
        cmds.push({ type: 'build', side, defId: ref.id, x: at[0], y: at[1] });
        noFuel = false;
        notable = true;
      }
    }

    // an army needs fuel: one more fuel factory (and its trucks) per ~10 fuel-burning units, up to 4
    if (canBuild && fuelType && fuel && !noFuel && factories.length && !full() && v.time >= 60 && fuel.units >= 4 &&
        fuel.makers < Math.min(3, 1 + Math.ceil(fuel.units / 10)) && fuel.low + fuel.dry >= 3) {
      const ref = v.buildings.filter((b) => b.kind === 'factory' && b.produces?.includes(fuelType))
        .sort((a, b) => (a.produces?.length ?? 0) - (b.produces?.length ?? 0) || a.cost - b.cost)[0];
      const at = ref && buildingSpot(ref.w, ref.h);
      if (ref && at && spend(ref.cost)) {
        cmds.push({ type: 'build', side, defId: ref.id, x: at[0], y: at[1] });
        notable = true;
      }
    }

    const threatNear = v.enemy.groups.filter((g) => g.near && !g.air).reduce((a, g) => a + g.n, 0);
    const underFire = v.mine.structures.some((s) => s.attacked);

    // ---- progress: did the opponent lose a structure / HQ hp since the last think? (escalation, see plan())
    if (v.enemy.structs < this.prevStructs || (v.enemy.hqHp ?? 100) < this.prevHq) this.lastProgressAt = v.time;
    this.prevStructs = v.enemy.structs;
    this.prevHq = v.enemy.hqHp ?? 100;
    this.threat = Math.max(this.threat * 0.97, threatNear + (underFire ? 2 : 0));

    // ---- 3. defence
    const aaCount = myTowers.filter((s) => isAA(towerInfo.get(s.def))).length;
    const wantAA = this.seenAir > 0.5 ? Math.min(3, 1 + Math.floor(this.seenAir / 3)) : 0;
    const groundTowers = myTowers.filter((s) => groundScore(towerInfo.get(s.def)!.dps) > 0).length;
    const minTowers = role === 'structures' ? Math.min(24, 3 + Math.floor(v.time / 30)) : this.towerCap(v.time);
    const spots = [...v.spots.tower];
    const base = [...v.spots.base];
    const takeSpot = (list: { x: number; y: number }[]) => {
      while (list.length) {
        const s = list.shift()!;
        if (!usedSpots.has(`${s.x},${s.y}`)) { usedSpots.add(`${s.x},${s.y}`); return s; }
      }
      return undefined;
    };
    // ---- 2b. economy first: income buildings (extractors on my free deposits) once a minimal defence stands, while no enemy is near
    const earning = v.mine.structures.some((s) => s.building && (buildingInfo.get(s.def)?.income ?? 0) > 0);
    if (canBuild && !full() && !earning && aaCount >= wantAA && this.threat < 1 && groundTowers >= Math.min(2, minTowers) && (factories.length || v.infiniteAmmo)) {
      const earners = v.buildings.filter((b) => (b.income ?? 0) > 0).sort((a, b) => b.income! / b.cost - a.income! / a.cost || a.cost - b.cost);
      for (const b of earners) {
        const at = b.res
          ? v.spots.resource.find((r) => r.def === b.id)?.at.find(([x, y]) => !usedSpots.has(`${x},${y}`))
          : buildingSpot(b.w, b.h);
        if (!at) continue;
        if (spend(b.cost)) {
          usedSpots.add(`${at[0]},${at[1]}`);
          cmds.push({ type: 'build', side, defId: b.id, x: at[0], y: at[1] });
          notable = true;
        }
        break;
      }
    }

    let saving = false;
    for (let i = 0; i < 2 && canBuild && !full(); i++) {
      let pick: AiTowerInfo | undefined;
      let spot: { x: number; y: number } | undefined;
      if (aaCount + i < wantAA) {
        pick = v.towers.filter(isAA).sort((a, b) => airScore(b.dps) / b.cost - airScore(a.dps) / a.cost)[0];
        spot = pick && (takeSpot(base) ?? takeSpot(spots));
      } else if (groundTowers + i < minTowers) {
        // cost-effective against what we've seen; with heavy pressure prefer raw firepower
        // diminishing returns: what my towers already cover against a class counts less
        const have: Record<string, number> = {};
        for (const s of myTowers) for (const [ac, d] of Object.entries(towerInfo.get(s.def)?.dps ?? {})) have[ac] = (have[ac] ?? 0) + d;
        const value = (t: AiTowerInfo) => { let x = 0; for (const [ac, w] of Object.entries(weights)) x += (w * (t.dps[ac] ?? 0)) / (1 + (have[ac] ?? 0) / 40); return x; };
        const eff = (t: AiTowerInfo) => value(t) / (threatNear > 6 ? Math.sqrt(t.cost) : t.cost);
        pick = v.towers.filter((t) => groundScore(t.dps) > 0).sort((a, b) => eff(b) - eff(a) || a.cost - b.cost)[0];
        spot = pick && takeSpot(spots);
      }
      if (!pick || !spot) break;
      if (!spend(pick.cost)) { saving = true; break; } // defence first: save up for it
      cmds.push({ type: 'build', side, defId: pick.id, x: spot.x, y: spot.y });
      notable = true;
    }

    // ---- 4. research when rich
    if (!saving && !full() && v.time >= 90 && this.level >= 2) {
      const lab = v.buildings.find((b) => b.kind === 'lab');
      const labBuilding = v.mine.structures.some((s) => buildingInfo.get(s.def)?.kind === 'lab');
      if (v.needsLab && !v.hasLab) {
        if (canBuild && lab && !labBuilding && v.time >= 120 && money - lab.cost >= RICH + 50) {
          const at = buildingSpot(lab.w, lab.h);
          if (at && spend(lab.cost)) cmds.push({ type: 'build', side, defId: lab.id, x: at[0], y: at[1] });
        }
      } else if (!v.researching.length && v.research.length) {
        const aaFirst = this.seenAir > 0.5;
        const rank = (what: string) => (aaFirst && /air|unlock/.test(what) ? 0 : 1);
        const r = [...v.research].sort((a, b) => rank(a.what) - rank(b.what) || a.cost - b.cost)[0];
        if (money - r.cost >= RICH && spend(r.cost)) cmds.push({ type: 'research', side, upgradeId: r.id });
      }
    }

    // ---- 5. a tower that keeps running dry gets a bigger ammo rack
    if (!saving && !full()) {
      const rack = v.localUpgrades.find((u) => /ammoCapacity/.test(u.what));
      const dry = rack && myTowers.find((s) => !s.building && (s.ammo ?? 100) < 25 && rack.for.includes(s.def) && !s.ups?.includes(rack.id));
      if (rack && dry && money - rack.cost >= RICH && spend(rack.cost)) {
        cmds.push({ type: 'upgradeEntity', side, entityId: dry.id as EntityId, upgradeId: rack.id });
      }
    }

    // ---- 5b. structures role: spare money goes into local upgrades of finished towers (cheapest first)
    if (role === 'structures' && !saving && !full()) {
      const ups = v.localUpgrades.filter((u) => !/ammoCapacity/.test(u.what) || !v.infiniteAmmo).sort((a, b) => a.cost - b.cost);
      for (const u of ups) {
        const t = myTowers.find((s) => !s.building && u.for.includes(s.def) && !s.ups?.includes(u.id));
        if (!t) continue;
        if (money - u.cost >= RESERVE + 60 && spend(u.cost)) cmds.push({ type: 'upgradeEntity', side, entityId: t.id as EntityId, upgradeId: u.id });
        break;
      }
    }

    // ---- 6. the strike plan: stage a balanced group, release it together, escalate when it achieves nothing
    const sendable = v.units.filter((u) => launchable(v, u) && !(noFuel && u.fuel) && (u.needs || v.spawns.length));
    if (canBuild && canSend && !saving && !full() && v.time >= 45) this.launchBuilding(v, sendable, buildingInfo, money, cmds, buildingSpot, (c) => spend(c));
    if (canSend) {
      const r = this.plan(v, sendable, money - RESERVE, cmds, full);
      money -= r.spent;
      if (r.bought) notable = true;
    }

    const d: AiDecision = { commands: cmds.filter((c) => roleAllows(c, role)), meta: { source: 'scripted' } };
    const chance = this.opts.tauntChance ?? 0.25;
    if (notable && v.time - this.lastSayAt >= (this.opts.tauntCooldown ?? 45) && this.random() < chance) {
      const list = tauntsFor(this.opts.language ?? 'Russian');
      d.say = list[Math.floor(this.random() * list.length) % list.length];
      this.lastSayAt = v.time;
    }
    return d;
  }

  /**
   * No ground unit can be launched (or no aircraft while the opponent lacks anti-air and I'm rich):
   * build the launch building they need (barracks / airfield) if it is unlocked and affordable.
   */
  private launchBuilding(
    v: AiView, sendable: AiUnitInfo[], buildingInfo: Map<string, AiView['buildings'][number]>, money: number,
    cmds: Command[], spot: (w: number, h: number) => [number, number] | undefined, spend: (cost: number) => boolean,
  ): void {
    const pending = new Set(v.mine.structures.filter((s) => s.building).map((s) => s.def));
    const missing = (u: AiUnitInfo) => !!u.needs && !launchable(v, u) && buildingInfo.has(u.needs) && !pending.has(u.needs);
    const groundOk = sendable.some((u) => u.move !== 'air' && u.role !== 'raider');
    let want: AiUnitInfo | undefined;
    if (!groundOk) want = v.units.filter((u) => u.move !== 'air' && missing(u)).sort((a, b) => a.cost - b.cost)[0];
    if (!want && !sendable.some((u) => u.move === 'air') && v.enemy.antiAir <= 1) {
      want = v.units.filter((u) => u.move === 'air' && u.role === 'assault' && missing(u)).sort((a, b) => a.cost - b.cost)[0];
      const b = want && buildingInfo.get(want.needs!);
      if (b && money - b.cost < RICH + want.cost) want = undefined; // aircraft are a luxury: only when rich
    }
    const b = want && buildingInfo.get(want.needs!);
    if (!b) return;
    const at = spot(b.w, b.h);
    if (at && spend(b.cost)) cmds.push({ type: 'build', side: v.side, defId: b.id, x: at[0], y: at[1] });
  }

  /** Towers wanted now: a few early, more while the opponent is seen near my side (decaying memory), never unbounded. */
  private towerCap(time: number): number {
    return Math.min(2, 2 + Math.floor(time / 80)) + Math.min(2, Math.ceil(this.threat / 2));
  }

  /** Cost the next launched group is worth (rises with escalation level and time). */
  private targetCost(v: AiView, rallyMax: number, cheap: number): number {
    const t = TARGET_BASE + TARGET_PER_LEVEL * this.level + TARGET_PER_SECOND * v.time;
    return rallyMax > 0 ? Math.min(t, rallyMax * Math.max(cheap, t / Math.max(1, rallyMax))) : t;
  }

  /**
   * Strike plan. Returns money spent on units. New units are held (rally point if rules.squads, else an
   * entrench order where they stand); when the held group is worth `target` everyone is released with
   * matchSpeed. Without any way to hold units the group is bought in one go and matchSpeed-ed.
   */
  private plan(v: AiView, sendable: AiUnitInfo[], budget: number, cmds: Command[], full: () => boolean): { spent: number; bought: boolean } {
    const side = v.side;
    const army = v.mine.army ?? [];
    const alive = new Set(army.map((a) => a.id));
    for (const id of this.owned) if (!alive.has(id)) { this.owned.delete(id); this.launched.delete(id); }
    // claim the units bought last think (the newest of each type): scripted waves of the world are left alone
    for (const [def, n] of this.pending) {
      const cands = army.filter((a) => a.def === def && !a.away && !this.owned.has(a.id)).sort((a, b) => b.id - a.id);
      for (const a of cands.slice(0, n)) this.owned.add(a.id);
    }
    this.pending.clear();
    const unitDef = new Map(v.units.map((u) => [u.id, u]));
    const costOf = (a: { def: string }) => unitDef.get(a.def)?.cost ?? 0;

    const ground = sendable.filter((u) => u.move !== 'air' && u.role !== 'raider');
    const worn = new Set([...v.units.map((u) => u.armor), ...v.airArmor]);
    const structClasses = new Set<string>();
    for (const u of v.units) for (const ac of Object.keys(u.dps)) if (!worn.has(ac)) structClasses.add(ac);
    const strikeDps = (u: AiUnitInfo) => sum(u.dps, structClasses);
    const fieldDps = (u: AiUnitInfo) => { let x = 0; for (const [ac, d] of Object.entries(u.dps)) if (!structClasses.has(ac) && !this.isAir(v, ac)) x += d; return x; };
    const airDps = (u: AiUnitInfo) => sum(u.dps, v.airArmor);
    const strike = [...ground].sort((a, b) => (strikeDps(b) * b.hp) / b.cost ** 2 - (strikeDps(a) * a.hp) / a.cost ** 2 || a.cost - b.cost)[0];
    // escorts keep up with the strikers (a column moves at its slowest member's speed)
    const escort = [...ground].filter((u) => u !== strike && (!strike || u.speed >= 0.75 * strike.speed))
      .sort((a, b) => (fieldDps(b) * b.hp) / b.cost ** 2 - (fieldDps(a) * a.hp) / a.cost ** 2 || a.cost - b.cost)[0] ?? strike;
    const aa = this.seenAir > 0.5 ? [...ground].filter((u) => airDps(u) > 0).sort((a, b) => airDps(b) / b.cost - airDps(a) / a.cost)[0] : undefined;
    if (!strike) return { spent: 0, bought: false };

    // ---- holding: rally point, else entrench (only units that have the order)
    const rally = v.rally;
    const canEntrench = (u: AiUnitInfo | undefined) => !!u?.ab?.includes('entrench');
    const holdable = (u: AiUnitInfo) => !!rally || canEntrench(u);
    const holdMode = ground.length > 0 && ground.every(holdable);

    const mineArmy = army.filter((a) => this.owned.has(a.id));
    const held = mineArmy.filter((a) => a.held && !a.away && !this.launched.has(a.id));
    const fresh = mineArmy.filter((a) => !a.held && !a.away && !this.launched.has(a.id));
    const marching = mineArmy.filter((a) => this.launched.has(a.id));
    const heldCost = held.reduce((a, u) => a + costOf(u), 0);
    this.stagedCost = heldCost;
    const heldN = held.length;

    // escalation: a wave that is gone without hurting the opponent, or a long stretch without progress
    if (this.waveAt >= 0 && !marching.length) {
      if (this.lastProgressAt < this.waveAt) { this.level++; this.lastEscalateAt = v.time; }
      this.waveAt = -1;
    }
    if (v.time - Math.max(this.lastProgressAt, this.firstLaunchAt, this.lastEscalateAt) >= ESCALATE_AFTER && v.time >= this.firstLaunchAt) {
      this.level++;
      this.lastEscalateAt = v.time;
    }

    const cheapest = ground.reduce((a, u) => Math.min(a, u.cost), Infinity);
    // while a wave is hurting the opponent, reinforcements follow in smaller groups (keep the pressure on)
    const pressing = marching.length > 0 && v.time - this.lastProgressAt < 60 && this.lastProgressAt >= this.waveAt;
    const target = this.targetCost(v, rally?.max ?? 0, cheapest) * (pressing ? 0.3 : 1);
    this.target = target;

    // fresh units: hold them where they stand
    if (holdMode && fresh.length && !full()) {
      if (rally) {
        if (!rally.set) {
          const lb = [...Object.values(v.launch)].find((l) => l.length)?.[0];
          const st = lb !== undefined ? v.mine.structures.find((s) => s.id === lb) : undefined;
          const at = st ?? v.hq;
          if (at) cmds.push({ type: 'setRally', side, point: { x: at.x + 0.5, y: at.y + 0.5 } });
        }
      } else {
        const ids = fresh.filter((a) => canEntrench(unitDef.get(a.def))).map((a) => a.id);
        if (ids.length) {
          const cx = fresh.reduce((a, u) => a + u.x, 0) / fresh.length, cy = fresh.reduce((a, u) => a + u.y, 0) / fresh.length;
          cmds.push({ type: 'orderUnits', side, ids, order: { type: 'entrench', x: cx, y: cy } });
        }
      }
    } else if (!holdMode && fresh.length && !full()) {
      // no way to hold them: send the freshly bought group together at once
      const ids = fresh.map((a) => a.id);
      cmds.push({ type: 'orderUnits', side, ids, order: { type: 'matchSpeed' } });
      for (const id of ids) this.launched.add(id);
      this.markLaunch(v);
    }

    // opportunity: the opponent's visible army is much smaller than mine: go now (a win snowballs)
    let enemyCost = 0;
    for (const [d, n] of Object.entries(v.enemy.units)) enemyCost += (unitDef.get(d)?.cost ?? 0) * n;
    const mineCost = army.reduce((a, u) => a + (u.away ? 0 : costOf(u)), 0);
    const ahead = mineCost >= 1.1 * enemyCost + 300;

    // launch: the held group is worth the target (or I clearly outnumber what the opponent shows)
    if (holdMode && heldN >= 2 && (heldCost >= 0.9 * target || (ahead && heldCost >= 300)) && !full()) {
      const ids = held.map((a) => a.id);
      cmds.push({ type: 'orderUnits', side, ids, order: { type: 'matchSpeed' } });
      cmds.push({ type: 'orderUnits', side, ids, order: { type: 'resume' } });
      if (rally) cmds.push({ type: 'releaseSquad', side });
      for (const id of ids) this.launched.add(id);
      this.markLaunch(v);
    }

    // ---- buying: keep staging the mix until the group is worth the target
    let spent = 0;
    let bought = false;
    const fracs: [AiUnitInfo | undefined, number][] = aa ? [[strike, 0.55], [escort, 0.3], [aa, 0.15]] : [[strike, 0.65], [escort, 0.35]];
    const staged = new Map<string, number>();
    for (const a of [...held, ...fresh]) staged.set(a.def, (staged.get(a.def) ?? 0) + costOf(a));
    let total = heldCost + fresh.reduce((a, u) => a + costOf(u), 0);
    // not holding: save up and buy the whole group in one go
    const need = holdMode ? target - total : target;
    if (!holdMode && budget < target) return { spent, bought };
    if (v.time < 30) return { spent, bought };
    let left = holdMode ? need : target;
    const cap = holdMode ? 8 : 12;
    for (let n = 0; n < cap && left > 0 && !full(); n++) {
      // the unit type furthest behind its share of the mix goes first
      const pick = fracs.filter(([u]) => !!u).sort((a, b) => ((staged.get(a[0]!.id) ?? 0) / a[1]) - ((staged.get(b[0]!.id) ?? 0) / b[1]))[0]?.[0];
      if (!pick || budget - spent < pick.cost) break;
      const from = pick.needs ? v.launch[pick.needs] : undefined;
      if (from) cmds.push({ type: 'spawnUnit', side, unitId: pick.id, fromId: from[this.launchIdx++ % from.length] });
      else cmds.push({ type: 'spawnUnit', side, unitId: pick.id, spawnId: v.spawns[this.spawnIdx++ % v.spawns.length] });
      spent += pick.cost;
      left -= pick.cost;
      total += pick.cost;
      staged.set(pick.id, (staged.get(pick.id) ?? 0) + pick.cost);
      this.pending.set(pick.id, (this.pending.get(pick.id) ?? 0) + 1);
      bought = true;
    }
    return { spent, bought };
  }

  private isAir(v: AiView, ac: string): boolean { return v.airArmor.includes(ac); }

  private markLaunch(v: AiView): void {
    this.waveAt = v.time;
    if (this.firstLaunchAt === Infinity) this.firstLaunchAt = v.time;
    this.lastEscalateAt = Math.max(this.lastEscalateAt, v.time);
  }
}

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
 *   6. spare money goes into a mixed squad sent in one go (bigger as the game goes on), only of units
 *      I can launch (def.requiresBuilding: from my own building of that def, `fromId` spread over
 *      them); a missing launch building (barracks, airfield) is built when affordable.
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
const MAX_COMMANDS = 8;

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
  private squads = 0;
  private spawnIdx = 0;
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

    const threatNear = v.enemy.groups.filter((g) => g.near && !g.air).reduce((a, g) => a + g.n, 0);
    const underFire = v.mine.structures.some((s) => s.attacked);

    // ---- 3. defence
    const aaCount = myTowers.filter((s) => isAA(towerInfo.get(s.def))).length;
    const wantAA = this.seenAir > 0.5 ? Math.min(3, 1 + Math.floor(this.seenAir / 3)) : 0;
    const groundTowers = myTowers.filter((s) => groundScore(towerInfo.get(s.def)!.dps) > 0).length;
    const minTowers = role === 'structures' ? Math.min(24, 3 + Math.floor(v.time / 30)) : Math.min(14, 2 + Math.floor(v.time / 60));
    const spots = [...v.spots.tower];
    const base = [...v.spots.base];
    const takeSpot = (list: { x: number; y: number }[]) => {
      while (list.length) {
        const s = list.shift()!;
        if (!usedSpots.has(`${s.x},${s.y}`)) { usedSpots.add(`${s.x},${s.y}`); return s; }
      }
      return undefined;
    };
    let saving = false;
    for (let i = 0; i < 2 && canBuild && !full(); i++) {
      let pick: AiTowerInfo | undefined;
      let spot: { x: number; y: number } | undefined;
      if (aaCount + i < wantAA) {
        pick = v.towers.filter(isAA).sort((a, b) => airScore(b.dps) / b.cost - airScore(a.dps) / a.cost)[0];
        spot = pick && (takeSpot(base) ?? takeSpot(spots));
      } else if (threatNear > 0 || underFire || groundTowers + i < minTowers) {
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

    // ---- 3b. income buildings (extractors on my free deposits) early, while no enemy is near: they pay for themselves
    const earning = v.mine.structures.some((s) => s.building && (buildingInfo.get(s.def)?.income ?? 0) > 0);
    // (saving up for routine towers does not block it: an extractor pays for them later; saving for anti-air does)
    if (canBuild && !(saving && aaCount < wantAA) && !full() && !earning && threatNear === 0 && !underFire && (factories.length || v.infiniteAmmo)) {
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

    // ---- 4. research when rich
    if (!saving && !full() && v.time >= 90) {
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

    // ---- 6. attack with spare money: only units I can launch (and fuel burners only if I make fuel)
    const sendable = v.units.filter((u) => launchable(v, u) && !(noFuel && u.fuel) && (u.needs || v.spawns.length));
    if (canBuild && canSend && !saving && !full() && threatNear === 0 && v.time >= 45) this.launchBuilding(v, sendable, buildingInfo, money, cmds, buildingSpot, (c) => spend(c));
    const holdBack = saving || (threatNear > 0 && role !== 'units') || v.time < 45;
    const squad = !canSend || holdBack ? [] : this.squad(v, sendable, money - RESERVE);
    if (squad.length) {
      const spawnId = v.spawns.length ? v.spawns[this.spawnIdx++ % v.spawns.length] : undefined;
      for (const u of squad) {
        if (full()) break;
        if (!spend(u.cost)) break;
        const from = u.needs ? v.launch[u.needs] : undefined;
        if (from) cmds.push({ type: 'spawnUnit', side, unitId: u.id, fromId: from[this.launchIdx++ % from.length] });
        else cmds.push({ type: 'spawnUnit', side, unitId: u.id, spawnId });
      }
      this.squads++;
      notable = true;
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

  /** A mixed squad of `units` that fits the budget, or [] if not even the minimal squad does. */
  private squad(v: AiView, units: AiUnitInfo[], budget: number): AiUnitInfo[] {
    const ground = units.filter((u) => u.move !== 'air' && u.role !== 'raider').sort((a, b) => a.cost - b.cost);
    if (!ground.length) return [];
    const size = Math.min(8, 3 + Math.floor(v.time / 150));
    const cheap = ground[0];
    const tough = [...ground].sort((a, b) => b.hp - a.hp)[0];
    const mid = ground[Math.floor(ground.length / 2)];
    const plan: AiUnitInfo[] = [tough, mid];
    // aircraft when the opponent has little anti-air (every other squad)
    const plane = units.filter((u) => u.move === 'air' && u.role === 'assault').sort((a, b) => a.cost - b.cost)[0];
    if (plane && v.enemy.antiAir <= 1 && this.squads % 2 === 1) plan.push(plane);
    const raider = units.find((u) => u.role === 'raider' && u.move !== 'air');
    if (raider && this.squads % 3 === 2) plan.push(raider);
    while (plan.length < size) plan.push(cheap);
    const minimal = [mid, cheap, cheap];
    const cost = (l: AiUnitInfo[]) => l.reduce((a, u) => a + u.cost, 0);
    // save up for a proper group (the bar rises as the game goes on) rather than trickling units in
    if (cost(minimal) > budget || budget < Math.min(450, 150 + v.time / 2)) return [];
    // drop the most expensive extras until it fits
    while (cost(plan) > budget && plan.length > 3) {
      let i = 0;
      for (let j = 1; j < plan.length; j++) if (plan[j].cost > plan[i].cost) i = j;
      plan.splice(i, 1);
    }
    return cost(plan) <= budget ? plan : minimal;
  }
}

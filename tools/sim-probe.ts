/**
 * Headless balance probe.
 *
 *   npm run probe -- [world.json] [seconds] [--bot | --push | --air] [--seed N] [--every S] [--log] [--no-ai]
 *   npx tsx tools/sim-probe.ts src/content/default-world.json 600 --bot
 *
 * Runs the simulation without UI and prints a timeline plus a summary: outcome, time, money,
 * towers alive/lost, deliveries, out-of-ammo events, kills by unit type, and a one-line
 * `RESULT ...` (grep-friendly) including the enemy units left alive (`*` = entrenched).
 *
 * --bot   a scripted "reasonable novice" player (see the bot section below): picks towers by
 *         threat, places them on enemy routes within truck reach of a road, steers factory
 *         production to what its towers lack, buys an upgrade now and then, researches anti-air
 *         once aircraft show up, builds a depot when the factory clogs, and sends allied units
 *         against tanks dug in out of reach (and a few late in the game).
 * --push  the same bot playing the allied-push strategy: a lean tower line, and every spare
 *         coin saved up into columns of allied units (PUSH_UNIT=armor|cheap|heavy, default armor:
 *         2 tanks + the mid unit + 2 of the cheapest), with a refinery first if they burn fuel.
 * --air   the push bot going for air power instead: lab, the research chain that unlocks the
 *         airfield and aircraft, an airfield, then strike aircraft launched from it (spawnUnit fromId).
 * A world with ai.enemy != 'none' runs the enemy ScriptedAi every ai.thinkInterval s (--no-ai: waves only;
 * --ai: run it even when the world says 'none'; --ai-player: the player side is a ScriptedAi too, computer vs computer).
 * --log   prints structure/truck/allied losses (with the enemies nearby), builds, research.
 * Debug env: TRACE=from-to dumps entities every 2 s in that window; BOTDBG=1 prints bot decisions.
 *
 * A map without a player factory stays without one (the bot only rebuilds a factory it lost):
 * that's the logistics counterfactual.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { Side, TowerDef, UnitDef, World } from '../src/core/schema';
import type { Entity, GameEvent } from '../src/core/types';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { canPlace } from '../src/core/grid';
import { findPath, nearestRoadTile } from '../src/core/pathfinding';
import { SUPPLY_RADIUS } from '../src/core/logistics';
import { ScriptedAi } from '../src/ai/scripted';
import { buildAiView } from '../src/ai/view';
import { entityStat, entityWeapons, isUnlocked, makeStatContext, weaponAmmoTypes, weaponTargets } from '../src/core/stats';

// ---------------------------------------------------------------- args

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const opt = (name: string, def: number): number => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : def;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !['--seed', '--every'].includes(args[i - 1] ?? ''));
const worldPath = positional.find((a) => a.endsWith('.json')) ?? resolve(here, '../src/content/default-world.json');
const seconds = Number(positional.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 600);
const air = flags.has('--air'); // bot variant: lean defence, then lab → airfield/aviation research → air strikes
const push = flags.has('--push') || air; // bot variant: spends spare money on an allied push instead of extra towers
const bot = flags.has('--bot') || push;
const PUSH_UNIT = process.env.PUSH_UNIT ?? 'armor';
const seed = opt('--seed', 1);
const every = opt('--every', 30);
const log = flags.has('--log');
const trace = process.env.TRACE ? process.env.TRACE.split('-').map(Number) : null;

const parsed = validateWorld(JSON.parse(readFileSync(worldPath, 'utf8')));
if (!parsed.ok || !parsed.world) {
  console.error(`invalid world ${worldPath}:\n${parsed.errors.join('\n')}`);
  process.exit(1);
}
const world: World = parsed.world;
const sim = new Simulation(world, seed);
const statCtx = () => makeStatContext(sim.world, sim.defs, sim.grid, sim.state);

// ---------------------------------------------------------------- stats

const ME: Side = 'player';
const stats = {
  deliveries: { player: 0, enemy: 0 },
  towerDeliveries: { player: 0, enemy: 0 },
  roundsDelivered: { player: 0, enemy: 0 },
  depotPushes: { player: 0, enemy: 0 },
  outOfAmmo: { player: 0, enemy: 0 },
  towersBuilt: 0,
  towersLost: { player: 0, enemy: 0 },
  trucksLost: { player: 0, enemy: 0 },
  kills: new Map<string, number>(), // enemy unit types killed
  losses: new Map<string, number>(), // player entities destroyed, by def
  rejected: 0,
  /** rejected commands by side and reason */
  rejectedBy: new Map<string, number>(),
  upgrades: 0,
  allied: 0,
  sustain: new Map<string, number>(), // phase 8: retreat / rearmed / departed / outOfFuel / crashed, by side and def
};
const sideOf = new Map<number, Side>();
const kindOf = new Map<number, string>();
const heat = new Map<number, number>(); // tile index in our zone -> enemy unit-seconds
let seenAir = false;

const inc = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

function record(ev: GameEvent[]): void {
  for (const e of ev) {
    switch (e.type) {
      case 'delivered': {
        const side = sideOf.get(e.truckId) ?? sim.state.entities[e.truckId]?.side ?? 'player';
        const to = sim.state.entities[e.toId];
        if (to?.kind === 'building') stats.depotPushes[side]++;
        else { stats.deliveries[side]++; stats.roundsDelivered[side] += e.rounds; if (to?.kind === 'tower') stats.towerDeliveries[side]++; }
        break;
      }
      case 'outOfAmmo': {
        const s = sim.state.entities[e.entityId]?.side;
        if (s) stats.outOfAmmo[s]++;
        if (s === ME) dryTowers.set(e.entityId, (dryTowers.get(e.entityId) ?? 0) + 1);
        break;
      }
      case 'destroyed':
        if (e.kind === 'tower') stats.towersLost[e.side]++;
        if (e.kind === 'tower' && e.side === ME) losses.push({ x: e.x, y: e.y, t: sim.state.time });
        if (e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior === 'supply') {
          stats.trucksLost[e.side]++;
          if (e.side === ME) truckLosses.push(sim.state.time);
        }
        if (e.side === 'enemy' && e.kind === 'unit') inc(stats.kills, e.defId);
        if (e.side === ME) inc(stats.losses, e.defId);
        if (e.cause === 'fuel') inc(stats.sustain, `${e.side[0]}:crashed:${e.defId}`);
        if (log && (e.kind !== 'unit' || e.side === ME || sim.defs.units.get(e.defId)?.behavior === 'supply'))
          console.log(`  ${sim.state.time.toFixed(1)} destroyed ${e.side} ${e.defId} at (${e.x.toFixed(0)},${e.y.toFixed(0)})  near: ` +
            [...new Map(Object.values(sim.state.entities).filter((o) => o.side !== e.side && o.kind === 'unit' && Math.hypot(o.x - e.x, o.y - e.y) < 6)
              .reduce((m, o) => m.set(o.defId + (o.state === 'entrenched' ? '*' : ''), (m.get(o.defId + (o.state === 'entrenched' ? '*' : '')) ?? 0) + 1), new Map<string, number>()))]
              .map(([k, v]) => `${k}x${v}`).join(' '));
        break;
      case 'built':
        if (log) { const b = sim.state.entities[e.entityId]; if (b) console.log(`  ${sim.state.time.toFixed(1)} built ${b.side} ${b.defId} at (${b.tile?.x},${b.tile?.y})`); }
        break;
      case 'researched':
        if (log) console.log(`  ${sim.state.time.toFixed(1)} researched ${e.side} ${e.upgradeId}`);
        break;
      case 'spawned': {
        const ent = sim.state.entities[e.entityId];
        if (ent) { sideOf.set(ent.id, ent.side); kindOf.set(ent.id, ent.defId); }
        break;
      }
      case 'retreat': case 'rearmed': case 'outOfFuel': {
        const ent = sim.state.entities[e.entityId];
        if (ent) inc(stats.sustain, `${ent.side[0]}:${e.type}${e.type === 'retreat' ? '/' + e.reason : ''}:${ent.defId}`);
        break;
      }
      case 'departed': inc(stats.sustain, `${e.side[0]}:departed:${e.defId}`); break;
      case 'commandRejected': stats.rejected++; inc(stats.rejectedBy, `${e.command.side}: ${e.command.type} ${e.reason}`); if (log) console.log(`  ${sim.state.time.toFixed(1)} rejected ${JSON.stringify(e.command)}: ${e.reason}`); break;
      default: break;
    }
  }
}

// ---------------------------------------------------------------- bot
//
// A reasonable novice. Every BOT_EVERY seconds it:
//   - sets each factory to the ammo type its consumers lack most (weighted by cost, typed by threat),
//   - rebuilds a lost factory, builds a lab and researches anti-air tech once aircraft show up,
//   - builds a tower picked by threat (armor seen -> best anti-armor tower, air -> anti-air,
//     otherwise the cheap anti-infantry one) on the free tile that covers the most enemy
//     traffic, but only where a road truck can park within SUPPLY_RADIUS,
//   - occasionally buys a local upgrade (radar on AA once stealth is seen, ammo rack on a tower
//     that ran dry, otherwise a turret motor),
//   - late in the game, with spare money, sends a few allied units down the road.

type Tile = { x: number; y: number };
const W = world.map.width;
const BOT_EVERY = 5;
const seen = { air: 0, armored: 0, light: 0, infantry: 0, stealth: 0 };
const seenIds = new Set<number>();
const dryTowers = new Map<number, number>(); // tower id -> outOfAmmo events
const truckLosses: number[] = [];
const airHeat = new Map<number, number>(); // same for aircraft
const losses: { x: number; y: number; t: number }[] = []; // where our towers died
let lastUpgradeAt = -999;
let alliedSpawned = 0;
let lastSquadAt = -999;

function zoneTiles(): Tile[] {
  const zones = world.map.buildZones.filter((z) => z.side === ME).map((z) => z.rect);
  const rects = zones.length ? zones : [{ x: 0, y: 0, w: world.map.width, h: world.map.height }];
  const out: Tile[] = [];
  for (const r of rects) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) out.push({ x, y });
  return out;
}
const myZone = zoneTiles();
// Only a lost factory gets rebuilt (a map without one stays without: the logistics counterfactual).
const startedWithFactory = world.map.structures.some((s) => s.side === ME && world.buildings.find((b) => b.id === s.defId)?.kind === 'factory');
const inMyZone = new Set(myZone.map((t) => t.y * W + t.x));

const ents = () => Object.values(sim.state.entities);
const mine = (pred: (e: Entity) => boolean) => ents().filter((e) => e.side === ME && pred(e));
const bkind = (e: Entity) => (e.kind === 'building' ? sim.defs.buildings.get(e.defId)?.kind : undefined);
const myHq = () => mine((e) => bkind(e) === 'hq')[0];

/** Prior heat: the road routes from every enemy spawn to our HQ (what a player reads off the map). */
function seedHeat(): void {
  const hq = myHq();
  if (!hq) return;
  for (const sp of world.map.spawns.filter((s) => s.side !== ME)) {
    const path = findPath(sim.grid, sim.defs, 'road', { x: sp.x, y: sp.y }, { x: hq.x, y: hq.y });
    for (const p of path ?? []) {
      const i = Math.floor(p.y) * W + Math.floor(p.x);
      if (inMyZone.has(i)) heat.set(i, (heat.get(i) ?? 0) + 3);
    }
  }
}

function trackHeat(): void {
  for (const e of ents()) {
    if (e.side === ME || e.kind !== 'unit') continue;
    const u = sim.defs.units.get(e.defId);
    if (!u || u.behavior === 'supply') continue;
    if (!seenIds.has(e.id)) {
      seenIds.add(e.id);
      const ac = u.armorClass as keyof typeof seen;
      if (ac in seen) seen[ac]++;
      if (u.stealth > 0) seen.stealth++;
    }
    if (e.layer === 'air') {
      seenAir = true;
      const j = Math.floor(e.y) * W + Math.floor(e.x);
      if (inMyZone.has(j)) airHeat.set(j, (airHeat.get(j) ?? 0) + 1);
      continue;
    }
    const i = Math.floor(e.y) * W + Math.floor(e.x);
    if (inMyZone.has(i)) heat.set(i, (heat.get(i) ?? 0) + 1);
  }
}

// --- tower classification (data driven: by weapons and ammo, no hardcoded ids)
function towerScore(t: TowerDef, armor: string): number {
  let best = 0;
  for (const wid of t.weapons) {
    const w = sim.defs.weapons.get(wid);
    if (!w) continue;
    const layer = armor === 'air' ? 'air' : 'ground';
    if (!w.targets.includes(layer)) continue;
    for (const a of w.ammoTypes) {
      const am = sim.defs.ammoTypes.get(a)!;
      best = Math.max(best, (am.damage * w.damageMul * (am.vsArmor[armor] ?? 1)) / w.reloadTime);
    }
  }
  return best;
}
const canHitAir = (t: TowerDef) => t.weapons.some((w) => sim.defs.weapons.get(w)?.targets.includes('air'));
function towerRange(t: TowerDef): number {
  return Math.max(0, ...t.weapons.map((w) => Math.min(sim.defs.weapons.get(w)?.range ?? 0, t.detectionRange)));
}

/** Free tile in our zone where trucks can reach the tower, scored by enemy traffic it covers. */
function bestSpot(t: TowerDef): Tile | null {
  const r = towerRange(t);
  const towers = mine((e) => e.kind === 'tower');
  const hq = myHq();
  const dugIn = ents().filter((e) => e.side !== ME && e.state === 'entrenched').map((e) => ({
    x: e.x, y: e.y, r: Math.max(0, ...e.weapons.map((w) => sim.defs.weapons.get(w.weaponId)?.range ?? 0)) }));
  let best: Tile | null = null, bs = 0;
  for (const c of myZone) {
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, 1, 1)) continue;
    const cx = c.x + 0.5, cy = c.y + 0.5;
    const road = nearestRoadTile(sim.grid, sim.defs, { x: cx, y: cy });
    if (!road || Math.hypot(road.x - cx, road.y - cy) > SUPPLY_RADIUS - 0.5) continue;
    if (dugIn.some((u) => Math.hypot(u.x - cx, u.y - cy) <= u.r + 0.5)) continue; // under fire from a dug-in tank
    // Aircraft go for the HQ and the factory: anti-air guards home, not the front line.
    if (canHitAir(t) && hq && Math.hypot(hq.x - cx, hq.y - cy) > 10) continue;
    let s = 0;
    for (const [i, h] of canHitAir(t) && airHeat.size ? airHeat : heat) {
      const d = Math.hypot((i % W) + 0.5 - cx, Math.floor(i / W) + 0.5 - cy);
      if (d <= r) s += h * (1 - (0.5 * d) / r);
    }
    // Siege: an anti-armor tower that outranges a dug-in tank is worth a lot.
    if (towerScore(t, 'armored') >= 20) for (const u of dugIn) {
      const d = Math.hypot(u.x - cx, u.y - cy);
      if (d <= r - 0.3) s += 60;
    }
    for (const o of towers) {
      const d = Math.hypot(o.x - cx, o.y - cy);
      if (d < 1.5) s *= 0.6; // don't stack everything under one bomb
    }
    // Hold the line forward, where the approach roads meet, rather than at the HQ gate
    // (anti-air stays back: aircraft fly straight for the HQ and the trucks)...
    if (hq && !canHitAir(t)) s *= 1 + Math.min(1, Math.hypot(hq.x - cx, hq.y - cy) / 25);
    // ...but not where towers keep dying.
    for (const l of losses) {
      const d = Math.hypot(l.x - cx, l.y - cy);
      if (d < 3 && sim.state.time - l.t < 90) s *= 0.5;
    }
    if (s > bs) { bs = s; best = c; }
  }
  return best;
}

function build(defId: string, at: Tile | null): boolean {
  if (!at) return false;
  sim.enqueue({ type: 'build', side: ME, defId, x: at.x, y: at.y });
  stats.towersBuilt++;
  return true;
}

/** Depot: next to the main road, about halfway between home and the defence line. */
function depotSpot(defId: string): Tile | null {
  const b = sim.defs.buildings.get(defId)!;
  const hq = myHq();
  const towers = mine((e) => e.kind === 'tower');
  if (!hq || !towers.length) return buildingSpot(defId);
  const fx = towers.reduce((a, t) => a + t.x, 0) / towers.length, fy = towers.reduce((a, t) => a + t.y, 0) / towers.length;
  const gx = (hq.x + fx) / 2 + (fx - hq.x) * 0.15, gy = (hq.y + fy) / 2;
  let best: Tile | null = null, bd = Infinity;
  for (const c of myZone) {
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, b.w, b.h)) continue;
    const cx = c.x + b.w / 2, cy = c.y + b.h / 2;
    const road = nearestRoadTile(sim.grid, sim.defs, { x: cx, y: cy });
    if (!road || Math.hypot(road.x - cx, road.y - cy) > 2) continue;
    const d = Math.hypot(cx - gx, cy - gy);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

/** Free 2x2-ish spot for a building near our HQ, next to a road. */
function buildingSpot(defId: string): Tile | null {
  const b = sim.defs.buildings.get(defId)!;
  const hq = myHq();
  if (!hq) return null;
  let best: Tile | null = null, bd = Infinity;
  for (const c of myZone) {
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, b.w, b.h)) continue;
    const cx = c.x + b.w / 2, cy = c.y + b.h / 2;
    const road = nearestRoadTile(sim.grid, sim.defs, { x: cx, y: cy });
    if (!road || Math.hypot(road.x - cx, road.y - cy) > 2.5) continue;
    const d = Math.hypot(cx - hq.x, cy - hq.y);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

function botBuild(): void {
  const side = sim.state.sides[ME];
  const ctx = statCtx();
  const reserve = 40; // keep something for ammo production
  const money = () => side.money - reserve;
  const towers = mine((e) => e.kind === 'tower');
  const unlocked = world.towers.filter((t) => isUnlocked(ctx, ME, t.id));
  const count = (pred: (t: TowerDef) => boolean) => towers.filter((e) => pred(sim.defs.towers.get(e.defId)!)).length;

  // 1. Lost the factory? Rebuild it first: no factory, no ammo.
  const factoryDef = world.buildings.find((b) => b.kind === 'factory' && !b.locked && b.produces.length > 2);
  if (factoryDef && startedWithFactory && !mine((e) => bkind(e) === 'factory').length) {
    if (money() >= factoryDef.cost) build(factoryDef.id, buildingSpot(factoryDef.id));
    return;
  }

  // 2. What does the threat call for?
  const pickBest = (armor: string, pool: TowerDef[]) =>
    pool.filter((t) => towerScore(t, armor) > 0).sort((a, b) =>
      towerScore(b, armor) / b.cost - towerScore(a, armor) / a.cost || (a.id < b.id ? -1 : 1))[0];
  const aaPool = unlocked.filter(canHitAir);
  const aaCount = count(canHitAir);
  const wantAA = seenAir ? Math.min(3, 1 + Math.floor(seen.air / 4)) : 0;
  const armorPool = unlocked.filter((t) => towerScore(t, 'armored') > 0);
  const atCount = count((t) => towerScore(t, 'armored') >= 20);
  const cap = push ? 3 : 6; // the push variant keeps a lean defence and sends squads instead
  const wantAT = seen.armored ? Math.min(cap, 1 + Math.ceil(seen.armored / 2)) : (seen.light ? 1 + Math.floor(seen.light / 3) : 0);
  const antiInf = pickBest('infantry', unlocked.filter((t) => !canHitAir(t)));
  const infCount = count((t) => t.id === antiInf?.id);
  const wantInf = Math.min(push ? 3 : 5, 1 + Math.floor(seen.infantry / 10));

  // Push strategy: after the first waves, units come before more towers (AA still first).
  // Late game with a solid line: now and then a squad goes out to thin the enemy before the last waves.
  if (!push && sim.state.time >= 400 && towers.length >= 8 && sim.state.time - lastSquadAt >= 60 && botSquad(money())) {
    lastSquadAt = sim.state.time;
    return;
  }
  // Push variant: once a lean defence stands, squads come before more towers.
  if (push && sim.state.time >= 150 && towers.length >= 5 && aaCount >= wantAA) {
    if (air && botAir(ctx, money())) return;
    // Save up and launch one big column: trickling units die one by one.
    const col = air ? [] : pushColumn(ctx);
    if (col.length) {
      // armour burns fuel: a refinery first, or the column stalls halfway
      if (needsRefinery(col)) { if (money() >= refineryDef()!.cost) build(refineryDef()!.id, buildingSpot(refineryDef()!.id)); return; }
      const cost = col.reduce((a, u) => a + u.cost, 0);
      if (money() >= cost) {
        for (const u of col) sendUnit(u);
        return;
      }
      return; // keep saving (the lean defence above is rebuilt first when it thins out)
    }
  }
  const sieging = siege();
  if (process.env.BOTDBG) console.log(`  bot t=${sim.state.time} money=${side.money.toFixed(0)} siege=${sieging} aa=${aaCount}/${wantAA} at=${atCount}/${wantAT} inf=${infCount}/${wantInf}`);
  let pick: TowerDef | undefined;
  if (aaCount < wantAA) {
    // prefer the strongest AA we can field (missiles once researched), else the cheapest
    pick = aaPool.sort((a, b) => towerScore(b, 'air') - towerScore(a, 'air'))[0];
  } else if (atCount < wantAT || sieging === 'tower') {
    pick = armorPool.filter((t) => !canHitAir(t) || t.locked).sort((a, b) => towerScore(b, 'armored') - towerScore(a, 'armored'))[0];
  } else if (antiInf && infCount < wantInf) {
    pick = antiInf;
  }

  // 3. Air threat and no lab yet: a lab plus anti-air research is worth more than one more tower.
  const labDef = world.buildings.find((b) => b.kind === 'lab');
  const research = world.upgrades.filter((u) => u.scope === 'global' && !side.researched.includes(u.id) &&
    !side.researching.some((r) => r.upgradeId === u.id) && u.requires.every((q) => side.researched.includes(q)));
  const aaResearch = research.find((u) => u.effects.some((f) =>
    (f.type === 'unlock' && world.towers.some((t) => t.id === f.defId && canHitAir(t))) ||
    (f.type === 'addTargetLayer' && f.layer === 'air')));
  const wantResearch = seenAir && seen.air >= 3 && aaResearch && aaCount >= 1;
  if (wantResearch && labDef) {
    const lab = mine((e) => bkind(e) === 'lab')[0];
    if (!lab) {
      if (money() >= labDef.cost && (!pick || towers.length >= 8)) { build(labDef.id, buildingSpot(labDef.id)); return; }
    } else if (lab.buildRemaining <= 0 && money() >= aaResearch.cost) {
      sim.enqueue({ type: 'research', side: ME, upgradeId: aaResearch.id });
      return;
    }
  }

  // Factory storage clogged with ammo nobody needs right now: a depot takes the surplus
  // (and doubles as a forward reload point for the trucks).
  const depotDef = world.buildings.find((b) => b.kind === 'depot');
  const fac = mine((e) => bkind(e) === 'factory')[0];
  if (depotDef && fac && !mine((e) => bkind(e) === 'depot').length && money() >= depotDef.cost &&
      Object.values(fac.ammo).reduce((a, b) => a + b, 0) >= 0.7 * (sim.defs.buildings.get(fac.defId)?.storage ?? 1)) {
    build(depotDef.id, depotSpot(depotDef.id));
    return;
  }

  // Stealth raiders over the base and no AA can see them: radar first.
  if (seen.stealth && botUpgrade(money(), 10)) { lastUpgradeAt = sim.state.time; return; }

  if (pick) {
    if (money() >= pick.cost) build(pick.id, bestSpot(pick));
    return; // save up for it
  }

  // Tanks dug in out of every tower's reach: save up and send units to dig them out.
  if (sieging === 'push') { botSquad(money()) || (money() >= 300 && botSpawn()); return; }

  // 4. Nothing urgent: an upgrade now and then.
  if (sim.state.time - lastUpgradeAt >= 30 && botUpgrade(money())) { lastUpgradeAt = sim.state.time; return; }

  // 5. Spare money: one more tower of whatever the latest threat is, or (late) an allied push
  //    -- also the way to dig out tanks that sit outside every tower's reach.
  const dug = ents().filter((e) => e.side !== ME && e.state === 'entrenched').length;
  if ((push ? sim.state.time >= 150 : sim.state.time >= 360 || dug >= 2) && botSquad(money())) return;
  if (push) return; // saving for the next squad
  const extra = seen.armored ? armorPool.sort((a, b) => towerScore(b, 'armored') - towerScore(a, 'armored'))[0] : antiInf;
  if (extra && money() >= extra.cost + 250 && towers.length < 14) build(extra.id, bestSpot(extra));
}

/**
 * Dug-in enemy tanks that none of our anti-armor towers reach: 'tower' if a new tower could
 * outrange one of them from our zone, 'push' if only units can dig them out, else null.
 */
function siege(): 'tower' | 'push' | null {
  const atDefs = world.towers.filter((t) => towerScore(t, 'armored') >= 20 && isUnlocked(statCtx(), ME, t.id));
  // (a dry tower reaches nothing)
  const at = mine((e) => e.kind === 'tower' && towerScore(sim.defs.towers.get(e.defId)!, 'armored') >= 20 &&
    Object.values(e.ammo).some((n) => n >= 1));
  const open = ents().filter((u) => u.side !== ME && u.state === 'entrenched' &&
    !at.some((t) => Math.hypot(t.x - u.x, t.y - u.y) <= towerRange(sim.defs.towers.get(t.defId)!)));
  if (!open.length) return null;
  // Trucks keep dying on the road: towers alone won't fix it, units must clear the road.
  if (truckLosses.filter((t) => sim.state.time - t < 60).length >= 2) return "push";
  const reach = Math.max(0, ...atDefs.map(towerRange));
  for (const u of open) {
    const r = Math.max(0, ...u.weapons.map((w) => sim.defs.weapons.get(w.weaponId)?.range ?? 0));
    for (const c of myZone) {
      const d = Math.hypot(c.x + 0.5 - u.x, c.y + 0.5 - u.y);
      if (d > r + 0.5 && d <= reach - 0.3 && canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, 1, 1)) return 'tower';
    }
  }
  return 'push';
}

/**
 * --air: research toward aircraft (building a lab first), build the airfield, then launch the cheapest
 * strike aircraft from it in pairs. Returns true when it spent (or is saving) this turn.
 */
function botAir(ctx: ReturnType<typeof statCtx>, money: number): boolean {
  const side = sim.state.sides[ME];
  const planes = world.units.filter((u) => u.movement === 'air' && u.behavior !== 'supply' && u.weapons.length > 0);
  if (!planes.length) return false;
  // strike planes (assault) before raiders, cheapest first
  const open = planes.filter((u) => isUnlocked(ctx, ME, u.id))
    .sort((a, b) => Number(a.behavior !== 'assault') - Number(b.behavior !== 'assault') || a.cost - b.cost);
  const siteId = (open[0] ?? planes[0]).requiresBuilding;
  const site = siteId ? launchSite(siteId) : undefined;
  if (open.length && (!siteId || site)) {
    // fuel for the return trips
    if (needsRefinery(open) && refineryDef()) { if (money >= refineryDef()!.cost) build(refineryDef()!.id, buildingSpot(refineryDef()!.id)); return true; }
    const u = open[0];
    if (money >= 2 * u.cost) { sendUnit(u); sendUnit(u); }
    return true;
  }
  if (siteId && !site && isUnlocked(ctx, ME, siteId)) {
    if (!mine((e) => e.defId === siteId).length && money >= sim.defs.buildings.get(siteId)!.cost) build(siteId, buildingSpot(siteId));
    return true;
  }
  // research: the next step of the chain that unlocks a plane or its launch building
  const wanted = new Set([...planes.map((u) => u.id), ...(siteId ? [siteId] : [])]);
  const chain = (id: string): string[] => {
    const up = sim.defs.upgrades.get(id);
    return up ? [...up.requires.flatMap(chain), id] : [];
  };
  const goal = world.upgrades.find((u) => u.scope === 'global' && u.effects.some((f) => f.type === 'unlock' && wanted.has(f.defId)) &&
    !side.researched.includes(u.id) && !(u.effects.every((f) => f.type !== 'unlock' || !wanted.has(f.defId) || isUnlocked(ctx, ME, f.defId))));
  if (!goal) return false;
  if (side.researching.length) return true;
  const next = chain(goal.id).find((id) => !side.researched.includes(id));
  const up = next && sim.defs.upgrades.get(next);
  if (!up) return false;
  const labDef = world.buildings.find((b) => b.kind === 'lab');
  const lab = mine((e) => bkind(e) === 'lab')[0];
  if (labDef && !lab) { if (money >= labDef.cost) build(labDef.id, buildingSpot(labDef.id)); return true; }
  if (lab && lab.buildRemaining > 0) return true;
  if (money >= up.cost) sim.enqueue({ type: 'research', side: ME, upgradeId: up.id });
  return true;
}

/** Ground combat units the side may send now (unlocked; launch building, if any, standing). */
function sendable(ctx: ReturnType<typeof statCtx>): UnitDef[] {
  return world.units.filter((u) => u.behavior !== 'supply' && u.behavior !== 'engineer' && u.movement !== 'air' &&
    isUnlocked(ctx, ME, u.id) && (!u.requiresBuilding || launchSite(u.requiresBuilding) !== undefined));
}
/** An own completed building of that def to launch from. */
function launchSite(defId: string): Entity | undefined {
  return mine((e) => e.defId === defId && e.buildRemaining <= 0)[0];
}
/** Sends a unit: from its launch building (fromId) or the first own spawn point. */
function sendUnit(u: UnitDef): boolean {
  const sp = world.map.spawns.find((x) => x.side === ME);
  if (u.requiresBuilding) {
    const b = launchSite(u.requiresBuilding);
    if (!b) return false;
    sim.enqueue({ type: 'spawnUnit', side: ME, unitId: u.id, fromId: b.id });
  } else if (sp) sim.enqueue({ type: 'spawnUnit', side: ME, unitId: u.id, spawnId: sp.id });
  else return false;
  stats.allied++;
  return true;
}
const fuelOn = () => world.rules.fuel.enabled && !!world.rules.fuel.ammoType;
/** A factory producing the fuel ammo type. */
const refineryDef = () => world.buildings.find((b) => b.kind === 'factory' && !b.locked && fuelOn() && b.produces.includes(world.rules.fuel.ammoType!));
/** Units that burn fuel are about to go out and nothing of ours makes fuel. */
function needsRefinery(units: UnitDef[]): boolean {
  const ref = refineryDef();
  if (!ref || !units.some((u) => u.fuel > 0)) return false;
  return !mine((e) => bkind(e) === 'factory' && !!sim.defs.buildings.get(e.defId)?.produces.includes(world.rules.fuel.ammoType!)).length;
}
/**
 * The push column (PUSH_UNIT): 'cheap' = 6 of the cheapest; 'heavy' = 5 of the priciest assault unit;
 * default 'armor' = two of the toughest (dig-in armour) + the mid all-rounder + two of the cheapest as a screen.
 */
function pushColumn(ctx: ReturnType<typeof statCtx>): UnitDef[] {
  const roles = sendable(ctx).filter((u) => u.behavior !== 'raider').sort((a, b) => a.cost - b.cost);
  if (!roles.length) return [];
  const assault = roles.filter((u) => u.behavior === 'assault');
  if (PUSH_UNIT === 'cheap') return Array(6).fill(roles[0]);
  if (PUSH_UNIT === 'heavy') return Array(5).fill(assault[assault.length - 1] ?? roles[roles.length - 1]);
  const tough = [...roles].sort((a, b) => b.hp - a.hp)[0];
  const mid = roles[Math.floor((roles.length - 1) / 2)];
  return [tough, tough, mid, roles[0], roles[0]];
}

function botUpgrade(money: number, minPriority = 1): boolean {
  const ctx = statCtx();
  const towers = mine((e) => e.kind === 'tower' && e.buildRemaining <= 0);
  const opts: { e: Entity; up: string; pr: number }[] = [];
  for (const e of towers) {
    const t = sim.defs.towers.get(e.defId)!;
    for (const id of t.upgrades) {
      const up = sim.defs.upgrades.get(id);
      if (!up || e.upgrades.includes(id) || up.cost > money) continue;
      let pr = 0;
      const detAcc = up.effects.some((f) => f.type === 'stat' && f.stat === 'detectionAccuracy');
      const cap = up.effects.some((f) => f.type === 'stat' && f.stat === 'ammoCapacity');
      if (detAcc && seen.stealth && canHitAir(t)) pr = 10;
      else if (cap && (dryTowers.get(e.id) ?? 0) > 0) pr = 5 + (dryTowers.get(e.id) ?? 0);
      else if (up.effects.some((f) => f.type === 'stat' && f.stat === 'turnRate') && entityStat(ctx, e, 'turnRate') < 90) pr = 2;
      if (pr >= minPriority) opts.push({ e, up: id, pr });
    }
  }
  opts.sort((a, b) => b.pr - a.pr || a.e.id - b.e.id);
  const o = opts[0];
  if (!o) return false;
  sim.enqueue({ type: 'upgradeEntity', side: ME, entityId: o.e.id, upgradeId: o.up });
  stats.upgrades++;
  return true;
}

/** Late-game push: the toughest affordable assault unit. */
function botSpawn(): boolean {
  const ctx = statCtx();
  const units = sendable(ctx).filter((u) => u.cost <= sim.state.sides[ME].money - 60);
  // mixed column: armour first, then the medium all-rounder, then a cheap infantry screen
  const order = [(u: UnitDef) => u.hp, (u: UnitDef) => -Math.abs(u.cost - 150), (u: UnitDef) => -u.cost];
  const key = order[alliedSpawned % order.length];
  units.sort((a, b) => key(b) - key(a) || (a.id < b.id ? -1 : 1));
  const u = units.find((x) => x.behavior !== 'raider') ?? units[0];
  if (!u || !sendUnit(u)) return false;
  alliedSpawned++;
  return true;
}

/** A squad sent together: one of each ground assault role, plus a screen of the cheapest. */
function botSquad(money: number): boolean {
  const ctx = statCtx();
  const roles = sendable(ctx).filter((u) => u.behavior !== 'raider').sort((a, b) => a.cost - b.cost);
  if (!roles.length) return false;
  const heavy = roles[roles.length - 1];
  const ref = refineryDef();
  // Dug-in armour ahead: only armour can crack it, send a pair of the heaviest.
  if (ents().some((e) => e.side !== ME && e.state === 'entrenched')) {
    if (needsRefinery([heavy]) && ref) return money >= ref.cost && build(ref.id, buildingSpot(ref.id));
    if (money < 2 * heavy.cost) return false;
    sendUnit(heavy); sendUnit(heavy);
    return true;
  }
  // core: the mid-priced all-rounder plus two of the cheapest as a screen; armour on top if affordable
  const mid = roles[Math.floor((roles.length - 1) / 2)];
  const squad = [mid, roles[0], roles[0]];
  let cost = squad.reduce((a, u) => a + u.cost, 0);
  if (money < cost) return false;
  if (heavy !== mid && money >= cost + heavy.cost) { squad.unshift(heavy); cost += heavy.cost; }
  if (needsRefinery(squad) && ref) return money >= ref.cost && build(ref.id, buildingSpot(ref.id));
  for (const u of squad) sendUnit(u);
  return true;
}

function botProduction(): void {
  const ctx = statCtx();
  // Trucks keep getting killed on the way: every lost load is money burnt. Pause until the road is clear.
  const pause = truckLosses.filter((t) => sim.state.time - t < 60).length >= 2;
  // ammo each weapon would actually fire at what we've seen: weight armor classes by sightings
  // what is out there right now, weighted by hit points (a dug-in tank counts for a lot)
  const mix: Record<string, number> = { infantry: 60 };
  for (const u of ents()) {
    if (u.side === ME || u.kind !== 'unit') continue;
    const d = sim.defs.units.get(u.defId)!;
    if (d.behavior === 'supply') continue;
    mix[d.armorClass] = (mix[d.armorClass] ?? 0) + u.hp * (u.state === 'entrenched' ? 2 : 1);
  }
  const preferred = (e: Entity, w: string): string | undefined => {
    const types = weaponAmmoTypes(ctx, e, w);
    const layers = weaponTargets(ctx, e, w);
    let best: string | undefined, bv = -1;
    for (const t of types) {
      const am = sim.defs.ammoTypes.get(t)!;
      let v = 0;
      for (const [ac, n] of Object.entries(mix)) if ((ac === 'air') === false || layers.includes('air')) v += n * (am.vsArmor[ac] ?? 1);
      if (v > bv) { bv = v; best = t; }
    }
    return best;
  };
  const need = new Map<string, number>();
  const capSum = new Map<string, number>(), capN = new Map<string, number>();
  for (const e of ents()) {
    if (e.side !== ME || (e.kind !== 'tower' && e.kind !== 'unit')) continue;
    const def = e.kind === 'tower' ? sim.defs.towers.get(e.defId) : sim.defs.units.get(e.defId);
    if (!def || def.infiniteAmmo) continue;
    const cap = entityStat(ctx, e, 'ammoCapacity');
    if (cap <= 0) continue;
    let have = 0;
    for (const k in e.ammo) have += e.ammo[k];
    const missing = cap - have;
    const ws = entityWeapons(ctx, e);
    for (const w of ws) {
      const t = preferred(e, w);
      // in "fractions of a magazine", so 20 missing shells weigh as much as 200 missing bullets
      // (below the resupply threshold = a truck will be sent: that's urgent)
      const urgent = have < world.rules.resupplyThreshold * cap ? 1.5 : 0.3;
      if (t) { need.set(t, (need.get(t) ?? 0) + urgent * missing / cap / ws.length); capSum.set(t, (capSum.get(t) ?? 0) + cap); capN.set(t, (capN.get(t) ?? 0) + 1); }
    }
  }
  // rules.fuel: own units with a fuel tank want fuel the same way (in fractions of a tank).
  const ft = world.rules.fuel.enabled ? world.rules.fuel.ammoType : undefined;
  if (ft) for (const e of ents()) {
    if (e.side !== ME || e.kind !== 'unit' || e.fuel === undefined) continue;
    const cap = sim.defs.units.get(e.defId)?.fuel ?? 0;
    if (cap <= 0) continue;
    const urgent = e.fuel < world.rules.resupplyThreshold * cap ? 1.5 : 0.3;
    need.set(ft, (need.get(ft) ?? 0) + urgent * (cap - e.fuel) / cap + 0.05);
    capSum.set(ft, (capSum.get(ft) ?? 0) + cap); capN.set(ft, (capN.get(ft) ?? 0) + 1);
  }
  // Stock already sitting in factories/depots and on trucks covers part of it: produce the type
  // whose shortfall is least covered.
  const stock = new Map<string, number>();
  for (const e of ents()) {
    if (e.side !== ME || (bkind(e) !== 'factory' && bkind(e) !== 'depot' && bkind(e) !== 'airfield' &&
      !(e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior === 'supply'))) continue;
    for (const [t, n] of Object.entries(e.ammo)) stock.set(t, (stock.get(t) ?? 0) + n);
  }
  const score = (t: string) => (need.get(t) ?? 0) / (1 + (stock.get(t) ?? 0) / ((capSum.get(t) ?? 1) / (capN.get(t) ?? 1)));
  for (const f of ents()) {
    const b = sim.defs.buildings.get(f.defId);
    if (f.side !== ME || b?.kind !== 'factory') continue;
    let best: string | null = null, bn = 0.3;
    for (const t of b.produces) if (score(t) > bn) { bn = score(t); best = t; }
    // nothing short: pause production (it costs money and clogs the storage)
    if (pause) best = null;
    if (best !== f.producing) sim.enqueue({ type: 'setProduction', side: ME, entityId: f.id, ammoTypeId: best });
    if (best) stock.set(best, (stock.get(best) ?? 0) + 100); // a second factory takes the next shortfall
  }
}

// ---------------------------------------------------------------- run

const fmt = (n: number, w = 6) => String(Math.round(n)).padStart(w);
const count = (pred: (e: Entity) => boolean) => Object.values(sim.state.entities).filter(pred).length;

console.log(`world: ${world.meta.name} (${worldPath})  seconds: ${seconds}  seed: ${seed}  bot: ${air ? 'air' : push ? 'push' : bot}`);
console.log('    t  money towers enemyU trucks deliv  rounds oOAmmo  kills  lost');
const timeline = () => {
  const kills = [...stats.kills.values()].reduce((a, b) => a + b, 0);
  console.log(`${fmt(sim.state.time, 5)} ${fmt(sim.state.sides[ME].money)} ${fmt(count((e) => e.side === ME && e.kind === 'tower'))} ` +
    `${fmt(count((e) => e.side !== ME && e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior !== 'supply'))} ` +
    `${fmt(count((e) => e.side === ME && e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior === 'supply'))} ` +
    `${fmt(stats.deliveries.player, 5)} ${fmt(stats.roundsDelivered.player, 7)} ${fmt(stats.outOfAmmo.player)} ` +
    `${fmt(kills)} ${fmt(stats.towersLost.player, 5)}`);
};

const tickRate = world.rules.tickRate;
const total = Math.round(seconds * tickRate);
const botEvery = BOT_EVERY * tickRate;
if (bot) seedHeat();
const printEvery = Math.max(1, Math.round(every * tickRate));
// world.ai.enemy 'scripted' / 'llm': the enemy is run by the ScriptedAi (the LLM falls back to it too), as in the game.
let rs = seed >>> 0 || 1;
const enemyAi = (world.ai.enemy !== 'none' || flags.has('--ai')) && !flags.has('--no-ai')
  ? new ScriptedAi({ random: () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296), tauntChance: 0 }) : null;
const playerAi = flags.has('--ai-player') ? new ScriptedAi({ tauntChance: 0 }) : null;
const aiEvery = Math.max(1, Math.round(world.ai.thinkInterval * tickRate));
let aiCmds = 0;
for (let i = 0; i < total && sim.state.outcome === 'playing'; i++) {
  if (bot && i % botEvery === 0) { botProduction(); botBuild(); }
  if (enemyAi && i > 0 && i % aiEvery === 0) for (const c of enemyAi.decide(buildAiView(sim, 'enemy')).commands) {
    sim.enqueue(c); aiCmds++;
    if (log) console.log(`  ${sim.state.time.toFixed(1)} ai ${JSON.stringify(c)}  (money ${sim.state.sides.enemy.money.toFixed(0)})`);
  }
  if (playerAi && i > 0 && i % aiEvery === 0) for (const c of playerAi.decide(buildAiView(sim, 'player')).commands) {
    sim.enqueue(c);
    if (log) console.log(`  ${sim.state.time.toFixed(1)} pai ${JSON.stringify(c)}  (money ${sim.state.sides.player.money.toFixed(0)})`);
  }
  record(sim.step());
  if (i % tickRate === 0) trackHeat();
  if ((i + 1) % printEvery === 0) timeline();
  if (trace && (i + 1) % (2 * tickRate) === 0 && sim.state.time >= trace[0] && sim.state.time <= trace[1]) {
    console.log(`  [${sim.state.time.toFixed(0)}] ` + Object.values(sim.state.entities).filter((e) => e.kind !== 'building' || e.side === ME)
      .filter((e) => e.kind !== 'unit' || Math.abs(e.x - 27) < 10 || e.layer === 'air' || e.side !== ME)
      .map((e) => `${e.side[0]}${e.defId.slice(0, 6)}${e.producing ? "[" + e.producing + " " + JSON.stringify(e.ammo) + "]" : ""}@${e.x.toFixed(0)},${e.y.toFixed(0)} hp${e.hp.toFixed(0)} a${Object.values(e.ammo).reduce((a, b) => a + b, 0).toFixed(0)}${e.state ? ' ' + e.state[0] : ''}${e.weapons.some((w) => w.targetId) ? '!' : ''}`).join(' | '));
    const marks = (side: Side) => (sim.state.danger?.[side] ?? []).map((m) => `${m.x.toFixed(0)},${m.y.toFixed(0)}<${m.until.toFixed(0)}`).join(' ') || '-';
    console.log(`    danger: player ${marks('player')}  enemy ${marks('enemy')}`);
  }
}
if (sim.state.tick % printEvery !== 0) timeline();

const list = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' ') || '-';
console.log('');
console.log(`outcome: ${sim.state.outcome}  at t=${sim.state.time.toFixed(1)}s`);
console.log(`money: player ${sim.state.sides.player.money.toFixed(0)}  enemy ${sim.state.sides.enemy.money.toFixed(0)}`);
console.log(`towers alive: player ${count((e) => e.side === 'player' && e.kind === 'tower')}  enemy ${count((e) => e.side === 'enemy' && e.kind === 'tower')}` +
  `   lost: player ${stats.towersLost.player}  enemy ${stats.towersLost.enemy}   bot built: ${stats.towersBuilt} (rejected cmds: ${stats.rejected})`);
console.log(`deliveries: player ${stats.deliveries.player} (${stats.roundsDelivered.player} rds, depot pushes ${stats.depotPushes.player})` +
  `  enemy ${stats.deliveries.enemy} (${stats.roundsDelivered.enemy} rds)`);
console.log(`bot: upgrades ${stats.upgrades}  allied units ${stats.allied}` + (enemyAi ? `   enemy AI commands: ${aiCmds}` : ''));
console.log(`trucks lost: player ${stats.trucksLost.player}  enemy ${stats.trucksLost.enemy}`);
console.log(`out-of-ammo events: player ${stats.outOfAmmo.player}  enemy ${stats.outOfAmmo.enemy}`);
console.log(`kills by unit type: ${list(stats.kills)}`);
console.log(`player losses: ${list(stats.losses)}`);
if (stats.rejectedBy.size) console.log(`rejected: ${list(stats.rejectedBy)}`);
if (world.rules.fuel.enabled) {
  // fuel at the end: units with a tank (alive, not leaving) by side: total / with fuel left / dry; stores' fuel stock
  const ft = world.rules.fuel.ammoType ?? '';
  for (const s of ['player', 'enemy'] as Side[]) {
    const tanks = Object.values(sim.state.entities).filter((e) => e.side === s && e.kind === 'unit' && e.fuel !== undefined);
    const stock = Object.values(sim.state.entities).filter((e) => e.side === s && e.kind === 'building').reduce((a, e) => a + (e.ammo[ft] ?? 0), 0);
    const refin = Object.values(sim.state.entities).filter((e) => e.side === s && e.producing === ft).length;
    console.log(`fuel ${s}: units ${tanks.length} (with fuel ${tanks.filter((e) => (e.fuel ?? 0) > 0).length}, dry ${tanks.filter((e) => (e.fuel ?? 0) <= 0).length}), stock ${stock.toFixed(0)}, producing ${refin}`);
  }
}
if (stats.sustain.size) console.log(`sustain: ${[...stats.sustain].sort().map(([k, v]) => `${k} ${v}`).join(', ')}`);
const hq = Object.values(sim.state.entities).find((e) => e.side === ME && sim.defs.buildings.get(e.defId)?.kind === 'hq');
if (hq) console.log(`player HQ hp: ${hq.hp.toFixed(0)}`);
const left = new Map<string, number>();
for (const e of Object.values(sim.state.entities)) if (e.side !== ME && e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior !== 'supply') inc(left, e.defId + (e.state === 'entrenched' ? '*' : ''));
console.log(`RESULT ${sim.state.outcome} ${sim.state.time.toFixed(0)} deliv=${stats.deliveries.player} ooa=${stats.outOfAmmo.player} trucksLost=${stats.trucksLost.player} | enemy deliv=${stats.deliveries.enemy} (towers ${stats.towerDeliveries.enemy}) ooa=${stats.outOfAmmo.enemy} trucksLost=${stats.trucksLost.enemy} | towers built ${stats.towersBuilt} lost ${stats.towersLost.player} allied ${stats.allied} | enemy left: ${list(left)}`);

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
 * --ambush / --no-ambush  force the bot's ambush routine on / off (default: on when no buildable tower is
 *         anti-armor and some unit can entrench): camouflage research, then an ambush party (armor + infantry)
 *         that digs in on the road just beyond our build zone (orderUnits ambush, trigger: enemy armor).
 * --air   the push bot going for air power instead: lab, the research chain that unlocks the
 *         airfield and aircraft, an airfield, then strike aircraft launched from it (spawnUnit fromId).
 * A world with ai.enemy != 'none' runs the enemy ScriptedAi every ai.thinkInterval s (--no-ai: waves only;
 * --ai-formations player|enemy|both: that side's ScriptedAi runs committed assault groups as formations (phase 25c; needs rules.formations.enabled; default off).
 * --ai: run it even when the world says 'none'; --ai-player: the player side is a ScriptedAi too, computer vs computer).
 * --order alternate | player-first | enemy-first: whose AI commands are enqueued first on a shared think tick
 *         (default alternate; the fixed orders measure order fairness, cf. ARCHITECTURE 11f).
 * --log   prints structure/truck/allied losses (with the enemies nearby), builds, research.
 * Roles (phase 10b): the bot obeys the player's rules.roles from the world (--role full|structures|units overrides it,
 *         --infinite sets rules.infiniteAmmo; --enemy-role X the enemy's role): 'structures' = towers / upgrades / research only,
 *         'units' = the assault bot (columns of units, aircraft, research; never builds). Rejected 'role' commands are
 *         counted in RESULT (roleRej=, both sides) — it should stay 0.
 * --limit <s>     phase 24c: game time limit (rules.limit {time, onTime 'score'}); the game ends by score and an `end:` line shows endedBy + both ScoreBreakdowns
 * --rules-off a,b  phase 23 A/B: switch off supply tools of the world (attachments, supplyLinks, priorities; heavy = remove heavy_truck).
 * --no-tools player|enemy|both  phase 23c A/B: that side's ScriptedAi never uses the supply tools (ScriptedAiOptions.noSupplyTools);
 *         prints an `M23` line per side (deliveries, dry / out-of-fuel / out-of-ammo events, stranded unit-s, trucks lost,
 *         kills / losses, furthest front (share of the HQ-HQ distance: peak / end), opponent HQ damage).
 * Debug env: TRACE=from-to dumps entities every 2 s in that window; BOTDBG=1 prints bot decisions; DUMP=1 prints the enemy units left.
 *
 * A map without a player factory stays without one (the bot only rebuilds a factory it lost):
 * that's the logistics counterfactual.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { BuildingDef, Side, TowerDef, UnitDef, World } from '../src/core/schema';
import type { Entity, GameEvent } from '../src/core/types';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { canPlace } from '../src/core/grid';
import { findPath, nearestRoadTile } from '../src/core/pathfinding';
import { SUPPLY_RADIUS } from '../src/core/logistics';
import { ScriptedAi } from '../src/ai/scripted';
import { respondToPause } from '../src/ai/pause';
import { scoreOf } from '../src/core/score';
import { buildAiView } from '../src/ai/view';
import { entityAbilities, entityStat, entityWeapons, isUnlocked, makeStatContext, weaponAmmoTypes, weaponTargets } from '../src/core/stats';

// ---------------------------------------------------------------- args

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const opt = (name: string, def: number): number => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : def;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !['--seed', '--every', '--role', '--enemy-role', '--order', '--rules-off', '--no-tools', '--limit'].includes(args[i - 1] ?? ''));
const worldPath = positional.find((a) => a.endsWith('.json')) ?? resolve(here, '../src/content/default-world.json');
const limitOpt = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : 0; // phase 24c: game time limit (onTime score)
const seconds = Math.max(Number(positional.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? 600), limitOpt > 0 ? limitOpt + 1 : 0);
const air = flags.has('--air'); // bot variant: lean defence, then lab → airfield/aviation research → air strikes
const push = flags.has('--push') || air; // bot variant: spends spare money on an allied push instead of extra towers
const bot = flags.has('--bot') || push;
const PUSH_UNIT = process.env.PUSH_UNIT ?? 'armor';
const seed = opt('--seed', 1);
const every = opt('--every', 30);
const log = flags.has('--log');
const orderOpt = args.includes('--order') ? args[args.indexOf('--order') + 1] ?? '' : 'alternate';
if (!['alternate', 'player-first', 'enemy-first'].includes(orderOpt)) throw new Error(`--order: alternate | player-first | enemy-first, got ${orderOpt}`);
const trace = process.env.TRACE ? process.env.TRACE.split('-').map(Number) : null;

const parsed = validateWorld(JSON.parse(readFileSync(worldPath, 'utf8')));
if (!parsed.ok || !parsed.world) {
  console.error(`invalid world ${worldPath}:\n${parsed.errors.join('\n')}`);
  process.exit(1);
}
const world: World = parsed.world;
const strOpt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
for (const [flag, side] of [['--role', 'player'], ['--enemy-role', 'enemy']] as const) {
  const r = strOpt(flag);
  if (r === 'full' || r === 'structures' || r === 'units') world.rules.roles[side] = r;
}
if (flags.has('--infinite')) world.rules.infiniteAmmo = true;
// phase 23: A/B of the supply tools — --rules-off attachments,supplyLinks,priorities,heavy (heavy = no heavy_truck in the world)
for (const k of (strOpt('--rules-off') ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
  if (k === 'attachments' || k === 'supplyLinks' || k === 'priorities') world.rules.logistics[k] = false;
  else if (k === 'heavy') world.units = world.units.filter((u) => u.id !== 'heavy_truck');
  else throw new Error(`--rules-off: attachments | supplyLinks | priorities | heavy, got ${k}`);
}
if (limitOpt > 0) world.rules.limit = { time: limitOpt, onTime: 'score' };
const ROLE = world.rules.roles.player;
const INFINITE = world.rules.infiniteAmmo;
const sim = new Simulation(world, seed);
// money spent per side (accepted build / spawnUnit / upgrade / research commands at list price; repairs not counted)
const spent = { player: 0, enemy: 0 };
const cmdCost = (c: import('../src/core/types').Command): number => {
  switch (c.type) {
    case 'build': return (sim.defs.towers.get(c.defId) ?? sim.defs.buildings.get(c.defId))?.cost ?? 0;
    case 'spawnUnit': return sim.defs.units.get(c.unitId)?.cost ?? 0;
    case 'upgradeEntity': case 'research': return sim.world.upgrades.find((u) => u.id === c.upgradeId)?.cost ?? 0;
    default: return 0;
  }
};
const origEnqueue = sim.enqueue.bind(sim);
sim.enqueue = (c) => { spent[c.side] += cmdCost(c); origEnqueue(c); };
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
  /** commands rejected for the side's role (phase 10b), by side */
  roleRejected: { player: 0, enemy: 0 },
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
        if (e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior !== 'supply') m23.lost[e.side]++;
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
      case 'commandRejected': spent[e.command.side] -= cmdCost(e.command); if (e.reason === 'role') stats.roleRejected[e.command.side]++; stats.rejected++; inc(stats.rejectedBy, `${e.command.side}: ${e.command.type} ${e.reason}`); if (log) console.log(`  ${sim.state.time.toFixed(1)} rejected ${JSON.stringify(e.command)}: ${e.reason}`); break;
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
  // phase 13e: no zones (RTS worlds build anywhere) — the bot stays within a third of the map from its own HQ
  const hq0 = world.map.structures.find((s) => s.side === ME && world.buildings.find((b) => b.id === s.defId)?.kind === 'hq');
  const near = hq0 ? Math.round(world.map.width / 3) : world.map.width;
  // (phase 16: the window is cut at the map edge, not slid forward: an HQ in the corner must not double the reach towards the enemy)
  const x0 = Math.max(0, (hq0?.x ?? 0) - near), x1 = Math.min(world.map.width, (hq0?.x ?? 0) + near + 3);
  const rects = zones.length ? zones : [{ x: x0, y: 0, w: x1 - x0, h: world.map.height }];
  const out: Tile[] = [];
  for (const r of rects) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) out.push({ x, y });
  return out;
}
const myZone = zoneTiles();
/** phase 16: a tile footprint already covered by one of our construction plans (the sim rejects a build there: 'cannot place here') */
let planCache: { t: number; list: { x: number; y: number; w: number; h: number }[] } = { t: -1, list: [] };
const planBlocked = (x: number, y: number, w: number, h: number): boolean => {
  if (planCache.t !== sim.state.time) planCache = { t: sim.state.time, list: mine((e) => !!e.planned && !!e.tile).map((e) => e.tile!) };
  return planCache.list.some((t) => x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h);
};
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
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, 1, 1, t.id) || isResourceTile(c.x, c.y) || planBlocked(c.x, c.y, 1, 1)) continue; // keep deposits for extractors
    const cx = c.x + 0.5, cy = c.y + 0.5;
    const road = INFINITE ? null : nearestRoadTile(sim.grid, sim.defs, { x: cx, y: cy }); // infinite ammo: no trucks to reach it
    if (!INFINITE && (!road || Math.hypot(road.x - cx, road.y - cy) > SUPPLY_RADIUS - 0.5)) continue;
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

// phase 13e (rules.construction.crews): sites progress only with builders and delivered materials, so the bot works a couple of
// sites at a time (open sites < 3) and keeps a few free builder infantry (spawnUnit hold) next to its barracks.
const CREWS = world.rules.construction.crews.enabled;
const openSites = () => mine((e) => e.kind !== 'unit' && e.buildRemaining > 0 && e.hp > 0).length;
function botBuilders(): void {
  if (!CREWS || ROLE === 'units') return;
  const builderDef = world.units.find((u) => u.abilities.includes('build') && u.movement !== 'air' && !u.locked);
  if (!builderDef) return;
  const side = sim.state.sides[ME];
  const mineBuilders = mine((e) => e.kind === 'unit' && entityAbilities(statCtx(), e).includes('build'));
  const free = mineBuilders.filter((e) => e.guardOf === undefined && e.buildingAt === undefined && (!e.order || e.order.type === 'hold')).length;
  const queued = (side.production ?? []).filter((it) => it.unitId === builderDef.id).length;
  if (free + queued >= 6 || side.money < builderDef.cost + 60) return;
  sim.enqueue({ type: 'spawnUnit', side: ME, unitId: builderDef.id, hold: true });
}

function build(defId: string, at: Tile | null): boolean {
  if (!at || ROLE === 'units') return false;
  if (CREWS && openSites() >= 3) return false;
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
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, b.w, b.h, defId) || (!b.needsResource && coversDeposit(c, b)) || planBlocked(c.x, c.y, b.w, b.h)) continue;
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
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, b.w, b.h, defId) || (!b.needsResource && coversDeposit(c, b)) || planBlocked(c.x, c.y, b.w, b.h)) continue;
    const cx = c.x + b.w / 2, cy = c.y + b.h / 2;
    const road = nearestRoadTile(sim.grid, sim.defs, { x: cx, y: cy });
    if (!road || Math.hypot(road.x - cx, road.y - cy) > 2.5) continue;
    const d = Math.hypot(cx - hq.x, cy - hq.y);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

function botBuild(): void {
  if (ROLE === 'units') { botAssault(); return; }
  const side = sim.state.sides[ME];
  const ctx = statCtx();
  const reserve = 40; // keep something for ammo production
  const money = () => side.money - reserve;
  const towers = mine((e) => e.kind === 'tower');
  const unlocked = world.towers.filter((t) => isUnlocked(ctx, ME, t.id));
  const count = (pred: (t: TowerDef) => boolean) => towers.filter((e) => pred(sim.defs.towers.get(e.defId)!)).length;

  // 1. Lost the factory? Rebuild it first: no factory, no ammo.
  const factoryDef = world.buildings.find((b) => b.kind === 'factory' && !b.locked && b.produces.length > 2);
  if (factoryDef && startedWithFactory && !INFINITE && !mine((e) => bkind(e) === 'factory').length) {
    if (money() >= factoryDef.cost) build(factoryDef.id, buildingSpot(factoryDef.id));
    return;
  }

  // 1b. Money buildings (extractors on deposits) early: they pay for themselves; keep a reserve when enemies are in our zone.
  const threatened = ents().some((e) => e.side !== ME && e.kind === 'unit' && e.layer === 'ground' &&
    sim.defs.units.get(e.defId)?.behavior !== 'supply' && inMyZone.has(Math.floor(e.y) * W + Math.floor(e.x)));
  if (botEconomy(money(), threatened ? 200 : 60)) return;
  if (ambushMode() && botAmbush(money())) return;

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
        columnFrom = sim.state.nextId;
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
    // phase 16: a tower with no place to stand (e.g. anti-air: only near the HQ) must not freeze the bot with a full purse: fall through
    const spot = bestSpot(pick);
    if (spot) {
      if (money() >= pick.cost) build(pick.id, spot);
      return; // save up for it
    }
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
  // role structures: towers are all there is to spend on — a bigger line, a smaller reserve
  const [reserveExtra, maxTowers] = ROLE === 'structures' ? [120, 26] : [250, 14];
  if (extra && money() >= extra.cost + reserveExtra && towers.length < maxTowers) { build(extra.id, bestSpot(extra)); return; }
  if (ROLE === 'structures' && botUpgrade(money() - 100, 0)) { lastUpgradeAt = sim.state.time; return; }
  if (ROLE === 'structures') botResearch(money() - 150);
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
  if (ROLE === 'structures') return false;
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

/** Cheapest researchable global upgrade (building a lab first if research needs one; role units never builds). */
function botResearch(money: number): boolean {
  const side = sim.state.sides[ME];
  if (side.researching.length) return false;
  const research = world.upgrades.filter((u) => u.scope === 'global' && !side.researched.includes(u.id) &&
    u.requires.every((q) => side.researched.includes(q))).sort((a, b) => a.cost - b.cost);
  if (!research.length) return false;
  const labDef = world.buildings.find((b) => b.kind === 'lab');
  if (labDef) {
    const lab = mine((e) => bkind(e) === 'lab')[0];
    if (!lab) return money >= labDef.cost && build(labDef.id, buildingSpot(labDef.id));
    if (lab.buildRemaining > 0) return false;
  }
  if (money < research[0].cost) return false;
  sim.enqueue({ type: 'research', side: ME, upgradeId: research[0].id });
  return true;
}

/**
 * Role 'units' (assault bot): never builds. Enemies in our zone get a quick defence group; otherwise it saves up for a
 * column (pushColumn, sent together with matchSpeed) and alternates with pairs of strike aircraft when it can launch them;
 * spare money goes into research.
 */
let assaultTurn = 0;
function botAssault(): void {
  const ctx = statCtx();
  const money = sim.state.sides[ME].money;
  const ground = sendable(ctx).filter((u) => u.behavior !== 'raider').sort((a, b) => a.cost - b.cost);
  const planes = world.units.filter((u) => u.movement === 'air' && u.behavior === 'assault' && u.weapons.length > 0 && isUnlocked(ctx, ME, u.id) &&
    (!u.requiresBuilding || launchSite(u.requiresBuilding))).sort((a, b) => a.cost - b.cost);
  const hq = myHq();
  const nearHq = (e: Entity) => !!hq && Math.hypot(e.x - hq.x, e.y - hq.y) <= 12;
  const threat = ents().filter((e) => e.side !== ME && e.kind === 'unit' && e.layer === 'ground' &&
    sim.defs.units.get(e.defId)?.behavior !== 'supply' && nearHq(e)).length;
  const defenders = mine((e) => e.kind === 'unit' && nearHq(e) &&
    !['supply', 'engineer'].includes(sim.defs.units.get(e.defId)?.behavior ?? '')).length;
  const costOf = (l: UnitDef[]) => l.reduce((a, u) => a + u.cost, 0);
  if (ground.length && ((threat >= 1 && defenders === 0) || (threat >= 3 && defenders < threat / 2))) {
    const mid = ground[Math.floor((ground.length - 1) / 2)];
    const one = pushColumn(ctx);
    const grp = money >= costOf(one) ? one : [mid, ground[0], ground[0]];
    if (money >= costOf(grp)) { columnFrom = sim.state.nextId; for (const u of grp) sendUnit(u); return; }
  }
  if (planes.length && assaultTurn % 2 === 1) {
    const p = planes[0]; // the cheapest strike aircraft (fast in, fast out)
    if (money >= 2 * p.cost + 250) { sendUnit(p); sendUnit(p); assaultTurn++; } // (keeps a reserve for a home guard)
    return;
  }
  // the column grows as the game goes on (the defence grows too): 1, 2, then 3 sets
  // (but a column of armour is big enough as it is: at most ~1600 money in one go)
  const one = pushColumn(ctx);
  const sets = Math.max(1, Math.min(3, 2 + Math.floor(sim.state.time / 180), Math.floor(1600 / Math.max(1, costOf(one)))));
  const col = Array.from({ length: sets }, () => one).flat();
  const cost = costOf(col);
  if (col.length && money >= cost) {
    columnFrom = sim.state.nextId;
    for (const u of col) sendUnit(u);
    assaultTurn++;
    return;
  }
  if (!col.length && planes.length) assaultTurn = 1;
  if (money >= cost + 300) botResearch(money - cost);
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
      else if (ROLE === 'structures' && up.effects.some((f) => f.type === 'addWeapon')) pr = 1;
      if (cap && INFINITE) pr = -1; // an ammo rack is useless with infinite ammo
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

/**
 * Factories run on automatic production (phase 9a: by demand of every own consumer): the bot only
 * puts back to automatic a factory that got pinned somehow.
 */
function botProduction(): void {
  for (const f of mine((e) => bkind(e) === 'factory')) {
    if (f.producing != null) sim.enqueue({ type: 'setProduction', side: ME, entityId: f.id, ammoTypeId: null });
  }
}

/** The footprint of b at c covers a deposit tile (other buildings keep off deposits). */
function coversDeposit(c: Tile, b: { w: number; h: number }): boolean {
  for (let y = c.y; y < c.y + b.h; y++) for (let x = c.x; x < c.x + b.w; x++) if (isResourceTile(x, y)) return true;
  return false;
}

// --- economy: buildings that earn money (data driven: building.income, needsResource)
const isResourceTile = (x: number, y: number) => !!sim.defs.terrainTypes[sim.grid.terrain[y * W + x]]?.resource;
/** Money buildings worth building now: income > 0, unlocked. */
function incomeDefs(): BuildingDef[] {
  const ctx = statCtx();
  return world.buildings.filter((b) => b.income > 0 && isUnlocked(ctx, ME, b.id));
}
/**
 * Free spot for an income building: over a deposit if it needs one, near a road (trucks are not needed,
 * but roads are where the bot can defend it), not where our towers keep dying; nearest to the HQ first.
 */
function incomeSpot(b: BuildingDef): Tile | null {
  const hq = myHq();
  if (!hq) return null;
  let best: Tile | null = null, bd = Infinity;
  for (const c of myZone) {
    if (!canPlace(sim.grid, sim.defs, world, ME, c.x, c.y, b.w, b.h, b.id)) continue;
    const cx = c.x + b.w / 2, cy = c.y + b.h / 2;
    if (losses.some((l) => Math.hypot(l.x - cx, l.y - cy) < 5 && sim.state.time - l.t < 120)) continue;
    // don't take a deposit with a footprint that wastes neighbouring deposit tiles: prefer covering more of them
    let cover = 0;
    for (let y = c.y; y < c.y + b.h; y++) for (let x = c.x; x < c.x + b.w; x++) if (isResourceTile(x, y)) cover++;
    const d = Math.hypot(cx - hq.x, cy - hq.y) - 3 * cover;
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}
/** Builds an income building when it pays back before the game ends and nothing urgent waits. */
function botEconomy(money: number, urgent: number): boolean {
  if (sim.state.time > seconds - 200) return false;
  if (mine((e) => e.buildRemaining > 0 && (sim.defs.buildings.get(e.defId)?.income ?? 0) > 0).length) return false; // one at a time
  for (const b of incomeDefs().sort((a, c) => c.income / c.cost - a.income / a.cost)) {
    if (money < b.cost + urgent) continue;
    const at = incomeSpot(b);
    if (at) { build(b.id, at); return true; }
  }
  return false;
}

// --- ambush: where no tower of ours can stop armor, units that can dig in hold the road ahead of our zone
// (--ambush forces it on, --no-ambush off; otherwise on when no buildable tower is anti-armor and some unit can entrench)
const ambushers = new Set<number>();
let ambushFrom = -1;
let ambushAt: { x: number; y: number } | null | undefined;
let ambushOrders = 0;
const canEntrench = (u: UnitDef | undefined) => !!u && u.behavior !== 'supply' && u.behavior !== 'engineer' && u.movement !== 'air' && u.abilities.includes('entrench');
const ambushMode = () => bot && ROLE === 'full' && !flags.has('--no-ambush') && (flags.has('--ambush') ||
  (!world.towers.some((t) => towerScore(t, 'armored') >= 20) && world.units.some(canEntrench)));
/** The road point a few tiles beyond our build zone on the enemy's way to our HQ (first enemy spawn's road route). */
function ambushPoint(): { x: number; y: number } | null {
  if (ambushAt !== undefined) return ambushAt;
  const hq = myHq();
  const sp = world.map.spawns.find((x) => x.side !== ME);
  const path = hq && sp ? findPath(sim.grid, sim.defs, 'road', { x: sp.x, y: sp.y }, { x: hq.x, y: hq.y }) : null;
  ambushAt = null;
  if (!path) return null;
  // walk back from our HQ: leave our zone, then 8 more tiles (out of reach of the fights at our towers)
  let out = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (!inMyZone.has(Math.floor(path[i].y) * W + Math.floor(path[i].x))) { out = i; break; }
  }
  if (out < 0) return null;
  const p = path[Math.max(0, out - 8)];
  ambushAt = { x: Math.floor(p.x) + 0.5, y: Math.floor(p.y) + 0.5 };
  return ambushAt;
}
/** Every second: ambushers that reached the ambush point dig in there and wait for enemy armor. */
function ambushArrivals(): void {
  const at = ambushPoint();
  if (!at) return;
  if (ambushFrom >= 0) for (const e of mine((x) => x.kind === 'unit' && x.id >= ambushFrom)) if (canEntrench(sim.defs.units.get(e.defId))) ambushers.add(e.id);
  for (const id of [...ambushers]) if (!sim.state.entities[id]) ambushers.delete(id);
  const ready = [...ambushers].map((id) => sim.state.entities[id])
    .filter((e) => !e.order && (e.state === 'moving' || e.state === 'engaging') && Math.hypot(e.x - at.x, e.y - at.y) <= 3);
  if (!ready.length) return;
  // Camouflaged: spring on armor only (infantry and light vehicles drive past into our nests, the tanks get the
  // first volley). Not camouflaged: holding fire would only make them targets, so fire at anything.
  const ctx = statCtx();
  const hidden = ready.every((e) => entityAbilities(ctx, e).includes('camouflage'));
  const armor = [...new Set(world.units.filter((u) => u.movement !== 'air' && u.behavior !== 'supply' && u.hp >= 400).map((u) => u.armorClass))];
  sim.enqueue({ type: 'orderUnits', side: ME, ids: ready.map((e) => e.id), order: { type: 'ambush', x: at.x, y: at.y, trigger: hidden && armor.length ? { armorClasses: armor } : {} } });
  ambushOrders++;
}
/**
 * Keeps an ambush party on the road (two of the toughest anti-armor units that can dig in), then
 * researches camouflage (with a lab).
 */
function botAmbush(money: number): boolean {
  const ctx = statCtx();
  const side = sim.state.sides[ME];
  ambushFrom = -1;
  if (!ambushPoint()) return false;
  const pool = sendable(ctx).filter(canEntrench).sort((a, b) => a.cost - b.cost);
  if (!pool.length) return false;
  const want = 2 + 2 * Math.floor(sim.state.time / 150);
  // the toughest anti-armor unit (dug in it shrugs off small arms); two of them
  const anti = [...pool].filter((u) => towerScore(u as unknown as TowerDef, 'armored') >= 20).sort((a, b) => b.hp - a.hp)[0] ?? pool[pool.length - 1];
  const party = [anti, anti];
  const cost = party.reduce((a, u) => a + u.cost, 0);
  if (ambushers.size < want) {
    if (money < cost) return ambushers.size < 2; // nobody on the road: save for it
    ambushFrom = sim.state.nextId;
    for (const u of party) sendUnit(u);
    return true;
  }
  // then camouflage (with a lab): later parties hold fire for the armor, unseen
  const camo = world.upgrades.find((u) => u.scope === 'global' && u.effects.some((f) => f.type === 'grantAbility' && f.ability === 'camouflage'));
  const lab = mine((e) => bkind(e) === 'lab' && e.buildRemaining <= 0)[0];
  if (camo && lab && !side.researched.includes(camo.id) && !side.researching.some((r) => r.upgradeId === camo.id) &&
      camo.requires.every((q) => side.researched.includes(q))) {
    if (money >= camo.cost + 60) { sim.enqueue({ type: 'research', side: ME, upgradeId: camo.id }); return true; }
  }
  return false;
}

// --- push: the column sent together keeps together (orderUnits matchSpeed), so tanks don't outrun their infantry screen
let columnFrom = -1;
function botColumnOrders(): void {
  if (columnFrom < 0) return;
  const ids = mine((e) => e.kind === 'unit' && e.id >= columnFrom && !['supply', 'engineer'].includes(sim.defs.units.get(e.defId)?.behavior ?? '') && e.layer === 'ground')
    .map((e) => e.id);
  columnFrom = -1;
  if (ids.length >= 2) sim.enqueue({ type: 'orderUnits', side: ME, ids, order: { type: 'matchSpeed' } });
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
  ? new ScriptedAi({ random: () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296), tauntChance: 0, noSupplyTools: ['enemy', 'both'].includes(strOpt('--no-tools') ?? ''), formations: ['enemy', 'both'].includes(strOpt('--ai-formations') ?? '') }) : null;
const playerAi = flags.has('--ai-player') ? new ScriptedAi({ tauntChance: 0, noSupplyTools: ['player', 'both'].includes(strOpt('--no-tools') ?? ''), formations: ['player', 'both'].includes(strOpt('--ai-formations') ?? '') }) : null;
// phase 23c metrics: stranded (dry tank) unit-seconds, unit losses by side, furthest front (share of the HQ-HQ distance)
const m23 = { stranded: { player: 0, enemy: 0 }, lost: { player: 0, enemy: 0 }, front: { player: 0, enemy: 0 } };
const hqAt = (side: Side) => Object.values(sim.state.entities).find((e) => e.side === side && sim.defs.buildings.get(e.defId)?.kind === 'hq');
const hq0 = { player: hqAt('player'), enemy: hqAt('enemy') };
const hqMax = { player: hq0.player?.hp ?? 0, enemy: hq0.enemy?.hp ?? 0 };
const frontNow = (side: Side): number => {
  const foe = hq0[side === 'player' ? 'enemy' : 'player'], own = hq0[side];
  if (!foe || !own) return 0;
  const D = Math.hypot(foe.x - own.x, foe.y - own.y) || 1;
  let best = 0;
  for (const e of Object.values(sim.state.entities)) {
    if (e.side !== side || e.hp <= 0) continue;
    const ok = e.kind === 'unit' ? e.layer === 'ground' && sim.defs.units.get(e.defId)?.behavior !== 'supply' : sim.defs.buildings.get(e.defId)?.kind === 'depot';
    if (ok) best = Math.max(best, 1 - Math.hypot(foe.x - e.x, foe.y - e.y) / D);
  }
  return best;
};
const aiEvery = Math.max(1, Math.round(world.ai.thinkInterval * tickRate));
let aiCmds = 0;
for (let i = 0; i < total && sim.state.outcome === 'playing'; i++) {
  if (bot && i % botEvery === 0) { botProduction(); botColumnOrders(); botBuilders(); botBuild(); }
  if (bot && i % tickRate === 0 && ambushMode()) ambushArrivals();
  // Both AIs think on the same tick. Before ARCHITECTURE 11f the side enqueued first got the lower entity ids and an
  // edge; the core now applies the sides in a per-tick seeded order, so --order player-first / enemy-first give the
  // same game (a regression check for 11f).
  if (process.env.PROG && i > 0 && i % (aiEvery * Math.round(Number(process.env.PROG) / (aiEvery / tickRate))) === 0) {
    console.log(`  progress t=${sim.state.time.toFixed(0)} ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => { const q = (a as ScriptedAi).progress(); return `${n}: L=${q.L.toFixed(0)} supply=${q.supply.toFixed(0)} stage=${q.stage.toFixed(0)} waves=${q.waves} route=${q.route}`; }).join(' | '));
  }
  const thinkEnemy = () => {
    if (enemyAi && i > 0 && i % aiEvery === 0) for (const c of enemyAi.decide(buildAiView(sim, 'enemy')).commands) {
    sim.enqueue(c); aiCmds++;
    if (log) console.log(`  ${sim.state.time.toFixed(1)} ai ${JSON.stringify(c)}  (money ${sim.state.sides.enemy.money.toFixed(0)})`);
  }
  };
  const thinkPlayer = () => {
    if (playerAi && i > 0 && i % aiEvery === 0) for (const c of playerAi.decide(buildAiView(sim, 'player')).commands) {
    sim.enqueue(c);
    if (log) console.log(`  ${sim.state.time.toFixed(1)} pai ${JSON.stringify(c)}  (money ${sim.state.sides.player.money.toFixed(0)})`);
  }
  };
  // --order player-first | enemy-first fixes the order (fairness measurements); default alternates.
  const enemyFirst = orderOpt === 'enemy-first' || (orderOpt !== 'player-first' && (i / aiEvery) % 2 < 1);
  if (enemyFirst) { thinkEnemy(); thinkPlayer(); } else { thinkPlayer(); thinkEnemy(); }
  // phase 24c: a computer side answers pauses / "Enough" every frame (the think interval is game time, which stops in a pause)
  if (sim.state.pause || sim.state.endRequest || sim.state.pauseRequest) {
    if (enemyAi) for (const c of respondToPause(sim.state, 'enemy')) sim.enqueue(c);
    if (playerAi) for (const c of respondToPause(sim.state, 'player')) sim.enqueue(c);
  }
  record(sim.step());
  if (i % tickRate === 0) trackHeat();
  if (i % tickRate === 0) for (const e of Object.values(sim.state.entities)) if (e.kind === 'unit' && e.fuel !== undefined && e.fuel <= 0 && e.hp > 0 && e.layer === 'ground') m23.stranded[e.side]++;
  if (i % (30 * tickRate) === 0) for (const s2 of ['player', 'enemy'] as Side[]) m23.front[s2] = Math.max(m23.front[s2], frontNow(s2));
  if ((i + 1) % printEvery === 0) timeline();
  if (trace && (i + 1) % (2 * tickRate) === 0 && sim.state.time >= trace[0] && sim.state.time <= trace[1]) {
    console.log(`  [${sim.state.time.toFixed(0)}] ` + Object.values(sim.state.entities).filter((e) => e.kind !== 'building' || e.side === ME)
      .filter((e) => e.kind !== 'unit' || !!process.env.TRACEALL || Math.abs(e.x - 27) < 10 || e.layer === 'air' || e.side !== ME)
      .map((e) => `${e.side[0]}${e.defId.slice(0, 6)}${e.producing ? "[" + e.producing + " " + JSON.stringify(e.ammo) + "]" : ""}@${e.x.toFixed(0)},${e.y.toFixed(0)} hp${e.hp.toFixed(0)} a${Object.values(e.ammo).reduce((a, b) => a + b, 0).toFixed(0)}${e.state ? ' ' + e.state[0] : ''}${e.order ? ' ' + e.order.type[0] + (e.order.type === 'ambush' && e.order.sprung ? 'S' : '') + ('dug' in e.order && e.order.dug ? 'D' : '') : ''}${e.weapons.some((w) => w.targetId) ? '!' : ''}`).join(' | '));
    const marks = (side: Side) => (sim.state.danger?.[side] ?? []).map((m) => `${m.x.toFixed(0)},${m.y.toFixed(0)}<${m.until.toFixed(0)}`).join(' ') || '-';
    console.log(`    danger: player ${marks('player')}  enemy ${marks('enemy')}`);
  }
}
if (sim.state.tick % printEvery !== 0) timeline();

const list = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(' ') || '-';
console.log('');
console.log(`outcome: ${sim.state.outcome}  at t=${sim.state.time.toFixed(1)}s`);
if (sim.state.score || sim.state.endedBy) {
  const sc = (s2: Side) => { const b = scoreOf(sim, s2); return `${s2} killed ${b.killed.toFixed(0)} lost ${b.lost.toFixed(0)} assets ${b.assets.toFixed(0)} total ${b.total.toFixed(0)}`; };
  console.log(`end: outcome=${sim.state.outcome} endedBy=${sim.state.endedBy ?? '-'} t=${sim.state.time.toFixed(1)}s paused=${sim.state.pausedFrames ?? 0}f | score ${sc('player')} | ${sc('enemy')}`);
}
console.log(`money: player ${sim.state.sides.player.money.toFixed(0)}  enemy ${sim.state.sides.enemy.money.toFixed(0)}   spent: player ${spent.player.toFixed(0)}  enemy ${spent.enemy.toFixed(0)}`);
console.log(`towers alive: player ${count((e) => e.side === 'player' && e.kind === 'tower')}  enemy ${count((e) => e.side === 'enemy' && e.kind === 'tower')}` +
  `   lost: player ${stats.towersLost.player}  enemy ${stats.towersLost.enemy}   bot built: ${stats.towersBuilt} (rejected cmds: ${stats.rejected})`);
console.log(`deliveries: player ${stats.deliveries.player} (${stats.roundsDelivered.player} rds, depot pushes ${stats.depotPushes.player})` +
  `  enemy ${stats.deliveries.enemy} (${stats.roundsDelivered.enemy} rds)`);
console.log(`bot: upgrades ${stats.upgrades}  allied units ${stats.allied}` + (enemyAi ? `   enemy AI commands: ${aiCmds}` : '') +
  (ambushMode() ? `   ambush orders: ${ambushOrders} (at ${JSON.stringify(ambushPoint())})` : ''));
if (enemyAi || playerAi) {
  console.log(`ai stats (lane failures / recalls / resupplies): ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => `${n} ${(a as ScriptedAi).laneFailures}/${(a as ScriptedAi).recalls}/${(a as ScriptedAi).resupplies}`).join('  '));
  // phase 13e: field depots, nests, ambushers, hunts (attack orders on supply units), attack orders on key buildings, cancelled production, builders bought, construct orders
  console.log(`ai rts (depots/nests/ambushers/hunts/attacks/cancels/builders/constructs): ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => { const t = (a as ScriptedAi).stats ?? { depots: 0, nests: 0, ambushers: 0, hunts: 0, attacks: 0, cancels: 0, builders: 0, constructs: 0 }; return `${n} ${t.depots}/${t.nests}/${t.ambushers}/${t.hunts}/${t.attacks}/${t.cancels}/${t.builders}/${t.constructs}`; }).join('  '));
  // phase 14c: trucks bought, staging legs reached, stale plans sold, defenders sent to a hit HQ / key building
  console.log(`ai 14c (trucks bought/stages/plan cancels/defenders): ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => { const t = (a as ScriptedAi).stats as Record<string, number>; return `${n} ${t.trucks ?? 0}/${t.stages ?? 0}/${t.planCancels ?? 0}/${t.defends ?? 0}`; }).join('  '));
  console.log(`ai 17d (addTrucks/fortifies/stockTargets/routeSwitches/spreads): ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => { const t = (a as ScriptedAi).stats as Record<string, number>; return `${n} ${t.addTrucks ?? 0}/${t.fortifies ?? 0}/${t.stockTargets ?? 0}/${t.routeSwitches ?? 0}/${t.spreads ?? 0}`; }).join('  '));
}
if (flags.has('--ai-formations') || strOpt('--ai-formations')) {
  const fs = (side: Side) => sim.state.formations?.[side] ?? [];
  console.log(`FORM (25c) ` + (['player', 'enemy'] as Side[]).map((s2) => `${s2}: made=${((s2 === 'player' ? playerAi : enemyAi) as ScriptedAi | null)?.formsMade ?? 0} now=${fs(s2).length} triggers=${(sim.state.triggers?.[s2] ?? []).length} fired=${(sim.state.triggers?.[s2] ?? []).filter((t) => t.firedAt !== undefined).length}`).join(' | '));
}
if (enemyAi || playerAi) {
  console.log(`ai 23c (attaches/detaches/links/prios/heavies): ` + [['player', playerAi], ['enemy', enemyAi]].filter(([, a]) => a).map(([n, a]) => { const t = (a as ScriptedAi).stats as Record<string, number>; return `${n} ${t.attaches ?? 0}/${t.detaches ?? 0}/${t.links ?? 0}/${t.prios ?? 0}/${t.heavies ?? 0}`; }).join('  '));
  for (const s2 of ['player', 'enemy'] as Side[]) {
    const o2: Side = s2 === 'player' ? 'enemy' : 'player';
    const sus = (k: string) => [...stats.sustain].filter(([key]) => key.startsWith(`${s2[0]}:${k}`)).reduce((a, [, v2]) => a + v2, 0);
    const foeHq = hqAt(o2);
    console.log(`M23 ${s2} deliv=${stats.deliveries[s2]} pushes=${stats.depotPushes[s2]} ooa=${stats.outOfAmmo[s2]} oof=${sus('outOfFuel')} crashed=${sus('crashed')} stranded=${m23.stranded[s2]} trucksLost=${stats.trucksLost[s2]} kills=${m23.lost[o2]} losses=${m23.lost[s2]} front=${m23.front[s2].toFixed(2)}/${frontNow(s2).toFixed(2)} foeHqDmg=${(hqMax[o2] - (foeHq?.hp ?? 0)).toFixed(0)}/${hqMax[o2].toFixed(0)}`);
  }
}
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
    const refin = Object.values(sim.state.entities).filter((e) => e.side === s && e.buildRemaining <= 0 &&
      !!sim.defs.buildings.get(e.defId)?.produces.includes(ft) && (e.producing == null || e.producing === ft)).length;
    console.log(`fuel ${s}: units ${tanks.length} (with fuel ${tanks.filter((e) => (e.fuel ?? 0) > 0).length}, dry ${tanks.filter((e) => (e.fuel ?? 0) <= 0).length}), stock ${stock.toFixed(0)}, producing ${refin}`);
  }
}
if (stats.sustain.size) console.log(`sustain: ${[...stats.sustain].sort().map(([k, v]) => `${k} ${v}`).join(', ')}`);
if (process.env.DUMP) for (const e of Object.values(sim.state.entities)) {
  if (e.side === ME || e.kind !== 'unit' || sim.defs.units.get(e.defId)?.behavior === 'supply') continue;
  const { path: _p, weapons: _w, ...rest } = e;
  console.log(`  left: ${JSON.stringify(rest)}`);
}
const hq = Object.values(sim.state.entities).find((e) => e.side === ME && sim.defs.buildings.get(e.defId)?.kind === 'hq');
if (hq) console.log(`player HQ hp: ${hq.hp.toFixed(0)}`);
const left = new Map<string, number>();
for (const e of Object.values(sim.state.entities)) if (e.side !== ME && e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior !== 'supply') inc(left, e.defId + (e.state === 'entrenched' ? '*' : ''));
const hqHp = (side: Side) => Object.values(sim.state.entities).filter((e) => e.side === side && sim.defs.buildings.get(e.defId)?.kind === 'hq').reduce((a, e) => a + e.hp, 0);
const nStruct = (side: Side) => count((e) => e.side === side && e.kind !== 'unit');
console.log(`RESULT ${sim.state.outcome} ${sim.state.time.toFixed(0)} hq=${hqHp('player').toFixed(0)}/${hqHp('enemy').toFixed(0)} str=${nStruct('player')}/${nStruct('enemy')} spent=${spent.player.toFixed(0)}/${spent.enemy.toFixed(0)} role=${ROLE}${INFINITE ? '/inf' : ''} roleRej=${stats.roleRejected.player}/${stats.roleRejected.enemy} deliv=${stats.deliveries.player} ooa=${stats.outOfAmmo.player} trucksLost=${stats.trucksLost.player} | enemy deliv=${stats.deliveries.enemy} (towers ${stats.towerDeliveries.enemy}) ooa=${stats.outOfAmmo.enemy} trucksLost=${stats.trucksLost.enemy} | towers built ${stats.towersBuilt} lost ${stats.towersLost.player} allied ${stats.allied} | enemy left: ${list(left)}`);

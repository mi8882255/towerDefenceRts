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
import type { AiArmyUnit, AiController, AiDecision, AiLane, AiTowerInfo, AiUnitInfo, AiView, Dps } from './types';

/** Debug switches from the Node environment (tools); empty in the browser, where `process` does not exist. */
const DBG_ENV: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {};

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
/** lane score = cost x (1 + towers / LANE_TOWER_K + LANE_FAIL_W x failures); a failure counts half after FAIL_HALF_LIFE s */
const LANE_TOWER_K = 800;
const LANE_FAIL_W = 0.8;
const FAIL_HALF_LIFE = 600;
/** two lanes with waypoints this close (tiles) are the same lane */
const LANE_SAME = 8;
/** a wave is "at" its waypoint within this many tiles */
const WAYPOINT_REACH = 6;
/** defenders stay on alert this long (s) after the last sign of a threat */
const DEFEND_LINGER = 15;
const RESUPPLY_COOLDOWN = 40;
/** the launched group should be worth OUTWEIGH x what the opponent shows (up to MAX_GOAL x the base target); STALL_AFTER s without a launch: go anyway */
const OUTWEIGH = 1.3;
const MAX_GOAL = 2.5;
const STALL_AFTER = 400;
/** phase 13 (rules.construction / production): see ARCHITECTURE 13e AI */
const FIRE_ZONE = 10; // no tower is started this close to an opponent group
const OPEN_SITES = 2; // unfinished construction sites at once (crews: builders are few)
const SITE_QUEUE = 2; // units queued per production site (one making, one next: the site never idles, nothing piles up)
const KEEP_HOME_QUIET = 0.1; // phase 18c: share that stays home after KEEP_QUIET s without a threat
const KEEP_QUIET = 240;
const KEEP_HOME = 0.25; // share of the staged army (by type) that stays home when a wave leaves
const POOL_MAX = 8; // builders I keep (alive + being made)
const DEPOT_GAP = 10; // a field depot is at least this far from another one
const DEPOT_MAX = 16;
const HUGE_GOAL = 0.8; // phase 19b: on a huge map a smaller group is enough to set out (less idling at home, followers join the staged group)
const FUEL_CAP = 0.75; // phase 19b: a leg never asks for more than this share of a full tank (else a full tank is never "enough": reserve ping-pong)
const RESUP_MAX_BACKOFF = 8; // phase 19b: resupply cooldown doubles per fruitless trip, up to this factor
const LOST_TTL = 420; // phase 19b: s a lost depot / plan spot is avoided (x number of losses there, up to 3)
const LOST_R = 12;
const FOE_MEM = 300; // phase 19b: s a seen opponent tower / standing group stays in mind for depot spots
const DEPOT_FOE_PAD = 12; // phase 19b: a depot keeps this far outside a (remembered) tower's reach
const DEPOT_FOE_R = 30; // ... and this far from a standing opponent group
const AA_FWD_R = 14; // phase 19b: a forward site has flak within this many tiles
const AA_FWD_MAX = 4;
const AA_PER_AIR = 1.5; // phase 21b: mobile AA units wanted (alive + queued) per DISTINCT enemy aircraft seen recently
const AA_UNITS_MAX = 10;
const AA_WINDOW = 300; // an aircraft not seen for this long no longer counts; no air seen for AA_WINDOW s = no mobile AA wanted
const AA_BACK = 4;
const AA_BUDGET_WINDOW = 600; // phase 22c: rolling AA purchase budget window (1.5 x distinct aircraft seen in it, min 2)
const AA_POST_R = 40; // phase 22c: foot AA garrisons only depots this close to my HQ (the walk along the supply road killed it cheaply)
const UNDER_FIRE_T = 60; // phase 22c: s a dug-in group is shot at (members targeted) before it attacks or pulls back
const PULLBACK = 24; // tiles back along the route
const BAND_WAIT = 120; // s dug in after which units at 50-75 % of a tank count as fit for the leg
const LOW_FUEL_SEND = 0.5; // phase 22c: only units below this share of a tank are sent back to a depot from the line // the escort AA follows the wave's centroid this many tiles back
/** phase 20c: builders ride a supply truck to a far plan (long routes only) */
const FERRY_ROUTE = 150; // route length from which builders are ferried
const FERRY_DIST = 60; // the plan is this far from the nearest free builder
const FERRY_KEEP = 4; // trucks left for logistics (not reserved) after one is taken
const FERRY_TRUCK_R = 120; // the truck is at most this far from the builders
const FERRY_BOARD = 40; // s to board (then it goes with whoever sat in)
const FERRY_DRIVE = 360; // s of driving before the builders are dropped wherever the truck is
const FERRY_COOL = 90; // s pause after a failed trip
const FWD_MIN_ROUTE = 200; // phase 18c: forward base only on routes this long (route tiles)
const FWD_FROM = 0.2; // ... once my last supply point is this share of the way
const FWD_BAND = 25; // ... within this many route tiles behind it
const FWD_KINDS = new Set(['barracks', 'factory']);
/** phase 14c: logistics scaling, staging, depot chain, defence (see ARCHITECTURE 14c AI) */
const TRUCK_PER_ARMOUR = 2.5; // one truck per this many armoured units
const TRUCK_PER_UNIT = 4.5; // phase 18c: ... and one per this many units that burn fuel / ammo
const TRUCK_MIN = 8;
const TRUCK_MAX = 30;
const STAGE_AHEAD = 38; // a wave stages this many tiles (along the route) past my last depot
const DEPOT_FROM = 10; // the next depot is planned this far ... 
const DEPOT_TO = 36; // ... to this far past the last one (and behind the staged group)
const FINAL_REACH = 64; // the opponent HQ is this close (route tiles) to my last depot: the last leg (phase 16c: bigger maps)
const DEPOT_WAIT = 150; // s a staged wave waits for the next depot before trying the final leg on its own fuel
/** phase 16c: the staged group is out of reach of every visible opponent tower / battery (+ STAGE_PAD), gathers and rearms at the forward depot, then commits as one group */
const STAGE_PAD = 6;
const STAGE_GAP = 8; // the staging point is at least this far (route tiles, x2 between the two staged groups) short of the middle
const STAGE_MIN = 30; // s dug in at the staging point (depot there) before an early commit
const STAGE_FORCE = 300; // s after which the staged group commits (8+ units) even when it does not outweigh the opponent
const COMMIT_N = 20; // units: a staged group this big (with its depot, outweighing the opponent) commits after STAGE_MIN
const FUEL_MARGIN = 1.3; // terrain / detours on top of the straight distance
const PLAN_STALE = 150; // s a forward plan waits for its builders / escort before it is sold
const PLAN_STALE_HOME = 300;
const DEFEND_RADIUS = 30; // HQ / key building hit: every unit this close joins the defence
const COVER_N = 3; // a forward site needs this many of my combat units within COVER_R tiles
const COVER_R = 16;
const HEAT_CELL = 6;
const ATTACK_REACH = 16; // wave units this close to a key opponent building get an attack order on it
const CLAIM_TTL = 15;
// phase 17d
const TRUCK_LAG_MAX = 8; // extra trucks bought while deliveries lag (units low on ammo / fuel)
const TRUCK_BUY_GAP = 8; // s between addTruck purchases
const SLOT_SPREAD = 3.5; // tiles between the holding slots of a staged group (along the route)
const FORTIFY_CALM = 40; // s without an enemy group near a depot before it is fortified
const FRONT_STOCK = 0.5; // stock target of depots near the front / under threat
const FORTIFY_MIN_MONEY = 150;
// phase 23c: the supply tools (each only when its rule is on / the heavy truck exists; RTS worlds, long routes)
const TOOLS_MAX = 4; // supply-tool commands per think (free; on top of MAX_COMMANDS)
const TOOL_RESEND = 120; // s before the same (silently rejected?) link / priority command is sent again
const ATT_ROUTE = 150; // trucks are attached to groups only on routes this long (route tiles)
const ATT_FAR = 25; // ... to a group standing this far from my nearest storage (or committed / staged past my supply)
const ATT_PER = 8; // one attached truck per this many units of the group
const ATT_MAX = 3; // per group
const ATT_SHARE = 0.35; // at most this share of my regular trucks attached ...
const ATT_POOL = 6; // ... and always this many left in the pool
const ATT_REDO = 30; // s between re-attachments of a group whose members changed
const ATT_HYST = 10; // a far group counts as back only this much nearer than ATT_FAR (no attach / detach flapping)
const LINK_D = 18; // a storage within this many tiles of the route is on it (chained)
const LINK_AHEAD = 5; // the next link target is at least this far further along the route
const PRIO_REAR = 60; // depots this far (route tiles) behind my front depot get a low priority
const HEAVY_ROUTE = 150; // heavy trucks only on routes this long
const HEAVY_FROM = 60; // the first one once a road-reachable depot stands this far along the route
const HEAVY_PER = 70; // one more per this many route tiles of such a chain
const HEAVY_MAX = 4;
const HEAVY_GAP = 40; // s between heavy truck purchases
const HEAVY_ROAD = 6; // a storage a heavy truck serves is within this distance of a road (core ROAD_ONLY_REACH)

/** A pending purchase of one def: how many units still to claim when they show up, and until when. */
interface Claim { n: number; until: number }

/** A group sent out together: its lane, the waypoints to attack-move through (the last is the opponent HQ), progress. */
interface Wave {
  ids: Set<number>; n0: number; lane: AiLane | null; wps: [number, number][]; wp: number; at: number;
  /** phase 14c staging: the point (and route arc) it marches to / digs in at; missing = the final assault */
  sp?: { x: number; y: number; arc: number }; dug?: boolean; legAt?: number; dugAt?: number;
  /** phase 16c: left the staging line for the opponent HQ: its units no longer go home piecemeal for a resupply */
  committed?: boolean;
  /** phase 22c: since when a dug-in group is under fire (a share of it targeted) without a break; lastHit = last think with fire */
  hitSince?: number; lastHit?: number;
  /** phase 23c: trucks I attached to it, the member key they were attached with and when */
  trucks?: number[]; attKey?: string; attAt?: number;
  /** phase 23c: out past my storages (hysteresis: set past ATT_FAR, cleared within ATT_FAR - ATT_HYST) — trucks attached, priority high */
  far?: boolean;
  /** phase 25c (opts.formations): serial of the formations of this committed wave (Assault / Fire / Supply <fid>), when last created, trigger added, supply formation seen */
  fid?: number; fMade?: number; fTrig?: boolean; fSup?: boolean;
}

/** My route to the opponent HQ as a polyline (HQ, route points, opponent HQ) with cumulative arc lengths. */
interface Geo { pts: [number, number][]; arcs: number[]; L: number }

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
  /** phase 23c: never use the supply tools (attachTrucks, setSupplyLink, setSupplyPriority, heavy trucks) — the A/B baseline side */
  noSupplyTools?: boolean;
  /** phase 25c: run committed assault groups as formations (Assault: move + clear on the opponent HQ; Fire: artillery escorts, supports on contact; Supply: attached trucks) — needs rules.formations.enabled; the A/B switch (default off) */
  formations?: boolean;
}

const sum = (d: Dps, keys: Iterable<string>) => { let s = 0; for (const k of keys) s += d[k] ?? 0; return s; };

export class ScriptedAi implements AiController {
  private seenAir = 0;
  /** phase 21b: enemy aircraft by entity id -> last time seen; AA built (time) in the rolling window */
  private airSeen = new Map<number, number>();
  /** phase 22c: same, over the AA_BUDGET_WINDOW (sizes the rolling purchase budget) */
  private airSeenLong = new Map<number, number>();
  private aaBuiltAt: number[] = [];
  /** phase 22c: depot id -> the setStockTypes list last sent (joined) */
  private depotTypes = new Map<number, string>();
  private aaPost = new Map<number, number>();
  private reserveDug = new Set<number>();
  private heldSince = new Map<number, number>();
  private aaAt = new Map<number, number>();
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
  private waves: Wave[] = [];
  /** phase 25c: serial of the next wave's formations */
  private formSeq = 0;
  /** phase 25c diagnostics: assault formations created */
  formsMade = 0;
  /** failed pushes per lane (x = y = -1: the direct lane), decaying */
  private fails: { x: number; y: number; n: number; at: number }[] = [];
  /** units recalled to defend, where, and when a threat was last seen */
  private defending = new Set<number>();
  private threatPoint: { x: number; y: number } | null = null;
  private threatAt = -Infinity;
  private resupplied = new Map<number, number>();
  /** phase 19b: consecutive resupply orders per unit (a trip that gets nowhere backs off) */
  private dbg = '';
  private resupN = new Map<number, number>();
  private lostSpots: { x: number; y: number; at: number; n: number }[] = [];
  private mySites = new Map<number, { x: number; y: number; kind: string; plan: boolean }>();
  private soldIds = new Set<number>();
  private foeTowers = new Map<string, { x: number; y: number; r: number; at: number }>();
  private foeStands: { x: number; y: number; n: number; at: number }[] = [];
  /** counters (diagnostics / tests) */
  laneFailures = 0;
  recalls = 0;
  resupplies = 0;
  private lastProgressAt = 0;
  private lastEscalateAt = 0;
  private prevStructs = Infinity;
  private prevHq = Infinity;
  private firstLaunchAt = Infinity;
  private lastLaunchAt = 0;
  private target = 0;
  private stagedCost = 0;
  private launchIdx = 0;
  /** phase 13: builders I bought (kept out of the army plan), purchases waiting to be claimed, ambushers / hunters (kept out of the reserve) */
  private builders = new Set<number>();
  /** phase 20c: the one builder trip in progress (truck, riders / boarders, the plan, phase) */
  private ferry: { truck: number; ids: number[]; site: number; phase: 'board' | 'drive' | 'drop'; since: number; phaseAt: number; orderAt: number; dest: [number, number] } | null = null;
  private ferryNext = 0;
  private pendingB = new Map<string, Claim>();
  private pendingP = new Map<string, Claim>();
  private special = new Set<number>();
  private ambushers = new Set<number>();
  private emergency = false;
  /** a launch building type whose sites are all busy while money waits: build one more */
  private needSite: string | null = null;
  private ambushAt: { x: number; y: number } | null = null;
  private huntUntil = new Map<number, number>();
  private attackOf = new Map<number, number>();
  /** sightings of opponent supply units (cells), decaying */
  private heat: { x: number; y: number; n: number; at: number }[] = [];
  private lastDepotAt = -Infinity;
  private lastNestAt = -Infinity;
  /** phase 16c: barracks given a rally point (units they launch walk to the muster point themselves instead of holding at the door) */
  private rallied = new Map<number, number>();
  /** phase 17d: the attack lane (index into v.lanes / v.alts) my staged advance follows; re-chosen only after a failed push */
  private routeIdx = 0;
  private selFails = -1;
  /** the staged advance may pass the middle of the map (no depot came and the opponent's HQ is out of fuel reach) */
  private beyond = false;
  private truckBuys: number[] = [];
  private lastFortifyAt = -Infinity;
  private foeNearDepot = new Map<number, number>();
  /** phase 23c: last link / priority command per entity (key, time): a rejected one is not repeated every think */
  private toolSent = new Map<string, number>();
  private prioUnits = new Set<number>();
  private lastHeavyAt = -Infinity;
  /** counters (diagnostics / tests) */
  stats = { aaBuilt: 0, aaHave: 0, ferries: 0, ferryFails: 0, ferryTrips: 0, lostSites: 0, aaFwd: 0, fwdBases: 0, fortifies: 0, stockTargets: 0, addTrucks: 0, routeSwitches: 0, spreads: 0, depots: 0, nests: 0, ambushers: 0, hunts: 0, attacks: 0, cancels: 0, builders: 0, constructs: 0, trucks: 0, stages: 0, planCancels: 0, defends: 0, fireAttacks: 0, pullbacks: 0, laneSwaps: 0, stockTypes: 0, attaches: 0, detaches: 0, links: 0, prios: 0, heavies: 0 };
  /** phase 14c: route geometry and the arc of my last supply point (finished depot / factory), refreshed every think; plans seen (id -> first seen) */
  private g: Geo | null = null;
  private supply = 0;
  private planSeen = new Map<number, number>();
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
    let openSites = v.mine.structures.filter((s) => s.building).length;
    // phase 14c: plans are capped by rules (maxPlans); my open sites (plans included) stay under it
    const siteCap = () => (!v.rts?.crews || openSites < OPEN_SITES) && (!v.rts?.plans || openSites < v.rts.plans);
    // the supply chain outranks everything else: a forward depot may take one site beyond the usual cap
    const depotCap = () => (!v.rts?.crews || openSites < OPEN_SITES + 1) && (!v.rts?.plans || openSites < v.rts.plans);

    // ---- memory of what the opponent fields (decays slowly)
    this.seenAir = Math.max(this.seenAir * 0.95, v.enemy.air);
    this.trackAir(v);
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
    // phase 17d: after a failed push (and no wave out) the advance takes another lane
    if (v.alts && v.lanes && v.rts && (this.selFails < 0 || (this.selFails !== this.laneFailures && !this.waves.some((w) => w.ids.size > 0)))) {
      const tMin = Math.min(...v.lanes.map((l) => l.t ?? 0));
      let best = this.routeIdx, bs = Infinity;
      const cMin = Math.min(...v.lanes.filter((l, i) => v.alts![i]?.route.length).map((l) => l.c));
      v.lanes.forEach((l, i) => {
        if (!v.alts![i]?.route.length) return;
        if (this.g && this.g.L > FWD_MIN_ROUTE && l.c > 1.25 * cMin && i !== this.routeIdx) return; // phase 18c: not a detour (a 442-tile lane against 340: the army never got its fuel for it)
        const sc = this.laneScore(l, v.time, tMin);
        if (sc < bs - 1e-9) { bs = sc; best = i; }
      });
      if (best !== this.routeIdx) { this.routeIdx = best; this.stats.routeSwitches++; this.beyond = false; }
      this.selFails = this.laneFailures;
    }
    this.g = this.geoOf(v);
    this.supply = this.g ? this.supplyArc(v, buildingInfo) : 0;
    const unitInfo = new Map(v.units.map((u) => [u.id, u]));
    // armoured units (fuel burners / heavy hulls) of mine: they set how many trucks and factories I need
    const armoured = (v.mine.army ?? []).filter((a) => { const u = unitInfo.get(a.def); return !!u && ((u.fuel ?? 0) > 0 || u.hp >= 250); }).length +
      (v.production ?? []).filter((p) => { const u = unitInfo.get(p.split('@')[0]); return !!u && ((u.fuel ?? 0) > 0 || u.hp >= 250); }).length;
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
    // ---- my command queue (executes by itself when the money is there): its cost is already spoken for
    const queue = v.queue ?? [];
    let queuedCost = 0, queuedTowers = 0, queuedResearch = 0;
    queue.forEach((item) => {
      const [kind, id, x, y] = item.split(':');
      if (kind === 'build') {
        queuedCost += towerInfo.get(id)?.cost ?? buildingInfo.get(id)?.cost ?? 0;
        if (towerInfo.has(id)) queuedTowers++;
        usedSpots.add(`${x},${y}`);
      } else if (kind === 'research') {
        queuedCost += v.research.find((r) => r.id === id)?.cost ?? 0;
        queuedResearch++;
      }
    });
    money -= queuedCost;
    const canQueue = () => queue.length + queuedNow < 2;
    let queuedNow = 0;
    const buildingSpot = (w: number, h: number) => {
      // phase 16c: a hint is only free when no used spot (any footprint up to 3 wide) overlaps its w x h footprint
      const clear = (x: number, y: number) => {
        for (let ux = x - 2; ux < x + w; ux++) for (let uy = y - 2; uy < y + h; uy++) if (usedSpots.has(`${ux},${uy}`)) return false;
        return true;
      };
      const at = v.spots.building.find((b) => b.w === w && b.h === h)?.at.find(([x, y]) => clear(x, y));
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
    // phase 14c: refineries scale with the burners (one per ~8) and trigger on a thin stock too, not only on units already low
    if (canBuild && fuelType && fuel && !noFuel && factories.length && !full() && v.time >= 60 && fuel.units >= 4 && siteCap() &&
        fuel.makers < Math.min(4, 1 + Math.ceil(fuel.units / 8)) && !v.mine.structures.some((q) => q.building && buildingInfo.get(q.def)?.kind === 'factory') && (fuel.low + fuel.dry >= 2 || fuel.stock < 15 * fuel.units)) {
      const ref = v.buildings.filter((b) => b.kind === 'factory' && b.produces?.includes(fuelType))
        .sort((a, b) => (a.produces?.length ?? 0) - (b.produces?.length ?? 0) || a.cost - b.cost)[0];
      const at = ref && buildingSpot(ref.w, ref.h);
      if (ref && at && spend(ref.cost)) {
        cmds.push({ type: 'build', side, defId: ref.id, x: at[0], y: at[1] });
        openSites++;
        notable = true;
      }
    }
    // ... and an ammo factory per ~12 armoured units while the shells run short
    if (canBuild && !v.infiniteAmmo && factories.length && !full() && v.time >= 90 && siteCap() && armoured >= 8) {
      const ammoMakers = v.mine.structures.filter((s) => { const b = buildingInfo.get(s.def); return b?.kind === 'factory' && b.produces?.some((t) => t !== fuelType); }).length;
      let shells = 0;
      for (const [t, n] of Object.entries(v.ammoNeed)) if (t !== fuelType) shells += n;
      if (ammoMakers < Math.min(4, 1 + Math.floor(armoured / 12)) && shells >= 3 && !v.mine.structures.some((q) => q.building && buildingInfo.get(q.def)?.kind === 'factory')) {
        const mk = v.buildings.filter((b) => b.kind === 'factory' && b.produces?.some((t) => t !== fuelType))
          .sort((a, b) => (b.produces?.length ?? 0) - (a.produces?.length ?? 0) || a.cost - b.cost)[0];
        const at = mk && buildingSpot(mk.w, mk.h);
        if (mk && at && spend(mk.cost, RESERVE + 100)) {
          cmds.push({ type: 'build', side, defId: mk.id, x: at[0], y: at[1] });
          openSites++;
          notable = true;
        }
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
    // phase 13: no tower is started where an opponent group stands (it would be built under fire and lost at once)
    const foeGroups = v.enemy.groups.filter((g) => !g.air && g.n >= 2);
    const underFoe = (s: { x: number; y: number }) => foeGroups.some((g) => Math.hypot(g.x - s.x, g.y - s.y) <= FIRE_ZONE);
    const spots = v.spots.tower.filter((s) => !underFoe(s));
    const base = v.spots.base.filter((s) => !underFoe(s));
    const takeSpot = (list: { x: number; y: number }[]) => {
      while (list.length) {
        const s = list.shift()!;
        if (!usedSpots.has(`${s.x},${s.y}`)) { usedSpots.add(`${s.x},${s.y}`); return s; }
      }
      return undefined;
    };
    // ---- 2b. economy first: income buildings (extractors on my free deposits) once a minimal defence stands, while no enemy is near
    const earning = v.mine.structures.some((s) => s.building && (buildingInfo.get(s.def)?.income ?? 0) > 0);
    if (canBuild && !full() && !earning && siteCap() && aaCount >= wantAA && this.threat < 1 && groundTowers >= Math.min(2, minTowers) && (factories.length || v.infiniteAmmo)) {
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

    let saving = queuedCost > 0;
    // a queued tower that the shrunken cap no longer wants is taken back out of the queue
    if (canBuild && queuedTowers > 0 && groundTowers + queuedTowers > minTowers && !full()) {
      const idx = queue.map((q, i) => [q, i] as const).filter(([q]) => q.startsWith('build:') && towerInfo.has(q.split(':')[1])).map(([, i]) => i).pop();
      if (idx !== undefined) { cmds.push({ type: 'unqueue', side, index: idx }); queuedTowers--; }
    }
    for (let i = 0; i < 2 && canBuild && !full(); i++) {
      let pick: AiTowerInfo | undefined;
      let spot: { x: number; y: number } | undefined;
      if (aaCount + i < wantAA) {
        pick = v.towers.filter((t) => isAA(t) && !t.camo).sort((a, b) => airScore(b.dps) / b.cost - airScore(a.dps) / a.cost)[0];
        spot = pick && (takeSpot(base) ?? takeSpot(spots));
      } else if (groundTowers + queuedTowers + i < minTowers) {
        // cost-effective against what we've seen; with heavy pressure prefer raw firepower
        // diminishing returns: what my towers already cover against a class counts less
        const have: Record<string, number> = {};
        for (const s of myTowers) for (const [ac, d] of Object.entries(towerInfo.get(s.def)?.dps ?? {})) have[ac] = (have[ac] ?? 0) + d;
        const value = (t: AiTowerInfo) => { let x = 0; for (const [ac, w] of Object.entries(weights)) x += (w * (t.dps[ac] ?? 0)) / (1 + (have[ac] ?? 0) / 40); return x; };
        const eff = (t: AiTowerInfo) => value(t) / (threatNear > 6 ? Math.sqrt(t.cost) : t.cost);
        pick = v.towers.filter((t) => groundScore(t.dps) > 0 && !t.camo).sort((a, b) => eff(b) - eff(a) || a.cost - b.cost)[0];
        spot = pick && takeSpot(spots);
      }
      if (!pick || !spot || !siteCap()) break;
      if (!spend(pick.cost)) {
        saving = true; // defence first: save up for it (the queue builds it the moment the money is there)
        if (canQueue() && v.money + 60 * v.income >= pick.cost) {
          cmds.push({ type: 'queue', side, cmd: { type: 'build', side, defId: pick.id, x: spot.x, y: spot.y } });
          queuedNow++;
        }
        break;
      }
      cmds.push({ type: 'build', side, defId: pick.id, x: spot.x, y: spot.y });
      openSites++;
      notable = true;
    }

    // ---- 3c. phase 13: builders, forward depots, ambush nests
    // phase 16c: every finished barracks musters its units at a point on the route just in front of my base (setBuildingRally)
    if (v.rts && v.route?.length && !full()) {
      const [mx, my] = v.route[0];
      for (const st of v.mine.structures) {
        if (st.building || st.plan || buildingInfo.get(st.def)?.kind !== 'barracks' || this.rallied.has(st.id)) continue;
        if (v.hq && Math.hypot(st.x - v.hq.x, st.y - v.hq.y) > 40) { this.rallied.set(st.id, v.time); continue; } // 18c: a forward barracks keeps its units at the front
        cmds.push({ type: 'setBuildingRally', side, entityId: st.id, point: { x: mx, y: my } });
        this.rallied.set(st.id, v.time);
      }
    }
    if (canBuild && v.rts) this.rtsStep(v, cmds, full, spend, buildingInfo, towerInfo, usedSpots, siteCap, depotCap, () => openSites++);
    this.noteTrucks(v);
    this.stalePlans(v, cmds, full, buildingInfo);
    this.emergency = !!v.rts?.prod && ((!factories.length && !!factoryDef && !v.infiniteAmmo && v.mine.structures.length > 0) || money < 0);

    // ---- 3d. phase 14c: supply trucks scale with the armour (one per 2.5 armoured units, at least 8), bought at my factories
    // phase 17d: and with the lag of deliveries (units low on ammo / fuel); bought with addTruck where a home has room (a depot
    // near the front first when lagging), else spawned at a factory
    if (canSend && v.truck && !saving && !full() && v.time >= 45) {
      const fac = factories.filter((s) => !s.building && !s.plan);
      const inProd = (v.production ?? []).filter((p) => p.startsWith(`${v.truck!.id}@`)).length;
      const lagN = Math.max((v.mine.army ?? []).filter((a) => a.lw && !a.bld && this.owned.has(a.id)).length, v.fuel ? v.fuel.low + v.fuel.dry : 0);
      const lagging = lagN >= 3;
      // phase 18c: and one per ~4.5 units that need fuel / ammo (infantry columns too); big maps (route > 150 tiles) allow more
      const supplied = (v.mine.army ?? []).filter((a) => !this.builders.has(a.id) && a.def !== v.truck!.id && Object.keys(unitInfo.get(a.def)?.dps ?? {}).length > 0).length;
      const cap = TRUCK_MAX + (this.g && this.g.L > 150 ? 10 : 0);
      const want = Math.min(cap + (lagging ? TRUCK_LAG_MAX : 0), Math.max(TRUCK_MIN, Math.ceil(armoured / TRUCK_PER_ARMOUR), Math.ceil(supplied / TRUCK_PER_UNIT)) + (lagging ? Math.min(TRUCK_LAG_MAX, Math.ceil(lagN / 2)) : 0));
      const unitDef0 = new Map(v.units.map((u) => [u.id, u]));
      const pi = this.prodInfo(v, unitDef0);
      this.truckBuys = this.truckBuys.filter((t) => v.time - t < 25);
      // phase 23c: trucks attached to groups are not in the pool: the pool keeps its size
      const attachedN = this.opts.noSupplyTools ? 0 : (v.logi?.trucks ?? []).filter((t) => !t.h && t.a).length;
      let have = v.truck.n + inProd + this.truckBuys.length - Math.min(attachedN, 6);
      for (let n = 0; n < 2 && have < want && (fac.length || lagging) && inProd + n < 4 && !full(); n++) {
        if (lagging && money - v.truck.cost < RESERVE + 60) break;
        // addTruck: a finished factory / depot with room left; with lag the depot nearest to the front
        const homes = v.mine.structures.filter((q) => !q.building && !q.plan && (buildingInfo.get(q.def)?.xt ?? 0) > (q.xt ?? 0));
        const arcOf = (q: { x: number; y: number }) => (this.g ? this.project(q.x + 0.5, q.y + 0.5).arc : 0);
        const home = [...homes].sort((a, b) => lagging
          ? Number(buildingInfo.get(b.def)?.kind === 'depot') - Number(buildingInfo.get(a.def)?.kind === 'depot') || arcOf(b) - arcOf(a) || a.id - b.id
          : (a.xt ?? 0) - (b.xt ?? 0) || a.id - b.id)[0];
        if (home && (this.truckBuys.length === 0 || v.time - this.truckBuys[this.truckBuys.length - 1] >= TRUCK_BUY_GAP) && spend(v.truck.cost)) {
          cmds.push({ type: 'addTruck', side, entityId: home.id as EntityId });
          this.truckBuys.push(v.time);
          home.xt = (home.xt ?? 0) + 1;
          have++;
          this.stats.trucks++;
          this.stats.addTrucks++;
          continue;
        }
        if (!fac.length) break;
        const site = [...fac].sort((a, b) => (pi.load.get(String(a.id)) ?? 0) - (pi.load.get(String(b.id)) ?? 0) || a.id - b.id)[0];
        if (v.rts?.prod && (pi.load.get(String(site.id)) ?? 0) >= SITE_QUEUE + 1) break;
        if (!spend(v.truck.cost)) break;
        cmds.push({ type: 'spawnUnit', side, unitId: v.truck.id, fromId: site.id });
        pi.load.set(String(site.id), (pi.load.get(String(site.id)) ?? 0) + 1);
        have++;
        this.stats.trucks++;
      }
    }

    // ---- 3d1. phase 23c: heavy trucks for the long rear legs (factory → depot → depot along the road)
    if (canSend && !saving && !full() && v.time >= 120) this.buyHeavy(v, buildingInfo, cmds, (c) => spend(c, RESERVE + 100));

    // ---- 3d2. phase 17d: depot care: fortify the calm one nearest the front, lower stock targets near the front / under threat
    if (canBuild && v.rts && !full()) this.depotCare(v, buildingInfo, cmds, full, spend);

    // ---- 3e. phase 14c: faster production is the research worth buying first (a lab first, when it is missing)
    if (canBuild && !saving && !full() && v.time >= 100 && !v.researching.length) {
      const fp = v.research.filter((r) => /productionRate/.test(r.what)).sort((a, b) => a.cost - b.cost)[0];
      if (fp) {
        const lab = v.buildings.find((b) => b.kind === 'lab');
        const labBuilding = v.mine.structures.some((q) => buildingInfo.get(q.def)?.kind === 'lab');
        if (v.needsLab && !v.hasLab) {
          if (lab && !labBuilding && siteCap() && money - lab.cost >= 200) {
            const at = buildingSpot(lab.w, lab.h);
            if (at && spend(lab.cost)) { cmds.push({ type: 'build', side, defId: lab.id, x: at[0], y: at[1] }); openSites++; }
          }
        } else if (money - fp.cost >= RESERVE + 60 && spend(fp.cost)) cmds.push({ type: 'research', side, upgradeId: fp.id });
      }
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
        else if (!queuedResearch && canQueue() && money >= 0.7 * r.cost + RICH / 2 && money < r.cost + RICH) {
          cmds.push({ type: 'queue', side, cmd: { type: 'research', side, upgradeId: r.id } }); // starts when the money is there
          queuedNow++;
        }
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
    if (canBuild && canSend && !saving && !full() && siteCap() && v.time >= 45) this.launchBuilding(v, sendable, buildingInfo, money, cmds, buildingSpot, (c) => spend(c));
    if (canSend) {
      this.needSite = null;
      const r = this.plan(v, sendable, money - RESERVE, cmds, full);
      money -= r.spent;
      if (r.bought) notable = true;
      // phase 13: timed production, every site busy and money waiting: one more launch building (at most 3 of a kind)
      const nb = this.needSite ? buildingInfo.get(this.needSite) : undefined;
      if (nb && canBuild && !full() && siteCap() && v.time >= 60 && (v.launch[nb.id]?.length ?? 0) + v.mine.structures.filter((s) => s.building && s.def === nb.id).length < 3) {
        const at = buildingSpot(nb.w, nb.h);
        if (at && spend(nb.cost, RESERVE + 100)) { cmds.push({ type: 'build', side, defId: nb.id, x: at[0], y: at[1] }); openSites++; }
      }
    }

    // ---- 7. phase 23c: supply tools (attach trucks to far groups, chain the storages along the route, priorities)
    if (v.rts) this.supplyTools(v, buildingInfo, cmds);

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
    const t0 = TARGET_BASE + TARGET_PER_LEVEL * this.level + TARGET_PER_SECOND * v.time;
    const t = t0;
    return rallyMax > 0 ? Math.min(t, rallyMax * Math.max(cheap, t / Math.max(1, rallyMax))) : t;
  }

  /** Lane score (lower is better): route cost, dearer by the visible towers on it and by past failed pushes. */
  private laneScore(l: AiLane, time: number, tMin: number): number {
    return l.c * (1 + ((l.t ?? 0) - tMin) / LANE_TOWER_K + LANE_FAIL_W * this.failsOn(l, time));
  }

  private sameLane(f: { x: number; y: number }, l: AiLane): boolean {
    return l.w ? f.x >= 0 && Math.hypot(f.x - l.w[0], f.y - l.w[1]) <= LANE_SAME : f.x < 0;
  }

  private failsOn(l: AiLane, time: number): number {
    let n = 0;
    for (const f of this.fails) if (this.sameLane(f, l)) n += f.n * 0.5 ** ((time - f.at) / FAIL_HALF_LIFE);
    return n;
  }

  private noteFail(lane: AiLane | null, n: number, time: number): void {
    if (!lane) return;
    const x = lane.w ? lane.w[0] : -1, y = lane.w ? lane.w[1] : -1;
    const f = this.fails.find((q) => this.sameLane(q, lane));
    if (f) { f.n = f.n * 0.5 ** ((time - f.at) / FAIL_HALF_LIFE) + n; f.at = time; } else this.fails.push({ x, y, n, at: time });
    this.laneFailures++;
  }

  /**
   * Strike plan. Returns money spent on units. New units are bought with `hold` (they stay where they appear: the
   * home reserve); when the reserve is worth `target` it is released as a wave: matched speed, attack-move through
   * the waypoints of the best lane (route cost x visible towers x past failures) to the opponent HQ. A wave that is
   * wiped marks its lane as failed (the next push takes another one). The reserve and marching units closer to home
   * than to the target are recalled with attack-move when the HQ / a key building is hit or enemies stand in my zone.
   * Low units get a resupply order.
   */
  private plan(v: AiView, sendable: AiUnitInfo[], budget: number, cmds: Command[], full: () => boolean): { spent: number; bought: boolean } {
    const side = v.side;
    const army = (v.mine.army ?? []).filter((a) => !this.builders.has(a.id));
    const byId = new Map(army.map((a) => [a.id, a]));
    for (const id of this.defending) if (!byId.has(id)) this.defending.delete(id);
    for (const id of this.owned) if (!byId.has(id)) { this.owned.delete(id); this.launched.delete(id); this.defending.delete(id); this.resupplied.delete(id); this.resupN.delete(id); this.special.delete(id); this.huntUntil.delete(id); this.attackOf.delete(id); }
    // claim the units bought last think (the newest of each type): scripted waves of the world are left alone.
    // With timed production they show up later: a purchase waits (a few seconds past its time) until its unit appears.
    for (const [def, n] of this.pending) {
      const cands = army.filter((a) => a.def === def && !a.away && !this.owned.has(a.id) && !this.builders.has(a.id)).sort((a, b) => b.id - a.id);
      for (const a of cands.slice(0, n)) this.owned.add(a.id);
    }
    this.pending.clear();
    this.claim(v, this.pendingP, this.owned, army);
    const unitDef = new Map(v.units.map((u) => [u.id, u]));
    const costOf = (a: { def: string }) => unitDef.get(a.def)?.cost ?? 0;
    const ordered = new Set<number>();
    const order = (ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) => {
      const ids2 = ids.filter((id) => !ordered.has(id));
      if (!ids2.length || full()) return false;
      for (const id of ids2) ordered.add(id);
      cmds.push({ type: 'orderUnits', side, ids: ids2, order: o });
      return true;
    };
    const home = v.hq;
    const foe = v.enemyHq;

    // phase 21b: anti-air units by kind. tracked (spaa) trails the armour in a wave; foot (manpads) never joins the assault: it garrisons my depots / forward bases
    const aaKind = new Map<string, 'trk' | 'foot'>();
    if (v.rts) for (const u of v.units) {
      const a = sum(u.dps, v.airArmor), all = Object.values(u.dps).reduce((x, y) => x + y, 0);
      if (a > 0 && a >= 0.5 * all) aaKind.set(u.id, u.foot ? 'foot' : 'trk');
    }
    this.aaGarrison(v, army.filter((a) => aaKind.get(a.def) === 'foot' && !a.away && !a.bld && !this.defending.has(a.id) && this.owned.has(a.id)), order, unitDef);

    const rts0 = !!v.rts;
    // ---- waves: forget the dead; a wiped wave marks its lane as failed
    for (const w of [...this.waves]) {
      for (const id of w.ids) if (!byId.has(id)) w.ids.delete(id);
      if (w.ids.size > Math.floor(0.3 * w.n0)) continue;
      const progress = this.lastProgressAt >= w.at;
      const small = w.n0 < 4; // a handful of reinforcements dying says nothing about the lane
      if (!small) this.noteFail(w.lane, progress ? 0.5 : 1, v.time);
      if (!progress && !small) { this.level++; this.lastEscalateAt = v.time; }
      this.waves.splice(this.waves.indexOf(w), 1);
      // the remnants go home (and become reserve once they stand there)
      const rest = [...w.ids].filter((id) => !this.defending.has(id));
      for (const id of rest) this.launched.delete(id);
      // phase 17d: with a supply chain the remnants hold at my last depot on the route (a holding force at the front), else go home
      const holdAt = this.g && rts0 && this.supply > 20 ? this.pointAt(this.supply) : null;
      if (holdAt && rest.length) order(rest, { type: 'move', x: Math.round(holdAt[0]), y: Math.round(holdAt[1]), attack: true });
      else if (home && rest.length) order(rest, { type: 'move', x: home.x, y: home.y, attack: true });
      this.beyond = false;
    }
    for (const id of [...this.launched]) if (!this.waves.some((w) => w.ids.has(id))) this.launched.delete(id);

    // ---- defence: the HQ / a key building is hit, or enemies stand in my zone
    const hqS = home ? v.mine.structures.find((s) => Math.abs(s.x + 0.5 - home.x) <= 0.6 && Math.abs(s.y + 0.5 - home.y) <= 0.6) : undefined;
    const keyIds = new Set(v.buildings.map((b) => b.id));
    const keyHit = v.mine.structures.filter((s) => s.attacked && !s.building && (s === hqS || keyIds.has(s.def)));
    const nearG = v.enemy.groups.filter((g) => g.near && !g.air);
    let threat: { x: number; y: number; cost: number } | null = null;
    if (keyHit.length || nearG.reduce((a, g) => a + g.n, 0) >= 2) {
      const ref = keyHit[0] ? { x: keyHit[0].x + 0.5, y: keyHit[0].y + 0.5 } : null;
      const gs = ref ? v.enemy.groups.filter((g) => !g.air && Math.hypot(g.x - ref.x, g.y - ref.y) <= 14) : nearG;
      const pool = gs.length ? gs : nearG;
      let cost = 0;
      for (const g of pool) for (const [d, n] of Object.entries(g.types)) cost += (unitDef.get(d)?.cost ?? 0) * n;
      const best = [...pool].sort((a, b) => (home ? Math.hypot(a.x - home.x, a.y - home.y) - Math.hypot(b.x - home.x, b.y - home.y) : 0))[0];
      const at = best ? { x: best.x, y: best.y } : ref;
      if (at) threat = { ...at, cost: keyHit.length ? Infinity : cost };
    }
    if (threat) {
      this.threatAt = v.time;
      const need = threat.cost === Infinity ? Infinity : 1.5 * threat.cost + 100;
      // phase 14c: the HQ / a key building is hit: EVERY unit of mine within DEFEND_RADIUS (reserve, dug in, held, marching) joins, owned or not
      const hitRef = keyHit.length ? { x: keyHit[0].x + 0.5, y: keyHit[0].y + 0.5 } : null;
      const inReach = (a: AiArmyUnit) => !!hitRef && Math.hypot(a.x - hitRef.x, a.y - hitRef.y) <= DEFEND_RADIUS;
      const elig = army.filter((a) => !a.away && !ordered.has(a.id) && !this.ambushers.has(a.id) && (this.owned.has(a.id) || inReach(a)))
        .filter((a) => inReach(a) || !this.launched.has(a.id) || !foe || Math.hypot(a.x - threat!.x, a.y - threat!.y) < Math.hypot(a.x - foe.x, a.y - foe.y))
        .sort((a, b) => Math.hypot(a.x - threat!.x, a.y - threat!.y) - Math.hypot(b.x - threat!.x, b.y - threat!.y) || a.id - b.id);
      let have = 0;
      for (const a of elig) if (this.defending.has(a.id)) have += costOf(a);
      const send: number[] = [];
      for (const a of elig) {
        if (have >= need) break;
        if (!this.defending.has(a.id)) { send.push(a.id); this.defending.add(a.id); this.owned.add(a.id); have += costOf(a); }
      }
      // new defenders, and old ones when the threat has moved on, go to the threat
      const retarget = !this.threatPoint || Math.hypot(this.threatPoint.x - threat.x, this.threatPoint.y - threat.y) > 6;
      const ids = retarget ? [...this.defending].filter((id) => byId.has(id) && !byId.get(id)!.away) : send;
      if (ids.length && order(ids, { type: 'move', x: threat.x, y: threat.y, attack: true })) {
        this.recalls++;
        if (keyHit.length) this.stats.defends += ids.length;
        if (retarget) this.threatPoint = { x: threat.x, y: threat.y };
      }
    } else if (this.defending.size && v.time - this.threatAt >= DEFEND_LINGER) {
      // all clear: the defenders hold where they stand (home reserve again)
      const ids = [...this.defending].filter((id) => byId.has(id) && !byId.get(id)!.away);
      for (const w of this.waves) for (const id of ids) w.ids.delete(id);
      for (const id of ids) this.launched.delete(id);
      this.defending.clear();
      this.threatPoint = null;
      order(ids, { type: 'hold' });
    }

    // ---- resupply: low units go to a base instead of drifting (the reserve is topped up by trucks first)
    const committedIds = new Set<number>();
    for (const w of this.waves) if (w.committed) for (const id of w.ids) committedIds.add(id);
    const dry = army.filter((a) => a.lw && !a.away && this.owned.has(a.id) && !committedIds.has(a.id) && this.resupOk(a.id, v.time) &&
      !ordered.has(a.id) && !this.special.has(a.id) && !((a.o === 'h' || a.o === 'e') && !this.launched.has(a.id) && !this.defending.has(a.id) && v.time < 120));
    if (dry.length && order(dry.map((a) => a.id), { type: 'resupply' })) { for (const a of dry) this.noteResup(a.id, v.time); this.resupplies += dry.length; }

    // ---- the reserve: owned, not marching, not defending (bought with hold; anything without an order holds where it is)
    const mineArmy = army.filter((a) => this.owned.has(a.id));
    const reserve = mineArmy.filter((a) => !a.away && !this.launched.has(a.id) && !this.defending.has(a.id) && !this.special.has(a.id) && aaKind.get(a.def) !== 'foot');
    this.raid(v, reserve, byId, unitDef, !!threat, order);
    for (let i = reserve.length - 1; i >= 0; i--) if (this.special.has(reserve[i].id)) reserve.splice(i, 1);
    const lost = reserve.filter((a) => !a.o && !ordered.has(a.id)).map((a) => a.id);
    // units without an order: dig in together where the reserve stands if they can (armour at home), else hold
    const canDig = (a: { def: string }) => !!unitDef.get(a.def)?.ab?.includes('entrench');
    // phase 21b: a new unit of an RTS world holds at its spawn (core 21a) rather than marching: the reserve digs in once, after its first hold
    for (const id of this.reserveDug) if (!byId.has(id)) this.reserveDug.delete(id);
    for (const a of reserve) if (!this.heldSince.has(a.id)) this.heldSince.set(a.id, v.time);
    for (const id of this.heldSince.keys()) if (!byId.has(id)) this.heldSince.delete(id);
    const digIds = reserve.filter((a) => canDig(a) && (lost.includes(a.id) || (rts0 && a.o === 'h' && !this.reserveDug.has(a.id) && !ordered.has(a.id) && v.time - (this.heldSince.get(a.id) ?? v.time) >= 20))).map((a) => a.id);
    for (const id of digIds) this.reserveDug.add(id);
    if (digIds.length) {
      const cx = reserve.reduce((a, u) => a + u.x, 0) / reserve.length, cy = reserve.reduce((a, u) => a + u.y, 0) / reserve.length;
      order(digIds, { type: 'entrench', x: cx, y: cy });
    }
    const holdIds = lost.filter((id) => !digIds.includes(id));
    if (holdIds.length) order(holdIds, { type: 'hold' });
    const heldCost = reserve.reduce((a, u) => a + costOf(u), 0);
    this.stagedCost = heldCost;

    // escalation: a long stretch without progress
    if (v.time - Math.max(this.lastProgressAt, this.firstLaunchAt, this.lastEscalateAt) >= ESCALATE_AFTER && v.time >= this.firstLaunchAt) {
      this.level++;
      this.lastEscalateAt = v.time;
    }

    const ground = sendable.filter((u) => u.move !== 'air' && u.role !== 'raider');
    const cheapest = ground.reduce((a, u) => Math.min(a, u.cost), Infinity);
    // while a wave is hurting the opponent, reinforcements follow in smaller groups (keep the pressure on)
    const pressing = this.waves.length > 0 && v.time - this.lastProgressAt < 60 && this.lastProgressAt >= this.waves[0].at;
    // phase 13: reinforcements follow in sizeable groups (feeding a push in dribbles just feeds the defence); a share stays home
    const rts = !!v.rts;
    const keepF = rts ? 1 / (1 - KEEP_HOME) : 1;
    const target = this.targetCost(v, 0, cheapest) * (pressing ? (rts ? 0.6 : 0.3) : 1);
    this.target = target;

    // opportunity: the opponent's visible army is much smaller than mine: go now (a win snowballs)
    let enemyCost = 0;
    for (const [d, n] of Object.entries(v.enemy.units)) enemyCost += (unitDef.get(d)?.cost ?? 0) * n;
    const mineCost = army.reduce((a, u) => a + (u.away ? 0 : costOf(u)), 0);
    const ahead = mineCost >= 1.1 * enemyCost + 300;
    // a push against an even defence just feeds it: the group grows until it clearly outweighs what I see (their army + the
    // towers on the best lane), at most MAX_GOAL x the base target; after a long stall it goes anyway
    const laneT = Math.min(...(v.lanes ?? [{ c: 0, t: 0 }]).map((l) => l.t ?? 0));
    const stalled = v.time - this.lastLaunchAt >= STALL_AFTER;
    const goal = (pressing || rts ? target : Math.min(MAX_GOAL * target, Math.max(target, OUTWEIGH * (enemyCost + 0.5 * laneT) + 200))) * keepF * (this.g && this.g.L > FWD_MIN_ROUTE ? HUGE_GOAL : 1);
    // units in production count towards the plan; plans that changed (money needed elsewhere, goal shrank) cancel the queued rest
    const pi = this.prodInfo(v, unitDef);
    let inProd = pi.cost;
    if (rts && v.rts?.prod) {
      const over = heldCost + inProd - (1.35 * goal + 300);
      const max = this.emergency ? 3 : over > 0 ? 3 : 0;
      if (max > 0 && !full()) {
        let o2 = this.emergency ? Infinity : over;
        const tail = pi.items.filter((i) => !i.head).sort((a, b) => b.index - a.index);
        for (const it of tail.slice(0, max)) {
          if (o2 <= 0) break;
          const c = unitDef.get(it.unit)?.cost ?? 0;
          cmds.push({ type: 'cancelProduction', side, index: it.index });
          o2 -= c; inProd -= c; pi.load.set(it.site, (pi.load.get(it.site) ?? 1) - 1);
          this.stats.cancels++;
        }
      }
    }

    // ---- launch: the reserve is worth the target (or I clearly outnumber what the opponent shows); never while defending
    const ready0 = reserve.filter((a) => (a.o !== 'm' && a.o !== 'a' || a.arr) && !ordered.has(a.id));
    // a share of each type stays home (the ones nearest to my HQ): the reserve that keeps an answer to a counter-attack
    const stay = new Set<number>();
    // phase 18c: after a quiet stretch (no threat for KEEP_QUIET s) only a thin guard stays home; the rest of the reserve is committed
    const keepHome = this.threat < 1 && v.time - this.threatAt >= KEEP_QUIET ? KEEP_HOME_QUIET : KEEP_HOME;
    if (rts && home) {
      const byDef = new Map<string, AiArmyUnit[]>();
      for (const a of ready0) { if (!byDef.has(a.def)) byDef.set(a.def, []); byDef.get(a.def)!.push(a); }
      for (const list of byDef.values()) {
        list.sort((a, b) => Math.hypot(a.x - home.x, a.y - home.y) - Math.hypot(b.x - home.x, b.y - home.y) || a.id - b.id);
        for (const a of list.slice(0, Math.floor(keepHome * list.length))) stay.add(a.id);
      }
    }
    const ready1 = ready0.filter((a) => !stay.has(a.id));
    const tMin = Math.min(...(v.lanes ?? []).map((l) => l.t ?? 0));
    const lane = (rts && v.alts ? v.lanes?.[this.routeIdx] : undefined) ?? [...(v.lanes ?? [])].sort((a, b) => this.laneScore(a, v.time, tMin) - this.laneScore(b, v.time, tMin))[0] ?? null;
    // phase 14c: on a route with a supply chain the wave marches in legs: gather and dig in at a staging point ahead of my last
    // depot, advance when the next depot stands; only the units whose fuel reaches the leg's end (staging point / opponent HQ) go
    const g = this.g;
    const legs = !!g && rts; // phase 16c: RTS worlds always stage on the route (lane waypoints would send the army round the depots, piecemeal)
    let sp: Wave['sp'];
    let final = false;
    if (legs) {
      final = g!.L - this.supply <= FINAL_REACH;
      const arc = final ? g!.L : this.stageArc(v, this.supply);
      const [x, y] = this.pointAt(arc);
      sp = { x, y, arc };
    }
    const host = legs ? this.waves.find((w) => w.sp && w.ids.size > 0) : undefined;
    // phase 19b: reinforcements go to the host group's line: their fuel is measured against THAT point (not a fresh staging point)
    const tgt = legs ? (host ? host.sp! : final ? foe! : sp!) : null;
    const ready = tgt ? ready1.filter((a) => this.fuelOk(a, unitDef.get(a.def), tgt.x, tgt.y)) : ready1;
    // phase 18c: reserve units whose tank is too low for the next leg (but above the truck / retreat threshold) are sent to refuel instead of idling
    // (before, half of a 50-unit reserve could stand at 50-70 % fuel for 1000 s: never "ready", so the army never left)
    const huge = !!g && g.L > FWD_MIN_ROUTE;
    if (tgt && huge) {
      const thirsty = ready1.filter((a) => !ready.includes(a) && !a.away && a.f !== undefined && this.resupOk(a.id, v.time) && !ordered.has(a.id));
      if (thirsty.length && order(thirsty.map((a) => a.id), { type: 'resupply' })) for (const a of thirsty) this.noteResup(a.id, v.time);
    }
    const readyCost = heldCost - ready1.filter((a) => !ready.includes(a)).reduce((a, u) => a + costOf(u), 0);
    if (DBG_ENV.AI_DBG) this.dbg = `res=${reserve.length} held=${heldCost.toFixed(0)} ready0=${ready0.length} stay=${stay.size} ready=${ready.length} readyCost=${readyCost.toFixed(0)} goal=${goal.toFixed(0)} thr=${threat ? 1 : 0} waves=${this.waves.map((w) => w.ids.size).join('/')} dry=${army.filter((a) => a.f === 0).length} seenAir=${this.seenAir.toFixed(1)} lost=${this.stats.lostSites} aaF=${this.stats.aaFwd} resup=${this.resupplies}`;
    if (!threat && !this.defending.size && ready.length >= 2 && (readyCost >= 0.9 * goal || (stalled && readyCost >= (huge ? 0.5 : 0.9) * target) || (ahead && heldCost >= Math.max(300, (rts ? 0.35 : 0.5) * target)) ||
      // phase 18c: a staged group stands at the front and a sizeable reserve idles at home: it follows (no waiting for a whole new wave)
      (rts && legs && ready.length >= 3 && readyCost >= Math.max(500, 0.3 * goal) && this.waves.some((w) => w.sp && w.ids.size > 0))) && !full() && foe) {
      const ids = ready.map((a) => a.id);
      const wps: [number, number][] = lane?.w && !legs ? [lane.w] : [];
      cmds.push({ type: 'orderUnits', side, ids, order: { type: 'matchSpeed' } });
      const wave: Wave = { ids: new Set(ids), n0: ids.length, lane, wps, wp: 0, at: v.time };
      if (host) {
        // reinforcements join the staged group (one army, one front) instead of starting a second wave
        order(ids, { type: 'move', x: Math.round(host.sp!.x), y: Math.round(host.sp!.y), attack: true });
        for (const id of ids) host.ids.add(id);
        host.n0 += ids.length;
        for (const id of ids) this.launched.add(id);
        this.markLaunch(v);
        wave.ids.clear();
      } else if (legs && !final) {
        order(ids, { type: 'move', x: sp!.x, y: sp!.y, attack: true });
        wave.sp = sp; wave.dug = false; wave.legAt = v.time;
      } else if (wps.length) order(ids, { type: 'move', x: wps[0][0], y: wps[0][1], attack: true });
      else order(ids, { type: 'resume' }); // the direct lane (or classic TD): the default assault march
      if (!host) {
        this.waves.push(wave);
        for (const id of ids) this.launched.add(id);
        this.markLaunch(v);
      }
    }

    // ---- waves on the march: the next waypoint once most of the wave is there; stragglers are sent after it;
    //      past the last waypoint (or on the direct lane) the default assault takes over (they path to the HQ, entrench units dig in)
    const formed = new Set<number>(this.opts.formations ? (v.forms?.list ?? []).flatMap((f) => f.ids) : []);
    for (const w of this.waves) {
      const mem0 = [...w.ids].map((id) => byId.get(id)).filter((a): a is NonNullable<typeof a> => !!a && !a.away && !this.defending.has(a.id));
      // phase 21b: tracked AA does not lead: it follows the centroid of the rest of the wave AA_BACK tiles toward home (it neither steers nor gates the wave)
      const mem = mem0.filter((a) => aaKind.get(a.def) !== 'trk');
      const escorts = mem0.filter((a) => aaKind.get(a.def) === 'trk');
      if (escorts.length) {
        const ref = mem.length ? mem : escorts;
        const cx = ref.reduce((t, a) => t + a.x, 0) / ref.length, cy = ref.reduce((t, a) => t + a.y, 0) / ref.length;
        const hx = home?.x ?? cx, hy = home?.y ?? cy, d = Math.hypot(hx - cx, hy - cy) || 1;
        const tx = Math.round(cx + ((hx - cx) / d) * Math.min(AA_BACK, d)), ty = Math.round(cy + ((hy - cy) / d) * Math.min(AA_BACK, d));
        const go = escorts.filter((a) => Math.hypot(a.x - tx, a.y - ty) > 3 && v.time - (this.aaAt.get(a.id) ?? -Infinity) >= 4);
        if (go.length && order(go.map((a) => a.id), { type: 'move', x: tx, y: ty, attack: false })) for (const a of go) this.aaAt.set(a.id, v.time);
      }
      if (!mem.length) continue;
      if (w.sp) { this.stageWave(v, w, mem, unitDef, cmds, order); continue; }
      if (w.wp >= w.wps.length) {
        // e.g. back from a resupply trip with an attack-move / hold order of its own: resume the march
        const idle = mem.filter((a) => (a.o === 'h' || ((a.o === 'a' || a.o === 'm') && a.arr)) && !formed.has(a.id));
        if (idle.length) order(idle.map((a) => a.id), { type: 'resume' });
        continue;
      }
      const at = (a: { x: number; y: number }, k: number) => Math.hypot(a.x - w.wps[k][0], a.y - w.wps[k][1]) <= WAYPOINT_REACH;
      const there = mem.filter((a) => (a.arr && (a.o === 'm' || a.o === 'a')) || at(a, w.wp));
      if (there.length >= 0.6 * mem.length) {
        w.wp++;
        if (w.wp >= w.wps.length) order(mem.map((a) => a.id), { type: 'resume' });
        else order(mem.map((a) => a.id), { type: 'move', x: w.wps[w.wp][0], y: w.wps[w.wp][1], attack: true });
        continue;
      }
      const stray = mem.filter((a) => ((a.o !== 'm' && a.o !== 'a') || a.arr) && !at(a, w.wp));
      if (stray.length) order(stray.map((a) => a.id), { type: 'move', x: w.wps[w.wp][0], y: w.wps[w.wp][1], attack: true });
    }

    this.strikeTargets(v, byId, unitDef, order);
    if (this.opts.formations && v.forms) this.formStep(v, cmds, full, unitDef, byId, aaKind);

    // ---- buying: keep staging the mix (bought with hold) until the reserve is worth the target
    const strike = [...ground].sort((a, b) => (this.strikeDps(v, b) * b.hp) / b.cost ** 2 - (this.strikeDps(v, a) * a.hp) / a.cost ** 2 || a.cost - b.cost)[0];
    if (!strike) return { spent: 0, bought: false };
    const fieldDps = (u: AiUnitInfo) => { let x = 0; for (const [ac, d] of Object.entries(u.dps)) if (!this.structClasses(v).has(ac) && !this.isAir(v, ac)) x += d; return x; };
    const airDps = (u: AiUnitInfo) => sum(u.dps, v.airArmor);
    // escorts keep up with the strikers (a column moves at its slowest member's speed)
    const escort = [...ground].filter((u) => u !== strike && (!strike || u.speed >= 0.75 * strike.speed))
      .sort((a, b) => (fieldDps(b) * b.hp) / b.cost ** 2 - (fieldDps(a) * a.hp) / a.cost ** 2 || a.cost - b.cost)[0] ?? strike;
    // phase 20c: mobile anti-air only once enemy air was seen, sized to the aircraft count (AA_PER_AIR per aircraft, at most AA_UNITS_MAX),
    // split between a tracked escort for the armour columns (spaa) and a foot one for infantry / depots (manpads): the cheap one no longer floods the army
    const airOf = (u: AiUnitInfo) => airDps(u) / u.cost;
    const aaCands = this.airSeen.size > 0 ? [...ground].filter((u) => airDps(u) > 0) : [];
    const aaTrk = aaCands.filter((u) => !v.rts || !u.foot).sort((a, b) => airOf(b) - airOf(a))[0];
    const aaFoot = !v.rts ? undefined : aaCands.filter((u) => !!u.foot).sort((a, b) => airOf(b) - airOf(a))[0];
    this.aaBuiltAt = this.aaBuiltAt.filter((t) => v.time - t < AA_BUDGET_WINDOW);
    // losses are replaced only within a rolling budget (the cap alone let ~37 AA units be built over a game as they died one by one)
    const aaWant = !v.rts ? Infinity : this.aaBuiltAt.length >= this.aaBudget() ? 0 : this.aaWanted();
    const aaIds = new Set([aaTrk?.id, aaFoot?.id].filter((x): x is string => !!x));
    let aaHave = army.filter((a) => aaIds.has(a.def)).length;
    for (const [d, c] of pi.byDef) if (aaIds.has(d)) aaHave += Math.round(c / (unitDef.get(d)?.cost ?? 1));
    this.stats.aaHave = Math.max(this.stats.aaHave ?? 0, aaHave);
    const unitCanDig = (u: AiUnitInfo) => !!u.ab?.includes('entrench');
    let spent = 0;
    let bought = false;
    const aaShare = aaHave < aaWant ? (this.airSeen.size > 3 ? 0.25 : 0.15) : 0; // phase 19b: more anti-air units while many aircraft are seen
    const nAA = [aaTrk, aaFoot].filter((u) => !!u).length;
    const fracs: [AiUnitInfo | undefined, number][] = aaShare > 0 && nAA > 0
      ? [[strike, 0.7 - aaShare], [escort, 0.3], ...[aaTrk, aaFoot].filter((u) => !!u).map((u): [AiUnitInfo | undefined, number] => [u, aaShare / nAA])]
      : [[strike, 0.65], [escort, 0.35]];
    const staged = new Map<string, number>();
    for (const a of reserve) staged.set(a.def, (staged.get(a.def) ?? 0) + costOf(a));
    for (const [d, c] of pi.byDef) staged.set(d, (staged.get(d) ?? 0) + c);
    let left = goal - heldCost - inProd;
    if (v.time < 30 || (this.emergency && v.rts?.prod)) return { spent, bought };
    for (let n = 0; n < 8 && left > 0 && !full(); n++) {
      // the unit type furthest behind its share of the mix goes first
      const pick = fracs.filter(([u]) => !!u && !(aaIds.has(u.id) && aaHave >= aaWant)).sort((a, b) => ((staged.get(a[0]!.id) ?? 0) / a[1]) - ((staged.get(b[0]!.id) ?? 0) / b[1]))[0]?.[0];
      if (!pick || budget - spent < pick.cost) break;
      const src = this.source(v, pick, pi.load);
      if (!src) { if (pick.needs && budget - spent >= pick.cost + 150) this.needSite = pick.needs; break; } // every launch site already has its queue: no overqueueing
      cmds.push({ type: 'spawnUnit', side, unitId: pick.id, ...src.ref, ...(!v.rts && unitCanDig(pick) || ('fromId' in src.ref && v.time - (this.rallied.get(src.ref.fromId) ?? Infinity) >= 1) ? {} : { hold: true }) });
      pi.load.set(src.site, (pi.load.get(src.site) ?? 0) + 1);
      spent += pick.cost;
      left -= pick.cost;
      if (aaIds.has(pick.id)) { aaHave++; this.stats.aaBuilt++; this.aaBuiltAt.push(v.time); }
      staged.set(pick.id, (staged.get(pick.id) ?? 0) + pick.cost);
      if (v.rts?.prod) {
        const c = this.pendingP.get(pick.id);
        this.pendingP.set(pick.id, { n: (c?.n ?? 0) + 1, until: Math.max(c?.until ?? 0, this.claimUntil(v, pick, pi.load.get(src.site)! - 1)) });
      } else this.pending.set(pick.id, (this.pending.get(pick.id) ?? 0) + 1);
      bought = true;
    }
    return { spent, bought };
  }



  // ------------------------------------------------------------------ phase 14c: route geometry, fuel, cover

  /** A plan that nobody started (no builder / escort came) is sold for the full refund: forward ones sooner, all at once when no wave is out. */
  private stalePlans(v: AiView, cmds: Command[], full: () => boolean, buildingInfo: Map<string, AiView['buildings'][number]>): void {
    const now = new Set<number>();
    const out = this.waves.some((w) => w.ids.size > 0);
    for (const s of v.mine.structures) {
      if (!s.plan) continue;
      now.add(s.id);
      if (!this.planSeen.has(s.id)) this.planSeen.set(s.id, v.time);
      const age = v.time - this.planSeen.get(s.id)!;
      const forward = !!v.hq && Math.hypot(v.hq.x - s.x, v.hq.y - s.y) > 25;
      // phase 18c: a field depot plan (the supply chain) lives 2x as long and survives the 45 s "no wave out" rule; a plan with a builder on the way is not stale
      const isDepot = buildingInfo.get(s.def)?.kind === 'depot';
      const walking = (v.mine.army ?? []).some((a) => a.at === s.id);
      if (walking) { this.planSeen.set(s.id, Math.max(this.planSeen.get(s.id)!, v.time - 30)); continue; }
      if ((age > (forward ? PLAN_STALE * (isDepot ? 2 : 1) : PLAN_STALE_HOME) || (forward && !out && !isDepot && age > 45)) && !full()) {
        cmds.push({ type: 'sell', side: v.side, entityId: s.id as EntityId });
        this.soldIds.add(s.id);
        this.noteLost(s.x, s.y, v.time, 0.35);
        this.stats.planCancels++;
        now.delete(s.id);
      }
    }
    for (const id of [...this.planSeen.keys()]) if (!now.has(id)) this.planSeen.delete(id);
  }

  /** Phase 21b: foot AA garrisons the (forward-most) finished depots, entrenched; the rest stay home. */
  private aaGarrison(
    v: AiView, units: AiArmyUnit[], order: (ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) => boolean, unitDef: Map<string, AiUnitInfo>,
  ): void {
    for (const id of [...this.aaPost.keys()]) if (!units.some((u) => u.id === id)) this.aaPost.delete(id);
    if (!units.length) return;
    const kind = new Map(v.buildings.map((b) => [b.id, b.kind]));
    const arcOf = (q: { x: number; y: number }) => (this.g ? this.project(q.x + 0.5, q.y + 0.5).arc : 0);
    const posts = v.mine.structures.filter((q) => !q.building && !q.plan && kind.get(q.def) === 'depot' && (!v.hq || Math.hypot(q.x - v.hq.x, q.y - v.hq.y) <= AA_POST_R))
      .sort((a, b) => arcOf(b) - arcOf(a) || a.id - b.id).slice(0, 3);
    const spot = (id: number): { x: number; y: number } | null => {
      if (!posts.length) return v.hq ? { x: v.hq.x, y: v.hq.y } : null;
      const q = posts[id % posts.length];
      return { x: q.x + 1, y: q.y + 1 };
    };
    for (const u of units) {
      const at = spot(u.id);
      if (!at) continue;
      const key = Math.round(at.x) * 1000 + Math.round(at.y);
      if (this.aaPost.get(u.id) === key && (u.o === 'e' || u.o === 'm')) continue; // already on its way / dug in
      if (v.time - (this.aaAt.get(u.id) ?? -Infinity) < 8) continue;
      const dig = !!unitDef.get(u.def)?.ab?.includes('entrench');
      if (order([u.id], dig ? { type: 'entrench', x: Math.round(at.x), y: Math.round(at.y) } : { type: 'move', x: Math.round(at.x), y: Math.round(at.y), attack: true })) {
        this.aaPost.set(u.id, key); this.aaAt.set(u.id, v.time);
      }
    }
  }

  /** Phase 21b: distinct enemy aircraft seen within AA_WINDOW s (by id; repeat sightings of the same plane count once). */
  private trackAir(v: AiView): number {
    const ids = v.enemy.airIds;
    if (ids) for (const id of ids) { this.airSeen.set(id, v.time); this.airSeenLong.set(id, v.time); }
    else if (v.enemy.air > 0) for (let i = 0; i < v.enemy.air; i++) { this.airSeen.set(-1 - i, v.time); this.airSeenLong.set(-1 - i, v.time); } // no ids (old view): by count
    for (const [id, t] of this.airSeenLong) if (v.time - t > AA_BUDGET_WINDOW) this.airSeenLong.delete(id);
    let n = 0;
    for (const [id, t] of this.airSeen) { if (v.time - t > AA_WINDOW) this.airSeen.delete(id); else n++; }
    return n;
  }

  /** phase 22c: AA purchases allowed per AA_BUDGET_WINDOW s: AA_PER_AIR per distinct aircraft seen in it, at least 2. */
  aaBudget(): number {
    return Math.max(2, Math.ceil(AA_PER_AIR * this.airSeenLong.size));
  }

  /** Mobile AA wanted (alive + queued): AA_PER_AIR per distinct aircraft seen recently, at most AA_UNITS_MAX; 0 when no air was seen for AA_WINDOW s. */
  aaWanted(): number {
    return this.airSeen.size ? Math.min(AA_UNITS_MAX, Math.ceil(AA_PER_AIR * this.airSeen.size)) : 0;
  }

  /** Diagnostics (phase 17d): route length, arc of my last supply point, the furthest staging arc of the waves, route index. */
  progress(): { L: number; supply: number; stage: number; waves: number; route: number } {
    if (DBG_ENV.AI_DBG) console.log(`    dbg ${this.dbg}`);
    if (DBG_ENV.AI_STATS) console.log(`    aistats aaBuilt=${this.stats.aaBuilt} aaHave=${this.stats.aaHave} ferryTrips=${this.stats.ferryTrips} ferries=${this.stats.ferries} ferryFails=${this.stats.ferryFails}`);
    return { L: this.g?.L ?? 0, supply: this.supply, stage: Math.max(0, ...this.waves.filter((w) => w.sp && w.ids.size).map((w) => w.sp!.arc)), waves: this.waves.filter((w) => w.ids.size).length, route: this.routeIdx };
  }

  private geoOf(v: AiView): Geo | null {
    const route = v.alts?.[this.routeIdx]?.route ?? v.route;
    if (!v.hq || !v.enemyHq || !route?.length) return null;
    const pts: [number, number][] = [[v.hq.x, v.hq.y], ...route, [v.enemyHq.x, v.enemyHq.y]];
    const arcs = [0];
    for (let i = 1; i < pts.length; i++) arcs.push(arcs[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    return { pts, arcs, L: arcs[arcs.length - 1] };
  }

  /** Nearest point of the route polyline: its arc and distance. */
  private project(x: number, y: number): { arc: number; d: number } {
    const g = this.g;
    if (!g) return { arc: 0, d: Infinity };
    let best = { arc: 0, d: Infinity };
    for (let i = 1; i < g.pts.length; i++) {
      const [ax, ay] = g.pts[i - 1], [bx, by] = g.pts[i];
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
      if (d < best.d) best = { arc: g.arcs[i - 1] + t * Math.sqrt(len2), d };
    }
    return best;
  }

  private pointAt(arc: number): [number, number] {
    const g = this.g!;
    const a = Math.max(0, Math.min(g.L, arc));
    let i = 1;
    while (i < g.arcs.length - 1 && g.arcs[i] < a) i++;
    const span = g.arcs[i] - g.arcs[i - 1];
    const t = span > 0 ? (a - g.arcs[i - 1]) / span : 0;
    return [g.pts[i - 1][0] + t * (g.pts[i][0] - g.pts[i - 1][0]), g.pts[i - 1][1] + t * (g.pts[i][1] - g.pts[i - 1][1])];
  }

  /** Enough fuel to drive to (x, y) (straight line x margin) and still keep the retreat reserve? Units without a tank always pass. */
  private fuelOk(a: AiArmyUnit, info: AiUnitInfo | undefined, x: number, y: number): boolean {
    if (a.f === undefined || !info?.fuel) return true;
    let d = Math.hypot(a.x - x, a.y - y);
    // phase 19b: on a route map the way is the road, not the straight line (the old estimate stranded groups on winding legs)
    if (this.g) { const pa = this.project(a.x, a.y), pt = this.project(x, y); d = Math.max(d, Math.abs(pt.arc - pa.arc) + pa.d); }
    const need = d * (info.fu ?? 1) * FUEL_MARGIN + 0.3 * info.fuel;
    return a.f >= Math.min(need, FUEL_CAP * info.fuel) || a.f >= info.fuel - 1;
  }

  /** phase 19b: remember a lost depot / plan spot (n = weight: a destroyed one counts 1, a sold stale plan less) */
  private noteLost(x: number, y: number, time: number, n: number): void {
    const l = this.lostSpots.find((q) => Math.hypot(q.x - x, q.y - y) <= 4);
    if (l) { l.n += n; l.at = time; } else this.lostSpots.push({ x, y, at: time, n });
  }

  /** phase 19b: the spot (x, y) is within LOST_R of a place where a depot / plan was lost lately */
  private lostNear(x: number, y: number, time: number): boolean {
    return this.lostSpots.some((l) => time - l.at < LOST_TTL * Math.min(3, l.n) && Math.hypot(l.x - x, l.y - y) <= LOST_R);
  }

  /** phase 19b: my depots / plans / forward structures that vanished without my selling them were destroyed: their spot is avoided for a while */
  private trackSites(v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>): void {
    const now = new Map<number, { x: number; y: number; kind: string; plan: boolean }>();
    for (const s of v.mine.structures) {
      const kind = buildingInfo.get(s.def)?.kind ?? 'tower';
      if (kind === 'depot' || s.plan || s.building) now.set(s.id, { x: s.x, y: s.y, kind, plan: !!s.plan });
    }
    for (const [id, o] of this.mySites) {
      if (now.has(id) || this.soldIds.has(id) || o.kind !== 'depot') continue;
      this.noteLost(o.x, o.y, v.time, 1);
      this.stats.lostSites++;
    }
    for (const [id, o] of now) this.mySites.set(id, o);
    for (const id of [...this.mySites.keys()]) if (!now.has(id)) this.mySites.delete(id);
    if (this.soldIds.size > 200) this.soldIds.clear();
    this.lostSpots = this.lostSpots.filter((l) => v.time - l.at < 3 * LOST_TTL);
  }

  /** phase 19b: opponent towers / groups seen lately (the view shows only the visible ones, a depot spot must stay clear of what was seen) */
  private noteFoes(v: AiView): void {
    for (const [tx, ty, r] of v.enemy.tpos ?? []) this.foeTowers.set(`${tx},${ty}`, { x: tx, y: ty, r, at: v.time });
    for (const [k, t] of this.foeTowers) if (v.time - t.at > FOE_MEM) this.foeTowers.delete(k);
    this.foeStands = this.foeStands.filter((q) => v.time - q.at < 150);
    for (const g of v.enemy.groups) if (!g.air && g.n >= 3 && !g.near) this.foeStands.push({ x: g.x, y: g.y, n: g.n, at: v.time });
    if (this.foeStands.length > 60) this.foeStands.splice(0, this.foeStands.length - 60);
  }

  /** phase 19b: a field depot / forward base spot: outside remembered towers' reach and standing groups, not where one was lost lately */
  private depotSafe(x: number, y: number, time: number): boolean {
    for (const t of this.foeTowers.values()) if (Math.hypot(t.x - x, t.y - y) <= t.r + DEPOT_FOE_PAD) return false;
    for (const q of this.foeStands) if (Math.hypot(q.x - x, q.y - y) <= DEPOT_FOE_R) return false;
    return !this.lostNear(x, y, time);
  }

  private resupOk(id: number, time: number): boolean {
    const n = this.resupN.get(id) ?? 0;
    return time - (this.resupplied.get(id) ?? -Infinity) >= RESUPPLY_COOLDOWN * Math.min(RESUP_MAX_BACKOFF, 2 ** n);
  }

  private noteResup(id: number, time: number): void {
    const last = this.resupplied.get(id);
    this.resupN.set(id, last !== undefined && time - last < 4 * RESUPPLY_COOLDOWN ? (this.resupN.get(id) ?? 0) + 1 : 0);
    this.resupplied.set(id, time);
  }

  /** My finished depots / factories on the route: the arc of the furthest one (the HQ = 0). */
  private supplyArc(v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>): number {
    let best = 0;
    for (const s of v.mine.structures) {
      if (s.building || s.plan) continue;
      const k = buildingInfo.get(s.def)?.kind;
      if (k !== 'depot' && k !== 'factory') continue;
      const p = this.project(s.x + 0.5, s.y + 0.5);
      if (p.d <= 18) best = Math.max(best, p.arc);
    }
    return best;
  }

  /**
   * The next staging arc past my last supply point (phase 16c): a route point (a field depot can stand there) out of reach of every
   * visible opponent tower / battery (+ STAGE_PAD), as far ahead as STAGE_AHEAD allows; no such point = no advance (sup + 6).
   */
  private stageArc(v: AiView, sup: number, beyond = this.beyond): number {
    const g = this.g!;
    // the first leg stops short of the middle (the opponent's own staging group digs in around it); later legs follow my depots
    // (phase 16c: never past the middle minus STAGE_GAP: the opponent's own staging group, on a mirrored map, stands as far from its side)
    const goal = Math.min(sup + STAGE_AHEAD, g.L - 30, beyond ? Infinity : 0.5 * g.L - STAGE_GAP);
    const tp = v.enemy.tpos ?? [];
    let best = -1;
    for (let k = 1; k < g.arcs.length - 1; k++) {
      const arc = g.arcs[k];
      if (arc <= sup + 6 || arc > goal + 6) continue;
      const [x, y] = g.pts[k];
      if (tp.some(([tx, ty, r]) => Math.hypot(tx - x, ty - y) <= r + STAGE_PAD)) continue;
      best = arc;
    }
    return best > 0 ? best : Math.max(Math.min(sup + 6, goal), 0.2 * g.L);
  }

  /** At least COVER_N of my combat units close by (or the site is in my own back yard): a forward site is escorted. */
  private covered(v: AiView, x: number, y: number): boolean {
    if (v.hq && Math.hypot(v.hq.x - x, v.hq.y - y) <= 25) return true;
    let n = 0;
    for (const a of v.mine.army ?? []) if (!this.builders.has(a.id) && !a.away && !a.bld && Math.hypot(a.x - x, a.y - y) <= COVER_R) n++;
    return n >= COVER_N;
  }

  /** The furthest arc my staged groups hold (a site beyond it is in front of my troops); before any wave, a bit past my own half. */
  private frontArc(): number {
    const g = this.g;
    if (!g) return Infinity;
    let f = 0.35 * g.L;
    for (const w of this.waves) if (w.sp && w.ids.size) f = Math.max(f, w.sp.arc);
    return f;
  }

  // ------------------------------------------------------------------ phase 13: crews, field depots, nests, ambush, production

  /** Units in production (rules.production): per item index / unit / site / seconds left / is the one being made; per site load; cost. */
  private prodInfo(v: AiView, unitDef: Map<string, AiUnitInfo>) {
    const items = (v.production ?? []).map((p, index) => {
      const [unit, rest = ''] = p.split('@');
      const [site, left] = rest.split(':');
      return { index, unit, site, left: Number(left) || 0, head: false };
    });
    const seen = new Set<string>();
    const load = new Map<string, number>();
    let cost = 0;
    const byDef = new Map<string, number>();
    for (const it of items) {
      it.head = !seen.has(it.site);
      seen.add(it.site);
      load.set(it.site, (load.get(it.site) ?? 0) + 1);
      const c = unitDef.get(it.unit)?.cost ?? 0;
      cost += c;
      byDef.set(it.unit, (byDef.get(it.unit) ?? 0) + c);
    }
    return { items, load, cost, byDef };
  }

  /** Where to launch `u`: the least loaded of its sites (with timed production a site holds at most SITE_QUEUE); null = every site is busy. */
  private source(v: AiView, u: AiUnitInfo, load: Map<string, number>): { ref: { fromId: number } | { spawnId: string }; site: string } | null {
    const timed = !!v.rts?.prod;
    const from = u.needs ? v.launch[u.needs] : undefined;
    if (u.needs && !from?.length) return null;
    if (!timed) {
      if (from) { const id = from[this.launchIdx++ % from.length]; return { ref: { fromId: id }, site: String(id) }; }
      const sp = v.spawns[this.spawnIdx++ % v.spawns.length];
      return sp === undefined ? null : { ref: { spawnId: sp }, site: sp };
    }
    const opts = from ? from.map((id) => ({ ref: { fromId: id }, site: String(id) })) : v.spawns.map((sp) => ({ ref: { spawnId: sp }, site: sp }));
    let best: (typeof opts)[number] | undefined;
    for (const o of opts) if (!best || (load.get(o.site) ?? 0) < (load.get(best.site) ?? 0)) best = o;
    const st = from ? v.mine.structures.find((q) => String(q.id) === best?.site) : undefined;
    const slots = (st && v.buildings.find((b) => b.id === st.def)?.sl) || 1; // phase 17d: productionSlots
    return best && (load.get(best.site) ?? 0) < SITE_QUEUE + slots - 1 ? best : null;
  }

  private claimUntil(v: AiView, u: AiUnitInfo, load: number): number {
    return v.time + (v.rts?.prod ? (u.pt ?? 0) * (load + 1) : 0) + CLAIM_TTL;
  }

  /** Cancels up to `max` queued (not yet started) units, the latest first; returns their cost. */
  private cancelQueued(v: AiView, cmds: Command[], items: { index: number; head: boolean; unit: string }[], unitDef: Map<string, AiUnitInfo>, max: number, goneCost: (c: number) => void): void {
    const tail = items.filter((i) => !i.head).sort((a, b) => b.index - a.index).slice(0, max);
    for (const it of tail) {
      cmds.push({ type: 'cancelProduction', side: v.side, index: it.index });
      goneCost(unitDef.get(it.unit)?.cost ?? 0);
      this.stats.cancels++;
    }
  }

  /** Remembers where opponent supply units were seen (cells, decaying): hunting and ambush grounds. */
  private noteTrucks(v: AiView): void {
    for (const h of this.heat) { h.n *= 0.5 ** ((v.time - h.at) / 150); h.at = v.time; }
    const hq = v.enemyHq;
    const near = (x: number, y: number) => (hq && Math.hypot(hq.x - x, hq.y - y) < 14) || (v.enemy.bldgs ?? []).some((b) => Math.hypot(b.x - x, b.y - y) < 6);
    const touched = new Set<(typeof this.heat)[number]>();
    for (const [, x, y] of v.enemy.trucks ?? []) {
      if (near(x, y)) continue;
      const h = this.heat.find((q) => Math.hypot(q.x - x, q.y - y) <= HEAT_CELL);
      if (h) {
        if (touched.has(h)) continue;
        h.x = (h.x * h.n + x) / (h.n + 1); h.y = (h.y * h.n + y) / (h.n + 1); h.n += 1;
        touched.add(h);
      } else { const e = { x, y, n: 1, at: v.time }; this.heat.push(e); touched.add(e); }
    }
    this.heat = this.heat.filter((h) => h.n >= 0.3).sort((a, b) => b.n - a.n).slice(0, 8);
  }

  // ------------------------------------------------------------------ phase 20c: builders by truck

  /** A spot to drop the builders: on the route a few tiles home-side of the plan, outside known threats; null = none found. */
  private dropSpot(v: AiView, site: { x: number; y: number }, safe: (x: number, y: number, pad: number) => boolean): [number, number] | null {
    if (!this.g) return null;
    const arc = this.project(site.x + 0.5, site.y + 0.5).arc;
    for (const k of [3, 8, 14, 22, 32]) {
      const [x, y] = this.pointAt(arc - k).map(Math.round) as [number, number];
      if (safe(x, y, 4) && this.depotSafe(x, y, v.time)) return [x, y];
    }
    return null;
  }

  private ferryEnd(fail: boolean, time: number): void {
    if (fail) { this.stats.ferryFails++; this.ferryNext = time + FERRY_COOL; }
    this.ferry = null;
  }

  /** Advances the trip (board -> drive -> drop); returns the builder ids it holds (kept out of the pool meanwhile). */
  private ferryTick(v: AiView, cmds: Command[], full: () => boolean, safe: (x: number, y: number, pad: number) => boolean): Set<number> {
    const f = this.ferry;
    const held = new Set<number>();
    if (!f) return held;
    const side = v.side;
    const t = v.mine.trucks?.find((q) => q.id === f.truck);
    const aboard = new Set(v.mine.aboard ?? []);
    const walking = new Map((v.mine.army ?? []).map((a) => [a.id, a]));
    const alive = f.ids.filter((id) => aboard.has(id) || walking.has(id));
    const site = v.mine.structures.find((q) => q.id === f.site);
    for (const id of alive) held.add(id);
    // release: hold on the spot (also ends the boarding walk); the truck returns to logistics by itself once empty
    const release = (fail: boolean) => {
      const foot = alive.filter((id) => walking.has(id));
      if (foot.length && !full()) cmds.push({ type: 'orderUnits', side, ids: foot, order: { type: 'hold' } });
      if (t && t.riders.length && !full()) cmds.push({ type: 'disembark', side, transportId: t.id as EntityId });
      for (const id of foot) held.delete(id);
      this.ferryEnd(fail, v.time);
    };
    if (!t || !alive.length) { release(true); return new Set(); }
    const riders = alive.filter((id) => t.riders.includes(id));
    if (f.phase === 'board') {
      if (!t.res && v.time - f.since > 4) { release(true); return new Set(); } // the embark was refused
      const foot = alive.filter((id) => walking.has(id));
      if (riders.length === alive.length || (riders.length > 0 && v.time - f.since > FERRY_BOARD)) {
        f.phase = 'drive'; f.phaseAt = v.time; f.orderAt = -Infinity;
        for (const id of foot) held.delete(id);
        if (foot.length && !full()) cmds.push({ type: 'orderUnits', side, ids: foot, order: { type: 'hold' } });
      } else if (v.time - f.since > FERRY_BOARD) { release(true); return new Set(); }
      else if (t.res && v.time - f.orderAt >= 4 && foot.length && !full()) {
        const cx = Math.round(foot.reduce((a, id) => a + walking.get(id)!.x, 0) / foot.length), cy = Math.round(foot.reduce((a, id) => a + walking.get(id)!.y, 0) / foot.length);
        if (Math.hypot(t.x - cx, t.y - cy) > 2) cmds.push({ type: 'orderUnits', side, ids: [t.id as EntityId], order: { type: 'move', x: cx, y: cy, attack: false } });
        f.orderAt = v.time;
      }
      return held;
    }
    if (f.phase === 'drive') {
      const here = Math.hypot(t.x - f.dest[0], t.y - f.dest[1]);
      const drop = here <= 3 || !site || v.time - f.phaseAt > FERRY_DRIVE || !safe(t.x, t.y, 0);
      if (drop) {
        if (!full()) cmds.push({ type: 'disembark', side, transportId: t.id as EntityId });
        f.phase = 'drop'; f.phaseAt = v.time;
      } else if (v.time - f.orderAt >= 6 && !full()) {
        cmds.push({ type: 'orderUnits', side, ids: [t.id as EntityId], order: { type: 'move', x: f.dest[0], y: f.dest[1], attack: false } });
        f.orderAt = v.time;
      }
      return held;
    }
    // drop: done once nobody rides any more (the builders stand around the truck: the pool takes them from the next think)
    if (!t.riders.length) { if (riders.length || alive.some((id) => walking.has(id))) this.stats.ferries++; this.ferryEnd(false, v.time); return new Set(); }
    if (v.time - f.phaseAt >= 8 && !full()) { cmds.push({ type: 'disembark', side, transportId: t.id as EntityId }); f.phaseAt = v.time; }
    if (v.time - f.since > 900) { this.ferryEnd(true, v.time); return new Set(); }
    return held;
  }

  /** Starts a trip for `take` (free builders far from plan `s`): a free, empty truck, enough others left in logistics. */
  private ferryStart(v: AiView, s: { id: number; x: number; y: number }, take: { id: number; x: number; y: number }[], cmds: Command[], safe: (x: number, y: number, pad: number) => boolean): boolean {
    const trucks = v.mine.trucks;
    if (this.ferry || !trucks || !this.g || this.g.L <= FERRY_ROUTE || v.time < this.ferryNext || !take.length) return false;
    if (trucks.filter((q) => !q.res).length < FERRY_KEEP + 1) return false;
    const cx = take.reduce((a, b) => a + b.x, 0) / take.length, cy = take.reduce((a, b) => a + b.y, 0) / take.length;
    const attached = new Set((v.logi?.trucks ?? []).filter((q) => q.a).map((q) => q.id)); // phase 23c: a truck following a group is not a ferry
    const t = trucks.filter((q) => q.idle && !q.res && !q.riders.length && !attached.has(q.id) && Math.hypot(q.x - cx, q.y - cy) <= FERRY_TRUCK_R)
      .sort((a, b) => a.cargo - b.cargo || Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy) || a.id - b.id)[0];
    if (!t) return false;
    const dest = this.dropSpot(v, s, safe);
    if (!dest) return false;
    const ids = take.slice(0, t.seats).map((b) => b.id);
    cmds.push({ type: 'embark', side: v.side, unitIds: ids as EntityId[], transportId: t.id as EntityId });
    this.ferry = { truck: t.id, ids, site: s.id, phase: 'board', since: v.time, phaseAt: v.time, orderAt: v.time, dest };
    return true;
  }

  /** Builder pool, construct orders, a forward field depot behind the advancing army, an ambush nest on the opponent's supply route. */
  private rtsStep(
    v: AiView, cmds: Command[], full: () => boolean, spend: (c: number, keep?: number) => boolean,
    buildingInfo: Map<string, AiView['buildings'][number]>, towerInfo: Map<string, AiTowerInfo>, usedSpots: Set<string>,
    siteCap: () => boolean, depotCap: () => boolean, bump: () => void,
  ): void {
    const side = v.side;
    const army = v.mine.army ?? [];
    this.claim(v, this.pendingB, this.builders, army);
    this.noteFoes(v);
    this.trackSites(v, buildingInfo);
    const alive = new Set(army.map((a) => a.id));
    // a builder that became a guard (guardAfter) is a garrison now, not a pool member
    for (const a of army) if (a.o === 'g') this.builders.delete(a.id);
    for (const id of v.mine.aboard ?? []) alive.add(id); // phase 20c: riders are not in `army`
    for (const id of this.builders) if (!alive.has(id)) this.builders.delete(id);
    if (!v.rts?.crews) return;
    const hq = v.hq;
    const foeGroups = v.enemy.groups.filter((g) => !g.air && g.n >= 2);
    const tp = v.enemy.tpos ?? [];
    const safe = (x: number, y: number, pad: number) => !foeGroups.some((g) => Math.hypot(g.x - x, g.y - y) <= FIRE_ZONE + 2) && !tp.some(([tx, ty, r]) => Math.hypot(tx - x, ty - y) <= r + pad);
    const crewOf = (id: string) => buildingInfo.get(id)?.crew ?? towerInfo.get(id)?.crew ?? 2;

    // idle builders go to the sites that lack a crew (nearest first), sites ordered by distance to my HQ
    const pool = army.filter((a) => this.builders.has(a.id));
    const free = pool.filter((a) => !a.at && !a.away && (a.o === undefined || a.o === 'h'));
    // phase 18c: a plan that waits for a builder is a site too (recruitRadius: far builders are not recruited by the game, I send them)
    const sites = v.mine.structures.filter((s) => (s.building && s.crew) || s.plan?.includes('builder')).map((s) => {
      const walking = army.filter((a) => a.at === s.id).length;
      if (!s.crew) return { s, need: crewOf(s.def) - walking };
      const [n, c] = s.crew.split('/').map(Number);
      return { s, need: c - Math.max(n, walking) };
    }).filter((x) => x.need > 0 && this.covered(v, x.s.x, x.s.y)).sort((a, b) => Number(buildingInfo.get(b.s.def)?.kind === 'depot') - Number(buildingInfo.get(a.s.def)?.kind === 'depot') || (hq ? Math.hypot(a.s.x - hq.x, a.s.y - hq.y) - Math.hypot(b.s.x - hq.x, b.s.y - hq.y) : 0) || a.s.id - b.s.id);
    let deficit = 0;
    // phase 20c: builders on a truck trip are not free (their pool spot stays theirs)
    const held = this.ferryTick(v, cmds, full, safe);
    for (let i = free.length - 1; i >= 0; i--) if (held.has(free[i].id)) free.splice(i, 1);
    for (const { s, need } of sites) {
      free.sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y) || a.id - b.id);
      const take = free.splice(0, need);
      if (take.length && !this.ferry && !full() && Math.hypot(take[0].x - s.x, take[0].y - s.y) > FERRY_DIST && this.ferryStart(v, s, take, cmds, safe)) {
        this.stats.ferryTrips++;
        deficit += need - take.length;
        continue;
      }
      if (take.length && !full()) {
        cmds.push({ type: 'orderUnits', side, ids: take.map((a) => a.id), order: { type: 'construct', siteId: s.id } });
        this.stats.constructs += take.length;
      } else deficit += take.length;
      deficit += need - take.length;
    }

    let crewNew = 0;
    // ---- forward field depot behind the army (needs a crew at hand)
    const dep = this.forwardDepot(v, army, buildingInfo, safe);
    if (dep && !full() && depotCap()) {
      const b = buildingInfo.get(dep.def)!;
      if (free.length >= crewOf(dep.def)) {
        if (spend(b.cost)) {
          cmds.push({ type: 'build', side, defId: dep.def, x: dep.x, y: dep.y });
          usedSpots.add(`${dep.x},${dep.y}`);
          bump();
          this.lastDepotAt = v.time;
          this.stats.depots++;
        }
      } else crewNew = Math.max(crewNew, crewOf(dep.def));
    }
    // ---- ambush nest (camouflaged tower) near a place where opponent supply units keep passing
    const nest = v.spots.nest?.[0];
    const nestDef = nest && towerInfo.get(nest.def);
    const enemyHq = v.enemyHq;
    if (nest && nestDef && !full() && siteCap() && v.time >= 180 && v.time - this.lastNestAt >= 90 && this.stats.nests < 3 && v.money >= RICH + 150) {
      const have = v.mine.structures.filter((s) => s.def === nest.def);
      const hot = this.heat.find((h) => h.n >= 4 && !(enemyHq && Math.hypot(enemyHq.x - h.x, enemyHq.y - h.y) < 14));
      // phase 14c: only behind my own front and escorted
      const behind = (x: number, y: number) => !this.g || (this.project(x, y).arc <= this.frontArc() && this.covered(v, x, y));
      const spot = hot && nest.at.filter(([x, y]) => !usedSpots.has(`${x},${y}`) && Math.hypot(x - hot.x, y - hot.y) <= 14 && safe(x, y, 2) && behind(x, y))
        .sort((a, b) => Math.hypot(a[0] - hot.x, a[1] - hot.y) - Math.hypot(b[0] - hot.x, b[1] - hot.y) || a[2] - b[2])[0];
      if (spot && have.length < 2 && !have.some((s) => s.building)) {
        if (free.length >= crewOf(nest.def)) {
          if (spend(nestDef.cost)) {
            cmds.push({ type: 'build', side, defId: nest.def, x: spot[0], y: spot[1] });
            usedSpots.add(`${spot[0]},${spot[1]}`);
            bump();
            this.lastNestAt = v.time;
            this.stats.nests++;
          }
        } else crewNew = Math.max(crewNew, crewOf(nest.def));
      }
    }

    // ---- phase 19b: opponent aircraft seen: flak next to my forward depots / factories / barracks (not only at the HQ), one site at a time
    if (this.seenAir > 0.5 && hq && !full() && siteCap() && v.time >= 120) {
      const airSet = new Set(v.airArmor);
      const flak = v.towers.filter((t) => !t.camo && sum(t.dps, airSet) > 0).sort((a, b) => sum(b.dps, airSet) / b.cost - sum(a.dps, airSet) / a.cost)[0];
      const aaTowers = v.mine.structures.filter((q) => { const t = towerInfo.get(q.def); return !!t && sum(t.dps, airSet) > 0; });
      const fwdAA = aaTowers.filter((q) => Math.hypot(q.x - hq.x, q.y - hq.y) > 25).length;
      if (flak && fwdAA < AA_FWD_MAX && !v.mine.structures.some((q) => (q.building || q.plan) && towerInfo.has(q.def) && aaTowers.includes(q)) && v.money >= flak.cost + RESERVE + 40) {
        const sites = v.mine.structures.filter((q) => !q.building && !q.plan && ['depot', 'factory', 'barracks'].includes(buildingInfo.get(q.def)?.kind ?? '') &&
          Math.hypot(q.x - hq.x, q.y - hq.y) > 25 && !aaTowers.some((t) => Math.hypot(t.x - q.x, t.y - q.y) <= AA_FWD_R));
        // the furthest-forward site first (it is the one the aircraft reach first)
        const arcOf = (q: { x: number; y: number }) => (this.g ? this.project(q.x + 0.5, q.y + 0.5).arc : 0);
        sites.sort((a, b) => arcOf(b) - arcOf(a) || a.id - b.id);
        const cand = [...(v.spots.field ?? []).flatMap((f) => f.at), ...(v.spots.nest ?? []).flatMap((f) => f.at)];
        for (const site of sites) {
          const spot = cand.filter(([x, y]) => !usedSpots.has(`${x},${y}`) && Math.hypot(x - site.x, y - site.y) <= AA_FWD_R - 4 && Math.hypot(x - site.x, y - site.y) >= 2 && safe(x, y, 4))
            .sort((a, b) => Math.hypot(a[0] - site.x, a[1] - site.y) - Math.hypot(b[0] - site.x, b[1] - site.y))[0];
          if (!spot) continue;
          if (free.length >= crewOf(flak.id)) {
            if (spend(flak.cost)) {
              cmds.push({ type: 'build', side, defId: flak.id, x: spot[0], y: spot[1] });
              usedSpots.add(`${spot[0]},${spot[1]}`);
              bump();
              this.stats.aaFwd++;
            }
          } else crewNew = Math.max(crewNew, crewOf(flak.id));
          break;
        }
      }
    }

    // ---- phase 18c: forward base on a huge map: once a field depot stands well out on the route, a barracks, a fuel factory and an ammo
    // factory follow next to it (units made at the front, fuel / shells without the long haul); one site at a time
    const fwd = v.spots.fwd, g18 = this.g;
    if (fwd && g18 && g18.L > FWD_MIN_ROUTE && this.supply >= FWD_FROM * g18.L && v.time >= 240 && !full() && siteCap() && !v.mine.structures.some((q) => (q.building || q.plan) && FWD_KINDS.has(buildingInfo.get(q.def)?.kind ?? ''))) {
      const isFwd = (q: { x: number; y: number }) => !!hq && Math.hypot(q.x - hq.x, q.y - hq.y) > 40 && Math.abs(this.project(q.x + 0.5, q.y + 0.5).arc - this.supply) <= FWD_BAND;
      const have = (def: string) => v.mine.structures.some((q) => q.def === def && isFwd(q));
      const want = fwd.find((f) => !have(f.def));
      const b = want && buildingInfo.get(want.def);
      if (want && b && v.money >= b.cost + 60) {
        const spot = want.at.filter(([x, y, k]) => { const arc = g18.arcs[k + 1] ?? 0; return arc <= this.supply + 4 && arc >= this.supply - FWD_BAND && !usedSpots.has(`${x},${y}`) && safe(x, y, 6) && this.depotSafe(x, y, v.time) && this.covered(v, x, y); })
          .sort((a, b2) => b2[2] - a[2])[0];
        if (spot) {
          if (free.length >= crewOf(want.def)) {
            if (spend(b.cost, RESERVE + 20)) {
              cmds.push({ type: 'build', side, defId: want.def, x: spot[0], y: spot[1] });
              usedSpots.add(`${spot[0]},${spot[1]}`);
              bump();
              this.stats.fwdBases++;
            }
          } else crewNew = Math.max(crewNew, crewOf(want.def));
        }
      }
    }

    // ---- builder pool: always a couple at hand; more for sites that lack a crew
    const bDef = v.units.filter((u) => u.ab?.includes('build') && launchable(v, u)).sort((a, b) => a.cost - b.cost || (a.id < b.id ? -1 : 1))[0];
    if (!bDef || v.time < 2) return;
    let coming = 0;
    for (const c of this.pendingB.values()) coming += c.n;
    const want = Math.max(2, deficit + crewNew);
    let buy = Math.min(want - free.length - coming, POOL_MAX - pool.length - (v.mine.aboard?.length ?? 0) - coming, 3);
    const unitDef = new Map(v.units.map((u) => [u.id, u]));
    const pi = this.prodInfo(v, unitDef);
    while (buy-- > 0 && !full()) {
      const src = this.source(v, bDef, pi.load);
      if (!src || !spend(bDef.cost)) break;
      cmds.push({ type: 'spawnUnit', side, unitId: bDef.id, ...src.ref, hold: true });
      pi.load.set(src.site, (pi.load.get(src.site) ?? 0) + 1);
      const c = this.pendingB.get(bDef.id);
      const until = this.claimUntil(v, bDef, pi.load.get(src.site)! - 1);
      this.pendingB.set(bDef.id, { n: (c?.n ?? 0) + 1, until: Math.max(c?.until ?? 0, until) });
      this.stats.builders++;
    }
  }

  // ------------------------------------------------------------------ phase 23c: supply tools

  /** My finished storages (factories, depots) with their route projection and kind. */
  private storages(v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>) {
    return v.mine.structures.filter((s) => !s.building && !s.plan && ['depot', 'factory'].includes(buildingInfo.get(s.def)?.kind ?? ''))
      .map((s) => ({ s, k: buildingInfo.get(s.def)!.kind, p: this.project(s.x + 0.5, s.y + 0.5) }));
  }

  /** A factory in my back yard (within 30 tiles of my HQ) counts as the start of the route (arc ~0) even off the route line. */
  private rearFactory(v: AiView, o: { s: { x: number; y: number }; k: string }): boolean {
    return o.k === 'factory' && !!v.hq && Math.hypot(o.s.x + 0.5 - v.hq.x, o.s.y + 0.5 - v.hq.y) <= 30;
  }

  /** A link / priority command not sent with the same key lately (silent rejections are not repeated every think). */
  private toolFresh(key: string, time: number): boolean {
    const at = this.toolSent.get(key);
    if (at !== undefined && time - at < TOOL_RESEND) return false;
    this.toolSent.set(key, time);
    if (this.toolSent.size > 400) for (const [k, t] of this.toolSent) if (time - t >= TOOL_RESEND) this.toolSent.delete(k);
    return true;
  }

  /**
   * Heavy trucks (bulkOnly, roadOnly): on a long route, once a depot within HEAVY_ROAD of a road stands HEAVY_FROM+ tiles along
   * it, 1 + one per HEAVY_PER tiles more (up to HEAVY_MAX), bought at a rear factory next to a road.
   */
  private buyHeavy(v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>, cmds: Command[], spend: (c: number) => boolean): void {
    const hv = v.logi?.heavy, g = this.g;
    if (!hv || this.opts.noSupplyTools || !g || g.L <= HEAVY_ROUTE || v.time - this.lastHeavyAt < HEAVY_GAP) return;
    const st = this.storages(v, buildingInfo).filter((o) => (o.s.rd ?? 99) <= HEAVY_ROAD - 0.5 && (o.p.d <= LINK_D || this.rearFactory(v, o)));
    const reach = Math.max(0, ...st.filter((o) => o.k === 'depot').map((o) => o.p.arc));
    const want = reach >= HEAVY_FROM ? Math.min(HEAVY_MAX, 1 + Math.floor((reach - HEAVY_FROM) / HEAVY_PER)) : 0;
    const inProd = (v.production ?? []).filter((p) => p.startsWith(`${hv.id}@`)).length;
    if (hv.n + inProd >= want) return;
    const site = st.filter((o) => o.k === 'factory').sort((a, b) => a.p.arc - b.p.arc || a.s.id - b.s.id)[0];
    if (!site || !spend(hv.cost)) return;
    cmds.push({ type: 'spawnUnit', side: v.side, unitId: hv.id, fromId: site.s.id });
    this.lastHeavyAt = v.time;
    this.stats.heavies++;
  }

  /** attachTrucks / setSupplyLink / setSupplyPriority (each only when its rule is on); at most TOOLS_MAX commands a think. */
  private supplyTools(v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>, cmds: Command[]): void {
    const L = v.logi, g = this.g, side = v.side;
    if (!L || this.opts.noSupplyTools || !g) return;
    let n = 0;
    const room = () => n < TOOLS_MAX;
    const push = (c: Command) => { cmds.push(c); n++; };
    const stor = this.storages(v, buildingInfo);
    const onRoute = stor.filter((o) => o.p.d <= LINK_D);
    const deps = onRoute.filter((o) => o.k === 'depot').sort((a, b) => a.p.arc - b.p.arc || a.s.id - b.s.id);
    const byId = new Map((v.mine.army ?? []).map((a) => [a.id, a]));
    const nearStor = (x: number, y: number) => Math.min(Infinity, ...stor.map((o) => Math.hypot(o.s.x + 0.5 - x, o.s.y + 0.5 - y)));
    // which groups are out past my storages (one verdict for attachments and priorities, with hysteresis)
    for (const w of this.waves) {
      const mem = [...w.ids].map((id) => byId.get(id)).filter((a): a is AiArmyUnit => !!a);
      if (mem.length < 4) { w.far = false; continue; }
      const cx = mem.reduce((t, a) => t + a.x, 0) / mem.length, cy = mem.reduce((t, a) => t + a.y, 0) / mem.length;
      const d = nearStor(cx, cy), ahead = !!w.committed || (!!w.sp && w.sp.arc > this.supply + 15);
      w.far = ahead || d > ATT_FAR || (!!w.far && d > ATT_FAR - ATT_HYST);
    }

    // ---- attachments: 1-3 trucks follow each group that stands far from my storages (long routes only)
    if (L.att && g.L > ATT_ROUTE) {
      const reg = L.trucks.filter((t) => !t.h);
      const regIds = new Set(reg.map((t) => t.id));
      // (a truck that took passengers since — a builder ferry — cannot be (re)attached / detached: left out until it is free)
      const attachedNow = new Set(reg.filter((t) => t.a && !t.res).map((t) => t.id));
      let budget = Math.max(0, Math.min(Math.floor(ATT_SHARE * reg.length), reg.length - ATT_POOL));
      const taken = new Set<number>();
      const groups = this.waves.map((w) => {
        const mem = [...w.ids].map((id) => byId.get(id)).filter((a): a is AiArmyUnit => !!a);
        w.trucks = (w.trucks ?? []).filter((id) => regIds.has(id) && attachedNow.has(id));
        const cx = mem.reduce((t, a) => t + a.x, 0) / Math.max(1, mem.length), cy = mem.reduce((t, a) => t + a.y, 0) / Math.max(1, mem.length);
        const far = !!w.far;
        return { w, mem, cx, cy, far, arc: mem.length ? this.project(cx, cy).arc : 0 };
      }).sort((a, b) => b.arc - a.arc);
      const detach: number[] = [];
      for (const q of groups) {
        const k = q.far ? Math.min(ATT_MAX, Math.max(1, Math.ceil(q.mem.length / ATT_PER)), budget + q.w.trucks!.length) : 0;
        if (q.w.trucks!.length > k) detach.push(...q.w.trucks!.splice(k));
        budget = Math.max(0, budget - q.w.trucks!.length);
        for (const id of q.w.trucks!) taken.add(id);
      }
      for (const q of groups) {
        if (!q.far || !room()) continue;
        const k = Math.min(ATT_MAX, Math.max(1, Math.ceil(q.mem.length / ATT_PER)));
        const add: number[] = [];
        if (q.w.trucks!.length < k && budget > 0) {
          const free = reg.filter((t) => !t.a && !t.res && !taken.has(t.id) && t.id !== this.ferry?.truck)
            .sort((a, b) => (Math.hypot(a.x - q.cx, a.y - q.cy) - (a.c >= 50 ? 20 : 0)) - (Math.hypot(b.x - q.cx, b.y - q.cy) - (b.c >= 50 ? 20 : 0)) || a.id - b.id);
          for (const t of free.slice(0, Math.min(k - q.w.trucks!.length, budget))) { add.push(t.id); taken.add(t.id); budget--; }
        }
        const ids = q.mem.map((a) => a.id).sort((a, b) => a - b);
        const key = ids.join(',');
        // phase 25c: trucks of a Supply formation are kept attached by the core (re-attaching them here would pull them out of it): only new ones are attached
        const owned = !!q.w.fSup;
        const redo = !owned && q.w.trucks!.length > 0 && key !== q.w.attKey && v.time - (q.w.attAt ?? -Infinity) >= ATT_REDO;
        if (!add.length && !redo) continue;
        q.w.trucks!.push(...add);
        push({ type: 'attachTrucks', side, truckIds: owned ? add : [...q.w.trucks!], unitIds: ids });
        q.w.attKey = key; q.w.attAt = v.time;
        this.stats.attaches += add.length;
      }
      // trucks attached to a group that is gone (wave dissolved) or no longer far go back to the pool
      for (const t of reg) if (t.a && !t.res && !taken.has(t.id) && !detach.includes(t.id)) detach.push(t.id);
      if (detach.length && room()) { push({ type: 'attachTrucks', side, truckIds: detach, unitIds: null }); this.stats.detaches += detach.length; }
    }

    // ---- supply links: factory / depot on the route → the next depot further along it (a chain to the front); off-route storages unlinked
    if (L.links) {
      for (const o of stor) {
        if (!room()) break;
        const on = o.p.d <= LINK_D || this.rearFactory(v, o);
        const nx = on ? deps.find((d) => d.s.id !== o.s.id && d.p.arc > o.p.arc + LINK_AHEAD) : undefined;
        const want = nx?.s.id;
        if (o.s.ln === want || (want === undefined && o.s.ln === undefined)) continue;
        if (!this.toolFresh(`ln:${o.s.id}:${want ?? '-'}`, v.time)) continue;
        push({ type: 'setSupplyLink', side, fromId: o.s.id as EntityId, toId: (want ?? null) as EntityId | null });
        this.stats.links++;
      }
    }

    // ---- priorities: the front depot high, depots far behind it low; units of a group out past my storages high
    if (L.prio) {
      const front = deps[deps.length - 1];
      const farFromHq = (q: { x: number; y: number }) => !!v.hq && Math.hypot(q.x - v.hq.x, q.y - v.hq.y) > 25;
      const want = new Map<number, 'h' | 'l' | undefined>();
      for (const o of stor) {
        if (o.k !== 'depot') continue;
        want.set(o.s.id, front && o === front && farFromHq(o.s) ? 'h' : front && o.p.d <= LINK_D && o.p.arc < front.p.arc - PRIO_REAR ? 'l' : undefined);
      }
      for (const [pr, name] of [['h', 'high'], ['l', 'low'], [undefined, 'normal']] as const) {
        const ids = stor.filter((o) => want.has(o.s.id) && want.get(o.s.id) === pr && o.s.pr !== pr).map((o) => o.s.id);
        const fresh = ids.filter((id) => this.toolFresh(`pr:${id}:${name}`, v.time));
        if (!fresh.length || !room()) continue;
        push({ type: 'setSupplyPriority', side, entityIds: fresh as EntityId[], priority: name });
        this.stats.prios++;
      }
      const hiU = new Set<number>();
      for (const w of this.waves) if (w.far) for (const id of w.ids) if (byId.has(id)) hiU.add(id);
      const up = [...hiU].filter((id) => !this.prioUnits.has(id)).sort((a, b) => a - b);
      const down = [...this.prioUnits].filter((id) => !hiU.has(id) && byId.has(id)).sort((a, b) => a - b);
      for (const id of [...this.prioUnits]) if (!byId.has(id)) this.prioUnits.delete(id);
      if (up.length && room()) { push({ type: 'setSupplyPriority', side, entityIds: up as EntityId[], priority: 'high' }); for (const id of up) this.prioUnits.add(id); this.stats.prios++; }
      if (down.length && room()) { push({ type: 'setSupplyPriority', side, entityIds: down as EntityId[], priority: 'normal' }); for (const id of down) this.prioUnits.delete(id); this.stats.prios++; }
    }
  }

  /**
   * Phase 17d: depot care. The finished depot furthest along the route that has seen no enemy group for FORTIFY_CALM s gets the local
   * "fortify" upgrade (when money is spare); depots near the front (the furthest one, or with an enemy group near) get a lower
   * stock target (less to lose, trucks fill them to FRONT_STOCK of a share), the rest go back to the default.
   */
  private depotCare(
    v: AiView, buildingInfo: Map<string, AiView['buildings'][number]>, cmds: Command[], full: () => boolean, spend: (c: number, keep?: number) => boolean,
  ): void {
    const depots = v.mine.structures.filter((s) => !s.building && !s.plan && buildingInfo.get(s.def)?.kind === 'depot');
    if (!depots.length || !this.g) return;
    const foe = v.enemy.groups.filter((g) => !g.air && g.n >= 2);
    const arcOf = new Map(depots.map((s) => [s.id, this.project(s.x + 0.5, s.y + 0.5).arc]));
    for (const s of depots) {
      const near = foe.some((g) => Math.hypot(g.x - s.x, g.y - s.y) <= 28) || !!s.attacked;
      if (near) this.foeNearDepot.set(s.id, v.time); else if (!this.foeNearDepot.has(s.id)) this.foeNearDepot.set(s.id, -Infinity);
    }
    const sorted = [...depots].sort((a, b) => arcOf.get(b.id)! - arcOf.get(a.id)! || a.id - b.id);
    const far = (q: { x: number; y: number }) => !!v.hq && Math.hypot(q.x - v.hq.x, q.y - v.hq.y) > 25;
    const frontId = sorted[0] && far(sorted[0]) ? sorted[0].id : -1;
    // stock targets
    for (const s of depots) {
      if (full()) break;
      const threatened = v.time - (this.foeNearDepot.get(s.id) ?? -Infinity) < FORTIFY_CALM;
      const wantLow = s.id === frontId || threatened;
      if (wantLow && s.tgt !== FRONT_STOCK) { cmds.push({ type: 'setStockTarget', side: v.side, entityId: s.id as EntityId, fraction: FRONT_STOCK }); this.stats.stockTargets++; }
      else if (!wantLow && s.tgt !== undefined) cmds.push({ type: 'setStockTarget', side: v.side, entityId: s.id as EntityId, fraction: null });
    }
    // phase 22c: a forward field depot stocks the fuel and the main ammo of my armour (not whatever is cheap to make: it filled with rifle rounds)
    if (v.rts && v.fuel) {
      const unitById = new Map(v.units.map((u) => [u.id, u]));
      const want = new Set<string>([v.fuel.type]);
      for (const a of v.mine.army ?? []) { const u = unitById.get(a.def); if (u && !u.inf && u.move !== 'air') for (const t of u.am ?? []) want.add(t); }
      const key = [...want].sort().join(',');
      for (const s of depots) {
        if (full()) break;
        if (!far(s) || want.size < 2 || this.depotTypes.get(s.id) === key) continue;
        cmds.push({ type: 'setStockTypes', side: v.side, entityId: s.id as EntityId, types: [...want].sort() });
        this.depotTypes.set(s.id, key);
        this.stats.stockTypes++;
      }
    }
    // fortify: calm, nobody upgrading, money spare; the furthest one without it
    if (full() || v.time - this.lastFortifyAt < 15 || depots.some((s) => s.upg)) return;
    for (const s of sorted) {
      if (v.time - (this.foeNearDepot.get(s.id) ?? -Infinity) < FORTIFY_CALM) continue;
      const up = v.localUpgrades.filter((u) => u.for.includes(s.def) && !s.ups?.includes(u.id)).sort((a, b) => a.cost - b.cost)[0];
      if (!up) continue;
      if (spend(up.cost, RESERVE + FORTIFY_MIN_MONEY)) {
        cmds.push({ type: 'upgradeEntity', side: v.side, entityId: s.id as EntityId, upgradeId: up.id });
        this.lastFortifyAt = v.time;
        this.stats.fortifies++;
      }
      break;
    }
  }

  /**
   * The next field depot (phase 14c): on the route DEPOT_FROM..DEPOT_TO tiles past my last supply point and behind the staged group
   * (the wave that holds the front), spaced from other depots, escorted, out of enemy tower / group reach. null = none now.
   */
  private forwardDepot(
    v: AiView, army: AiArmyUnit[], buildingInfo: Map<string, AiView['buildings'][number]>,
    safe: (x: number, y: number, pad: number) => boolean,
  ): { def: string; x: number; y: number } | null {
    const fields = v.alts?.[this.routeIdx]?.field ?? v.spots.field, g = this.g, hq = v.hq;
    if (!fields?.length || !g || !hq || v.time - this.lastDepotAt < 20) return null;
    const front = this.waves.filter((w) => w.sp && w.ids.size).sort((a, b) => b.sp!.arc - a.sp!.arc)[0];
    if (!front) return null;
    const depots = v.mine.structures.filter((s) => buildingInfo.get(s.def)?.kind === 'depot');
    if (depots.length >= DEPOT_MAX || depots.some((s) => s.building)) return null;
    const lo = this.supply + DEPOT_FROM, hi = Math.min(this.supply + DEPOT_TO, front.sp!.arc + 1); // phase 16c: also at the staging point itself (the group stands there)
    if (hi < lo) return null;
    const f = fields.find((q) => !buildingInfo.get(q.def)?.camo) ?? fields[0];
    const cands = f.at.filter(([x, y, k]) => {
      const arc = g.arcs[k + 1] ?? 0;
      return arc >= lo && arc <= hi && depots.every((d) => Math.hypot(d.x - x, d.y - y) >= DEPOT_GAP) && safe(x, y, 4) && (this.supply < 20 || this.depotSafe(x, y, v.time));
    });
    const best = cands.sort((a, b) => b[2] - a[2])[0];
    void army;
    return best ? { def: f.def, x: best[0], y: best[1] } : null;
  }

  /** Hunters (fast units attack a lone supply unit) and ambushers (camouflaged units dug in at a busy supply spot), from the home reserve. */
  private raid(
    v: AiView, reserve: AiArmyUnit[], byId: Map<number, AiArmyUnit>, unitDef: Map<string, AiUnitInfo>, threat: boolean,
    order: (ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) => boolean,
  ): void {
    const home = v.hq, foe = v.enemyHq;
    if (!home || !foe) return;
    // done hunting: the target died (hold) or took too long: back home
    for (const id of [...this.huntUntil.keys()]) {
      const a = byId.get(id);
      if (!a || a.away) { this.huntUntil.delete(id); this.special.delete(id); continue; }
      if (a.o === 'h' || v.time > this.huntUntil.get(id)!) {
        this.huntUntil.delete(id); this.special.delete(id); this.attackOf.delete(id);
        order([id], { type: 'move', x: home.x, y: home.y, attack: true });
      }
    }
    for (const id of [...this.ambushers]) if (!byId.has(id)) { this.ambushers.delete(id); this.special.delete(id); }
    if (!this.ambushers.size) this.ambushAt = null;
    if (threat || v.time < 90) return;

    const foeG = v.enemy.groups.filter((g) => !g.air && g.n >= 2);
    const tp = v.enemy.tpos ?? [];
    const D = Math.hypot(foe.x - home.x, foe.y - home.y);
    const exposed = (x: number, y: number) => !foeG.some((g) => Math.hypot(g.x - x, g.y - y) <= 10) && !tp.some(([tx, ty, r]) => Math.hypot(tx - x, ty - y) <= r + 3) && Math.hypot(foe.x - x, foe.y - y) >= 0.3 * D;
    const pool = reserve.filter((a) => !this.special.has(a.id) && !this.defending.has(a.id) && !a.away);

    // ---- hunt: the exposed supply unit nearest to my HQ gets two fast units on it (attack order)
    const hunters = [...this.huntUntil.keys()];
    const trucks = (v.enemy.trucks ?? []).filter(([, x, y]) => exposed(x, y)).sort((a, b) => Math.hypot(a[1] - home.x, a[2] - home.y) - Math.hypot(b[1] - home.x, b[2] - home.y));
    if (trucks.length && hunters.length < 2 && pool.length >= 4) {
      const [tid, tx, ty] = trucks[0];
      const speed = (a: AiArmyUnit) => unitDef.get(a.def)?.speed ?? 0;
      const armed = pool.filter((a) => Object.keys(unitDef.get(a.def)?.dps ?? {}).length && !this.ambushers.has(a.id))
        .sort((a, b) => speed(b) - speed(a) || Math.hypot(a.x - tx, a.y - ty) - Math.hypot(b.x - tx, b.y - ty) || a.id - b.id);
      const top = armed[0] && speed(armed[0]);
      const pick = armed.filter((a) => speed(a) >= 0.85 * top && a.o !== 'm' && a.o !== 'a').slice(0, 2 - hunters.length);
      if (pick.length && order(pick.map((a) => a.id), { type: 'attack', targetId: tid })) {
        for (const a of pick) { this.special.add(a.id); this.huntUntil.set(a.id, v.time + 90); this.attackOf.set(a.id, tid); }
        this.stats.hunts++;
      }
    }
    // hunters whose target is gone from sight: another target or home
    for (const id of this.huntUntil.keys()) {
      const t = this.attackOf.get(id);
      if (t !== undefined && !(v.enemy.trucks ?? []).some((q) => q[0] === t)) { this.huntUntil.set(id, Math.min(this.huntUntil.get(id)!, v.time + 5)); }
    }

    // ---- ambush: camouflaged units dug in where supply units pass most
    if (!this.ambushers.size) {
      const hot = this.heat.find((h) => h.n >= 3 && exposed(h.x, h.y) && (!this.g || this.project(h.x, h.y).arc <= this.frontArc()));
      const able = pool.filter((a) => unitDef.get(a.def)?.ab?.includes('camouflage') && unitDef.get(a.def)?.ab?.includes('entrench') && !this.huntUntil.has(a.id));
      if (hot && able.length >= 2) {
        const ids = able.sort((a, b) => Math.hypot(a.x - hot.x, a.y - hot.y) - Math.hypot(b.x - hot.x, b.y - hot.y) || a.id - b.id).slice(0, 3).map((a) => a.id);
        const defs = v.enemy.truckDefs;
        if (order(ids, { type: 'ambush', x: Math.round(hot.x), y: Math.round(hot.y), trigger: defs?.length ? { unitIds: defs, minCount: 1 } : { minCount: 1 } })) {
          for (const id of ids) { this.special.add(id); this.ambushers.add(id); }
          this.ambushAt = { x: hot.x, y: hot.y };
          this.stats.ambushers += ids.length;
        }
      }
    }
  }

  /**
   * A staged wave (phase 14c): marches to its staging point, digs in there (entrench) and waits; once my next depot stands
   * (or, after DEPOT_WAIT s without one, when its own fuel reaches the opponent HQ) the units that have the fuel for the next leg
   * go on at matched speed. The last leg is the default assault.
   */
  private stageWave(
    v: AiView, w: Wave, mem: AiArmyUnit[], unitDef: Map<string, AiUnitInfo>, cmds: Command[],
    order: (ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) => boolean,
  ): void {
    const g = this.g, sp = w.sp, foe = v.enemyHq;
    if (!g || !sp || !foe) return;
    const near = (a: AiArmyUnit) => Math.hypot(a.x - sp.x, a.y - sp.y) <= 12;
    const goTo = (ids: number[], x: number, y: number) => order(ids, { type: 'move', x: Math.round(x), y: Math.round(y), attack: true });
    // phase 17d: the group does not stack on one tile: up to 3 holding slots along the route behind the staging point (stable by unit id)
    const nSlots = Math.min(3, Math.max(1, Math.ceil(mem.length / 5)));
    const slotOf = (id: number) => { const [x, y] = this.pointAt(sp.arc - SLOT_SPREAD * (id % nSlots)); return [Math.round(x), Math.round(y)] as const; };
    const bySlot = (ids: number[]) => { const m = new Map<number, number[]>(); for (const id of ids) { const k = id % nSlots; if (!m.has(k)) m.set(k, []); m.get(k)!.push(id); } return m; };
    const goSlots = (ids: number[]) => { for (const [k, list] of bySlot(ids)) { const [x, y] = slotOf(k); order(list, { type: 'move', x, y, attack: true }); } if (nSlots > 1) this.stats.spreads++; };
    const digSlots = (ids: number[]) => { for (const [k, list] of bySlot(ids)) { const [x, y] = slotOf(k); order(list, { type: 'entrench', x, y }); } };
    if (!w.dug) {
      const there = mem.filter((a) => near(a) || (a.arr && (a.o === 'm' || a.o === 'a')));
      if (there.length >= 0.6 * mem.length || (v.time - (w.legAt ?? v.time) > 240 && there.length >= 1)) {
        w.dug = true; w.dugAt = v.time;
        digSlots(mem.filter((a) => unitDef.get(a.def)?.ab?.includes('entrench')).map((a) => a.id));
        this.stats.stages++;
      } else {
        const stray = mem.filter((a) => ((a.o !== 'm' && a.o !== 'a') || a.arr) && !near(a));
        if (stray.length) goSlots(stray.map((a) => a.id));
      }
      return;
    }
    // dug in: units back from a resupply trip rejoin; then the next leg
    const canDig = (a: AiArmyUnit) => !!unitDef.get(a.def)?.ab?.includes('entrench');
    const late = mem.filter((a) => near(a) && a.arr && (a.o === 'a' || a.o === 'm') && canDig(a)); // reinforcements that just arrived dig in too
    if (late.length) digSlots(late.map((a) => a.id));
    const back = mem.filter((a) => !near(a) && (a.o === 'h' || a.o === undefined || ((a.o === 'a' || a.o === 'm') && a.arr)));
    if (back.length) goSlots(back.map((a) => a.id));
    // phase 22c: a dug-in group that is shot at for UNDER_FIRE_T s (a share of it targeted, e.g. by artillery it cannot answer) does not sit there:
    // a strong one attacks now, a weak one leaves the line (another lane if there is one, else back along the route)
    const hitN = mem.filter((a) => a.hit).length;
    if (hitN >= Math.max(1, 0.15 * mem.length)) { if (w.hitSince === undefined) w.hitSince = v.time; w.lastHit = v.time; }
    else if (w.hitSince !== undefined && v.time - (w.lastHit ?? 0) > 15) w.hitSince = undefined;
    const underFire = w.hitSince !== undefined && v.time - w.hitSince >= UNDER_FIRE_T;
    if (underFire) {
      const myC = mem.reduce((t, a) => t + (unitDef.get(a.def)?.cost ?? 0), 0);
      let foeC = 0;
      for (const gr of v.enemy.groups) if (!gr.air && Math.hypot(gr.x - sp.x, gr.y - sp.y) <= 45) for (const [d, n] of Object.entries(gr.types)) foeC += (unitDef.get(d)?.cost ?? 0) * n;
      if (mem.length >= 8 && myC >= OUTWEIGH * foeC + 200) { w.dugAt = Math.min(w.dugAt ?? v.time, v.time - STAGE_FORCE); w.hitSince = undefined; this.stats.fireAttacks++; }
      else {
        w.hitSince = undefined;
        this.stats.pullbacks++;
        this.noteFail(w.lane, mem.length, v.time);
        const cMin = Math.min(...(v.lanes ?? []).filter((l, i) => v.alts?.[i]?.route.length).map((l) => l.c));
        const alt = (v.lanes ?? []).some((l, i) => i !== this.routeIdx && v.alts?.[i]?.route.length && !(g.L > FWD_MIN_ROUTE && l.c > 1.25 * cMin));
        if (alt && v.hq) {
          // disband: the group goes home, the next push picks another lane (selFails / laneFailures) from the reserve
          const ids = mem.map((a) => a.id);
          for (const id of ids) { w.ids.delete(id); this.launched.delete(id); }
          order(ids, { type: 'move', x: Math.round(v.hq.x), y: Math.round(v.hq.y), attack: false });
          this.stats.laneSwaps++;
          return;
        }
        const [bx, by] = this.pointAt(Math.max(0, sp.arc - PULLBACK));
        w.sp = { x: bx, y: by, arc: Math.max(0, sp.arc - PULLBACK) }; w.dug = false; w.legAt = v.time;
        order(mem.map((a) => a.id), { type: 'move', x: Math.round(bx), y: Math.round(by), attack: true });
        return;
      }
    }
    let final = g.L - this.supply <= FINAL_REACH;
    let arc = final ? g.L : this.stageArc(v, this.supply);
    const waited = v.time - (w.dugAt ?? v.time);
    // phase 16c: hold the line until the group is gathered, rearmed at its depot and clearly outweighs what the opponent shows near
    // the line (or STAGE_FORCE s have passed), then go all together
    const depotHere = this.supply >= sp.arc - 6;
    const costOf = (a: AiArmyUnit) => unitDef.get(a.def)?.cost ?? 0;
    const myCost = mem.reduce((t, a) => t + costOf(a), 0);
    let foeCost = 0;
    for (const gr of v.enemy.groups) if (!gr.air && Math.hypot(gr.x - sp.x, gr.y - sp.y) <= 45) for (const [d, n] of Object.entries(gr.types)) foeCost += (unitDef.get(d)?.cost ?? 0) * n;
    const outweigh = myCost >= OUTWEIGH * foeCost + 200;
    const ripe = (waited >= STAGE_FORCE && mem.length >= 8) || ((depotHere ? waited >= STAGE_MIN : waited >= DEPOT_WAIT) && mem.length >= COMMIT_N && outweigh);
    if (final) {
      if (!ripe) return;
    } else if (arc - sp.arc < 12) {
      if (!ripe) return; // the next depot is not there yet
      // phase 17d: the opponent HQ is too far for my fuel (a big map): the ripe group takes the next leg past the middle, a depot follows it
      const far = g.L - this.supply > FINAL_REACH ? this.stageArc(v, this.supply, true) : -1;
      if (far - sp.arc >= 12) { arc = far; this.beyond = true; }
      else { final = true; arc = g.L; } // no depot came: only the opponent HQ is worth leaving the dug-in line for, on my own fuel
    }
    const [tx, ty] = final ? [foe.x, foe.y] : this.pointAt(arc);
    const fit0 = (a: AiArmyUnit) => !a.lw && this.fuelOk(a, unitDef.get(a.def), tx, ty);
    // the rest tops up at the depot first (then comes back to the line and follows)
    // phase 22c: only the genuinely low go back (a unit at 60 % of a tank drove 80 tiles home and split the wave); the rest wait for the trucks
    const lowTank = (a: AiArmyUnit) => { const fu = unitDef.get(a.def)?.fuel; return a.f !== undefined && !!fu && a.f < LOW_FUEL_SEND * fu; };
    const fit = mem.filter((a) => fit0(a) || (waited >= BAND_WAIT && !a.lw && !lowTank(a)));
    const low = mem.filter((a) => !fit.includes(a) && !a.lw && !a.away && lowTank(a) && this.resupOk(a.id, v.time));
    if (low.length && order(low.map((a) => a.id), { type: 'resupply' })) { for (const a of low) this.noteResup(a.id, v.time); this.resupplies += low.length; }
    if (!fit.length || fit.length < 0.7 * mem.length) return;
    const ids = fit.map((a) => a.id);
    cmds.push({ type: 'orderUnits', side: v.side, ids, order: { type: 'matchSpeed' } });
    if (final) {
      order(ids, { type: 'resume' });
      if (ids.length >= w.ids.size) { w.sp = undefined; w.wps = []; w.wp = 0; w.committed = true; }
      else {
        // only the rested units go: they become a wave of their own (committed), the rest keeps the line and is topped up
        const cw: Wave = { ids: new Set(ids), n0: ids.length, lane: w.lane, wps: [], wp: 0, at: v.time, committed: true };
        for (const id of ids) w.ids.delete(id);
        w.n0 = w.ids.size;
        this.waves.push(cw);
      }
    } else {
      goTo(ids, tx, ty);
      w.sp = { x: tx, y: ty, arc }; w.dug = false; w.legAt = v.time;
    }
  }

  /**
   * Phase 25c (opts.formations): a committed wave runs as formations — "Assault n" (ground, not artillery / escort AA): move + clear on the
   * opponent HQ; "Fire n" (artillery): escorts Assault, and a `contact` trigger switches it to support; "Supply n": the wave's attached trucks
   * serve Assault. Ids are only known a think later (found by name in v.forms); empty / orphaned ones are disbanded.
   */
  private formStep(
    v: AiView, cmds: Command[], full: () => boolean, unitDef: Map<string, AiUnitInfo>, byId: Map<number, AiArmyUnit>, aaKind: Map<string, 'trk' | 'foot'>,
  ): void {
    const F = v.forms, foe = v.enemyHq, side = v.side;
    if (!F || !foe) return;
    const named = new Map(F.list.map((f) => [f.name, f]));
    const live = new Set<number>();
    let nForms = F.list.length;
    for (const w of this.waves) {
      if (!w.committed || !w.ids.size) continue;
      if (w.fid === undefined) w.fid = ++this.formSeq;
      live.add(w.fid);
      const nm = (k: string) => `${k} ${w.fid}`;
      const A = named.get(nm('Assault')), Fi = named.get(nm('Fire')), S = named.get(nm('Supply'));
      const mem = [...w.ids].map((id) => byId.get(id)).filter((a): a is AiArmyUnit => !!a && !a.away && !a.bld && !this.defending.has(a.id));
      if (!A) {
        if (v.time - (w.fMade ?? -Infinity) < 12 || nForms + 3 > F.max || full()) continue;
        const inF = new Set(F.list.flatMap((f) => f.ids));
        const free = mem.filter((a) => !inF.has(a.id));
        const arty = free.filter((a) => !!unitDef.get(a.def)?.ind);
        const line = free.filter((a) => !unitDef.get(a.def)?.ind && !aaKind.has(a.def));
        if (line.length < 2) continue;
        cmds.push({ type: 'createFormation', side, name: nm('Assault'), unitIds: line.map((a) => a.id),
          task: { type: 'move', x: Math.round(foe.x), y: Math.round(foe.y), attack: true, onArrival: 'clear', radius: 10 } });
        nForms++;
        if (arty.length) { cmds.push({ type: 'createFormation', side, name: nm('Fire'), unitIds: arty.map((a) => a.id) }); nForms++; }
        w.fMade = v.time;
        this.formsMade++;
        continue;
      }
      if (Fi && !Fi.task && !full()) cmds.push({ type: 'setFormationTask', side, formationId: Fi.id, task: { type: 'escort', formationId: A.id } });
      if (Fi && !w.fTrig && F.triggers < F.maxTriggers && !full()) {
        w.fTrig = true;
        cmds.push({ type: 'addTrigger', side, trigger: { name: nm('Fire support'), when: { type: 'contact', formationId: A.id }, then: [{ formationId: Fi.id, task: { type: 'support', formationId: A.id } }] } });
      }
      const trucks = (w.trucks ?? []).filter((id) => !F.list.some((f) => f.id !== S?.id && f.ids.includes(id)));
      if (!S && trucks.length && nForms < F.max && !full()) {
        cmds.push({ type: 'createFormation', side, name: nm('Supply'), unitIds: trucks, task: { type: 'supply', formationId: A.id } });
        nForms++;
      } else if (S) {
        w.fSup = true;
        const add = trucks.filter((id) => !S.ids.includes(id));
        if (add.length && !full()) cmds.push({ type: 'editFormation', side, formationId: S.id, unitIds: [...S.ids, ...add] });
      }
    }
    // formations of a wave that is gone (or whose Assault is wiped) are disbanded
    for (const f of F.list) {
      const m = /^(Assault|Fire|Supply) (\d+)$/.exec(f.name);
      if (!m) continue;
      const orphan = !live.has(Number(m[2])) || (m[1] === 'Assault' ? false : !named.get(`Assault ${m[2]}`)?.ids.length);
      if (orphan && !full()) cmds.push({ type: 'disbandFormation', side, formationId: f.id });
      else if (m[1] === 'Assault' && !f.ids.length && !full()) cmds.push({ type: 'disbandFormation', side, formationId: f.id });
    }
  }

  /** Waves in reach of a key opponent building (HQ, factory / refinery, depot) focus it: the strikers get an attack order. */
  private strikeTargets(
    v: AiView, byId: Map<number, AiArmyUnit>, unitDef: Map<string, AiUnitInfo>,
    order: (ids: number[], o: Extract<Command, { type: 'orderUnits' }>['order']) => boolean,
  ): void {
    const bl = v.enemy.bldgs ?? [];
    if (!bl.length) return;
    const live = new Set(bl.map((b) => b.id));
    for (const [id, t] of this.attackOf) if (!this.huntUntil.has(id) && !live.has(t)) this.attackOf.delete(id);
    const foes = v.enemy.groups.filter((g) => !g.air);
    for (const w of this.waves) {
      const mem = [...w.ids].map((id) => byId.get(id)).filter((a): a is AiArmyUnit => !!a && !a.away && !this.defending.has(a.id) && !this.special.has(a.id));
      if (!mem.length) continue;
      const cx = mem.reduce((a, u) => a + u.x, 0) / mem.length, cy = mem.reduce((a, u) => a + u.y, 0) / mem.length;
      const d = (b: { x: number; y: number }) => Math.hypot(b.x + 0.5 - cx, b.y + 0.5 - cy);
      const guard = (b: { x: number; y: number }) => foes.filter((g) => Math.hypot(g.x - b.x, g.y - b.y) <= 8).reduce((a, g) => a + g.n, 0);
      const pick = bl.filter((b) => b.k === 'hq' && d(b) <= 22).concat(
        bl.filter((b) => (b.k === 'factory' || b.k === 'depot') && d(b) <= ATTACK_REACH).sort((a, b) => d(a) - d(b) || a.id - b.id))
        .find((b) => guard(b) <= 0.7 * mem.length);
      if (!pick) continue;
      const strikers = mem.filter((a) => this.strikeDps(v, unitDef.get(a.def)!) > 0 && this.attackOf.get(a.id) !== pick.id && a.o !== 't');
      const ids = strikers.map((a) => a.id);
      if (ids.length && order(ids, { type: 'attack', targetId: pick.id })) {
        for (const id of ids) this.attackOf.set(id, pick.id);
        this.stats.attacks += ids.length;
      }
    }
  }

  /** Claims the newest unclaimed units of the defs in `m` (purchases made while production takes time); stale claims expire. */
  private claim(v: AiView, m: Map<string, Claim>, into: Set<number>, army: AiArmyUnit[]): void {
    for (const [def, c] of m) {
      if (v.time > c.until) { m.delete(def); continue; }
      const cands = army.filter((a) => a.def === def && !a.away && !this.owned.has(a.id) && !this.builders.has(a.id)).sort((a, b) => b.id - a.id);
      const take = cands.slice(0, c.n);
      for (const a of take) into.add(a.id);
      c.n -= take.length;
      if (c.n <= 0) m.delete(def);
    }
  }

  /** armor classes only structures wear (the strikers' targets) */
  private structClasses(v: AiView): Set<string> {
    const worn = new Set([...v.units.map((u) => u.armor), ...v.airArmor]);
    const out = new Set<string>();
    for (const u of v.units) for (const ac of Object.keys(u.dps)) if (!worn.has(ac)) out.add(ac);
    return out;
  }

  private strikeDps(v: AiView, u: AiUnitInfo): number { return sum(u.dps, this.structClasses(v)); }

  private isAir(v: AiView, ac: string): boolean { return v.airArmor.includes(ac); }

  private markLaunch(v: AiView): void {
    this.lastLaunchAt = v.time;
    if (this.firstLaunchAt === Infinity) this.firstLaunchAt = v.time;
    this.lastEscalateAt = Math.max(this.lastEscalateAt, v.time);
  }
}

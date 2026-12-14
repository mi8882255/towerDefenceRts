/**
 * Step-by-step duel CLI (phase 11d, "Claude plays itself"): one side is played by hand (commands in JSON files),
 * the other by the ScriptedAi; the game lives in a directory of save files between calls.
 *
 *   npx tsx tools/duel.ts init <world.json> --side player --seed N --out <dir> [--fog off|territory|vision]
 *   (init also: --limit <s> time limit with score verdict, --planning enable planning pauses; commands pause {action start|ready|unready},
 *    pauseRequest {action ask|accept|decline}, endByScore {action ask|cancel}; the AI side answers pauses / "Enough" automatically; a SCORE: line shows score + time left + pause)
 *   NOTE (25e): in this tool a pause costs almost nothing — a step returns after one paused frame, so `pause start` and `pause ready` can even
 *    go in one batch; the pause budget here is nominal (thinking time is free for the agent), unlike a real-time game.
 *   npx tsx tools/duel.ts step <dir> [--cmds cmds.json | --cmds '<inline JSON>'] [--sec 30] [--full]
 *   npx tsx tools/duel.ts map  <dir> [x0 y0 x1 y1]      ASCII map with structures/units
 *   npx tsx tools/duel.ts view <dir>                     full AiView of my side (JSON)
 *   npx tsx tools/duel.ts selftest <world.json> [--sec 120] [--seed N]   save/load round-trip check
 *   Self-play: init ... --selfplay (no AI), then step <dir> --cmds <mine> --cmds-enemy <opponent's> [--sec N];
 *   view <dir> --as enemy; status <dir> [--as enemy] [--full] (report header from that side, nothing saved).
 *
 * Formations (phase 25; worlds with rules.formations.enabled, e.g. 02-huge) — JSON commands like the others:
 *   {"type":"createFormation","name":"Alpha","unitIds":[12,13,14],"task":{"type":"move","x":80,"y":60,"attack":true,"onArrival":"entrench"}}
 *   {"type":"setFormationTask","formationId":F,"task":{"type":"move","x":..,"y":..,"attack":false,"onArrival":"hold|entrench|clear","radius":8}}  (attack false = avoid contact)
 *   {"type":"setFormationTask","formationId":F,"task":{"type":"escort"|"supply"|"support","formationId":ALPHA}}  / {"type":"hold"} / task null = drop it
 *   {"type":"editFormation","formationId":F,"unitIds":[..],"name":"x"}   {"type":"disbandFormation","formationId":F}
 *   {"type":"addTrigger","trigger":{"name":"arty after Alpha","when":{"type":"arrived","formationId":ALPHA},"then":[{"formationId":ARTY,"task":{"type":"support","formationId":ALPHA}}]}}
 *     when: arrived {formationId, x?, y?, minFraction?} (25e: fires only when ≥ minFraction (0.7) of the members are at x,y; without x,y the
 *       formation's move goal at creation is filled in), contact {formationId} (a new contact after the trigger was added), losses {formationId,fraction},
 *       ready {formationId,fraction} (all members fuel and ammo ≥ fraction, none rearming), supplyLow {formationId,fraction} (average fuel or ammo below),
 *       time {at}, enemyNear {x,y,radius}; fires once (fired ones don't count toward the limit).   {"type":"removeTrigger","triggerId":T}
 *   25e: task {"type":"bombard","x":..,"y":..} (artillery fires there, others hold); support {"formationId":A,"followDist":8} (artillery waits that far behind A);
 *     {"type":"editFormation","formationId":F,"addIds":[..],"removeIds":[..]}; {"type":"setJoinFormation","buildingId":BARRACKS,"formationId":F|null}
 *     (units it launches join F); disbanding a formation removes the triggers on it.
 *   Reports then include "FORMATIONS(n): name#id [count: composition] status task ... @centroid goal" and "TRIGGERS(n): ... [waiting|fired t=..]".
 *   An individual orderUnits to a member removes it from its formation. Ids come from the printed FORMATIONS/TRIGGERS lines.
 *
 * <dir> holds world.json (with overrides), state.json (GameState, exact), meta.json (my side, AI state and schedule,
 * cumulative stats, command log for repro). cmds.json: a Command or an array of them; `side` may be omitted (= mine);
 * every command is checked (type, own side, known ids) before enqueueing, and the sim's own `commandRejected` events
 * are reported. The opponent AI thinks every world.ai.thinkInterval s of game time (first after 3 s, like AiRunner).
 * Under fog (rules.fog != off) only what my side sees of the opponent is printed.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Side, World } from '../src/core/schema';
import type { Command, Entity, FormationTask, GameEvent, GameState, Trigger } from '../src/core/types';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { stateHash } from '../src/core/hash';
import { computeVisibility } from '../src/core/visibility';
import { entityStat, makeStatContext } from '../src/core/stats';
import { ScriptedAi } from '../src/ai/scripted';
import { buildAiView, opponentOf } from '../src/ai/view';
import { formationCentre } from '../src/core/formations';
import { outcomeFor, enemyBuiltVisible, triggerFiredText, depotsLine, unknownSpawnMessage } from './duel-fmt';
import { respondToPause } from '../src/ai/pause';
import { scoreOf, scoreRulesOn } from '../src/core/score';

const args = process.argv.slice(2);
const cmd = args[0];
const strOpt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const numOpt = (name: string, def: number): number => { const v = strOpt(name); return v !== undefined ? Number(v) : def; };

// ---------------------------------------------------------------- persistence

interface Meta {
  side: Side;
  seed: number;
  /** game time of the next AI think */
  nextThinkAt: number;
  ai: unknown;
  stats: { kills: Record<string, number>; losses: Record<string, number>; rejected: number; aiCommands: number; spent: number };
  /** every command I issued: tick it was enqueued for + the command (repro) */
  log: { tick: number; cmd: Command }[];
  /** self-play (init --selfplay): no AI; both sides are played by hand (step --cmds-enemy, view/status --as enemy) */
  selfplay?: boolean;
}

/** JSON with Infinity / NaN / Set / Map preserved (ScriptedAi state). */
function enc(v: unknown): unknown {
  if (typeof v === 'number' && !Number.isFinite(v)) return { $num: String(v) };
  if (v instanceof Set) return { $set: [...v].map(enc) };
  if (v instanceof Map) return { $map: [...v].map(([k, x]) => [enc(k), enc(x)]) };
  if (Array.isArray(v)) return v.map(enc);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)]));
  return v;
}
function dec(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dec);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('$num' in o) return Number(o.$num);
    if ('$set' in o) return new Set((o.$set as unknown[]).map(dec));
    if ('$map' in o) return new Map((o.$map as [unknown, unknown][]).map(([k, x]) => [dec(k), dec(x)]));
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, dec(x)]));
  }
  return v;
}
const SKIP_AI_KEYS = new Set(['opts', 'random']);
const newAi = () => new ScriptedAi({ tauntChance: 0, random: () => 0, language: 'en' });
function dumpAi(ai: ScriptedAi): unknown {
  return enc(Object.fromEntries(Object.entries(ai).filter(([k]) => !SKIP_AI_KEYS.has(k))));
}
function loadAi(data: unknown): ScriptedAi {
  const ai = newAi();
  Object.assign(ai, dec(data));
  return ai;
}

/** GameState may hold non-finite numbers too (defensive); encode them the same way. */
const saveState = (st: GameState) => JSON.stringify(enc(st));
const loadStateJson = (s: string) => dec(JSON.parse(s)) as GameState;

function loadWorld(path: string): World {
  const parsed = validateWorld(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.ok || !parsed.world) {
    console.error(`invalid world ${path}:\n${parsed.errors.join('\n')}`);
    process.exit(1);
  }
  return parsed.world;
}

interface Game { dir: string; world: World; sim: Simulation; meta: Meta; ai: ScriptedAi }

function openGame(dir: string): Game {
  const world = loadWorld(join(dir, 'world.json'));
  const state = loadStateJson(readFileSync(join(dir, 'state.json'), 'utf8'));
  const sim = Simulation.fromState(world, state);
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as Meta;
  return { dir, world, sim, meta, ai: loadAi(meta.ai) };
}

function saveGame(g: Game): void {
  g.meta.ai = dumpAi(g.ai);
  writeFileSync(join(g.dir, 'state.json'), saveState(g.sim.state));
  writeFileSync(join(g.dir, 'meta.json'), JSON.stringify(g.meta));
}

// ---------------------------------------------------------------- running

/**
 * Advances `seconds`; the AI side thinks on schedule. Returns all events. `mine` = my commands enqueued for
 * the first tick (already counted in stats.spent at their list price): their rejections are refunded here.
 * 13d: `spent` also follows my queue (a queued command is paid when it runs) and production (refunds of
 * units cancelled / whose launch building was lost).
 */
function advance(g: Game, seconds: number, mine: Command[] = []): GameEvent[] {
  const { sim, world, meta } = g;
  const aiSide = opponentOf(meta.side);
  const n = Math.round(seconds * world.rules.tickRate);
  const dt = 1 / world.rules.tickRate;
  const out: GameEvent[] = [];
  for (let i = 0; i < n && sim.state.outcome === 'playing'; i++) {
    // phase 24c: in a planning pause hand control back after one frame (paused frames drain the budget; give orders, then send pause ready)
    if (i > 0 && sim.state.pause) break;
    // phase 24c: the AI answers pauses / "Enough" every frame (its think interval is game time, which stops in a pause)
    if (!meta.selfplay && (sim.state.pause || sim.state.pauseRequest || sim.state.endRequest)) for (const c of respondToPause(sim.state, aiSide)) sim.enqueue(c);
    // think before the step, so no command is left in the sim queue at save time (the queue is not part of GameState; see Simulation.pendingCommands)
    if (!meta.selfplay && sim.state.time >= meta.nextThinkAt - 1e-9) {
      meta.nextThinkAt = sim.state.time + world.ai.thinkInterval;
      for (const c of g.ai.decide(buildAiView(sim, aiSide)).commands) { sim.enqueue(c); meta.stats.aiCommands++; }
    }
    const pending = i === 0 ? mine : [];
    const side = sim.state.sides[meta.side];
    const queueBefore = [...(side.queue ?? [])];
    const prodBefore = (side.production ?? []).map((it) => ({ it, left: it.left }));
    const events = sim.step();
    // sp-K playtest metrics: per-side deliveries / out-of-ammo / out-of-fuel (cumulative, meta.m23)
    { const m = ((meta as unknown as { m23?: Record<string, Record<string, number>> }).m23 ??= {});
      for (const ev of events) {
        if (ev.type === 'delivered') {
          const tr = sim.state.entities[ev.truckId]; const to = sim.state.entities[ev.toId];
          if (!tr) continue; const ms = (m[tr.side] ??= {});
          ms.deliv = (ms.deliv ?? 0) + 1; ms.rounds = (ms.rounds ?? 0) + ev.rounds;
          const k = to ? (to.kind === 'unit' ? 'toUnit' : 'toBldg') : 'toGone'; ms[k] = (ms[k] ?? 0) + 1;
        } else if (ev.type === 'outOfAmmo' || ev.type === 'outOfFuel' || ev.type === 'retreat') {
          const u = sim.state.entities[ev.entityId]; if (!u) continue; const ms = (m[u.side] ??= {});
          const k = ev.type === 'retreat' ? 'retreat_' + ev.reason : ev.type; ms[k] = (ms[k] ?? 0) + 1;
        }
      } }
    meta.stats.spent += spentDelta(g, pending, queueBefore, prodBefore, events, dt);
    out.push(...events);
  }
  return out;
}

/** 13d: change of my `spent` tally over one tick (see advance). */
function spentDelta(g: Game, pending: Command[], queueBefore: Command[],
  prodBefore: { it: { unitId: string; left: number }; left: number }[], events: GameEvent[], dt: number): number {
  const side = g.sim.state.sides[g.meta.side];
  const rejected = new Set<Command>();
  for (const ev of events) if (ev.type === 'commandRejected' && ev.command.side === g.meta.side) rejected.add(ev.command);
  let d = 0;
  // my direct commands rejected: refund their list price
  for (const c of pending) if (rejected.has(c)) d -= costOf(g, c);
  // my queue after this tick's commands (pushes / unqueues of mine), then updateQueue: k rejections from the head + ≤ 1 run
  const q: Command[] = [...queueBefore];
  for (const c of pending) {
    if (rejected.has(c)) continue;
    if (c.type === 'queue') q.push(c.cmd);
    else if (c.type === 'unqueue') q.splice(c.index, 1);
  }
  let k = 0;
  for (const ev of events) if (ev.type === 'commandRejected' && ev.command.side === g.meta.side && !pending.includes(ev.command)) k++;
  const removed = q.length - (side.queue?.length ?? 0);
  if (removed === k + 1) d += costOf(g, q[k]);
  // production: an item gone before its countdown could end was refunded (cancelled / launch building lost)
  const now = new Set(side.production ?? []);
  for (const p of prodBefore) if (!now.has(p.it as never) && p.left > dt + 1e-9) d -= g.sim.defs.units.get(p.it.unitId)?.cost ?? 0;
  return d;
}

// ---------------------------------------------------------------- command validation

function ownFormation(g: Game, id: unknown): boolean {
  return (g.sim.state.formations?.[g.meta.side] ?? []).some((f) => f.id === id);
}
/** phase 25c: shape check of a FormationTask (undefined = ok) */
function checkTask(g: Game, raw: unknown): string | undefined {
  const t = raw as Record<string, unknown> | null;
  if (!t || typeof t !== 'object') return 'task must be an object';
  switch (t.type) {
    case 'move':
      if (typeof t.x !== 'number' || typeof t.y !== 'number') return 'move task needs numeric x, y';
      if (typeof t.attack !== 'boolean') return 'move task needs attack: true|false';
      if (!['hold', 'entrench', 'clear'].includes(String(t.onArrival))) return 'move task onArrival must be hold/entrench/clear';
      return undefined;
    case 'escort': case 'supply': case 'support':
      if (t.type === 'support' && t.followDist !== undefined && !(typeof t.followDist === 'number' && t.followDist > 0)) return 'support followDist must be a positive number';
      return ownFormation(g, t.formationId) ? undefined : `task.formationId ${t.formationId} is not mine`;
    case 'bombard': // 25e
      if (typeof t.x !== 'number' || typeof t.y !== 'number') return 'bombard task needs numeric x, y';
      return undefined;
    case 'hold': return undefined;
    default: return 'task.type must be move/escort/supply/support/bombard/hold';
  }
}

function checkCommand(g: Game, raw: unknown): { cmd?: Command; err?: string } {
  if (!raw || typeof raw !== 'object') return { err: 'not an object' };
  const c = { ...(raw as Record<string, unknown>) };
  c.side ??= g.meta.side;
  if (c.side !== g.meta.side) return { err: `side must be ${g.meta.side}` };
  const { defs, state } = g.sim;
  const mineId = (id: unknown) => typeof id === 'number' && state.entities[id]?.side === g.meta.side;
  switch (c.type) {
    case 'build':
      if (!defs.towers.has(String(c.defId)) && !defs.buildings.has(String(c.defId))) return { err: `unknown def ${c.defId}` };
      if (!Number.isInteger(c.x) || !Number.isInteger(c.y)) return { err: 'x/y must be integer tiles (top-left)' };
      break;
    case 'sell': case 'upgradeEntity':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine/alive` };
      if (c.type === 'upgradeEntity' && !defs.upgrades.has(String(c.upgradeId))) return { err: `unknown upgrade ${c.upgradeId}` };
      break;
    case 'research':
      if (!defs.upgrades.has(String(c.upgradeId))) return { err: `unknown upgrade ${c.upgradeId}` };
      break;
    case 'queue': {
      // phase 12: the inner command (build / research / spawnUnit / upgradeEntity) is checked the same way
      const inner = c.cmd as { type?: string } | undefined;
      if (!inner || !['build', 'research', 'spawnUnit', 'upgradeEntity'].includes(String(inner.type))) return { err: 'queue: cmd must be build/research/spawnUnit/upgradeEntity' };
      const r = checkCommand(g, inner);
      if (!r.cmd) return { err: `queue: ${r.err}` };
      c.cmd = r.cmd;
      break;
    }
    case 'unqueue': case 'cancelProduction':
      if (!Number.isInteger(c.index) || (c.index as number) < 0) return { err: 'index must be a non-negative integer' };
      break;
    case 'spawnUnit':
      if (!defs.units.has(String(c.unitId))) return { err: `unknown unit ${c.unitId}` };
      if (c.fromId === undefined && !g.world.map.spawns.some((s) => s.id === c.spawnId && s.side === g.meta.side))
        return { err: unknownSpawnMessage(c.spawnId, g.world.map.spawns.filter((s) => s.side === g.meta.side).map((s) => s.id)) };
      if (c.fromId !== undefined && !mineId(c.fromId)) return { err: `fromId ${c.fromId} is not mine` };
      if (c.guardId !== undefined && !mineId(c.guardId)) return { err: `guardId ${c.guardId} is not mine` };
      break;
    case 'setProduction':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      c.ammoTypeId ??= null;
      break;
    case 'orderUnits': {
      if (!Array.isArray(c.ids) || !c.ids.length) return { err: 'ids must be a non-empty array' };
      // dead / foreign ids are dropped (units die between turns); only an all-bad list is rejected
      c.ids = (c.ids as unknown[]).filter((id) => mineId(id));
      if (!(c.ids as unknown[]).length) return { err: 'no ids mine/alive' };
      const o = c.order as Record<string, unknown> | undefined;
      const types = ['speed', 'matchSpeed', 'entrench', 'ambush', 'guard', 'move', 'hold', 'resupply', 'attack', 'construct', 'resume', 'bombard', 'watch'];
      if (!o || !types.includes(String(o.type))) return { err: `bad order type (${types.join('/')})` };
      if (o.type === 'ambush') o.trigger ??= {};
      if (o.type === 'speed') o.limit ??= null;
      if ((o.type === 'move' || o.type === 'entrench' || o.type === 'ambush') && (typeof o.x !== 'number' || typeof o.y !== 'number')) return { err: `${o.type}: x/y must be numbers` };
      if (o.type === 'move') o.attack = o.attack === true;
      if (o.type === 'guard' && !mineId(o.targetId)) return { err: `guard target ${o.targetId} is not mine` };
      if (o.type === 'construct' && !mineId(o.siteId)) return { err: `construction site ${o.siteId} is not mine` };
      if (o.type === 'attack') {
        const t = typeof o.targetId === 'number' ? state.entities[o.targetId] : undefined;
        if (!t || t.side === g.meta.side) return { err: `attack target ${o.targetId} is not an enemy entity` };
      }
      break;
    }
    case 'setFireTarget':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      c.point ??= null;
      break;
    case 'setRally': case 'releaseSquad':
      break;
    case 'setBuildingRally':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      c.point ??= null;
      break;
    case 'addTruck':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      break;
    case 'setStockTarget':
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      c.fraction ??= null;
      break;
    case 'setStockTypes': // phase 22a: which ammo types a depot / airfield keeps (null = automatic)
      if (!mineId(c.entityId)) return { err: `entity ${c.entityId} is not mine` };
      c.types ??= null;
      break;
    case 'embark': { // phase 20a: foot units board an own transport (costOf 0)
      if (!mineId(c.transportId)) return { err: `transport ${c.transportId} is not mine` };
      if (!Array.isArray(c.unitIds) || !c.unitIds.length) return { err: 'unitIds must be a non-empty array' };
      c.unitIds = (c.unitIds as unknown[]).filter((id) => mineId(id));
      if (!(c.unitIds as unknown[]).length) return { err: 'no unitIds mine/alive' };
      break;
    }
    case 'disembark':
      if (!mineId(c.transportId)) return { err: `transport ${c.transportId} is not mine` };
      break;
    // phase 23 supply tools (costOf 0; the sim rejects them when the world's rule is off)
    case 'attachTrucks': { // {truckIds, unitIds|null} — unitIds null / [] detaches
      if (!Array.isArray(c.truckIds) || !c.truckIds.length) return { err: 'truckIds must be a non-empty array' };
      c.truckIds = (c.truckIds as unknown[]).filter((id) => mineId(id));
      if (!(c.truckIds as unknown[]).length) return { err: 'no truckIds mine/alive' };
      if (c.unitIds === undefined) c.unitIds = null;
      if (c.unitIds !== null) {
        if (!Array.isArray(c.unitIds)) return { err: 'unitIds must be an array or null' };
        c.unitIds = (c.unitIds as unknown[]).filter((id) => mineId(id));
      }
      break;
    }
    case 'setSupplyLink': // {fromId, toId|null}: storage fromId feeds storage toId
      if (!mineId(c.fromId)) return { err: `fromId ${c.fromId} is not mine` };
      c.toId ??= null;
      if (c.toId !== null && !mineId(c.toId)) return { err: `toId ${c.toId} is not mine` };
      break;
    case 'setSupplyPriority': // {entityIds, priority: high|normal|low}
      if (!Array.isArray(c.entityIds) || !c.entityIds.length) return { err: 'entityIds must be a non-empty array' };
      c.entityIds = (c.entityIds as unknown[]).filter((id) => mineId(id));
      if (!(c.entityIds as unknown[]).length) return { err: 'no entityIds mine/alive' };
      if (!['high', 'normal', 'low'].includes(String(c.priority))) return { err: 'priority must be high/normal/low' };
      break;
    case 'pause': // phase 24c: {action: start|ready|unready}
      if (!['start', 'ready', 'unready'].includes(String(c.action))) return { err: 'action must be start/ready/unready' };
      break;
    case 'pauseRequest': // {action: ask|accept|decline}
      if (!['ask', 'accept', 'decline'].includes(String(c.action))) return { err: 'action must be ask/accept/decline' };
      break;
    case 'endByScore': // {action: ask|cancel}
      if (!['ask', 'cancel'].includes(String(c.action))) return { err: 'action must be ask/cancel' };
      break;
    case 'createFormation': // phase 25c: {name, unitIds, task?}
      if (typeof c.name !== 'string' || !c.name.trim()) return { err: 'name must be a non-empty string' };
      if (!Array.isArray(c.unitIds)) return { err: 'unitIds must be an array' };
      c.unitIds = (c.unitIds as unknown[]).filter((id) => mineId(id));
      if (!(c.unitIds as unknown[]).length) return { err: 'no unitIds mine/alive' };
      if (c.task !== undefined && c.task !== null) { const e = checkTask(g, c.task); if (e) return { err: e }; }
      break;
    case 'editFormation': // {formationId, unitIds?, name?, addIds?, removeIds?}
      if (!ownFormation(g, c.formationId)) return { err: `formationId ${c.formationId} is not mine` };
      if (c.unitIds !== undefined) {
        if (!Array.isArray(c.unitIds)) return { err: 'unitIds must be an array' };
        c.unitIds = (c.unitIds as unknown[]).filter((id) => mineId(id));
      }
      if (c.addIds !== undefined) { // 25e
        if (!Array.isArray(c.addIds)) return { err: 'addIds must be an array' };
        c.addIds = (c.addIds as unknown[]).filter((id) => mineId(id));
        if (!(c.addIds as unknown[]).length) return { err: 'no addIds mine/alive' };
      }
      if (c.removeIds !== undefined && !Array.isArray(c.removeIds)) return { err: 'removeIds must be an array' };
      break;
    case 'setJoinFormation': // 25e: {buildingId, formationId|null}
      if (!mineId(c.buildingId)) return { err: `buildingId ${c.buildingId} is not mine` };
      if (c.formationId !== null && !ownFormation(g, c.formationId)) return { err: `formationId ${c.formationId} is not mine` };
      break;
    case 'disbandFormation':
      if (!ownFormation(g, c.formationId)) return { err: `formationId ${c.formationId} is not mine` };
      break;
    case 'setFormationTask': { // {formationId, task|null}
      if (!ownFormation(g, c.formationId)) return { err: `formationId ${c.formationId} is not mine` };
      if (c.task === undefined) return { err: 'task required (object or null)' };
      const e = c.task === null ? undefined : checkTask(g, c.task);
      if (e) return { err: e };
      break;
    }
    case 'addTrigger': { // {trigger: {name?, when, then:[{formationId, task}]}}
      const tr = c.trigger as Record<string, unknown> | undefined;
      if (!tr || typeof tr !== 'object') return { err: 'trigger must be an object {name?, when, then}' };
      const w = tr.when as Record<string, unknown> | undefined;
      if (!w || typeof w !== 'object') return { err: 'when must be an object' };
      if (['arrived', 'contact', 'losses', 'ready', 'supplyLow'].includes(String(w.type))) {
        if (!ownFormation(g, w.formationId)) return { err: `when.formationId ${w.formationId} is not mine` };
        if (['losses', 'ready', 'supplyLow'].includes(String(w.type)) && !(typeof w.fraction === 'number' && w.fraction > 0 && w.fraction <= 1)) return { err: 'when.fraction must be in (0, 1]' };
        if (w.type === 'arrived' && (w.x !== undefined || w.y !== undefined) && !(typeof w.x === 'number' && typeof w.y === 'number')) return { err: 'when.x / when.y must both be numbers' };
        if (w.type === 'arrived' && w.minFraction !== undefined && !(typeof w.minFraction === 'number' && w.minFraction > 0 && w.minFraction <= 1)) return { err: 'when.minFraction must be in (0, 1]' };
      } else if (w.type === 'time') {
        if (typeof w.at !== 'number') return { err: 'when.at must be a number (seconds)' };
      } else if (w.type === 'enemyNear') {
        if (![w.x, w.y, w.radius].every((v) => typeof v === 'number')) return { err: 'when needs numeric x, y, radius' };
      } else return { err: 'when.type must be arrived/contact/losses/ready/supplyLow/time/enemyNear' };
      if (!Array.isArray(tr.then) || !tr.then.length) return { err: 'trigger.then must be a non-empty array of {formationId, task}' };
      for (const t of tr.then as Record<string, unknown>[]) {
        if (!ownFormation(g, t?.formationId)) return { err: `then.formationId ${t?.formationId} is not mine` };
        const e = checkTask(g, t.task);
        if (e) return { err: e };
      }
      break;
    }
    case 'removeTrigger':
      if (!(state.triggers?.[g.meta.side] ?? []).some((t) => t.id === c.triggerId)) return { err: `triggerId ${c.triggerId} is not mine` };
      break;
    default:
      return { err: `unknown command type ${c.type}` };
  }
  return { cmd: c as unknown as Command };
}

// ---------------------------------------------------------------- report

const r0 = (n: number) => Math.round(n);
const pct = (a: number, b: number) => r0((100 * a) / Math.max(1e-9, b));
const inc = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const fmtCounts = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}${v > 1 ? '×' + v : ''}`).join(' ') || '-';

function report(g: Game, events: GameEvent[], before: Record<number, Entity>, rejectedPre: string[], full: boolean): string {
  const { sim, world, meta } = g;
  const me = meta.side, opp = opponentOf(me);
  const ctx = makeStatContext(world, sim.defs, sim.grid, sim.state);
  const ents = Object.values(sim.state.entities);
  const view = buildAiView(sim, me);
  const lines: string[] = [];
  const hqOf = (s: Side) => ents.find((e) => e.side === s && sim.defs.buildings.get(e.defId)?.kind === 'hq');
  const seen = world.rules.fog !== 'off' ? computeVisibility(sim, me, world.rules.fog).entities : null;
  const visible = (e: Entity) => e.side === me || !seen || seen.has(e.id);
  const ammoPct = (e: Entity) => {
    const cap = entityStat(ctx, e, 'ammoCapacity');
    if (!(cap > 0) || sim.defs.buildings.get(e.defId)?.kind === 'factory') return '';
    let a = 0; for (const k in e.ammo) a += e.ammo[k];
    return ` a${pct(a, cap)}`;
  };
  const hpPct = (e: Entity) => pct(e.hp, entityStat(ctx, e, 'hp'));
  const eh = hqOf(opp);
  lines.push(`t=${sim.state.time.toFixed(0)} ${outcomeFor(sim.state.outcome, me)} | money ${r0(sim.state.sides[me].money)} +${view.income}/s | HQ ${hqOf(me) ? hpPct(hqOf(me)!) : 0}%` +
    ` | enemy HQ ${eh && visible(eh) ? hpPct(eh) + '%' : eh ? '?' : 'DEAD'}` +
    (sim.state.sides[me].researching.length ? ` | researching ${sim.state.sides[me].researching.map((r) => `${r.upgradeId}(${r0(r.remaining)}s)`).join(',')}` : '') +
    (sim.state.sides[me].researched.length ? ` | done ${sim.state.sides[me].researched.join(',')}` : ''));

  // my structures
  const sdesc = (e: Entity) => {
    let s = `${e.defId}#${e.id}@${e.tile!.x},${e.tile!.y}`;
    const hp = hpPct(e); if (hp < 100) s += ` hp${hp}`;
    if (e.buildRemaining > 0) s += ` BUILD${r0(e.buildRemaining)}s`;
    s += ammoPct(e);
    if (sim.defs.buildings.get(e.defId)?.kind === 'factory') {
      let a = 0; for (const k in e.ammo) a += e.ammo[k];
      s += ` stock${pct(a, entityStat(ctx, e, 'storage'))}%${e.producing ? '[' + e.producing + ']' : ''} trucks${e.trucks?.length ?? 0}`;
    }
    const guards = ents.filter((u) => u.guardOf === e.id).length; if (guards) s += ` g${guards}`;
    if (e.upgrades.length) s += ` +${e.upgrades.join('+')}`;
    if (e.supplyLink !== undefined) s += ` feeds#${e.supplyLink}`; // phase 23
    if (e.supplyPriority) s += ` prio:${e.supplyPriority}`;
    return s;
  };
  const myS = ents.filter((e) => e.side === me && e.kind !== 'unit');
  lines.push(`MY STRUCT(${myS.length}): ` + myS.map(sdesc).join('; '));

  const stor = myS.filter((e) => ['depot', 'airfield'].includes(sim.defs.buildings.get(e.defId)?.kind ?? '') && e.buildRemaining <= 0);
  if (stor.length) lines.push(depotsLine(stor.map((e) => ({ id: e.id, defId: e.defId, x: e.tile!.x, y: e.tile!.y, ammo: e.ammo, cap: entityStat(ctx, e, 'storage') }))));

  // my units
  const myU = ents.filter((e) => e.side === me && e.kind === 'unit');
  const supply = myU.filter((e) => sim.defs.units.get(e.defId)?.behavior === 'supply');
  const combat = myU.filter((e) => sim.defs.units.get(e.defId)?.behavior !== 'supply');
  const udesc = (e: Entity) => {
    let s = `${e.defId}#${e.id}@${r0(e.x)},${r0(e.y)} ${e.state ?? ''}`;
    const hp = hpPct(e); if (hp < 100) s += ` hp${hp}`;
    s += ammoPct(e);
    const fcap = sim.defs.units.get(e.defId)?.fuel ?? 0;
    if (e.fuel !== undefined && fcap > 0 && e.fuel < fcap) s += ` f${pct(e.fuel, fcap)}`;
    if (e.order) s += ` ${e.order.type}${'dug' in e.order && e.order.dug ? '-dug' : ''}${e.order.type === 'ambush' && e.order.sprung ? '-SPRUNG' : ''}`;
    if (e.guardOf) s += ` guard#${e.guardOf}`;
    if (e.speedLimit) s += ` v${e.speedLimit.toFixed(2)}`;
    if (e.retreatReason) s += ` ret:${e.retreatReason}`;
    if (e.supplyPriority) s += ` prio:${e.supplyPriority}`; // phase 23
    return s;
  };
  if (combat.length <= 14 || full) lines.push(`MY UNITS(${combat.length}): ` + (combat.map(udesc).join('; ') || '-'));
  else {
    const by: Record<string, Entity[]> = {};
    for (const e of combat) (by[e.defId] ??= []).push(e);
    lines.push(`MY UNITS(${combat.length}): ` + Object.entries(by).map(([d, l]) => {
      const st: Record<string, number> = {};
      for (const e of l) inc(st, (e.state ?? '?') + (e.order ? '/' + e.order.type : '') + (e.guardOf ? '/guard' : ''));
      const cx = r0(l.reduce((a, e) => a + e.x, 0) / l.length), cy = r0(l.reduce((a, e) => a + e.y, 0) / l.length);
      return `${d}×${l.length} ~${cx},${cy} [${fmtCounts(st)}] ids ${l.map((e) => e.id).join(',')}`;
    }).join('; '));
  }
  // playtest patch (phase 25): truck ids are needed for supply formations / attachTrucks; mark formation members with f<id>
  lines.push(`trucks ${supply.length}: ${fmtCounts(Object.fromEntries(Object.entries(supply.reduce((o, e) => { inc(o, e.state ?? '?'); return o; }, {} as Record<string, number>))))}` +
    (supply.length ? ` | ids ${supply.map((e) => `${e.id}${e.formation !== undefined ? 'f' + e.formation : ''}`).join(',')}` : ''));
  // phase 23: heavy trucks, attached trucks, supply links
  const heavy = supply.filter((e) => sim.defs.units.get(e.defId)?.bulkOnly);
  if (heavy.length) lines.push(`HEAVY: ` + heavy.map((e) => `#${e.id}@${r0(e.x)},${r0(e.y)} ${e.state ?? ''}${e.deliverToId != null ? '→#' + e.deliverToId : ''}`).join('; '));
  const att = supply.filter((e) => e.attachedTo?.length);
  if (att.length) lines.push(`ATTACHED: ` + att.map((e) => {
    let cargo = 0; for (const k in e.ammo) cargo += e.ammo[k];
    return `${e.defId}#${e.id}@${r0(e.x)},${r0(e.y)} ${e.state ?? ''} cargo${r0(cargo)} → [${e.attachedTo!.join(',')}]`;
  }).join('; '));
  const links = myS.filter((e) => e.supplyLink !== undefined);
  if (links.length) lines.push(`LINKS: ` + links.map((e) => `${e.defId}#${e.id} → ${sim.state.entities[e.supplyLink!]?.defId ?? '?'}#${e.supplyLink}`).join('; '));

  // enemy
  const eS = ents.filter((e) => e.side === opp && e.kind !== 'unit' && visible(e));
  lines.push(`ENEMY STRUCT(${eS.length}${seen ? ' visible' : ''}): ` + eS.map((e) => {
    let s = `${e.defId}#${e.id}@${e.tile!.x},${e.tile!.y}`;
    const hp = hpPct(e); if (hp < 100) s += ` hp${hp}`;
    if (e.buildRemaining > 0) s += ' BUILD';
    const guards = ents.filter((u) => u.guardOf === e.id).length; if (guards) s += ` g${guards}`;
    return s;
  }).join('; '));
  const eU = ents.filter((e) => e.side === opp && e.kind === 'unit' && visible(e) && sim.defs.units.get(e.defId)?.behavior !== 'supply');
  const clusters: { x: number; y: number; n: number; t: Record<string, number>; st: Record<string, number> }[] = [];
  for (const e of eU) {
    let c = clusters.find((c) => Math.hypot(c.x / c.n - e.x, c.y / c.n - e.y) <= 5);
    if (!c) { c = { x: 0, y: 0, n: 0, t: {}, st: {} }; clusters.push(c); }
    c.x += e.x; c.y += e.y; c.n++; inc(c.t, e.defId); inc(c.st, (e.state ?? '?') + (e.guardOf ? '/guard' : ''));
  }
  clusters.sort((a, b) => b.n - a.n);
  // phase 20a: transports carrying / waiting for passengers
  const tr = ents.filter((e) => e.side === me && e.carrying !== undefined);
  if (tr.length) lines.push('ABOARD: ' + tr.map((t) => `${t.defId}#${t.id}@${r0(t.x)},${r0(t.y)} [${t.carrying!.map((id) => `${sim.state.embarked?.[id]?.defId ?? '?'}#${id}`).join(' ') || 'waiting'}]`).join('; '));
  lines.push(`ENEMY UNITS(${eU.length}): ` + (clusters.slice(0, 16).map((c) => `@${r0(c.x / c.n)},${r0(c.y / c.n)} ${fmtCounts(c.t)} [${fmtCounts(c.st)}]`).join('; ') || '-'));

  // events
  const lost: Record<string, number> = {}, killed: Record<string, number> = {};
  const misc: string[] = [];
  const rej: string[] = [...rejectedPre];
  const tally: Record<string, number> = {};
  // playtest patch: artillery accounting. After an artillery_shells impact, the damage events that follow (same impact
  // call) to MY entities are counted as artillery damage to own side (the opponent has no artillery unless it shows up).
  let artImpact = false; let ffDmg = 0, ffHits = 0, ffKills = 0, myArtShots = 0, enemyArtShots = 0;
  const ffVictims: Record<string, number> = {};
  for (const ev of events) {
    if (ev.type === 'shot' && (ev.weaponId === 'howitzer_gun' || ev.weaponId === 'battery_gun')) {
      const src = sim.state.entities[ev.sourceId] ?? before[ev.sourceId];
      if (src?.side === me) myArtShots++; else enemyArtShots++;
    }
    if (ev.type === 'impact') artImpact = ev.ammoTypeId === 'artillery_shells';
    else if (ev.type === 'damage') {
      const v = sim.state.entities[ev.entityId] ?? before[ev.entityId];
      if (artImpact && v?.side === me) { ffDmg += ev.amount; ffHits++; inc(ffVictims, v.defId + '#' + v.id); }
    } else if (ev.type === 'destroyed') { if (artImpact && ev.side === me) ffKills++; }
    else artImpact = false;
  }
  if (myArtShots || ffHits || enemyArtShots) misc.push(`ARTY myShots ${myArtShots} enemyShots ${enemyArtShots} | own-side arty dmg ${r0(ffDmg)} in ${ffHits} hits, kills ${ffKills} [${fmtCounts(ffVictims)}]`);
  for (const ev of events) {
    switch (ev.type) {
      case 'destroyed':
        if (ev.side === me) { inc(lost, ev.defId + (ev.cause === 'fuel' ? '(crash)' : ev.cause === 'transport' ? '(aboard)' : '') + (process.env.DUEL_LOSSPOS ? `@${Math.round(ev.x)},${Math.round(ev.y)}` : '')); inc(meta.stats.losses, ev.defId); }
        else { inc(killed, ev.defId); inc(meta.stats.kills, ev.defId); }
        break;
      case 'commandRejected':
        if (ev.command.side === me) {
          const { side: _s, ...c } = ev.command as Command & Record<string, unknown>;
          rej.push(`${JSON.stringify(c)} → ${ev.reason}`); meta.stats.rejected++;
        } else if (meta.selfplay) {
          // self-play: the opponent's commands are mine too — show their sim rejections
          const { side: s, ...c } = ev.command as Command & Record<string, unknown>;
          rej.push(`[${s}] ${JSON.stringify(c)} → ${ev.reason}`);
        }
        break;
      case 'retreat': case 'rearmed': case 'outOfFuel': case 'outOfAmmo': case 'departed': {
        const e = sim.state.entities[ev.entityId] ?? before[ev.entityId];
        if (e?.side === me) inc(tally, `${ev.type}${'reason' in ev ? ':' + ev.reason : ''} ${e.defId}`);
        break;
      }
      case 'ambushSprung': misc.push(`${ev.side === me ? 'MY' : 'ENEMY'} ambush sprung @${r0(ev.x)},${r0(ev.y)}`); break;
      case 'researched': if (ev.side === me) misc.push(`researched ${ev.upgradeId}`); break;
      case 'built': { const e = sim.state.entities[ev.entityId]; if (e?.side === me) misc.push(`built ${e.defId}#${e.id}`); else if (e && enemyBuiltVisible(seen, e.id)) inc(tally, `enemy built ${e.defId}`); break; }
      case 'outcome': misc.push(`OUTCOME ${outcomeFor(ev.outcome, me)}`); break;
      case 'triggerFired': if (ev.side === me || meta.selfplay) misc.push((ev.side === me ? '' : '[' + ev.side + '] ') + triggerFiredText(ev.triggerId, ev.overrides)); break;
      default: break;
    }
  }
  // phase 25c: own formations and operation triggers (only when there are any)
  const myF = sim.state.formations?.[me] ?? [], myT = sim.state.triggers?.[me] ?? [];
  if (myF.length || myT.length) {
    const fname = (id: number) => { const f = (sim.state.formations?.[me] ?? []).find((x) => x.id === id); return f ? `${f.name}#${f.id}` : `#${id}(gone)`; };
    const taskStr = (t: FormationTask | null): string => {
      if (!t) return 'none';
      switch (t.type) {
        case 'move': return `move ${r0(t.x)},${r0(t.y)} ${t.attack ? 'attack' : 'avoid'} then ${t.onArrival}${t.onArrival === 'clear' ? ' r' + (t.radius ?? '?') : ''}`;
        case 'hold': return 'hold';
        case 'bombard': return `bombard ${r0(t.x)},${r0(t.y)}`;
        case 'support': return `support ${fname(t.formationId)}${t.followDist !== undefined ? ' follow ' + r0(t.followDist) : ''}`;
        default: return `${t.type} ${fname(t.formationId)}`;
      }
    };
    const condStr = (w: Trigger['when']): string => {
      switch (w.type) {
        case 'arrived': return `${fname(w.formationId)} arrived` + (w.x !== undefined && w.y !== undefined ? ` at ${r0(w.x)},${r0(w.y)}` : '') +
          (w.minFraction !== undefined ? ` ${r0(w.minFraction * 100)}%` : '');
        case 'contact': return `${fname(w.formationId)} contact`;
        case 'losses': return `${fname(w.formationId)} losses>=${r0(w.fraction * 100)}%`;
        case 'ready': return `${fname(w.formationId)} ready>=${r0(w.fraction * 100)}%`;
        case 'supplyLow': return `${fname(w.formationId)} supply<${r0(w.fraction * 100)}%`;
        case 'time': return `t>=${r0(w.at)}s`;
        case 'enemyNear': return `enemy near ${r0(w.x)},${r0(w.y)} r${r0(w.radius)}`;
      }
    };
    const fl = myF.map((f) => {
      const ms = f.unitIds.map((id) => sim.state.entities[id]).filter((e): e is Entity => !!e);
      const comp: Record<string, number> = {};
      for (const e of ms) inc(comp, e.defId);
      const cc = formationCentre(sim.state, f), cx = cc?.x ?? 0, cy = cc?.y ?? 0;
      const goal = f.task?.type === 'move' ? ` goal ${r0(f.task.x)},${r0(f.task.y)}` : f.goal ? ` goal ${r0(f.goal.x)},${r0(f.goal.y)}` : '';
      const joins = Object.values(sim.state.entities).filter((b) => b.joinFormation === f.id && b.side === me).map((b) => b.id); // 25e
      return `${f.name}#${f.id} [${ms.length}: ${fmtCounts(comp)}] ${f.status} task ${taskStr(f.task)}` + (cc ? ` @${r0(cx)},${r0(cy)}` : '') + goal +
        (f.status === 'engaged' && f.contact ? ` contact@${r0(f.contact.x)},${r0(f.contact.y)}` : '') +
        (f.note ? ` (${f.note})` : '') + (joins.length ? ` joins-from ${joins.join(',')}` : '');
    });
    lines.push(`FORMATIONS(${myF.length}): ` + (fl.join('; ') || '-'));
    if (myT.length) lines.push(`TRIGGERS(${myT.length}): ` + myT.map((t) => `T${t.id}${t.name ? ' "' + t.name + '"' : ''} when ${condStr(t.when)} -> ${t.then.map((x) => `${fname(x.formationId)}: ${taskStr(x.task)}`).join(', ')} [${t.firedAt !== undefined ? 'fired t=' + r0(t.firedAt) : 'waiting'}]`).join('; '));
  }
  lines.push(`EVENTS: lost ${fmtCounts(lost)} | killed ${fmtCounts(killed)}` + (misc.length ? ' | ' + misc.join('; ') : '') +
    (Object.keys(tally).length ? ' | ' + fmtCounts(tally) : ''));
  if (rej.length) lines.push('REJECTED: ' + rej.join(' ;; '));

  // compact AiView bits
  const vbits: string[] = [];
  vbits.push(`towerSpots ${view.spots.tower.map((s) => `${s.x},${s.y}(s${s.s})`).join(' ')}`);
  vbits.push(`res ${view.spots.resource.map((r) => r.def + ':' + r.at.map((a) => a.join(',')).join(' ')).join(' ')}`);
  vbits.push(`bldg ${view.spots.building.map((b) => `${b.w}x${b.h}:` + b.at.map((a) => a.join(',')).join(' ')).join(' ')}`);
  if (Object.keys(view.ammoNeed).length) vbits.push(`ammoNeed ${JSON.stringify(view.ammoNeed)}`);
  if (view.needsLab && !view.hasLab) vbits.push('research needs a lab (none)');
  if (view.fuel) vbits.push(`fuel u${view.fuel.units} low${view.fuel.low} dry${view.fuel.dry} stock${view.fuel.stock}`);
  if (full) vbits.push(`research ${view.research.map((r) => `${r.id}:${r.cost}`).join(' ')} | units ${view.units.map((u) => `${u.id}:${u.cost}${u.needs ? '@' + u.needs : ''}`).join(' ')} | towers ${view.towers.map((t) => `${t.id}:${t.cost}`).join(' ')}`);
  lines.push('VIEW: ' + vbits.join(' | '));
  if (scoreRulesOn(world.rules) || sim.state.pause) {
    // phase 24c: score (killed/lost/assets/total), time left of the limit, pause state, "Enough" requests
    const sc = (s2: Side) => { const b = scoreOf(sim, s2); return `${s2 === me ? 'me' : 'opp'} ${r0(b.total)} (kill ${r0(b.killed)} lost ${r0(b.lost)} assets ${r0(b.assets)})`; };
    const p = sim.state.pause, lim = world.rules.limit.time;
    lines.push(`SCORE: ${sc(me)} | ${sc(opp)}` + (lim > 0 ? ` | time left ${r0(Math.max(0, lim - sim.state.time))}s of ${lim}` : '') +
      (world.rules.planning.enabled ? ` | pause budget me ${r0(sim.state.pauseBudget?.[me] ?? world.rules.planning.budget)}s opp ${r0(sim.state.pauseBudget?.[opp] ?? world.rules.planning.budget)}s` : '') +
      (p ? ` | PAUSED ${p.kind}${p.by ? ' by ' + (p.by === me ? 'me' : 'opp') : ''} ready me=${p.ready[me]} opp=${p.ready[opp]}${p.left !== undefined ? ' left ' + r0(p.left) + 's' : ''}${p.extendBy ? ' extend asked by ' + (p.extendBy === me ? 'me' : 'opp') : ''}` : '') +
      (sim.state.pauseRequest ? ` | pause requested by ${sim.state.pauseRequest === me ? 'me' : 'opp'}` : '') +
      (sim.state.endRequest?.length ? ` | Enough asked by ${sim.state.endRequest.map((x) => (x === me ? 'me' : 'opp')).join('+')}` : '') +
      (sim.state.endedBy ? ` | ENDED BY ${sim.state.endedBy}` : ''));
  }
  lines.push(`TOTAL: killed ${Object.values(meta.stats.kills).reduce((a, b) => a + b, 0)} lost ${Object.values(meta.stats.losses).reduce((a, b) => a + b, 0)} (${fmtCounts(meta.stats.losses)}) spent ${r0(meta.stats.spent)} enemyMoney ${r0(sim.state.sides[opp].money)}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- map

const GLYPH: Record<string, string> = {
  hq: 'H', ammo_factory: 'F', refinery: 'R', barracks: 'B', extractor: 'X', mg_nest: 'M', cannon_tower: 'C', flak_tower: 'A',
  missile_tower: 'S', depot: 'D', lab: 'L', munitions_plant: 'P', airfield: 'W', field_depot: 'd', at_post: 'T',
};
function drawMap(g: Game, box?: number[]): string {
  const { sim, world, meta } = g;
  const rows = world.map.rows.map((r) => r.split(''));
  const seen = world.rules.fog !== 'off' ? computeVisibility(sim, meta.side, world.rules.fog).entities : null;
  for (const e of Object.values(sim.state.entities)) {
    if (e.side !== meta.side && seen && !seen.has(e.id)) continue;
    const mine = e.side === meta.side;
    if (e.tile) {
      const ch = GLYPH[e.defId] ?? '?';
      for (let y = e.tile.y; y < e.tile.y + e.tile.h; y++) for (let x = e.tile.x; x < e.tile.x + e.tile.w; x++) rows[y][x] = mine ? ch : ch.toLowerCase();
    } else if (sim.defs.units.get(e.defId)?.behavior !== 'supply') {
      const x = Math.floor(e.x), y = Math.floor(e.y);
      if (rows[y]?.[x] !== undefined) rows[y][x] = mine ? '*' : '!';
    }
  }
  const [x0, y0, x1, y1] = box && box.length === 4 ? box : [0, 0, world.map.width - 1, world.map.height - 1];
  const out: string[] = ['    ' + Array.from({ length: x1 - x0 + 1 }, (_, i) => ((x0 + i) % 10).toString()).join('')];
  for (let y = y0; y <= y1; y++) out.push(String(y).padStart(3) + ' ' + rows[y].slice(x0, x1 + 1).join(''));
  out.push('UPPER = mine, lower = enemy; * my unit, ! enemy unit; ' + Object.entries(GLYPH).map(([k, v]) => v + '=' + k).join(' '));
  return out.join('\n');
}

// ---------------------------------------------------------------- commands

function snapshot(sim: Simulation): Record<number, Entity> {
  const o: Record<number, Entity> = {};
  for (const e of Object.values(sim.state.entities)) o[e.id] = { ...e };
  return o;
}

function costOf(g: Game, c: Command): number {
  const { defs } = g.sim;
  switch (c.type) {
    case 'build': return (defs.towers.get(c.defId) ?? defs.buildings.get(c.defId))?.cost ?? 0;
    case 'spawnUnit': return defs.units.get(c.unitId)?.cost ?? 0;
    case 'upgradeEntity': case 'research': return defs.upgrades.get(c.upgradeId)?.cost ?? 0;
    case 'addTruck': {
      const e = g.sim.state.entities[c.entityId];
      const tu = e && defs.buildings.get(e.defId)?.truckUnit;
      return tu ? defs.units.get(tu)?.cost ?? 0 : 0;
    }
    default: return 0;
  }
}

function main(): void {
  if (cmd === 'init') {
    const worldPath = args[1];
    const out = strOpt('--out');
    if (!worldPath || !out) { console.error('usage: init <world.json> --side player --seed N --out <dir>'); process.exit(1); }
    const side = (strOpt('--side') ?? 'player') as Side;
    const seed = numOpt('--seed', 1);
    mkdirSync(out, { recursive: true });
    const world = loadWorld(worldPath);
    const fog = strOpt('--fog');
    const lim = numOpt('--limit', 0); // phase 24c: game time limit, score verdict
    if (lim > 0) world.rules.limit = { time: lim, onTime: 'score' };
    if (args.includes('--planning')) world.rules.planning.enabled = true;
    if (fog === 'off' || fog === 'territory' || fog === 'vision') world.rules.fog = fog;
    writeFileSync(join(out, 'world.json'), JSON.stringify(world));
    const sim = new Simulation(world, seed);
    const meta: Meta = {
      side, seed, nextThinkAt: Math.min(3, world.ai.thinkInterval), ai: null,
      stats: { kills: {}, losses: {}, rejected: 0, aiCommands: 0, spent: 0 }, log: [],
      ...(args.includes('--selfplay') ? { selfplay: true } : {}),
    };
    const g: Game = { dir: out, world: loadWorld(join(out, 'world.json')), sim, meta, ai: newAi() };
    saveGame(g);
    if (!existsSync(join(out, 'log.md'))) writeFileSync(join(out, 'log.md'), `# Duel log: ${worldPath} side ${side} seed ${seed}\n\n`);
    console.log(report(g, [], {}, [], true));
    return;
  }
  if (cmd === 'step') {
    const g = openGame(args[1]);
    const cmdsPath = strOpt('--cmds');
    const pre: string[] = [];
    const mineQueued: Command[] = [];
    if (cmdsPath) {
      const inline = /^\s*[[{]/.test(cmdsPath);
      const text = inline ? cmdsPath : readFileSync(cmdsPath, 'utf8');
      const raw = JSON.parse(text) as unknown;
      for (const r of Array.isArray(raw) ? raw : [raw]) {
        const { cmd: c, err } = checkCommand(g, r);
        if (!c) { pre.push(`${JSON.stringify(r)} → (duel) ${err}`); continue; }
        g.sim.enqueue(c);
        mineQueued.push(c);
        g.meta.log.push({ tick: g.sim.state.tick, cmd: c });
        g.meta.stats.spent += costOf(g, c);
      }
      if (inline) writeFileSync(join(g.dir, `cmds-${g.sim.state.tick}.json`), text);
      else copyFileSync(cmdsPath, join(g.dir, `cmds-${g.sim.state.tick}.json`));
    }
    const enemyPath = strOpt('--cmds-enemy');
    if (enemyPath) {
      if (!g.meta.selfplay) { console.error('--cmds-enemy needs a game started with init --selfplay'); process.exit(1); }
      const inline = /^\s*[[{]/.test(enemyPath);
      const text = inline ? enemyPath : readFileSync(enemyPath, 'utf8');
      const raw = JSON.parse(text) as unknown;
      const mySide = g.meta.side;
      g.meta.side = opponentOf(mySide);
      try {
        for (const r of Array.isArray(raw) ? raw : [raw]) {
          const { cmd: c, err } = checkCommand(g, r);
          if (!c) { pre.push(`[${g.meta.side}] ${JSON.stringify(r)} → (duel) ${err}`); continue; }
          g.sim.enqueue(c);
          g.meta.log.push({ tick: g.sim.state.tick, cmd: c });
        }
      } finally { g.meta.side = mySide; }
      writeFileSync(join(g.dir, `cmds-enemy-${g.sim.state.tick}.json`), text);
    }
    const before = snapshot(g.sim);
    const events = advance(g, numOpt('--sec', 30), mineQueued);
    const text = report(g, events, before, pre, args.includes('--full'));
    saveGame(g);
    console.log(text);
    return;
  }
  if (cmd === 'map') {
    const g = openGame(args[1]);
    console.log(drawMap(g, args.slice(2, 6).map(Number)));
    return;
  }
  if (cmd === 'view') {
    const g = openGame(args[1]);
    console.log(JSON.stringify(buildAiView(g.sim, (strOpt('--as') as Side | undefined) ?? g.meta.side)));
    return;
  }
  if (cmd === 'status') {
    // self-play: the step report header/army/trucks lines from either side's point of view (no events, nothing saved)
    const g = openGame(args[1]);
    const as = strOpt('--as') as Side | undefined;
    if (as) g.meta.side = as;
    console.log(report(g, [], {}, [], args.includes('--full')));
    return;
  }
  if (cmd === 'selftest') {
    // A: one continuous run with the AI on both... (the opponent AI only); B: the same through save/load every 7 s.
    const world = loadWorld(args[1]);
    const seed = numOpt('--seed', 1), secs = numOpt('--sec', 120);
    const dir = join(process.env.TMPDIR ?? '/tmp', `duel-selftest-${process.pid}`);
    const mk = (d: string): Game => {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'world.json'), JSON.stringify(world));
      const g: Game = { dir: d, world, sim: new Simulation(world, seed), meta: {
        side: 'player', seed, nextThinkAt: Math.min(3, world.ai.thinkInterval), ai: null,
        stats: { kills: {}, losses: {}, rejected: 0, aiCommands: 0, spent: 0 }, log: [] }, ai: newAi() };
      saveGame(g);
      return g;
    };
    const a = mk(dir + '-a');
    advance(a, secs);
    mk(dir + '-b');
    for (let t = 0; t < secs - 1e-6; t += 7) {
      const g = openGame(dir + '-b');
      advance(g, Math.min(7, secs - t));
      saveGame(g);
    }
    const b = openGame(dir + '-b');
    const ha = stateHash(a.sim.state), hb = stateHash(b.sim.state);
    console.log(`continuous t=${a.sim.state.time} hash ${ha} entities ${Object.keys(a.sim.state.entities).length} aiCmds ${a.meta.stats.aiCommands}`);
    console.log(`save/load  t=${b.sim.state.time} hash ${hb} entities ${Object.keys(b.sim.state.entities).length} aiCmds ${b.meta.stats.aiCommands}`);
    console.log(ha === hb && JSON.stringify(dumpAi(a.ai)) === JSON.stringify(b.meta.ai) ? 'OK: exact round-trip' : 'MISMATCH');
    return;
  }
  console.error('usage: duel.ts init|step|map|view|selftest ... (see header)');
  process.exit(1);
}

main();

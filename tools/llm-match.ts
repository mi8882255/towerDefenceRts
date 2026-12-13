/**
 * LLM vs LLM match runner: both sides of a world are played by LlmAi (OpenAI-compatible endpoint),
 * headless. The simulation is paused while the sides think (deterministic pacing). After each game both
 * sides write short lessons that are fed into their next game's prompt.
 *
 *   npm run match -- [--games 5] [--hours 2] [--max-game 1800] [--think 20] [--world file.json]
 *                    [--out DIR] [--seed0 101] [--timeout 90] [--keep-lessons] [--endpoint URL] [--model ID]
 *                    [--limit S]   (game time limit, the game ends by score)
 *                    [--scripted player|enemy]   (that side = built-in ScriptedAi, the other = LLM)
 *
 * The API key is read at run time from ~/.config/ask-local/omlx.key (or env LLM_KEY / LLM_KEY_FILE); it is never logged.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import type { Side, World } from '../src/core/schema';
import type { Command, GameEvent } from '../src/core/types';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { buildAiView } from '../src/ai/view';
import { ScriptedAi } from '../src/ai/scripted';
import { LlmAi } from '../src/ai/llm';
import { apiUrl, authHeaders, fetchTransport } from '../src/ai/transport';
import type { AiDecision } from '../src/ai/types';
import { respondToPause } from '../src/ai/pause';
import { scoreOf } from '../src/core/score';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name: string, def: string): string => { const i = args.indexOf(name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def; };
const GAMES = Number(opt('--games', '5'));
const HOURS = Number(opt('--hours', '2'));
const LIMIT = Number(opt('--limit', '0')); // phase 24c: game time limit, score verdict (rules.limit)
const MAX_GAME = Math.max(Number(opt('--max-game', '1800')), LIMIT > 0 ? LIMIT + 1 : 0);
const THINK = Number(opt('--think', '20'));
const SEED0 = Number(opt('--seed0', '101'));
const TIMEOUT_MS = Number(opt('--timeout', '90')) * 1000;
const ENDPOINT = opt('--endpoint', 'http://10.110.110.3:8000');
const MODEL = opt('--model', 'DeepSeek-V4.1-Flash-1017-oQ4e-mtp');
const OUT = opt('--out', '/private/tmp/claude-501/s/457103792472/scratchpad/match');
const WORLD = opt('--world', resolve(here, '../src/content/default-world.json'));
const KEEP = args.includes('--keep-lessons');
/** --scripted <side>: that side is played by the built-in ScriptedAi (on world.ai.thinkInterval), the other by the LLM */
const SCRIPTED = opt('--scripted', '') as Side | '';
/** --reasoning none|low|...: sent as reasoning_effort (local reasoning models that spend the token budget thinking) */
const REASONING = opt('--reasoning', '');
const SIDES: Side[] = ['player', 'enemy'];

const keyFile = process.env.LLM_KEY_FILE ?? join(homedir(), '.config/ask-local/omlx.key');
const API_KEY = (process.env.LLM_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : '')).trim();
const primer = readFileSync(resolve(here, 'llm-primer.md'), 'utf8');
const transport = fetchTransport();
mkdirSync(OUT, { recursive: true });
const lessonsFile = join(OUT, 'lessons.json');
let lessons: Record<Side, string[]> = { player: [], enemy: [] };
if (KEEP && existsSync(lessonsFile)) lessons = JSON.parse(readFileSync(lessonsFile, 'utf8'));
const lessonsHistory: Record<Side, string[][]> = { player: [], enemy: [] };

const t0Wall = Date.now();
const deadline = t0Wall + HOURS * 3600 * 1000;
const say = (s: string) => console.log(`[${((Date.now() - t0Wall) / 60000).toFixed(1)}m] ${s}`);
const inc = (m: Record<string, number>, k: string, n = 1) => { m[k] = (m[k] ?? 0) + n; };
const top = (m: Record<string, number>, n = 8) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n);

function loadWorld(): World {
  const r = validateWorld(JSON.parse(readFileSync(WORLD, 'utf8')));
  if (!r.ok || !r.world) throw new Error(`invalid world: ${r.errors.join('; ')}`);
  if (LIMIT > 0) r.world.rules.limit = { time: LIMIT, onTime: 'score' };
  return r.world;
}

interface Entry {
  t: number; side: Side; source?: string; latencyMs?: number; error?: string;
  commands: Command[]; dropped: string[]; say?: string; simRejected: string[];
}
interface SideStats {
  thinks: number; fallbacks: number; latencySum: number; latencyN: number; errors: Record<string, number>;
  dropped: Record<string, number>; simRejected: Record<string, number>;
  built: Record<string, number>; sent: Record<string, number>; research: Record<string, number>; orders: Record<string, number>; other: Record<string, number>;
  taunts: { t: number; text: string }[];
}
const newStats = (): SideStats => ({ thinks: 0, fallbacks: 0, latencySum: 0, latencyN: 0, errors: {}, dropped: {}, simRejected: {}, built: {}, sent: {}, research: {}, orders: {}, other: {}, taunts: [] });
const norm = (r: string) => r.replace(/\d+/g, 'N').replace(/'[^']*'/g, "'X'").slice(0, 90);

async function playGame(n: number, seed: number) {
  const world = loadWorld();
  const sim = new Simulation(world, seed);
  const gameDir = join(OUT, `game${n}`);
  mkdirSync(gameDir, { recursive: true });
  const thinkLog = join(gameDir, 'thinks.jsonl');
  writeFileSync(thinkLog, '');
  let rs = seed >>> 0 || 1;
  const rnd = () => ((rs = (rs * 1664525 + 1013904223) >>> 0) / 4294967296);
  const ai = {} as Record<Side, LlmAi>;
  const scripted = SCRIPTED ? new ScriptedAi({ language: 'English', random: rnd, tauntChance: 0 }) : null;
  let nextScripted = Math.min(3, world.ai.thinkInterval);
  const llmSides = SIDES.filter((s) => s !== SCRIPTED);
  for (const side of SIDES) {
    ai[side] = new LlmAi({
      side, sim,
      settings: { endpoint: ENDPOINT, model: MODEL, apiKey: API_KEY, language: 'English', timeoutMs: TIMEOUT_MS },
      transport, fallback: new ScriptedAi({ language: 'English', random: rnd, tauntChance: 0 }),
      primer, lessons: lessons[side], temperature: 0.7, ...(REASONING ? { extraBody: { reasoning_effort: REASONING } } : {}),
    });
  }
  const st: Record<Side, SideStats> = { player: newStats(), enemy: newStats() };
  const entryOf = new Map<Command, Entry>();
  const lastDecisions: Record<Side, string[]> = { player: [], enemy: [] };
  const lostBy: Record<Side, Record<string, number>> = { player: {}, enemy: {} };
  const killedBy: Record<Side, Record<string, number>> = { player: {}, enemy: {} };
  const timeline: Record<string, unknown>[] = [];
  const rejectedLog: Record<Side, string[]> = { player: [], enemy: [] };
  const minuteEvents: string[] = [];
  const tickRate = world.rules.tickRate;
  const countSide = (side: Side) => {
    const c = { towers: 0, buildings: 0, units: 0, supply: 0, air: 0 };
    for (const e of Object.values(sim.state.entities)) {
      if (e.side !== side) continue;
      if (e.kind === 'tower') c.towers++;
      else if (e.kind === 'building') c.buildings++;
      else if (sim.defs.units.get(e.defId)?.behavior === 'supply') c.supply++;
      else { c.units++; if (e.layer === 'air') c.air++; }
    }
    return c;
  };
  const hqHp = (side: Side) => {
    const hq = Object.values(sim.state.entities).find((e) => e.side === side && sim.defs.buildings.get(e.defId)?.kind === 'hq');
    return hq ? Math.round((100 * hq.hp) / sim.defs.buildings.get(hq.defId)!.hp) : 0;
  };
  const snapshot = () => timeline.push({
    t: Math.round(sim.state.time),
    player: { money: Math.round(sim.state.sides.player.money), ...countSide('player'), hq: hqHp('player') },
    enemy: { money: Math.round(sim.state.sides.enemy.money), ...countSide('enemy'), hq: hqHp('enemy') },
    events: minuteEvents.splice(0),
  });
  const onEvents = (events: GameEvent[]) => {
    for (const ev of events) {
      if (ev.type === 'commandRejected') {
        const en = entryOf.get(ev.command);
        if (en) {
          en.simRejected.push(ev.reason);
          inc(st[en.side].simRejected, `${ev.command.type}: ${norm(ev.reason)}`);
          if (rejectedLog[en.side].length < 400) rejectedLog[en.side].push(`t=${en.t} ${JSON.stringify(ev.command)} -> ${ev.reason}`);
        }
      } else if (ev.type === 'destroyed') {
        if (ev.cause !== 'fuel' || true) inc(lostBy[ev.side], ev.defId);
        const other: Side = ev.side === 'player' ? 'enemy' : 'player';
        inc(killedBy[other], ev.defId);
        const d = sim.defs.buildings.get(ev.defId);
        if (d?.kind === 'hq' || ev.kind !== 'unit') minuteEvents.push(`${ev.side} lost ${ev.defId}@${Math.round(ev.x)},${Math.round(ev.y)}`);
      } else if (ev.type === 'researched') minuteEvents.push(`${ev.side} researched ${ev.upgradeId}`);
    }
  };

  say(`game ${n}: seed ${seed} start`);
  let nextThink = 3;
  let nextSnap = 60;
  let unfinished = false;
  const gameStart = Date.now();
  let rounds = 0;
  while (sim.state.outcome === 'playing' && sim.state.time < MAX_GAME) {
    if (Date.now() > deadline) { unfinished = true; break; }
    if (sim.state.time >= nextThink) {
      nextThink = sim.state.time + THINK;
      rounds++;
      const views = llmSides.map((s) => buildAiView(sim, s));
      const decisions = await Promise.all(llmSides.map((s, i) => ai[s].think(views[i]).catch((err): AiDecision => ({ commands: [], meta: { source: 'fallback', error: `crash: ${String(err)}` } }))));
      llmSides.forEach((side, i) => {
        const d = decisions[i];
        const s = st[side];
        s.thinks++;
        const m = d.meta;
        if (m?.latencyMs !== undefined) { s.latencySum += m.latencyMs; s.latencyN++; }
        if (m?.source === 'fallback') { s.fallbacks++; inc(s.errors, norm(m.error ?? 'unknown')); }
        for (const r of m?.dropped ?? []) inc(s.dropped, norm(r));
        const en: Entry = { t: Math.round(sim.state.time), side, source: m?.source, latencyMs: m?.latencyMs, error: m?.error, commands: d.commands, dropped: m?.dropped ?? [], say: d.say, simRejected: [] };
        if (d.say) s.taunts.push({ t: en.t, text: d.say });
        for (const c of d.commands) {
          if (c.side !== side) continue;
          entryOf.set(c, en);
          sim.enqueue(c);
          if (c.type === 'build') inc(s.built, c.defId);
          else if (c.type === 'spawnUnit') inc(s.sent, c.unitId);
          else if (c.type === 'research') inc(s.research, c.upgradeId);
          else if (c.type === 'orderUnits') inc(s.orders, c.order.type);
          else inc(s.other, c.type);
        }
        lastDecisions[side].push(`t=${en.t} ${m?.source === 'fallback' ? '[FALLBACK] ' : ''}${d.commands.map((c) => JSON.stringify({ ...c, side: undefined })).join(' ')}${en.dropped.length ? ' DROPPED:' + en.dropped.join('|') : ''}`);
        if (lastDecisions[side].length > 6) lastDecisions[side].shift();
        appendFileSync(thinkLog, JSON.stringify(en) + '\n');
      });
      if (rounds % 5 === 0) {
        const tot = st.player.thinks + st.enemy.thinks, fb = st.player.fallbacks + st.enemy.fallbacks;
        say(`game ${n} t=${sim.state.time.toFixed(0)}s money P${sim.state.sides.player.money.toFixed(0)}/E${sim.state.sides.enemy.money.toFixed(0)} HQ P${hqHp('player')}/E${hqHp('enemy')} fallbacks ${fb}/${tot}`);
      }
    }
    if (scripted && SCRIPTED && sim.state.time >= nextScripted - 1e-9) {
      nextScripted = sim.state.time + world.ai.thinkInterval;
      for (const c of scripted.decide(buildAiView(sim, SCRIPTED)).commands) if (c.side === SCRIPTED) sim.enqueue(c);
    }
    // phase 24c: both AI sides answer pauses / "Enough" every frame
    if (sim.state.pause || sim.state.pauseRequest || sim.state.endRequest) for (const sd of SIDES) for (const c of respondToPause(sim.state, sd)) sim.enqueue(c);
    const events = sim.step();
    onEvents(events);
    if (sim.state.time >= nextSnap) { snapshot(); nextSnap += 60; }
  }
  snapshot();
  const outcome = sim.state.outcome === 'won' ? 'enemy HQ destroyed (enemy lost)' : sim.state.outcome === 'lost' ? 'player HQ destroyed (player lost)' : unfinished ? 'unfinished (wall-clock deadline)' : sim.state.endedBy ? `${sim.state.outcome} by score (${sim.state.endedBy})` : 'draw (game-time cap)';
  const scores = Object.fromEntries(SIDES.map((sd) => [sd, scoreOf(sim, sd)]));
  const summary = {
    game: n, seed, outcome, rawOutcome: sim.state.outcome, endedBy: sim.state.endedBy, scores, unfinished, gameTime: Math.round(sim.state.time), wallSeconds: Math.round((Date.now() - gameStart) / 1000), thinkInterval: THINK,
    sides: Object.fromEntries(SIDES.map((s) => [s, {
      thinks: st[s].thinks, fallbacks: st[s].fallbacks, avgLatencyMs: st[s].latencyN ? Math.round(st[s].latencySum / st[s].latencyN) : 0,
      errors: top(st[s].errors), dropped: top(st[s].dropped), simRejected: top(st[s].simRejected),
      built: st[s].built, sent: st[s].sent, research: st[s].research, orders: st[s].orders, other: st[s].other,
      lost: lostBy[s], destroyedOfOpponent: killedBy[s], finalMoney: Math.round(sim.state.sides[s].money), hq: hqHp(s), counts: countSide(s),
      lessonsUsed: lessons[s],
    }])),
    timeline,
  };
  writeFileSync(join(gameDir, 'summary.json'), JSON.stringify(summary, null, 1));
  writeFileSync(join(gameDir, 'taunts.json'), JSON.stringify({ player: st.player.taunts, enemy: st.enemy.taunts }, null, 1));
  writeFileSync(join(gameDir, 'rejected.json'), JSON.stringify(rejectedLog, null, 1));
  say(`game ${n} done: ${outcome} at t=${summary.gameTime}s wall ${summary.wallSeconds}s`);
  if (sim.state.score || sim.state.endedBy) say(`game ${n} end: outcome=${sim.state.outcome} endedBy=${sim.state.endedBy ?? '-'} ` + SIDES.map((sd) => `${sd} killed ${scores[sd].killed.toFixed(0)} lost ${scores[sd].lost.toFixed(0)} assets ${scores[sd].assets.toFixed(0)} total ${scores[sd].total.toFixed(0)}`).join(' | '));
  return { summary, lastDecisions, rejectedLog, st };
}

// ---------------------------------------------------------------- learning

async function chat(prompt: string, system: string): Promise<string> {
  const r = await transport({
    url: apiUrl(ENDPOINT, 'chat/completions'), method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(API_KEY) },
    body: JSON.stringify({ model: MODEL, temperature: 0.4, max_tokens: 2500, stream: false, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    timeoutMs: 180000,
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.body.slice(0, 120)}`);
  const j = JSON.parse(r.body) as { choices?: { message?: { content?: string } }[] };
  return j.choices?.[0]?.message?.content ?? '';
}

async function learn(side: Side, g: Awaited<ReturnType<typeof playGame>>): Promise<string[]> {
  const s = g.summary;
  const me = s.sides[side];
  const result = s.rawOutcome === 'playing' ? 'no decisive result' : (s.rawOutcome === 'won') === (side === 'player') ? 'YOU WON' : 'YOU LOST';
  const brief = {
    you: side, result, outcome: s.outcome, gameTime: s.gameTime, myStats: {
      built: me.built, sent: me.sent, research: me.research, orders: me.orders, lost: me.lost, killed: me.destroyedOfOpponent,
      droppedByValidator: me.dropped, rejectedBySimulation: me.simRejected, finalHq: me.hq,
    },
    opponentBuiltAndSent: { built: s.sides[side === 'player' ? 'enemy' : 'player'].built, sent: s.sides[side === 'player' ? 'enemy' : 'player'].sent },
    timelinePerMinute: (s.timeline as Record<string, unknown>[]).map((r) => ({ t: r.t, me: r[side], opp: r[side === 'player' ? 'enemy' : 'player'], ev: (r.events as string[]).slice(0, 6) })),
    myLastDecisions: g.lastDecisions[side],
    sampleRejections: g.rejectedLog[side].slice(0, 12),
    previousLessons: lessons[side],
  };
  const sys = 'You are a coach for an AI commander of a tower-defense / RTS game. Win = destroy the enemy HQ. Be concrete and actionable.';
  const prompt = `Analyse this game summary (JSON) of the side "${side}" and write at most 10 short, concrete lessons (each under 220 characters) for your NEXT game: what to build and when, how to attack and actually kill the enemy HQ, which commands got rejected and how to avoid them, what the opponent did that worked. Only the commands build, spawnUnit, research, setProduction, upgradeEntity, sell and orderUnits (speed, matchSpeed, entrench, ambush, guard, resume) exist; units attack on their own, there is no attack-move order. Merge useful previous lessons, drop wrong ones. Reply ONLY with JSON: {"lessons":["...", "..."]}\n\n${JSON.stringify(brief)}`;
  const text = await chat(prompt, sys);
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  const j = JSON.parse(text.slice(a, b + 1)) as { lessons?: unknown };
  const out = (Array.isArray(j.lessons) ? j.lessons : []).filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 260)).slice(0, 10);
  if (!out.length) throw new Error('no lessons parsed');
  return out;
}

// ---------------------------------------------------------------- main

const results: unknown[] = [];
for (let n = 1; n <= GAMES; n++) {
  if (Date.now() > deadline) { say('wall-clock limit reached, no more games'); break; }
  const g = await playGame(n, SEED0 + n * 17);
  results.push({ game: n, seed: g.summary.seed, outcome: g.summary.outcome, gameTime: g.summary.gameTime, wallSeconds: g.summary.wallSeconds });
  if (g.summary.unfinished) break;
  if (n < GAMES && Date.now() < deadline) {
    const learners = SIDES.filter((s) => s !== SCRIPTED);
    const got = await Promise.all(learners.map((s) => learn(s, g).catch((err) => { say(`lessons for ${s} failed: ${String(err).slice(0, 150)}`); return lessons[s]; })));
    learners.forEach((s, i) => { lessons[s] = got[i]; lessonsHistory[s].push(...[got[i]]); });
    writeFileSync(lessonsFile, JSON.stringify(lessons, null, 1));
    writeFileSync(join(OUT, `lessons-after-game${n}.json`), JSON.stringify(lessons, null, 1));
    say(`lessons updated after game ${n}`);
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 1));
}
writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 1));
say('ALL DONE');

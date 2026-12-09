/**
 * Headless balance probe.
 *
 *   npm run probe -- [world.json] [seconds] [--bot] [--seed N] [--every S]
 *   npx tsx tools/sim-probe.ts src/content/default-world.json 600 --bot
 *
 * Runs the simulation without UI and prints a timeline plus a summary: outcome, time, money,
 * towers alive/lost, deliveries, out-of-ammo events, kills by unit type.
 *
 * --bot: a simple scripted player. Every 10 s it builds the cheapest affordable tower (an
 * anti-air one if enemy aircraft were seen and nothing covers the air yet) on a free tile of
 * its build zone nearest to the busiest road tile (by enemy traffic), and keeps every factory
 * producing the ammo type with the largest shortfall among its consumers.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { Side, World } from '../src/core/schema';
import type { Entity, GameEvent } from '../src/core/types';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { canPlace, isRoad } from '../src/core/grid';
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
const bot = flags.has('--bot');
const seed = opt('--seed', 1);
const every = opt('--every', 30);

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
  roundsDelivered: { player: 0, enemy: 0 },
  depotPushes: { player: 0, enemy: 0 },
  outOfAmmo: { player: 0, enemy: 0 },
  towersBuilt: 0,
  towersLost: { player: 0, enemy: 0 },
  trucksLost: { player: 0, enemy: 0 },
  kills: new Map<string, number>(), // enemy unit types killed
  losses: new Map<string, number>(), // player entities destroyed, by def
  rejected: 0,
};
const sideOf = new Map<number, Side>();
const kindOf = new Map<number, string>();
const heat = new Map<number, number>(); // road tile index -> enemy unit-seconds
let seenAir = false;

const inc = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

function record(ev: GameEvent[]): void {
  for (const e of ev) {
    switch (e.type) {
      case 'delivered': {
        const side = sideOf.get(e.truckId) ?? sim.state.entities[e.truckId]?.side ?? 'player';
        const to = sim.state.entities[e.toId];
        if (to?.kind === 'building') stats.depotPushes[side]++;
        else { stats.deliveries[side]++; stats.roundsDelivered[side] += e.rounds; }
        break;
      }
      case 'outOfAmmo': {
        const s = sim.state.entities[e.entityId]?.side;
        if (s) stats.outOfAmmo[s]++;
        break;
      }
      case 'destroyed':
        if (e.kind === 'tower') stats.towersLost[e.side]++;
        if (e.kind === 'unit' && sim.defs.units.get(e.defId)?.behavior === 'supply') stats.trucksLost[e.side]++;
        if (e.side === 'enemy' && e.kind === 'unit') inc(stats.kills, e.defId);
        if (e.side === ME) inc(stats.losses, e.defId);
        break;
      case 'spawned': {
        const ent = sim.state.entities[e.entityId];
        if (ent) { sideOf.set(ent.id, ent.side); kindOf.set(ent.id, ent.defId); }
        break;
      }
      case 'commandRejected': stats.rejected++; break;
      default: break;
    }
  }
}

// ---------------------------------------------------------------- bot

function zoneTiles(): { x: number; y: number }[] {
  const zones = world.map.buildZones.filter((z) => z.side === ME).map((z) => z.rect);
  const rects = zones.length ? zones : [{ x: 0, y: 0, w: world.map.width, h: world.map.height }];
  const out: { x: number; y: number }[] = [];
  for (const r of rects) for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) out.push({ x, y });
  return out;
}
const myZone = zoneTiles();
const inMyZone = new Set(myZone.map((t) => t.y * world.map.width + t.x));

function trackHeat(): void {
  for (const e of Object.values(sim.state.entities)) {
    if (e.side === ME || e.kind !== 'unit') continue;
    if (e.layer === 'air') seenAir = true;
    const i = Math.floor(e.y) * world.map.width + Math.floor(e.x);
    if (inMyZone.has(i) && isRoad(sim.grid, sim.defs, e.x, e.y)) heat.set(i, (heat.get(i) ?? 0) + 1);
  }
}

/** Busiest road tile in our zone; before any traffic, the zone road tile closest to the enemy HQ. */
function hotSpot(): { x: number; y: number } | null {
  let best = -1, bi = -1;
  for (const [i, h] of heat) if (h > best || (h === best && i < bi)) { best = h; bi = i; }
  if (bi >= 0) return { x: bi % world.map.width, y: Math.floor(bi / world.map.width) };
  const enemyHq = Object.values(sim.state.entities).find((e) => e.side !== ME && e.kind === 'building' &&
    sim.defs.buildings.get(e.defId)?.kind === 'hq');
  const target = enemyHq ?? { x: world.map.width, y: world.map.height / 2 };
  let bd = Infinity, bt: { x: number; y: number } | null = null;
  for (const t of myZone) {
    if (!isRoad(sim.grid, sim.defs, t.x, t.y)) continue;
    const d = Math.hypot(t.x + 0.5 - target.x, t.y + 0.5 - target.y);
    if (d < bd) { bd = d; bt = t; }
  }
  return bt;
}

function myTowers(): Entity[] {
  return Object.values(sim.state.entities).filter((e) => e.side === ME && e.kind === 'tower');
}

function coversAir(): boolean {
  const ctx = statCtx();
  return myTowers().some((t) => entityWeapons(ctx, t).some((w) => weaponTargets(ctx, t, w).includes('air')));
}

function botBuild(): void {
  const money = sim.state.sides[ME].money;
  const reserve = 40; // keep something for ammo production
  const ctx = statCtx();
  const options = world.towers
    .filter((t) => isUnlocked(ctx, ME, t.id) && t.cost + reserve <= money)
    .sort((a, b) => a.cost - b.cost || (a.id < b.id ? -1 : 1));
  if (!options.length) return;
  let pick = options[0];
  if (seenAir && !coversAir()) {
    const aa = options.find((t) => t.weapons.some((w) => sim.defs.weapons.get(w)?.targets.includes('air')));
    if (aa) pick = aa;
  }
  const spot = hotSpot();
  if (!spot) return;
  let bd = Infinity, bt: { x: number; y: number } | null = null;
  for (const t of myZone) {
    if (!canPlace(sim.grid, sim.defs, world, ME, t.x, t.y, 1, 1)) continue;
    const d = Math.hypot(t.x - spot.x, t.y - spot.y);
    if (d < bd) { bd = d; bt = t; }
  }
  if (!bt) return;
  sim.enqueue({ type: 'build', side: ME, defId: pick.id, x: bt.x, y: bt.y });
  stats.towersBuilt++;
}

function botProduction(): void {
  const ctx = statCtx();
  const need = new Map<string, number>();
  for (const e of Object.values(sim.state.entities)) {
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
      const t = weaponAmmoTypes(ctx, e, w)[0];
      // weight by ammo cost so cheap rifle rounds don't always win on raw count
      if (t) need.set(t, (need.get(t) ?? 0) + (missing / ws.length) * Math.max(0.2, sim.defs.ammoTypes.get(t)?.cost ?? 1));
    }
  }
  for (const f of Object.values(sim.state.entities)) {
    const b = sim.defs.buildings.get(f.defId);
    if (f.side !== ME || b?.kind !== 'factory') continue;
    let best: string | null = null, bn = 0;
    for (const t of b.produces) {
      const n = (need.get(t) ?? 0) - (f.ammo[t] ?? 0) * Math.max(0.2, sim.defs.ammoTypes.get(t)?.cost ?? 1);
      if (n > bn) { bn = n; best = t; }
    }
    if (best && best !== f.producing) sim.enqueue({ type: 'setProduction', side: ME, entityId: f.id, ammoTypeId: best });
  }
}

// ---------------------------------------------------------------- run

const fmt = (n: number, w = 6) => String(Math.round(n)).padStart(w);
const count = (pred: (e: Entity) => boolean) => Object.values(sim.state.entities).filter(pred).length;

console.log(`world: ${world.meta.name} (${worldPath})  seconds: ${seconds}  seed: ${seed}  bot: ${bot}`);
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
const botEvery = 10 * tickRate;
const printEvery = Math.max(1, Math.round(every * tickRate));
for (let i = 0; i < total && sim.state.outcome === 'playing'; i++) {
  if (bot && i % botEvery === 0) { botProduction(); botBuild(); }
  record(sim.step());
  if (i % tickRate === 0) trackHeat();
  if ((i + 1) % printEvery === 0) timeline();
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
console.log(`trucks lost: player ${stats.trucksLost.player}  enemy ${stats.trucksLost.enemy}`);
console.log(`out-of-ammo events: player ${stats.outOfAmmo.player}  enemy ${stats.outOfAmmo.enemy}`);
console.log(`kills by unit type: ${list(stats.kills)}`);
console.log(`player losses: ${list(stats.losses)}`);
const hq = Object.values(sim.state.entities).find((e) => e.side === ME && sim.defs.buildings.get(e.defId)?.kind === 'hq');
if (hq) console.log(`player HQ hp: ${hq.hp.toFixed(0)}`);

/**
 * Symmetric map generator (phase 11b). `generateWorld(base, opts)` keeps the definitions of `base`
 * (units, towers, buildings, weapons, upgrades, terrain types) and builds a new map, rules, waves and ai.
 *
 * Deterministic: the same (base, options) always give the same world. Symmetry is by construction —
 * every terrain write goes through `put`, which also writes the image tile, and every structure /
 * spawn is placed together with its image. The guarantees (road per lane HQ↔HQ, a ground path,
 * validateWorld ok, exact symmetry) are checked; on failure the generator retries with seed+1
 * (at most MAX_ATTEMPTS times) and finally throws.
 */
import type { BuildingDef, PlacedStructure, SpawnPoint, TowerDef, UnitDef, WaveDef, World, WorldInput } from '../core/schema';
import type { GameState } from '../core/types';
import { makeRng } from '../core/rng';
import { validateWorld } from '../core/validate';
import { Simulation } from '../core/sim';
import { findPath } from '../core/pathfinding';
import { terrainCost } from '../core/terrain';
import { normalizeOptions, type MapGenOptions } from './options';
import { terrainRoles, type TerrainRoles } from './terrain';

export { DEFAULT_MAPGEN_OPTIONS, MAPGEN_LIMITS, normalizeOptions, type MapGenOptions } from './options';
export { drawWorldPreview } from './preview';

const MAX_ATTEMPTS = 8;
/** x of the hub road (the vertical that joins the lanes at each base) */
const HUB_X = 6;
/** width of the neutral strip, tiles on each side of the centre line */
const STRIP = 5;
/** 'auto' layout: classic up to this area (160×100), large above */
const LARGE_AREA = 16000;

export interface MapGenInfo {
  /** seed actually used (requested seed + number of retries) */
  seed: number;
  attempts: number;
  options: MapGenOptions;
  /** y of each lane road (player half) */
  laneYs: number[];
  hubX: number;
  /** the middle row of the map */
  centerY: number;
  zoneWidth: number;
}

export function generateWorld(base: World, opts: Partial<MapGenOptions> = {}): World {
  return generateWorldDetailed(base, opts).world;
}

export function generateWorldDetailed(base: World, opts: Partial<MapGenOptions> = {}): { world: World; info: MapGenInfo } {
  const o = normalizeOptions(opts);
  let lastError = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const seed = o.seed + attempt;
    try {
      const r = build(base, { ...o, seed }, attempt);
      return r;
    } catch (e) {
      if (e instanceof MapgenFatal) throw e;
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(`mapgen: no valid map in ${MAX_ATTEMPTS} attempts from seed ${o.seed} (${lastError})`);
}

/** A problem with the base world itself: retrying with another seed cannot help. */
class MapgenFatal extends Error {}

// ---------------------------------------------------------------- symmetry

/** Image of a tile under the symmetry. */
export function imageTile(mode: MapGenOptions['symmetry'], W: number, H: number, x: number, y: number): [number, number] {
  return [W - 1 - x, mode === 'mirror' ? y : H - 1 - y];
}
/** Image (top-left tile) of a w×h footprint. */
export function imageFootprint(mode: MapGenOptions['symmetry'], W: number, H: number, x: number, y: number, w: number, h: number): [number, number] {
  return [W - x - w, mode === 'mirror' ? y : H - y - h];
}

/** Checks that tiles, structures, spawns and zones are exactly symmetric (returns problems; empty = ok). */
export function checkSymmetry(world: World, mode: MapGenOptions['symmetry']): string[] {
  const { width: W, height: H, rows } = world.map;
  const errs: string[] = [];
  for (let y = 0; y < H && errs.length < 5; y++) {
    for (let x = 0; x < W; x++) {
      const [ix, iy] = imageTile(mode, W, H, x, y);
      if (rows[y][x] !== rows[iy][ix]) { errs.push(`tile (${x},${y}) != image (${ix},${iy})`); break; }
    }
  }
  const sz = (id: string) => { const b = world.buildings.find((d) => d.id === id); return b ? [b.w, b.h] : [1, 1]; };
  const key = (side: string, id: string, x: number, y: number) => `${side}|${id}|${x},${y}`;
  const have = new Set(world.map.structures.map((s) => key(s.side, s.defId, s.x, s.y)));
  for (const s of world.map.structures) {
    const [w, h] = sz(s.defId);
    const [ix, iy] = imageFootprint(mode, W, H, s.x, s.y, w, h);
    if (!have.has(key(s.side === 'player' ? 'enemy' : 'player', s.defId, ix, iy))) errs.push(`structure ${s.defId} at (${s.x},${s.y}) has no image`);
  }
  const sp = new Set(world.map.spawns.map((s) => `${s.side}|${s.x},${s.y}`));
  for (const s of world.map.spawns) {
    const [ix, iy] = imageTile(mode, W, H, Math.floor(s.x), Math.floor(s.y));
    if (!sp.has(`${s.side === 'player' ? 'enemy' : 'player'}|${ix + 0.5},${iy + 0.5}`)) errs.push(`spawn ${s.id} has no image`);
  }
  return errs;
}

// ---------------------------------------------------------------- picking defs by properties

interface Picked {
  hq: BuildingDef;
  factory?: BuildingDef;
  refinery?: BuildingDef;
  barracks?: BuildingDef;
  extractor?: BuildingDef;
  towers: TowerDef[];
  waveUnits: UnitDef[];
  /** phase 13e (rules.construction.crews): the cheapest unit that can build — the starting builders (they start two sites of towers[0]) */
  builder?: UnitDef;
}

function pickDefs(base: World): Picked {
  const bs = base.buildings.filter((b) => !b.locked);
  const byCost = <T extends { cost: number }>(a: T[]) => [...a].sort((x, y) => x.cost - y.cost);
  const hq = bs.find((b) => b.kind === 'hq');
  if (!hq) throw new MapgenFatal('mapgen: the base world has no HQ building');
  const factories = bs.filter((b) => b.kind === 'factory');
  const factory = [...factories].sort((a, b) => b.produces.length - a.produces.length || a.cost - b.cost)[0];
  let refinery: BuildingDef | undefined;
  const fuel = base.rules.fuel;
  if (fuel.enabled && fuel.ammoType && factory && !factory.produces.includes(fuel.ammoType)) {
    refinery = [...factories].filter((b) => b.produces.includes(fuel.ammoType!)).sort((a, b) => a.produces.length - b.produces.length || a.cost - b.cost)[0];
  }
  const barracks = byCost(bs.filter((b) => b.kind === 'barracks'))[0];
  const extractor = byCost(bs.filter((b) => b.needsResource && b.income > 0))[0] ?? byCost(bs.filter((b) => b.kind === 'extractor'))[0];
  const weaponGround = new Map(base.weapons.map((w) => [w.id, w.targets.includes('ground')]));
  const towers = byCost(base.towers.filter((t) => !t.locked && !t.camouflage && t.weapons.some((w) => weaponGround.get(w))));
  const builder = byCost(base.units.filter((u) => !u.locked && u.movement !== 'air' && u.abilities.includes('build')))[0];
  const waveUnits = byCost(base.units.filter((u) => !u.locked && u.movement !== 'air' && u.weapons.length > 0 && (u.behavior === 'assault' || u.behavior === 'entrench' || u.behavior === 'raider')));
  return { hq, factory, refinery, barracks, extractor, towers, waveUnits, builder };
}

// ---------------------------------------------------------------- the generator

function build(base: World, o: MapGenOptions, attempt: number): { world: World; info: MapGenInfo } {
  const W = o.width, H = o.height, mode = o.symmetry;
  const roles: TerrainRoles = terrainRoles(base.terrainTypes);
  const picked = pickDefs(base);
  const rngState = { rngState: (Math.imul(o.seed + 1, 0x9e3779b1) ^ 0x5bd1e995) | 0 } as unknown as GameState;
  const rnd = makeRng(rngState);
  const rint = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1)); // inclusive
  const cy = (H - 1) / 2;
  const cx = (W - 1) / 2;
  const zoneW = Math.floor(W / 2) - STRIP;
  // phase 17b: the large layout scales lanes' neighbours (belts, sand, extra rivers, fords, expansions) with the area
  const large = o.layout === 'large' || (o.layout === 'auto' && W * H > LARGE_AREA);

  const g: string[][] = Array.from({ length: H }, () => Array(W).fill(roles.grass));
  const reserved = new Uint8Array(W * H);
  const inb = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H;
  const img = (x: number, y: number) => imageTile(mode, W, H, x, y);
  const put = (x: number, y: number, c: string) => {
    if (!inb(x, y)) return;
    g[y][x] = c;
    const [ix, iy] = img(x, y);
    g[iy][ix] = c;
  };
  const isRoadCh = (c: string) => c === roles.road || c === roles.bridge;
  const roadTile = (x: number, y: number, into?: Set<number>) => {
    if (!inb(x, y)) return;
    const cur = g[y][x];
    put(x, y, cur === roles.water || cur === roles.ford || cur === roles.bridge ? roles.bridge : roles.road);
    into?.add(y * W + x);
  };
  const hline = (y: number, x0: number, x1: number, into?: Set<number>) => { for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) roadTile(x, y, into); };
  const vline = (x: number, y0: number, y1: number, into?: Set<number>) => { for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) roadTile(x, y, into); };

  // ---- obstacles (forest / rock blobs in the left half; the image appears on the right)
  const blob = (bx: number, by: number, r: number, c: string) => {
    for (let y = by - r; y <= by + r; y++) for (let x = bx - r; x <= bx + r; x++) if ((x - bx) ** 2 + (y - by) ** 2 <= r * r + 1) put(x, y, c);
  };
  const blobOn = (bx: number, by: number, r: number, c: string, only: string) => {
    for (let y = by - r; y <= by + r; y++) for (let x = bx - r; x <= bx + r; x++) if (inb(x, y) && g[y][x] === only && (x - bx) ** 2 + (y - by) ** 2 <= r * r + 1) put(x, y, c);
  };
  const blobs = Math.round(o.obstacles * W * H / 130);
  for (let i = 0; i < blobs; i++) {
    const useRock = !!roles.rock && (!roles.forest || rnd() < 0.4);
    const c = useRock ? roles.rock! : roles.forest;
    const bx = rint(0, Math.floor(W / 2)), by = rint(0, H - 1);
    const r = useRock ? rint(1, 2) : rint(1, 3);
    if (c) blob(bx, by, r, c);
  }

  // ---- mountain ridges and swamps between the bases (phase 12d): chains of blobs in the left half of the field, away from the
  // base area. Roads are laid over them afterwards, so the lanes stay open; between the lanes a ridge is a chokepoint, a swamp a
  // detour for wheels and a shortcut for tracks and infantry.
  const field = () => {
    const x0 = HUB_X + 9, x1 = Math.max(x0 + 1, Math.floor(W / 2) - 4);
    return { x: rint(x0, x1), y: rint(0, H - 1) };
  };
  const chain = (c: string | undefined, n: number, rMin: number, rMax: number) => {
    if (!c) return;
    for (let i = 0; i < n; i++) {
      const s0 = field();
      const links = large ? rint(2, 6) : rint(2, 5);
      const ang = rnd() * Math.PI * 2;
      for (let k = 0; k < links; k++) {
        const r = rint(rMin, rMax);
        blob(Math.round(s0.x + Math.cos(ang) * k * (rMax + 1)), Math.round(s0.y + Math.sin(ang) * k * (rMax + 1)), r, c);
      }
    }
  };
  chain(roles.rock, Math.round(o.mountains * W * H / 420), 1, 3);
  chain(roles.swamp, Math.round(o.swamps * W * H / 520), 2, 4);

  // ---- river across the middle (needs a water terrain)
  const river = o.rivers && !!roles.water;
  if (river) {
    const amp = 1;
    const period = 4 + rnd() * 3;
    for (let y = 0; y < H; y++) {
      const a = amp * Math.sin((y - cy) / period);
      for (let x = 0; x < W; x++) if (Math.abs(x - (cx + a)) <= 1) put(x, y, roles.water!);
    }
  }

  // large layout: extra meandering rivers across the left half (images on the right), each crossed by the lanes' bridges and its own fords
  const riverWins: [number, number][] = [[Math.floor(cx) - 3, Math.floor(cx) + 3]];
  if (large && river) {
    const extra = Math.max(0, Math.min(5, Math.floor((cx - 30) / 50)));
    for (let k = 1; k <= extra; k++) {
      const xk = Math.round((cx * k) / (extra + 1)), amp = 3, period = 5 + rnd() * 4, ph = rnd() * 6;
      for (let y = 0; y < H; y++) {
        const a = amp * Math.sin((y - cy) / period + ph);
        for (let x = 0; x < W; x++) if (Math.abs(x - (xk + a)) <= 1) put(x, y, roles.water!);
      }
      riverWins.push([xk - amp - 2, xk + amp + 2]);
    }
  }
  // ---- lanes
  const maxD = Math.max(3, Math.floor(cy) - 4);
  const laneYs = laneRows(o.lanes, Math.floor(cy), H, maxD, rint);
  const lo = laneYs[0], hi = laneYs[laneYs.length - 1];
  // large layout: forest belts along the lanes (camouflage spots) and sand patches, on plain grass only (roads are laid over them)
  if (large) {
    if (roles.forest) {
      for (const ly of laneYs) {
        for (let i = 0, n = Math.round(W / 60); i < n; i++) {
          const x0 = rint(HUB_X + 12, Math.max(HUB_X + 13, Math.floor(W / 2) - 12)), len = rint(18, 50), side = rnd() < 0.5 ? -1 : 1;
          const off = rint(3, 6), ph = rnd() * 6;
          for (let k = 0; k < len; k += 2) blob(x0 + k, Math.round(ly + side * (off + Math.sin(k / 6 + ph))), rint(1, 2), roles.forest);
        }
      }
    }
    if (roles.sand) {
      for (let i = 0, n = Math.round((W * H) / 1500); i < n; i++) blobOn(rint(HUB_X + 8, Math.floor(W / 2)), rint(0, H - 1), rint(2, 5), roles.sand, roles.grass);
    }
  }

  const hubX = HUB_X;
  const laneTiles: Set<number>[] = laneYs.map(() => new Set<number>());
  const cyI = Math.floor(cy);
  laneYs.forEach((y, i) => {
    const t = laneTiles[i];
    hline(cyI, 5, hubX, t);
    vline(hubX, cyI, y, t);
    hline(y, hubX, W - 1 - hubX, t);
    vline(W - 1 - hubX, y, cyI, t);
    hline(cyI, W - 1 - hubX, W - 6, t);
  });
  vline(hubX, lo, hi);
  // fords: extra crossings of the river (not roads: infantry and tracks wade through, wheels use the bridges); without a ford
  // terrain they are bridges joined to the nearest lane by short side roads, as before phase 12
  if (river) {
    const fordRows: [number, number][] = []; // [row, index of the river window]
    if (large) {
      const nR = riverWins.length;
      for (let r = 0; r < nR; r++) {
        for (let i = 0; i < o.bridges; i++) {
          let y = 3 + Math.floor(((i + (r + 1) / (nR + 1)) * (H - 6)) / Math.max(1, o.bridges));
          while (laneYs.some((ly) => Math.abs(ly - y) <= 1)) y += 2;
          if (y >= 3 && y <= H - 4) fordRows.push([y, r]);
        }
      }
    } else {
      const mids: number[] = [];
      for (let i = 0; i + 1 < laneYs.length; i++) mids.push(Math.round((laneYs[i] + laneYs[i + 1]) / 2));
      if (!mids.length) mids.push(cyI - Math.max(4, Math.round(H / 5)), cyI + Math.max(4, Math.round(H / 5)));
      for (let i = 0; i < o.bridges; i++) {
        const y = mids[i % mids.length] + (i >= mids.length ? (i % 2 ? 1 : -1) : 0);
        if (y < 3 || y > H - 4 || laneYs.includes(y)) continue;
        fordRows.push([y, 0]);
      }
    }
    for (const [y, r] of fordRows) {
      if (roles.ford) {
        const [x0, x1] = large ? riverWins[r] : [0, W - 1];
        for (const yy of [y, y + 1]) for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) if (g[yy][x] === roles.water) put(x, yy, roles.ford);
        continue;
      }
      if (r !== 0) continue; // no ford terrain: only the central river gets side bridges; the others are crossed by the lanes
      const nearest = laneYs.reduce((a, b) => (Math.abs(b - y) < Math.abs(a - y) ? b : a));
      const ex = Math.floor(cx) - 6;
      hline(y, ex, W - 1 - ex);
      vline(ex, y, nearest);
    }
  }

  // ---- clear the base area (non-road tiles become grass)
  const baseR = Math.min(zoneW - 1, hubX + 6);
  for (let y = Math.max(0, cyI - 9); y <= Math.min(H - 1, cyI + 9); y++) {
    for (let x = 0; x <= baseR; x++) if (!isRoadCh(g[y][x])) put(x, y, roles.grass);
  }

  // ---- deposits
  const ore = roles.ore;
  const plainAt = (x: number, y: number, allowForest = true) =>
    inb(x, y) && !reserved[y * W + x] && (g[y][x] === roles.grass || (allowForest && g[y][x] === roles.forest));
  const reserve = (x: number, y: number, w: number, h: number, margin = 1) => {
    for (let ty = y - margin; ty < y + h + margin; ty++) for (let tx = x - margin; tx < x + w + margin; tx++) {
      if (!inb(tx, ty)) continue;
      reserved[ty * W + tx] = 1;
      const [ix, iy] = img(tx, ty);
      reserved[iy * W + ix] = 1;
    }
  };
  const patch = (x: number, y: number) => {
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) put(x + dx, y + dy, ore!);
    reserve(x, y, 2, 2);
  };
  const freeFor = (x: number, y: number, w: number, h: number, allowForest = true) => {
    for (let ty = y; ty < y + h; ty++) for (let tx = x; tx < x + w; tx++) if (!plainAt(tx, ty, allowForest)) return false;
    return true;
  };
  const structures: PlacedStructure[] = [];
  const zones: World['map']['buildZones'] = [];
  let safePatch: [number, number] | null = null;
  if (ore && o.deposits > 0) {
    // the safe one, behind the HQ
    for (let tries = 0; tries < 80 && !safePatch; tries++) {
      const x = rint(1, 5), y = rnd() < 0.5 ? rint(cyI - 9, cyI - 7) : rint(cyI + 6, cyI + 8);
      if (freeFor(x - 1, y - 1, 4, 4)) { patch(x, y); safePatch = [x, y]; }
    }
    if (!safePatch) throw new Error('no room for the safe deposit');
    // the rest of this side's deposits, towards the front
    // (large layout: expansion zones spread evenly along the way, so forward bases and depots matter)
    for (let n = 1; n < o.deposits; n++) {
      const tx = 12 + ((zoneW - 16) * (n - 0.5)) / Math.max(1, o.deposits - 1), spread = Math.max(4, Math.round(zoneW / o.deposits / 2));
      for (let tries = 0; tries < 240; tries++) {
        const near = large && tries < 160;
        const x = near ? Math.min(zoneW - 3, Math.max(2, Math.round(tx) + rint(-spread, spread))) : rint(2, zoneW - 3), y = rint(1, H - 3);
        if (freeFor(x - 1, y - 1, 4, 4)) { patch(x, y); break; }
      }
    }
    // two contested ones in the neutral strip (both sides may build there)
    if (W >= 48) {
      const contested: [number, number][] = [];
      if (!large) contested.push([zoneW, 1]);
      else {
        const m = Math.max(2, Math.round(H / 60));
        for (let i = 0; i < m; i++) {
          const y0 = Math.round(((i + 0.5) * H) / m) - 1;
          for (const dy of [0, 1, -1, 2, -2, 3, -3, 4, -4]) if (freeFor(zoneW - 1, y0 + dy - 1, 4, 4)) { contested.push([zoneW, y0 + dy]); break; }
        }
      }
      for (const [x, y] of contested) {
        patch(x, y);
        const [ix, iy] = imageFootprint(mode, W, H, x, y, 2, 2);
        for (const [rx, ry] of [[x, y], [ix, iy]]) for (const side of ['player', 'enemy'] as const) zones.push({ side, rect: { x: rx, y: ry, w: 2, h: 2 } });
      }
    }
  }

  // ---- structures (each placed together with its image)
  const place = (def: { id: string }, w: number, h: number, ax: number, ay: number, xMax: number, allowForest = false) => {
    let best: [number, number] | null = null;
    let bestD = Infinity;
    for (let y = 0; y + h <= H; y++) {
      for (let x = 0; x + w <= xMax; x++) {
        const d = (x + (w - 1) / 2 - ax) ** 2 + (y + (h - 1) / 2 - ay) ** 2;
        if (d >= bestD || !freeFor(x, y, w, h, allowForest)) continue;
        best = [x, y]; bestD = d;
      }
    }
    if (!best) throw new Error(`no room for ${def.id}`);
    const [x, y] = best;
    structures.push({ defId: def.id, side: 'player', x, y });
    const [ix, iy] = imageFootprint(mode, W, H, x, y, w, h);
    structures.push({ defId: def.id, side: 'enemy', x: ix, y: iy });
    reserve(x, y, w, h);
    return [x, y] as const;
  };
  const baseX = zoneW - 1;
  const hq = picked.hq;
  // the HQ must touch the trunk road start (5, cy): fixed spot, verified
  const hqX = 2, hqY = cyI - Math.floor(hq.h / 2);
  if (!freeFor(hqX, hqY, hq.w, hq.h, false)) throw new Error('HQ spot is taken');
  structures.push({ defId: hq.id, side: 'player', x: hqX, y: hqY });
  { const [ix, iy] = imageFootprint(mode, W, H, hqX, hqY, hq.w, hq.h); structures.push({ defId: hq.id, side: 'enemy', x: ix, y: iy }); }
  reserve(hqX, hqY, hq.w, hq.h);
  if (picked.factory) place(picked.factory, picked.factory.w, picked.factory.h, 3, cyI - 6, baseX);
  if (picked.refinery) place(picked.refinery, picked.refinery.w, picked.refinery.h, 3, cyI + 6, baseX);
  if (picked.barracks) place(picked.barracks, picked.barracks.w, picked.barracks.h, hubX + 3, cyI + 3, baseX);
  if (picked.extractor && safePatch) {
    const ex = picked.extractor;
    if (ex.w === 2 && ex.h === 2) {
      structures.push({ defId: ex.id, side: 'player', x: safePatch[0], y: safePatch[1] });
      const [ix, iy] = imageFootprint(mode, W, H, safePatch[0], safePatch[1], 2, 2);
      structures.push({ defId: ex.id, side: 'enemy', x: ix, y: iy });
    } else {
      // a footprint other than the 2x2 patch: anchor it on the patch's top-left; validateWorld checks the deposit coverage
      structures.push({ defId: ex.id, side: 'player', x: safePatch[0], y: safePatch[1] });
      const [ix, iy] = imageFootprint(mode, W, H, safePatch[0], safePatch[1], ex.w, ex.h);
      structures.push({ defId: ex.id, side: 'enemy', x: ix, y: iy });
    }
  }
  // towers: beside the lane roads at the front of the zone
  const frontX = zoneW - 3;
  const towerRows = o.lanes >= 2 ? [laneYs[0], laneYs[laneYs.length - 1]] : [cyI, cyI];
  const towerDefs = picked.towers.length ? [picked.towers[0], picked.towers[1] ?? picked.towers[0]] : [];
  towerDefs.forEach((t, i) => {
    const dy = o.lanes >= 2 ? (i === 0 ? 2 : -2) : (i === 0 ? -2 : 2);
    place(t, 1, 1, frontX, towerRows[i] + dy, zoneW, true);
  });

  // ---- spawns
  const spawns: SpawnPoint[] = [];
  const at = (x: number, y: number): [number, number] => [x + 0.5, y + 0.5];
  const addPair = (name: string, x: number, y: number) => {
    const [px, py] = at(x, y);
    const [ix, iy] = img(x, y);
    const [ex, ey] = at(ix, iy);
    spawns.push({ id: `p_${name}`, side: 'player', x: px, y: py }, { id: `e_${name}`, side: 'enemy', x: ex, y: ey });
  };
  addPair('main', 5, cyI);
  laneYs.forEach((y, i) => addPair(`lane${i + 1}`, hubX, y));

  // ---- build zones: own half minus the neutral strip (+ contested patches added above)
  // phase 13e: with construction crews (RTS rules) both sides may build anywhere — there are no zones at all
  const crewsOn = base.rules.construction.crews.enabled;
  if (crewsOn) zones.length = 0;
  else zones.unshift(
    { side: 'player', rect: { x: 0, y: 0, w: zoneW, h: H } },
    { side: 'enemy', rect: { x: W - zoneW, y: 0, w: zoneW, h: H } },
  );
  // starting builders (crews): two depot sites behind the HQ, started free at t = 0 with builder infantry that is recruited by them
  const startWaves: WaveDef[] = [];
  if (crewsOn && picked.towers[0] && picked.builder) {
    const dep = picked.towers[0], sites: [number, number][] = [];
    for (const dy of [-4, 4]) {
      let best: [number, number] | null = null, bestD = Infinity;
      for (let y = 0; y + 1 <= H; y++) for (let x = 0; x + 1 <= zoneW; x++) {
        const d = (x - (hqX + 3)) ** 2 + (y - (cyI + dy)) ** 2;
        if (d < bestD && freeFor(x, y, 1, 1, false)) { best = [x, y]; bestD = d; }
      }
      if (!best) throw new Error('no room for the starting depot');
      reserve(best[0], best[1], 1, 1);
      sites.push(best);
    }
    const mk = (side: 'player' | 'enemy', sp: string, pos: (x: number, y: number) => [number, number]): WaveDef => ({
      at: 0, side, spawnId: sp, groups: [{ unitId: picked.builder!.id, count: 4, interval: 0.5 }],
      builds: sites.map(([x, y]) => { const [bx, by] = pos(x, y); return { defId: dep.id, x: bx, y: by }; }),
    });
    startWaves.push(
      mk('player', 'p_main', (x, y) => [x, y]),
      mk('enemy', 'e_main', (x, y) => imageFootprint(mode, W, H, x, y, 1, 1)),
    );
  }

  // ---- waves: identical groups from both bases, at the images of the same spawns
  const waves: WaveDef[] = [];
  if (o.waves === 'mirrored' && picked.waveUnits.length) {
    const us = picked.waveUnits;
    const t0 = us[0], t1 = us[Math.floor((us.length - 1) / 2)], t2 = [...us].reverse().find((u) => u.cost <= 400) ?? us[us.length - 1];
    const lanesN = laneYs.length;
    for (let k = 0; k < 22; k++) {
      const at_ = 45 + 40 * k;
      const lane = k % lanesN;
      const groups: WaveDef['groups'] = [{ unitId: t0.id, count: Math.min(20, 3 + k), interval: 1.2 }];
      if (k % 3 === 2 && t1.id !== t0.id) groups.push({ unitId: t1.id, count: 1 + Math.floor(k / 3), interval: 2.5 });
      if (k >= 6 && t2.id !== t0.id) groups.push({ unitId: t2.id, count: Math.min(8, Math.floor((k - 4) / 2)), interval: 3 });
      if (o.waveScale !== 1) { for (const g of groups) g.count = Math.round(g.count * o.waveScale); groups.splice(0, groups.length, ...groups.filter((g) => g.count > 0)); }
      if (!groups.length) continue;
      waves.push({ at: at_, side: 'player', spawnId: `p_lane${lane + 1}`, groups: structuredClone(groups), builds: [] });
      waves.push({ at: at_, side: 'enemy', spawnId: `e_lane${lane + 1}`, groups, builds: [] });
    }
  }
  waves.unshift(...startWaves);

  // ---- world
  const name = `Random map #${o.seed}`;
  const rules = structuredClone(base.rules);
  rules.startMoney = { player: o.startMoney, enemy: o.startMoney };
  rules.income = { player: o.income, enemy: o.income };
  rules.winOnWavesCleared = false;
  rules.logistics.maxServiceDistance = Math.max(rules.logistics.maxServiceDistance, Math.round(W * 0.9)); // trucks reach the whole map
  rules.roles = { player: 'full', enemy: 'full' };
  const desc = `${W}x${H}, ${o.symmetry === 'mirror' ? 'mirror' : 'rotational'} symmetry, ${o.lanes} lane(s)${river ? ', river' : ''}. Destroy the enemy HQ.`;
  const json: WorldInput = {
    ...structuredClone(base),
    meta: {
      name, author: 'mapgen', description: desc,
      briefing: 'A symmetric map: both sides start with the same base, money and income. Hold your lanes, keep supplies flowing and destroy the enemy HQ.',
      loc: {
        ru: { name: `Случайная карта №${o.seed}`, description: `${W}x${H}, ${o.symmetry === 'mirror' ? 'зеркальная' : 'центральная'} симметрия, дорог: ${o.lanes}${river ? ', река' : ''}. Уничтожьте вражеский штаб.`,
          briefing: 'Симметричная карта: у обеих сторон одинаковые база, деньги и доход. Держите дороги, налаживайте снабжение и уничтожьте вражеский штаб.' },
        uk: { name: `Випадкова мапа №${o.seed}`, description: `${W}x${H}, ${o.symmetry === 'mirror' ? 'дзеркальна' : 'центральна'} симетрія, доріг: ${o.lanes}${river ? ', річка' : ''}. Знищте ворожий штаб.`,
          briefing: 'Симетрична мапа: обидві сторони мають однакові базу, гроші й дохід. Тримайте дороги, налагоджуйте постачання та знищте ворожий штаб.' },
      },
    },
    rules,
    map: { width: W, height: H, rows: g.map((r) => r.join('')), spawns, structures, buildZones: zones },
    waves,
    ai: { enemy: 'scripted', thinkInterval: 10, personality: '' },
  };

  // ---- guarantees
  const v = validateWorld(json);
  if (!v.ok || !v.world) throw new Error(`validateWorld: ${v.errors.slice(0, 3).join('; ')}`);
  const world = v.world;
  const symErrs = checkSymmetry(world, mode);
  if (symErrs.length) throw new Error(`symmetry: ${symErrs[0]}`);
  const terrainOk = (idx: number) => isRoadCh(world.map.rows[Math.floor(idx / W)][idx % W]);
  for (let i = 0; i < laneTiles.length; i++) {
    if (![...laneTiles[i]].every(terrainOk)) throw new Error(`lane ${i + 1} is not a road`);
    if (!laneConnected(laneTiles[i], W, 5, cyI, W - 6, cyI)) throw new Error(`lane ${i + 1} is not connected`);
  }
  const sim = new Simulation(world, 1);
  const hqs = world.map.structures.filter((s) => s.defId === hq.id);
  const centre = (s: PlacedStructure) => ({ x: s.x + hq.w / 2, y: s.y + hq.h / 2 });
  // from the road tile at the own HQ's door (a unit never starts inside the footprint) to the enemy HQ
  const door = { x: 5.5, y: cyI + 0.5 };
  const enemyHq = hqs.find((s) => s.side === 'enemy');
  if (!enemyHq) throw new Error('no enemy HQ');
  // every mobility reaches the enemy HQ (phase 12d), and nothing spawns on a tile impassable for it
  for (const m of ['foot', 'wheeled', 'tracked'] as const) {
    if (!findPath(sim.grid, sim.defs, m, door, centre(enemyHq))) throw new Error(`no ${m} path HQ to HQ`);
    for (const sp of world.map.spawns) {
      const tt = sim.grid.terrain[Math.floor(sp.y) * W + Math.floor(sp.x)];
      if (terrainCost(sim.defs, m, tt) === null) throw new Error(`spawn ${sp.id} is impassable for ${m}`);
    }
  }
  if (!findPath(sim.grid, sim.defs, 'ground', door, centre(enemyHq))) throw new Error('no ground path HQ to HQ');

  return { world, info: { seed: o.seed, attempts: attempt + 1, options: o, laneYs, hubX, centerY: cyI, zoneWidth: zoneW } };
}

/** Lane rows (player half, symmetric about the centre row), sorted. */
function laneRows(n: number, cy: number, H: number, maxD: number, rint: (a: number, b: number) => number): number[] {
  const d = (f: number) => Math.min(maxD, Math.max(3, Math.round(H * f) + rint(-1, 1)));
  let ys: number[];
  if (n === 1) ys = [cy];
  else if (n === 2) { const a = d(0.17); ys = [cy - a, cy + a]; }
  else if (n === 3) { const a = d(0.28); ys = [cy - a, cy, cy + a]; }
  else if (n === 4) {
    const a = d(0.11), b = Math.max(a + 3, d(0.3));
    ys = [cy - Math.min(b, maxD), cy - a, cy + a, cy + Math.min(b, maxD)];
  }
  else return evenRows(n, cy, maxD);
  // lanes at least 3 rows apart
  for (let i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] < 3) return evenRows(n, cy, maxD);
  return ys;
}
function evenRows(n: number, cy: number, maxD: number): number[] {
  if (n === 1) return [cy];
  const step = Math.max(3, Math.floor((2 * maxD) / (n - 1)));
  const half = (step * (n - 1)) / 2;
  return Array.from({ length: n }, (_, i) => Math.round(cy - half + i * step));
}

function laneConnected(tiles: Set<number>, W: number, sx: number, sy: number, tx: number, ty: number): boolean {
  const start = sy * W + sx, goal = ty * W + tx;
  if (!tiles.has(start) || !tiles.has(goal)) return false;
  const seen = new Set<number>([start]);
  const q = [start];
  while (q.length) {
    const c = q.pop()!;
    if (c === goal) return true;
    const x = c % W;
    for (const n of [c - W, c + W, x > 0 ? c - 1 : -1, x < W - 1 ? c + 1 : -1]) {
      if (n >= 0 && tiles.has(n) && !seen.has(n)) { seen.add(n); q.push(n); }
    }
  }
  return false;
}

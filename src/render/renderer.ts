/**
 * Canvas 2D renderer for a World + GameState. Pure drawing, no input handling.
 * Positions are interpolated between the previous and current sim tick using `alpha`.
 */
import type { BuildingDef, Side, TowerDef, UnitDef, World } from '../core/schema';
import type { DefIndex, Entity, GameState, Grid } from '../core/types';
import type { Camera } from './camera';
import { entityAbilities, makeStatContext } from '../core/stats';
import type { SimContext } from '../core/types';
import { t } from '../i18n';
import { hiddenFromViewer, productionEntries, siteInfo } from '../ui/site';
import { upgradeProgress } from '../ui/ui17';
import type { SupplyLine } from '../ui/ui23';
import type { FormationOverlay } from '../ui/ui25';

export interface EntitySnapshot {
  x: number;
  y: number;
  angle: number;
  /** turret angles, same order as entity.weapons */
  w: number[];
}

/** Positions captured right before the latest sim step. */
export interface PrevSnapshot {
  ents: Map<number, EntitySnapshot>;
  proj: Map<number, { x: number; y: number }>;
}

export function snapshot(state: GameState): PrevSnapshot {
  const ents = new Map<number, EntitySnapshot>();
  for (const k in state.entities) {
    const e = state.entities[k];
    ents.set(e.id, { x: e.x, y: e.y, angle: e.angle, w: e.weapons.map((w) => w.angle) });
  }
  const proj = new Map<number, { x: number; y: number }>();
  for (const p of state.projectiles) proj.set(p.id, { x: p.x, y: p.y });
  return { ents, proj };
}

export interface BuildGhost {
  defId: string;
  /** top-left tile */
  x: number;
  y: number;
  w: number;
  h: number;
  valid: boolean;
  /** phase 9c: why it cannot be placed (shown under the ghost), e.g. "must be placed on a deposit" */
  hint?: string;
  /** phase 9c: the def needs a resource deposit — outline deposit tiles */
  deposits?: boolean;
  /** phase 16b: terrain-work line drag — more tiles (1x1 each) drawn with the ghost */
  extra?: { x: number; y: number; valid: boolean }[];
}

/** Phase 9c: preview of an order being placed (entrench / ambush spot, guard target). */
export interface OrderPreview {
  kind: 'entrench' | 'ambush' | 'guard' | 'move' | 'attackMove' | 'attack' | 'construct' | 'bombard' | 'watch';
  /** cursor, world tiles */
  x: number;
  y: number;
  /** units that will take the order */
  ids: number[];
  /** rules.orders.entrenchRadius (entrench / ambush) */
  radius: number;
  /** guard / attack / construct: valid target under the cursor */
  targetId: number | null;
  /** phase 15c (bombard / watch): range rings [minRange, range] of the selected guns */
  guns?: { id: number; minRange: number; range: number }[];
  /** bombard: shell scatter radius at the cursor, tiles (0 = unknown) */
  scatter?: number;
  /** bombard / watch centre: no gun can fire there (out of range / blind without blindFire) */
  blocked?: boolean;
  /** watch: centre already chosen, and the radius being drawn */
  watchCenter?: { x: number; y: number };
  watchRadius?: number;
}

export interface RenderOptions {
  alpha: number;
  prev: PrevSnapshot | null;
  selectedId: number | null;
  ghost: BuildGhost | null;
  /** wall-clock seconds, for blinking */
  now: number;
  /** highlight build zones more strongly (build mode) */
  buildMode: boolean;
  hoverId: number | null;
  /** side whose build zones are highlighted (default 'player'); null = spectator (all zones faint) */
  localSide?: Side | null;
  /** phase 9c: multi-selection (own units); selectedId stays the single selection */
  selectedIds?: readonly number[];
  /** phase 9c: box selection being dragged, screen px */
  selectBox?: { x0: number; y0: number; x1: number; y1: number } | null;
  /** phase 9c: order placement preview */
  orderPreview?: OrderPreview | null;
  /** phase 18b: fuel range verdict at the cursor (move / attack-move / rally pick): marker colour + label */
  fuelMark?: { x: number; y: number; rgb: string; label: string } | null;
  /** phase 18b: reachable radius (tiles, on roads) of the single selected fuel unit */
  reachRing?: { x: number; y: number; empty: number; retreat: number } | null;
  /** phase 18b: own units with an empty tank / empty magazines */
  stranded?: readonly { x: number; y: number; kind: 'fuel' | 'ammo' }[];
  /** phase 10a: fog of war of the viewing side (null/missing = everything visible) */
  fog?: FogView | null;
  /** phase 23b: attached-truck lines and storage supply-link arrows (own side) */
  supplyLines?: readonly SupplyLine[];
  /** phase 25b: own formations overlay (centroids, goals, task links, trigger hints) */
  formations?: FormationOverlay | null;
  /** phase 12e: just-given move orders, an expanding ring at the point (age in wall-clock seconds) */
  pings?: readonly { x: number; y: number; age: number; attack: boolean }[];
}

/** Phase 10a: what the viewing side sees (computed a few times per second by ui/fog.ts). */
export interface FogView {
  /** viewing side: its own entities / projectiles are always drawn */
  side: Side;
  /** entity ids visible to `side` */
  entities: ReadonlySet<number>;
  /** world point on a visible tile */
  visibleAt(x: number, y: number): boolean;
  /** remembered enemy structures (last seen state) that are not visible now */
  ghosts: readonly Entity[];
  /** map-sized canvas (1 px per tile), alpha = darkness: hidden / explored / visible */
  overlay: HTMLCanvasElement;
}

export interface RenderSource {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  readonly state: GameState;
}

export const SIDE_COLOR: Record<Side, string> = { player: '#4f9bff', enemy: '#ff5a4f' };
const SIDE_TINT: Record<Side, string> = { player: 'rgba(79,155,255,0.28)', enemy: 'rgba(255,90,79,0.28)' };
const KIND_LABEL: Record<string, string> = { hq: 'HQ', factory: 'F', depot: 'D', barracks: 'B', airfield: 'A', lab: 'L', extractor: '$' };

/**
 * Resource deposit mark on a terrain tile (phase 9c): gold diamonds over the tile colour, drawn into
 * terrain caches (game renderer and map editor). (x, y) = tile top-left in px, T = tile size in px.
 */
export function drawDepositTile(g: CanvasRenderingContext2D, x: number, y: number, T: number): void {
  g.fillStyle = 'rgba(255,214,90,0.16)';
  g.fillRect(x, y, T, T);
  if (T < 4) return;
  const d = T * 0.16;
  const pts: [number, number][] = [[0.3, 0.32], [0.7, 0.45], [0.42, 0.72]];
  g.fillStyle = '#f2c94c';
  g.strokeStyle = 'rgba(80,55,0,0.7)';
  g.lineWidth = Math.max(0.5, T / 24);
  for (const [px, py] of pts) {
    const cx = x + px * T, cy = y + py * T;
    g.beginPath();
    g.moveTo(cx, cy - d);
    g.lineTo(cx + d * 0.75, cy);
    g.lineTo(cx, cy + d);
    g.lineTo(cx - d * 0.75, cy);
    g.closePath();
    g.fill();
    g.stroke();
  }
}

type AnyDef = TowerDef | UnitDef | BuildingDef;

export function defOf(defs: DefIndex, e: Entity): AnyDef | undefined {
  if (e.kind === 'unit') return defs.units.get(e.defId);
  if (e.kind === 'tower') return defs.towers.get(e.defId);
  return defs.buildings.get(e.defId);
}

/** footprint in tiles for a structure entity */
export function footprint(defs: DefIndex, e: Entity): { x: number; y: number; w: number; h: number } {
  if (e.tile) return e.tile;
  const b = e.kind === 'building' ? defs.buildings.get(e.defId) : undefined;
  const w = b?.w ?? 1;
  const h = b?.h ?? 1;
  return { x: Math.round(e.x - w / 2), y: Math.round(e.y - h / 2), w, h };
}

export function totalAmmo(e: Entity): number {
  let s = 0;
  for (const k in e.ammo) s += e.ammo[k];
  return s;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function lerpAngle(a: number, b: number, t: number): number {
  let d = ((b - a) % 360 + 540) % 360 - 180;
  return a + d * t;
}
const RAD = Math.PI / 180;

export class Renderer {
  private terrainCache: HTMLCanvasElement | null = null;
  private terrainCacheKey = '';
  private terrainCacheArr: Uint8Array | null = null;
  private cacheTile = 8;
  /** 13e: stat context + producing sites (site id -> progress) of the frame being drawn */
  private sc: SimContext | null = null;
  private prodAt = new Map<string, number>();

  constructor(private ctx: CanvasRenderingContext2D) {}

  invalidateTerrain(): void {
    this.terrainCache = null;
  }

  render(src: RenderSource, cam: Camera, opt: RenderOptions): void {
    const { ctx } = this;
    const { world, defs, state } = src;
    ctx.save();
    ctx.fillStyle = '#0d0f13';
    ctx.fillRect(0, 0, cam.viewW, cam.viewH);

    this.drawTerrain(src, cam);
    this.drawBuildZones(world, cam, opt.buildMode, opt.localSide === undefined ? 'player' : opt.localSide);
    this.drawSpawns(world, cam);

    const fog = opt.fog ?? null;
    const localSide = opt.localSide === undefined ? 'player' : opt.localSide;
    const ctxStat = makeStatContext(world, defs, src.grid, state);
    this.sc = ctxStat;
    this.prodAt.clear();
    for (const side of ['player', 'enemy'] as Side[]) {
      if (localSide !== null && side !== localSide) continue;
      for (const p of productionEntries(state, defs, side)) if (p.active) this.prodAt.set(p.item.site, Math.max(this.prodAt.get(p.item.site) ?? 0, p.progress));
    }
    const ents: Entity[] = [];
    for (const k in state.entities) {
      const e = state.entities[k];
      if (fog) { if (!(e.side === fog.side || fog.entities.has(e.id))) continue; }
      else if (e.kind !== 'unit' && hiddenFromViewer(ctxStat, localSide, e)) continue; // 13c: camouflaged enemy structures stay hidden
      ents.push(e);
    }
    ents.sort((a, b) => a.id - b.id);

    const pos = (e: Entity) => {
      const p = opt.prev?.ents.get(e.id);
      if (!p) return { x: e.x, y: e.y, angle: e.angle, w: e.weapons.map((w) => w.angle) };
      return {
        x: lerp(p.x, e.x, opt.alpha),
        y: lerp(p.y, e.y, opt.alpha),
        angle: lerpAngle(p.angle, e.angle, opt.alpha),
        w: e.weapons.map((w, i) => (p.w[i] === undefined ? w.angle : lerpAngle(p.w[i], w.angle, opt.alpha))),
      };
    };

    const selected = opt.selectedId != null ? state.entities[opt.selectedId] : undefined;
    if (selected) this.drawSelectionUnder(src, cam, selected, pos(selected), opt.now);
    const multi = (opt.selectedIds ?? []).length > 1 ? opt.selectedIds! : [];
    for (const id of multi) {
      const e = state.entities[id];
      if (e) this.drawSelectionRing(defs, cam, e, pos(e), opt.now);
    }
    this.drawGuardLinks(src, cam, opt, pos);
    if (opt.supplyLines?.length) this.drawSupplyLines(src, cam, opt.supplyLines, pos);
    this.drawCrewLinks(src, cam, pos, localSide, ents);
    this.drawAttackTargets(src, cam, opt, pos, localSide);
    if (localSide !== null) this.drawMoveTargets(src, cam, opt, pos, localSide);
    this.drawQueuedBuilds(src, cam, localSide);

    if (fog) for (const g of fog.ghosts) this.drawGhostStructure(defs, cam, g, opt);
    for (const e of ents) if (e.kind !== 'unit') this.drawStructure(defs, cam, e, pos(e), opt);
    const camo = (e: Entity) => e.order?.type === 'ambush' && e.order.dug && !((e.revealed ?? 0) > 0) &&
      (localSide === null || e.side === localSide) && entityAbilities(ctxStat, e).includes('camouflage');
    for (const e of ents) if (e.kind === 'unit' && e.layer === 'ground') this.drawUnit(defs, cam, e, pos(e), camo(e));
    this.drawProjectiles(src, cam, opt);
    for (const e of ents) if (e.kind === 'unit' && e.layer === 'air') this.drawUnit(defs, cam, e, pos(e), false);
    for (const e of ents) if (e.kind === 'unit' && (localSide === null || e.side === localSide)) this.drawOrderMarks(cam, e, pos(e), defs, opt.now, world.rules.orders.digInTime);

    this.drawTransports(src, cam, pos, localSide);
    if (fog) this.drawFog(src, cam, fog);
    // overlays (bars) on top of all bodies
    for (const e of ents) this.drawBars(src, cam, e, pos(e), opt.now, e.id === opt.selectedId || e.id === opt.hoverId, localSide === null || e.side === localSide);

    if (world.rules.squads.enabled) this.drawRally(src, cam, opt.localSide === undefined ? 'player' : opt.localSide, opt.now);
    if (opt.ghost) this.drawGhost(src, cam, opt.ghost);
    if (opt.reachRing) this.drawReachRing(cam, opt.reachRing);
    if (opt.stranded?.length) this.drawStranded(cam, opt.stranded);
    if (opt.orderPreview) this.drawOrderPreview(src, cam, opt.orderPreview, pos);
    if (opt.fuelMark) this.drawFuelMark(cam, opt.fuelMark);
    this.drawFireMarks(src, cam, opt, pos, localSide);
    for (const pg of opt.pings ?? []) this.drawPing(cam, pg);
    if (opt.formations) this.drawFormations(cam, opt.formations);
    if (opt.selectBox) this.drawSelectBox(opt.selectBox);
    ctx.restore();
  }

  // ------------------------------------------------------------ terrain

  private drawTerrain(src: RenderSource, cam: Camera): void {
    const { grid, defs } = src;
    const key = `${grid.width}x${grid.height}:${defs.terrainTypes.map((t) => t.color + (t.resource ? '$' : '')).join(',')}:${grid.terrain.length}`;
    // 16: terrain works replace the grid.terrain array (core grid.setTerrain) — rebuild on a new array, not on every
    // grid.version bump (occupancy changes too; a full redraw of a 300×300 map per placed building would stutter)
    if (!this.terrainCache || this.terrainCacheKey !== key || this.terrainCacheArr !== grid.terrain) {
      this.buildTerrainCache(grid, defs);
      this.terrainCacheKey = key;
      this.terrainCacheArr = grid.terrain;
    }
    const c = this.terrainCache!;
    const ctx = this.ctx;
    const p = cam.worldToScreen(0, 0);
    ctx.imageSmoothingEnabled = cam.scale < this.cacheTile;
    ctx.drawImage(c, p.x, p.y, grid.width * cam.scale, grid.height * cam.scale);
    ctx.imageSmoothingEnabled = true;

    // fine grid lines when zoomed in
    if (cam.scale >= 18) {
      const v = cam.visibleTiles();
      const x0 = Math.max(0, v.x0), x1 = Math.min(grid.width, v.x1);
      const y0 = Math.max(0, v.y0), y1 = Math.min(grid.height, v.y1);
      ctx.strokeStyle = 'rgba(0,0,0,0.12)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0; x <= x1; x++) {
        const a = cam.worldToScreen(x, y0), b = cam.worldToScreen(x, y1);
        ctx.moveTo(Math.round(a.x) + 0.5, a.y);
        ctx.lineTo(Math.round(b.x) + 0.5, b.y);
      }
      for (let y = y0; y <= y1; y++) {
        const a = cam.worldToScreen(x0, y), b = cam.worldToScreen(x1, y);
        ctx.moveTo(a.x, Math.round(a.y) + 0.5);
        ctx.lineTo(b.x, Math.round(b.y) + 0.5);
      }
      ctx.stroke();
    }
    // map border
    ctx.strokeStyle = '#3a4150';
    ctx.lineWidth = 2;
    ctx.strokeRect(p.x, p.y, grid.width * cam.scale, grid.height * cam.scale);
  }

  private buildTerrainCache(grid: Grid, defs: DefIndex): void {
    const T = Math.max(2, Math.min(24, Math.floor(4096 / Math.max(grid.width, grid.height))));
    this.cacheTile = T;
    const c = document.createElement('canvas');
    c.width = grid.width * T;
    c.height = grid.height * T;
    const g = c.getContext('2d')!;
    const types = defs.terrainTypes;
    for (let y = 0; y < grid.height; y++) {
      for (let x = 0; x < grid.width; x++) {
        const t = types[grid.terrain[y * grid.width + x]] ?? types[0];
        g.fillStyle = t.color;
        g.fillRect(x * T, y * T, T, T);
        // slight per-tile variation for texture (deterministic)
        const h = ((x * 73856093) ^ (y * 19349663)) >>> 0;
        if (!t.isRoad) {
          g.fillStyle = (h >>> 9) & 1 ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.03)';
          g.fillRect(x * T, y * T, T, T);
        }
        if (t.resource) drawDepositTile(g, x * T, y * T, T);
      }
    }
    // road edges & centre dashes
    const isRoad = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < grid.width && y < grid.height && !!types[grid.terrain[y * grid.width + x]]?.isRoad;
    g.lineWidth = Math.max(1, T / 12);
    for (let y = 0; y < grid.height; y++) {
      for (let x = 0; x < grid.width; x++) {
        if (!isRoad(x, y)) continue;
        g.strokeStyle = 'rgba(0,0,0,0.35)';
        g.beginPath();
        if (!isRoad(x, y - 1)) { g.moveTo(x * T, y * T); g.lineTo((x + 1) * T, y * T); }
        if (!isRoad(x, y + 1)) { g.moveTo(x * T, (y + 1) * T); g.lineTo((x + 1) * T, (y + 1) * T); }
        if (!isRoad(x - 1, y)) { g.moveTo(x * T, y * T); g.lineTo(x * T, (y + 1) * T); }
        if (!isRoad(x + 1, y)) { g.moveTo((x + 1) * T, y * T); g.lineTo((x + 1) * T, (y + 1) * T); }
        g.stroke();
        if (T >= 8) {
          g.fillStyle = 'rgba(255,240,180,0.18)';
          const horiz = isRoad(x - 1, y) || isRoad(x + 1, y);
          const vert = isRoad(x, y - 1) || isRoad(x, y + 1);
          if (horiz && !vert) g.fillRect(x * T + T * 0.3, y * T + T * 0.47, T * 0.4, Math.max(1, T * 0.06));
          else if (vert && !horiz) g.fillRect(x * T + T * 0.47, y * T + T * 0.3, Math.max(1, T * 0.06), T * 0.4);
        }
      }
    }
    this.terrainCache = c;
  }

  private drawBuildZones(world: World, cam: Camera, strong: boolean, localSide: Side | null): void {
    const ctx = this.ctx;
    for (const z of world.map.buildZones) {
      const own = z.side === localSide;
      if (!strong && !own && localSide !== null) continue;
      const p = cam.worldToScreen(z.rect.x, z.rect.y);
      const w = z.rect.w * cam.scale, h = z.rect.h * cam.scale;
      const rgb = z.side === 'player' ? '79,155,255' : '255,90,79';
      const line = z.side === 'player' ? '120,180,255' : '255,120,100';
      ctx.fillStyle = own ? `rgba(${rgb},${strong ? 0.12 : 0.05})` : `rgba(${rgb},0.07)`;
      ctx.fillRect(p.x, p.y, w, h);
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = own ? `rgba(${line},${strong ? 0.7 : 0.3})` : `rgba(${line},0.35)`;
      ctx.lineWidth = 1;
      ctx.strokeRect(p.x + 0.5, p.y + 0.5, w - 1, h - 1);
      ctx.setLineDash([]);
    }
  }

  private drawSpawns(world: World, cam: Camera): void {
    const ctx = this.ctx;
    const s = cam.scale;
    for (const sp of world.map.spawns) {
      const p = cam.worldToScreen(sp.x, sp.y);
      const r = s * 0.55;
      ctx.fillStyle = sp.side === 'player' ? 'rgba(79,155,255,0.35)' : 'rgba(255,90,79,0.35)';
      ctx.strokeStyle = SIDE_COLOR[sp.side];
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r);
      ctx.lineTo(p.x + r, p.y);
      ctx.lineTo(p.x, p.y + r);
      ctx.lineTo(p.x - r, p.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      if (s >= 14) {
        ctx.fillStyle = 'rgba(230,235,245,0.8)';
        ctx.font = `${Math.max(9, Math.round(s * 0.38))}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(sp.id, p.x, p.y - r - 3);
      }
    }
  }

  /** rules.squads: rally flag of the local side (spectator: both sides) */
  private drawRally(src: RenderSource, cam: Camera, localSide: Side | null, now: number): void {
    const ctx = this.ctx;
    const s = cam.scale;
    for (const side of ['player', 'enemy'] as Side[]) {
      if (localSide && side !== localSide) continue;
      const r = src.state.sides[side]?.rally;
      if (!r) continue;
      const p = cam.worldToScreen(r.x, r.y);
      const hgt = Math.max(16, s * 1.1);
      const pulse = 0.5 + 0.5 * Math.sin(now * 3);
      ctx.strokeStyle = SIDE_COLOR[side];
      ctx.globalAlpha = 0.35 + 0.35 * pulse;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, hgt * 0.45, hgt * 0.22, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#e6ebf5';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x, p.y - hgt);
      ctx.stroke();
      ctx.fillStyle = SIDE_COLOR[side];
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - hgt);
      ctx.lineTo(p.x + hgt * 0.6, p.y - hgt * 0.8);
      ctx.lineTo(p.x, p.y - hgt * 0.6);
      ctx.closePath();
      ctx.fill();
    }
  }

  // ------------------------------------------------------------ entities

  /** 14d: an unstarted construction plan — dashed outline, faint fill, "plan" label (no body, not a site). */
  private drawPlan(e: Entity, x: number, y: number, w: number, h: number, def: { color?: string } | undefined): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = def?.color ?? '#888';
    ctx.globalAlpha = 0.18;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = e.side === 'player' ? '#8fd0ff' : '#ff9a8f';
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 5]);
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(220,235,255,0.9)';
    ctx.font = `bold ${Math.max(8, Math.round(Math.min(w, h) * 0.26))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(t('plan.badge'), x + w / 2, y + h / 2);
    ctx.restore();
  }

  /** 16b: terrain work under construction — dashed outline over the target terrain colour + progress bar (it does not block movement) */
  private drawTerrainSite(defs: DefIndex, e: Entity, def: BuildingDef, x: number, y: number, w: number, h: number): void {
    const ctx = this.ctx;
    const to = defs.terrainTypes.find((tt) => tt.id === def.terrainWork?.to);
    const k = def.buildTime > 0 ? 1 - Math.max(0, Math.min(1, e.buildRemaining / def.buildTime)) : 0;
    ctx.save();
    ctx.fillStyle = to?.color ?? def.color ?? '#888';
    ctx.globalAlpha = 0.25 + 0.4 * k;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 0.95;
    ctx.strokeStyle = e.side === 'player' ? '#ffd27a' : '#ff9a8f';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.setLineDash([]);
    const bh = Math.max(2, Math.min(5, h * 0.14));
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(x + 2, y + h - bh - 2, w - 4, bh);
    ctx.fillStyle = '#e8d27a';
    ctx.fillRect(x + 2, y + h - bh - 2, (w - 4) * k, bh);
    ctx.restore();
  }

  /** 16b: rally flag + line of a selected own barracks / airfield */
  private drawBuildingRally(cam: Camera, e: Entity, fromX: number, fromY: number, now: number): void {
    const r = e.rallyPoint;
    if (!r) return;
    const ctx = this.ctx;
    const p = cam.worldToScreen(r.x, r.y);
    const hgt = Math.max(16, cam.scale * 1.1);
    ctx.save();
    ctx.strokeStyle = SIDE_COLOR[e.side];
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.lineDashOffset = -now * 14;
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = '#e6ebf5';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x, p.y - hgt);
    ctx.stroke();
    ctx.fillStyle = SIDE_COLOR[e.side];
    ctx.beginPath();
    ctx.moveTo(p.x, p.y - hgt);
    ctx.lineTo(p.x + hgt * 0.6, p.y - hgt * 0.8);
    ctx.lineTo(p.x, p.y - hgt * 0.6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  private drawStructure(defs: DefIndex, cam: Camera, e: Entity, pp: EntitySnapshot, opt: RenderOptions): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const def = defOf(defs, e);
    const fp = footprint(defs, e);
    const tl = cam.worldToScreen(fp.x, fp.y);
    const w = fp.w * s, h = fp.h * s;
    const inset = Math.max(1, s * 0.08);
    const building = e.buildRemaining > 0;

    if (e.planned) { this.drawPlan(e, tl.x, tl.y, w, h, def); return; }
    if (building && def && 'terrainWork' in def && def.terrainWork) { this.drawTerrainSite(defs, e, def as BuildingDef, tl.x, tl.y, w, h); return; }
    ctx.save();
    const camoOwn = def && 'camouflage' in def && def.camouflage && (opt.localSide === null || e.side === (opt.localSide ?? 'player'));
    if (building) ctx.globalAlpha = 0.55;
    else if (camoOwn) ctx.globalAlpha = (e.revealed ?? 0) > 0 ? 0.8 : 0.5;
    // body
    ctx.fillStyle = def?.color ?? '#888';
    ctx.fillRect(tl.x + inset, tl.y + inset, w - inset * 2, h - inset * 2);
    ctx.fillStyle = SIDE_TINT[e.side];
    ctx.fillRect(tl.x + inset, tl.y + inset, w - inset * 2, h - inset * 2);
    ctx.strokeStyle = SIDE_COLOR[e.side];
    ctx.lineWidth = Math.max(1.5, s * 0.1);
    ctx.strokeRect(tl.x + inset, tl.y + inset, w - inset * 2, h - inset * 2);

    if (e.kind === 'building') {
      const b = def as BuildingDef | undefined;
      const label = b ? KIND_LABEL[b.kind] ?? '' : '?';
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = `bold ${Math.max(8, Math.round(Math.min(w, h) * 0.32))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tl.x + w / 2, tl.y + h / 2);
      ctx.textBaseline = 'alphabetic';
      if (b?.kind === 'factory' && b.produces.length) {
        const r = Math.max(2, s * 0.14);
        const cx = tl.x + w - inset - r * 1.8, cy = tl.y + inset + r * 1.8;
        if (e.producing) {
          // pinned: dot of the ammo colour
          ctx.fillStyle = defs.ammoTypes.get(e.producing)?.color ?? '#fc0';
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          // auto (phase 9a default): pie of every produced type
          const n = b.produces.length;
          b.produces.forEach((a, i) => {
            ctx.fillStyle = defs.ammoTypes.get(a)?.color ?? '#fc0';
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.arc(cx, cy, r, -Math.PI / 2 + (i / n) * Math.PI * 2, -Math.PI / 2 + ((i + 1) / n) * Math.PI * 2);
            ctx.closePath();
            ctx.fill();
          });
        }
      }
    }
    // turrets
    if (e.weapons.length > 0) {
      const cx = tl.x + w / 2, cy = tl.y + h / 2;
      const tr = Math.min(w, h) * 0.26;
      e.weapons.forEach((ws, i) => {
        const ang = (pp.w[i] ?? ws.angle) * RAD;
        const off = (i - (e.weapons.length - 1) / 2) * tr * 0.55;
        const ox = cx + Math.cos(ang + Math.PI / 2) * off;
        const oy = cy + Math.sin(ang + Math.PI / 2) * off;
        ctx.strokeStyle = '#1b1e24';
        ctx.lineWidth = Math.max(2, s * 0.14);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.lineTo(ox + Math.cos(ang) * Math.min(w, h) * 0.55, oy + Math.sin(ang) * Math.min(w, h) * 0.55);
        ctx.stroke();
      });
      ctx.fillStyle = '#2a2f38';
      ctx.strokeStyle = SIDE_COLOR[e.side];
      ctx.lineWidth = Math.max(1, s * 0.06);
      ctx.beginPath();
      ctx.arc(cx, cy, tr, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    if (building && def && 'buildTime' in def && def.buildTime > 0) {
      const k = 1 - Math.min(1, e.buildRemaining / def.buildTime);
      const bx = tl.x + inset, by = tl.y + h - inset - Math.max(3, s * 0.15);
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(bx, by, w - inset * 2, Math.max(3, s * 0.15));
      ctx.fillStyle = '#e8d27a';
      ctx.fillRect(bx, by, (w - inset * 2) * k, Math.max(3, s * 0.15));
      // scaffolding stripes
      ctx.save();
      ctx.beginPath();
      ctx.rect(tl.x + inset, tl.y + inset, w - inset * 2, h - inset * 2);
      ctx.clip();
      ctx.strokeStyle = 'rgba(232,210,122,0.35)';
      ctx.lineWidth = 2;
      for (let d = -h; d < w; d += Math.max(6, s * 0.4)) {
        ctx.beginPath();
        ctx.moveTo(tl.x + d, tl.y + h);
        ctx.lineTo(tl.x + d + h, tl.y);
        ctx.stroke();
      }
      ctx.restore();
    }
    if (camoOwn && !building) {
      // 13e: own camouflaged structure — dashed outline + "C" badge
      ctx.save();
      ctx.strokeStyle = 'rgba(160,220,140,0.85)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(tl.x + inset + 0.5, tl.y + inset + 0.5, w - inset * 2 - 1, h - inset * 2 - 1);
      ctx.setLineDash([]);
      const br = Math.max(4, Math.min(7, s * 0.22));
      ctx.fillStyle = 'rgba(10,12,16,0.85)';
      ctx.beginPath();
      ctx.arc(tl.x + inset + br + 1, tl.y + inset + br + 1, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#9be37f';
      ctx.font = `bold ${Math.round(br * 1.3)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('C', tl.x + inset + br + 1, tl.y + inset + br + 1.5);
      ctx.textBaseline = 'alphabetic';
      ctx.restore();
    }
  }

  /** Phase 10a: a remembered enemy structure, as last seen (dimmed; the fog overlay darkens it further). */
  private drawGhostStructure(defs: DefIndex, cam: Camera, g: Entity, opt: RenderOptions): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = 0.7;
    const pp = { x: g.x, y: g.y, angle: g.angle, w: g.weapons.map((w) => w.angle) };
    this.drawStructure(defs, cam, g, pp, opt);
    ctx.restore();
  }

  /** Phase 10a: darkens hidden (unexplored) and explored-but-not-visible tiles; soft edges by smoothing. */
  private drawFog(src: RenderSource, cam: Camera, fog: FogView): void {
    const ctx = this.ctx;
    const p = cam.worldToScreen(0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(fog.overlay, p.x, p.y, src.grid.width * cam.scale, src.grid.height * cam.scale);
  }

  private drawUnit(defs: DefIndex, cam: Camera, e: Entity, pp: EntitySnapshot, camouflaged: boolean): void {
    const ctx = this.ctx;
    ctx.save();
    if (camouflaged) ctx.globalAlpha = 0.42;
    const s = cam.scale;
    const def = defs.units.get(e.defId);
    const r = Math.max(3, (def?.radius ?? 0.3) * s);
    const p = cam.worldToScreen(pp.x, pp.y);
    const body = pp.angle * RAD;
    const color = def?.color ?? '#999';

    if (e.layer === 'air') {
      // shadow
      ctx.fillStyle = 'rgba(0,0,0,0.3)';
      this.triangle(p.x + r * 0.6, p.y + r * 1.1, r * 1.2, body);
      ctx.fill();
      this.triangle(p.x, p.y, r * 1.3, body);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = SIDE_COLOR[e.side];
      ctx.lineWidth = Math.max(1.5, s * 0.07);
      ctx.stroke();
    } else if (def?.behavior === 'supply') {
      // truck: oriented rectangle
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(body);
      ctx.fillStyle = color;
      ctx.strokeStyle = SIDE_COLOR[e.side];
      ctx.lineWidth = Math.max(1.2, s * 0.06);
      ctx.fillRect(-r * 1.3, -r * 0.8, r * 2.6, r * 1.6);
      ctx.strokeRect(-r * 1.3, -r * 0.8, r * 2.6, r * 1.6);
      ctx.fillStyle = '#20242c';
      ctx.fillRect(r * 0.6, -r * 0.65, r * 0.6, r * 1.3); // cab
      if (totalAmmo(e) > 0) {
        // cargo crate colored by the main ammo type it carries
        let best = '', n = 0;
        for (const k in e.ammo) if (e.ammo[k] > n) { n = e.ammo[k]; best = k; }
        ctx.fillStyle = defs.ammoTypes.get(best)?.color ?? '#fc0';
        ctx.fillRect(-r * 1.05, -r * 0.5, r * 1.4, r);
      }
      ctx.restore();
    } else {
      ctx.fillStyle = color;
      ctx.strokeStyle = SIDE_COLOR[e.side];
      ctx.lineWidth = Math.max(1.5, s * 0.07);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (e.state === 'entrenched' && !e.order) {
        ctx.strokeStyle = '#c9b27a';
        ctx.lineWidth = Math.max(1, s * 0.06);
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 1.35, 0, Math.PI * 2);
        ctx.stroke();
      }
      // heading nose
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.beginPath();
      ctx.arc(p.x + Math.cos(body) * r * 0.6, p.y + Math.sin(body) * r * 0.6, Math.max(1, r * 0.22), 0, Math.PI * 2);
      ctx.fill();
    }
    // weapon barrels
    if (e.weapons.length && def?.behavior !== 'supply') {
      ctx.strokeStyle = '#15181d';
      ctx.lineWidth = Math.max(1.5, r * 0.28);
      ctx.lineCap = 'round';
      e.weapons.forEach((ws, i) => {
        const a = (pp.w[i] ?? ws.angle) * RAD;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + Math.cos(a) * r * 1.5, p.y + Math.sin(a) * r * 1.5);
        ctx.stroke();
      });
    }
    ctx.restore();
  }

  private triangle(x: number, y: number, r: number, ang: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(ang) * r, y + Math.sin(ang) * r);
    ctx.lineTo(x + Math.cos(ang + 2.5) * r, y + Math.sin(ang + 2.5) * r);
    ctx.lineTo(x + Math.cos(ang + Math.PI) * r * 0.45, y + Math.sin(ang + Math.PI) * r * 0.45);
    ctx.lineTo(x + Math.cos(ang - 2.5) * r, y + Math.sin(ang - 2.5) * r);
    ctx.closePath();
  }

  private drawProjectiles(src: RenderSource, cam: Camera, opt: RenderOptions): void {
    const ctx = this.ctx;
    const r = Math.max(1.5, cam.scale * 0.08);
    const fog = opt.fog;
    for (const pr of src.state.projectiles) {
      if (fog && pr.side !== fog.side && !fog.visibleAt(pr.x, pr.y)) continue;
      const prev = opt.prev?.proj.get(pr.id);
      const x = prev ? lerp(prev.x, pr.x, opt.alpha) : pr.x;
      const y = prev ? lerp(prev.y, pr.y, opt.alpha) : pr.y;
      const p = cam.worldToScreen(x, y);
      ctx.fillStyle = src.defs.ammoTypes.get(pr.ammoTypeId)?.color ?? '#fc0';
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawBars(src: RenderSource, cam: Camera, e: Entity, pp: EntitySnapshot, now: number, emphasize: boolean, own = true): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const def = defOf(src.defs, e);
    if (!def || e.planned) return; // 14d: a plan has no hp / ammo bars
    let cx: number, top: number, bw: number;
    if (e.kind === 'unit') {
      const p = cam.worldToScreen(pp.x, pp.y);
      const r = Math.max(3, ((def as UnitDef).radius ?? 0.3) * s);
      cx = p.x; top = p.y - r - Math.max(5, s * 0.25); bw = Math.max(14, r * 2.4);
    } else {
      const fp = footprint(src.defs, e);
      const tl = cam.worldToScreen(fp.x, fp.y);
      cx = tl.x + fp.w * s / 2; top = tl.y - Math.max(4, s * 0.12); bw = Math.max(14, fp.w * s * 0.85);
    }
    const bh = Math.max(2.5, s * 0.12);
    const maxHp = Math.max(def.hp, e.hp);
    if (e.hp < maxHp || emphasize) {
      const k = Math.max(0, e.hp / maxHp);
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.fillRect(cx - bw / 2 - 1, top - 1, bw + 2, bh + 2);
      ctx.fillStyle = k > 0.6 ? '#5fd35f' : k > 0.3 ? '#e6c84a' : '#e5533d';
      ctx.fillRect(cx - bw / 2, top, bw * k, bh);
    }
    if (def.ammoCapacity > 0 && !def.infiniteAmmo && !src.world.rules.infiniteAmmo && !(e.kind === 'unit' && (def as UnitDef).behavior === 'supply')) {
      const k = Math.min(1, totalAmmo(e) / def.ammoCapacity);
      const y = top + bh + 2;
      const threshold = src.world.rules.resupplyThreshold;
      const critical = k < Math.min(0.2, threshold);
      const blink = Math.sin(now * Math.PI * 4) > 0;
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.fillRect(cx - bw / 2 - 1, y - 1, bw + 2, bh + 2);
      if (critical) {
        ctx.fillStyle = blink ? '#ff3b30' : '#6b1a16';
        ctx.fillRect(cx - bw / 2, y, Math.max(bw * k, k > 0 ? 2 : 0), bh);
        if (k === 0 || blink) {
          // warning marker
          const m = Math.max(5, s * 0.28);
          ctx.fillStyle = blink ? '#ff3b30' : '#a32a22';
          ctx.beginPath();
          ctx.moveTo(cx + bw / 2 + m * 0.4, y + bh + m * 0.2);
          ctx.lineTo(cx + bw / 2 + m * 1.4, y + bh + m * 0.2);
          ctx.lineTo(cx + bw / 2 + m * 0.9, y + bh - m * 0.8);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.font = `bold ${Math.round(m * 0.75)}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText('!', cx + bw / 2 + m * 0.9, y + bh + m * 0.1);
        }
      } else {
        ctx.fillStyle = k < threshold ? '#e6a23c' : '#e8d27a';
        ctx.fillRect(cx - bw / 2, y, bw * k, bh);
      }
    }
    // fuel (rules.fuel): thin cyan bar under the others
    if (e.kind === 'unit' && e.fuel !== undefined && src.world.rules.fuel.enabled) {
      const u = def as UnitDef;
      if (u.fuel > 0) {
        const k = Math.max(0, Math.min(1, e.fuel / u.fuel));
        const hasAmmoBar = def.ammoCapacity > 0 && !def.infiniteAmmo && !src.world.rules.infiniteAmmo && u.behavior !== 'supply';
        const y = top + (bh + 2) * (hasAmmoBar ? 2 : 1);
        const fh = Math.max(2, bh * 0.75);
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(cx - bw / 2 - 1, y - 1, bw + 2, fh + 2);
        const low = k <= u.retreatFuel;
        ctx.fillStyle = k < 0.15 ? (Math.sin(now * Math.PI * 4) > 0 ? '#ff3b30' : '#6b1a16') : low ? '#e6a23c' : '#4fd0e0';
        ctx.fillRect(cx - bw / 2, y, bw * k, fh);
      }
    }
    if (e.kind !== 'unit' && own) this.drawSiteAndProduction(src, e, cx, top, bw, bh, s);
    // phase 12e: logistics cannot reach it (every route is blocked by danger) — orange badge left of the bars
    if (e.supplyBlocked && own) {
      const m = Math.max(6, Math.min(10, s * 0.3));
      const bx = cx - bw / 2 - m * 0.9, by = top + m * 0.6;
      ctx.fillStyle = 'rgba(10,12,16,0.9)';
      ctx.beginPath();
      ctx.arc(bx, by, m, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ff9f43';
      ctx.lineWidth = Math.max(1.5, m * 0.22);
      ctx.beginPath();
      ctx.arc(bx, by, m * 0.8, 0, Math.PI * 2);
      ctx.moveTo(bx - m * 0.55, by + m * 0.55);
      ctx.lineTo(bx + m * 0.55, by - m * 0.55);
      ctx.stroke();
    }
  }

  private drawSelectionUnder(src: RenderSource, cam: Camera, e: Entity, pp: EntitySnapshot, now: number): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const def = defOf(src.defs, e);
    let cx: number, cy: number;
    if (e.kind === 'unit') {
      const p = cam.worldToScreen(pp.x, pp.y);
      cx = p.x; cy = p.y;
      const r = Math.max(3, ((def as UnitDef | undefined)?.radius ?? 0.3) * s) + 4;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.lineDashOffset = -now * 12;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      const fp = footprint(src.defs, e);
      const tl = cam.worldToScreen(fp.x, fp.y);
      cx = tl.x + fp.w * s / 2; cy = tl.y + fp.h * s / 2;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.lineDashOffset = -now * 12;
      ctx.strokeRect(tl.x - 2, tl.y - 2, fp.w * s + 4, fp.h * s + 4);
      ctx.setLineDash([]);
    }
    if (e.kind !== 'unit' && e.rallyPoint) this.drawBuildingRally(cam, e, cx, cy, now);
    if (!def) return;
    this.drawRanges(src.defs, def, cx, cy, s);
  }

  private drawRanges(defs: DefIndex, def: AnyDef, cx: number, cy: number, s: number): void {
    const ctx = this.ctx;
    for (const wid of def.weapons) {
      const w = defs.weapons.get(wid);
      if (!w) continue;
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, w.range * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (w.minRange > 0) {
        ctx.strokeStyle = 'rgba(255,140,120,0.45)';
        ctx.beginPath();
        ctx.arc(cx, cy, w.minRange * s, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (def.detectionRange > 0) {
      ctx.strokeStyle = 'rgba(140,220,255,0.3)';
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.arc(cx, cy, def.detectionRange * s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  private drawGhost(src: RenderSource, cam: Camera, g: BuildGhost): void {
    const ctx = this.ctx;
    const defs = src.defs;
    const s = cam.scale;
    if (g.deposits) this.outlineDeposits(src, cam);
    const tl = cam.worldToScreen(g.x, g.y);
    ctx.fillStyle = g.valid ? 'rgba(80,220,120,0.35)' : 'rgba(240,70,60,0.35)';
    ctx.strokeStyle = g.valid ? '#5fe08a' : '#ff5a4f';
    ctx.lineWidth = 2;
    ctx.fillRect(tl.x, tl.y, g.w * s, g.h * s);
    ctx.strokeRect(tl.x + 1, tl.y + 1, g.w * s - 2, g.h * s - 2);
    const def = defs.towers.get(g.defId) ?? defs.buildings.get(g.defId);
    if (def) this.drawRanges(defs, def, tl.x + (g.w * s) / 2, tl.y + (g.h * s) / 2, s);
    for (const ex of g.extra ?? []) {
      const p = cam.worldToScreen(ex.x, ex.y);
      ctx.fillStyle = ex.valid ? 'rgba(80,220,120,0.35)' : 'rgba(240,70,60,0.35)';
      ctx.strokeStyle = ex.valid ? '#5fe08a' : '#ff5a4f';
      ctx.fillRect(p.x, p.y, s, s);
      ctx.strokeRect(p.x + 1, p.y + 1, s - 2, s - 2);
    }
    if (g.hint) this.label(g.hint, tl.x + (g.w * s) / 2, tl.y + g.h * s + 6, '#ffcf8a');
  }

  /** Text with a dark backdrop, centred at x, top at y. */
  private label(text: string, x: number, y: number, color: string): void {
    const ctx = this.ctx;
    ctx.font = '12px system-ui, sans-serif';
    const w = ctx.measureText(text).width + 10;
    ctx.fillStyle = 'rgba(10,12,16,0.85)';
    ctx.fillRect(x - w / 2, y, w, 18);
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 9);
    ctx.textBaseline = 'alphabetic';
  }

  /** Build preview of a needsResource building: outline every visible deposit tile. */
  private outlineDeposits(src: RenderSource, cam: Camera): void {
    const { grid, defs } = src;
    const ctx = this.ctx;
    const s = cam.scale;
    const v = cam.visibleTiles();
    ctx.strokeStyle = 'rgba(242,201,76,0.9)';
    ctx.lineWidth = 1.5;
    for (let y = Math.max(0, v.y0); y < Math.min(grid.height, v.y1 + 1); y++) {
      for (let x = Math.max(0, v.x0); x < Math.min(grid.width, v.x1 + 1); x++) {
        if (!defs.terrainTypes[grid.terrain[y * grid.width + x]]?.resource) continue;
        const p = cam.worldToScreen(x, y);
        ctx.strokeRect(p.x + 1, p.y + 1, s - 2, s - 2);
      }
    }
  }

  // ------------------------------------------------------------ phase 9c: multi-selection, orders

  private drawSelectionRing(defs: DefIndex, cam: Camera, e: Entity, pp: EntitySnapshot, now: number): void {
    if (e.kind !== 'unit') return;
    const ctx = this.ctx;
    const p = cam.worldToScreen(pp.x, pp.y);
    const r = Math.max(3, (defs.units.get(e.defId)?.radius ?? 0.3) * cam.scale) + 4;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.lineDashOffset = -now * 12;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** 20b: passenger count badge on own loaded transports; dashed line from boarding walkers to their transport. */
  private drawTransports(src: RenderSource, cam: Camera, pos: (e: Entity) => { x: number; y: number }, side: Side | null): void {
    if (side === null) return;
    const ctx = this.ctx;
    const s = cam.scale;
    for (const k in src.state.entities) {
      const e = src.state.entities[k];
      if (e.kind !== 'unit' || e.side !== side) continue;
      if (e.boarding !== undefined) {
        const tr = src.state.entities[e.boarding];
        if (!tr) continue;
        const a = cam.worldToScreen(pos(e).x, pos(e).y), b = cam.worldToScreen(pos(tr).x, pos(tr).y);
        ctx.strokeStyle = 'rgba(120,200,255,0.8)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      const n = e.carrying?.length ?? 0;
      if (n > 0) {
        const p = cam.worldToScreen(pos(e).x, pos(e).y);
        const r = Math.max(3, (src.defs.units.get(e.defId)?.radius ?? 0.3) * s);
        const fs = Math.max(9, Math.min(13, s * 0.4));
        ctx.font = `700 ${fs}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const bx = p.x + r * 0.9, by = p.y - r * 0.9, br = fs * 0.62;
        ctx.fillStyle = 'rgba(10,12,16,0.9)';
        ctx.beginPath();
        ctx.arc(bx, by, br, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#78c8ff';
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = '#e8f4ff';
        ctx.fillText(String(n), bx, by + 0.5);
      }
    }
  }

  /** Small markers of a unit's order: dig-in progress / dug-in sandbags, ambush, guard, speed limit. */
  private drawOrderMarks(cam: Camera, e: Entity, pp: EntitySnapshot, defs: DefIndex, now: number, digInTime: number): void {
    const o = e.order?.type === 'entrench' || e.order?.type === 'ambush' ? e.order : undefined;
    const mv = e.order?.type === 'move' ? e.order : undefined;
    const resupplying = e.retreatReason === 'order' && (e.state === 'retreating' || e.state === 'rearming');
    if (!o && e.guardOf === undefined && e.speedLimit === undefined && !e.order && !resupplying && e.buildingAt === undefined) return;
    const ctx = this.ctx;
    const s = cam.scale;
    const p = cam.worldToScreen(pp.x, pp.y);
    const r = Math.max(3, (defs.units.get(e.defId)?.radius ?? 0.3) * s);
    if (o) {
      if (o.dug) {
        // sandbags: thick broken ring
        ctx.strokeStyle = '#b89a5a';
        ctx.lineWidth = Math.max(2, s * 0.1);
        ctx.setLineDash([Math.max(3, r * 0.5), Math.max(2, r * 0.25)]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 1.55, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (e.state === 'idle') {
        // digging: progress arc
        const k = digInTime > 0 ? 1 - Math.min(1, o.digLeft / digInTime) : 1;
        ctx.strokeStyle = '#c9b27a';
        ctx.lineWidth = Math.max(1.5, s * 0.07);
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 1.55, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.1, k));
        ctx.stroke();
      }
    }
    const badges: { text: string; color: string }[] = [];
    if (o?.type === 'ambush') badges.push(o.sprung ? { text: '!', color: Math.sin(now * 8) > 0 ? '#ff5a4f' : '#b0302a' } : { text: 'A', color: '#e6a23c' });
    if (e.guardOf !== undefined) badges.push({ text: 'G', color: '#5fd35f' });
    if (e.buildingAt !== undefined) badges.push({ text: 'B', color: '#e8d27a' });
    if (e.order?.type === 'attack') badges.push({ text: '⌖', color: '#ff5a4f' });
    if (e.speedLimit !== undefined) badges.push({ text: '»', color: '#8ab4ff' });
    // phase 12e: movement orders — ⇢ moving, ✱ attack-moving, ■ holding (hold / arrived), ↺ resupplying
    if (resupplying) badges.push({ text: '↺', color: '#e6a23c' });
    else if (mv) badges.push(mv.arrived ? { text: '■', color: '#5fd35f' } : { text: mv.attack ? '✱' : '›', color: mv.attack ? '#ff8a5f' : '#8ab4ff' });
    else if (e.order?.type === 'hold') badges.push({ text: '■', color: '#5fd35f' });
    if (!badges.length || s < 10) return;
    const br = Math.max(4, Math.min(7, s * 0.22));
    let x = p.x + r + br * 0.6;
    const y = p.y + r * 0.6;
    ctx.font = `bold ${Math.round(br * 1.3)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const b of badges) {
      ctx.fillStyle = 'rgba(10,12,16,0.85)';
      ctx.beginPath();
      ctx.arc(x, y, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = b.color;
      ctx.fillText(b.text, x, y + 0.5);
      x += br * 2.1;
    }
    ctx.textBaseline = 'alphabetic';
  }

  /** Phase 12e: dashed line + flag from every selected own unit to the point of its move / hold order. */
  /** 13e: crew / materials / stall label of an unfinished own site; production progress bar over a producing building. */
  private drawSiteAndProduction(src: RenderSource, e: Entity, cx: number, top: number, bw: number, bh: number, s: number): void {
    const ctx = this.ctx;
    if (e.buildRemaining > 0 && this.sc) {
      const si = siteInfo(this.sc, e);
      if (si && s >= 8) {
        const parts: string[] = [];
        if (si.crewsOn) parts.push(`${si.present}/${si.crew}`);
        if (si.matNeed > 0) parts.push(`${si.matHave}/${si.matNeed}`);
        const stalled = si.stalled !== null;
        const text = (stalled ? '! ' : '') + parts.join(' · ');
        if (text.trim() && text !== '! ') {
          const fs = Math.max(9, Math.min(12, s * 0.38));
          ctx.font = `bold ${Math.round(fs)}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          const tw = ctx.measureText(text).width;
          const ty = top - (e.hp < Math.max(1, (defOf(src.defs, e)?.hp ?? e.hp)) ? bh + 3 : 1);
          ctx.fillStyle = 'rgba(10,12,16,0.8)';
          ctx.fillRect(cx - tw / 2 - 3, ty - fs - 2, tw + 6, fs + 3);
          ctx.fillStyle = stalled ? (Math.sin(performance.now() / 150) > 0 ? '#ff7a5f' : '#ffb347') : '#e8d27a';
          ctx.fillText(text, cx, ty);
          ctx.textBaseline = 'alphabetic';
        }
      }
    }
    // phase 17c: timed local upgrade — orange bar (grey while waiting for materials) over the structure
    if (e.upgrading && e.buildRemaining <= 0) {
      const ud = src.defs.upgrades.get(e.upgrading.upgradeId);
      const k = upgradeProgress(ud, e.upgrading);
      const y = top - Math.max(5, bh + 2) - (this.prodAt.has(String(e.id)) ? bh + 3 : 0);
      ctx.fillStyle = 'rgba(0,0,0,0.7)';
      ctx.fillRect(cx - bw / 2 - 1, y - 1, bw + 2, bh + 2);
      ctx.fillStyle = e.upgrading.materialsNeeded > 0 ? '#9aa3b2' : '#ffb347';
      ctx.fillRect(cx - bw / 2, y, bw * k, bh);
    }
    const pk = this.prodAt.get(String(e.id));
    if (pk !== undefined && e.buildRemaining <= 0) {
      const y = top - Math.max(5, bh + 2);
      ctx.fillStyle = 'rgba(0,0,0,0.7)';
      ctx.fillRect(cx - bw / 2 - 1, y - 1, bw + 2, bh + 2);
      ctx.fillStyle = '#6fd0ff';
      ctx.fillRect(cx - bw / 2, y, bw * pk, bh);
    }
  }

  /** 13e: thin yellow line from every builder of the local side to its construction site. */
  private drawCrewLinks(src: RenderSource, cam: Camera, pos: (e: Entity) => EntitySnapshot, side: Side | null, ents: readonly Entity[]): void {
    const ctx = this.ctx;
    ctx.strokeStyle = 'rgba(232,210,122,0.7)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const e of ents) {
      if (e.kind !== 'unit' || e.buildingAt === undefined || (side !== null && e.side !== side)) continue;
      const st = src.state.entities[e.buildingAt];
      if (!st || !st.tile) continue;
      const a = pos(e);
      const p = cam.worldToScreen(a.x, a.y);
      const q = cam.worldToScreen(st.tile.x + st.tile.w / 2, st.tile.y + st.tile.h / 2);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  /** 13e: selected own units with an attack order: red line to the target + crosshair on it. */
  private drawAttackTargets(src: RenderSource, cam: Camera, opt: RenderOptions, pos: (e: Entity) => EntitySnapshot, side: Side | null): void {
    const ids = opt.selectedIds && opt.selectedIds.length ? opt.selectedIds : opt.selectedId != null ? [opt.selectedId] : [];
    if (!ids.length) return;
    const ctx = this.ctx;
    const s = cam.scale;
    const done = new Set<number>();
    for (const id of ids) {
      const e = src.state.entities[id];
      const o = e?.order;
      if (!e || e.kind !== 'unit' || (side !== null && e.side !== side) || o?.type !== 'attack') continue;
      const tg = src.state.entities[o.targetId];
      if (!tg) continue;
      const a = cam.worldToScreen(pos(e).x, pos(e).y);
      const q = cam.worldToScreen(tg.x, tg.y);
      ctx.strokeStyle = 'rgba(255,90,79,0.75)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (done.has(tg.id)) continue;
      done.add(tg.id);
      const fp = tg.kind === 'unit' ? null : footprint(src.defs, tg);
      const r = Math.max(7, (fp ? Math.max(fp.w, fp.h) * 0.6 : (src.defs.units.get(tg.defId)?.radius ?? 0.3) * 1.6) * s);
      ctx.strokeStyle = '#ff5a4f';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
      ctx.moveTo(q.x - r * 1.4, q.y); ctx.lineTo(q.x - r * 0.6, q.y);
      ctx.moveTo(q.x + r * 1.4, q.y); ctx.lineTo(q.x + r * 0.6, q.y);
      ctx.moveTo(q.x, q.y - r * 1.4); ctx.lineTo(q.x, q.y - r * 0.6);
      ctx.moveTo(q.x, q.y + r * 1.4); ctx.lineTo(q.x, q.y + r * 0.6);
      ctx.stroke();
    }
  }

  private drawMoveTargets(src: RenderSource, cam: Camera, opt: RenderOptions, pos: (e: Entity) => EntitySnapshot, side: Side): void {
    const ids = opt.selectedIds && opt.selectedIds.length ? opt.selectedIds : opt.selectedId != null ? [opt.selectedId] : [];
    if (!ids.length) return;
    const ctx = this.ctx;
    const s = cam.scale;
    for (const id of ids) {
      const e = src.state.entities[id];
      const o = e?.order;
      if (!e || e.kind !== 'unit' || e.side !== side || (o?.type !== 'move' && o?.type !== 'hold')) continue;
      const attack = o.type === 'move' && o.attack;
      const color = o.type === 'hold' || (o.type === 'move' && o.arrived) ? '95,211,95' : attack ? '255,138,95' : '138,180,255';
      const a = cam.worldToScreen(pos(e).x, pos(e).y);
      const q = cam.worldToScreen(o.x, o.y);
      const r = Math.max(4, s * 0.22);
      if (o.type === 'move' && !o.arrived) {
        ctx.strokeStyle = `rgba(${color},0.75)`;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // target flag: ring + cross (attack-move: crossed swords-ish double cross)
      ctx.strokeStyle = `rgba(${color},0.95)`;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
      ctx.moveTo(q.x - r * 0.6, q.y); ctx.lineTo(q.x + r * 0.6, q.y);
      ctx.moveTo(q.x, q.y - r * 0.6); ctx.lineTo(q.x, q.y + r * 0.6);
      if (attack) { ctx.moveTo(q.x - r * 0.45, q.y - r * 0.45); ctx.lineTo(q.x + r * 0.45, q.y + r * 0.45); ctx.moveTo(q.x + r * 0.45, q.y - r * 0.45); ctx.lineTo(q.x - r * 0.45, q.y + r * 0.45); }
      ctx.stroke();
    }
  }

  /** Phase 12e: queued build orders of the local side as dashed footprints numbered in queue order. */
  private drawQueuedBuilds(src: RenderSource, cam: Camera, side: Side | null): void {
    if (!side) return;
    const q = src.state.sides[side]?.queue;
    if (!q?.length) return;
    const ctx = this.ctx;
    const s = cam.scale;
    ctx.font = `bold ${Math.max(10, Math.round(s * 0.5))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    q.forEach((c, i) => {
      if (c.type !== 'build') return;
      const b = src.defs.buildings.get(c.defId);
      const w = b?.w ?? 1, h = b?.h ?? 1;
      const tl = cam.worldToScreen(c.x, c.y);
      ctx.fillStyle = 'rgba(230,200,90,0.12)';
      ctx.fillRect(tl.x, tl.y, w * s, h * s);
      ctx.strokeStyle = 'rgba(230,200,90,0.9)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(tl.x + 0.5, tl.y + 0.5, w * s - 1, h * s - 1);
      ctx.setLineDash([]);
      ctx.fillStyle = '#f2d36b';
      ctx.fillText(String(i + 1), tl.x + (w * s) / 2, tl.y + (h * s) / 2);
    });
    ctx.textBaseline = 'alphabetic';
  }

  /** Expanding ring where a move order was just given. */
  private drawPing(cam: Camera, pg: { x: number; y: number; age: number; attack: boolean }): void {
    const ctx = this.ctx;
    const k = Math.min(1, pg.age / 0.7);
    const p = cam.worldToScreen(pg.x, pg.y);
    ctx.strokeStyle = `rgba(${pg.attack ? '255,138,95' : '138,200,255'},${1 - k})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 4 + k * cam.scale * 0.8, 0, Math.PI * 2);
    ctx.stroke();
  }

  /** 23b: thin line truck → group centroid (attach), dashed arrow feeder → target (supply link) */
  private drawSupplyLines(src: RenderSource, cam: Camera, lines: readonly SupplyLine[], pos: (e: Entity) => EntitySnapshot): void {
    const { state, defs } = src;
    const ctx = this.ctx;
    const centre = (e: Entity): { x: number; y: number } => {
      if (e.kind === 'unit') { const q = pos(e); return { x: q.x, y: q.y }; }
      const fp = footprint(defs, e);
      return { x: fp.x + fp.w / 2, y: fp.y + fp.h / 2 };
    };
    ctx.save();
    ctx.lineWidth = 1;
    for (const l of lines) {
      const a = state.entities[l.fromId];
      if (!a) continue;
      let b: { x: number; y: number };
      if (l.toId !== undefined) { const t = state.entities[l.toId]; if (!t) continue; b = centre(t); } else b = { x: l.x ?? 0, y: l.y ?? 0 };
      const ca = centre(a);
      const p = cam.worldToScreen(ca.x, ca.y), q = cam.worldToScreen(b.x, b.y);
      if (l.kind === 'link') {
        ctx.strokeStyle = ctx.fillStyle = 'rgba(240,200,90,0.55)';
        ctx.setLineDash([6, 5]);
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        ctx.setLineDash([]);
        const ang = Math.atan2(q.y - p.y, q.x - p.x), mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
        ctx.beginPath();
        ctx.moveTo(mx + Math.cos(ang) * 6, my + Math.sin(ang) * 6);
        ctx.lineTo(mx + Math.cos(ang + 2.5) * 6, my + Math.sin(ang + 2.5) * 6);
        ctx.lineTo(mx + Math.cos(ang - 2.5) * 6, my + Math.sin(ang - 2.5) * 6);
        ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(120,220,200,0.45)';
        ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(120,220,200,0.6)';
        ctx.beginPath(); ctx.arc(q.x, q.y, 3, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.restore();
  }

  /** Dashed lines from selected guards to their structure, and from a selected structure to its guards. */
  private drawGuardLinks(src: RenderSource, cam: Camera, opt: RenderOptions, pos: (e: Entity) => EntitySnapshot): void {
    const { state, defs } = src;
    const ids = opt.selectedIds && opt.selectedIds.length ? opt.selectedIds : opt.selectedId != null ? [opt.selectedId] : [];
    if (!ids.length) return;
    const ctx = this.ctx;
    const line = (u: Entity, sId: number) => {
      const st = state.entities[sId];
      if (!st) return;
      const a = pos(u);
      const fp = footprint(defs, st);
      const p = cam.worldToScreen(a.x, a.y);
      const q = cam.worldToScreen(fp.x + fp.w / 2, fp.y + fp.h / 2);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    };
    ctx.strokeStyle = 'rgba(95,211,95,0.7)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 4]);
    for (const id of ids) {
      const e = state.entities[id];
      if (!e) continue;
      if (e.kind === 'unit' && e.guardOf !== undefined) line(e, e.guardOf);
      else if (e.kind !== 'unit') {
        for (const k in state.entities) {
          const u = state.entities[k];
          if (u.kind === 'unit' && u.guardOf === e.id) line(u, e.id);
        }
      }
    }
    ctx.setLineDash([]);
  }

  /** Phase 15c: bombard point (crosshair) / watch circle of the selected own guns, with a dashed line from each gun. */
  private drawFireMarks(src: RenderSource, cam: Camera, opt: RenderOptions, pos: (e: Entity) => EntitySnapshot, localSide: Side | null | undefined): void {
    const ids = new Set<number>(opt.selectedIds ?? []);
    if (opt.selectedId != null) ids.add(opt.selectedId);
    if (!ids.size) return;
    const ctx = this.ctx;
    const s = cam.scale;
    const seen = new Set<string>();
    for (const id of ids) {
      const e = src.state.entities[id];
      if (!e || e.hp <= 0 || (localSide != null && e.side !== localSide)) continue;
      const o = e.kind === 'unit' ? e.order : undefined;
      let pt: { x: number; y: number } | null = null;
      let radius: number | null = null;
      if (o?.type === 'bombard') pt = o;
      else if (o?.type === 'watch') { pt = o; radius = o.radius; }
      else if (e.kind === 'tower' && e.fireTarget) { pt = e.fireTarget; radius = e.fireWatchRadius ?? null; }
      if (!pt) continue;
      const c = cam.worldToScreen(pt.x, pt.y);
      const a = cam.worldToScreen(pos(e).x, pos(e).y);
      const col = radius === null ? '255,90,79' : '255,200,80';
      ctx.strokeStyle = `rgba(${col},0.55)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 5]);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(c.x, c.y); ctx.stroke();
      ctx.setLineDash([]);
      const key = `${pt.x},${pt.y},${radius}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (radius === null) {
        const m = Math.max(7, s * 0.45);
        ctx.strokeStyle = `rgb(${col})`;
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(c.x, c.y, m * 0.6, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(c.x - m * 1.3, c.y); ctx.lineTo(c.x - m * 0.3, c.y);
        ctx.moveTo(c.x + m * 0.3, c.y); ctx.lineTo(c.x + m * 1.3, c.y);
        ctx.moveTo(c.x, c.y - m * 1.3); ctx.lineTo(c.x, c.y - m * 0.3);
        ctx.moveTo(c.x, c.y + m * 0.3); ctx.lineTo(c.x, c.y + m * 1.3);
        ctx.stroke();
      } else {
        ctx.fillStyle = `rgba(${col},0.10)`;
        ctx.strokeStyle = `rgba(${col},0.9)`;
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 5]);
        ctx.lineDashOffset = -opt.now * 10;
        ctx.beginPath(); ctx.arc(c.x, c.y, radius * s, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = `rgb(${col})`;
        ctx.beginPath(); ctx.arc(c.x, c.y, 2.5, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  /** Phase 15c preview of bombard / watch: gun range rings, scatter circle at the cursor, watch circle. */
  private drawArtilleryPreview(src: RenderSource, cam: Camera, pv: OrderPreview, pos: (e: Entity) => EntitySnapshot): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const cur = cam.worldToScreen(pv.x, pv.y);
    const bad = pv.blocked === true;
    for (const g of pv.guns ?? []) {
      const e = src.state.entities[g.id];
      if (!e) continue;
      const a = cam.worldToScreen(pos(e).x, pos(e).y);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255,170,90,0.55)';
      ctx.setLineDash([6, 5]);
      ctx.beginPath(); ctx.arc(a.x, a.y, g.range * s, 0, Math.PI * 2); ctx.stroke();
      if (g.minRange > 0) {
        ctx.strokeStyle = 'rgba(255,90,79,0.55)';
        ctx.setLineDash([2, 4]);
        ctx.beginPath(); ctx.arc(a.x, a.y, g.minRange * s, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    const col = bad ? '255,70,60' : pv.kind === 'watch' ? '255,200,80' : '255,150,70';
    if (pv.kind === 'watch') {
      const c = pv.watchCenter ? cam.worldToScreen(pv.watchCenter.x, pv.watchCenter.y) : cur;
      const r = (pv.watchRadius ?? 0) * s;
      ctx.fillStyle = `rgba(${col},0.10)`;
      ctx.strokeStyle = `rgba(${col},0.95)`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(c.x, c.y, Math.max(3, r), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      if (pv.watchCenter) {
        ctx.setLineDash([3, 4]);
        ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(cur.x, cur.y); ctx.stroke();
        ctx.setLineDash([]);
      }
      return;
    }
    const r = (pv.scatter ?? 0) * s;
    ctx.fillStyle = `rgba(${col},0.14)`;
    ctx.strokeStyle = `rgba(${col},0.95)`;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cur.x, cur.y, Math.max(4, r), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    const m = Math.max(6, s * 0.35);
    ctx.beginPath();
    ctx.moveTo(cur.x - m, cur.y); ctx.lineTo(cur.x + m, cur.y);
    ctx.moveTo(cur.x, cur.y - m); ctx.lineTo(cur.x, cur.y + m);
    ctx.stroke();
    if (bad) {
      ctx.beginPath();
      ctx.moveTo(cur.x - m, cur.y - m); ctx.lineTo(cur.x + m, cur.y + m);
      ctx.moveTo(cur.x + m, cur.y - m); ctx.lineTo(cur.x - m, cur.y + m);
      ctx.stroke();
    }
  }

  private drawOrderPreview(src: RenderSource, cam: Camera, pv: OrderPreview, pos: (e: Entity) => EntitySnapshot): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const { state, defs } = src;
    const cur = cam.worldToScreen(pv.x, pv.y);
    if (pv.kind === 'bombard' || pv.kind === 'watch') { this.drawArtilleryPreview(src, cam, pv, pos); return; }
    if (pv.kind === 'guard' || pv.kind === 'attack' || pv.kind === 'construct') {
      const st = pv.targetId != null ? state.entities[pv.targetId] : undefined;
      const hue = pv.kind === 'attack' ? '255,90,79' : pv.kind === 'construct' ? '232,210,122' : '95,211,95';
      if (st) {
        const fp = footprint(defs, st);
        const tl = cam.worldToScreen(fp.x, fp.y);
        ctx.strokeStyle = `rgb(${hue})`;
        ctx.lineWidth = 2;
        ctx.strokeRect(tl.x - 3, tl.y - 3, fp.w * s + 6, fp.h * s + 6);
      }
      ctx.strokeStyle = st ? `rgba(${hue},0.6)` : 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const id of pv.ids) {
        const e = state.entities[id];
        if (!e) continue;
        const p = cam.worldToScreen(pos(e).x, pos(e).y);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(cur.x, cur.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      return;
    }
    if (pv.kind === 'move' || pv.kind === 'attackMove') {
      const col = pv.kind === 'attackMove' ? '255,138,95' : '138,180,255';
      ctx.strokeStyle = `rgba(${col},0.7)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (const id of pv.ids) {
        const e = state.entities[id];
        if (!e) continue;
        const p = cam.worldToScreen(pos(e).x, pos(e).y);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(cur.x, cur.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = `rgba(${col},1)`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cur.x, cur.y, Math.max(5, s * 0.3), 0, Math.PI * 2);
      ctx.stroke();
      return;
    }
    const color = pv.kind === 'ambush' ? '230,162,60' : '201,178,122';
    for (const id of pv.ids) {
      const e = state.entities[id];
      if (!e) continue;
      const a = pos(e);
      const p = cam.worldToScreen(a.x, a.y);
      // 13d: units travel to the spot and dig in there (no entrenchRadius clamp): dashed line to the cursor
      const q = cur;
      ctx.strokeStyle = `rgba(${color},0.9)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.setLineDash([]);
      const m = Math.max(3, s * 0.18);
      ctx.beginPath();
      ctx.moveTo(q.x - m, q.y - m); ctx.lineTo(q.x + m, q.y + m);
      ctx.moveTo(q.x + m, q.y - m); ctx.lineTo(q.x - m, q.y + m);
      ctx.stroke();
    }
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cur.x, cur.y, Math.max(4, s * 0.25), 0, Math.PI * 2);
    ctx.stroke();
  }

  /** 18b: coloured ring + label at the cursor: how much fuel is left on arrival */
  private drawFuelMark(cam: Camera, m: { x: number; y: number; rgb: string; label: string }): void {
    const ctx = this.ctx;
    const c = cam.worldToScreen(m.x, m.y);
    const r = Math.max(7, cam.scale * 0.45);
    ctx.fillStyle = `rgba(${m.rgb},0.22)`;
    ctx.strokeStyle = `rgb(${m.rgb})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    this.label(m.label, c.x, c.y + r + 4, `rgb(${m.rgb})`);
  }

  /** 18b: approximate fuel range on roads of the selected unit (empty tank = outer, retreat level = inner) */
  /** Phase 25b: formation labels at the centroid, goal markers + lines, escort / support / supply and trigger hint links. */
  private drawFormations(cam: Camera, ov: FormationOverlay): void {
    const ctx = this.ctx;
    const arrow = (px: number, py: number, qx: number, qy: number) => {
      const ang = Math.atan2(qy - py, qx - px), mx = (px + qx) / 2, my = (py + qy) / 2;
      ctx.beginPath();
      ctx.moveTo(mx + Math.cos(ang) * 6, my + Math.sin(ang) * 6);
      ctx.lineTo(mx + Math.cos(ang + 2.5) * 6, my + Math.sin(ang + 2.5) * 6);
      ctx.lineTo(mx + Math.cos(ang - 2.5) * 6, my + Math.sin(ang - 2.5) * 6);
      ctx.fill();
    };
    const COL = { escort: '90,170,255', support: '255,150,70', supply: '240,200,90', trigger: '200,200,200' } as const;
    ctx.save();
    ctx.lineWidth = 1.2;
    for (const c of ov.circles) {
      const p = cam.worldToScreen(c.x, c.y);
      ctx.strokeStyle = 'rgba(255,120,110,0.6)';
      ctx.setLineDash([4, 5]);
      ctx.beginPath(); ctx.arc(p.x, p.y, c.radius * cam.scale, 0, Math.PI * 2); ctx.stroke();
    }
    for (const g of ov.triggerGoals ?? []) {
      const p = cam.worldToScreen(g.x, g.y);
      ctx.strokeStyle = 'rgba(200,200,200,0.7)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2); ctx.moveTo(p.x - 11, p.y); ctx.lineTo(p.x + 11, p.y); ctx.moveTo(p.x, p.y - 11); ctx.lineTo(p.x, p.y + 11); ctx.stroke();
    }
    for (const l of ov.links) {
      const p = cam.worldToScreen(l.ax, l.ay), q = cam.worldToScreen(l.bx, l.by);
      ctx.strokeStyle = ctx.fillStyle = `rgba(${COL[l.kind]},${l.kind === 'trigger' ? 0.4 : 0.7})`;
      ctx.setLineDash(l.kind === 'trigger' ? [2, 5] : [7, 5]);
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
      ctx.setLineDash([]);
      arrow(p.x, p.y, q.x, q.y);
    }
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    for (const m of ov.marks) {
      const p = cam.worldToScreen(m.x, m.y);
      const col = m.status === 'engaged' ? '255,110,90' : m.status === 'arrived' ? '110,220,130' : '120,190,255';
      if (m.goal) {
        const g = cam.worldToScreen(m.goal.x, m.goal.y);
        ctx.strokeStyle = ctx.fillStyle = `rgba(${col},0.75)`;
        ctx.setLineDash([8, 6]);
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(g.x, g.y); ctx.stroke();
        ctx.setLineDash([]);
        if (m.goal.radius) { ctx.beginPath(); ctx.arc(g.x, g.y, m.goal.radius * cam.scale, 0, Math.PI * 2); ctx.stroke(); }
        if (m.goal.bombard) {
          ctx.beginPath(); ctx.arc(g.x, g.y, 7, 0, Math.PI * 2); ctx.arc(g.x, g.y, 2, 0, Math.PI * 2);
          ctx.moveTo(g.x - 12, g.y); ctx.lineTo(g.x + 12, g.y); ctx.moveTo(g.x, g.y - 12); ctx.lineTo(g.x, g.y + 12); ctx.stroke();
          ctx.fillText(m.name, g.x, g.y - 16);
        } else {
        ctx.beginPath(); ctx.moveTo(g.x, g.y - 8); ctx.lineTo(g.x + 6, g.y); ctx.lineTo(g.x, g.y + 8); ctx.lineTo(g.x - 6, g.y); ctx.closePath();
        if (m.goal.attack) ctx.fill(); else ctx.stroke();
        ctx.fillText(m.name, g.x, g.y - 12);
        }
      }
      const label = `${m.name} ${m.count}`;
      const w = ctx.measureText(label).width + 8;
      ctx.fillStyle = m.selected ? 'rgba(40,60,90,0.9)' : 'rgba(10,15,25,0.7)';
      ctx.fillRect(p.x - w / 2, p.y - 30, w, 15);
      ctx.strokeStyle = `rgba(${col},0.9)`;
      ctx.strokeRect(p.x - w / 2, p.y - 30, w, 15);
      ctx.fillStyle = `rgb(${col})`;
      ctx.fillText(label, p.x, p.y - 19);
    }
    ctx.restore();
  }

  private drawReachRing(cam: Camera, rr: { x: number; y: number; empty: number; retreat: number }): void {
    const ctx = this.ctx;
    const c = cam.worldToScreen(rr.x, rr.y);
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 6]);
    for (const [rad, col] of [[rr.empty, '255,90,79'], [rr.retreat, '240,200,70']] as const) {
      if (rad <= 0.5) continue;
      ctx.strokeStyle = `rgba(${col},0.7)`;
      ctx.beginPath();
      ctx.arc(c.x, c.y, rad * cam.scale, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  /** 18b: marker over units with fuel 0 (red fuel can) or ammo 0 (orange dot) */
  private drawStranded(cam: Camera, list: readonly { x: number; y: number; kind: 'fuel' | 'ammo' }[]): void {
    const ctx = this.ctx;
    const v = cam.visibleTiles();
    for (const u of list) {
      if (u.x < v.x0 - 1 || u.x > v.x1 + 1 || u.y < v.y0 - 1 || u.y > v.y1 + 1) continue;
      const p = cam.worldToScreen(u.x, u.y);
      const r = Math.max(5, cam.scale * 0.28);
      const y = p.y - cam.scale * 0.75;
      ctx.fillStyle = u.kind === 'fuel' ? '#e0382d' : '#e8963a';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(p.x, y - r);
      ctx.lineTo(p.x + r, y + r);
      ctx.lineTo(p.x - r, y + r);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = `bold ${Math.max(7, Math.round(r * 1.1))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('!', p.x, y + r * 0.4);
      ctx.textBaseline = 'alphabetic';
    }
  }

  private drawSelectBox(b: { x0: number; y0: number; x1: number; y1: number }): void {
    const ctx = this.ctx;
    const x = Math.min(b.x0, b.x1), y = Math.min(b.y0, b.y1);
    const w = Math.abs(b.x1 - b.x0), h = Math.abs(b.y1 - b.y0);
    ctx.fillStyle = 'rgba(120,180,255,0.12)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(150,200,255,0.9)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  }
}

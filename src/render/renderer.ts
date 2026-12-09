/**
 * Canvas 2D renderer for a World + GameState. Pure drawing, no input handling.
 * Positions are interpolated between the previous and current sim tick using `alpha`.
 */
import type { BuildingDef, Side, TowerDef, UnitDef, World } from '../core/schema';
import type { DefIndex, Entity, GameState, Grid } from '../core/types';
import type { Camera } from './camera';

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
}

export interface RenderSource {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  readonly state: GameState;
}

export const SIDE_COLOR: Record<Side, string> = { player: '#4f9bff', enemy: '#ff5a4f' };
const SIDE_TINT: Record<Side, string> = { player: 'rgba(79,155,255,0.28)', enemy: 'rgba(255,90,79,0.28)' };
const KIND_LABEL: Record<string, string> = { hq: 'HQ', factory: 'F', depot: 'D', barracks: 'B', airfield: 'A', lab: 'L' };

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
  private cacheTile = 8;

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

    const ents: Entity[] = [];
    for (const k in state.entities) ents.push(state.entities[k]);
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

    for (const e of ents) if (e.kind !== 'unit') this.drawStructure(defs, cam, e, pos(e), opt);
    for (const e of ents) if (e.kind === 'unit' && e.layer === 'ground') this.drawUnit(defs, cam, e, pos(e));
    this.drawProjectiles(src, cam, opt);
    for (const e of ents) if (e.kind === 'unit' && e.layer === 'air') this.drawUnit(defs, cam, e, pos(e));

    // overlays (bars) on top of all bodies
    for (const e of ents) this.drawBars(src, cam, e, pos(e), opt.now, e.id === opt.selectedId || e.id === opt.hoverId);

    if (world.rules.squads.enabled) this.drawRally(src, cam, opt.localSide === undefined ? 'player' : opt.localSide, opt.now);
    if (opt.ghost) this.drawGhost(defs, cam, opt.ghost);
    ctx.restore();
  }

  // ------------------------------------------------------------ terrain

  private drawTerrain(src: RenderSource, cam: Camera): void {
    const { grid, defs } = src;
    const key = `${grid.width}x${grid.height}:${defs.terrainTypes.map((t) => t.color).join(',')}`;
    if (!this.terrainCache || this.terrainCacheKey !== key) {
      this.buildTerrainCache(grid, defs);
      this.terrainCacheKey = key;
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

  private drawStructure(defs: DefIndex, cam: Camera, e: Entity, pp: EntitySnapshot, opt: RenderOptions): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const def = defOf(defs, e);
    const fp = footprint(defs, e);
    const tl = cam.worldToScreen(fp.x, fp.y);
    const w = fp.w * s, h = fp.h * s;
    const inset = Math.max(1, s * 0.08);
    const building = e.buildRemaining > 0;

    ctx.save();
    if (building) ctx.globalAlpha = 0.55;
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
      if (b?.kind === 'factory' && e.producing) {
        const ammo = defs.ammoTypes.get(e.producing);
        ctx.fillStyle = ammo?.color ?? '#fc0';
        const r = Math.max(2, s * 0.14);
        ctx.beginPath();
        ctx.arc(tl.x + w - inset - r * 1.8, tl.y + inset + r * 1.8, r, 0, Math.PI * 2);
        ctx.fill();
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
    void opt;
  }

  private drawUnit(defs: DefIndex, cam: Camera, e: Entity, pp: EntitySnapshot): void {
    const ctx = this.ctx;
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
      if (e.state === 'entrenched') {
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
    for (const pr of src.state.projectiles) {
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

  private drawBars(src: RenderSource, cam: Camera, e: Entity, pp: EntitySnapshot, now: number, emphasize: boolean): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const def = defOf(src.defs, e);
    if (!def) return;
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
    if (def.ammoCapacity > 0 && !def.infiniteAmmo && !(e.kind === 'unit' && (def as UnitDef).behavior === 'supply')) {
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
        const hasAmmoBar = def.ammoCapacity > 0 && !def.infiniteAmmo && u.behavior !== 'supply';
        const y = top + (bh + 2) * (hasAmmoBar ? 2 : 1);
        const fh = Math.max(2, bh * 0.75);
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(cx - bw / 2 - 1, y - 1, bw + 2, fh + 2);
        const low = k <= u.retreatFuel;
        ctx.fillStyle = k < 0.15 ? (Math.sin(now * Math.PI * 4) > 0 ? '#ff3b30' : '#6b1a16') : low ? '#e6a23c' : '#4fd0e0';
        ctx.fillRect(cx - bw / 2, y, bw * k, fh);
      }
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

  private drawGhost(defs: DefIndex, cam: Camera, g: BuildGhost): void {
    const ctx = this.ctx;
    const s = cam.scale;
    const tl = cam.worldToScreen(g.x, g.y);
    ctx.fillStyle = g.valid ? 'rgba(80,220,120,0.35)' : 'rgba(240,70,60,0.35)';
    ctx.strokeStyle = g.valid ? '#5fe08a' : '#ff5a4f';
    ctx.lineWidth = 2;
    ctx.fillRect(tl.x, tl.y, g.w * s, g.h * s);
    ctx.strokeRect(tl.x + 1, tl.y + 1, g.w * s - 2, g.h * s - 2);
    const def = defs.towers.get(g.defId) ?? defs.buildings.get(g.defId);
    if (def) this.drawRanges(defs, def, tl.x + (g.w * s) / 2, tl.y + (g.h * s) / 2, s);
  }
}

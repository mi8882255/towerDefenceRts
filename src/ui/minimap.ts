/**
 * Phase 12e: minimap (corner overlay, toggled with M). Terrain is rendered once into an offscreen canvas
 * (again when grid.version changes); the base picture (terrain + fog + structure / unit dots) is recomposed
 * every ~200 ms; the camera rectangle is drawn every frame on top. Fog: enemies only if visible, enemy
 * structures also as remembered "ghosts"; the fog overlay of ui/fog.ts darkens unseen tiles.
 * Left click / drag moves the camera; right click with own units selected sends them there (shift = attack-move).
 * Pure helpers (layout, coordinates, dots) are exported for tests.
 */
import type { Side } from '../core/schema';
import type { DefIndex, Entity, GameState, Vec2 } from '../core/types';
import type { Camera } from '../render/camera';
import { footprint, SIDE_COLOR, type FogView } from '../render/renderer';
import type { SimLike } from './sim-factory';

export const MINIMAP_MAX_W = 220;
export const MINIMAP_MAX_H = 150;
/** wall-clock ms between two recompositions of the dots */
export const MINIMAP_INTERVAL_MS = 200;
const STORAGE_KEY = 'td.minimap.v1';

export interface MinimapLayout {
  /** canvas size, px */
  w: number;
  h: number;
  /** px per tile */
  s: number;
}

/** Canvas size for a map: fits in maxW × maxH keeping the aspect ratio. */
export function minimapLayout(mapW: number, mapH: number, maxW = MINIMAP_MAX_W, maxH = MINIMAP_MAX_H): MinimapLayout {
  const s = Math.min(maxW / Math.max(1, mapW), maxH / Math.max(1, mapH));
  return { w: Math.max(1, Math.round(mapW * s)), h: Math.max(1, Math.round(mapH * s)), s };
}

/** Minimap pixel -> world point (tiles), clamped to the map. */
export function minimapToWorld(l: MinimapLayout, px: number, py: number, mapW: number, mapH: number): Vec2 {
  return { x: Math.min(mapW, Math.max(0, px / l.s)), y: Math.min(mapH, Math.max(0, py / l.s)) };
}

/** Camera view as a rectangle on the minimap, clipped to the canvas. */
export function cameraRect(l: MinimapLayout, cam: Pick<Camera, 'x' | 'y' | 'viewW' | 'viewH' | 'scale'>): { x: number; y: number; w: number; h: number } {
  const x0 = Math.max(0, cam.x * l.s), y0 = Math.max(0, cam.y * l.s);
  const x1 = Math.min(l.w, (cam.x + cam.viewW / cam.scale) * l.s), y1 = Math.min(l.h, (cam.y + cam.viewH / cam.scale) * l.s);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

export interface MinimapDot {
  kind: 'structure' | 'unit' | 'ghost';
  side: Side;
  /** tiles: structures — top-left of the footprint and its size; units — centre, w = h = 0 */
  x: number;
  y: number;
  w: number;
  h: number;
  air: boolean;
}

/** What the viewing side sees of the world, for the minimap. */
export interface MinimapView {
  /** viewing side; null = everything visible (spectator / no fog) */
  viewer: Side | null;
  sees(e: Entity): boolean;
  /** 13e: camouflaged enemy structures the viewer does not see (fog off) */
  hidden?(e: Entity): boolean;
  ghosts: readonly Entity[];
}

/** Dots to draw: own always; others only if visible (with fog); remembered enemy structures as ghosts. */
export function collectDots(state: GameState, defs: DefIndex, view: MinimapView): MinimapDot[] {
  const out: MinimapDot[] = [];
  for (const k in state.entities) {
    const e = state.entities[k];
    if (e.hp <= 0) continue;
    if (view.viewer && e.side !== view.viewer && !view.sees(e)) continue;
    if (view.hidden?.(e)) continue;
    if (e.kind === 'unit') out.push({ kind: 'unit', side: e.side, x: e.x, y: e.y, w: 0, h: 0, air: e.layer === 'air' });
    else {
      const fp = footprint(defs, e);
      out.push({ kind: 'structure', side: e.side, x: fp.x, y: fp.y, w: fp.w, h: fp.h, air: false });
    }
  }
  for (const g of view.ghosts) {
    const fp = footprint(defs, g);
    out.push({ kind: 'ghost', side: g.side, x: fp.x, y: fp.y, w: fp.w, h: fp.h, air: false });
  }
  return out;
}

/** "#rgb" / "#rrggbb" -> [r, g, b]; anything else grey. */
export function parseHex(c: string): [number, number, number] {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
  if (!m) return [90, 90, 90];
  let h = m[1];
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export interface MinimapOptions {
  sim: () => SimLike;
  cam: () => Camera;
  /** current fog view of the viewer (FogOfWar.renderView) */
  fogView: () => FogView | null;
  /** viewing side for fog (FogOfWar.viewer) */
  viewer: () => Side | null;
  /** 13e: camouflaged enemy structure not seen by the local side (fog off) */
  hidden?: (e: Entity) => boolean;
  /** own orderable units are selected: right click gives a move order */
  canOrder: () => boolean;
  onCenter(x: number, y: number): void;
  onOrder(x: number, y: number, attack: boolean): void;
}

export class Minimap {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private base: HTMLCanvasElement;
  private terrain: HTMLCanvasElement;
  private layout: MinimapLayout = { w: 1, h: 1, s: 1 };
  private mapW = 0;
  private mapH = 0;
  private gridRef: object | null = null;
  private gridVersion = -1;
  private lastAt = -Infinity;
  private dragging = false;
  private shown: boolean;
  private disposers: (() => void)[] = [];

  constructor(parent: HTMLElement, private opts: MinimapOptions) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'minimap-canvas';
    this.ctx = this.canvas.getContext('2d')!;
    this.base = document.createElement('canvas');
    this.terrain = document.createElement('canvas');
    this.el = document.createElement('div');
    this.el.className = 'minimap panel';
    this.el.append(this.canvas);
    parent.append(this.el);
    let stored: string | null = null;
    try { stored = typeof window !== 'undefined' ? window.localStorage?.getItem(STORAGE_KEY) ?? null : null; } catch { /* no storage */ }
    this.shown = stored !== '0';
    this.el.classList.toggle('hidden', !this.shown);

    this.el.addEventListener('mousedown', (e) => e.stopPropagation());
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (e.button === 0) { this.dragging = true; this.center(e); }
      else if (e.button === 2 && this.opts.canOrder()) {
        const p = this.point(e);
        this.opts.onOrder(p.x, p.y, e.shiftKey);
      }
    });
    const move = (e: MouseEvent) => { if (this.dragging) this.center(e); };
    const up = () => { this.dragging = false; };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    this.disposers.push(() => window.removeEventListener('mousemove', move), () => window.removeEventListener('mouseup', up));
  }

  get visible(): boolean { return this.shown; }

  toggle(): void {
    this.shown = !this.shown;
    this.el.classList.toggle('hidden', !this.shown);
    this.lastAt = -Infinity;
    try { window.localStorage?.setItem(STORAGE_KEY, this.shown ? '1' : '0'); } catch { /* no storage */ }
  }

  destroy(): void {
    for (const d of this.disposers) d();
    this.el.remove();
  }

  private point(e: MouseEvent): Vec2 {
    const r = this.canvas.getBoundingClientRect();
    return minimapToWorld(this.layout, e.clientX - r.left, e.clientY - r.top, this.mapW, this.mapH);
  }

  private center(e: MouseEvent): void {
    const p = this.point(e);
    this.opts.onCenter(p.x, p.y);
  }

  /** Call every frame (cheap: the base picture is recomposed only every MINIMAP_INTERVAL_MS). */
  update(nowMs: number): void {
    if (!this.shown) return;
    const sim = this.opts.sim();
    const { grid } = sim;
    if (grid !== this.gridRef || grid.width !== this.mapW || grid.height !== this.mapH) {
      this.gridRef = grid;
      this.mapW = grid.width;
      this.mapH = grid.height;
      this.layout = minimapLayout(grid.width, grid.height);
      for (const c of [this.canvas, this.base]) { c.width = this.layout.w; c.height = this.layout.h; }
      this.canvas.style.width = `${this.layout.w}px`;
      this.canvas.style.height = `${this.layout.h}px`;
      this.gridVersion = -1;
      this.lastAt = -Infinity;
    }
    if (grid.version !== this.gridVersion) {
      this.gridVersion = grid.version;
      this.renderTerrain(sim);
      this.lastAt = -Infinity;
    }
    if (nowMs - this.lastAt >= MINIMAP_INTERVAL_MS) {
      this.lastAt = nowMs;
      this.renderBase(sim);
    }
    this.canvas.style.cursor = this.opts.canOrder() ? 'crosshair' : 'pointer';
    const { ctx } = this;
    ctx.clearRect(0, 0, this.layout.w, this.layout.h);
    ctx.drawImage(this.base, 0, 0);
    const r = cameraRect(this.layout, this.opts.cam());
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.max(1, Math.round(r.w) - 1), Math.max(1, Math.round(r.h) - 1));
  }

  /** Terrain colours, one pixel per tile, into the offscreen canvas. */
  private renderTerrain(sim: SimLike): void {
    const { grid, defs } = sim;
    const t = this.terrain;
    t.width = grid.width;
    t.height = grid.height;
    const img = new ImageData(grid.width, grid.height);
    const colors = defs.terrainTypes.map((tt) => parseHex(tt.color));
    for (let i = 0; i < grid.terrain.length; i++) {
      const c = colors[grid.terrain[i]] ?? colors[0] ?? [90, 90, 90];
      img.data[i * 4] = c[0]; img.data[i * 4 + 1] = c[1]; img.data[i * 4 + 2] = c[2]; img.data[i * 4 + 3] = 255;
    }
    t.getContext('2d')!.putImageData(img, 0, 0);
  }

  private renderBase(sim: SimLike): void {
    const g = this.base.getContext('2d')!;
    const { w, h, s } = this.layout;
    g.clearRect(0, 0, w, h);
    g.imageSmoothingEnabled = false;
    g.drawImage(this.terrain, 0, 0, w, h);
    const fog = this.opts.fogView();
    if (fog) {
      g.imageSmoothingEnabled = true;
      g.drawImage(fog.overlay, 0, 0, w, h);
    }
    const viewer = this.opts.viewer();
    const dots = collectDots(sim.state, sim.defs, {
      viewer,
      sees: (e) => !!fog && fog.entities.has(e.id),
      hidden: this.opts.hidden,
      ghosts: fog?.ghosts ?? [],
    });
    // structures first, then units / aircraft on top
    for (const pass of ['ghost', 'structure', 'unit'] as const) {
      for (const d of dots) {
        if (d.kind !== pass) continue;
        g.globalAlpha = d.kind === 'ghost' ? 0.55 : 1;
        g.fillStyle = SIDE_COLOR[d.side];
        if (d.kind === 'unit') {
          const r = d.air ? 1.6 : 1.3;
          g.fillRect(Math.round(d.x * s - r), Math.round(d.y * s - r), r * 2, r * 2);
        } else {
          g.fillRect(Math.floor(d.x * s), Math.floor(d.y * s), Math.max(3, Math.ceil(d.w * s)), Math.max(3, Math.ceil(d.h * s)));
          g.strokeStyle = 'rgba(0,0,0,0.6)';
          g.lineWidth = 1;
          g.strokeRect(Math.floor(d.x * s) + 0.5, Math.floor(d.y * s) + 0.5, Math.max(3, Math.ceil(d.w * s)) - 1, Math.max(3, Math.ceil(d.h * s)) - 1);
        }
      }
    }
    g.globalAlpha = 1;
  }
}

/**
 * 2D camera: world (tiles) <-> screen (CSS pixels) conversion, pan and zoom.
 * screen = (world - pos) * tileSize * zoom
 */
import type { Vec2 } from '../core/types';

export const BASE_TILE = 24;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 4;

export class Camera {
  /** world coordinate (tiles) at the top-left corner of the viewport */
  x = 0;
  y = 0;
  zoom = 1;
  /** lowest allowed zoom; lowered for huge maps (see ui17.minZoomFor) */
  minZoom = MIN_ZOOM;
  /** viewport size, CSS px */
  viewW = 800;
  viewH = 600;

  get scale(): number {
    return BASE_TILE * this.zoom;
  }

  setViewport(w: number, h: number): void {
    this.viewW = w;
    this.viewH = h;
  }

  worldToScreen(wx: number, wy: number): Vec2 {
    return { x: (wx - this.x) * this.scale, y: (wy - this.y) * this.scale };
  }

  screenToWorld(sx: number, sy: number): Vec2 {
    return { x: sx / this.scale + this.x, y: sy / this.scale + this.y };
  }

  /** pan by a screen-space delta (px) */
  panScreen(dx: number, dy: number): void {
    this.x -= dx / this.scale;
    this.y -= dy / this.scale;
  }

  /** multiply zoom by `factor`, keeping the world point under (sx, sy) fixed */
  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.screenToWorld(sx, sy);
    this.zoom = Math.min(MAX_ZOOM, Math.max(this.minZoom, this.zoom * factor));
    this.x = before.x - sx / this.scale;
    this.y = before.y - sy / this.scale;
  }

  /** fit a w×h tile map into the viewport minus screen insets (HUD panels), centred in the free area */
  fit(mapW: number, mapH: number, inset: { left: number; top: number; right: number; bottom: number } = { left: 16, top: 16, right: 16, bottom: 16 }): void {
    const fw = Math.max(50, this.viewW - inset.left - inset.right);
    const fh = Math.max(50, this.viewH - inset.top - inset.bottom);
    const zx = fw / (mapW * BASE_TILE);
    const zy = fh / (mapH * BASE_TILE);
    this.zoom = Math.min(MAX_ZOOM, Math.max(this.minZoom, Math.min(zx, zy)));
    const cx = inset.left + fw / 2, cy = inset.top + fh / 2;
    this.x = mapW / 2 - cx / this.scale;
    this.y = mapH / 2 - cy / this.scale;
  }

  centerOn(wx: number, wy: number): void {
    this.x = wx - this.viewW / 2 / this.scale;
    this.y = wy - this.viewH / 2 / this.scale;
  }

  /** keep at least part of the map on screen */
  clamp(mapW: number, mapH: number): void {
    const vw = this.viewW / this.scale;
    const vh = this.viewH / this.scale;
    this.x = Math.min(mapW - vw * 0.2, Math.max(-vw * 0.8, this.x));
    this.y = Math.min(mapH - vh * 0.2, Math.max(-vh * 0.8, this.y));
  }

  /** visible tile range (inclusive-exclusive), for culling */
  visibleTiles(): { x0: number; y0: number; x1: number; y1: number } {
    return {
      x0: Math.floor(this.x),
      y0: Math.floor(this.y),
      x1: Math.ceil(this.x + this.viewW / this.scale),
      y1: Math.ceil(this.y + this.viewH / this.scale),
    };
  }
}

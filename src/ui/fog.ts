/**
 * Phase 10a: fog of war in the UI — visibility of the viewing side (core/visibility.ts, recomputed
 * at most ~5×/s), explored tiles and remembered enemy structures ("ghosts", last seen state).
 * The memory lives here, per game and per viewing side; never in GameState (each network client
 * keeps its own). Also the top-bar controls: fog level (single-player) and the spectator's view.
 */
import type { Fog, Side } from '../core/schema';
import type { Entity } from '../core/types';
import { computeVisibility, visibleAt, type Visibility } from '../core/visibility';
import type { FogView } from '../render/renderer';
import type { SimLike } from './sim-factory';
import { h } from './dom';
import { t } from '../i18n';
import { sideName } from './hud';

/** minimum wall-clock ms between two visibility computations */
export const FOG_INTERVAL_MS = 200;
/** overlay alpha (0..255): never seen / seen before but not visible now */
const DARK_HIDDEN = 215;
const DARK_EXPLORED = 120;

interface SideMemory {
  explored: Uint8Array;
  /** enemy structure id -> snapshot as last seen */
  ghosts: Map<number, Entity>;
}

export type FogViewChoice = Side | 'all';

export class FogOfWar {
  /** current fog level (the world's rules.fog after launch options; single-player may toggle it) */
  level: Fog;
  /** spectator: whose eyes ('all' = no fog) */
  view: FogViewChoice = 'all';
  private vis: Visibility | null = null;
  private visSide: Side | null = null;
  private memory = new Map<Side, SideMemory>();
  private lastAt = -Infinity;
  private lastTick = -1;
  private dirty = true;
  private overlay: HTMLCanvasElement;
  private image: ImageData | null = null;
  private fogView: FogView | null = null;
  /** time of the last computation, ms (perf readout) */
  lastCostMs = 0;

  constructor(private sim: () => SimLike, private localSide: Side | null, level: Fog) {
    this.level = level;
    this.overlay = document.createElement('canvas');
  }

  /** Side whose fog is shown, or null when everything is visible. */
  viewer(): Side | null {
    if (this.level === 'off') return null;
    return this.localSide ?? (this.view === 'all' ? null : this.view);
  }

  /** Side for side-dependent drawing (build zones, order marks): the local side, or the spectator's view. */
  drawSide(): Side | null {
    return this.localSide ?? (this.view === 'all' ? null : this.view);
  }

  setLevel(level: Fog): void { this.level = level; this.dirty = true; }
  setView(v: FogViewChoice): void { this.view = v; this.dirty = true; }

  /** Recomputes when due (at most every FOG_INTERVAL_MS and only after the sim advanced) or forced. */
  update(nowMs: number): void {
    const side = this.viewer();
    if (!side) { this.fogView = null; return; }
    const sim = this.sim();
    if (!this.dirty && side === this.visSide && (nowMs - this.lastAt < FOG_INTERVAL_MS || sim.state.tick === this.lastTick)) return;
    this.dirty = false;
    this.lastAt = nowMs;
    this.lastTick = sim.state.tick;
    const t0 = performance.now();
    this.recompute(sim, side);
    this.lastCostMs = performance.now() - t0;
  }

  /** What the renderer needs, or null without fog. */
  renderView(): FogView | null {
    return this.viewer() ? this.fogView : null;
  }

  /** Is a world point visible to the viewer (true without fog). */
  visibleAt = (x: number, y: number): boolean => {
    const v = this.vis;
    if (!this.viewer() || !v) return true;
    return visibleAt(v, this.sim().grid, x, y);
  };

  /** Can the viewer see this entity (own: always; true without fog). */
  sees(e: Entity | undefined): boolean {
    if (!e) return false;
    const side = this.viewer();
    if (!side || e.side === side) return true;
    return !!this.vis?.entities.has(e.id);
  }

  private mem(sim: SimLike, side: Side): SideMemory {
    let m = this.memory.get(side);
    if (!m || m.explored.length !== sim.grid.width * sim.grid.height) {
      m = { explored: new Uint8Array(sim.grid.width * sim.grid.height), ghosts: new Map() };
      this.memory.set(side, m);
    }
    return m;
  }

  private recompute(sim: SimLike, side: Side): void {
    const vis = computeVisibility(sim, side, this.level);
    this.vis = vis;
    this.visSide = side;
    const { width: W, height: H } = sim.grid;
    const m = this.mem(sim, side);
    const tiles = vis.tiles;
    for (let i = 0; i < tiles.length; i++) if (tiles[i]) m.explored[i] = 1;

    // ghosts: refresh what is seen; forget what should be visible but is gone
    const state = sim.state;
    for (const id of vis.entities) {
      const e = state.entities[id];
      if (!e || e.side === side || e.kind === 'unit') continue;
      m.ghosts.set(id, { ...e, weapons: e.weapons.map((w) => ({ ...w })), ammo: {}, tile: e.tile && { ...e.tile } });
    }
    const ghosts: Entity[] = [];
    for (const [id, g] of m.ghosts) {
      if (vis.entities.has(id)) continue; // drawn live
      if (g.tile ? anyTile(tiles, W, g.tile) : visibleAt(vis, sim.grid, g.x, g.y)) { m.ghosts.delete(id); continue; }
      ghosts.push(g);
    }
    ghosts.sort((a, b) => a.id - b.id);

    // overlay: 1 px per tile, alpha = darkness
    if (this.overlay.width !== W || this.overlay.height !== H || !this.image) {
      this.overlay.width = W;
      this.overlay.height = H;
      this.image = new ImageData(W, H);
    }
    const px = this.image.data;
    for (let i = 0; i < tiles.length; i++) {
      const o = i * 4;
      px[o] = 8; px[o + 1] = 10; px[o + 2] = 14;
      px[o + 3] = tiles[i] ? 0 : m.explored[i] ? DARK_EXPLORED : DARK_HIDDEN;
    }
    this.overlay.getContext('2d')!.putImageData(this.image, 0, 0);
    this.fogView = { side, entities: vis.entities, visibleAt: this.visibleAt, ghosts, overlay: this.overlay };
  }
}

function anyTile(tiles: Uint8Array, W: number, t: { x: number; y: number; w: number; h: number }): boolean {
  for (let y = t.y; y < t.y + t.h; y++) for (let x = t.x; x < t.x + t.w; x++) if (tiles[y * W + x]) return true;
  return false;
}

const LEVELS: readonly Fog[] = ['off', 'territory', 'vision'];

/**
 * Top-bar controls: fog level select (single-player; network games show the fixed level) and,
 * for a spectator, whose eyes to watch through.
 */
export function fogControls(fog: FogOfWar, opts: { net: boolean; spectator: boolean; onLevel: (f: Fog) => void }): HTMLElement {
  const box = h('span', { class: 'fog-controls' });
  if (opts.net) {
    if (fog.level !== 'off') box.append(h('span', { class: 'tag', text: `${t('hud.fog')}: ${t(`fog.${fog.level}`)}`, title: t('hud.fogFixed', { level: t(`fog.${fog.level}`) }) }));
    return box;
  }
  const sel = h('select', { title: t('hud.fogTip') });
  for (const l of LEVELS) {
    const o = h('option', { text: t(`fog.${l}`) });
    o.value = l;
    sel.append(o);
  }
  sel.value = fog.level;
  sel.addEventListener('change', () => { opts.onLevel(sel.value as Fog); sel.blur(); });
  box.append(h('span', { class: 'muted', text: t('hud.fog') }), sel);
  if (opts.spectator) {
    const v = h('select', { title: t('hud.fogViewTip') });
    for (const [val, text] of [['all', t('fogView.all')], ['player', sideName('player')], ['enemy', sideName('enemy')]] as const) {
      const o = h('option', { text });
      o.value = val;
      v.append(o);
    }
    v.value = fog.view;
    v.addEventListener('change', () => { fog.setView(v.value as FogViewChoice); v.blur(); });
    box.append(h('span', { class: 'muted', text: t('hud.fogView') }), v);
  }
  return box;
}

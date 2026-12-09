/**
 * Game screen: fixed-timestep loop (sim at world.rules.tickRate, render with interpolation),
 * camera/mouse/keyboard input -> Commands, HUD wiring.
 */
import type { World } from '../core/schema';
import type { Entity } from '../core/types';
import { canPlace } from '../core/grid';
import { Camera } from '../render/camera';
import { Effects } from '../render/effects';
import { Renderer, footprint, snapshot, type BuildGhost, type PrevSnapshot } from '../render/renderer';
import { Hud, buildableDefs, structureSize } from './hud';
import { createSim, type SimLike } from './sim-factory';
import { createEnemyAi, type AiRunner } from '../ai';
import { loadAiSettings } from '../ai/settings';
import { openSettingsDialog } from './settings-dialog';

const MAX_STEPS_PER_FRAME = 40;
const KEY_PAN_SPEED = 900; // px/s
const DRAG_THRESHOLD = 4; // px
/** screen area covered by HUD panels (see style.css), kept free when fitting the map */
const HUD_INSET = { left: 12, top: 54, right: 260, bottom: 30 };

export interface GameOptions {
  onExit: () => void;
}

export class Game {
  private sim: SimLike;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cam = new Camera();
  private renderer: Renderer;
  private effects: Effects;
  private hud: Hud;
  private prev: PrevSnapshot | null = null;
  private acc = 0;
  private lastFrame = 0;
  private raf = 0;
  private speed = 1;
  private lastSpeed = 1;
  private selectedId: number | null = null;
  private hoverId: number | null = null;
  private buildDef: string | null = null;
  private mouse = { x: -1, y: -1, inside: false };
  private drag: { button: number; x: number; y: number; moved: boolean } | null = null;
  private keys = new Set<string>();
  private dpr = 1;
  private ro: ResizeObserver;
  private disposers: (() => void)[] = [];
  /** enemy AI (null when off); runs outside the deterministic core */
  private ai: AiRunner | null = null;
  private aiStatusAt = 0;
  private closeSettings: (() => void) | null = null;

  constructor(private container: HTMLElement, private world: World, private opts: GameOptions) {
    this.sim = createSim(world);
    container.classList.add('game-screen');
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'game-canvas';
    container.append(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.renderer = new Renderer(this.ctx);
    this.effects = new Effects(this.sim.defs);
    this.hud = this.makeHud();
    this.startAi();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.cam.fit(this.sim.grid.width, this.sim.grid.height, HUD_INSET);
    this.bindInput();
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.ai?.dispose();
    this.ai = null;
    this.closeSettings?.();
    this.ro.disconnect();
    for (const d of this.disposers) d();
    this.hud.destroy();
    this.canvas.remove();
    this.container.classList.remove('game-screen');
  }

  private makeHud(): Hud {
    return new Hud(this.container, this.sim, {
      getBuild: () => this.buildDef,
      setBuild: (id) => this.setBuild(id),
      select: (id) => { this.selectedId = id; },
      getSpeed: () => this.speed,
      setSpeed: (s) => this.setSpeed(s),
      exit: () => this.opts.onExit(),
      restart: () => this.restart(),
      openSettings: () => this.openSettings(),
    });
  }

  // ---------------------------------------------------------------- enemy AI

  /** (Re)creates the enemy AI from the world + app settings and wires it to the chat panel. */
  private startAi(note?: string): void {
    this.ai?.dispose();
    const settings = loadAiSettings();
    const chat = this.hud.chat;
    this.ai = createEnemyAi(this.sim, settings, (m) => chat.add(m));
    chat.setVisible(!!this.ai);
    if (this.ai) {
      const s = this.ai.stats;
      const what = s.mode === 'llm' ? `LLM (${settings.model || 'auto model'} @ ${settings.endpoint})` : s.mode;
      chat.add({ kind: 'system', text: `${note ? note + ' ' : ''}Enemy AI: ${what}.`, time: this.sim.state.time });
    }
    this.updateAiStatus();
  }

  private updateAiStatus(): void {
    const ai = this.ai;
    if (!ai) return;
    const s = ai.stats;
    const debug = [
      `mode: ${s.mode}${ai.thinking ? ' (thinking…)' : ''}`,
      `thinks: ${s.thinks}, skipped (busy): ${s.skipped}`,
      `commands sent: ${s.commands}`,
      `rejected by game: ${s.rejected}${s.lastRejectReasons.length ? ` (last: ${s.lastRejectReasons.join(', ')})` : ''}`,
      `dropped as invalid: ${s.dropped}`,
      s.mode === 'llm' ? `fallbacks: ${s.fallbacks}, last latency: ${(s.lastLatencyMs / 1000).toFixed(1)} s` : '',
      s.lastError ? `last error: ${s.lastError}` : '',
    ].filter(Boolean).join('\n');
    const label = `${s.mode === 'llm' ? 'LLM' : 'scripted'}${ai.thinking ? ' …' : ''}${s.rejected + s.dropped ? ` · ✗${s.rejected + s.dropped}` : ''}`;
    this.hud.chat.setStatus(label, debug);
  }

  private openSettings(): void {
    if (this.closeSettings) return;
    const prevSpeed = this.speed;
    this.setSpeed(0);
    this.closeSettings = openSettingsDialog({
      worldMode: this.world.ai.enemy,
      onClose: (saved) => {
        this.closeSettings = null;
        this.setSpeed(prevSpeed);
        if (saved) this.startAi('Settings applied.');
      },
    });
  }

  restart(): void {
    this.sim = createSim(this.world);
    this.effects = new Effects(this.sim.defs);
    this.renderer.invalidateTerrain();
    this.hud.destroy();
    this.hud = this.makeHud();
    this.startAi();
    this.prev = null;
    this.acc = 0;
    this.selectedId = null;
    this.buildDef = null;
    this.setSpeed(1);
  }

  private setSpeed(s: number): void {
    if (s > 0) this.lastSpeed = s;
    this.speed = s;
  }

  private setBuild(id: string | null): void {
    this.buildDef = id;
    if (id) this.selectedId = null;
  }

  // ---------------------------------------------------------------- loop

  private frame = (now: number): void => {
    this.raf = requestAnimationFrame(this.frame);
    const realDt = Math.min(0.25, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const nowSec = now / 1000;

    this.panByKeys(realDt);

    const tickDt = 1 / this.sim.world.rules.tickRate;
    if (this.speed > 0 && this.sim.state.outcome === 'playing') {
      this.acc += realDt * this.speed;
      let steps = 0;
      while (this.acc >= tickDt && steps < MAX_STEPS_PER_FRAME) {
        this.prev = snapshot(this.sim.state);
        const events = this.sim.step();
        this.effects.update(nowSec);
        this.effects.push(events, this.sim.state);
        this.hud.onEvents(events);
        this.ai?.onStep(events);
        this.acc -= tickDt;
        steps++;
      }
      if (steps === MAX_STEPS_PER_FRAME) this.acc = 0; // can't keep up: drop time rather than spiral
    }
    const alpha = Math.min(1, this.acc / tickDt);

    if (this.selectedId != null && !this.sim.state.entities[this.selectedId]) this.selectedId = null;
    this.hoverId = this.mouse.inside && !this.drag ? this.pick(this.mouse.x, this.mouse.y)?.id ?? null : null;
    this.effects.update(nowSec);

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.renderer.render(this.sim, this.cam, {
      alpha,
      prev: this.prev,
      selectedId: this.selectedId,
      ghost: this.ghost(),
      now: nowSec,
      buildMode: this.buildDef != null,
      hoverId: this.hoverId,
    });
    this.effects.draw(this.ctx, this.cam);
    this.hud.update(this.selectedId);
    if (this.ai && now - this.aiStatusAt > 400) {
      this.aiStatusAt = now;
      this.updateAiStatus();
    }
    this.canvas.style.cursor = this.drag?.moved ? 'grabbing' : this.buildDef ? 'crosshair' : this.hoverId != null ? 'pointer' : 'default';
  };

  private resize(): void {
    const r = this.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = `${r.width}px`;
    this.canvas.style.height = `${r.height}px`;
    this.cam.setViewport(r.width, r.height);
  }

  // ---------------------------------------------------------------- build ghost & picking

  private ghost(): BuildGhost | null {
    if (!this.buildDef || !this.mouse.inside) return null;
    const { w, h } = structureSize(this.sim.defs, this.buildDef);
    const m = this.cam.screenToWorld(this.mouse.x, this.mouse.y);
    const x = Math.floor(m.x - w / 2 + 0.5);
    const y = Math.floor(m.y - h / 2 + 0.5);
    const def = this.sim.defs.towers.get(this.buildDef) ?? this.sim.defs.buildings.get(this.buildDef);
    const affordable = !!def && this.sim.state.sides.player.money >= def.cost;
    const valid = affordable && canPlace(this.sim.grid, this.sim.defs, this.sim.world, 'player', x, y, w, h);
    return { defId: this.buildDef, x, y, w, h, valid };
  }

  /** entity under a screen point: air units, then ground units, then structures */
  private pick(sx: number, sy: number): Entity | null {
    const m = this.cam.screenToWorld(sx, sy);
    const { defs, state } = this.sim;
    let best: Entity | null = null;
    let bestScore = Infinity;
    const minPick = 6 / this.cam.scale; // at least 6px
    for (const k in state.entities) {
      const e = state.entities[k];
      if (e.kind === 'unit') {
        const r = Math.max(defs.units.get(e.defId)?.radius ?? 0.3, minPick) + 0.1;
        const d = Math.hypot(e.x - m.x, e.y - m.y);
        const score = d - (e.layer === 'air' ? 10 : 5);
        if (d <= r && score < bestScore) { best = e; bestScore = score; }
      } else {
        const fp = footprint(defs, e);
        if (m.x >= fp.x && m.x < fp.x + fp.w && m.y >= fp.y && m.y < fp.y + fp.h && 0 < bestScore) {
          best = e; bestScore = 0;
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- input

  private on<K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => void, opts?: AddEventListenerOptions): void;
  private on<K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions): void;
  private on(target: EventTarget, type: string, fn: (e: never) => void, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn as EventListener, opts);
    this.disposers.push(() => target.removeEventListener(type, fn as EventListener, opts));
  }

  private bindInput(): void {
    const c = this.canvas;
    this.on(c, 'contextmenu', (e) => e.preventDefault());
    this.on(c, 'mousedown', (e) => {
      const p = this.local(e);
      if (e.button === 1 || e.button === 2) {
        e.preventDefault();
        this.drag = { button: e.button, x: p.x, y: p.y, moved: false };
      } else if (e.button === 0) {
        this.leftClick(p.x, p.y, e.shiftKey);
      }
    });
    this.on(window, 'mousemove', (e) => {
      const p = this.local(e);
      this.mouse.x = p.x;
      this.mouse.y = p.y;
      if (this.drag) {
        const dx = p.x - this.drag.x, dy = p.y - this.drag.y;
        if (!this.drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) this.drag.moved = true;
        if (this.drag.moved) {
          this.cam.panScreen(dx, dy);
          this.cam.clamp(this.sim.grid.width, this.sim.grid.height);
          this.drag.x = p.x;
          this.drag.y = p.y;
        }
      }
    });
    this.on(window, 'mouseup', (e) => {
      if (this.drag && e.button === this.drag.button) {
        if (!this.drag.moved && e.button === 2) {
          // right click without drag: cancel build mode / deselect
          if (this.buildDef) this.buildDef = null;
          else this.selectedId = null;
        }
        this.drag = null;
      }
    });
    this.on(c, 'mouseenter', () => { this.mouse.inside = true; });
    this.on(c, 'mouseleave', () => { this.mouse.inside = false; });
    this.on(c, 'mousemove', () => { this.mouse.inside = true; });
    this.on(c, 'wheel', (e) => {
      e.preventDefault();
      const p = this.local(e);
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      this.cam.zoomAt(p.x, p.y, factor);
      this.cam.clamp(this.sim.grid.width, this.sim.grid.height);
    }, { passive: false });

    this.on(window, 'keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      this.keys.add(e.code);
      if (e.code === 'Escape') {
        if (this.buildDef) this.buildDef = null;
        else this.selectedId = null;
      } else if (e.code === 'Space') {
        e.preventDefault();
        this.setSpeed(this.speed === 0 ? this.lastSpeed : 0);
      } else if (/^Digit[1-9]$/.test(e.code)) {
        const list = buildableDefs(this.sim.world, this.sim.defs, this.sim.state.sides.player);
        const d = list[Number(e.code.slice(5)) - 1];
        if (d) this.setBuild(this.buildDef === d.id ? null : d.id);
      } else if (e.code === 'Delete' || e.code === 'Backspace') {
        const s = this.selectedId != null ? this.sim.state.entities[this.selectedId] : undefined;
        if (s && s.side === 'player' && s.kind !== 'unit') {
          this.sim.enqueue({ type: 'sell', side: 'player', entityId: s.id });
          this.selectedId = null;
        }
      } else if (e.code === 'KeyF') {
        this.cam.fit(this.sim.grid.width, this.sim.grid.height, HUD_INSET);
      }
    });
    this.on(window, 'keyup', (e) => { this.keys.delete(e.code); });
    this.on(window, 'blur', () => { this.keys.clear(); this.drag = null; });
  }

  private local(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private leftClick(sx: number, sy: number, shift: boolean): void {
    if (this.buildDef) {
      const g = this.ghost();
      if (g && g.valid) {
        this.sim.enqueue({ type: 'build', side: 'player', defId: g.defId, x: g.x, y: g.y });
        if (!shift) this.buildDef = null;
      }
      return;
    }
    const e = this.pick(sx, sy);
    this.selectedId = e ? e.id : null;
  }

  private panByKeys(dt: number): void {
    let dx = 0, dy = 0;
    const k = this.keys;
    if (k.has('KeyA') || k.has('ArrowLeft')) dx += 1;
    if (k.has('KeyD') || k.has('ArrowRight')) dx -= 1;
    if (k.has('KeyW') || k.has('ArrowUp')) dy += 1;
    if (k.has('KeyS') || k.has('ArrowDown')) dy -= 1;
    if (dx || dy) {
      this.cam.panScreen(dx * KEY_PAN_SPEED * dt, dy * KEY_PAN_SPEED * dt);
      this.cam.clamp(this.sim.grid.width, this.sim.grid.height);
    }
  }
}

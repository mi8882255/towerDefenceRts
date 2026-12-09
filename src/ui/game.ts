/**
 * Game screen: fixed-timestep loop (sim at world.rules.tickRate, render with interpolation),
 * camera/mouse/keyboard input -> Commands, HUD wiring.
 * Side-agnostic (phase 8b): `localSide` is the side this UI commands (null = spectator); AI runs
 * any side marked 'ai' in the launch options; network games step through a Lockstep.
 */
import type { Side, World } from '../core/schema';
import type { Command, Entity, GameEvent } from '../core/types';
import { canPlace } from '../core/grid';
import { Camera } from '../render/camera';
import { Effects } from '../render/effects';
import { Renderer, footprint, snapshot, type BuildGhost, type PrevSnapshot } from '../render/renderer';
import { Hud, SIDE_NAME, buildableDefs, structureSize } from './hud';
import { createSim, type SimLike } from './sim-factory';
import { createSideAi, type AiRunner } from '../ai';
import type { AiRunnerSim } from '../ai/runner';
import { effectiveAiMode, loadAiSettings } from '../ai/settings';
import { openSettingsDialog } from './settings-dialog';
import type { LaunchOptions } from '../net/protocol';
import type { RelayClient } from '../net/client';
import { Lockstep } from '../net/lockstep';

const MAX_STEPS_PER_FRAME = 40;
const KEY_PAN_SPEED = 900; // px/s
const DRAG_THRESHOLD = 4; // px
/** screen area covered by HUD panels (see style.css), kept free when fitting the map */
const HUD_INSET = { left: 12, top: 54, right: 260, bottom: 30 };

/** stalls shorter than this aren't shown */
const STALL_SHOW_MS = 300;
/** net games: at most this much real time is caught up after a stall / hidden tab, s */
const NET_MAX_LAG = 1;

export interface NetGameOptions {
  client: RelayClient;
  /** this client's side (host = player, guest = enemy) */
  side: Side;
  seed: number;
  code: string;
}

export interface GameOptions {
  /** leave the game; `message` is shown in the menu (disconnects etc.) */
  onExit: (message?: string) => void;
  /** who controls each side + waves; default: human player vs the world's enemy AI, world waves */
  launch?: LaunchOptions;
  /** network game (the launch's 'remote' side is the peer) */
  net?: NetGameOptions;
  seed?: number;
}

export const DEFAULT_LAUNCH: LaunchOptions = { player: 'human', enemy: 'ai', waves: 'world' };

/** World as launched: waves 'off' removes all waves. */
export function launchWorld(world: World, waves: LaunchOptions['waves']): World {
  return waves === 'off' ? { ...world, waves: [] } : world;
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
  /** AI runners (one per 'ai' side); run outside the deterministic core */
  private ais: AiRunner[] = [];
  private aiStatusAt = 0;
  private closeSettings: (() => void) | null = null;
  private launch: LaunchOptions;
  private world: World;
  /** side commanded from this UI, null = spectator */
  readonly localSide: Side | null;
  private lockstep: Lockstep | null = null;
  private lastStep = 0;
  private stallSince = 0;
  private pump: ReturnType<typeof setInterval> | null = null;
  private exited = false;

  constructor(private container: HTMLElement, world: World, private opts: GameOptions) {
    this.launch = opts.launch ?? DEFAULT_LAUNCH;
    this.world = launchWorld(world, this.launch.waves);
    this.localSide = opts.net ? opts.net.side
      : this.launch.player === 'human' ? 'player' : this.launch.enemy === 'human' ? 'enemy' : null;
    this.sim = createSim(this.world, opts.net?.seed ?? opts.seed ?? 1);
    container.classList.add('game-screen');
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'game-canvas';
    container.append(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.renderer = new Renderer(this.ctx);
    this.effects = new Effects(this.sim.defs);
    this.hud = this.makeHud();
    if (opts.net) this.startNet(opts.net);
    this.startAi();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.focusHome();
    this.bindInput();
    this.lastFrame = this.lastStep = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    if (this.pump) clearInterval(this.pump);
    this.pump = null;
    if (this.opts.net) {
      this.opts.net.client.onClose = null;
      this.opts.net.client.close();
    }
    this.lockstep = null;
    for (const ai of this.ais) ai.dispose();
    this.ais = [];
    this.closeSettings?.();
    this.ro.disconnect();
    for (const d of this.disposers) d();
    this.hud.destroy();
    this.canvas.remove();
    this.container.classList.remove('game-screen');
  }

  private exit(message?: string): void {
    if (this.exited) return;
    this.exited = true;
    this.opts.onExit(message);
  }

  /** Fits the map; on maps larger than the screen, zooms to 1× around the local side's HQ. */
  private focusHome(): void {
    const { width, height } = this.sim.grid;
    this.cam.fit(width, height, HUD_INSET);
    const side = this.localSide;
    if (!side || this.cam.zoom >= 1) return;
    const hq = Object.values(this.sim.state.entities).find((e) =>
      e.side === side && e.kind === 'building' && this.sim.defs.buildings.get(e.defId)?.kind === 'hq');
    if (!hq) return;
    this.cam.zoom = 1;
    this.cam.centerOn(hq.x, hq.y);
    this.cam.clamp(width, height);
  }

  /** Every local command goes through here: straight into the sim, or into the network buffer. */
  private issue = (cmd: Command): void => {
    if (this.lockstep) this.lockstep.queue(cmd);
    else this.sim.enqueue(cmd);
  };

  private makeHud(): Hud {
    const anyAi = this.launch.player === 'ai' || this.launch.enemy === 'ai';
    return new Hud(this.container, this.sim, {
      getBuild: () => this.buildDef,
      setBuild: (id) => this.setBuild(id),
      select: (id) => { this.selectedId = id; },
      getSpeed: () => this.speed,
      setSpeed: (s) => this.setSpeed(s),
      exit: () => this.exit(),
      restart: () => this.restart(),
      openSettings: () => this.openSettings(),
      issue: this.issue,
    }, { localSide: this.localSide, net: !!this.opts.net, settings: anyAi || !this.opts.net });
  }

  // ---------------------------------------------------------------- network

  private startNet(net: NetGameOptions): void {
    const chat = this.hud.chat;
    const peer = SIDE_NAME[net.side === 'player' ? 'enemy' : 'player'];
    const ls = new Lockstep({
      sim: this.sim,
      localSide: net.side,
      send: (m) => net.client.send(m),
      onDesync: (tick, a, b) => {
        chat.add({ kind: 'error', text: `DESYNC at tick ${tick} (hash ${a.toString(16)} vs ${b.toString(16)}): the games have diverged.`, time: this.sim.state.time });
        this.hud.toast('Desync detected!', 'warn');
      },
      onChat: (text) => chat.add({ kind: 'ai', who: `${peer} (opponent)`, text, time: this.sim.state.time }),
      onPeerLeft: () => {
        if (this.sim.state.outcome === 'playing') this.exit('Your opponent left the game.');
        else chat.add({ kind: 'system', text: 'Opponent left.', time: this.sim.state.time });
      },
      onError: (m) => chat.add({ kind: 'error', text: `Server: ${m}`, time: this.sim.state.time }),
    });
    this.lockstep = ls;
    net.client.onClose = () => {
      if (this.sim.state.outcome === 'playing') this.exit('Connection to the server was lost.');
      else chat.add({ kind: 'system', text: 'Disconnected from the server.', time: this.sim.state.time });
    };
    net.client.setHandler((m) => { this.lockstep?.receive(m); });
    chat.setVisible(true);
    chat.enableInput((text) => {
      ls.sendChat(text);
      chat.add({ kind: 'ai', who: 'You', text, time: this.sim.state.time });
    });
    chat.add({ kind: 'system', text: `Network game, room ${net.code}. You play ${SIDE_NAME[net.side]} (${net.side}).`, time: 0 });
    // background tabs throttle requestAnimationFrame: keep the lockstep going from a timer too
    this.pump = setInterval(() => {
      const now = performance.now();
      if (now - this.lastStep > 100) this.advance(now);
    }, 50);
  }

  private updateNetStatus(now: number): void {
    const ls = this.lockstep;
    if (!ls) return;
    if (ls.desync) {
      this.hud.setNetStatus(`DESYNC @${ls.desync.tick}`, 'bad', 'State hashes differ: the two games have diverged.');
    } else if (this.stallSince && now - this.stallSince > STALL_SHOW_MS && this.sim.state.outcome === 'playing') {
      this.hud.setNetStatus(`Waiting for opponent… ${((now - this.stallSince) / 1000).toFixed(1)}s`, 'wait');
    } else {
      this.hud.setNetStatus(`Online · ${this.opts.net?.code ?? ''}`, 'ok', `Lockstep, input delay ${ls.inputDelay} ticks · hash checks OK: ${ls.hashChecks}`);
    }
  }

  // ---------------------------------------------------------------- AI

  /** Sim adapter for AI runners: reads the live sim, commands go through issue(). */
  private aiSim(): AiRunnerSim {
    const g = this;
    return {
      get world() { return g.sim.world; },
      get defs() { return g.sim.defs; },
      get grid() { return g.sim.grid; },
      get state() { return g.sim.state; },
      enqueue: (c) => g.issue(c),
    };
  }

  /** (Re)creates the AI of every 'ai' side from the world + app settings and wires it to the chat panel. */
  private startAi(note?: string): void {
    for (const ai of this.ais) ai.dispose();
    this.ais = [];
    const settings = loadAiSettings();
    const chat = this.hud.chat;
    const spectator = this.localSide === null;
    for (const side of ['player', 'enemy'] as const) {
      if (this.launch[side] !== 'ai') continue;
      let mode = effectiveAiMode(this.sim.world, settings);
      // world.ai.enemy 'none' means "waves only" for the classic enemy; any other AI side must play
      if (mode === 'none' && (side === 'player' || spectator)) mode = 'scripted';
      const label = spectator || side === 'player' ? SIDE_NAME[side] : 'Enemy';
      const ai = createSideAi(this.aiSim(), side, settings, (m) => chat.add(m), {
        mode, label, speaker: spectator ? `${SIDE_NAME[side]} commander` : undefined,
      });
      if (ai) this.ais.push(ai);
    }
    chat.setVisible(this.ais.length > 0 || !!this.opts.net);
    for (const ai of this.ais) {
      const s = ai.stats;
      const what = s.mode === 'llm' ? `LLM (${settings.model || 'auto model'} @ ${settings.endpoint})` : s.mode;
      chat.add({ kind: 'system', text: `${note ? note + ' ' : ''}${ai.label} AI: ${what}.`, time: this.sim.state.time });
    }
    this.updateAiStatus();
  }

  private updateAiStatus(): void {
    if (!this.ais.length) return;
    const labels: string[] = [];
    const debugs: string[] = [];
    for (const ai of this.ais) {
      const { label, debug } = this.aiStatus(ai);
      labels.push(this.ais.length > 1 ? `${ai.label[0]}: ${label}` : label);
      debugs.push(this.ais.length > 1 ? `[${ai.label}]\n${debug}` : debug);
    }
    this.hud.chat.setStatus(labels.join(' | '), debugs.join('\n\n'));
  }

  private aiStatus(ai: AiRunner): { label: string; debug: string } {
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
    return { label, debug };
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
    if (this.opts.net) return;
    this.sim = createSim(this.world, this.opts.seed ?? 1);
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
    if (this.opts.net) s = 1; // lockstep runs at real time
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
    this.advance(now);
    if (this.exited) return;
    const tickDt = 1 / this.sim.world.rules.tickRate;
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
      localSide: this.localSide,
    });
    this.effects.draw(this.ctx, this.cam);
    this.hud.update(this.selectedId);
    if (now - this.aiStatusAt > 200) {
      this.aiStatusAt = now;
      if (this.ais.length) this.updateAiStatus();
      this.updateNetStatus(now);
    }
    this.canvas.style.cursor = this.drag?.moved ? 'grabbing' : this.buildDef ? 'crosshair' : this.hoverId != null ? 'pointer' : 'default';
  };

  /** Runs the simulation up to wall-clock `now` (ms): fixed ticks at `speed`, or lockstep ticks in network games. */
  private advance(now: number): void {
    const realDt = Math.min(this.lockstep ? NET_MAX_LAG : 0.25, (now - this.lastStep) / 1000);
    this.lastStep = now;
    const nowSec = now / 1000;
    const tickDt = 1 / this.sim.world.rules.tickRate;
    if (this.sim.state.outcome !== 'playing') return;
    const ls = this.lockstep;
    if (ls) {
      this.acc = Math.min(this.acc + realDt, NET_MAX_LAG);
      let steps = 0;
      while (this.acc >= tickDt && steps < MAX_STEPS_PER_FRAME) {
        if (!ls.ready()) break;
        this.prev = snapshot(this.sim.state);
        this.afterStep(ls.step() ?? [], nowSec);
        this.acc -= tickDt;
        steps++;
        if (this.exited) return;
      }
      const stalled = this.acc >= tickDt && steps < MAX_STEPS_PER_FRAME && this.sim.state.outcome === 'playing';
      if (!stalled) this.stallSince = 0;
      else if (!this.stallSince) this.stallSince = now;
      if (stalled && steps === 0) this.acc = Math.min(this.acc, tickDt * 1.5); // don't render-extrapolate while waiting
      return;
    }
    if (this.speed <= 0) return;
    this.acc += realDt * this.speed;
    let steps = 0;
    while (this.acc >= tickDt && steps < MAX_STEPS_PER_FRAME) {
      this.prev = snapshot(this.sim.state);
      this.afterStep(this.sim.step(), nowSec);
      this.acc -= tickDt;
      steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) this.acc = 0; // can't keep up: drop time rather than spiral
  }

  private afterStep(events: GameEvent[], nowSec: number): void {
    this.effects.update(nowSec);
    this.effects.push(events, this.sim.state);
    this.hud.onEvents(events);
    for (const ai of this.ais) ai.onStep(events);
  }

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
    const side = this.localSide;
    if (!side) return null;
    const affordable = !!def && this.sim.state.sides[side].money >= def.cost;
    const valid = affordable && canPlace(this.sim.grid, this.sim.defs, this.sim.world, side, x, y, w, h);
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
        if (!this.opts.net) this.setSpeed(this.speed === 0 ? this.lastSpeed : 0);
      } else if (/^Digit[1-9]$/.test(e.code)) {
        if (!this.localSide) return;
        const list = buildableDefs(this.sim.world, this.sim.defs, this.sim.state.sides[this.localSide]);
        const d = list[Number(e.code.slice(5)) - 1];
        if (d) this.setBuild(this.buildDef === d.id ? null : d.id);
      } else if (e.code === 'Delete' || e.code === 'Backspace') {
        const s = this.selectedId != null ? this.sim.state.entities[this.selectedId] : undefined;
        if (s && this.localSide && s.side === this.localSide && s.kind !== 'unit') {
          this.issue({ type: 'sell', side: this.localSide, entityId: s.id });
          this.selectedId = null;
        }
      } else if (e.code === 'KeyF') {
        this.cam.fit(this.sim.grid.width, this.sim.grid.height, HUD_INSET);
      } else if (e.code === 'KeyH') {
        this.focusHome();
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
      if (g && g.valid && this.localSide) {
        this.issue({ type: 'build', side: this.localSide, defId: g.defId, x: g.x, y: g.y });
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

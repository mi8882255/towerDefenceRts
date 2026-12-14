/**
 * Game screen: fixed-timestep loop (sim at world.rules.tickRate, render with interpolation),
 * camera/mouse/keyboard input -> Commands, HUD wiring.
 * Side-agnostic (phase 8b): `localSide` is the side this UI commands (null = spectator); AI runs
 * any side marked 'ai' in the launch options; network games step through a Lockstep.
 */
import type { Side, World } from '../core/schema';
import type { Command, Entity, GameEvent, GameState } from '../core/types';
import { canPlace, coversResource } from '../core/grid';
import { Camera } from '../render/camera';
import { Effects } from '../render/effects';
import { Renderer, footprint, snapshot, type BuildGhost, type OrderPreview, type PrevSnapshot } from '../render/renderer';
import { Hud, buildableDefs, sideName, structureSize } from './hud';
import { locMeta, locName, onLangChange, t } from '../i18n';
import { openEncyclopedia, openHelpCard } from './help-view';
import { createSim, type SimLike } from './sim-factory';
import { createSideAi, type AiRunner } from '../ai';
import type { AiRunnerSim } from '../ai/runner';
import { effectiveAiMode, loadAiSettings } from '../ai/settings';
import { openSettingsDialog } from './settings-dialog';
import type { LaunchOptions } from '../net/protocol';
import type { RelayClient } from '../net/client';
import { Lockstep } from '../net/lockstep';
import { artilleryOf, bombardInfo, canDigIn, fireCommands, gunRange, isOrderable, liveSelection, moveCommands, toggleInSelection, unitsInRect, watchRadius, type OrderPick } from './orders';
import { builderIds, hiddenFromViewer, planBlock } from './site';
import { placementError } from '../core/economy';
import { dragLine, hasBuildingRally, isTerrainWork, terrainWorkValid, type TerrainWorkDef } from './terrain-work';
import { Minimap } from './minimap';
import { centroid, ControlGroups, keyPanSpeed, minZoomFor } from './ui17';
import { formatCost, MOBILITIES, terrainIndexAt, terrainInfo } from './terrain-info';
import { makeStatContext } from '../core/stats';
import { boardHint, boardableIds, isOwnTransport, seatInfo, unloadable } from './ui20';
import type { SupplyLine } from './ui23';
import { attachLines, linkLines, supplyFlags, validLinkTarget } from './ui23';
import { FUEL_RGB, cycleNext, groupVerdict, placeBlockReason, rallyVerdict, reachRing, spawnVerdict, strandedUnits, truckStats, type FuelVerdict, type Stranded } from './ui18';
import { localizeReason } from '../i18n/reasons';
import { FogOfWar, fogControls } from './fog';
import type { Fog } from '../core/schema';
import { Plan24 } from './hud24';
import { openDisconnectDialog } from './dialog24';
import { downloadSave, makeSave, resumePause, storeSave, type Save24 } from './save24';
import { verdictOf } from './ui24';
import { Forms25 } from './hud25';
import { eventToast, formationByIndex, formationOverlay, formationsOf, formationsOn } from './ui25';

const MAX_STEPS_PER_FRAME = 40;
const KEY_PAN_SPEED = 900; // px/s
const DRAG_THRESHOLD = 4; // px
/** two clicks on units of the same def within this many ms = select all of that def on screen */
const DOUBLE_CLICK_MS = 350;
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
  /** phase 24b: continue a saved game (sanitised state + pending commands); starts in a 'resume' pause until both sides are ready */
  resume?: { state: GameState; pending: Command[] };
  /** arcade: offered on the victory banner */
  next?: { label: string; start: () => void };
  /** called once when the game ends, from the local side's point of view (spectator: player's) */
  onOutcome?: (won: boolean) => void;
  /** the enemy AI uses the world's own ai.enemy, ignoring the app settings override (arcade) */
  worldAi?: boolean;
}

export const DEFAULT_LAUNCH: LaunchOptions = { player: 'human', enemy: 'ai', waves: 'world' };

/**
 * World as launched: waves 'off' removes all waves; fog / victory (phase 10a) override rules.fog /
 * rules.winOnWavesCleared. Always a fresh copy of the rules (the in-game fog toggle mutates rules.fog).
 */
export function launchWorld(world: World, launch: Pick<LaunchOptions, 'waves' | 'fog' | 'victory'>): World {
  const rules = { ...world.rules };
  if (launch.fog && launch.fog !== 'world') rules.fog = launch.fog;
  if (launch.victory === 'hq') rules.winOnWavesCleared = false;
  else if (launch.victory === 'survive') rules.winOnWavesCleared = true;
  return { ...world, rules, waves: launch.waves === 'off' ? [] : world.waves };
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
  /** selected entities: one entity of any side, or several own units (phase 9c) */
  private selection: number[] = [];
  /** phase 17c: Ctrl/Cmd/Alt+1..9 assign, 1..9 recall (when set), double-tap centres the camera */
  private groups = new ControlGroups();
  /** orders panel map-click mode (entrench / ambush spot, guard target) */
  private orderPick: OrderPick | null = null;
  /** left-button box selection in progress (screen px) */
  private box: { x0: number; y0: number; x1: number; y1: number; moved: boolean; shift: boolean } | null = null;
  private lastClick = { id: -1, at: 0 };
  private hoverId: number | null = null;
  private buildDef: string | null = null;
  /** build mode started with shift-click: placements go to the queue (wait for money) */
  private buildQueue = false;
  private minimap: Minimap;
  /** phase 12e: terrain tooltip under the cursor */
  private tip: HTMLElement;
  private tipKey = '';
  /** just-given move orders (ring animation), wall-clock s */
  private pings: { x: number; y: number; at: number; attack: boolean }[] = [];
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
  /** rally point placement mode (rules.squads) */
  private rallyPick = false;
  /** phase 16b: picking the rally point of the selected barracks / airfield */
  private buildingRallyPick = false;
  /** 23b: storage id that waits for a click on the storage it should feed */
  private linkPick: number | null = null;
  /** phase 18b: stranded own units (refreshed ~2/s), cycling cursor per kind, one-slot cache of the fuel verdict at the cursor */
  private stranded: Stranded[] = [];
  private strandedAt = 0;
  private dryCursor: number | null = null;
  private fuelCache: { key: string; v: FuelVerdict | null } | null = null;
  /** phase 16b: terrain-work line drag (tiles under the mouse button) */
  private lineDrag: { x0: number; y0: number; x1: number; y1: number } | null = null;
  /** open help / encyclopedia / briefing modal */
  private closeModal: (() => void) | null = null;
  private outcomeReported = false;
  /** phase 24b: planning pause / limit / Enough panel (a child of the HUD root) */
  private plan24: Plan24 | null = null;
  /** phase 25b: formations panel, pending map-point pick for its editors, toast throttle */
  private forms25: Forms25 | null = null;
  private formPick: ((x: number, y: number) => void) | null = null;
  private formToastAt = new Map<string, number>();
  private closeDisconnect: (() => void) | null = null;
  /** phase 10a: fog of war of the local side (spectator: of the chosen side) */
  private fog: FogOfWar;

  constructor(private container: HTMLElement, world: World, private opts: GameOptions) {
    this.launch = opts.launch ?? DEFAULT_LAUNCH;
    this.world = launchWorld(world, this.launch);
    this.localSide = opts.net ? opts.net.side
      : this.launch.player === 'human' ? 'player' : this.launch.enemy === 'human' ? 'enemy' : null;
    this.sim = createSim(this.world, opts.net?.seed ?? opts.seed ?? 1, opts.resume);
    if (opts.resume) resumePause(this.sim.state);
    this.fog = new FogOfWar(() => this.sim, this.localSide, this.world.rules.fog);
    container.classList.add('game-screen');
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'game-canvas';
    container.append(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.renderer = new Renderer(this.ctx);
    this.effects = new Effects(this.sim.defs);
    this.hud = this.makeHud();
    this.tip = document.createElement('div');
    this.tip.className = 'terrain-tip hidden';
    container.append(this.tip);
    this.minimap = new Minimap(container, {
      sim: () => this.sim,
      cam: () => this.cam,
      fogView: () => this.fog.renderView(),
      viewer: () => this.fog.viewer(),
      hidden: (e) => !this.fog.viewer() && this.camoHidden(e),
      canOrder: () => this.orderableSelection().length > 0,
      onCenter: (x, y) => { this.cam.centerOn(x, y); this.cam.clamp(this.sim.grid.width, this.sim.grid.height); },
      onOrder: (x, y, attack) => this.orderMove(x, y, attack),
    });
    if (opts.net) this.startNet(opts.net);
    this.startAi();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.focusHome();
    this.bindInput();
    this.disposers.push(onLangChange(() => this.hud.relocalize()));
    this.showBriefing();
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
    this.closeModal?.();
    this.closeDisconnect?.();
    this.ro.disconnect();
    for (const d of this.disposers) d();
    this.hud.destroy();
    this.minimap.destroy();
    this.tip.remove();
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
    this.updateMinZoom();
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
    const hud = new Hud(this.container, this.sim, {
      getBuild: () => this.buildDef,
      getBuildQueue: () => this.buildQueue,
      setBuild: (id, queue) => this.setBuild(id, queue),
      select: (id) => { this.selection = id == null ? [] : [id]; this.orderPick = null; },
      getSelection: () => this.selection,
      selectMany: (ids) => { this.selection = [...ids]; this.orderPick = null; },
      getOrderPick: () => this.orderPick,
      setOrderPick: (p) => {
        this.orderPick = p;
        if (p) { this.buildDef = null; this.rallyPick = false; this.linkPick = null; }
      },
      getSpeed: () => this.speed,
      setSpeed: (s) => this.setSpeed(s),
      exit: () => this.exit(),
      restart: () => this.restart(),
      openSettings: () => this.openSettings(),
      issue: this.issue,
      openHelp: (defId) => this.openModal((done) => openHelpCard(this.helpSource(), defId, done)),
      openEncyclopedia: () => this.openModal((done) => openEncyclopedia(this.helpSource(), done)),
      getRallyPick: () => this.rallyPick,
      setRallyPick: (on) => {
        this.rallyPick = on;
        if (on) { this.buildDef = null; this.orderPick = null; this.buildingRallyPick = false; this.linkPick = null; }
      },
      getLinkPick: () => this.linkPick,
      setLinkPick: (id) => {
        this.linkPick = id;
        if (id !== null) { this.buildDef = null; this.orderPick = null; this.rallyPick = false; this.buildingRallyPick = false; }
      },
      getBuildingRallyPick: () => this.buildingRallyPick,
      setBuildingRallyPick: (on) => {
        this.buildingRallyPick = on;
        if (on) { this.buildDef = null; this.orderPick = null; this.rallyPick = false; this.linkPick = null; }
      },
    }, {
      localSide: this.localSide, net: !!this.opts.net, settings: anyAi || !this.opts.net, next: this.opts.next,
      onDryClick: (kind) => this.cycleStranded(kind),
      onAlertClick: (x, y) => { this.cam.centerOn(x, y); this.cam.clamp(this.sim.grid.width, this.sim.grid.height); },
      onAttackPing: (x, y) => { this.pings.push({ x, y, at: performance.now() / 1000, attack: true }); },
      topExtra: () => fogControls(this.fog, { net: !!this.opts.net, spectator: this.localSide === null, onLevel: (f) => this.setFogLevel(f) }),
      moneySide: () => this.fog.viewer(),
      visibleAt: this.fog.visibleAt,
    });
    this.plan24 = new Plan24(hud.root, {
      sim: () => this.sim, side: this.localSide, issue: this.issue, sideName,
      save: () => this.saveGame(), download: () => downloadSave(this.makeSaveRecord(), 'td-save'),
    });
    this.forms25 = new Forms25(hud.root, {
      sim: () => this.sim, side: this.localSide, issue: this.issue,
      getSelection: () => this.selection,
      setSelection: (ids) => { this.selection = ids; this.orderPick = null; },
      pickPoint: (cb) => {
        this.formPick = cb;
        if (cb) { this.buildDef = null; this.orderPick = null; this.rallyPick = false; this.buildingRallyPick = false; this.linkPick = null; }
      },
      isPicking: () => this.formPick !== null,
      centerOn: (x, y) => { this.cam.centerOn(x, y); this.cam.clamp(this.sim.grid.width, this.sim.grid.height); },
      toast: (m, k) => this.hud.toast(m, k),
    });
    return hud;
  }

  /** Phase 24b: the running game as a save record (world as launched, state, pending commands, launch options). */
  private makeSaveRecord(): Save24 {
    return makeSave({
      world: this.world, seed: this.opts.net?.seed ?? this.opts.seed ?? 1, state: this.sim.state,
      pending: this.sim.pendingCommands?.() ?? [], launch: this.launch, side: this.localSide,
    });
  }

  /** Saves to localStorage ("continue later"); false + a hint when the storage is full (use the file download). */
  private saveGame(): boolean {
    const ok = storeSave(this.makeSaveRecord());
    this.hud.toast(ok ? t('sv24.saved') : t('sv24.quota'), ok ? 'good' : 'warn');
    return ok;
  }

  /** Phase 24b: the other player is gone — finish with stats, save for later, or leave. */
  private showDisconnect(message: string): void {
    if (this.closeDisconnect || this.exited) return;
    this.closeDisconnect = openDisconnectDialog({
      message, state: () => this.sim.state, defs: this.sim.defs, side: this.localSide, sideName,
      onSave: () => {
        if (this.saveGame()) this.exit();
        else { downloadSave(this.makeSaveRecord(), 'td-save'); this.exit(); }
      },
      onLeave: () => this.exit(),
    });
  }

  /** Single-player fog toggle: the UI and the AI views (they read world.rules.fog; the core never does). */
  private setFogLevel(f: Fog): void {
    if (this.opts.net) return;
    this.world.rules.fog = f; // launchWorld made the rules a private copy
    this.fog.setLevel(f);
  }

  private helpSource() {
    return { world: this.sim.world, defs: this.sim.defs, state: this.sim.state, side: this.localSide };
  }

  /** Opens a modal (one at a time); single-player games pause while it is open. */
  private openModal(open: (onClose: () => void) => () => void): void {
    this.closeModal?.();
    const prevSpeed = this.speed;
    const pause = !this.opts.net;
    if (pause) this.setSpeed(0);
    let closed = false;
    const close = open(() => {
      if (closed) return;
      closed = true;
      if (this.closeModal === close) this.closeModal = null;
      if (pause && !this.exited) this.setSpeed(prevSpeed > 0 ? prevSpeed : this.lastSpeed);
    });
    this.closeModal = close;
  }

  /** World briefing (localised meta.briefing) in a dismissable overlay at game start. */
  private showBriefing(): void {
    if (!locMeta(this.world.meta, 'briefing').trim()) return;
    this.openModal((done) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      const box = document.createElement('div');
      box.className = 'modal panel briefing';
      overlay.append(box);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        unsub();
        overlay.remove();
        done();
      };
      const render = () => {
        const title = document.createElement('h2');
        title.textContent = locMeta(this.world.meta, 'name');
        const body = document.createElement('div');
        body.className = 'briefing-text';
        body.textContent = locMeta(this.world.meta, 'briefing');
        const go = document.createElement('button');
        go.className = 'primary';
        go.textContent = t('game.briefingStart');
        go.addEventListener('click', close);
        const row = document.createElement('div');
        row.className = 'row end';
        row.append(go);
        box.replaceChildren(title, body, row);
        go.focus();
      };
      const unsub = onLangChange(render);
      render();
      overlay.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape' || e.key === 'Enter') close(); });
      overlay.addEventListener('keyup', (e) => e.stopPropagation());
      overlay.addEventListener('mousedown', (e) => { e.stopPropagation(); if (e.target === overlay) close(); });
      document.body.append(overlay);
      return close;
    });
  }

  // ---------------------------------------------------------------- network

  private startNet(net: NetGameOptions): void {
    const chat = this.hud.chat;
    const peer = sideName(net.side === 'player' ? 'enemy' : 'player');
    const ls = new Lockstep({
      sim: this.sim,
      localSide: net.side,
      send: (m) => net.client.send(m),
      onDesync: (tick, a, b) => {
        chat.add({ kind: 'error', text: t('net.desyncMsg', { tick, a: a.toString(16), b: b.toString(16) }), time: this.sim.state.time });
        this.hud.toast(t('net.desyncToast'), 'warn');
      },
      onChat: (text) => chat.add({ kind: 'ai', who: t('net.opponentWho', { side: peer }), text, time: this.sim.state.time }),
      onPeerLeft: () => {
        if (this.sim.state.outcome === 'playing') this.showDisconnect(t('net.opponentLeftGame'));
        else chat.add({ kind: 'system', text: t('net.opponentLeft'), time: this.sim.state.time });
      },
      onError: (m) => chat.add({ kind: 'error', text: t('net.serverError', { m }), time: this.sim.state.time }),
    });
    this.lockstep = ls;
    net.client.onClose = () => {
      if (this.sim.state.outcome === 'playing') this.showDisconnect(t('net.connectionLost'));
      else chat.add({ kind: 'system', text: t('net.disconnected'), time: this.sim.state.time });
    };
    net.client.setHandler((m) => { this.lockstep?.receive(m); });
    chat.setVisible(true);
    chat.enableInput((text) => {
      ls.sendChat(text);
      chat.add({ kind: 'ai', who: t('net.you'), text, time: this.sim.state.time });
    });
    chat.add({ kind: 'system', text: t('net.started', { code: net.code, side: sideName(net.side) }), time: 0 });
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
      this.hud.setNetStatus(t('net.desyncStatus', { tick: ls.desync.tick }), 'bad', t('net.desyncTip'));
    } else if (this.stallSince && now - this.stallSince > STALL_SHOW_MS && this.sim.state.outcome === 'playing') {
      this.hud.setNetStatus(t('net.waiting', { s: ((now - this.stallSince) / 1000).toFixed(1) }), 'wait');
    } else {
      this.hud.setNetStatus(t('net.online', { code: this.opts.net?.code ?? '' }), 'ok', t('net.onlineTip', { delay: ls.inputDelay, n: ls.hashChecks }));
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
      let mode = this.opts.worldAi ? this.sim.world.ai.enemy : effectiveAiMode(this.sim.world, settings);
      // world.ai.enemy 'none' means "waves only" for the classic enemy; any other AI side must play
      if (mode === 'none' && (side === 'player' || spectator)) mode = 'scripted';
      const label = spectator || side === 'player' ? sideName(side) : t('game.enemy');
      const ai = createSideAi(this.aiSim(), side, settings, (m) => chat.add(m), {
        mode, label, speaker: spectator ? t('game.commander', { side: sideName(side) }) : undefined,
      });
      if (ai) this.ais.push(ai);
    }
    chat.setVisible(this.ais.length > 0 || !!this.opts.net);
    for (const ai of this.ais) {
      const s = ai.stats;
      const what = s.mode === 'llm' ? `LLM (${settings.model || 'auto model'} @ ${settings.endpoint})` : s.mode;
      chat.add({ kind: 'system', text: `${note ? note + ' ' : ''}${t('game.aiMode', { label: ai.label, mode: what })}`, time: this.sim.state.time });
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
        if (saved) this.startAi(t('game.settingsApplied'));
      },
    });
  }

  restart(): void {
    if (this.opts.net) return;
    this.sim = createSim(this.world, this.opts.seed ?? 1);
    const view = this.fog.view;
    this.fog = new FogOfWar(() => this.sim, this.localSide, this.world.rules.fog); // explored / ghosts reset
    this.fog.view = view;
    this.effects = new Effects(this.sim.defs);
    this.renderer.invalidateTerrain();
    this.hud.destroy();
    this.hud = this.makeHud();
    this.startAi();
    this.prev = null;
    this.acc = 0;
    this.selection = [];
    this.orderPick = null;
    this.box = null;
    this.buildDef = null;
    this.buildQueue = false;
    this.rallyPick = false;
    this.buildingRallyPick = false;
    this.linkPick = null;
    this.formPick = null;
    this.lineDrag = null;
    this.pings = [];
    this.outcomeReported = false;
    this.setSpeed(1);
  }

  private setSpeed(s: number): void {
    if (this.opts.net) s = 1; // lockstep runs at real time
    if (s > 0) this.lastSpeed = s;
    this.speed = s;
  }

  private setBuild(id: string | null, queue = false): void {
    this.buildDef = id;
    this.buildQueue = id !== null && queue;
    if (id) { this.selection = []; this.rallyPick = false; this.buildingRallyPick = false; this.orderPick = null; this.linkPick = null; }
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

    this.fog.update(now);
    if (this.selection.length) {
      let live = liveSelection(this.sim.state, this.selection);
      if (this.fog.viewer()) live = live.filter((id) => this.fog.sees(this.sim.state.entities[id])); // hidden enemies drop out
      if (live.length !== this.selection.length) this.selection = live;
    }
    if (this.orderPick && !this.selection.some((id) => isOrderable(this.sim.defs, this.sim.state.entities[id], this.localSide)) &&
      !(this.isFirePick(this.orderPick) && this.artillerySelection().length)) this.orderPick = null;
    if (this.linkPick !== null && !(this.selection.length === 1 && this.selection[0] === this.linkPick)) this.linkPick = null;
    this.hoverId = this.mouse.inside && !this.drag && !this.box?.moved ? this.pick(this.mouse.x, this.mouse.y)?.id ?? null : null;
    this.effects.update(nowSec);

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.renderer.render(this.sim, this.cam, {
      alpha,
      prev: this.prev,
      selectedId: this.selection.length === 1 ? this.selection[0] : null,
      selectedIds: this.selection,
      selectBox: this.box?.moved ? this.box : null,
      orderPreview: this.orderPreview(),
      supplyLines: this.supplyLines(),
      fuelMark: this.fuelMark(),
      reachRing: this.reachRing(),
      stranded: this.updateStranded(now),
      ghost: this.ghost(),
      now: nowSec,
      buildMode: this.buildDef != null,
      hoverId: this.hoverId,
      localSide: this.localSide ?? this.fog.viewer(),
      fog: this.fog.renderView(),
      pings: this.activePings(nowSec),
      formations: this.formationView(),
    });
    this.effects.draw(this.ctx, this.cam, this.fog.viewer() ? this.fog.visibleAt : undefined);
    this.hud.update(this.selection);
    this.plan24?.update();
    this.forms25?.update();
    this.minimap.update(now);
    this.updateTerrainTip();
    if (now - this.aiStatusAt > 200) {
      this.aiStatusAt = now;
      if (this.ais.length) this.updateAiStatus();
      this.updateNetStatus(now);
    }
    this.canvas.style.cursor = this.drag?.moved ? 'grabbing' : this.buildDef || this.rallyPick || this.buildingRallyPick || this.orderPick || this.linkPick !== null || this.formPick ? 'crosshair' : this.hoverId != null ? 'pointer' : 'default';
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
    // phase 24: a planning pause only counts frames, and the sim has to keep stepping for commands to apply (also at speed 0)
    const paused = !!this.sim.state.pause;
    if (this.speed <= 0 && !paused) {
      // a planning-pause / Enough command given while the game is stopped (speed 0) applies at once: that step runs no system
      // (core: a pause started this tick takes effect immediately), so the clock does not move
      const pend = this.sim.pendingCommands?.() ?? [];
      if (!pend.some((c) => c.type === 'pause' || c.type === 'pauseRequest' || c.type === 'endByScore')) return;
      this.prev = snapshot(this.sim.state);
      this.afterStep(this.sim.step(), nowSec);
      return;
    }
    this.acc += realDt * (paused ? 1 : this.speed);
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
    this.pauseToasts(events);
    this.formationToasts(events);
    for (const ai of this.ais) ai.onStep(events);
    if (!this.outcomeReported && this.sim.state.outcome !== 'playing') {
      this.outcomeReported = true;
      this.opts.onOutcome?.(verdictOf(this.sim.state.outcome, this.localSide) === 'win');
    }
  }

  /** Phase 25b: toasts for fired triggers and formations that arrived / made contact (throttled). */
  private formationToasts(events: GameEvent[]): void {
    if (!this.localSide || !formationsOn(this.sim.world.rules)) return;
    const now = performance.now();
    for (const ev of events) {
      const s = eventToast(ev, this.localSide, this.sim.state, this.formToastAt, now);
      if (s) this.hud.toast(t(s.key, s.params), s.kind);
    }
  }

  /** Phase 25b: map overlay data (own formations) or undefined */
  private formationView(): ReturnType<typeof formationOverlay> | undefined {
    const f = this.forms25;
    if (!f?.overlayOn || !this.localSide || !formationsOn(this.sim.world.rules)) return undefined;
    return formationOverlay(this.sim.state, this.localSide, new Set(this.selection)) ?? undefined;
  }

  /** Phase 24b: short toasts for pause events (the panel itself is state-driven). */
  private pauseToasts(events: GameEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'paused') this.hud.toast(t('pz24.toastPaused'), 'warn');
      else if (ev.type === 'resumed') this.hud.toast(t('pz24.toastResumed'), 'good');
      else if (ev.type === 'pauseAsked' && ev.side !== this.localSide) {
        const key = ev.what === 'pause' ? 'pz24.toastAsked' : ev.what === 'extend' ? 'pz24.toastExtend' : 'pz24.toastEnd';
        this.hud.toast(t(key, { side: sideName(ev.side) }), 'warn');
      }
    }
  }

  private resize(): void {
    const r = this.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = `${r.width}px`;
    this.canvas.style.height = `${r.height}px`;
    this.cam.setViewport(r.width, r.height);
    this.updateMinZoom();
  }

  /** big maps: allow zooming out until the whole map fits (classic minimum 0.35 otherwise) */
  private updateMinZoom(): void {
    const { width, height } = this.sim.grid;
    this.cam.minZoom = minZoomFor(width, height, this.cam.viewW, this.cam.viewH);
    if (this.cam.zoom < this.cam.minZoom) this.cam.zoom = this.cam.minZoom;
  }

  private alive = (id: number): boolean => { const e = this.sim.state.entities[id]; return !!e && e.hp > 0; };

  /** Ctrl/Cmd/Alt+digit assigns the selection; digit recalls (false = no such group: the key falls through to build hotkeys). */
  private groupKey(e: KeyboardEvent): boolean {
    const n = Number(e.code.slice(5));
    if (e.ctrlKey || e.metaKey || e.altKey) {
      e.preventDefault();
      const own = this.selection.filter((id) => { const x = this.sim.state.entities[id]; return x && x.side === this.localSide; });
      this.groups.assign(n, own);
      return true;
    }
    if (e.shiftKey || !this.groups.has(n, this.alive)) return false;
    const ids = this.groups.get(n, this.alive);
    if (this.groups.tap(n, performance.now()) === 'center') {
      const c = centroid(ids.map((id) => this.sim.state.entities[id]));
      if (c) { this.cam.centerOn(c.x, c.y); this.cam.clamp(this.sim.grid.width, this.sim.grid.height); }
    } else {
      this.selection = ids; this.orderPick = null; this.buildDef = null;
    }
    return true;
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
    const affordable = !!def && (this.buildQueue || this.sim.state.sides[side].money >= def.cost);
    if (isTerrainWork(def)) return this.terrainGhost(def, x, y, w, h, affordable);
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    const pb = planBlock(ctx, side, x, y, w, h); // 14d: canPlace doesn't know plans
    const block = pb === 'limit' && this.buildQueue ? null : pb; // a queued build just waits for a free plan slot
    const valid = affordable && !block && canPlace(this.sim.grid, this.sim.defs, this.sim.world, side, x, y, w, h, this.buildDef);
    const needsResource = !!this.sim.defs.buildings.get(this.buildDef)?.needsResource;
    const why = !block && affordable && !valid ? placeBlockReason(this.sim.grid, this.sim.defs, this.sim.world, side, x, y, w, h) : null;
    const hint = why ? localizeReason(why)
      : needsResource && !coversResource(this.sim.grid, this.sim.defs, x, y, w, h) ? t('build.needsDeposit')
      : block === 'overlap' ? t('plan.ghostOverlap') : block === 'limit' ? t('plan.ghostLimit') // 14d
      : this.buildQueue ? t('queue.ghostHint') : undefined;
    return { defId: this.buildDef, x, y, w, h, valid, hint, deposits: needsResource };
  }

  /** 16: terrain-work placement as core checks it (terrain from, build zones, overlaps) */
  private terrainWorkOk(def: TerrainWorkDef, x: number, y: number): boolean {
    const side = this.localSide;
    if (!side || !terrainWorkValid(this.sim.grid, this.sim.defs, def, x, y)) return false;
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    return placementError(ctx, side, def.id, x, y) === null;
  }

  /** 16b: preview of a terrain work (valid only on terrainWork.from tiles) incl. the line being dragged */
  private terrainGhost(def: TerrainWorkDef, x: number, y: number, w: number, h: number, affordable: boolean): BuildGhost {
    const ok = (tx: number, ty: number) => this.terrainWorkOk(def, tx, ty);
    const d = this.lineDrag;
    if (d && w === 1 && h === 1) {
      const tiles = dragLine(d.x0, d.y0, d.x1, d.y1).map((p) => ({ ...p, valid: affordable && ok(p.x, p.y) }));
      const first = tiles[0];
      return { defId: def.id, x: first.x, y: first.y, w, h, valid: first.valid, extra: tiles.slice(1), hint: t('build.terrainTo', { to: this.terrainName(def.terrainWork.to) }) };
    }
    const bad = !this.terrainWorkOk(def, x, y);
    const valid = affordable && !bad;
    return { defId: def.id, x, y, w, h, valid, hint: bad ? t('build.terrainWrongGround') : w === 1 && h === 1 ? t('build.terrainDrag') : undefined };
  }

  private terrainName(id: string): string {
    const tt = this.sim.defs.terrainTypes.find((x) => x.id === id);
    return tt ? locName(tt) : id;
  }

  /** 13e: an enemy camouflaged structure the local side does not see (fog off; with fog core/visibility decides) */
  private camoHidden(e: Entity): boolean {
    if (!this.localSide || e.side === this.localSide || e.kind === 'unit') return false;
    const d = e.kind === 'tower' ? this.sim.defs.towers.get(e.defId) : this.sim.defs.buildings.get(e.defId);
    if (!d?.camouflage && !e.planned) return false; // 14a: enemy plans are hidden too
    return hiddenFromViewer(makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state), this.localSide, e);
  }

  /** entity under a screen point: air units, then ground units, then structures */
  private pick(sx: number, sy: number): Entity | null {
    const m = this.cam.screenToWorld(sx, sy);
    const { defs, state } = this.sim;
    let best: Entity | null = null;
    let bestScore = Infinity;
    const minPick = 6 / this.cam.scale; // at least 6px
    const fogged = !!this.fog.viewer();
    for (const k in state.entities) {
      const e = state.entities[k];
      if (fogged && !this.fog.sees(e)) continue; // phase 10a: hidden enemies can't be picked / hovered
      if (!fogged && e.kind !== 'unit' && this.camoHidden(e)) continue; // 13e: camouflaged enemy structures, fog off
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
        if (this.terrainLineStart(p.x, p.y)) { /* 16b: line drag started */ }
        else if (this.buildDef || this.rallyPick || this.buildingRallyPick || this.orderPick || this.linkPick !== null || this.formPick) this.leftClick(p.x, p.y, e.shiftKey);
        else this.box = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, moved: false, shift: e.shiftKey };
      }
    });
    this.on(window, 'mousemove', (e) => {
      const p = this.local(e);
      this.mouse.x = p.x;
      this.mouse.y = p.y;
      if (this.lineDrag) {
        const m = this.cam.screenToWorld(p.x, p.y);
        this.lineDrag.x1 = Math.floor(m.x);
        this.lineDrag.y1 = Math.floor(m.y);
      }
      if (this.box) {
        this.box.x1 = p.x;
        this.box.y1 = p.y;
        if (!this.box.moved && Math.hypot(p.x - this.box.x0, p.y - this.box.y0) > DRAG_THRESHOLD) this.box.moved = true;
      }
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
      if (this.lineDrag && e.button === 0) this.terrainLineEnd(e.shiftKey);
      if (this.box && e.button === 0) {
        const b = this.box;
        this.box = null;
        if (b.moved) this.boxSelect(b);
        else this.selectAt(b.x0, b.y0, b.shift);
      }
      if (this.drag && e.button === this.drag.button) {
        // right click without drag: cancel order pick / build mode / rally pick, else deselect
        if (!this.drag.moved && e.button === 2) this.rightClick(this.local(e), e.shiftKey);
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
        this.cancelMode();
      } else if (e.code === 'Space') {
        e.preventDefault();
        if (!this.opts.net) this.setSpeed(this.speed === 0 ? this.lastSpeed : 0);
      } else if (e.code === 'KeyM') {
        this.minimap.toggle();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && ['KeyG', 'KeyQ', 'KeyX', 'KeyR'].includes(e.code) && this.orderableSelection().length) {
        this.orderHotkey(e.code);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'KeyB' || e.code === 'KeyV') && this.artillerySelection().length) {
        const type = e.code === 'KeyB' ? 'bombard' : 'watch';
        this.orderPick = this.orderPick?.type === type ? null : { type };
        if (this.orderPick) { this.buildDef = null; this.buildQueue = false; this.rallyPick = false; }
      } else if (/^Digit[1-9]$/.test(e.code) && e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey && this.localSide && formationsOn(this.sim.world.rules)) {
        // 25b: Shift+Alt+digit selects the n-th formation
        e.preventDefault();
        const f = formationByIndex(formationsOf(this.sim.state, this.localSide), Number(e.code.slice(5)));
        if (f) { this.selection = f.unitIds.filter((id) => this.alive(id)); this.orderPick = null; }
      } else if (/^Digit[1-9]$/.test(e.code) && this.groupKey(e)) {
        // handled: control group
      } else if (/^Digit[1-9]$/.test(e.code)) {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (!this.localSide || this.sim.world.rules.roles?.[this.localSide] === 'units') return; // phase 10b: role units never builds
        const list = buildableDefs(this.sim.world, this.sim.defs, this.sim.state.sides[this.localSide]);
        const d = list[Number(e.code.slice(5)) - 1];
        if (d) this.setBuild(this.buildDef === d.id ? null : d.id, e.shiftKey);
      } else if (e.code === 'Delete' || e.code === 'Backspace') {
        const s = this.selection.length === 1 ? this.sim.state.entities[this.selection[0]] : undefined;
        if (s && this.localSide && s.side === this.localSide && s.kind !== 'unit') {
          this.issue({ type: 'sell', side: this.localSide, entityId: s.id });
          this.selection = [];
        }
      } else if (e.code === 'KeyU' && !e.ctrlKey && !e.metaKey && !e.altKey && this.localSide && unloadable(this.sim.defs, this.sim.state, this.localSide, this.selection).length) {
        for (const id of unloadable(this.sim.defs, this.sim.state, this.localSide, this.selection)) this.hud.disembark(id);
      } else if (e.code === 'KeyF') {
        this.cam.fit(this.sim.grid.width, this.sim.grid.height, HUD_INSET);
      } else if (e.code === 'KeyH') {
        this.focusHome();
      }
    });
    this.on(window, 'keyup', (e) => { this.keys.delete(e.code); });
    this.on(window, 'blur', () => { this.keys.clear(); this.drag = null; this.box = null; this.lineDrag = null; });
  }

  private local(e: MouseEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private leftClick(sx: number, sy: number, shift: boolean): void {
    if (this.formPick) {
      const m = this.cam.screenToWorld(sx, sy);
      const cb = this.formPick;
      this.formPick = null;
      cb(Math.max(0, Math.min(this.sim.grid.width - 1, m.x)), Math.max(0, Math.min(this.sim.grid.height - 1, m.y)));
      return;
    }
    if (this.buildDef) {
      const g = this.ghost();
      if (g && g.valid && this.localSide) {
        const cmd: Command = { type: 'build', side: this.localSide, defId: g.defId, x: g.x, y: g.y };
        if (this.buildQueue) this.issue({ type: 'queue', side: this.localSide, cmd }); // stays in the mode: plan several
        else {
          this.issue(cmd);
          if (!shift) this.buildDef = null;
        }
      }
      return;
    }
    if (this.rallyPick && this.localSide) {
      const m = this.cam.screenToWorld(sx, sy);
      const { width, height } = this.sim.grid;
      if (m.x >= 0 && m.y >= 0 && m.x < width && m.y < height) {
        this.issue({ type: 'setRally', side: this.localSide, point: { x: m.x, y: m.y } });
        if (!shift) this.rallyPick = false;
      }
      return;
    }
    if (this.buildingRallyPick && this.localSide) {
      const m = this.cam.screenToWorld(sx, sy);
      if (this.setBuildingRallyAt(m.x, m.y) && !shift) this.buildingRallyPick = false;
      return;
    }
    if (this.linkPick !== null && this.localSide) {
      const tgt = this.pick(sx, sy);
      if (tgt && validLinkTarget(this.sim.defs, this.sim.state, this.localSide, this.linkPick, tgt)) {
        this.issue({ type: 'setSupplyLink', side: this.localSide, fromId: this.linkPick, toId: tgt.id });
        if (!shift) this.linkPick = null;
      }
      return;
    }
    if (this.orderPick && this.localSide) {
      this.orderClick(sx, sy, shift);
      return;
    }
    this.selectAt(sx, sy, shift);
  }

  /** Esc / right click: leave the current map-click mode, else clear the selection. */
  private cancelMode(): void {
    if (this.formPick) this.formPick = null;
    else if (this.linkPick !== null) this.linkPick = null;
    else if (this.orderPick) this.orderPick = null;
    else if (this.buildDef) { this.buildDef = null; this.buildQueue = false; }
    else if (this.rallyPick) this.rallyPick = false;
    else if (this.buildingRallyPick) this.buildingRallyPick = false;
    else this.selection = [];
  }

  /** Right click without drag: cancel a mode; else with own units selected move them there (shift = attack-move); else deselect. */
  private rightClick(p: { x: number; y: number }, shift: boolean): void {
    if (this.orderPick || this.buildDef || this.rallyPick || this.buildingRallyPick || this.linkPick !== null || this.formPick || !this.localSide) { this.cancelMode(); return; }
    // 16b: right click with an own barracks / airfield selected (and no orderable units) sets its rally point
    if (!this.orderableSelection().length) {
      const m = this.cam.screenToWorld(p.x, p.y);
      if (!this.setBuildingRallyAt(m.x, m.y)) this.cancelMode();
      return;
    }
    // 13e: right click on a visible enemy = attack it (shift = attack-move there); on an own unfinished site = builders construct
    const target = this.pick(p.x, p.y);
    const side = this.localSide;
    if (target && target.hp > 0) {
      if (target.side !== side && !shift) { this.orderAttack(target); return; }
      if (target.side === side && target.kind !== 'unit' && target.buildRemaining > 0) {
        if (this.orderConstruct(target)) return;
      }
      if (isOwnTransport(this.sim.defs, target, side) && this.orderEmbark(target)) return;
    }
    const m = this.cam.screenToWorld(p.x, p.y);
    const { width, height } = this.sim.grid;
    if (m.x < 0 || m.y < 0 || m.x >= width || m.y >= height) return;
    this.orderMove(m.x, m.y, shift);
  }

  /** 16b: the single selected own barracks / airfield */
  private rallyBuilding(): Entity | null {
    if (!this.localSide || this.selection.length !== 1) return null;
    const e = this.sim.state.entities[this.selection[0]];
    return hasBuildingRally(this.sim.defs, e, this.localSide) ? e : null;
  }

  /** 16b: setBuildingRally for the selected building at a world point (inside the map); false when not applicable */
  private setBuildingRallyAt(x: number, y: number): boolean {
    const b = this.rallyBuilding();
    const { width, height } = this.sim.grid;
    if (!b || !this.localSide || x < 0 || y < 0 || x >= width || y >= height) return false;
    this.issue({ type: 'setBuildingRally', side: this.localSide, entityId: b.id, point: { x, y } });
    this.pings.push({ x, y, at: performance.now() / 1000, attack: false });
    return true;
  }

  /** 16b: with a 1x1 terrain work chosen, mouse down starts a line drag (issued on mouse up) */
  private terrainLineStart(sx: number, sy: number): boolean {
    if (!this.buildDef) return false;
    const def = this.sim.defs.buildings.get(this.buildDef);
    if (!isTerrainWork(def) || def.w !== 1 || def.h !== 1) return false;
    const m = this.cam.screenToWorld(sx, sy);
    const x = Math.floor(m.x), y = Math.floor(m.y);
    this.lineDrag = { x0: x, y0: y, x1: x, y1: y };
    return true;
  }

  private terrainLineEnd(shift: boolean): void {
    const d = this.lineDrag;
    this.lineDrag = null;
    const side = this.localSide;
    const def = this.buildDef ? this.sim.defs.buildings.get(this.buildDef) : undefined;
    if (!d || !side || !isTerrainWork(def)) return;
    for (const tile of dragLine(d.x0, d.y0, d.x1, d.y1)) {
      if (!this.terrainWorkOk(def, tile.x, tile.y)) continue;
      const cmd: Command = { type: 'build', side, defId: def.id, x: tile.x, y: tile.y };
      this.issue(this.buildQueue ? { type: 'queue', side, cmd } : cmd);
    }
    if (!shift) { this.buildDef = null; this.buildQueue = false; }
  }

  /** 13e: attack order on a visible enemy entity (+ a ping at it) */
  private orderAttack(target: Entity): void {
    const side = this.localSide;
    const ids = this.orderableSelection();
    if (!side || !ids.length) return;
    this.issue({ type: 'orderUnits', side, ids, order: { type: 'attack', targetId: target.id } });
    this.pings.push({ x: target.x, y: target.y, at: performance.now() / 1000, attack: true });
  }

  /** 20b: selected own foot units board an own transport; false when none of the selection can (the click falls through to move) */
  private orderEmbark(tr: Entity): boolean {
    const side = this.localSide;
    if (!side) return false;
    const ids = boardableIds(this.sim.defs, this.sim.state, side, this.orderableSelection(), tr.id);
    if (!ids.length) return false;
    this.issue({ type: 'embark', side, unitIds: ids, transportId: tr.id });
    this.pings.push({ x: tr.x, y: tr.y, at: performance.now() / 1000, attack: false });
    return true;
  }

  /** 13e: builders among the selection join the crew of an own unfinished site; false when there are none */
  private orderConstruct(site: Entity): boolean {
    const side = this.localSide;
    if (!side || !this.sim.world.rules.construction.crews.enabled) return false;
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    const ids = builderIds(ctx, side, this.orderableSelection());
    if (!ids.length) return false;
    this.issue({ type: 'orderUnits', side, ids, order: { type: 'construct', siteId: site.id } });
    this.pings.push({ x: site.x, y: site.y, at: performance.now() / 1000, attack: false });
    return true;
  }

  /** Move / attack-move order of the selected own units to a map point (+ a ping ring). */
  private orderMove(x: number, y: number, attack: boolean): void {
    const side = this.localSide;
    const ids = this.orderableSelection();
    if (!side || !ids.length) return;
    const env = { grid: this.sim.grid, defs: this.sim.defs, rules: this.sim.world.rules };
    if (groupVerdict(env, this.sim.state, ids, { x, y })?.state === 'dry') this.hud.toast(t('fuel18.warn'), 'warn');
    for (const c of moveCommands(this.sim.state, side, ids, x, y, attack, this.sim.grid.width, this.sim.grid.height)) this.issue(c);
    this.pings.push({ x, y, at: performance.now() / 1000, attack });
  }

  private activePings(nowSec: number): { x: number; y: number; age: number; attack: boolean }[] {
    this.pings = this.pings.filter((p) => nowSec - p.at < 0.7);
    return this.pings.map((p) => ({ x: p.x, y: p.y, age: nowSec - p.at, attack: p.attack }));
  }

  /** G move / Q attack-move (then click a point), X hold, R resupply — for the selected own units. */
  private orderHotkey(code: string): void {
    const side = this.localSide;
    const ids = this.orderableSelection();
    if (!side || !ids.length) return;
    if (code === 'KeyG' || code === 'KeyQ') {
      const type = code === 'KeyG' ? 'move' : 'attackMove';
      this.orderPick = this.orderPick?.type === type ? null : { type };
      if (this.orderPick) { this.buildDef = null; this.buildQueue = false; this.rallyPick = false; }
    } else {
      this.orderPick = null;
      this.issue({ type: 'orderUnits', side, ids, order: { type: code === 'KeyX' ? 'hold' : 'resupply' } });
    }
  }

  /** Terrain name + move cost per mobility under the cursor (when no entity / mode is in the way). */
  private updateTerrainTip(): void {
    // 20b: hovering an own transport with foot units selected shows "Board (n/cap)"
    const hov = this.hoverId != null ? this.sim.state.entities[this.hoverId] : undefined;
    if (hov && this.mouse.inside && !this.buildDef && isOwnTransport(this.sim.defs, hov, this.localSide)) {
      const cand = boardableIds(this.sim.defs, this.sim.state, this.localSide, this.orderableSelection(), hov.id).length;
      if (cand) {
        const bh = boardHint(seatInfo(this.sim.defs, this.sim.state, hov), cand);
        const key = `board|${bh.n}|${bh.cap}|${bh.full}`;
        if (key !== this.tipKey) {
          this.tipKey = key;
          const d = document.createElement('div');
          d.className = 'terrain-name';
          d.textContent = t(bh.full ? 'tr20.hintFull' : 'tr20.hint', { n: bh.n, cap: bh.cap });
          this.tip.replaceChildren(d);
          this.tip.classList.remove('hidden');
        }
        const x = Math.min(this.mouse.x + 16, this.cam.viewW - this.tip.offsetWidth - 4), y = Math.min(this.mouse.y + 16, this.cam.viewH - this.tip.offsetHeight - 4);
        this.tip.style.transform = `translate(${Math.max(0, x)}px, ${Math.max(0, y)}px)`;
        return;
      }
    }
    const show = this.mouse.inside && !this.drag?.moved && !this.box?.moved && this.hoverId == null && !this.buildDef && !this.closeModal;
    const wp = this.cam.screenToWorld(this.mouse.x, this.mouse.y);
    const idx = show ? terrainIndexAt(this.sim.grid, wp.x, wp.y) : null;
    const info = idx === null ? null : terrainInfo(this.sim.defs, idx);
    if (!info) { if (this.tipKey) { this.tipKey = ''; this.tip.classList.add('hidden'); } return; }
    const key = `${info.index}|${t('mob.foot')}|${info.camo}`;
    if (key !== this.tipKey) {
      this.tipKey = key;
      const div = (cls: string, text: string): HTMLElement => { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; };
      const costs = document.createElement('div');
      costs.className = 'terrain-costs';
      for (const m of MOBILITIES) {
        const label = document.createElement('span');
        label.textContent = t(`mob.${m}`);
        const val = document.createElement('b');
        val.textContent = formatCost(info.costs[m]);
        if (info.costs[m] === null) val.className = 'bad';
        costs.append(label, val);
      }
      const flags = [info.def.isRoad ? t('terrain.road') : '', info.def.buildable ? '' : t('terrain.noBuild'), info.def.resource ? t('terrain.deposit') : ''].filter(Boolean).join(' · ');
      this.tip.replaceChildren(div('terrain-name', locName(info.def)), costs);
      if (flags) this.tip.append(div('muted', flags));
      this.tip.append(div(info.camo === 'impossible' || info.camo === 'poor' ? 'camo-bad' : info.camo === 'good' ? 'camo-good' : 'muted', t(`terrain.camo.${info.camo}`, { mul: info.camoMul ?? 0 })));
      this.tip.append(div('muted', t('terrain.costTip')));
      this.tip.classList.remove('hidden');
    }
    const w = this.tip.offsetWidth, hgt = this.tip.offsetHeight;
    const x = Math.min(this.mouse.x + 16, this.cam.viewW - w - 4), y = Math.min(this.mouse.y + 16, this.cam.viewH - hgt - 4);
    this.tip.style.transform = `translate(${Math.max(0, x)}px, ${Math.max(0, y)}px)`;
  }

  /** Own selected units that can take orders. */
  private orderableSelection(): number[] {
    const { defs, state } = this.sim;
    return this.selection.filter((id) => isOrderable(defs, state.entities[id], this.localSide));
  }

  private isFirePick(p: OrderPick): boolean { return p.type === 'bombard' || p.type === 'watch'; }

  /** Phase 15c: selected own guns (units and towers) with an indirect weapon. */
  private artillerySelection(): Entity[] {
    return artilleryOf(makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state), this.localSide, this.selection);
  }

  /** Phase 15c: click in bombard / watch mode (watch: first click = centre, second = radius). */
  private fireClick(sx: number, sy: number, shift: boolean): void {
    const side = this.localSide!;
    const pick = this.orderPick!;
    const guns = this.artillerySelection();
    if (!guns.length) { this.orderPick = null; return; }
    const m = this.cam.screenToWorld(sx, sy);
    const { width, height } = this.sim.grid;
    if (m.x < 0 || m.y < 0 || m.x >= width || m.y >= height) return;
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    if (pick.type === 'watch') {
      if (!pick.center) {
        if (bombardInfo(ctx, guns, m.x, m.y).inRange === 0) { this.hud.toast(t('art.cannotFire'), 'warn'); return; }
        this.orderPick = { type: 'watch', center: { x: m.x, y: m.y } };
        return;
      }
      const r = watchRadius(pick.center, m, this.sim.world.rules.artillery.maxWatchRadius);
      for (const c of fireCommands(side, guns, pick.center.x, pick.center.y, r)) this.issue(c);
      this.orderPick = shift ? { type: 'watch' } : null;
      return;
    }
    if (bombardInfo(ctx, guns, m.x, m.y).firing === 0) { this.hud.toast(t('art.cannotFire'), 'warn'); return; }
    for (const c of fireCommands(side, guns, m.x, m.y, null)) this.issue(c);
    if (!shift) this.orderPick = null;
  }

  /** Click in an order-pick mode: entrench / ambush at the point, or guard the clicked own structure. */
  private orderClick(sx: number, sy: number, shift: boolean): void {
    const side = this.localSide!;
    const ids = this.orderableSelection();
    const pick = this.orderPick!;
    if (this.isFirePick(pick)) { this.fireClick(sx, sy, shift); return; }
    if (!ids.length) { this.orderPick = null; return; }
    if (pick.type === 'move' || pick.type === 'attackMove') {
      const m = this.cam.screenToWorld(sx, sy);
      const { width, height } = this.sim.grid;
      if (m.x < 0 || m.y < 0 || m.x >= width || m.y >= height) return;
      this.orderMove(m.x, m.y, pick.type === 'attackMove');
    } else if (pick.type === 'attack') {
      const s = this.pick(sx, sy);
      if (!s || s.side === side || s.hp <= 0) { this.hud.toast(t('ord.notEnemy'), 'warn'); return; }
      this.orderAttack(s);
    } else if (pick.type === 'construct') {
      const s = this.pick(sx, sy);
      if (!s || s.kind === 'unit' || s.side !== side || s.buildRemaining <= 0 || !this.orderConstruct(s)) { this.hud.toast(t('ord.notSite'), 'warn'); return; }
    } else if (pick.type === 'guard') {
      const s = this.pick(sx, sy);
      if (!s || s.kind === 'unit' || s.side !== side || s.buildRemaining > 0) {
        this.hud.toast(t('ord.notStructure'), 'warn');
        return;
      }
      this.issue({ type: 'orderUnits', side, ids, order: { type: 'guard', targetId: s.id } });
    } else {
      const m = this.cam.screenToWorld(sx, sy);
      const { width, height } = this.sim.grid;
      if (m.x < 0 || m.y < 0 || m.x >= width || m.y >= height) return;
      this.issue({ type: 'orderUnits', side, ids, order: pick.type === 'ambush'
        ? { type: 'ambush', x: m.x, y: m.y, trigger: pick.trigger }
        : { type: 'entrench', x: m.x, y: m.y } });
    }
    if (!shift) this.orderPick = null;
  }

  /** Plain / shift / double click selection. */
  private selectAt(sx: number, sy: number, shift: boolean): void {
    const e = this.pick(sx, sy);
    const { defs } = this.sim;
    const now = performance.now();
    const own = isOrderable(defs, e ?? undefined, this.localSide);
    if (e && own && this.lastClick.id >= 0 && now - this.lastClick.at < DOUBLE_CLICK_MS) {
      const prev = this.sim.state.entities[this.lastClick.id];
      if (prev && prev.defId === e.defId) {
        // double click: every own unit of that def on screen
        const a = this.cam.screenToWorld(0, 0), b = this.cam.screenToWorld(this.cam.viewW, this.cam.viewH);
        const all = unitsInRect(this.sim.state, defs, this.localSide, { x0: a.x, y0: a.y, x1: b.x, y1: b.y })
          .filter((id) => this.sim.state.entities[id].defId === e.defId);
        this.selection = shift ? [...new Set([...this.selection, ...all])] : all;
        this.lastClick = { id: -1, at: 0 };
        return;
      }
    }
    this.lastClick = { id: e && own ? e.id : -1, at: now };
    if (shift && e && own && this.selection.every((id) => isOrderable(defs, this.sim.state.entities[id], this.localSide))) {
      this.selection = toggleInSelection(this.selection, e.id);
      return;
    }
    if (shift && !e) return;
    this.selection = e ? [e.id] : [];
    this.orderPick = null;
  }

  /** Box selection: own orderable units inside the screen rect (shift adds to the selection). */
  private boxSelect(b: { x0: number; y0: number; x1: number; y1: number; shift: boolean }): void {
    const a = this.cam.screenToWorld(b.x0, b.y0), c = this.cam.screenToWorld(b.x1, b.y1);
    const ids = unitsInRect(this.sim.state, this.sim.defs, this.localSide, { x0: a.x, y0: a.y, x1: c.x, y1: c.y });
    const keep = b.shift ? this.selection.filter((id) => isOrderable(this.sim.defs, this.sim.state.entities[id], this.localSide)) : [];
    this.selection = [...new Set([...keep, ...ids])];
    this.orderPick = null;
  }

  /** What the renderer previews for the current order pick (radius rings, target lines, guard target). */
  private orderPreview(): OrderPreview | null {
    const pick = this.orderPick;
    if (!pick || !this.mouse.inside) return null;
    const m = this.cam.screenToWorld(this.mouse.x, this.mouse.y);
    if (pick.type === 'bombard' || pick.type === 'watch') return this.firePreview(pick, m);
    const ids = this.orderableSelection();
    if (pick.type === 'guard') {
      const s = this.pick(this.mouse.x, this.mouse.y);
      const ok = !!s && s.kind !== 'unit' && s.side === this.localSide && s.buildRemaining <= 0;
      return { kind: 'guard', x: m.x, y: m.y, ids, radius: 0, targetId: ok ? s!.id : null };
    }
    if (pick.type === 'attack') {
      const s = this.pick(this.mouse.x, this.mouse.y);
      const ok = !!s && s.side !== this.localSide && s.hp > 0;
      return { kind: 'attack', x: m.x, y: m.y, ids, radius: 0, targetId: ok ? s!.id : null };
    }
    if (pick.type === 'construct') {
      const s = this.pick(this.mouse.x, this.mouse.y);
      const ok = !!s && s.kind !== 'unit' && s.side === this.localSide && s.buildRemaining > 0;
      return { kind: 'construct', x: m.x, y: m.y, ids, radius: 0, targetId: ok ? s!.id : null };
    }
    if (pick.type === 'move' || pick.type === 'attackMove') return { kind: pick.type, x: m.x, y: m.y, ids, radius: 0, targetId: null };
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    return { kind: pick.type, x: m.x, y: m.y, ids: ids.filter((id) => canDigIn(ctx, this.sim.state.entities[id])), radius: this.sim.world.rules.orders.entrenchRadius, targetId: null };
  }

  // ---------------------------------------------------------------- 18b: fuel range, stranded units

  /** Verdict of a move / attack-move / rally target under the cursor; one-slot cache keyed by tile, selection, second, grid version. */
  private fuelMark(): { x: number; y: number; rgb: string; label: string } | null {
    if (!this.localSide || !this.mouse.inside) return null;
    const pick = this.orderPick;
    const move = !!pick && (pick.type === 'move' || pick.type === 'attackMove');
    const kind = move ? 'o' : this.rallyPick ? 's' : this.buildingRallyPick ? 'b' : '';
    if (!kind) return null;
    const m = this.cam.screenToWorld(this.mouse.x, this.mouse.y);
    const { width, height } = this.sim.grid;
    if (m.x < 0 || m.y < 0 || m.x >= width || m.y >= height) return null;
    const ids = move ? this.orderableSelection() : [];
    const b = kind === 'b' ? this.rallyBuilding() : null;
    if (move && !ids.length) return null;
    if (kind === 'b' && !b) return null;
    const key = `${kind}|${Math.floor(m.x)},${Math.floor(m.y)}|${ids.length}|${ids[0] ?? ''}|${ids[ids.length - 1] ?? ''}|${b?.id ?? ''}|${Math.floor(this.sim.state.time)}|${this.sim.grid.version}`;
    if (!this.fuelCache || this.fuelCache.key !== key) {
      const env = { grid: this.sim.grid, defs: this.sim.defs, rules: this.sim.world.rules };
      const to = { x: m.x, y: m.y };
      let v: FuelVerdict | null = null;
      if (move) v = groupVerdict(env, this.sim.state, ids, to);
      else if (b) v = rallyVerdict(env, b.defId, { x: b.x, y: b.y }, to);
      else v = spawnVerdict(env, this.sim.world.map.spawns.filter((s) => s.side === this.localSide), to);
      this.fuelCache = { key, v };
    }
    return this.fuelLabel(this.fuelCache.v, m);
  }

  private fuelLabel(v: FuelVerdict | null, m: { x: number; y: number }): { x: number; y: number; rgb: string; label: string } | null {
    if (!v) return null;
    const label = v.state === 'dry' ? t('fuel18.dry') : t(v.state === 'low' ? 'fuel18.low' : 'fuel18.ok', { pct: Math.round(v.pct * 100) });
    return { x: m.x, y: m.y, rgb: FUEL_RGB[v.state], label };
  }

  /** Approximate fuel range of a single selected own unit (no order mode active). */
  private reachRing(): { x: number; y: number; empty: number; retreat: number } | null {
    if (this.selection.length !== 1 || this.buildDef) return null;
    const e = this.sim.state.entities[this.selection[0]];
    if (!e || e.kind !== 'unit' || e.side !== this.localSide || e.hp <= 0) return null;
    return reachRing(this.sim.world.rules, this.sim.defs.units.get(e.defId), e);
  }

  /** 23b: attached-truck lines + supply-link arrows of the local side (flags permitting). */
  private supplyLines(): SupplyLine[] | undefined {
    if (!this.localSide) return undefined;
    const f = supplyFlags(this.sim.world.rules.logistics);
    if (!f.attachments && !f.supplyLinks) return undefined;
    const st = this.sim.state;
    return [...(f.attachments ? attachLines(st, this.localSide) : []), ...(f.supplyLinks ? linkLines(st, this.localSide) : [])];
  }

  private updateStranded(now: number): Stranded[] {
    if (now - this.strandedAt > 500) {
      this.strandedAt = now;
      const { state, defs, world } = this.sim;
      this.stranded = strandedUnits(state, defs, world.rules, this.localSide, world.rules.infiniteAmmo);
      const fuel = this.stranded.filter((u) => u.kind === 'fuel').length;
      this.hud.refreshAttackBadge();
      this.hud.setAlerts(fuel, this.stranded.length - fuel, truckStats(state, defs, this.localSide));
    }
    return this.stranded;
  }

  /** Click on a badge: select the next stranded unit of the kind and centre the camera on it. */
  private cycleStranded(kind: 'fuel' | 'ammo'): void {
    const list = this.stranded.filter((u) => u.kind === kind);
    const id = cycleNext(list.map((u) => u.id), this.dryCursor);
    if (id === null) return;
    this.dryCursor = id;
    const u = list.find((x) => x.id === id)!;
    const e = this.sim.state.entities[id];
    this.cam.centerOn(e?.x ?? u.x, e?.y ?? u.y);
    this.cam.clamp(this.sim.grid.width, this.sim.grid.height);
    this.selection = [id];
  }

  private firePreview(pick: OrderPick, m: { x: number; y: number }): OrderPreview | null {
    const guns = this.artillerySelection();
    if (!guns.length) return null;
    const ctx = makeStatContext(this.sim.world, this.sim.defs, this.sim.grid, this.sim.state);
    const rings: { id: number; minRange: number; range: number }[] = [];
    for (const e of guns) { const g = gunRange(ctx, e); if (g) rings.push({ id: e.id, ...g }); }
    const base = { x: m.x, y: m.y, ids: guns.map((e) => e.id), radius: 0, targetId: null, guns: rings };
    if (pick.type === 'watch') {
      const c = pick.center;
      const maxR = this.sim.world.rules.artillery.maxWatchRadius;
      const blocked = !c && bombardInfo(ctx, guns, m.x, m.y).inRange === 0;
      return { kind: 'watch', ...base, blocked, watchCenter: c, watchRadius: c ? watchRadius(c, m, maxR) : maxR };
    }
    const info = bombardInfo(ctx, guns, m.x, m.y);
    return { kind: 'bombard', ...base, scatter: info.scatter, blocked: info.firing === 0 };
  }

  private panByKeys(dt: number): void {
    let dx = 0, dy = 0;
    const k = this.keys;
    if (k.has('KeyA') || k.has('ArrowLeft')) dx += 1;
    if (k.has('KeyD') || k.has('ArrowRight')) dx -= 1;
    if (k.has('KeyW') || k.has('ArrowUp')) dy += 1;
    if (k.has('KeyS') || k.has('ArrowDown')) dy -= 1;
    if (dx || dy) {
      const sp = keyPanSpeed(KEY_PAN_SPEED, k.has('ShiftLeft') || k.has('ShiftRight'));
      this.cam.panScreen(dx * sp * dt, dy * sp * dt);
      this.cam.clamp(this.sim.grid.width, this.sim.grid.height);
    }
  }
}

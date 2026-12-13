/**
 * DOM HUD over the game canvas: top bar, build menu, research, allied units (+ launch buildings,
 * rally points), selection panel, toasts. Panels are rebuilt only when their content key changes,
 * so buttons stay stable under the cursor. All texts go through i18n; `relocalize()` rebuilds
 * everything in the new language without touching the game.
 */
import type { BuildingDef, Side, TowerDef, UnitDef, UpgradeDef, World } from '../core/schema';
import type { Command, DefIndex, Entity, GameEvent, SideState } from '../core/types';
import { defOf, totalAmmo } from '../render/renderer';
import type { SimLike } from './sim-factory';
import { ChatPanel } from './chat';
import { locDesc, locName, t, tOr } from '../i18n';
import { localizeReason } from '../i18n/reasons';
import { langSwitcher } from './lang-switch';
import { bar, btn, h } from './dom';
import type { AmbushDraft, OrderPick } from './orders';
import { QUEUE_MAX } from '../core/economy';
import { hasBuildingRally, isTerrainWork, terrainWorkTip } from './terrain-work';
import { artilleryEffectNote, artilleryOf, needsLab, queueItems, repairStatus } from './orders';
import {
  artilleryControl, artilleryKey, check, groupInfo, groupInfoKey, guardControl, orderSig, ordersKey, ordersPanel, productionControl, statCtx,
  productionList, refreshProduction, structureCtrlKey, structureInfo, structureInfoKey, unitOrderInfo, type OrdersUi,
} from './hud-orders';
import { planQuota, productionEntries, truckUnits } from './site';
import { entityStat } from '../core/stats';
import type { TruckStats } from './ui18';
import { isOwnTransport, nearestTransport, boardableIds, passengerCounts, seatInfo } from './ui20';
import { ownAttackEvents, foldAlert, activeAlert, type AttackAlert, toggleStockType, selectedStockTypes, sortOptions, pendingOrder } from './ui22';
import {
  PRIORITIES, attachSplit, attachedAmong, canFeed, groupPriority, linkInfo, prioritizable, supplyFlags, supplySig, supplyTruckCount, type Priority,
} from './ui23';
import { showSummary, verdictKey, verdictOf } from './ui24';
import { scoreTable } from './dialog24';
import { joinFormationControl } from './hud25';
import { formationsOf, formationsOn } from './ui25';
import { stockableTypes } from '../core/logistics';
import { STOCK_PRESETS, stockPct, stockTargetOf, extraTrucks, missingRequires, trucksOwned, upgradeFacts, upgradeProgress } from './ui17';

export interface HudCallbacks {
  getBuild(): string | null;
  /** queue = shift-click: the placement click queues the build (waits for money) instead of building now */
  setBuild(defId: string | null, queue?: boolean): void;
  getBuildQueue(): boolean;
  select(id: number | null): void;
  /** 20b: current selection ids */
  getSelection(): readonly number[];
  getSpeed(): number;
  setSpeed(speed: number): void;
  exit(): void;
  restart(): void;
  openSettings(): void;
  /** sends a command of the local side (to the sim, or to the network buffer) */
  issue(cmd: Command): void;
  /** help card of a def (towers / units / buildings) */
  openHelp(defId: string): void;
  openEncyclopedia(): void;
  /** rally point placement mode (next map click sets the rally point) */
  getRallyPick(): boolean;
  setRallyPick(on: boolean): void;
  /** phase 16b: per-building rally point placement mode (next map click sets the selected barracks / airfield rally point) */
  /** phase 23b: storage supply-link target pick (id = feeder storage) */
  getLinkPick(): number | null;
  setLinkPick(id: number | null): void;
  getBuildingRallyPick(): boolean;
  setBuildingRallyPick(on: boolean): void;
  /** phase 9c: replace the selection (own units from the group panel, guards list) */
  selectMany(ids: number[]): void;
  /** phase 9c: map-click mode of the orders panel (entrench / ambush spot, guard target) */
  getOrderPick(): OrderPick | null;
  setOrderPick(p: OrderPick | null): void;
}

export interface HudOptions {
  /** side controlled from this UI; null = spectator (inspect both sides, no build menu) */
  localSide: Side | null;
  /** network game: no speed control / restart */
  net?: boolean;
  /** show the Settings button (AI settings) */
  settings?: boolean;
  /** arcade: offered on the victory banner */
  next?: { label: string; start: () => void };
  /** phase 10a: extra top-bar controls (fog of war), rebuilt with the top bar */
  topExtra?: () => HTMLElement | null;
  /** phase 10a: spectator watching through one side's eyes -> only that side's money */
  moneySide?: () => Side | null;
  /** phase 10a: fog of war of the local side — enemy events at hidden points are not reported */
  visibleAt?: (x: number, y: number) => boolean;
  /** phase 18b: click on the "out of fuel / ammo" badge — the game cycles the camera through such units */
  onDryClick?: (kind: 'fuel' | 'ammo') => void;
  /** 22b: click on the "under attack" badge — jump the camera to (x, y) */
  onAlertClick?: (x: number, y: number) => void;
  /** 22b: an own structure was just attacked — brief ping on the map */
  onAttackPing?: (x: number, y: number) => void;
}

/** Localised side name (Blue / Red). */
export function sideName(side: Side): string {
  return t(`side.${side}`);
}

// ------------------------------------------------------------------ helpers (pure, exported for reuse)

/** def is available to `side`: not locked, or unlocked by a researched global upgrade */
export function isDefUnlocked(defs: DefIndex, side: SideState, def: { id: string; locked: boolean }): boolean {
  if (!def.locked) return true;
  return side.researched.some((uid) =>
    defs.upgrades.get(uid)?.effects.some((ef) => ef.type === 'unlock' && ef.defId === def.id),
  );
}

export function buildableDefs(world: World, defs: DefIndex, side: SideState): (TowerDef | BuildingDef)[] {
  return [
    ...world.towers.filter((t) => isDefUnlocked(defs, side, t)),
    ...world.buildings.filter((b) => b.kind !== 'hq' && isDefUnlocked(defs, side, b)),
  ];
}

export function structureSize(defs: DefIndex, defId: string): { w: number; h: number } {
  const b = defs.buildings.get(defId);
  return b ? { w: b.w, h: b.h } : { w: 1, h: 1 };
}

/** Completed own buildings of `defId`, by id (launch points of units with requiresBuilding). */
export function launchBuildings(entities: Record<number, Entity>, side: Side, defId: string): Entity[] {
  const out: Entity[] = [];
  for (const k in entities) {
    const e = entities[k];
    if (e.side === side && e.kind === 'building' && e.defId === defId && e.buildRemaining <= 0) out.push(e);
  }
  return out.sort((a, b) => a.id - b.id);
}

/** Localised unit state label, with the retreat reason / leaving the map. */
export function stateLabel(e: Entity): string {
  if (!e.state) return '';
  const base = tOr(`state.${e.state}`, e.state);
  if (e.state === 'retreating') {
    const reason = e.retreatReason ? t(`reason.${e.retreatReason}`) : '';
    if (e.rearmAtId === null) return t('state.leaving', { reason });
    return reason ? `${base} (${reason})` : base;
  }
  if (e.state === 'rearming' && e.retreatReason) return `${base} (${t(`reason.${e.retreatReason}`)})`;
  return base;
}

export function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function money(n: number): string {
  return `$${Math.floor(n)}`;
}

/** event feedback in the chat: at most one line per kind per this many game seconds */
const FEEDBACK_COOLDOWN = 8;
/** "repairs paused: no money" at most this often, game seconds */
const REPAIR_FEEDBACK_COOLDOWN = 30;

// ------------------------------------------------------------------ HUD

export class Hud {
  readonly root: HTMLElement;
  private top: HTMLElement;
  private moneyEl: HTMLElement;
  /** phase 18b: out-of-fuel / out-of-ammo badges and the truck overview (top bar) */
  private fuelBadge!: HTMLElement;
  private ammoBadge!: HTMLElement;
  private truckEl!: HTMLElement;
  /** 22b: "structure under attack" badge + the alert it shows */
  private attackBadge!: HTMLElement;
  private attackAlert: AttackAlert | null = null;
  /** 20b: transport whose disembarked units become the selection */
  private unloadFor: number | null = null;
  private alerts: { fuel: number; ammo: number; trucks: TruckStats } = { fuel: 0, ammo: 0, trucks: { total: 0, busy: 0, returning: 0, idle: 0, saturated: false } };
  private timeEl: HTMLElement;
  private speedBtns = new Map<number, HTMLButtonElement>();
  private buildEl: HTMLElement;
  private researchEl: HTMLElement;
  private unitsEl: HTMLElement;
  private selEl: HTMLElement;
  private banner: HTMLElement;
  private toasts: HTMLElement;
  private helpEl: HTMLElement;
  /** enemy AI chat (bottom-left, under the selection panel) */
  readonly chat: ChatPanel;
  private keys = { build: '', research: '', units: '', sel: '', ctrl: '', outcome: '', queue: '' };
  private spawnChoice = '';
  /** phase 12e: new units hold at their exit point (spawnUnit.hold); remembered while the game runs */
  private holdAtExit = false;
  private queueEl: HTMLElement;
  /** selection panel: info part (rebuilt often) and controls part (rebuilt only when its key changes) */
  private selInfo: HTMLElement;
  private selCtrl: HTMLElement;
  /** ambush trigger being edited in the orders panel */
  private draft: AmbushDraft = { open: false, armorClasses: [], unitIds: [], minCount: 1 };
  private ordersUi: OrdersUi;
  /** own structures whose repair is paused for lack of money (chat line on a new pause) */
  private repairPaused = new Set<number>();
  private repairCheckAt = -1;
  private lastSelKey = '';
  private lastOutOfAmmoToast = -999;
  private feedbackAt = new Map<string, number>();
  /** local side (null = spectator) */
  private side: Side | null;
  private netEl: HTMLElement;
  private netState = { text: '', kind: 'ok' as 'ok' | 'wait' | 'bad', title: '' };

  constructor(parent: HTMLElement, private sim: SimLike, private cb: HudCallbacks, private opts: HudOptions = { localSide: 'player' }) {
    this.side = opts.localSide;
    this.root = h('div', { class: 'hud' });
    this.moneyEl = h('span', { class: 'money' });
    this.fuelBadge = h('button', { class: 'alert-badge hidden' });
    this.ammoBadge = h('button', { class: 'alert-badge ammo hidden' });
    this.truckEl = h('span', { class: 'truck-stat hidden' });
    this.attackBadge = h('button', { class: 'alert-badge attack hidden', title: t('atk22.tip') });
    this.attackBadge.addEventListener('click', () => { if (this.attackAlert) opts.onAlertClick?.(this.attackAlert.x, this.attackAlert.y); });
    this.fuelBadge.addEventListener('click', () => opts.onDryClick?.('fuel'));
    this.ammoBadge.addEventListener('click', () => opts.onDryClick?.('ammo'));
    this.timeEl = h('span', { class: 'time' });
    this.netEl = h('span', { class: 'net-status hidden' });
    this.top = this.buildTop();

    this.buildEl = h('div', { class: 'section' });
    this.researchEl = h('div', { class: 'section' });
    this.unitsEl = h('div', { class: 'section' });
    const side = h('div', { class: `sidebar panel${this.side ? '' : ' hidden'}` }, this.buildEl, this.unitsEl, this.researchEl);
    this.selInfo = h('div');
    this.selCtrl = h('div');
    this.selEl = h('div', { class: 'selection panel hidden' }, this.selInfo, this.selCtrl);
    const hud = this;
    this.ordersUi = {
      sim, side: this.side, draft: this.draft,
      issue: (c) => cb.issue(c),
      getPick: () => cb.getOrderPick(),
      setPick: (p) => cb.setOrderPick(p),
      selectMany: (ids) => cb.selectMany(ids),
      spawnChoice: () => hud.spawnChoice,
    };
    this.banner = h('div', { class: 'banner hidden' });
    this.toasts = h('div', { class: 'toasts' });
    this.helpEl = h('div', { class: 'help' });
    this.fillHelpLine();
    const bottomLeft = h('div', { class: 'bottom-left' }, this.selEl);
    this.chat = new ChatPanel(bottomLeft);
    this.chat.setVisible(false);
    this.queueEl = h('div', { class: 'queue-strip panel hidden' });
    this.root.append(this.top, side, bottomLeft, this.queueEl, this.banner, this.toasts, this.helpEl);
    // keep clicks on HUD from reaching the canvas
    for (const el of [side, this.selEl, this.banner, this.queueEl]) el.addEventListener('mousedown', (e) => e.stopPropagation());
    parent.append(this.root);
  }

  private buildTop(): HTMLElement {
    const { cb, opts } = this;
    this.speedBtns.clear();
    const speeds = h('div', { class: `speeds${opts.net ? ' hidden' : ''}` });
    for (const [label, sp] of [['❚❚', 0], ['1×', 1], ['2×', 2], ['4×', 4]] as const) {
      const b = btn(label, () => cb.setSpeed(sp), { title: sp === 0 ? t('hud.pause') : t('hud.speed', { n: sp }) });
      this.speedBtns.set(sp, b);
      speeds.append(b);
    }
    const top = h('div', { class: 'topbar panel' },
      h('span', { class: 'world-name', text: locName(this.sim.world.meta) }),
      this.side
        ? h('span', { class: `side-tag ${this.side}`, text: sideName(this.side), title: t('hud.youPlay', { side: sideName(this.side) }) })
        : h('span', { class: 'side-tag spectator', text: t('hud.spectator') }),
      this.moneyEl, this.timeEl, speeds, this.netEl, this.attackBadge, this.fuelBadge, this.ammoBadge, this.truckEl, opts.topExtra?.(),
      h('div', { class: 'spacer' }),
      btn(t('hud.encyclopedia'), () => cb.openEncyclopedia(), { class: 'ghost', title: t('hud.encyclopediaTip') }),
      langSwitcher('lang-switch ghost'),
      opts.settings !== false && btn(t('hud.settings'), () => cb.openSettings(), { class: 'ghost', title: t('hud.settingsTip') }),
      !opts.net && btn(t('hud.restart'), () => cb.restart(), { class: 'ghost' }),
      btn(t('hud.menu'), () => cb.exit(), { class: 'ghost' }),
    );
    top.addEventListener('mousedown', (e) => e.stopPropagation());
    return top;
  }

  /** Phase 18b: counts of stranded units and the side's truck load; cheap, call a few times a second. */
  setAlerts(fuel: number, ammo: number, trucks: TruckStats): void {
    const a = this.alerts;
    if (a.fuel === fuel && a.ammo === ammo && a.trucks.busy === trucks.busy && a.trucks.total === trucks.total && a.trucks.returning === trucks.returning && a.trucks.saturated === trucks.saturated) return;
    this.alerts = { fuel, ammo, trucks };
    this.renderAlerts();
  }

  /** 22b: hides the attack badge once the alert expires; call a few times a second. */
  refreshAttackBadge(): void {
    const a = activeAlert(this.attackAlert, this.sim.state.time);
    if (!a) { this.attackAlert = null; this.attackBadge.classList.add('hidden'); return; }
    const d = this.sim.defs.buildings.get(a.defId);
    const name = d ? locName(d) : a.defId;
    this.attackBadge.classList.remove('hidden');
    this.attackBadge.textContent = a.hq ? t('atk22.badgeHq') : t('atk22.badge', { name }) + (a.count > 1 ? ` +${a.count - 1}` : '');
  }

  private renderAlerts(): void {
    const { fuel, ammo, trucks } = this.alerts;
    this.fuelBadge.classList.toggle('hidden', fuel === 0);
    this.fuelBadge.textContent = t('dry18.fuel', { n: fuel });
    this.fuelBadge.title = t('dry18.fuelTip', { n: fuel });
    this.ammoBadge.classList.toggle('hidden', ammo === 0);
    this.ammoBadge.textContent = t('dry18.ammo', { n: ammo });
    this.ammoBadge.title = t('dry18.ammoTip', { n: ammo });
    this.truckEl.classList.toggle('hidden', trucks.total === 0);
    this.truckEl.classList.toggle('warn', trucks.saturated);
    this.truckEl.textContent = t('trk18.label', { busy: trucks.busy, total: trucks.total });
    this.truckEl.title = t('trk18.tip', { busy: trucks.busy, ret: trucks.returning, idle: trucks.idle, total: trucks.total }) + (trucks.saturated ? t('trk18.sat') : '');
  }

  private fillHelpLine(): void {
    this.helpEl.textContent = this.helpEl.title = this.side
      ? t('hud.keys', { pause: this.opts.net ? '' : t('hud.keysPause') }) + t('hud.keys12') + t('hud.keys13')
      : t('hud.keysSpectator');
  }

  /** Rebuilds every text in the current language; game state, chat history and selection stay. */
  relocalize(): void {
    const top = this.buildTop();
    this.top.replaceWith(top);
    this.top = top;
    this.fillHelpLine();
    this.renderAlerts();
    this.keys = { build: '', research: '', units: '', sel: '', ctrl: '', outcome: '', queue: '' };
    this.setNetStatus(this.netState.text, this.netState.kind, this.netState.title);
    this.chat.relocalize();
  }

  destroy(): void {
    this.root.remove();
  }

  toast(msg: string, kind: 'info' | 'warn' | 'good' = 'info'): void {
    const el = h('div', { class: `toast ${kind}`, text: msg });
    this.toasts.append(el);
    while (this.toasts.children.length > 5) this.toasts.firstElementChild?.remove();
    setTimeout(() => el.classList.add('fade'), 2200);
    setTimeout(() => el.remove(), 2800);
  }

  /** Network status in the top bar ('' hides it). */
  setNetStatus(text: string, kind: 'ok' | 'wait' | 'bad' = 'ok', title = ''): void {
    this.netState = { text, kind, title };
    if (this.netEl.textContent !== text) this.netEl.textContent = text;
    const cls = `net-status ${kind}${text ? '' : ' hidden'}`;
    if (this.netEl.className !== cls) this.netEl.className = cls;
    if (this.netEl.title !== title) this.netEl.title = title;
  }

  private defName(e: { kind: string; defId: string } & Entity): string {
    const d = defOf(this.sim.defs, e);
    return d ? locName(d) : e.defId;
  }

  /** a chat line about the local side's units, rate-limited per kind */
  /** 15c: landing points (x,y) of own friendlyFire shells in flight -> time fired */
  private ownShells = new Map<string, number>();

  private feedback(kind: string, text: string, force = false, cooldown = FEEDBACK_COOLDOWN): void {
    const now = this.sim.state.time;
    const last = this.feedbackAt.get(kind) ?? -999;
    if (!force && now - last < cooldown) return;
    this.feedbackAt.set(kind, now);
    this.chat.setVisible(true);
    this.chat.add({ kind: 'system', text, time: now });
  }

  /** localised rejection reason; a def name inside it (e.g. "requires <building>") is localised too */
  private reasonText(reason: string): string {
    return localizeReason(reason, undefined, (raw) => {
      const { buildings } = this.sim.defs;
      const def = buildings.get(raw) ?? [...buildings.values()].find((d) => d.name === raw);
      return def ? locName(def) : raw;
    });
  }

  onEvents(events: GameEvent[]): void {
    const me = this.side;
    if (!me) return;
    const { state, defs } = this.sim;
    const ffImpacts: { x: number; y: number; r: number }[] = [];
    // 22b: own structures under attack (core throttles per structure) -> toast + badge + ping
    const atk = ownAttackEvents(events, me, (id) => defs.buildings.get(id)?.kind === 'hq');
    if (atk.length) {
      const r = foldAlert(this.attackAlert, atk, state.time);
      this.attackAlert = r.alert;
      for (const a of atk) this.opts.onAttackPing?.(a.x, a.y);
      if (r.announce) {
        const a = r.announce;
        const d = defs.buildings.get(a.defId);
        const name = d ? locName(d) : a.defId;
        this.toast(a.hq ? t('atk22.hq') : a.count > 1 ? t('atk22.more', { name, n: a.count - 1 }) : t('atk22.other', { name }), a.hq ? 'warn' : 'info');
        this.feedback('atk22', a.hq ? t('atk22.hq') : t('atk22.other', { name }), a.hq, 5);
      }
      this.refreshAttackBadge();
    }
    for (const ev of events) {
      // 15c: own friendlyFire shells (matched shot -> impact by landing point); damage to own entities near their impact is flagged
      if (ev.type === 'shot') {
        const src = state.entities[ev.sourceId];
        if (src?.side === me && defs.weapons.get(ev.weaponId)?.friendlyFire) this.ownShells.set(`${ev.tx.toFixed(3)},${ev.ty.toFixed(3)}`, state.time);
        if (this.ownShells.size > 200) for (const [k, at] of this.ownShells) if (state.time - at > 30) this.ownShells.delete(k);
      } else if (ev.type === 'impact') {
        const k = `${ev.x.toFixed(3)},${ev.y.toFixed(3)}`;
        if (this.ownShells.delete(k)) ffImpacts.push({ x: ev.x, y: ev.y, r: ev.radius });
      } else if (ev.type === 'damage' && ffImpacts.length) {
        const v = state.entities[ev.entityId];
        if (v?.side === me && ffImpacts.some((f) => Math.hypot(v.x - f.x, v.y - f.y) <= f.r + 1.6)) {
          this.feedback(`ff${v.id}`, t('ev.friendlyFire', { name: `${this.defName(v)} #${v.id}` }), false, 3);
        }
      }
      if (ev.type === 'commandRejected' && ev.command.side === me) this.toast(t('hud.rejected', { reason: this.reasonText(ev.reason) }), 'warn');
      else if (ev.type === 'constructionStarted') {
        const e = state.entities[ev.entityId];
        if (e?.side === me) {
          const msg = t('ev.constructionStarted', { name: this.defName(e) });
          this.toast(msg, 'info');
          this.feedback('cstart', msg, true);
        }
      } else if (ev.type === 'researched' && ev.side === me) {
        const u = defs.upgrades.get(ev.upgradeId);
        this.toast(t('hud.researchDone', { name: u ? locName(u) : ev.upgradeId }), 'good');
      } else if (ev.type === 'outOfAmmo') {
        const e = state.entities[ev.entityId];
        if (e?.side === me && state.time - this.lastOutOfAmmoToast > 4) {
          this.lastOutOfAmmoToast = state.time;
          this.toast(t('hud.outOfAmmo', { name: this.defName(e) }), 'warn');
        }
      } else if (ev.type === 'retreat') {
        const e = state.entities[ev.entityId];
        if (e?.side === me) this.feedback('retreat', t('ev.retreat', { name: this.defName(e), reason: t(`reason.${ev.reason}`) }));
      } else if (ev.type === 'departed' && ev.side === me) {
        const d = defs.units.get(ev.defId);
        this.feedback('departed', t('ev.departed', { name: d ? locName(d) : ev.defId }));
      } else if (ev.type === 'outOfFuel') {
        const e = state.entities[ev.entityId];
        if (e?.side === me) this.feedback('outOfFuel', t('ev.outOfFuel', { name: this.defName(e) }));
      } else if (ev.type === 'ambushSprung' && ev.side === me) {
        this.feedback('ambush', t('ev.ambushSprung'));
      } else if (ev.type === 'embarked') {
        const p = state.embarked?.[ev.entityId] ?? state.entities[ev.entityId], tr = state.entities[ev.transportId];
        if (p?.side === me && tr) this.feedback('embarked', t('ev.embarked', { name: this.defName(p), transport: this.defName(tr) }), false, 2);
      } else if (ev.type === 'disembarked') {
        const tr = state.entities[ev.transportId];
        if (tr?.side === me) this.feedback('disembarked', t('ev.disembarked', { n: ev.unitIds.length, transport: this.defName(tr) }), true);
        if (this.unloadFor === ev.transportId) { this.unloadFor = null; this.cb.selectMany([...ev.unitIds]); }
      } else if (ev.type === 'destroyed' && ev.cause === 'transport') {
        const d = defs.units.get(ev.defId);
        if (ev.side === me) this.feedback('paxLost', t('ev.passengersLost', { name: d ? locName(d) : ev.defId }), false, 2);
      } else if (ev.type === 'destroyed' && ev.cause === 'fuel') {
        const d = defs.units.get(ev.defId);
        const name = d ? locName(d) : ev.defId;
        if (ev.side === me) this.feedback('crash', t('ev.crashOwn', { name }), true);
        else if (this.opts.visibleAt?.(ev.x, ev.y) ?? true) this.feedback('crashEnemy', t('ev.crashEnemy', { name }));
      }
    }
  }

  /** call every frame; cheap unless something changed */
  update(selection: readonly number[]): void {
    const selectedId = selection.length === 1 ? selection[0] : null;
    const { state } = this.sim;
    const side = this.side;
    const ms = side ?? this.opts.moneySide?.() ?? null;
    const m = ms ? money(state.sides[ms].money) : `${money(state.sides.player.money)} : ${money(state.sides.enemy.money)}`;
    if (this.moneyEl.textContent !== m) this.moneyEl.textContent = m;
    this.timeEl.textContent = fmtTime(state.time);
    const speed = this.cb.getSpeed();
    for (const [sp, b] of this.speedBtns) b.classList.toggle('active', sp === speed);

    if (side) {
      const me = state.sides[side];
      // phase 10b rules.roles: 'units' never builds, 'structures' never sends units — their panels are hidden
      const role = this.role();
      this.buildEl.classList.toggle('hidden', role === 'units');
      this.unitsEl.classList.toggle('hidden', role === 'structures');
      if (role !== 'units') this.renderBuild(me);
      if (role !== 'structures') this.renderUnits(me, side, selectedId);
      this.renderResearch(me, side);
      this.renderQueue(me, side);
    }
    this.renderSelection(selection);
    refreshProduction(this.selInfo, this.sim, side);
    if (side) this.checkRepairs(side);
    this.renderOutcome();
  }

  /** rules.roles of the local side (spectator: full) */
  private role(): 'full' | 'structures' | 'units' {
    return this.side ? this.sim.world.rules.roles?.[this.side] ?? 'full' : 'full';
  }

  /**
   * Button action for something that costs money: plain click = do it now (a hint when the money is short),
   * shift-click = put it in the side's queue (waits for money, phase 12).
   */
  private sendCmd(side: Side, cmd: Command, ev: MouseEvent, poor: boolean): void {
    if (ev.shiftKey) this.cb.issue({ type: 'queue', side, cmd });
    else if (poor) this.toast(t('queue.poor'), 'warn');
    else this.cb.issue(cmd);
  }

  /** "120$" or, with rules.production and a produce time, "120$ · 12s" */
  private costLabel(u: UnitDef): string {
    return this.sim.world.rules.production.enabled && u.produceTime > 0 ? `${u.cost}$ · ${u.produceTime}${t('unit.s')}` : `${u.cost}$`;
  }

  private holdBox(): HTMLElement {
    const box = check(t('hud.holdAtExit'), this.holdAtExit, (on) => { this.holdAtExit = on; });
    box.title = t('hud.holdAtExitTip');
    return box;
  }

  private helpBtn(defId: string): HTMLButtonElement {
    return btn('?', () => this.cb.openHelp(defId), { class: 'small ghost help-q', title: t('hud.helpTip') });
  }

  // ---------------------------------------------------------------- build menu

  private renderBuild(me: SideState): void {
    const { world, defs } = this.sim;
    const list = buildableDefs(world, defs, me);
    const cur = this.cb.getBuild();
    const pq = planQuota(statCtx(this.sim), this.side);
    const key = (pq ? `${pq.n}/${pq.max}` : '') + cur + (this.cb.getBuildQueue() ? 'q' : '') + '|' + list.map((d) => `${d.id}:${me.money >= d.cost ? 1 : 0}`).join(',');
    if (key === this.keys.build) return;
    this.keys.build = key;
    const grid = h('div', { class: 'build-grid' });
    const tgrid = h('div', { class: 'build-grid' }); // 16b: terrain works
    list.forEach((d, i) => {
      const isTower = defs.towers.has(d.id);
      const sz = structureSize(defs, d.id);
      const name = locName(d);
      const weapons = d.weapons.map((w) => { const wd = defs.weapons.get(w); return wd ? locName(wd) : w; });
      const tip = [
        `${name} — ${d.cost}$`,
        `${t('help.hp')} ${d.hp}`,
        weapons.length ? `${t('help.weapons')}: ${weapons.join(', ')}` : '',
        d.ammoCapacity ? `${t('help.ammo')}: ${d.infiniteAmmo || world.rules.infiniteAmmo ? t('help.infinite') : d.ammoCapacity}` : '',
        isTerrainWork(d) ? terrainWorkTip(defs, d) : '',
        i < 9 ? t('hud.hotkey', { n: i + 1 }) : '',
        t('queue.shiftTip'),
      ].filter(Boolean).join('\n');
      const poor = me.money < d.cost;
      const b = btn('', (ev) => {
        const next = cur === d.id ? null : d.id;
        if (ev.shiftKey) this.cb.setBuild(next, true);
        else if (poor) this.toast(t('queue.poor'), 'warn');
        else this.cb.setBuild(next);
      }, {
        class: `build-btn${cur === d.id ? ' active' : ''}${poor ? ' poor' : ''}`,
        title: tip,
      });
      b.append(
        h('span', { class: 'swatch', style: `background:${d.color}` }),
        h('span', { class: 'bname', text: name }),
        h('span', { class: 'bcost', text: `${d.cost}$${isTower ? '' : ` · ${sz.w}×${sz.h}`}` }),
      );
      const cell = h('div', { class: 'build-cell' }, b, this.helpBtn(d.id));
      (isTerrainWork(d) ? tgrid : grid).append(cell);
    });
    const q = planQuota(statCtx(this.sim), this.side);
    const head = h('h3', { text: t('hud.build') });
    if (q) head.append(' ', h('span', { class: `tag plan-count${q.n >= q.max ? ' bad' : ''}`, text: t('plan.count', { n: q.n, max: q.max }), title: t('plan.countTip') }));
    const hasTerrain = tgrid.childElementCount > 0;
    this.buildEl.replaceChildren(head,
      grid.childElementCount > 0 || !list.length ? (list.length ? grid : h('div', { class: 'muted', text: t('hud.nothingAvailable') })) : h('span'),
      ...(hasTerrain ? [h('div', { class: 'build-group', text: t('build.groupTerrain') }), tgrid] : []));
  }

  // ---------------------------------------------------------------- allied units, launch buildings, rally point

  private renderUnits(me: SideState, side: Side, selectedId: number | null): void {
    const { world, defs, state } = this.sim;
    const units = world.units.filter((u) => u.behavior !== 'supply');
    const spawns = world.map.spawns.filter((s) => s.side === side);
    if (!spawns.some((s) => s.id === this.spawnChoice)) this.spawnChoice = spawns[0]?.id ?? '';
    const squads = world.rules.squads.enabled;
    let holding = 0;
    if (squads) for (const k in state.entities) { const e = state.entities[k]; if (e.side === side && e.state === 'holding') holding++; }
    const launchers = new Map<string, Entity[]>();
    for (const u of units) if (u.requiresBuilding && !launchers.has(u.requiresBuilding)) launchers.set(u.requiresBuilding, launchBuildings(state.entities, side, u.requiresBuilding));
    const rally = me.rally ?? null;
    const sel = selectedId != null ? state.entities[selectedId] : undefined;
    const key = [
      this.spawnChoice, spawns.length, this.holdAtExit,
      units.map((u) => `${u.id}:${me.money >= u.cost ? 1 : 0}${isDefUnlocked(defs, me, u) ? 'u' : 'l'}`).join(','),
      [...launchers.values()].map((l) => l.length).join(','),
      squads ? `${holding}|${rally ? `${rally.x.toFixed(1)},${rally.y.toFixed(1)}` : '-'}|${this.cb.getRallyPick()}` : '',
      sel && sel.side === side && sel.kind === 'building' ? sel.defId : '',
    ].join('|');
    if (key === this.keys.units) return;
    this.keys.units = key;
    const needsSpawn = units.some((u) => !u.requiresBuilding);
    if (!units.length || (needsSpawn && !spawns.length && !launchers.size)) {
      this.unitsEl.replaceChildren();
      return;
    }
    const children: (Node | null)[] = [h('h3', { text: t('hud.alliedUnits') })];
    if (needsSpawn && spawns.length > 1) {
      const s = h('select');
      for (const sp of spawns) {
        const o = h('option', { text: sp.id });
        o.value = sp.id;
        s.append(o);
      }
      s.value = this.spawnChoice;
      s.addEventListener('change', () => { this.spawnChoice = s.value; });
      s.addEventListener('mousedown', (e) => e.stopPropagation());
      children.push(h('div', { class: 'row' }, h('span', { class: 'muted', text: t('hud.spawnAt') }), s));
    }
    if (units.some((u) => u.behavior !== 'engineer')) children.push(this.holdBox());
    for (const u of units as UnitDef[]) {
      const unlocked = isDefUnlocked(defs, me, u);
      const req = u.requiresBuilding;
      const from = req ? launchers.get(req) ?? [] : [];
      const reqName = req ? (() => { const b = defs.buildings.get(req); return b ? locName(b) : req; })() : '';
      let disabled = !unlocked;
      const poor = me.money < u.cost;
      let why = '';
      if (!unlocked) why = t('hud.lockedTip');
      else if (req && !from.length) { disabled = true; why = t('hud.needsBuilding', { name: reqName }); }
      else if (!req && !spawns.length) { disabled = true; why = t('hud.noSpawn'); }
      const send = (ev: MouseEvent) => {
        const hold = this.holdAtExit && u.behavior !== 'supply' && u.behavior !== 'engineer' ? { hold: true } : {};
        if (req) {
          const cur = selectedId != null ? state.entities[selectedId] : undefined;
          const list = launchBuildings(this.sim.state.entities, side, req);
          const fromId = cur && list.some((b) => b.id === cur.id) ? cur.id : list[0]?.id;
          this.sendCmd(side, { type: 'spawnUnit', side, unitId: u.id, fromId, ...hold }, ev, poor);
        } else {
          this.sendCmd(side, { type: 'spawnUnit', side, unitId: u.id, spawnId: this.spawnChoice, ...hold }, ev, poor);
        }
      };
      const name = locName(u);
      children.push(h('div', { class: `row${unlocked ? '' : ' locked'}` },
        h('span', { class: 'swatch round', style: `background:${u.color}` }),
        h('span', { class: 'grow', text: (unlocked ? '' : '🔒 ') + name, title: [name, req ? t('hud.launchFrom', { name: reqName }) : '', why].filter(Boolean).join('\n') }),
        this.helpBtn(u.id),
        btn(this.costLabel(u), send, { disabled, class: `small${poor ? ' poor' : ''}`, title: [why || (req ? t('hud.launchFrom', { name: reqName }) : ''), t('queue.shiftTip')].filter(Boolean).join('\n') }),
      ));
    }
    if (squads) {
      const pick = this.cb.getRallyPick();
      children.push(h('h3', { text: t('hud.squad') }));
      children.push(h('div', { class: 'row' },
        btn(pick ? t('hud.rallyPicking') : rally ? t('hud.rallyMove') : t('hud.rallySet'), () => this.cb.setRallyPick(!pick), { class: `small${pick ? ' active' : ''}`, title: t('hud.rallyTip') }),
        rally && btn(t('hud.rallyClear'), () => { this.cb.setRallyPick(false); this.cb.issue({ type: 'setRally', side, point: null }); }, { class: 'small ghost' }),
      ));
      children.push(h('div', { class: 'row' },
        h('span', { class: 'grow muted small-text', text: t('hud.holding', { n: holding, max: world.rules.squads.maxHolding }) }),
        btn(t('hud.attack'), () => this.cb.issue({ type: 'releaseSquad', side }), { class: 'small danger', disabled: holding === 0, title: t('hud.attackTip') }),
      ));
    }
    this.unitsEl.replaceChildren(...children.filter((c): c is Node => c !== null));
  }

  /** 20b: aboard n/cap, passenger list, disembark button, manual-control note */
  private transportPanel(e: Entity): Node[] {
    const { defs, state } = this.sim;
    const info = seatInfo(defs, state, e);
    const out: Node[] = [h('h4', { text: t('tr20.title') })];
    out.push(h('div', { class: 'row wrap' },
      h('span', { class: 'tag', text: t('tr20.aboard', { n: info.seated, cap: info.cap }) }),
      info.walking > 0 && h('span', { class: 'muted small-text', text: t('tr20.walking', { n: info.walking }) }) || null,
      btn(t('tr20.disembark'), () => this.disembark(e.id), { class: 'small', disabled: info.seated === 0, title: t('tr20.disembarkTip') })));
    const pax = passengerCounts(state, e);
    out.push(h('div', { class: 'muted small-text', text: pax.length ? pax.map((p) => { const d = defs.units.get(p.defId); return `${d ? locName(d) : p.defId} ×${p.n}`; }).join(', ') : t('tr20.empty') }));
    if (e.carrying !== undefined) out.push(h('div', { class: 'muted small-text', text: t('tr20.manual') }));
    return out;
  }

  /** 20b: disembark a transport; if it is selected, the unloaded units become the selection */
  disembark(id: number): void {
    const side = this.side;
    if (!side) return;
    const e = this.sim.state.entities[id];
    this.unloadFor = e && this.cb.getSelection().includes(id) ? id : null;
    this.cb.issue({ type: 'disembark', side, transportId: id });
  }

  private boardButton(): Node {
    return h('div', { class: 'row wrap' }, btn(t('tr20.board'), () => this.boardNearest(), { class: 'small', title: t('tr20.boardTip') }));
  }

  /** 20b: selected foot units walk to the nearest own transport with a free seat */
  boardNearest(): void {
    const side = this.side;
    if (!side) return;
    const { defs, state } = this.sim;
    const ids = boardableIds(defs, state, side, this.cb.getSelection());
    const tr = nearestTransport(defs, state, side, ids);
    if (!tr) { this.toast(t('tr20.noTransport'), 'warn'); return; }
    this.cb.issue({ type: 'embark', side, unitIds: ids, transportId: tr.id });
  }

  // ---------------------------------------------------------------- research

  private renderResearch(me: SideState, side: Side): void {
    const { world, defs } = this.sim;
    const globals = world.upgrades.filter((u) => u.scope === 'global');
    const noLab = needsLab(this.sim.state, defs, world.buildings, side);
    const status = (u: UpgradeDef) => {
      if (me.researched.includes(u.id)) return 'done';
      const r = me.researching.find((r) => r.upgradeId === u.id);
      if (r) return `prog:${Math.ceil(r.remaining * 4)}`;
      if (!u.requires.every((q) => me.researched.includes(q))) return 'req';
      if (noLab) return 'nolab'; // phase 12e: research needs a completed lab (core: 'requires a lab')
      return me.money >= u.cost ? 'ok' : 'poor';
    };
    const key = globals.map((u) => `${u.id}:${status(u)}`).join(',');
    if (key === this.keys.research) return;
    this.keys.research = key;
    if (!globals.length) {
      this.researchEl.replaceChildren();
      return;
    }
    const upName = (id: string) => { const u = defs.upgrades.get(id); return u ? locName(u) : id; };
    const rows = globals.map((u) => {
      const st = status(u);
      const unlocks = u.effects.flatMap((f) => {
        if (f.type !== 'unlock') return [];
        const d = defs.towers.get(f.defId) ?? defs.units.get(f.defId) ?? defs.buildings.get(f.defId);
        return [d ? locName(d) : f.defId];
      });
      const reqAll = u.requires.length ? t('hud.requires', { list: u.requires.map(upName).join(', ') }) : '';
      const tip = [locDesc(u), artilleryEffectNote(u), reqAll, unlocks.length ? t('hud.unlocks', { list: unlocks.join(', ') }) : ''].filter(Boolean).join('\n');
      const row = h('div', { class: `research ${st.startsWith('prog') ? 'prog' : st}`, title: tip });
      const head = h('div', { class: 'row' }, h('span', { class: 'grow', text: locName(u) }));
      if (st === 'done') head.append(h('span', { class: 'tag good', text: '✓' }));
      else if (st.startsWith('prog')) {
        const r = me.researching.find((r) => r.upgradeId === u.id)!;
        head.append(h('span', { class: 'tag', text: `${Math.ceil(r.remaining)}${t('unit.s')}` }));
        row.append(head, bar(u.researchTime > 0 ? 1 - r.remaining / u.researchTime : 1, '#6fb3ff'));
        return row;
      } else {
        head.append(btn(`${u.cost}$`, (ev) => this.sendCmd(side, { type: 'research', side, upgradeId: u.id }, ev, st === 'poor'), {
          disabled: st !== 'ok' && st !== 'poor', class: `small${st === 'poor' ? ' poor' : ''}`,
          title: st === 'nolab' ? t('research.needsLab') : st === 'req' ? t('req17.missing', { list: missingRequires(u, me.researched).map(upName).join(', ') }) : t('queue.shiftTip'),
        }));
      }
      row.append(head);
      if (st === 'nolab') row.append(h('div', { class: 'warn-text small-text', text: t('research.needsLab') }));
      if (st === 'req') {
        const missing = u.requires.filter((q) => !me.researched.includes(q)).map(upName);
        row.append(h('div', { class: 'muted small-text', text: t('hud.requires', { list: missing.join(', ') }) }));
      }
      return row;
    });
    this.researchEl.replaceChildren(h('h3', { text: t('hud.research') }), ...rows);
  }

  // ---------------------------------------------------------------- selection

  private hideSelection(): void {
    if (this.keys.sel === '' && this.keys.ctrl === '') return;
    this.keys.sel = '';
    this.keys.ctrl = '';
    this.selEl.classList.add('hidden');
    this.selInfo.replaceChildren();
    this.selCtrl.replaceChildren();
  }

  private renderSelection(ids: readonly number[]): void {
    const { state } = this.sim;
    const live = ids.filter((id) => !!state.entities[id]);
    const selKey = live.join(',');
    if (selKey !== this.lastSelKey) {
      // a new selection starts with the ambush editor closed
      // (a unit of the group dying keeps it open)
      const prev = new Set(this.lastSelKey.split(','));
      if (!live.some((id) => prev.has(String(id)))) this.draft.open = false;
      this.lastSelKey = selKey;
    }
    if (!live.length) { this.hideSelection(); return; }
    if (live.length > 1) {
      this.selEl.classList.remove('hidden');
      const infoKey = `g|${groupInfoKey(this.sim, live)}`;
      if (infoKey !== this.keys.sel) {
        this.keys.sel = infoKey;
        this.selInfo.replaceChildren(...groupInfo(this.ordersUi, live, () => this.cb.select(null)));
      }
      const foot = this.role() === 'structures' ? 0 : boardableIds(this.sim.defs, state, this.side, live).length;
      const ctrlKey = `g|${ordersKey(this.ordersUi, live)}|${foot}|${supplySig(state, live)}`;
      if (ctrlKey !== this.keys.ctrl) {
        this.keys.ctrl = ctrlKey;
        this.selCtrl.replaceChildren(...(this.role() === 'structures' ? [] : ordersPanel(this.ordersUi, live)), ...(foot ? [this.boardButton()] : []), ...this.supplyControls(live));
      }
      return;
    }
    this.renderSingle(state.entities[live[0]]);
  }

  /** 22b: toggles per stockable ammo type (fuel included), Auto, and the stored amounts. */
  private stockTypesPanel(e: Entity): Node[] {
    const { defs } = this.sim;
    const ctx = statCtx(this.sim);
    const name = (id: string) => { const d = defs.ammoTypes.get(id); return d ? locName(d) : id; };
    const opts = sortOptions(stockableTypes(ctx, e), name);
    if (!opts.length) return [h('h4', { text: t('stk22.title'), title: t('stk22.tip') }), h('div', { class: 'muted small-text', text: t('stk22.none') })];
    const sel = selectedStockTypes(e, opts);
    const set = (types: string[] | null) => this.cb.issue({ type: 'setStockTypes', side: e.side, entityId: e.id, types });
    const row = h('div', { class: 'row wrap seg', title: t('stk22.tip') },
      btn(t('stk22.auto'), () => set(null), { class: `small ghost${sel.length ? '' : ' active'}`, title: t('stk22.autoTip') }));
    for (const id of opts) {
      row.append(btn(`${name(id)} ${Math.floor(e.ammo[id] ?? 0)}`, () => set(toggleStockType(sel, id)), { class: `small${sel.includes(id) ? ' active' : ''}`, title: name(id) }));
    }
    return [h('h4', { text: t('stk22.title'), title: t('stk22.tip') }),
      h('div', { class: 'muted small-text', text: sel.length ? t('stk22.cur', { list: sel.map(name).join(', ') }) : t('stk22.curAuto') }), row];
  }

  /** 23b: attach / detach trucks, supply link of a storage, priority toggle. `ids` = selected entities (own, live). */
  private supplyControls(ids: readonly number[]): Node[] {
    const { defs, state, world } = this.sim;
    const side = this.side;
    if (side === null) return [];
    const f = supplyFlags(world.rules.logistics);
    const out: Node[] = [];
    if (f.attachments) {
      const sp = attachSplit(defs, state, side, ids);
      const attached = attachedAmong(state, side, ids);
      if (ids.length === 1 && attached.length) {
        out.push(h('div', { class: 'muted small-text', text: t('att23.truck', { n: state.entities[attached[0]].attachedTo!.length }) }));
      }
      const cnt = supplyTruckCount(state, side, sp.units);
      if (sp.units.length && cnt > 0) out.push(h('div', { class: 'muted small-text', text: t('att23.group', { n: cnt }) }));
      const row = h('div', { class: 'row wrap' });
      if (sp.trucks.length && sp.units.length) {
        row.append(btn(t('att23.btn'), () => this.cb.issue({ type: 'attachTrucks', side, truckIds: sp.trucks, unitIds: sp.units }), { class: 'small', title: t('att23.tip') }));
      }
      if (attached.length) {
        row.append(btn(t('att23.detach'), () => this.cb.issue({ type: 'attachTrucks', side, truckIds: attached, unitIds: null }), { class: 'small ghost', title: t('att23.detachTip') }));
      }
      if (row.childNodes.length) out.push(row);
    }
    if (f.supplyLinks && ids.length === 1) {
      const e = state.entities[ids[0]];
      const bd = e?.kind === 'building' ? defs.buildings.get(e.defId) : undefined;
      if (e && bd && canFeed(bd) && e.buildRemaining <= 0 && !e.planned) {
        const picking = this.cb.getLinkPick() === e.id;
        const row = h('div', { class: 'row wrap' },
          btn(picking ? t('lnk23.pick') : t('lnk23.btn'), () => this.cb.setLinkPick(picking ? null : e.id), { class: `small${picking ? ' active' : ''}`, title: t('lnk23.tip') }));
        if (e.supplyLink !== undefined) row.append(btn(t('lnk23.unlink'), () => this.cb.issue({ type: 'setSupplyLink', side, fromId: e.id, toId: null }), { class: 'small ghost', title: t('lnk23.unlinkTip') }));
        out.push(row);
        if (picking) out.push(h('div', { class: 'muted small-text', text: t('lnk23.hint') }));
      }
      if (e) {
        const li = linkInfo(state, e);
        const nm = (id: number) => { const x = state.entities[id]; const d = x ? defOf(defs, x) : undefined; return d ? locName(d) : String(id); };
        if (li.feeds !== null) out.push(h('div', { class: 'muted small-text', text: t('lnk23.feeds', { name: nm(li.feeds), id: li.feeds }) }));
        if (li.fedBy.length) out.push(h('div', { class: 'muted small-text', text: t('lnk23.fedBy', { list: li.fedBy.map((id) => `${nm(id)} #${id}`).join(', ') }) }));
      }
    }
    if (f.priorities) {
      const pids = prioritizable(defs, state, side, ids);
      if (pids.length) {
        const cur = groupPriority(state, pids);
        const row = h('div', { class: 'row wrap seg', title: t('pri23.tip') });
        for (const p of PRIORITIES) {
          row.append(btn(t(`pri23.${p}`), () => this.cb.issue({ type: 'setSupplyPriority', side, entityIds: pids, priority: p as Priority }), { class: `small${cur === p ? ' active' : ''}` }));
        }
        out.push(h('h4', { text: t('pri23.title') + (cur === 'mixed' ? ` (${t('pri23.mixed')})` : ''), title: t('pri23.tip') }), row);
      }
    }
    return out;
  }

  private renderSingle(e: Entity): void {
    const { defs, state, world } = this.sim;
    const def = defOf(defs, e);
    if (!def) return;
    const ammoKey = Object.entries(e.ammo).map(([k, v]) => `${k}${Math.floor(v)}`).join('');
    const key = [
      e.id, Math.ceil(e.hp), ammoKey, e.buildRemaining > 0 ? Math.ceil(e.buildRemaining * 4) : 0, e.state, e.producing,
      e.upgrades.join('+'),
      e.weapons.map((w) => `${Math.round(w.angle / 5)}:${w.targetId}`).join(','), e.trucks?.length,
      e.fuel !== undefined ? Math.floor(e.fuel) : '', e.retreatReason, e.rearmAtId, e.carrying ? e.carrying.join('+') : '-',
      e.kind === 'unit' ? orderSig(e) : structureInfoKey(this.sim, e),
    ].join('|');
    this.selEl.classList.remove('hidden');
    this.renderSingleCtrl(e);
    if (key === this.keys.sel) return;
    this.keys.sel = key;

    const maxHp = Math.max(def.hp, e.hp);
    const bDef = e.kind === 'building' ? def as BuildingDef : undefined;
    const uDef = e.kind === 'unit' ? def as UnitDef : undefined;
    const children: Node[] = [];
    children.push(h('div', { class: 'row' },
      h('span', { class: `side-dot ${e.side}` }),
      h('strong', { class: 'grow', text: locName(def) }),
      h('span', { class: 'muted', text: `#${e.id}` }),
      this.helpBtn(e.defId),
      btn('×', () => this.cb.select(null), { class: 'small ghost' }),
    ));
    const meta: string[] = [t(`help.kind.${e.kind}`)];
    if (uDef) meta.push(t(`help.move.${uDef.movement}`), tOr(`behavior.${uDef.behavior}`, uDef.behavior));
    if (bDef) meta.push(tOr(`kind.${bDef.kind}`, bDef.kind));
    if (e.planned) meta.push(t('plan.tag'));
    else if (e.buildRemaining > 0) meta.push(t('hud.constructing', { s: Math.ceil(e.buildRemaining) }));
    children.push(h('div', { class: 'muted small-text', text: meta.join(' · ') }));
    if (e.state && uDef) {
      const st = stateLabel(e);
      const base = e.rearmAtId != null ? state.entities[e.rearmAtId] : undefined;
      const where = base && (e.state === 'retreating' || e.state === 'rearming') ? ` → ${this.defName(base)} #${base.id}` : '';
      const cls = e.state === 'retreating' || e.state === 'rearming' ? 'tag warn' : e.state === 'holding' ? 'tag good' : 'tag';
      const po = pendingOrder(e);
      let then = '';
      if (po) {
        const tg = po.targetId !== undefined ? state.entities[po.targetId] : undefined;
        then = ' · ' + t('rearm22.then', { order: t(`rearm22.${po.kind}`, { at: po.at ?? '', name: tg ? `${this.defName(tg)} #${tg.id}` : `#${po.targetId}` }) });
      }
      children.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: t('hud.state') }), h('span', { class: cls, text: st + where + then })));
    }
    if (e.kind === 'unit') children.push(...unitOrderInfo(this.sim, e));
    else { children.push(...structureInfo(this.sim, e)); children.push(...productionList(this.ordersUi, e)); }

    if (!e.planned) children.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: 'HP' }), bar(e.hp / maxHp, e.hp / maxHp > 0.3 ? '#5fd35f' : '#e5533d', 'grow'), h('span', { class: 'num', text: `${Math.ceil(e.hp)}/${maxHp}` })));

    // fuel
    if (uDef && e.fuel !== undefined && uDef.fuel > 0) {
      const k = e.fuel / uDef.fuel;
      children.push(h('div', { class: 'row' },
        h('span', { class: 'lbl', text: t('help.fuel') }),
        bar(k, k < 0.15 ? '#ff3b30' : k <= uDef.retreatFuel ? '#e6a23c' : '#4fd0e0', `grow${k < 0.15 ? ' blink' : ''}`),
        h('span', { class: 'num', text: `${Math.floor(e.fuel)}/${uDef.fuel}` })));
    }

    // ammo / storage
    const isStore = !!bDef && bDef.storage > 0;
    const cap = isStore ? bDef!.storage : def.ammoCapacity;
    // phase 10b: rules.infiniteAmmo — every armed entity has infinite ammo (stores still show their stock)
    const infinite = def.infiniteAmmo || (world.rules.infiniteAmmo && (def.weapons?.length ?? 0) > 0);
    if (e.planned) { /* 14d: a plan has no ammo / weapons yet */ }
    else if (infinite) children.push(h('div', { class: 'muted small-text', text: `${t('help.ammo')}: ${t('help.infinite')}` }));
    else if (cap > 0 || totalAmmo(e) > 0) {
      const tot = totalAmmo(e);
      const k = cap > 0 ? tot / cap : 0;
      const low = !isStore && k < world.rules.resupplyThreshold;
      children.push(h('div', { class: 'row' },
        h('span', { class: 'lbl', text: isStore ? t('hud.stock') : t('help.ammo') }),
        bar(k, k < 0.2 && !isStore ? '#ff3b30' : low ? '#e6a23c' : '#e8d27a', `grow${k < 0.2 && !isStore ? ' blink' : ''}`),
        h('span', { class: 'num', text: `${Math.floor(tot)}/${cap}` })));
      const types = Object.entries(e.ammo).filter(([, v]) => v > 0);
      if (types.length) {
        const list = h('div', { class: 'ammo-list' });
        for (const [tid, v] of types) {
          const a = defs.ammoTypes.get(tid);
          list.append(h('span', { class: 'chip' }, h('span', { class: 'swatch round', style: `background:${a?.color ?? '#fc0'}` }), `${a ? locName(a) : tid}: ${Math.floor(v)}`));
        }
        children.push(list);
      }
    }

    // weapons
    if (e.weapons.length && !e.planned) {
      const wl = h('div', { class: 'weapons' });
      for (const ws of e.weapons) {
        const wd = defs.weapons.get(ws.weaponId);
        const tgt = ws.targetId != null ? state.entities[ws.targetId] : undefined;
        const tip = wd ? [
          `${t('help.range')}: ${wd.minRange ? wd.minRange + '–' : ''}${wd.range}`,
          `${t('help.reload')}: ${wd.reloadTime} ${t('unit.s')}`,
          `${t('help.accuracy')}: ${Math.round(wd.accuracy * 100)}%`,
          `${t('help.ammo')}: ${wd.ammoTypes.map((a) => { const ad = defs.ammoTypes.get(a); return ad ? locName(ad) : a; }).join(', ')}`,
          t('help.targets', { what: wd.targets.map((l) => t(`help.layer.${l}`)).join(', ') }),
        ].join('\n') : '';
        wl.append(h('div', { class: 'row small-text', title: tip },
          h('span', { class: 'grow', text: `⌖ ${wd ? locName(wd) : ws.weaponId}` }),
          h('span', { class: 'muted', text: t('hud.turret', { deg: Math.round(((ws.angle % 360) + 360) % 360) }) }),
          h('span', { class: tgt ? 'tag warn' : 'tag', text: tgt ? `→ ${this.defName(tgt)}` : t('hud.idle') })));
      }
      children.push(wl);
    }

    if (bDef?.kind === 'factory') {
      children.push(h('div', { class: 'muted small-text', text: t('hud.factoryInfo', { rate: bDef.productionRate, n: e.trucks?.length ?? 0, max: bDef.truckCount + (e.extraTrucks ?? 0) }) }));
    }
    this.selInfo.replaceChildren(...children);
  }

  /** Controls of the single selection: production, guards, launch, upgrades, sell, unit orders. */
  private renderSingleCtrl(e: Entity): void {
    const { defs, state, world } = this.sim;
    const def = defOf(defs, e)!;
    const side = this.side;
    const me = state.sides[side ?? e.side];
    const own = side !== null && e.side === side;
    const bDef = e.kind === 'building' ? def as BuildingDef : undefined;
    const ups = 'upgrades' in def ? (def as TowerDef | BuildingDef).upgrades : [];
    const costs = [...ups.map((u) => defs.upgrades.get(u)?.cost ?? 0), ...world.units.map((u) => u.cost)];
    const key = [
      e.upgrading ? `${e.upgrading.upgradeId}:${Math.ceil(e.upgrading.remaining)}:${e.upgrading.materialsNeeded}` : '', e.extraTrucks ?? 0, bDef?.maxExtraTrucks ? trucksOwned(state, e.id) : '',
      e.stockTarget ?? '', e.stockTypes?.join('+') ?? '', bDef?.kind === 'depot' ? Math.floor(Object.values(e.ammo).reduce((a, b) => a + b, 0) / 10) : '',
      e.carrying ? e.carrying.length : '-', e.kind === 'unit' && own ? seatInfo(defs, state, e).walking : '',
      e.id, own, e.upgrades.join('+'), e.buildRemaining > 0, !!e.planned, costs.filter((c) => me.money >= c).length, me.researched.length, this.holdAtExit,
      e.kind === 'unit' ? ordersKey(this.ordersUi, [e.id]) : structureCtrlKey(this.ordersUi, e),
      e.kind === 'tower' ? artilleryKey(this.ordersUi, artilleryOf(statCtx(this.sim), side, [e.id])) : '',
      e.rallyPoint ? `${e.rallyPoint.x.toFixed(1)},${e.rallyPoint.y.toFixed(1)}` : '-', this.cb.getBuildingRallyPick(),
      this.cb.getLinkPick() === e.id, supplySig(state, [e.id]),
      own && formationsOn(world.rules) ? `J${e.joinFormation ?? ''}:${formationsOf(state, side).map((f) => `${f.id}${f.name}`).join(',')}` : '',
    ].join('|');
    if (key === this.keys.ctrl) return;
    this.keys.ctrl = key;
    const children: Node[] = [];
    const sendsUnits = this.role() !== 'structures'; // phase 10b: no orders / launch / guard requests for role structures
    if (own && sendsUnits && e.kind === 'unit') children.push(...ordersPanel(this.ordersUi, [e.id]));
    if (own && sendsUnits && boardableIds(defs, state, side, [e.id]).length) children.push(this.boardButton());
    if (own && sendsUnits && isOwnTransport(defs, e, side)) children.push(...this.transportPanel(e));
    if (own && e.kind === 'tower') children.push(...artilleryControl(this.ordersUi, artilleryOf(statCtx(this.sim), side, [e.id])));
    if (own && bDef?.kind === 'factory') children.push(...productionControl(this.ordersUi, e));
    if (own && side && sendsUnits && hasBuildingRally(defs, e, side)) {
      const pick = this.cb.getBuildingRallyPick();
      const r = e.rallyPoint;
      children.push(h('h4', { text: t('hud.rallyBuilding') }), h('div', { class: 'row wrap' },
        btn(pick ? t('hud.rallyPicking') : r ? t('hud.rallyBuildingMove') : t('hud.rallyBuilding'), () => this.cb.setBuildingRallyPick(!pick), { class: `small${pick ? ' active' : ''}`, title: t('hud.rallyBuildingTip') }),
        r && btn(t('hud.rallyBuildingClear'), () => { this.cb.setBuildingRallyPick(false); this.cb.issue({ type: 'setBuildingRally', side, entityId: e.id, point: null }); }, { class: 'small ghost' }),
        h('span', { class: 'muted small-text', text: r ? t('hud.rallyBuildingSet', { x: Math.round(r.x), y: Math.round(r.y) }) : t('hud.rallyBuildingNone') })));
      if (pick) children.push(h('div', { class: 'pick-hint small-text', text: t('hud.rallyBuildingPick') }));
      if (formationsOn(world.rules)) children.push(joinFormationControl(side, e, formationsOf(state, side), (c) => this.cb.issue(c)));
    }
    // launch units from this building
    if (own && sendsUnits && bDef && e.buildRemaining <= 0) {
      const launch = world.units.filter((u) => u.requiresBuilding === bDef.id);
      if (launch.length) {
        const row = h('div', { class: 'upgrades' });
        for (const u of launch) {
          const unlocked = isDefUnlocked(defs, me, u);
          const poor = me.money < u.cost;
          const hold = this.holdAtExit ? { hold: true } : {};
          row.append(btn(`${unlocked ? '' : '🔒 '}${locName(u)} · ${this.costLabel(u)}`, (ev) => this.sendCmd(e.side, { type: 'spawnUnit', side: e.side, unitId: u.id, fromId: e.id, ...hold }, ev, poor), {
            class: `small${poor ? ' poor' : ''}`, disabled: !unlocked, title: unlocked ? t('queue.shiftTip') : t('hud.lockedTip'),
          }));
        }
        children.push(h('h4', { text: t('hud.launch') }), this.holdBox(), row);
      }
    }

    // 14d: buy a supply truck at a finished factory (spawnUnit fromId factory)
    if (own && sendsUnits && bDef?.kind === 'factory' && e.buildRemaining <= 0 && !e.planned) {
      const trucks = truckUnits(world.units);
      if (trucks.length) {
        const row = h('div', { class: 'upgrades' });
        for (const u of trucks) {
          const unlocked = isDefUnlocked(defs, me, u);
          const poor = me.money < u.cost;
          row.append(btn(`${unlocked ? '' : '🔒 '}${locName(u)} · ${this.costLabel(u)}`, (ev) => this.sendCmd(e.side, { type: 'spawnUnit', side: e.side, unitId: u.id, fromId: e.id }, ev, poor), {
            class: `small${poor ? ' poor' : ''}`, disabled: !unlocked, title: unlocked ? `${t('truck.buyTip')}${u.bulkOnly ? `\n${t('hv23.tip', { cargo: u.cargo })}` : ''}\n${t('queue.shiftTip')}` : t('hud.lockedTip'),
          }));
        }
        children.push(h('h4', { text: t('truck.title', { n: e.trucks?.length ?? 0, max: bDef.truckCount + (e.extraTrucks ?? 0) }) }), row);
      }
    }

    // phase 17: buy an extra truck (addTruck) + trucks owned
    if (own && sendsUnits && bDef) {
      const tu = bDef.truckUnit ? defs.units.get(bDef.truckUnit) : undefined;
      const et = extraTrucks(bDef, e, tu);
      if (et.show) {
        const poor = me.money < et.cost;
        children.push(h('div', { class: 'row wrap' },
          btn(t('truck17.buy', { cost: et.cost }), (ev) => this.sendCmd(e.side, { type: 'addTruck', side: e.side, entityId: e.id }, ev, poor), {
            class: `small${poor ? ' poor' : ''}`, disabled: et.full,
            title: et.full ? t('truck17.full') : `${t('truck17.tip', { s: bDef.truckRebuildTime, n: et.extra, max: et.max })}\n${t('queue.shiftTip')}`,
          }),
          h('span', { class: 'tag', text: t('truck17.extra', { n: et.extra, max: et.max }) }),
          h('span', { class: 'muted small-text', text: t('truck17.owned', { n: trucksOwned(state, e.id), max: et.target }) })));
      }
    }
    // phase 17: depot stock target
    if (own && sendsUnits && bDef?.kind === 'depot' && bDef.storage > 0 && e.buildRemaining <= 0 && !e.planned) {
      const cur = stockTargetOf(e);
      const have = Math.floor(Object.values(e.ammo).reduce((a, b) => a + b, 0));
      const cap = Math.floor(entityStat(statCtx(this.sim), e, 'storage'));
      const row = h('div', { class: 'row wrap', title: t('stock17.tip') });
      for (const f of STOCK_PRESETS) {
        row.append(btn(`${stockPct(f)}%`, () => this.cb.issue({ type: 'setStockTarget', side: e.side, entityId: e.id, fraction: f }), {
          class: `small${e.stockTarget === f ? ' active' : ''}`, title: t('stock17.tip'),
        }));
      }
      row.append(btn(t('stock17.default', { pct: stockPct(1) }), () => this.cb.issue({ type: 'setStockTarget', side: e.side, entityId: e.id, fraction: null }), {
        class: `small ghost${e.stockTarget === undefined ? ' active' : ''}`, title: t('stock17.tip'),
      }));
      children.push(h('h4', { text: t('stock17.title', { pct: stockPct(cur) }), title: t('stock17.tip') }),
        h('div', { class: 'muted small-text', text: `${t('stock17.cur', { have, cap })} · ${cap > 0 ? stockPct(have / cap) : 0}%` }), row);
    }

    // 22b: stored ammo types of depots / airfields (also plans and sites)
    if (own && sendsUnits && (bDef?.kind === 'depot' || bDef?.kind === 'airfield') && bDef.storage > 0) children.push(...this.stockTypesPanel(e));

    // 23b: attach / supply link / priority
    if (own) children.push(...this.supplyControls([e.id]));

    // local upgrades
    if (own && ups.length && e.kind !== 'unit' && !e.planned) {
      const ul = h('div', { class: 'upgrades' });
      const running = e.upgrading;
      for (const uid of ups) {
        const u = defs.upgrades.get(uid);
        if (!u) continue;
        const has = e.upgrades.includes(uid);
        const miss = missingRequires(u, me.researched, e.upgrades);
        const reqOk = miss.length === 0;
        const poor = me.money < u.cost;
        const f = upgradeFacts(u);
        const isRunning = running?.upgradeId === uid;
        const extra = [
          f.time > 0 ? t('up17.time', { s: f.time }) : '', f.materials > 0 ? t('up17.materials', { n: f.materials }) : '',
          running && !isRunning && !has ? t('up17.busy') : '',
        ].filter(Boolean);
        const label = has ? `✓ ${locName(u)}` : `${locName(u)} · ${u.cost}$${f.time > 0 ? ` · ${f.time}${t('unit.s')}` : ''}${f.materials > 0 ? ` · ▤${f.materials}` : ''}`;
        ul.append(btn(isRunning ? `⏳ ${locName(u)}` : label, (ev) => this.sendCmd(e.side, { type: 'upgradeEntity', side: e.side, entityId: e.id, upgradeId: uid }, ev, poor), {
          class: `small${has ? ' owned' : ''}${poor && !has ? ' poor' : ''}`,
          disabled: has || !reqOk || e.buildRemaining > 0 || !!running,
          title: [locDesc(u), artilleryEffectNote(u), ...extra, reqOk ? '' : t('req17.missing', { list: miss.map((q) => { const r = defs.upgrades.get(q); return r ? locName(r) : q; }).join(', ') })].filter(Boolean).join('\n'),
        }));
      }
      if (running) {
        const ru = defs.upgrades.get(running.upgradeId);
        children.push(h('div', { class: 'row small-text', title: t('up17.cancelHint') },
          h('span', { class: 'grow', text: t('up17.running', { name: ru ? locName(ru) : running.upgradeId }) }),
          h('span', { class: 'tag', text: `${Math.ceil(running.remaining)}${t('unit.s')}` })),
          bar(upgradeProgress(ru, running), running.materialsNeeded > 0 ? '#9aa3b2' : '#ffb347'));
        if (running.materialsNeeded > 0) children.push(h('div', { class: 'warn-text small-text', text: t('up17.waitMat', { n: running.materialsNeeded }) }));
      }
      children.push(h('h4', { text: t('hud.upgrades') }), ul);
    }

    if (own && sendsUnits && e.kind !== 'unit' && !e.planned) children.push(...guardControl(this.ordersUi, e));

    if (own && e.kind !== 'unit' && bDef?.kind !== 'hq') {
      const refund = e.planned ? def.cost : Math.floor(def.cost * world.rules.sellRefund);
      children.push(h('div', { class: 'row end' }, btn(e.planned ? t('plan.cancel', { n: refund }) : t('hud.sell', { n: refund }), () => {
        this.cb.issue({ type: 'sell', side: e.side, entityId: e.id });
        this.cb.select(null);
      }, { class: 'small danger' })));
    }
    this.selCtrl.replaceChildren(...children);
  }

  /** Chat line when an own structure's repair newly pauses for lack of money (checked once per game second). */
  private checkRepairs(side: Side): void {
    const { state } = this.sim;
    const sec = Math.floor(state.time);
    if (sec === this.repairCheckAt) return;
    this.repairCheckAt = sec;
    const ctx = statCtx(this.sim);
    const now = new Set<number>();
    let fresh = false;
    for (const k in state.entities) {
      const e = state.entities[k];
      if (e.side !== side || e.kind === 'unit') continue;
      if (repairStatus(ctx, e)?.kind !== 'noMoney') continue;
      now.add(e.id);
      if (!this.repairPaused.has(e.id)) fresh = true;
    }
    this.repairPaused = now;
    if (fresh) this.feedback('repairNoMoney', t('ev.repairNoMoney'), false, REPAIR_FEEDBACK_COOLDOWN);
  }

  // ---------------------------------------------------------------- queue (phase 12)

  /** Strip of the side's queued commands: first one waits for money; click removes an item. */
  private renderQueue(me: SideState, side: Side): void {
    const items = queueItems(this.sim.defs, me.queue);
    const prod = productionEntries(this.sim.state, this.sim.defs, side);
    const waiting = items.length > 0 && me.money < items[0].cost;
    const key = `${items.map((i) => `${i.kind}${i.name}${i.cost}`).join(',')}|${waiting ? Math.ceil(items[0].cost - me.money) : ''}|${prod.map((p) => `${p.item.unitId}${p.active ? Math.floor(p.progress * 10) : 'w'}`).join(',')}`;
    if (key === this.keys.queue) return;
    this.keys.queue = key;
    this.queueEl.classList.toggle('hidden', items.length === 0 && prod.length === 0);
    if (!items.length && !prod.length) { this.queueEl.replaceChildren(); return; }
    // 13e: units being made (already paid, counting down) — blue chips with a progress bar; the queue waits for money — orange
    const prodChips = prod.map((p) => {
      const name = p.unit ? locName(p.unit) : p.item.unitId;
      const b = btn('', () => this.cb.issue({ type: 'cancelProduction', side, index: p.index }), {
        class: `queue-item producing${p.active ? '' : ' inline'}`,
        title: `${t('prod.makingTag')}: ${name} · ${p.active ? t('prod.making') : t('prod.inLine')}\n${t('prod.chipTip')}`,
      });
      b.append(h('span', { class: 'swatch', style: `background:${p.unit?.color ?? '#999'}` }), h('span', { text: name }),
        bar(p.progress, p.active ? '#6fd0ff' : '#4a5566', 'mini'), h('span', { class: 'muted', text: '×' }));
      return b;
    });
    const chips = items.map((it) => {
      const first = it.index === 0;
      const b = btn('', () => this.cb.issue({ type: 'unqueue', side, index: it.index }), {
        class: `queue-item${first && waiting ? ' waiting' : ''}`,
        title: `${t(`queue.kind.${it.kind}`)}: ${it.name} · ${it.cost}$\n${t('queue.removeTip')}`,
      });
      b.append(h('span', { class: 'swatch', style: `background:${it.color}` }), h('span', { text: it.name }), h('span', { class: 'bcost', text: `${it.cost}$` }), h('span', { class: 'muted', text: '×' }));
      return b;
    });
    this.queueEl.replaceChildren(
      ...(prod.length ? [h('span', { class: 'muted small-text', text: t('prod.strip', { n: prod.length }) }), ...prodChips] : []),
      ...(items.length ? [h('span', { class: 'muted small-text', text: t('queue.title', { n: items.length, max: QUEUE_MAX }) })] : []),
      ...chips,
      ...(waiting ? [h('span', { class: 'tag warn', text: t('queue.waiting', { need: Math.ceil(items[0].cost - me.money) }) })] : []),
    );
  }

  private renderOutcome(): void {
    const { state } = this.sim;
    const o = state.outcome;
    const okey = `${o}|${state.endedBy ?? ''}`;
    if (okey === this.keys.outcome) return;
    this.keys.outcome = okey;
    if (o === 'playing') {
      this.banner.classList.add('hidden');
      return;
    }
    // state.outcome is from the player side's point of view; 'draw' (phase 24) has no winner
    const side = this.side;
    const verdict = verdictOf(o, side);
    const winner: Side = o === 'won' ? 'player' : 'enemy';
    const won = verdict === 'win' || (verdict === null);
    const cls = verdict === 'draw' ? 'draw' : won ? 'won' : 'lost';
    let title: string;
    if (verdict === 'draw') title = t(verdictKey('draw', state.endedBy));
    else if (side) title = state.endedBy ? t(verdictKey(verdict ?? 'win', state.endedBy)) : won ? t('hud.victory') : t('hud.defeat');
    else title = t('hud.wins', { side: sideName(winner) });
    const next = side && won ? this.opts.next : undefined;
    this.banner.className = `banner ${cls}`;
    const parts: (HTMLElement | false)[] = [h('div', { class: 'banner-title', text: title })];
    if (state.endedBy) parts.push(h('div', { class: 'end24-note', text: t(state.endedBy === 'time' ? 'end24.time' : 'end24.agreed') }));
    if (showSummary(state)) parts.push(scoreTable(state, this.sim.defs, sideName));
    parts.push(
      h('div', { class: 'row center' },
        next && btn(next.label, () => next.start(), { class: 'primary' }),
        !this.opts.net && btn(t('hud.restart'), () => this.cb.restart()),
        btn(t('hud.mainMenu'), () => this.cb.exit(), { class: 'ghost' })),
    );
    this.banner.replaceChildren(...parts as HTMLElement[]);
  }
}

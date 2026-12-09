/**
 * DOM HUD over the game canvas: top bar, build menu, research, allied units, selection panel, toasts.
 * Panels are rebuilt only when their content key changes, so buttons stay stable under the cursor.
 */
import type { BuildingDef, Side, TowerDef, UnitDef, UpgradeDef, World } from '../core/schema';
import type { Command, DefIndex, GameEvent, SideState } from '../core/types';
import { defOf, totalAmmo } from '../render/renderer';
import type { SimLike } from './sim-factory';
import { ChatPanel } from './chat';

export interface HudCallbacks {
  getBuild(): string | null;
  setBuild(defId: string | null): void;
  select(id: number | null): void;
  getSpeed(): number;
  setSpeed(speed: number): void;
  exit(): void;
  restart(): void;
  openSettings(): void;
  /** sends a command of the local side (to the sim, or to the network buffer) */
  issue(cmd: Command): void;
}

export interface HudOptions {
  /** side controlled from this UI; null = spectator (inspect both sides, no build menu) */
  localSide: Side | null;
  /** network game: no speed control / restart */
  net?: boolean;
  /** show the Settings button (AI settings) */
  settings?: boolean;
}

export const SIDE_NAME: Record<Side, string> = { player: 'Blue', enemy: 'Red' };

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

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; title?: string; style?: string } = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.text !== undefined) el.textContent = props.text;
  if (props.title) el.title = props.title;
  if (props.style) el.setAttribute('style', props.style);
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, opts: { class?: string; disabled?: boolean; title?: string } = {}): HTMLButtonElement {
  const b = h('button', { class: opts.class, text: label, title: opts.title });
  b.disabled = !!opts.disabled;
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function money(n: number): string {
  return `$${Math.floor(n)}`;
}

function bar(k: number, color: string, extraClass = ''): HTMLElement {
  const outer = h('div', { class: `bar ${extraClass}` });
  outer.append(h('div', { class: 'bar-fill', style: `width:${Math.round(Math.max(0, Math.min(1, k)) * 100)}%;background:${color}` }));
  return outer;
}

// ------------------------------------------------------------------ HUD

export class Hud {
  readonly root: HTMLElement;
  private top: HTMLElement;
  private moneyEl: HTMLElement;
  private timeEl: HTMLElement;
  private speedBtns = new Map<number, HTMLButtonElement>();
  private buildEl: HTMLElement;
  private researchEl: HTMLElement;
  private unitsEl: HTMLElement;
  private selEl: HTMLElement;
  private banner: HTMLElement;
  private toasts: HTMLElement;
  /** enemy AI chat (bottom-left, under the selection panel) */
  readonly chat: ChatPanel;
  private keys = { build: '', research: '', units: '', sel: '', outcome: '' };
  private spawnChoice = '';
  private lastOutOfAmmoToast = -999;
  /** local side (null = spectator) */
  private side: Side | null;
  private netEl: HTMLElement;

  constructor(parent: HTMLElement, private sim: SimLike, private cb: HudCallbacks, private opts: HudOptions = { localSide: 'player' }) {
    this.side = opts.localSide;
    this.root = h('div', { class: 'hud' });
    this.moneyEl = h('span', { class: 'money' });
    this.timeEl = h('span', { class: 'time' });
    this.netEl = h('span', { class: 'net-status hidden' });
    const speeds = h('div', { class: `speeds${opts.net ? ' hidden' : ''}` });
    for (const [label, sp] of [['❚❚', 0], ['1×', 1], ['2×', 2], ['4×', 4]] as const) {
      const b = btn(label, () => cb.setSpeed(sp), { title: sp === 0 ? 'Pause (Space)' : `Speed ${sp}×` });
      this.speedBtns.set(sp, b);
      speeds.append(b);
    }
    this.top = h('div', { class: 'topbar panel' },
      h('span', { class: 'world-name', text: sim.world.meta.name }),
      this.side ? h('span', { class: `side-tag ${this.side}`, text: SIDE_NAME[this.side], title: `You play the ${this.side} side` }) : h('span', { class: 'side-tag spectator', text: 'Spectator' }),
      this.moneyEl, this.timeEl, speeds, this.netEl,
      h('div', { class: 'spacer' }),
      opts.settings !== false && btn('Settings', () => cb.openSettings(), { class: 'ghost', title: 'AI and LLM settings' }),
      !opts.net && btn('Restart', () => cb.restart(), { class: 'ghost' }),
      btn('Menu', () => cb.exit(), { class: 'ghost' }),
    );

    this.buildEl = h('div', { class: 'section' });
    this.researchEl = h('div', { class: 'section' });
    this.unitsEl = h('div', { class: 'section' });
    const side = h('div', { class: `sidebar panel${this.side ? '' : ' hidden'}` }, this.buildEl, this.unitsEl, this.researchEl);
    this.selEl = h('div', { class: 'selection panel hidden' });
    this.banner = h('div', { class: 'banner hidden' });
    this.toasts = h('div', { class: 'toasts' });
    const help = h('div', { class: 'help', text: this.side
      ? `LMB select/build · RMB/MMB drag pan · wheel zoom · WASD pan · Esc cancel${opts.net ? '' : ' · Space pause'} · 1-9 build · F fit · H home`
      : 'Spectator · LMB inspect · RMB/MMB drag pan · wheel zoom · WASD pan · Space pause · F fit' });
    const bottomLeft = h('div', { class: 'bottom-left' }, this.selEl);
    this.chat = new ChatPanel(bottomLeft);
    this.chat.setVisible(false);
    this.root.append(this.top, side, bottomLeft, this.banner, this.toasts, help);
    // keep clicks on HUD from reaching the canvas
    for (const el of [this.top, side, this.selEl, this.banner]) el.addEventListener('mousedown', (e) => e.stopPropagation());
    parent.append(this.root);
  }

  destroy(): void {
    this.root.remove();
  }

  toast(msg: string, kind: 'info' | 'warn' | 'good' = 'info'): void {
    const t = h('div', { class: `toast ${kind}`, text: msg });
    this.toasts.append(t);
    while (this.toasts.children.length > 5) this.toasts.firstElementChild?.remove();
    setTimeout(() => t.classList.add('fade'), 2200);
    setTimeout(() => t.remove(), 2800);
  }

  /** Network status in the top bar ('' hides it). */
  setNetStatus(text: string, kind: 'ok' | 'wait' | 'bad' = 'ok', title = ''): void {
    if (this.netEl.textContent !== text) this.netEl.textContent = text;
    const cls = `net-status ${kind}${text ? '' : ' hidden'}`;
    if (this.netEl.className !== cls) this.netEl.className = cls;
    if (this.netEl.title !== title) this.netEl.title = title;
  }

  onEvents(events: GameEvent[]): void {
    const me = this.side;
    if (!me) return;
    for (const ev of events) {
      if (ev.type === 'commandRejected' && ev.command.side === me) this.toast(`Rejected: ${ev.reason}`, 'warn');
      else if (ev.type === 'researched' && ev.side === me)
        this.toast(`Research complete: ${this.sim.defs.upgrades.get(ev.upgradeId)?.name ?? ev.upgradeId}`, 'good');
      else if (ev.type === 'outOfAmmo') {
        const e = this.sim.state.entities[ev.entityId];
        if (e?.side === me && this.sim.state.time - this.lastOutOfAmmoToast > 4) {
          this.lastOutOfAmmoToast = this.sim.state.time;
          this.toast(`${defOf(this.sim.defs, e)?.name ?? 'Tower'} is out of ammo!`, 'warn');
        }
      }
    }
  }

  /** call every frame; cheap unless something changed */
  update(selectedId: number | null): void {
    const { state } = this.sim;
    const side = this.side;
    const m = side ? money(state.sides[side].money) : `${money(state.sides.player.money)} : ${money(state.sides.enemy.money)}`;
    if (this.moneyEl.textContent !== m) this.moneyEl.textContent = m;
    this.timeEl.textContent = fmtTime(state.time);
    const speed = this.cb.getSpeed();
    for (const [sp, b] of this.speedBtns) b.classList.toggle('active', sp === speed);

    if (side) {
      const me = state.sides[side];
      this.renderBuild(me);
      this.renderUnits(me, side);
      this.renderResearch(me, side);
    }
    this.renderSelection(selectedId);
    this.renderOutcome();
  }

  // ---------------------------------------------------------------- build menu

  private renderBuild(me: SideState): void {
    const { world, defs } = this.sim;
    const list = buildableDefs(world, defs, me);
    const cur = this.cb.getBuild();
    const key = cur + '|' + list.map((d) => `${d.id}:${me.money >= d.cost ? 1 : 0}`).join(',');
    if (key === this.keys.build) return;
    this.keys.build = key;
    const grid = h('div', { class: 'build-grid' });
    list.forEach((d, i) => {
      const isTower = defs.towers.has(d.id);
      const sz = structureSize(defs, d.id);
      const b = btn('', () => this.cb.setBuild(cur === d.id ? null : d.id), {
        class: `build-btn${cur === d.id ? ' active' : ''}`,
        disabled: me.money < d.cost,
        title: `${d.name} — ${d.cost}$\nHP ${d.hp}${d.weapons.length ? '\nWeapons: ' + d.weapons.map((w) => defs.weapons.get(w)?.name ?? w).join(', ') : ''}${d.ammoCapacity ? `\nAmmo capacity ${d.ammoCapacity}` : ''}${i < 9 ? `\nHotkey ${i + 1}` : ''}`,
      });
      b.append(
        h('span', { class: 'swatch', style: `background:${d.color}` }),
        h('span', { class: 'bname', text: d.name }),
        h('span', { class: 'bcost', text: `${d.cost}$${isTower ? '' : ` · ${sz.w}×${sz.h}`}` }),
      );
      grid.append(b);
    });
    this.buildEl.replaceChildren(h('h3', { text: 'Build' }), list.length ? grid : h('div', { class: 'muted', text: 'Nothing available' }));
  }

  // ---------------------------------------------------------------- allied units

  private renderUnits(me: SideState, side: Side): void {
    const { world, defs } = this.sim;
    const units = world.units.filter((u) => u.behavior !== 'supply' && isDefUnlocked(defs, me, u));
    const spawns = world.map.spawns.filter((s) => s.side === side);
    if (!spawns.some((s) => s.id === this.spawnChoice)) this.spawnChoice = spawns[0]?.id ?? '';
    const key = this.spawnChoice + '|' + units.map((u) => `${u.id}:${me.money >= u.cost ? 1 : 0}`).join(',') + '|' + spawns.length;
    if (key === this.keys.units) return;
    this.keys.units = key;
    if (!units.length || !spawns.length) {
      this.unitsEl.replaceChildren();
      return;
    }
    const sel = h('select');
    for (const s of spawns) {
      const o = h('option', { text: s.id });
      o.value = s.id;
      sel.append(o);
    }
    sel.value = this.spawnChoice;
    sel.addEventListener('change', () => { this.spawnChoice = sel.value; });
    const rows = units.map((u: UnitDef) =>
      h('div', { class: 'row' },
        h('span', { class: 'swatch round', style: `background:${u.color}` }),
        h('span', { class: 'grow', text: u.name, title: `${u.movement} · ${u.behavior} · HP ${u.hp} · speed ${u.speed}` }),
        btn(`${u.cost}$`, () => this.cb.issue({ type: 'spawnUnit', side, unitId: u.id, spawnId: this.spawnChoice }), {
          disabled: me.money < u.cost, class: 'small',
        }),
      ),
    );
    this.unitsEl.replaceChildren(h('h3', { text: 'Allied units' }), h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Spawn at' }), sel), ...rows);
  }

  // ---------------------------------------------------------------- research

  private renderResearch(me: SideState, side: Side): void {
    const { world, defs } = this.sim;
    const globals = world.upgrades.filter((u) => u.scope === 'global');
    const status = (u: UpgradeDef) => {
      if (me.researched.includes(u.id)) return 'done';
      const r = me.researching.find((r) => r.upgradeId === u.id);
      if (r) return `prog:${Math.ceil(r.remaining * 4)}`;
      if (!u.requires.every((q) => me.researched.includes(q))) return 'req';
      return me.money >= u.cost ? 'ok' : 'poor';
    };
    const key = globals.map((u) => `${u.id}:${status(u)}`).join(',');
    if (key === this.keys.research) return;
    this.keys.research = key;
    if (!globals.length) {
      this.researchEl.replaceChildren();
      return;
    }
    const rows = globals.map((u) => {
      const st = status(u);
      const row = h('div', { class: `research ${st.startsWith('prog') ? 'prog' : st}`, title: u.description });
      const head = h('div', { class: 'row' }, h('span', { class: 'grow', text: u.name }));
      if (st === 'done') head.append(h('span', { class: 'tag good', text: '✓' }));
      else if (st.startsWith('prog')) {
        const r = me.researching.find((r) => r.upgradeId === u.id)!;
        head.append(h('span', { class: 'tag', text: `${Math.ceil(r.remaining)}s` }));
        row.append(head, bar(u.researchTime > 0 ? 1 - r.remaining / u.researchTime : 1, '#6fb3ff'));
        return row;
      } else {
        head.append(btn(`${u.cost}$`, () => this.cb.issue({ type: 'research', side, upgradeId: u.id }), {
          disabled: st !== 'ok', class: 'small',
        }));
      }
      row.append(head);
      if (st === 'req') {
        const missing = u.requires.filter((q) => !me.researched.includes(q)).map((q) => defs.upgrades.get(q)?.name ?? q);
        row.append(h('div', { class: 'muted small-text', text: `Requires: ${missing.join(', ')}` }));
      }
      return row;
    });
    this.researchEl.replaceChildren(h('h3', { text: 'Research' }), ...rows);
  }

  // ---------------------------------------------------------------- selection

  private renderSelection(id: number | null): void {
    const { defs, state } = this.sim;
    const e = id != null ? state.entities[id] : undefined;
    if (!e) {
      if (this.keys.sel !== '') {
        this.keys.sel = '';
        this.selEl.classList.add('hidden');
        this.selEl.replaceChildren();
      }
      return;
    }
    const def = defOf(defs, e);
    if (!def) return;
    const side = this.side;
    const me = state.sides[side ?? e.side];
    const ammoKey = Object.entries(e.ammo).map(([k, v]) => `${k}${Math.floor(v)}`).join('');
    const key = [
      e.id, Math.ceil(e.hp), ammoKey, e.buildRemaining > 0 ? Math.ceil(e.buildRemaining * 4) : 0, e.state, e.producing,
      e.upgrades.join('+'), Math.floor(me.money / 5),
      e.weapons.map((w) => `${Math.round(w.angle / 5)}:${w.targetId}`).join(','), e.trucks?.length,
    ].join('|');
    if (key === this.keys.sel) return;
    this.keys.sel = key;
    this.selEl.classList.remove('hidden');

    const own = side !== null && e.side === side;
    const maxHp = Math.max(def.hp, e.hp);
    const children: Node[] = [];
    children.push(h('div', { class: 'row' },
      h('span', { class: `side-dot ${e.side}` }),
      h('strong', { class: 'grow', text: def.name }),
      h('span', { class: 'muted', text: `#${e.id}` }),
      btn('×', () => this.cb.select(null), { class: 'small ghost' }),
    ));
    const meta: string[] = [e.kind];
    if (e.kind === 'unit') { const u = def as UnitDef; meta.push(u.movement, u.behavior); if (e.state) meta.push(e.state); }
    if (e.kind === 'building') meta.push((def as BuildingDef).kind);
    if (e.buildRemaining > 0) meta.push(`building… ${Math.ceil(e.buildRemaining)}s`);
    children.push(h('div', { class: 'muted small-text', text: meta.join(' · ') }));

    children.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: 'HP' }), bar(e.hp / maxHp, e.hp / maxHp > 0.3 ? '#5fd35f' : '#e5533d', 'grow'), h('span', { class: 'num', text: `${Math.ceil(e.hp)}/${maxHp}` })));

    // ammo
    const isFactory = e.kind === 'building' && (def as BuildingDef).kind === 'factory';
    const cap = isFactory ? (def as BuildingDef).storage : def.ammoCapacity;
    if (def.infiniteAmmo) children.push(h('div', { class: 'muted small-text', text: 'Ammo: infinite' }));
    else if (cap > 0 || totalAmmo(e) > 0) {
      const tot = totalAmmo(e);
      const k = cap > 0 ? tot / cap : 0;
      const low = !isFactory && k < this.sim.world.rules.resupplyThreshold;
      children.push(h('div', { class: 'row' },
        h('span', { class: 'lbl', text: isFactory ? 'Stock' : 'Ammo' }),
        bar(k, k < 0.2 ? '#ff3b30' : low ? '#e6a23c' : '#e8d27a', `grow${k < 0.2 && !isFactory ? ' blink' : ''}`),
        h('span', { class: 'num', text: `${Math.floor(tot)}/${cap}` })));
      const types = Object.entries(e.ammo).filter(([, v]) => v > 0);
      if (types.length) {
        const list = h('div', { class: 'ammo-list' });
        for (const [t, v] of types) {
          const a = defs.ammoTypes.get(t);
          list.append(h('span', { class: 'chip' }, h('span', { class: 'swatch round', style: `background:${a?.color ?? '#fc0'}` }), `${a?.name ?? t}: ${Math.floor(v)}`));
        }
        children.push(list);
      }
    }

    // weapons
    if (e.weapons.length) {
      const wl = h('div', { class: 'weapons' });
      for (const ws of e.weapons) {
        const wd = defs.weapons.get(ws.weaponId);
        const tgt = ws.targetId != null ? state.entities[ws.targetId] : undefined;
        wl.append(h('div', { class: 'row small-text', title: wd ? `range ${wd.minRange ? wd.minRange + '–' : ''}${wd.range}, reload ${wd.reloadTime}s, acc ${wd.accuracy}\nammo: ${wd.ammoTypes.join(', ')}\ntargets: ${wd.targets.join(', ')}` : '' },
          h('span', { class: 'grow', text: `⌖ ${wd?.name ?? ws.weaponId}` }),
          h('span', { class: 'muted', text: `turret ${Math.round(((ws.angle % 360) + 360) % 360)}°` }),
          h('span', { class: tgt ? 'tag warn' : 'tag', text: tgt ? `→ ${defOf(defs, tgt)?.name ?? '#' + tgt.id}` : 'idle' })));
      }
      children.push(wl);
    }

    if (own && isFactory) {
      const b = def as BuildingDef;
      const sel = h('select');
      const off = h('option', { text: 'Off' });
      off.value = '';
      sel.append(off);
      for (const a of b.produces) {
        const ad = defs.ammoTypes.get(a);
        const o = h('option', { text: `${ad?.name ?? a} (${ad?.cost ?? 0}$/rd)` });
        o.value = a;
        sel.append(o);
      }
      sel.value = e.producing ?? '';
      sel.addEventListener('change', () => this.cb.issue({ type: 'setProduction', side: e.side, entityId: e.id, ammoTypeId: sel.value || null }));
      children.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: 'Produce' }), sel));
      children.push(h('div', { class: 'muted small-text', text: `${b.productionRate} rd/s · trucks ${e.trucks?.length ?? 0}/${b.truckCount}` }));
    }

    // local upgrades
    const ups = 'upgrades' in def ? (def as TowerDef | BuildingDef).upgrades : [];
    if (own && ups.length && e.kind !== 'unit') {
      const ul = h('div', { class: 'upgrades' });
      for (const uid of ups) {
        const u = defs.upgrades.get(uid);
        if (!u) continue;
        const has = e.upgrades.includes(uid);
        const reqOk = u.requires.every((q) => me.researched.includes(q) || e.upgrades.includes(q));
        ul.append(btn(has ? `✓ ${u.name}` : `${u.name} · ${u.cost}$`, () => this.cb.issue({ type: 'upgradeEntity', side: e.side, entityId: e.id, upgradeId: uid }), {
          class: `small${has ? ' owned' : ''}`,
          disabled: has || !reqOk || me.money < u.cost || e.buildRemaining > 0,
          title: u.description + (reqOk ? '' : `\nRequires: ${u.requires.join(', ')}`),
        }));
      }
      children.push(h('h4', { text: 'Upgrades' }), ul);
    }

    if (own && e.kind !== 'unit' && !(e.kind === 'building' && (def as BuildingDef).kind === 'hq')) {
      const refund = Math.floor(def.cost * this.sim.world.rules.sellRefund);
      children.push(h('div', { class: 'row end' }, btn(`Sell (+${refund}$)`, () => {
        this.cb.issue({ type: 'sell', side: e.side, entityId: e.id });
        this.cb.select(null);
      }, { class: 'small danger' })));
    }
    this.selEl.replaceChildren(...children);
  }

  private renderOutcome(): void {
    const o = this.sim.state.outcome;
    if (o === this.keys.outcome) return;
    this.keys.outcome = o;
    if (o === 'playing') {
      this.banner.classList.add('hidden');
      return;
    }
    // state.outcome is from the player side's point of view
    const winner: Side = o === 'won' ? 'player' : 'enemy';
    const side = this.side;
    const cls = side ? (winner === side ? 'won' : 'lost') : 'won';
    const title = side ? (winner === side ? 'Victory' : 'Defeat') : `${SIDE_NAME[winner]} wins`;
    this.banner.className = `banner ${cls}`;
    this.banner.replaceChildren(
      h('div', { class: 'banner-title', text: title }),
      h('div', { class: 'row center' },
        !this.opts.net && btn('Restart', () => this.cb.restart()),
        btn('Main menu', () => this.cb.exit(), { class: 'ghost' })),
    );
  }
}


/**
 * Phase 9c HUD parts (DOM): orders panel for selected own units (speed, entrench, ambush with a
 * trigger editor, guard, resume), the group selection panel, order status tags, and structure
 * extras (income, repair status, guard requests, factory Auto / pinned production).
 * Every builder comes with a key function: the HUD rebuilds a block only when its key changes,
 * so buttons, sliders and checkboxes stay stable under the cursor.
 */
import type { Side, UnitDef } from '../core/schema';
import type { AmbushTrigger, Command, Entity, EntityId, SimContext } from '../core/types';
import { artilleryNotesText } from './terrain-work';
import { entityWeapons, hasAbility, isUnlocked, makeStatContext } from '../core/stats';
import { entrenchNotes } from './ui17';
import { defOf } from '../render/renderer';
import { locName, t } from '../i18n';
import { bar, btn, h } from './dom';
import type { SimLike } from './sim-factory';
import {
  abilityGrants, countByDef, draftTrigger, groupCaps, guardCandidates, guardSpawnCommand, guardsOf,
  artilleryOf, repairStatus, speedRange, unitOrderStatus, type AmbushDraft, type OrderPick,
} from './orders';
import { builderIds, depotInfo, planInfo, productionAt, productionEntries, siteInfo } from './site';

export interface OrdersUi {
  readonly sim: SimLike;
  /** local side (null = spectator: no controls) */
  readonly side: Side | null;
  issue(cmd: Command): void;
  getPick(): OrderPick | null;
  setPick(p: OrderPick | null): void;
  selectMany(ids: EntityId[]): void;
  /** the HUD's spawn point choice (guard requests of units without requiresBuilding) */
  spawnChoice(): string;
  /** ambush trigger being edited (mutable, kept across rebuilds) */
  readonly draft: AmbushDraft;
}

export function statCtx(sim: SimLike): SimContext {
  return makeStatContext(sim.world, sim.defs, sim.grid, sim.state);
}

const fmt = (v: number) => (Math.round(v * 100) / 100).toString();

function nameOf(sim: SimLike, e: Entity): string {
  const d = defOf(sim.defs, e);
  return d ? locName(d) : e.defId;
}

function upgradeNames(sim: SimLike, ids: string[]): string {
  return ids.map((id) => { const u = sim.defs.upgrades.get(id); return u ? locName(u) : id; }).join(', ');
}

// ------------------------------------------------------------------ order status

/** Cheap signature of everything order-related on a unit (for panel keys). */
export function orderSig(e: Entity): string {
  const o = e.order;
  const os = o?.type === 'move' ? `m${o.attack ? 'a' : ''}${o.arrived ? 'h' : ''}` : o?.type === 'hold' ? 'h' : o?.type === 'attack' ? `t${o.targetId}` : o?.type === 'bombard' ? `b${o.x},${o.y}` : o?.type === 'watch' ? `w${o.x},${o.y},${o.radius}` : o ? `${o.type[0]}${o.dug ? 'd' : Math.ceil(o.digLeft)}${o.type === 'ambush' && o.sprung ? 's' : ''}${(e.revealed ?? 0) > 0 ? 'r' : ''}` : '';
  return `${os}:${e.buildingAt ?? ''}:${e.guardOf ?? ''}:${e.speedLimit ?? ''}${e.supplyBlocked ? 'b' : ''}${e.retreatReason === 'order' ? 'r' : ''}`;
}

export interface Tag { text: string; cls: string; title?: string }

export function triggerText(sim: SimLike, tr: AmbushTrigger): string {
  const parts: string[] = [];
  for (const a of tr.armorClasses ?? []) { const d = sim.defs.armorClasses.get(a); parts.push(d ? locName(d) : a); }
  for (const u of tr.unitIds ?? []) { const d = sim.defs.units.get(u); parts.push(d ? locName(d) : u); }
  const what = parts.length ? parts.join(', ') : t('ost.triggerAny');
  return `${what} · ${t('ost.triggerMin', { n: tr.minCount ?? 1 })}`;
}

/** Localised order / guard / speed-limit tags of a unit. */
export function orderTags(sim: SimLike, ctx: SimContext, e: Entity): Tag[] {
  const st = unitOrderStatus(ctx, e);
  const tags: Tag[] = [];
  const o = st.order;
  if (o) {
    const s = Math.max(1, Math.ceil(o.digLeft));
    const trig = e.order?.type === 'ambush' ? `${t('ost.trigger')}: ${triggerText(sim, e.order.trigger)}` : undefined;
    if (o.type === 'entrench') {
      tags.push(o.phase === 'dug' ? { text: t('ost.dug'), cls: 'tag good' }
        : o.phase === 'digging' ? { text: t('ost.digging', { s }), cls: 'tag' } : { text: t('ost.entrenchMoving'), cls: 'tag' });
    } else if (o.phase !== 'dug') {
      tags.push({ text: o.phase === 'digging' ? t('ost.ambushDigging', { s }) : t('ost.ambushMoving'), cls: 'tag', title: trig });
    } else {
      tags.push(o.sprung ? { text: t('ost.ambushSprung'), cls: 'tag bad', title: trig } : { text: t('ost.ambushWaiting'), cls: 'tag warn', title: trig });
    }
    if (o.type === 'ambush' && o.camouflaged) tags.push({ text: t('ost.camouflaged'), cls: 'tag good' });
    else if (o.type === 'ambush' && o.revealed) tags.push({ text: t('ost.revealed'), cls: 'tag warn' });
  }
  if (e.order?.type === 'attack') {
    const tg = sim.state.entities[e.order.targetId];
    tags.push({ text: t('ost.attacking', { name: tg ? `${nameOf(sim, tg)} #${tg.id}` : `#${e.order.targetId}` }), cls: 'tag bad' });
  }
  if (e.buildingAt !== undefined) {
    const s = sim.state.entities[e.buildingAt];
    tags.push({ text: t('ost.building', { name: s ? `${nameOf(sim, s)} #${s.id}` : `#${e.buildingAt}` }), cls: e.state === 'building' ? 'tag good' : 'tag' });
  }
  if (st.guardOf !== null) {
    const s = sim.state.entities[st.guardOf];
    tags.push({ text: t('ost.guarding', { name: s ? `${nameOf(sim, s)} #${s.id}` : `#${st.guardOf}` }), cls: 'tag good' });
  }
  const m = st.motion;
  if (m) {
    const at = `${Math.round(m.x)}, ${Math.round(m.y)}`;
    if (m.kind === 'resupply') tags.push({ text: t('ost.resupply'), cls: 'tag warn' });
    else if (m.kind === 'hold') tags.push({ text: t('ost.hold'), cls: 'tag good' });
    else if (m.arrived) tags.push({ text: t('ost.arrived', { at }), cls: 'tag good' });
    else tags.push({ text: t(m.kind === 'move' ? 'ost.move' : 'ost.attackMove', { at }), cls: 'tag' });
  }
  if (e.order?.type === 'bombard') tags.push({ text: t('ost.bombard', { at: `${Math.round(e.order.x)}, ${Math.round(e.order.y)}` }), cls: 'tag bad' });
  if (e.order?.type === 'watch') tags.push({ text: t('ost.watch', { at: `${Math.round(e.order.x)}, ${Math.round(e.order.y)}`, r: fmt(e.order.radius) }), cls: 'tag warn' });
  if (e.kind === 'tower') {
    if (e.fireTarget) {
      const at = `${Math.round(e.fireTarget.x)}, ${Math.round(e.fireTarget.y)}`;
      tags.push(e.fireWatchRadius !== undefined ? { text: t('ost.watch', { at, r: fmt(e.fireWatchRadius) }), cls: 'tag warn' } : { text: t('ost.bombard', { at }), cls: 'tag bad' });
    } else tags.push({ text: t('art.auto'), cls: 'tag good' });
  }
  if (st.speedLimit !== null) tags.push({ text: t('ost.speed', { v: fmt(st.speedLimit) }), cls: 'tag' });
  if (st.supplyBlocked) tags.push({ text: t('ost.supplyBlocked'), cls: 'tag bad', title: t('ost.supplyBlockedTip') });
  return tags;
}

function tagEls(tags: Tag[]): HTMLElement[] {
  return tags.map((g) => h('span', { class: g.cls, text: g.text, title: g.title }));
}

/** Order block of the single-unit panel (info part): tags + ambush trigger. */
export function unitOrderInfo(sim: SimLike, e: Entity): Node[] {
  const tags = orderTags(sim, statCtx(sim), e);
  if (!tags.length) return [];
  const out: Node[] = [h('div', { class: 'row wrap' }, h('span', { class: 'lbl', text: t('ost.order') }), ...tagEls(tags))];
  if (e.order?.type === 'ambush') {
    out.push(h('div', { class: 'muted small-text', text: `${t('ost.trigger')}: ${triggerText(sim, e.order.trigger)}` }));
  }
  return out;
}

// ------------------------------------------------------------------ group selection panel

const GROUP_ROWS = 8;

export function groupInfoKey(sim: SimLike, ids: EntityId[]): string {
  const st = sim.state;
  return ids.map((id) => {
    const e = st.entities[id];
    if (!e) return '';
    const d = defOf(sim.defs, e);
    return `${id}:${Math.ceil((e.hp / Math.max(1, d?.hp ?? e.hp)) * 20)}:${e.state}:${orderSig(e)}`;
  }).join(',');
}

/** Header, counts by def (click = select only those) and a short unit list. */
export function groupInfo(ui: OrdersUi, ids: EntityId[], clear: () => void): Node[] {
  const { sim } = ui;
  const ctx = statCtx(sim);
  const out: Node[] = [];
  out.push(h('div', { class: 'row' },
    h('strong', { class: 'grow', text: t('sel.units', { n: ids.length }) }),
    btn('×', clear, { class: 'small ghost', title: t('sel.clear') })));
  const chips = h('div', { class: 'ammo-list' });
  for (const g of countByDef(sim.state, ids)) {
    const d = sim.defs.units.get(g.defId) ?? sim.defs.towers.get(g.defId) ?? sim.defs.buildings.get(g.defId);
    const b = btn('', () => ui.selectMany(g.ids), { class: 'chip chip-btn', title: t('sel.only') });
    b.append(h('span', { class: 'swatch round', style: `background:${d?.color ?? '#999'}` }), `${d ? locName(d) : g.defId} ×${g.ids.length}`);
    chips.append(b);
  }
  out.push(chips);
  const list = h('div', { class: 'group-list' });
  for (const id of ids.slice(0, GROUP_ROWS)) {
    const e = sim.state.entities[id];
    if (!e) continue;
    const d = defOf(sim.defs, e);
    const k = e.hp / Math.max(1, Math.max(d?.hp ?? 1, e.hp));
    const name = btn(`${nameOf(sim, e)} #${e.id}`, () => ui.selectMany([e.id]), { class: 'link grow' });
    const row = h('div', { class: 'row small-text' },
      h('span', { class: 'swatch round', style: `background:${d?.color ?? '#999'}` }),
      name,
      bar(k, k > 0.3 ? '#5fd35f' : '#e5533d', 'mini'),
    );
    const tags = orderTags(sim, ctx, e);
    const line = h('div', { class: 'group-unit' }, row);
    if (tags.length) line.append(h('div', { class: 'row wrap indent' }, ...tagEls(tags)));
    list.append(line);
  }
  out.push(list);
  if (ids.length > GROUP_ROWS) out.push(h('div', { class: 'muted small-text', text: t('sel.more', { n: ids.length - GROUP_ROWS }) }));
  return out;
}

// ------------------------------------------------------------------ orders panel

/** Phase 15c: Bombard / Watch zone (click on the map) and, for towers, Auto. Empty without indirect guns. */
export function artilleryControl(ui: OrdersUi, guns: Entity[]): Node[] {
  const { sim } = ui;
  const side = ui.side;
  if (!side || !guns.length) return [];
  const pick = ui.getPick();
  const towers = guns.filter((e) => e.kind !== 'unit');
  const rules = sim.world.rules.artillery;
  const ctx = statCtx(sim);
  const blind = guns.some((e) => hasAbility(ctx, e, 'blindFire'));
  const mode = (type: 'bombard' | 'watch', label: string, tip: string) => {
    const on = pick?.type === type;
    return btn(on ? t('ord.cancel') : label, () => ui.setPick(on ? null : { type }), { class: `small${on ? ' active' : ''}`, title: tip });
  };
  const out: (Node | false)[] = [
    h('h4', { text: t('art.title') }),
    towers.length === 1 && guns.length === 1 && h('div', { class: 'row wrap' }, h('span', { class: 'lbl', text: t('ost.order') }), ...tagEls(orderTags(sim, ctx, towers[0]))),
    h('div', { class: 'row wrap' },
      mode('bombard', t('art.bombard'), [t('art.bombardTip'), blind ? t('art.blindOk') : t('art.blindNo'), artilleryNotesText(rules)].filter(Boolean).join('\n')),
      mode('watch', t('art.watch'), [t('art.watchTip', { max: fmt(rules.maxWatchRadius) }), artilleryNotesText(rules)].filter(Boolean).join('\n')),
      towers.length > 0 && btn(t('art.autoBtn'), () => { ui.setPick(null); for (const e of towers) ui.issue({ type: 'setFireTarget', side, entityId: e.id, point: null }); }, {
        class: 'small', disabled: !towers.some((e) => e.fireTarget), title: t('art.autoTip'),
      }),
    ),
  ];
  return out.filter((n): n is Node => !!n);
}

export function artilleryKey(ui: OrdersUi, guns: Entity[]): string {
  const pick = ui.getPick();
  return guns.map((e) => `${e.id}${e.fireTarget ? `f${e.fireTarget.x},${e.fireTarget.y},${e.fireWatchRadius ?? ''}` : ''}`).join(',') + (pick ? `${pick.type}${pick.type === 'watch' && pick.center ? 'c' : ''}` : '');
}

export function ordersKey(ui: OrdersUi, ids: EntityId[]): string {
  const { sim } = ui;
  const ctx = statCtx(sim);
  const caps = groupCaps(ctx, ids, ui.side);
  if (!caps.units.length) return '';
  const pick = ui.getPick();
  const d = ui.draft;
  return [
    caps.units.map((e) => `${e.id}${e.state === 'retreating' || e.state === 'rearming' ? 'r' : ''}${e.speedLimit ?? ''}${e.order ? 'o' : ''}${e.guardOf ?? ''}`).join(','),
    caps.slowest.toFixed(2), caps.canDig.length, caps.canCamo.length,
    builderIds(ctx, ui.side, caps.units.map((e) => e.id)).length, sim.world.rules.construction.crews.enabled,
    sim.state.sides[ui.side!].researched.length,
    pick ? `${pick.type}${pick.type === 'watch' && pick.center ? 'c' : ''}` : '', d.open ? `${d.armorClasses.join('+')}/${d.unitIds.join('+')}/${d.minCount}` : '-',
  ].join('|');
}

/** Orders for the selected own units; empty when none of them can take orders. */
export function ordersPanel(ui: OrdersUi, ids: EntityId[]): Node[] {
  const { sim } = ui;
  const side = ui.side;
  if (!side) return [];
  const caps = groupCaps(statCtx(sim), ids, side);
  if (!caps.units.length) return [];
  const unitIds = caps.units.map((e) => e.id);
  const order = (o: Extract<Command, { type: 'orderUnits' }>['order']) => ui.issue({ type: 'orderUnits', side, ids: unitIds, order: o });
  const pick = ui.getPick();
  const rules = sim.world.rules;
  const out: Node[] = [h('h4', { text: t('ord.title') })];

  // ---- movement orders (phase 12): move / attack-move (click a point), hold, resupply
  const mv = (type: OrderPick['type']) => pick?.type === type;
  const builders = builderIds(statCtx(sim), side, unitIds).length;
  out.push(h('div', { class: 'row wrap' },
    btn(mv('move') ? t('ord.cancel') : t('ord.move'), () => ui.setPick(mv('move') ? null : { type: 'move' }), {
      class: `small${mv('move') ? ' active' : ''}`, title: t('ord.moveTip'),
    }),
    btn(mv('attackMove') ? t('ord.cancel') : t('ord.attackMove'), () => ui.setPick(mv('attackMove') ? null : { type: 'attackMove' }), {
      class: `small${mv('attackMove') ? ' active' : ''}`, title: t('ord.attackMoveTip'),
    }),
    btn(mv('attack') ? t('ord.cancel') : t('ord.attack'), () => ui.setPick(mv('attack') ? null : { type: 'attack' }), {
      class: `small${mv('attack') ? ' active' : ''}`, title: t('ord.attackTip'),
    }),
    builders > 0 && rules.construction.crews.enabled && btn(mv('construct') ? t('ord.cancel') : t('ord.construct'), () => ui.setPick(mv('construct') ? null : { type: 'construct' }), {
      class: `small${mv('construct') ? ' active' : ''}`, title: t('ord.constructTip'),
    }),
    btn(t('ord.hold'), () => { ui.setPick(null); order({ type: 'hold' }); }, { class: 'small', title: t('ord.holdTip') }),
    btn(t('ord.resupply'), () => { ui.setPick(null); order({ type: 'resupply' }); }, { class: 'small', title: t('ord.resupplyTip') }),
  ));

  // ---- speed
  const range = speedRange(caps.slowest);
  const limits = caps.units.map((e) => e.speedLimit);
  const common = limits.every((l) => l === limits[0]) ? limits[0] : undefined;
  const slider = h('input') as HTMLInputElement;
  slider.type = 'range';
  slider.min = String(range.min);
  slider.max = String(range.max);
  slider.step = String(range.step);
  slider.value = String(Math.min(range.max, common ?? range.max));
  slider.className = 'grow speed-slider';
  slider.title = t('ord.speedSliderTip', { v: fmt(caps.slowest) });
  const val = h('span', { class: 'num', text: fmt(Number(slider.value)) });
  slider.addEventListener('input', () => { val.textContent = fmt(Number(slider.value)); });
  slider.addEventListener('change', () => order({ type: 'speed', limit: Number(slider.value) }));
  slider.addEventListener('mousedown', (e) => e.stopPropagation());
  out.push(h('div', { class: 'row' },
    h('span', { class: 'lbl', text: t('ord.speed') }),
    btn(t('ord.speedMax'), () => order({ type: 'speed', limit: null }), { class: `small${limits.every((l) => l === undefined) ? ' active' : ''}`, title: t('ord.speedMaxTip') }),
    caps.units.length > 1 && btn(t('ord.speedMatch'), () => order({ type: 'matchSpeed' }), { class: 'small', title: t('ord.speedMatchTip', { v: fmt(caps.slowest) }) }),
  ));
  out.push(h('div', { class: 'row' }, h('span', { class: 'lbl' }), slider, val));

  // ---- entrench / ambush availability
  const digTip = (base: string): string => {
    if (caps.canDig.length === caps.units.length) return base;
    if (caps.canDig.length > 0) return `${base}\n${t('ord.someCannot', { n: caps.canDig.length, m: caps.units.length })}`;
    const why: string[] = [t('ord.noEntrench')];
    const grants = new Set<string>();
    for (const e of caps.units) for (const g of abilityGrants(sim.defs, e.defId, 'entrench')) grants.add(g);
    if (grants.size) why.push(t('ord.grantedBy', { list: upgradeNames(sim, [...grants]) }));
    if (caps.units.every((e) => e.layer === 'air')) why.push(t('ord.airCannot'));
    return why.join('\n');
  };
  const canDig = caps.canDig.length > 0;
  const k = caps.canDig.length ? (sim.defs.units.get(caps.canDig[0].defId)?.entrenchedDamageTaken ?? 1) : 1;
  const picking = (type: OrderPick['type']) => pick?.type === type;
  const en = entrenchNotes(rules.orders.entrenchCamo, caps.units.map((e) => ({ camo: caps.canCamo.includes(e), armed: entityWeapons(statCtx(sim), e).length > 0 })));
  const notes = { entrench: [...(en.camo ? [t('ord17.entrenchCamo')] : []), ...(en.observer ? [t('ord17.observer')] : [])] };
  out.push(h('div', { class: 'row wrap' },
    btn(picking('entrench') ? t('ord.cancel') : t('ord.entrench'), () => ui.setPick(picking('entrench') ? null : { type: 'entrench' }), {
      class: `small${picking('entrench') ? ' active' : ''}`, disabled: !canDig,
      title: [digTip(t('ord.entrenchTip', { r: fmt(rules.orders.entrenchRadius), k: fmt(k) })), ...notes.entrench].join('\n'),
    }),
    btn(t('ord.ambush'), () => { ui.draft.open = !ui.draft.open; if (!ui.draft.open && picking('ambush')) ui.setPick(null); }, {
      class: `small${ui.draft.open ? ' active' : ''}`, disabled: !canDig, title: [digTip(t('ord.ambushTip')), ...(rules.orders.springOnDamage ? [t('ord17.ambushSpring')] : [])].join('\n'),
    }),
    btn(picking('guard') ? t('ord.cancel') : t('ord.guard'), () => ui.setPick(picking('guard') ? null : { type: 'guard' }), {
      class: `small${picking('guard') ? ' active' : ''}`, disabled: !rules.guards.enabled,
      title: rules.guards.enabled ? t('ord.guardTip') : t('ord.guardOff'),
    }),
    btn(t('ord.resume'), () => { ui.setPick(null); order({ type: 'resume' }); }, {
      class: 'small', disabled: !caps.ordered.length && !caps.guards.length, title: t('ord.resumeTip'),
    }),
  ));
  out.push(...artilleryControl(ui, artilleryOf(statCtx(sim), side, unitIds)));
  if (pick) out.push(h('div', { class: 'pick-hint small-text', text: pick.type === 'bombard' ? t('art.pickBombard') : pick.type === 'watch' ? t(pick.center ? 'art.pickWatchR' : 'art.pickWatch', { max: fmt(rules.artillery.maxWatchRadius) }) : pick.type === 'guard' ? t('ord.pickGuard') : pick.type === 'attack' ? t('ord.pickAttack') : pick.type === 'construct' ? t('ord.pickConstruct') : pick.type === 'move' || pick.type === 'attackMove' ? t('ord.pickMove') : t('ord.pickSpot') }));

  // ---- ambush trigger editor
  if (ui.draft.open && canDig) out.push(ambushEditor(ui, caps.canDig, caps.canCamo));
  return out;
}

export function check(label: string, on: boolean, toggle: (on: boolean) => void, swatch?: string): HTMLElement {
  const cb = h('input') as HTMLInputElement;
  cb.type = 'checkbox';
  cb.checked = on;
  cb.addEventListener('change', () => toggle(cb.checked));
  const l = h('label', { class: 'check' }, cb, swatch ? h('span', { class: 'swatch round', style: `background:${swatch}` }) : null, label);
  l.addEventListener('mousedown', (e) => e.stopPropagation());
  return l;
}

function ambushEditor(ui: OrdersUi, diggers: Entity[], camo: Entity[]): HTMLElement {
  const { sim, draft } = ui;
  const box = h('div', { class: 'ambush-editor' }, h('div', { class: 'small-text strong', text: t('amb.title') }));
  const rebuild = () => ui.setPick(ui.getPick()?.type === 'ambush' ? { type: 'ambush', trigger: draftTrigger(draft) } : ui.getPick());
  const toggleIn = (list: string[], id: string, on: boolean) => {
    const i = list.indexOf(id);
    if (on && i < 0) list.push(id);
    if (!on && i >= 0) list.splice(i, 1);
    rebuild();
  };
  box.append(h('div', { class: 'muted small-text', text: t('amb.armor') }));
  const armor = h('div', { class: 'check-grid' });
  const unitArmor = new Set(guardCandidates(sim.world.units).map((u) => u.armorClass));
  for (const a of sim.world.armorClasses.filter((x) => unitArmor.has(x.id))) armor.append(check(locName(a), draft.armorClasses.includes(a.id), (on) => toggleIn(draft.armorClasses, a.id, on)));
  box.append(armor);
  box.append(h('div', { class: 'muted small-text', text: t('amb.units') }));
  const units = h('div', { class: 'check-grid' });
  for (const u of guardCandidates(sim.world.units)) units.append(check(locName(u), draft.unitIds.includes(u.id), (on) => toggleIn(draft.unitIds, u.id, on), u.color));
  box.append(units);
  const n = h('input') as HTMLInputElement;
  n.type = 'number';
  n.min = '1';
  n.step = '1';
  n.value = String(draft.minCount);
  n.className = 'num-input';
  n.addEventListener('change', () => { draft.minCount = Math.max(1, Math.floor(Number(n.value)) || 1); rebuild(); });
  n.addEventListener('mousedown', (e) => e.stopPropagation());
  box.append(h('div', { class: 'row' }, h('span', { class: 'muted small-text', text: t('amb.minCount') }), n));
  box.append(h('div', { class: 'muted small-text', text: t('amb.anyHint') }));
  // camouflage
  if (camo.length) box.append(h('div', { class: 'small-text good-text', text: t('amb.camo', { n: camo.length, m: diggers.length }) }));
  else {
    const grants = new Set<string>();
    for (const e of diggers) for (const g of abilityGrants(sim.defs, e.defId, 'camouflage')) grants.add(g);
    const tail = grants.size ? ` (${t('amb.camoResearch', { list: upgradeNames(sim, [...grants]) })})` : '';
    box.append(h('div', { class: 'small-text warn-text', text: t('amb.noCamo') + tail }));
  }
  const picking = ui.getPick()?.type === 'ambush';
  box.append(h('div', { class: 'row end' },
    btn(picking ? t('ord.cancel') : t('amb.place'), () => ui.setPick(picking ? null : { type: 'ambush', trigger: draftTrigger(draft) }), {
      class: `small${picking ? ' active' : ' primary'}`,
    })));
  return box;
}

// ------------------------------------------------------------------ structures

export function structureInfoKey(sim: SimLike, e: Entity): string {
  const r = repairStatus(statCtx(sim), e);
  const income = e.kind === 'building' ? sim.defs.buildings.get(e.defId)?.income ?? 0 : 0;
  const si = siteInfo(statCtx(sim), e);
  const siteKey = si ? `${si.present}/${si.assigned}/${si.matHave}/${si.matNeed}/${si.stalled ?? ''}` : '';
  const prod = productionAt(productionEntries(sim.state, sim.defs, e.side), e.id).map((p) => `${p.item.unitId}${p.active ? 'a' : ''}${p.index}`).join(',');
  const pl = planInfo(statCtx(sim), e);
  const dp = depotInfo(statCtx(sim), e);
  const planKey = pl ? `p${pl.waits.join('+')}` : '';
  const depotKey = dp ? `d${dp.rows.map((x) => `${x.type}${Math.floor(x.stock)}${x.requesting ? 'r' : ''}${x.filled ? 'f' : ''}${x.used ? 'u' : ''}`).join(',')}` : '';
  return `${r ? r.kind + (r.kind === 'waiting' ? Math.ceil(r.s) : '') : ''}|${income}|${e.supplyBlocked ? 'b' : ''}|${siteKey}|${prod}|${planKey}|${depotKey}`;
}

/** 13e: construction site lines (progress, builders n/crew, materials, stall) of an unfinished structure. */
export function siteLines(sim: SimLike, e: Entity): Node[] {
  const si = siteInfo(statCtx(sim), e);
  if (!si) return [];
  const out: Node[] = [h('div', { class: 'row' }, h('span', { class: 'lbl', text: t('site.progress', { p: Math.round(si.progress * 100) }) }), bar(si.progress, '#e8d27a', 'grow'))];
  const tags: HTMLElement[] = [];
  if (si.crewsOn) {
    const k = Math.min(1, si.present / si.crew);
    tags.push(h('span', { class: `tag ${si.present >= si.crew ? 'good' : si.present === 0 ? 'bad' : 'warn'}`, text: t('site.builders', { n: si.present, crew: si.crew }), title: `${t('site.buildersTip')}\n${t('site.speed', { k: fmt(k) })}` }));
    if (si.assigned > si.present) tags.push(h('span', { class: 'tag', text: t('site.assigned', { n: si.assigned - si.present }) }));
  }
  if (si.matNeed > 0) tags.push(h('span', { class: `tag ${si.matHave >= si.matNeed ? 'good' : 'warn'}`, text: t('site.materials', { have: si.matHave, need: si.matNeed }), title: t('site.materialsTip') }));
  if (si.stalled) tags.push(h('span', { class: 'tag bad', text: t(si.stalled === 'engineer' ? 'site.stalledEngineer' : 'site.stalledMaterials') }));
  if (tags.length) out.push(h('div', { class: 'row wrap' }, ...tags));
  return out;
}

const PLAN_WAIT_KEY: Record<string, string> = { builder: 'plan.waitBuilder', materials: 'plan.waitMaterials', units: 'plan.waitUnits' };

/** 14d: what an own construction plan waits for (or that it starts now) + a note that it is a plan. */
export function planLines(sim: SimLike, e: Entity): Node[] {
  const pi = planInfo(statCtx(sim), e);
  if (!pi) return [];
  const out: Node[] = [h('div', { class: 'row' }, h('span', { class: 'tag plan', text: t('plan.tag'), title: t('plan.tip') }))];
  if (!pi.waits.length) out.push(h('div', { class: 'row' }, h('span', { class: 'tag good', text: t('plan.starting') })));
  else {
    out.push(h('div', { class: 'muted small-text', text: t('plan.waitsFor') }));
    out.push(h('div', { class: 'row wrap' }, ...pi.waits.map((w) => h('span', { class: 'tag warn', text: t(PLAN_WAIT_KEY[w]) }))));
  }
  return out;
}

/** 14d: stock per type of a depot: share, request state and the types used nearby. */
export function depotLines(sim: SimLike, e: Entity): Node[] {
  const di = depotInfo(statCtx(sim), e);
  if (!di) return [];
  const out: Node[] = [h('h4', { text: t('depot.title') })];
  if (di.requesting) out.push(h('div', { class: 'row' }, h('span', { class: 'tag warn', text: t('depot.requesting'), title: t('depot.requestingTip') })));
  if (!di.rows.length) { out.push(h('div', { class: 'muted small-text', text: t('depot.noUse') })); return out; }
  for (const r of di.rows) {
    const a = sim.defs.ammoTypes.get(r.type);
    const k = r.share > 0 ? Math.min(1, r.stock / r.share) : di.capacity > 0 ? Math.min(1, r.stock / di.capacity) : 0;
    const tag = !r.used ? h('span', { class: 'tag', text: t('depot.unused'), title: t('depot.unusedTip') })
      : r.requesting ? h('span', { class: 'tag warn', text: t('depot.reqTag') })
      : r.filled ? h('span', { class: 'tag good', text: t('depot.filled') })
      : h('span', { class: 'tag', text: t('depot.usedNearby') });
    out.push(h('div', { class: 'row small-text', title: r.used ? t('depot.shareTip', { share: Math.floor(r.share) }) : '' },
      h('span', { class: 'swatch round', style: `background:${a?.color ?? '#fc0'}` }),
      h('span', { text: a ? locName(a) : r.type }),
      bar(k, r.requesting ? '#e6a23c' : '#e8d27a', 'grow'),
      h('span', { class: 'num', text: r.used ? `${Math.floor(r.stock)}/${Math.floor(r.share)}` : `${Math.floor(r.stock)}` }),
      tag));
  }
  return out;
}

/** 13e: units in production at structure `e` (own only): item, progress bar (updated in place), cancel. */
export function productionList(ui: OrdersUi, e: Entity): Node[] {
  const { sim } = ui;
  if (!ui.side || e.side !== ui.side) return [];
  const items = productionAt(productionEntries(sim.state, sim.defs, ui.side), e.id);
  if (!items.length) return [];
  const nActive = items.filter((p) => p.active).length;
  const out: Node[] = [h('h4', { text: `${t('prod.title')} · ${items.length}${nActive > 1 ? ` · ${t('prod17.parallel', { n: nActive })}` : ''}` })];
  for (const p of items) {
    const name = p.unit ? locName(p.unit) : p.item.unitId;
    const b = bar(p.progress, p.active ? '#6fd0ff' : '#4a5566', 'grow');
    b.dataset.prod = String(p.index);
    out.push(h('div', { class: 'row small-text' },
      h('span', { class: 'swatch round', style: `background:${p.unit?.color ?? '#999'}` }),
      h('span', { text: name }),
      b,
      h('span', { class: p.active ? 'tag good' : 'tag', text: p.active ? t('prod.making') : t('prod.inLine') }),
      btn('×', () => ui.issue({ type: 'cancelProduction', side: ui.side!, index: p.index }), { class: 'small ghost', title: t('prod.cancelTip') })));
  }
  return out;
}

/** Updates production bars of a panel in place (no rebuild: buttons stay clickable). */
export function refreshProduction(root: HTMLElement, sim: SimLike, side: Side | null): void {
  if (!side) return;
  const bars = root.querySelectorAll<HTMLElement>('[data-prod]');
  if (!bars.length) return;
  const entries = productionEntries(sim.state, sim.defs, side);
  bars.forEach((el) => {
    const p = entries[Number(el.dataset.prod)];
    const fill = el.firstElementChild as HTMLElement | null;
    if (p && fill) fill.style.width = `${Math.round(p.progress * 100)}%`;
  });
}

/** Income and repair status lines of a structure. */
export function structureInfo(sim: SimLike, e: Entity): Node[] {
  const out: Node[] = [];
  const income = e.kind === 'building' ? sim.defs.buildings.get(e.defId)?.income ?? 0 : 0;
  if (income > 0) {
    out.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: t('str.income') }),
      e.buildRemaining > 0 ? h('span', { class: 'tag', text: t('str.incomeIdle') }) : h('span', { class: 'tag good', text: t('str.incomeVal', { v: fmt(income) }) })));
  }
  const r = repairStatus(statCtx(sim), e);
  if (r) {
    const tag = r.kind === 'repairing' ? h('span', { class: 'tag good', text: t('str.repairing') })
      : r.kind === 'waiting' ? h('span', { class: 'tag', text: t('str.repairWait', { s: Math.ceil(r.s) }) })
      : h('span', { class: 'tag bad', text: t('str.repairNoMoney') });
    out.push(h('div', { class: 'row' }, h('span', { class: 'lbl', text: t('str.repair') }), tag));
  }
  if (e.supplyBlocked) out.push(h('div', { class: 'row' }, h('span', { class: 'tag bad', text: t('ost.supplyBlocked'), title: t('ost.supplyBlockedTip') })));
  out.push(...planLines(sim, e), ...siteLines(sim, e), ...depotLines(sim, e));
  const d = e.kind === 'tower' ? sim.defs.towers.get(e.defId) : sim.defs.buildings.get(e.defId);
  if (d?.camouflage) out.push(h('div', { class: 'row' }, h('span', { class: 'tag good', text: t('str.camo'), title: t('str.camoTip') })));
  return out;
}

export function structureCtrlKey(ui: OrdersUi, e: Entity): string {
  const { sim } = ui;
  if (!ui.side || e.side !== ui.side || e.kind === 'unit') return '';
  const me = sim.state.sides[ui.side];
  const guards = sim.world.rules.guards.enabled ? guardsOf(sim.state, e.id).map((g) => `${g.id}${g.state}`).join(',') : '';
  const afford = sim.world.units.filter((u) => me.money >= u.cost).length;
  const launchers = sim.world.units.filter((u) => u.requiresBuilding).map((u) => ('error' in guardSpawnCommand(sim.state, ui.side!, u, e.id, 'x') ? 0 : 1)).join('');
  return [e.id, e.buildRemaining > 0, e.producing ?? 'auto', guards, afford, launchers, ui.spawnChoice(), me.researched.length].join('|');
}

/** Factory production selector (Auto + pin one type). */
export function productionControl(ui: OrdersUi, e: Entity): Node[] {
  const { sim } = ui;
  const b = sim.defs.buildings.get(e.defId);
  if (!b || b.kind !== 'factory' || !b.produces.length) return [];
  const set = (id: string | null) => ui.issue({ type: 'setProduction', side: e.side, entityId: e.id, ammoTypeId: id });
  const cur = e.producing ?? null;
  const row = h('div', { class: 'row wrap seg' }, h('span', { class: 'lbl', text: t('hud.produce') }),
    btn(t('fac.auto'), () => set(null), { class: `small${cur === null ? ' active' : ''}`, title: t('fac.autoTip') }));
  for (const a of b.produces) {
    const ad = sim.defs.ammoTypes.get(a);
    const name = ad ? locName(ad) : a;
    const bt = btn('', () => set(a), { class: `small${cur === a ? ' active' : ''}`, title: `${t('fac.pinTip', { name })} · ${ad?.cost ?? 0}$/${t('unit.rd')}` });
    bt.append(h('span', { class: 'swatch round', style: `background:${ad?.color ?? '#fc0'}` }), ` ${name}`);
    row.append(bt);
  }
  return [row];
}

/** Guards of a structure: count / max, list, "Request guard" per launchable unit type. */
export function guardControl(ui: OrdersUi, e: Entity): Node[] {
  const { sim } = ui;
  const side = ui.side;
  const g = sim.world.rules.guards;
  if (!side || !g.enabled || e.kind === 'unit') return [];
  const guards = guardsOf(sim.state, e.id);
  const out: Node[] = [h('h4', { text: `${t('str.guards')} · ${t('str.guardsVal', { n: guards.length, max: g.maxPerStructure })}` })];
  if (guards.length) {
    const list = h('div', { class: 'ammo-list' });
    for (const u of guards) {
      const d = sim.defs.units.get(u.defId);
      const c = btn('', () => ui.selectMany([u.id]), { class: 'chip chip-btn', title: u.state ? t(`state.${u.state}`) : '' });
      c.append(h('span', { class: 'swatch round', style: `background:${d?.color ?? '#999'}` }), `${d ? locName(d) : u.defId} #${u.id}`);
      list.append(c);
    }
    out.push(list);
  } else out.push(h('div', { class: 'muted small-text', text: t('str.noGuards') }));
  const done = e.buildRemaining <= 0;
  const full = guards.length >= g.maxPerStructure;
  const me = sim.state.sides[side];
  const row = h('div', { class: 'upgrades' });
  const ctx = statCtx(sim);
  for (const u of guardCandidates(sim.world.units) as UnitDef[]) {
    if (!isUnlocked(ctx, side, u.id)) continue;
    const cmd = guardSpawnCommand(sim.state, side, u, e.id, ui.spawnChoice() || undefined);
    const err = 'error' in cmd ? cmd.error : null;
    const name = locName(u);
    let why = '';
    if (!done) why = t('str.notCompleted');
    else if (full) why = t('str.guardsFull');
    else if (err === 'needsBuilding') { const rb = sim.defs.buildings.get(u.requiresBuilding ?? ''); why = t('hud.needsBuilding', { name: rb ? locName(rb) : u.requiresBuilding ?? '' }); }
    else if (err === 'noSpawn') why = t('hud.noSpawn');
    const bt = btn(`${name} · ${u.cost}$`, () => { if (!('error' in cmd)) ui.issue(cmd); }, {
      class: 'small', disabled: !!why || me.money < u.cost, title: why || t('str.requestTip', { name }),
    });
    row.append(bt);
  }
  if (row.childElementCount) out.push(h('div', { class: 'muted small-text', text: t('str.requestGuard') }), row);
  return out;
}

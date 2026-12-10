/**
 * Unit help (phase 8d), DOM side: help card of a def (modal) and the encyclopedia (all defs of
 * the world, grouped, with the card of the picked one). Data comes from help.ts (pure).
 * Both modals re-render on a language change.
 */
import type { Side, World } from '../core/schema';
import type { DefIndex, GameState } from '../core/types';
import { artilleryNotesText } from './terrain-work';
import { locMeta, onLangChange, t, tOr } from '../i18n';
import { formatCost } from './terrain-info';
import { buildHelpCard, encyclopediaGroups, type HelpCard, type HelpContext } from './help';

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls = '', text?: string, ...children: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  for (const c of children) if (c !== null && c !== false && c !== undefined) e.append(c);
  return e;
}

const num = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100));
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** "base → effective" when research changed a stat */
function statVal(v: number, base?: number): string {
  return base !== undefined && Math.abs(base - v) > 1e-9 ? `${num(base)} → ${num(v)}` : num(v);
}

function kv(rows: [string, string | Node][]): HTMLElement {
  const tbl = h('div', 'help-kv');
  for (const [k, v] of rows) tbl.append(h('span', 'help-k', k), typeof v === 'string' ? h('span', 'help-v', v) : v);
  return tbl;
}

function layers(ls: string[]): string {
  return ls.map((l) => t(`help.layer.${l}`)).join(', ');
}

/** The card itself (no modal chrome). */
export function renderHelpCard(card: HelpCard, defs: DefIndex): HTMLElement {
  const root = h('div', 'help-card');
  const kindLabel = card.building ? tOr(`kind.${card.building.kind}`, card.building.kind) : t(`help.kind.${card.kind}`);
  root.append(h('div', 'help-head', undefined,
    h('span', `swatch${card.kind === 'unit' ? ' round' : ''}`, undefined),
    h('h2', 'grow', card.name),
    h('span', 'tag', kindLabel)));
  (root.querySelector('.help-head .swatch') as HTMLElement).style.background = card.color;
  if (card.side) root.append(h('div', 'muted small-text', t('help.forSide', { side: t(`side.${card.side}`) })));
  root.append(card.description
    ? h('p', 'help-desc', card.description)
    : h('p', 'help-desc muted', t('help.noDescription')));

  // availability
  const avail: string[] = [];
  if (card.locked) {
    const by = card.unlockedBy.map((u) => (u.researched ? `${u.name} ✓` : u.name)).join(', ');
    avail.push(card.available ? t('help.unlocked', { by }) : by ? t('help.lockedBy', { by }) : t('help.lockedNoResearch'));
  }
  if (card.unit?.launchFrom) avail.push(t('help.launchFrom', { name: card.unit.launchFrom.name }));
  if (avail.length) root.append(h('div', `help-avail${card.available ? '' : ' locked'}`, avail.join(' · ')));

  // main stats
  const rows: [string, string][] = [
    [t('help.cost'), `${num(card.cost)}$`],
    [t('help.hp'), statVal(card.hp, card.baseHp)],
    [t('help.armor'), card.armor.name],
    [t('help.detection'), t('help.detectionVal', { range: num(card.detectionRange), acc: pct(card.detectionAccuracy) })],
  ];
  if (card.weapons.length) rows.push([t('help.turnRate'), `${num(card.turnRate)}°/${t('unit.s')}`]);
  if (card.weapons.length || card.ammoCapacity > 0) {
    rows.push([t('help.ammo'), card.infiniteAmmo ? t('help.infinite') : card.ammoCapacity > 0 ? num(card.ammoCapacity) : '—']);
  }
  const u = card.unit;
  if (u) {
    rows.push([t('help.movement'), `${t(`help.move.${u.movement}`)} · ${num(u.speed)} ${t('unit.tilesPerS')}`]);
    if (u.mobility) {
      const slow = u.terrain.map((x) => `${x.name} ${formatCost(x.cost)}`).join(' · ');
      rows.push([t('help.mobility'), `${t(`mob.${u.mobility}`)}${slow ? ` — ${slow}` : ''}`]);
    }
    rows.push([t('help.behavior'), tOr(`behavior.${u.behavior}`, u.behavior)]);
    if (u.evasion > 0) rows.push([t('help.evasion'), pct(u.evasion)]);
    if (u.stealth > 0) rows.push([t('help.stealth'), pct(u.stealth)]);
    if (u.cargo > 0) rows.push([t('help.cargo'), num(u.cargo)]);
    if (u.produceTime > 0) rows.push([t('help.produceTime'), `${num(u.produceTime)} ${t('unit.s')}`]);
    if (u.fuel) rows.push([t('help.fuel'), t('help.fuelVal', { cap: num(u.fuel.capacity), use: num(u.fuel.use) }) + (u.fuel.ammoName ? ` (${u.fuel.ammoName})` : '')]);
    if (u.fuelPerShot) rows.push([t('help.fuelPerShot'), num(u.fuelPerShot)]);
    if (u.abilities.length) {
      rows.push([t('help.abilities'), u.abilities.map((a) => {
        const how = a.innate ? t('help.abilityInnate')
          : t('help.abilityResearch', { list: a.grantedBy.map((g) => (g.researched ? `${g.name} ✓` : g.name)).join(', ') });
        return `${t(`help.ability.${a.id}`)} (${how})`;
      }).join('; ')]);
    }
    if (u.canGuard) rows.push([t('help.guards'), t('help.canGuard')]);
    if (u.bounty > 0) rows.push([t('help.bounty'), `${num(u.bounty)}$`]);
    if (u.retreat) {
      const r: string[] = [];
      if (u.retreat.ammo !== null) r.push(u.retreat.ammo === 0 ? t('help.retreatAmmoDry') : t('help.retreatAmmo', { v: pct(u.retreat.ammo) }));
      if (u.retreat.fuel !== null) r.push(t('help.retreatFuel', { v: pct(u.retreat.fuel) }));
      if (u.retreat.hp !== null) r.push(t('help.retreatHp', { v: pct(u.retreat.hp) }));
      rows.push([t('help.retreat'), r.length ? r.join('; ') : t('help.retreatNever')]);
    }
  }
  const s = card.structure;
  if (s) {
    rows.push([t('help.buildTime'), `${num(s.buildTime)} ${t('unit.s')}`]);
    if (s.crew > 0) rows.push([t('help.crew'), t('help.crewVal', { n: s.crew })]);
    if (s.materials > 0) rows.push([t('help.materials'), num(s.materials)]);
    if (s.camouflage) rows.push([t('help.camouflage'), t('help.camouflageVal')]);
  }
  const b0 = card.building;
  if (b0 && b0.income > 0) rows.push([t('help.income'), t('str.incomeVal', { v: num(b0.income) })]);
  if (b0?.needsResource) rows.push([t('help.needsResource'), t('help.needsResourceVal')]);
  if (s?.maxGuards !== undefined && s.maxGuards > 0) rows.push([t('help.guards'), t('help.guardsVal', { n: s.maxGuards })]);
  const b = card.building;
  if (b) {
    rows.push([t('help.footprint'), `${b.w}×${b.h}`]);
    if (b.productionRate > 0 && b.produces.length) rows.push([t('help.production'), `${num(b.productionRate)} ${t('unit.perS')}: ${b.produces.map((p) => p.name).join(', ')}`]);
    if (b.storage > 0) rows.push([t('help.storage'), num(b.storage)]);
    if (b.truck) rows.push([t('help.trucks'), `${b.truck.count} × ${b.truck.name}`]);
    if (b.engineer) rows.push([t('help.engineers'), `${b.engineer.count} × ${b.engineer.name}`]);
    if (b.rearmRate > 0) rows.push([t('help.rearmRate'), `${num(b.rearmRate)} ${t('unit.perS')}`]);
    if (b.launches.length) rows.push([t('help.launches'), b.launches.map((x) => x.name).join(', ')]);
  }
  root.append(kv(rows));

  // weapons
  if (card.weapons.length) {
    root.append(h('h3', '', t('help.weapons')));
    for (const w of card.weapons) {
      const box = h('div', 'help-weapon');
      box.append(h('div', 'row', undefined, h('strong', 'grow', w.name), h('span', 'muted small-text', t('help.targets', { what: layers(w.targets) }))));
      const range = w.minRange > 0 ? `${num(w.minRange)}–${num(w.range)}` : num(w.range);
      const wr: [string, string][] = [
        [t('help.range'), `${range} ${t('unit.tiles')}`],
        [t('help.reload'), `${num(w.reload)} ${t('unit.s')}`],
        [t('help.accuracy'), pct(w.accuracy)],
        [t('help.dps'), num(w.dps)],
      ];
      if (w.projectileSpeed === 0) wr.push([t('help.projectile'), t('help.hitscan')]);
      else wr.push([t('help.projectile'), `${num(w.projectileSpeed)} ${t('unit.tilesPerS')}`]);
      if (w.ammoPerShot !== 1) wr.push([t('help.ammoPerShot'), num(w.ammoPerShot)]);
      if (w.indirect) {
        wr.push([t('help.indirect'), t('help.indirectVal')]);
        wr.push([t('help.scatter'), t('help.scatterVal', { own: num(w.indirect.scatter), spotter: num(w.indirect.spotter), blind: num(w.indirect.blind) })]);
        if (w.minRange > 0) wr.push([t('help.minRange'), `${num(w.minRange)} ${t('unit.tiles')}`]);
        if (w.indirect.friendlyFire) wr.push([t('help.friendlyFire'), [t('help.friendlyFireVal'), artilleryNotesText({ friendlyDugInMul: w.indirect.friendlyDugInMul, autoTargetClearance: w.indirect.autoTargetClearance })].filter(Boolean).join(' ')]);
      }
      box.append(kv(wr));
      const al = h('div', 'help-ammo');
      for (const a of w.ammo) {
        const ad = defs.ammoTypes.get(a.id);
        const chip = h('span', 'chip', undefined, h('span', 'swatch round'), `${a.name}: ${num(a.damage)}${a.splash > 0 ? ` · ${t('help.splash', { r: num(a.splash) })}` : ''}`);
        (chip.firstElementChild as HTMLElement).style.background = ad?.color ?? '#fc0';
        const vs = Object.entries(a.vsArmor).map(([k, v]) => `${defs.armorClasses.get(k)?.name ?? k} ×${num(v)}`);
        if (vs.length) chip.title = vs.join(', ');
        al.append(chip);
      }
      box.append(al);
      root.append(box);
    }
  }

  // effectiveness vs armor classes
  if (card.vsArmor.length) {
    root.append(h('h3', '', t('help.vsArmor')));
    const tbl = h('div', 'help-armor');
    for (const r of card.vsArmor) {
      const cls = r.mul === 0 ? 'none' : r.mul > 1.05 ? 'good' : r.mul < 0.95 ? 'bad' : '';
      tbl.append(h('span', '', r.name), h('span', `help-mul ${cls}`, `×${num(r.mul)}`), h('span', 'muted small-text', t('help.dpsVal', { v: num(r.dps) })));
    }
    root.append(tbl);
  }
  if (card.weakTo.length) {
    root.append(h('div', 'help-weak small-text', t('help.weakTo', { list: card.weakTo.map((w) => `${w.name} ×${num(w.mul)}`).join(', ') })));
  }
  if (card.structure?.upgrades.length) {
    root.append(h('div', 'muted small-text', t('help.localUpgrades', { list: card.structure.upgrades.map((x) => `${x.name} (${x.cost}$)`).join(', ') })));
  }
  return root;
}

export interface HelpSource {
  world: World;
  defs: DefIndex;
  /** live state; research of `side` is applied */
  state?: GameState;
  side: Side | null;
}

interface ModalHandle { close(): void }

function modal(cls: string, build: (box: HTMLElement, close: () => void) => void, onClose?: () => void): ModalHandle {
  const overlay = h('div', 'modal-overlay');
  const box = h('div', `modal panel ${cls}`);
  overlay.append(box);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unsub();
    overlay.remove();
    onClose?.();
  };
  const render = () => { box.replaceChildren(); build(box, close); };
  const unsub = onLangChange(render);
  render();
  overlay.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') close(); });
  overlay.addEventListener('keyup', (e) => e.stopPropagation());
  overlay.addEventListener('mousedown', (e) => { e.stopPropagation(); if (e.target === overlay) close(); });
  overlay.addEventListener('wheel', (e) => e.stopPropagation());
  overlay.tabIndex = -1;
  document.body.append(overlay);
  overlay.focus();
  return { close };
}

function closeBtn(close: () => void): HTMLButtonElement {
  const b = h('button', 'small ghost', '×');
  b.title = t('ui.close');
  b.addEventListener('click', close);
  return b;
}

/** Help card of one def in a modal. Returns a function that closes it. */
export function openHelpCard(src: HelpSource, defId: string, onClose?: () => void): () => void {
  const m = modal('help-modal', (box, close) => {
    const ctx: HelpContext = { world: src.world, defs: src.defs, state: src.state };
    const card = buildHelpCard(ctx, defId, src.side);
    box.append(h('div', 'row end', undefined, closeBtn(close)));
    box.append(card ? renderHelpCard(card, src.defs) : h('div', 'muted', defId));
  }, onClose);
  return m.close;
}

const ARTILLERY_GUIDE = '__artillery';

/** Encyclopedia: every tower / unit / building of the world, grouped; the picked one's card on the right. */
export function openEncyclopedia(src: HelpSource, onClose?: () => void, initialId?: string): () => void {
  let picked = initialId ?? src.world.towers[0]?.id ?? src.world.units[0]?.id ?? src.world.buildings[0]?.id ?? '';
  const m = modal('encyclopedia', (box, close) => {
    box.append(h('div', 'row', undefined, h('h2', 'grow', t('help.encyclopedia')), h('span', 'muted small-text', locMeta(src.world.meta, 'name')), closeBtn(close)));
    const body = h('div', 'enc-body');
    const list = h('div', 'enc-list');
    const cardBox = h('div', 'enc-card');
    const showCard = () => {
      if (picked === ARTILLERY_GUIDE) {
        cardBox.replaceChildren(h('h3', '', t('help.artillery.title')), h('p', '', t('help.artillery.body')));
        for (const b of list.querySelectorAll<HTMLElement>('.enc-item')) b.classList.toggle('active', b.dataset.id === picked);
        return;
      }
      const card = buildHelpCard({ world: src.world, defs: src.defs, state: src.state }, picked, src.side);
      cardBox.replaceChildren(card ? renderHelpCard(card, src.defs) : h('div', 'muted', t('help.pick')));
      for (const b of list.querySelectorAll<HTMLElement>('.enc-item')) b.classList.toggle('active', b.dataset.id === picked);
    };
    if (src.world.weapons.some((w) => w.indirect)) {
      const b = h('button', 'enc-item', undefined, h('span', 'grow', t('help.artillery.title')));
      b.dataset.id = ARTILLERY_GUIDE;
      b.addEventListener('click', () => { picked = ARTILLERY_GUIDE; showCard(); });
      list.append(b);
    }
    for (const g of encyclopediaGroups(src.world)) {
      list.append(h('h4', '', t(`help.group.${g.kind}`)));
      for (const e of g.entries) {
        const b = h('button', 'enc-item', undefined, h('span', `swatch${g.kind === 'unit' ? ' round' : ''}`), h('span', 'grow', e.name), e.locked ? h('span', 'muted small-text enc-lock', t('arcade.locked')) : null);
        (b.firstElementChild as HTMLElement).style.background = e.color;
        b.dataset.id = e.id;
        b.addEventListener('click', () => { picked = e.id; showCard(); });
        list.append(b);
      }
    }
    body.append(list, cardBox);
    box.append(body);
    showCard();
  }, onClose);
  return m.close;
}

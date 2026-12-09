/// <reference types="vite/client" />
/**
 * Simple mode (phase 10b): rules.infiniteAmmo + rules.roles.
 *  - ready levels src/content/simple/*.json in two series by the player's role: Defense (structures) and Assault (units);
 *    progress in localStorage `td.simple.v1`, unlocked like the arcade (within each series);
 *  - "any world": the demo or an arcade level, transformed at launch (simpleWorld) with the role the player picks.
 */
import type { World } from '../core/schema';
import { arcadeLevels, isLevelOpen, levelsFrom, loadProgress, markCompleted, type ArcadeLevel, type ArcadeProgress } from './arcade';
import { getDefaultWorld } from './sim-factory';
import { locMeta, t } from '../i18n';
import { btn, h } from './dom';
import { langSwitcher } from './lang-switch';

export const SIMPLE_KEY = 'td.simple.v1';
export type SimpleRole = 'structures' | 'units';
export type SimpleSeries = 'defense' | 'assault';

const files = import.meta.glob('../content/simple/*.json', { eager: true, import: 'default' }) as Record<string, unknown>;

let cache: ArcadeLevel[] | null = null;
export function simpleLevels(): ArcadeLevel[] {
  return (cache ??= levelsFrom(files));
}

/** Series of a level by the player's role (an invalid level goes by its file name). */
export function seriesOf(lv: ArcadeLevel): SimpleSeries {
  if (lv.world) return lv.world.rules.roles.player === 'units' ? 'assault' : 'defense';
  return /assault/.test(lv.id) ? 'assault' : 'defense';
}

/** Levels split into the two series, each in file-name order. */
export function simpleSeries(levels: ArcadeLevel[] = simpleLevels()): Record<SimpleSeries, ArcadeLevel[]> {
  return { defense: levels.filter((l) => seriesOf(l) === 'defense'), assault: levels.filter((l) => seriesOf(l) === 'assault') };
}

/** The next level of the same series after `id`, if any. */
export function nextInSeries(id: string, levels: ArcadeLevel[] = simpleLevels()): ArcadeLevel | undefined {
  const lv = levels.find((l) => l.id === id);
  if (!lv) return undefined;
  const list = simpleSeries(levels)[seriesOf(lv)];
  return list[list.indexOf(lv) + 1];
}

/** "Any world" in simple mode: a copy with infinite ammo and the player's role (the enemy's role is kept). */
export function simpleWorld(world: World, role: SimpleRole): World {
  const w = structuredClone(world);
  w.rules.infiniteAmmo = true;
  w.rules.roles = { ...w.rules.roles, player: role };
  return w;
}

export function loadSimpleProgress(): ArcadeProgress {
  return loadProgress(undefined, SIMPLE_KEY);
}
export function markSimpleCompleted(id: string): void {
  markCompleted(id, undefined, SIMPLE_KEY);
}

// ---------------------------------------------------------------- screen

export interface SimpleScreenOptions {
  onBack(): void;
  /** start a ready level by id */
  playLevel(id: string): void;
  /** start a transformed world (simpleWorld) */
  playCustom(world: World): void;
}

/** "Any world" choice, kept while the app runs (survives a language switch / coming back from a game). */
const custom: { world: string; role: SimpleRole } = { world: 'demo', role: 'structures' };

export function simpleScreen(o: SimpleScreenOptions): HTMLElement {
  const menu = h('div', { class: 'menu arcade-menu simple-menu' });
  menu.append(h('div', { class: 'row arcade-head' }, h('h1', { class: 'grow', text: t('simple.title') }), langSwitcher()));
  menu.append(h('div', { class: 'muted', text: t('simple.intro') }));
  const progress = loadSimpleProgress();
  const series = simpleSeries();
  for (const s of ['defense', 'assault'] as const) {
    const levels = series[s];
    const done = levels.filter((l) => progress.completed.includes(l.id)).length;
    menu.append(h('div', { class: 'row arcade-head' },
      h('h3', { class: 'grow', text: t(`simple.${s}`), title: t(`simple.${s}Tip`) }),
      levels.length ? h('span', { class: 'muted small-text', text: t('arcade.progress', { done, total: levels.length }) }) : null));
    if (!levels.length) { menu.append(h('div', { class: 'muted', text: t('simple.none') })); continue; }
    const list = h('div', { class: 'arcade-list' });
    levels.forEach((lv, i) => {
      const open = isLevelOpen(levels, i, progress);
      const completed = progress.completed.includes(lv.id);
      const info = h('div', { class: 'grow-col' }, h('div', { class: 'arcade-name', text: lv.world ? locMeta(lv.world.meta, 'name') : lv.id }));
      if (lv.world) {
        const desc = locMeta(lv.world.meta, 'description');
        if (desc) info.append(h('div', { class: 'muted small-text', text: desc }));
      } else {
        info.append(h('div', { class: 'menu-error small-text', text: t('arcade.invalid', { errors: lv.errors.slice(0, 2).join('; ') }) }));
      }
      const status = h('span', { class: `tag${completed ? ' good' : ''}`, text: completed ? t('arcade.completed') : open ? t('arcade.open') : t('arcade.locked') });
      const play = btn(completed ? t('arcade.replay') : t('arcade.play'), () => o.playLevel(lv.id), {
        class: completed ? '' : 'primary', disabled: !open || !lv.world,
      });
      list.append(h('div', { class: `arcade-level${open ? '' : ' locked'}${completed ? ' done' : ''}` }, info, status, play));
    });
    menu.append(list);
  }

  // any world + role
  const worlds: [string, string, () => World | undefined][] = [
    ['demo', t('simple.demo'), () => getDefaultWorld().world],
    ...arcadeLevels().filter((l) => l.world).map((l): [string, string, () => World | undefined] => [`arcade:${l.id}`, locMeta(l.world!.meta, 'name'), () => l.world]),
  ];
  if (!worlds.some(([id]) => id === custom.world)) custom.world = 'demo';
  const worldSel = h('select');
  for (const [id, name] of worlds) { const op = h('option', { text: name }); op.value = id; worldSel.append(op); }
  worldSel.value = custom.world;
  worldSel.addEventListener('change', () => { custom.world = worldSel.value; });
  const roleSel = h('select');
  for (const r of ['structures', 'units'] as const) { const op = h('option', { text: t(`role.${r}`) }); op.value = r; roleSel.append(op); }
  roleSel.value = custom.role;
  roleSel.addEventListener('change', () => { custom.role = roleSel.value === 'units' ? 'units' : 'structures'; });
  const go = btn(t('arcade.play'), () => {
    const w = worlds.find(([id]) => id === custom.world)?.[2]();
    if (w) o.playCustom(simpleWorld(w, custom.role));
  }, { class: 'primary' });
  menu.append(
    h('div', { class: 'row arcade-head' }, h('h3', { class: 'grow', text: t('simple.custom'), title: t('simple.customTip') })),
    h('div', { class: 'muted small-text', text: t('simple.customTip') }),
    h('div', { class: 'menu-options' },
      h('span', { class: 'muted', text: t('simple.world') }), worldSel,
      h('span', { class: 'muted', text: t('simple.role') }), roleSel),
    h('div', { class: 'menu-buttons' }, go),
  );

  menu.append(h('div', { class: 'menu-buttons' }, btn(t('ui.back'), o.onBack, { class: 'ghost' })));
  return menu;
}

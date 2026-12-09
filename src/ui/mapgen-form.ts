/**
 * Map generator form + live minimap preview (phase 11b), shared by the "Random map" screen and the editor's
 * "Generate…" dialog. Options persist in localStorage `td.mapgen.v1`.
 */
import type { World } from '../core/schema';
import { DEFAULT_MAPGEN_OPTIONS, MAPGEN_LIMITS, drawWorldPreview, generateWorldDetailed, normalizeOptions, type MapGenOptions } from '../mapgen';
import { t } from '../i18n';
import { btn, h } from './dom';

export const MAPGEN_KEY = 'td.mapgen.v1';

export function loadMapgenOptions(): MapGenOptions {
  try {
    return normalizeOptions({ ...DEFAULT_MAPGEN_OPTIONS, ...(JSON.parse(localStorage.getItem(MAPGEN_KEY) ?? '{}') as Partial<MapGenOptions>) });
  } catch {
    return { ...DEFAULT_MAPGEN_OPTIONS };
  }
}
export function saveMapgenOptions(o: MapGenOptions): void {
  try { localStorage.setItem(MAPGEN_KEY, JSON.stringify(o)); } catch { /* no storage */ }
}
export const randomSeed = (): number => 1 + Math.floor(Math.random() * 999_999);

/** The options form; `onChange` gets normalized options after every edit. */
export function mapgenForm(initial: MapGenOptions, onChange: (o: MapGenOptions) => void): HTMLElement {
  const o: MapGenOptions = { ...initial };
  const grid = h('div', { class: 'menu-options mg-form' });
  const fire = () => { Object.assign(o, normalizeOptions(o)); onChange({ ...o }); };

  const num = (key: 'seed' | 'width' | 'height' | 'lanes' | 'bridges' | 'deposits' | 'startMoney' | 'income', label: string, lo: number, hi: number, step = 1): HTMLInputElement => {
    const i = h('input');
    i.type = 'number'; i.min = String(lo); i.max = String(hi); i.step = String(step);
    i.value = String(o[key]);
    i.addEventListener('input', () => { if (i.value !== '' && Number.isFinite(Number(i.value))) { o[key] = Number(i.value); fire(); } });
    i.addEventListener('change', () => { i.value = String(normalizeOptions(o)[key]); });
    grid.append(h('span', { class: 'muted', text: label }), i);
    return i;
  };
  const sel = <K extends 'symmetry' | 'waves'>(key: K, label: string, values: MapGenOptions[K][], text: (v: MapGenOptions[K]) => string) => {
    const s = h('select');
    for (const v of values) { const op = h('option', { text: text(v) }); op.value = v; s.append(op); }
    s.value = o[key];
    s.addEventListener('change', () => { o[key] = s.value as MapGenOptions[K]; fire(); });
    grid.append(h('span', { class: 'muted', text: label }), s);
  };
  const check = (key: 'rivers', label: string) => {
    const c = h('input');
    c.type = 'checkbox'; c.checked = o[key];
    c.addEventListener('change', () => { o[key] = c.checked; fire(); });
    grid.append(h('span', { class: 'muted', text: label }), h('label', { class: 'check' }, c));
  };

  const L = MAPGEN_LIMITS;
  const seed = num('seed', t('mg.seed'), 0, 2 ** 31 - 1);
  const dice = btn(t('mg.dice'), () => { o.seed = randomSeed(); seed.value = String(o.seed); fire(); }, { title: t('mg.diceTip') });
  const seedCell = h('span', { class: 'mg-seed' });
  seed.replaceWith(seedCell);
  seedCell.append(seed, dice);
  num('width', t('mg.width'), L.width[0], L.width[1]);
  const height = num('height', t('mg.height'), L.height[0], L.height[1]);
  height.title = t('mg.heightTip');
  sel('symmetry', t('mg.symmetry'), ['mirror', 'rotate'], (v) => t(`mg.sym.${v}`));
  num('lanes', t('mg.lanes'), L.lanes[0], L.lanes[1]);
  check('rivers', t('mg.rivers'));
  num('bridges', t('mg.bridges'), L.bridges[0], L.bridges[1]).title = t('mg.bridgesTip');
  const obs = h('input');
  obs.type = 'range'; obs.min = '0'; obs.max = '100'; obs.value = String(Math.round(o.obstacles * 100));
  obs.addEventListener('input', () => { o.obstacles = Number(obs.value) / 100; fire(); });
  grid.append(h('span', { class: 'muted', text: t('mg.obstacles') }), obs);
  num('deposits', t('mg.deposits'), L.deposits[0], L.deposits[1]).title = t('mg.depositsTip');
  num('startMoney', t('mg.startMoney'), L.startMoney[0], L.startMoney[1], 50);
  num('income', t('mg.income'), L.income[0], L.income[1], 0.5);
  sel('waves', t('mg.waves'), ['mirrored', 'none'], (v) => t(`mg.waves.${v}`));
  return grid;
}

export interface MapgenPreview {
  el: HTMLElement;
  /** Generates from `base` and draws the minimap; returns the world, or null (the reason is shown instead). */
  update(base: World, o: MapGenOptions): World | null;
}

export function mapgenPreview(): MapgenPreview {
  const canvas = h('canvas', { class: 'mg-preview' });
  const note = h('div', { class: 'muted small-text mg-note' });
  const el = h('div', { class: 'mg-preview-box' }, canvas, note);
  return {
    el,
    update(base, o) {
      try {
        const { world, info } = generateWorldDetailed(base, o);
        drawWorldPreview(canvas, world, 320);
        canvas.style.display = '';
        note.classList.remove('menu-error');
        note.textContent = `${world.map.width}x${world.map.height}` + (info.attempts > 1 ? ` · ${t('mg.retried', { seed: info.seed })}` : '');
        return world;
      } catch (e) {
        canvas.style.display = 'none';
        note.classList.add('menu-error');
        note.textContent = t('mg.failed', { msg: (e as Error).message });
        return null;
      }
    },
  };
}

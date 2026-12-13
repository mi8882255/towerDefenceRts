/**
 * UI localisation (phase 8d): `t(key, params)` over per-language dictionaries, language in
 * localStorage (`td.lang.v1`), default from the browser language (uk / ru / else en).
 * A key missing in the current language falls back to English, then to the key itself.
 * Texts of the world (def names / descriptions, meta) come from their `loc` field: `locName`,
 * `locDesc`, `locMeta`. Pure module: works without DOM / localStorage (tests, Node).
 */
import { UI_DICT } from './dict-ui';
import { EDITOR_DICT } from './dict-editor';
import { ORDERS_DICT } from './dict-orders';
import { FOG_DICT } from './dict-fog';
import { SIMPLE_DICT } from './dict-simple';
import { MAPGEN_DICT } from './dict-mapgen';
import { UI12_DICT } from './dict-ui12';
import { UI13_DICT } from './dict-ui13';
import { UI14_DICT } from './dict-ui14';
import { UI15_DICT } from './dict-ui15';
import { UI16_DICT } from './dict-ui16';
import { UI17_DICT } from './dict-ui17';
import { UI18_DICT } from './dict-ui18';
import { UI20_DICT } from './dict-ui20';
import { UI22_DICT } from './dict-ui22';
import { UI23_DICT } from './dict-ui23';
import { UI24_DICT } from './dict-ui24';
import { UI25_DICT } from './dict-ui25';
import { UI25D_DICT } from './dict-ui25d';

export type Lang = 'en' | 'ru' | 'uk';
export const LANGS: readonly Lang[] = ['en', 'ru', 'uk'];
/** Language names shown in the switcher (each in its own language). */
export const LANG_NAMES: Record<Lang, string> = { en: 'English', ru: 'Русский', uk: 'Українська' };
export const LANG_KEY = 'td.lang.v1';

export type Dict = Record<string, string>;
export type DictSet = Record<Lang, Dict>;

const DICTS: DictSet = { en: {}, ru: {}, uk: {} };
for (const set of [UI_DICT, EDITOR_DICT, ORDERS_DICT, FOG_DICT, SIMPLE_DICT, MAPGEN_DICT, UI12_DICT, UI13_DICT, UI14_DICT, UI15_DICT, UI16_DICT, UI17_DICT, UI18_DICT, UI20_DICT, UI22_DICT, UI23_DICT, UI24_DICT, UI25_DICT, UI25D_DICT]) for (const l of LANGS) Object.assign(DICTS[l], set[l]);

/** All dictionaries merged (tests check that ru / uk cover every en key). */
export function dictionaries(): DictSet {
  return DICTS;
}

export function isLang(v: unknown): v is Lang {
  return v === 'en' || v === 'ru' || v === 'uk';
}

/** uk* → uk, ru* → ru (also be/kk browsers, which usually read Russian), anything else → en. */
export function langFromNavigator(navLang: string | undefined): Lang {
  const l = (navLang ?? '').toLowerCase();
  if (l.startsWith('uk')) return 'uk';
  if (l.startsWith('ru') || l.startsWith('be') || l.startsWith('kk')) return 'ru';
  return 'en';
}

/** browser storage only (Node 26 warns on touching its experimental global localStorage) */
function storage(): Storage | null {
  try { return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null; } catch { return null; }
}

function detect(): Lang {
  try {
    const s = storage()?.getItem(LANG_KEY);
    if (isLang(s)) return s;
  } catch { /* no storage */ }
  const nav = (globalThis as { navigator?: { language?: string } }).navigator;
  return langFromNavigator(nav?.language);
}

let current: Lang = detect();
const listeners = new Set<(l: Lang) => void>();

export function getLang(): Lang {
  return current;
}

/** Sets (and remembers) the UI language; listeners re-render their UI. */
export function setLang(l: Lang): void {
  if (!isLang(l) || l === current) return;
  current = l;
  try { storage()?.setItem(LANG_KEY, l); } catch { /* no storage */ }
  if (typeof document !== 'undefined') document.documentElement.lang = l;
  for (const fn of [...listeners]) fn(l);
}

/** Subscribes to language changes; returns the unsubscribe function. */
export function onLangChange(fn: (l: Lang) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export type Params = Record<string, string | number>;

function fill(s: string, params?: Params): string {
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

/** Translated text for `key` in the current language (`{name}` placeholders filled from params). */
export function t(key: string, params?: Params): string {
  return tIn(current, key, params);
}

/** Same as `t` for an explicit language. */
export function tIn(lang: Lang, key: string, params?: Params): string {
  const s = DICTS[lang][key] ?? DICTS.en[key] ?? key;
  return fill(s, params);
}

/** `t(key)` if the dictionary has it, else `fallback` (for open-ended ids, e.g. enum values). */
export function tOr(key: string, fallback: string, params?: Params): string {
  const s = DICTS[current][key] ?? DICTS.en[key];
  return s === undefined ? fallback : fill(s, params);
}

// ---------------------------------------------------------------- texts of the world

type LocEntry = { name?: string; description?: string; briefing?: string };
interface Localizable { name: string; description?: string; loc?: Record<string, LocEntry | undefined> }

function locField(obj: { loc?: Record<string, LocEntry | undefined> }, field: keyof LocEntry, base: string | undefined, lang: Lang): string {
  const v = obj.loc?.[lang]?.[field];
  return typeof v === 'string' && v.trim() !== '' ? v : (base ?? '');
}

/** Localised display name of a def (loc[lang].name, else name). */
export function locName(def: Localizable, lang: Lang = current): string {
  return locField(def, 'name', def.name, lang);
}

/** Localised help text of a def (loc[lang].description, else description, else ''). */
export function locDesc(def: Localizable, lang: Lang = current): string {
  return locField(def, 'description', def.description, lang);
}

export interface MetaLike {
  name: string;
  description?: string;
  briefing?: string;
  loc?: Record<string, LocEntry | undefined>;
}

/** Localised world meta field (meta.loc[lang][field], else the base field). */
export function locMeta(meta: MetaLike, field: 'name' | 'description' | 'briefing', lang: Lang = current): string {
  return locField(meta, field, meta[field], lang);
}

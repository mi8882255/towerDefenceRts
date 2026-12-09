import { describe, expect, it } from 'vitest';
import { dictionaries, langFromNavigator, locDesc, locMeta, locName, tIn } from '../src/i18n';

describe('i18n', () => {
  const d = dictionaries();
  const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

  it('ru and uk cover every en key with the same placeholders', () => {
    for (const lang of ['ru', 'uk'] as const) {
      const missing = Object.keys(d.en).filter((k) => !(k in d[lang]));
      expect(missing, lang).toEqual([]);
      const extra = Object.keys(d[lang]).filter((k) => !(k in d.en));
      expect(extra, lang).toEqual([]);
      for (const k of Object.keys(d.en)) expect(ph(d[lang][k]), `${lang} ${k}`).toBe(ph(d.en[k]));
    }
  });

  it('t fills params and falls back to en, then to the key', () => {
    expect(tIn('en', 'hud.sell', { n: 5 })).toBe('Sell (+5$)');
    expect(tIn('ru', 'hud.sell', { n: 5 })).toBe('Продать (+5$)');
    expect(tIn('uk', 'no.such.key')).toBe('no.such.key');
  });

  it('browser language mapping', () => {
    expect(langFromNavigator('uk-UA')).toBe('uk');
    expect(langFromNavigator('ru')).toBe('ru');
    expect(langFromNavigator('de-DE')).toBe('en');
    expect(langFromNavigator(undefined)).toBe('en');
  });

  it('world texts fall back to base fields', () => {
    const def = { name: 'Tank', description: 'Heavy.', loc: { ru: { name: 'Танк' }, uk: { name: '', description: 'Важкий.' } } };
    expect(locName(def, 'ru')).toBe('Танк');
    expect(locDesc(def, 'ru')).toBe('Heavy.');
    expect(locName(def, 'uk')).toBe('Tank');
    expect(locDesc(def, 'uk')).toBe('Важкий.');
    const meta = { name: 'L1', briefing: 'Build towers.', loc: { uk: { briefing: 'Будуйте вежі.' } } };
    expect(locMeta(meta, 'briefing', 'uk')).toBe('Будуйте вежі.');
    expect(locMeta(meta, 'name', 'uk')).toBe('L1');
    expect(locMeta(meta, 'description', 'en')).toBe('');
  });
});

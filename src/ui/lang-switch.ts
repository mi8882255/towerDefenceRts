/** Language switcher (<select>) used in the main menu, the game top bar and the editor top bar. */
import { LANGS, LANG_NAMES, getLang, setLang, t, type Lang } from '../i18n';

export function langSwitcher(cls = 'lang-switch'): HTMLSelectElement {
  const s = document.createElement('select');
  s.className = cls;
  s.title = t('ui.language');
  for (const l of LANGS) {
    const o = document.createElement('option');
    o.value = l;
    o.textContent = LANG_NAMES[l];
    s.append(o);
  }
  s.value = getLang();
  s.addEventListener('change', () => setLang(s.value as Lang));
  // keep the game's hotkeys away from the control
  s.addEventListener('keydown', (e) => e.stopPropagation());
  s.addEventListener('mousedown', (e) => e.stopPropagation());
  return s;
}

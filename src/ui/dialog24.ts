/** Phase 24b: dialog when the other player is gone (relay peerLeft / connection lost): finish with stats, save, or leave. */
import type { Side } from '../core/schema';
import type { DefIndex, GameState } from '../core/types';
import { scoreVerdict } from '../core/score';
import { t } from '../i18n';
import { btn, h } from './dom';
import { scoreSummary, verdictKey, verdictOf } from './ui24';

export interface DisconnectOptions {
  message: string;
  state: () => GameState;
  defs: DefIndex;
  side: Side | null;
  sideName: (s: Side) => string;
  /** save the game (to continue later), then leave */
  onSave: () => void;
  onLeave: () => void;
}

/** Score table of both sides (also used by the end banner via hud.ts markup rules). */
export function scoreTable(state: GameState, defs: DefIndex, sideName: (s: Side) => string): HTMLElement {
  const row = (cells: string[], tag: 'th' | 'td') => h('tr', {}, ...cells.map((c) => h(tag, { text: c })));
  const rows = [row([t('end24.side'), t('end24.killed'), t('end24.lost'), t('end24.assets'), t('end24.total')], 'th')];
  for (const s of ['player', 'enemy'] as const) {
    const b = scoreSummary(state, defs, s);
    rows.push(row([sideName(s), ...[b.killed, b.lost, b.assets, b.total].map((v) => String(Math.round(v)))], 'td'));
  }
  return h('table', { class: 'end24-table', title: t('end24.scoreTip') }, ...rows);
}

/** Returns a closer. */
export function openDisconnectDialog(o: DisconnectOptions): () => void {
  const overlay = h('div', { class: 'modal-overlay' });
  const box = h('div', { class: 'modal panel' });
  overlay.append(box);
  const close = () => overlay.remove();
  const choose = () => {
    box.replaceChildren(
      h('h2', { text: t('dc24.title') }),
      h('p', { text: `${o.message} ${t('dc24.body')}` }),
      h('div', { class: 'row' },
        btn(t('dc24.finish'), finish, { class: 'primary' }),
        btn(t('dc24.save'), () => { close(); o.onSave(); }),
        btn(t('dc24.leave'), () => { close(); o.onLeave(); }, { class: 'ghost' })),
    );
  };
  const finish = () => {
    const state = o.state();
    const v = verdictOf(scoreVerdict({ defs: o.defs, state }), o.side);
    box.replaceChildren(
      h('h2', { text: t('dc24.summary') }),
      h('div', { class: 'banner-title', text: v ? t(verdictKey(v, 'agreed')) : '' }),
      scoreTable(state, o.defs, o.sideName),
      h('div', { class: 'row' }, btn(t('hud.mainMenu'), () => { close(); o.onLeave(); }, { class: 'primary' })),
    );
  };
  choose();
  for (const ev of ['keydown', 'keyup', 'mousedown'] as const) overlay.addEventListener(ev, (e) => e.stopPropagation());
  document.body.append(overlay);
  return close;
}

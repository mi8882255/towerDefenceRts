/**
 * Phase 24b: planning pause / time limit / "Enough" panel under the top bar. Fully derived from the sim state
 * (so it is right after a load and in lockstep); commands go through `issue`. Rebuilt only when its key changes.
 */
import type { Side } from '../core/schema';
import type { Command } from '../core/types';
import { t } from '../i18n';
import { getLang } from '../i18n';
import { btn, h } from './dom';
import type { SimLike } from './sim-factory';
import { budgetLeft, clock, endView, limitOn, pauseKindKey, pauseView, planningOn, scoreOn, timeLeft } from './ui24';

export interface Plan24Options {
  sim: () => SimLike;
  side: Side | null;
  issue: (cmd: Command) => void;
  /** save the running game to localStorage / download a file (game.ts) */
  save: () => void;
  download: () => void;
  /** localised side name */
  sideName: (s: Side) => string;
}

export class Plan24 {
  readonly root: HTMLElement;
  private key = '';
  private ignoredEnd = false;

  constructor(parent: HTMLElement, private o: Plan24Options) {
    this.root = h('div', { class: 'plan24 hidden' });
    this.root.addEventListener('mousedown', (e) => e.stopPropagation());
    parent.append(this.root);
  }

  destroy(): void {
    this.root.remove();
  }

  /** call every frame; cheap */
  update(): void {
    const { state, world } = this.o.sim();
    const rules = world.rules;
    const me = this.o.side;
    const pOn = planningOn(rules), lOn = limitOn(rules), sOn = scoreOn(rules, state);
    if ((!pOn && !lOn && !sOn) || state.outcome !== 'playing') {
      if (this.key !== 'off') { this.key = 'off'; this.root.classList.add('hidden'); this.root.replaceChildren(); }
      return;
    }
    const pv = pauseView(state, rules, me);
    const ev = endView(state, rules, me);
    if (!ev.otherAsked) this.ignoredEnd = false;
    const left = timeLeft(state, rules);
    const mine = me ? budgetLeft(state, rules, me) : 0;
    const opp = me ? budgetLeft(state, rules, me === 'player' ? 'enemy' : 'player') : 0;
    const key = [getLang(), me, Math.floor(left ?? -1), pOn && Math.floor(mine), pOn && Math.floor(opp), pv.active, pv.kind, pv.by, pv.mineReady, pv.otherReady,
      pv.left === null ? '' : Math.ceil(pv.left), pv.canStart, pv.canAsk, pv.canExtend, pv.incoming, pv.waiting, ev.show, ev.mineAsked, ev.otherAsked, this.ignoredEnd].join('|');
    if (key === this.key) return;
    this.key = key;
    this.root.classList.remove('hidden');
    this.render(pv, ev, left, mine, opp);
  }

  private cmd(c: Command): void {
    this.o.issue(c);
  }

  private render(pv: ReturnType<typeof pauseView>, ev: ReturnType<typeof endView>, left: number | null, mine: number, opp: number): void {
    const me = this.o.side;
    const { rules } = this.o.sim().world;
    const nm = this.o.sideName;
    const other: Side = me === 'player' ? 'enemy' : 'player';
    const strip = h('div', { class: 'plan24-strip panel' });
    if (left !== null) strip.append(h('span', { class: `plan24-limit${left < 300 ? ' warn' : ''}`, text: t('lim24.left', { t: clock(left) }), title: t('lim24.tip') }));
    if (planningOn(rules) && me) strip.append(h('span', { class: 'plan24-budget', text: t('pz24.budget', { mine: clock(mine), other: clock(opp) }), title: t('pz24.budgetTip') }));
    if (me && !pv.active) {
      if (planningOn(rules)) {
        strip.append(btn(t('pz24.start'), () => this.cmd({ type: 'pause', side: me, action: 'start' }), { disabled: !pv.canStart, title: t('pz24.startTip') }));
        if (pv.waiting === 'pause') strip.append(h('span', { class: 'muted small-text', text: t('pz24.askWait') }));
        else strip.append(btn(t('pz24.ask'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'ask' }), { disabled: !pv.canAsk, title: t('pz24.askTip') }));
      }
      if (ev.show && !ev.mineAsked) strip.append(btn(t('end24.btn'), () => this.cmd({ type: 'endByScore', side: me, action: 'ask' }), { class: 'ghost', title: `${t('end24.btn')}: ${t('end24.tip')}` }));
      if (ev.mineAsked) {
        strip.append(h('span', { class: 'muted small-text', text: t('end24.wait') }),
          btn(t('end24.cancel'), () => this.cmd({ type: 'endByScore', side: me, action: 'cancel' }), { class: 'ghost' }));
      }
    }
    const rows: HTMLElement[] = [];
    if (strip.children.length) rows.push(strip);

    if (me && pv.incoming === 'pause' && !pv.active) {
      rows.push(h('div', { class: 'plan24-ask panel' }, h('span', { text: t('pz24.reqPause', { side: nm(other) }) }),
        btn(t('pz24.accept'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'accept' }), { class: 'primary' }),
        btn(t('pz24.decline'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'decline' }), { class: 'ghost' })));
    }
    if (me && ev.otherAsked && !ev.mineAsked && !this.ignoredEnd) {
      rows.push(h('div', { class: 'plan24-ask panel' }, h('span', { text: t('end24.incoming', { side: nm(other) }) }),
        btn(t('end24.agree'), () => this.cmd({ type: 'endByScore', side: me, action: 'ask' }), { class: 'primary' }),
        btn(t('pz24.ignore'), () => { this.ignoredEnd = true; }, { class: 'ghost' })));
    }

    if (pv.active && pv.kind) {
      const p = this.o.sim().state.pause!;
      const ban = h('div', { class: `plan24-banner panel ${pv.kind}` });
      const head = h('div', { class: 'plan24-head' }, h('b', { text: t(pauseKindKey(pv.kind)) }));
      if (pv.by) head.append(h('span', { class: 'muted', text: t('pz24.by', { side: nm(pv.by) }) }));
      if (pv.left !== null) head.append(h('span', { class: 'plan24-left', text: t('pz24.left', { t: clock(pv.left) }) }));
      ban.append(head);
      const rd = (s: Side) => (p.ready[s] ? t('pz24.isReady') : t('pz24.notReady'));
      const ready = h('div', { class: 'plan24-ready small-text' });
      if (me) ready.append(h('span', { class: p.ready[me] ? 'good' : '', text: `${t('pz24.you')}: ${rd(me)}` }), h('span', { class: p.ready[other] ? 'good' : '', text: `${t('pz24.opp')}: ${rd(other)}` }));
      else for (const s of ['player', 'enemy'] as const) ready.append(h('span', { class: p.ready[s] ? 'good' : '', text: `${nm(s)}: ${rd(s)}` }));
      ban.append(ready);
      if (me) {
        const row = h('div', { class: 'row' });
        if (pv.canReady) row.append(btn(pv.kind === 'resume' ? t('pz24.ready') : t('pz24.cont'), () => this.cmd({ type: 'pause', side: me, action: 'ready' }), { class: 'primary', title: t('pz24.contTip') }));
        if (pv.canUnready) row.append(btn(t('pz24.unready'), () => this.cmd({ type: 'pause', side: me, action: 'unready' }), { title: t('pz24.unreadyTip') }));
        if (pv.canExtend) row.append(btn(t('pz24.extend'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'ask' }), { title: t('pz24.extendTip') }));
        if (pv.waiting === 'extend') row.append(h('span', { class: 'muted small-text', text: t('pz24.extendWait') }));
        row.append(btn(t('sv24.save'), () => this.o.save(), { class: 'ghost', title: t('sv24.saveTip') }),
          btn(t('sv24.download'), () => this.o.download(), { class: 'ghost' }));
        ban.append(row);
        if (pv.incoming === 'extend') {
          ban.append(h('div', { class: 'plan24-ask' }, h('span', { text: t('pz24.reqExtend', { side: nm(other) }) }),
            btn(t('pz24.accept'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'accept' }), { class: 'primary' }),
            btn(t('pz24.decline'), () => this.cmd({ type: 'pauseRequest', side: me, action: 'decline' }), { class: 'ghost' })));
        }
      }
      rows.push(ban);
    }
    this.root.replaceChildren(...rows);
  }
}

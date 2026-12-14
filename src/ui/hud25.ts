/**
 * Phase 25b: formations panel (create from selection, tasks, members) and the operations (triggers) editor.
 * Fully derived from sim state (state.formations / state.triggers); every change is a command through `issue`.
 * Rebuilt only when its key changes, and never while a text field inside has the focus.
 */
import type { RulesDef, Side } from '../core/schema';
import type { Command, Formation, GameState } from '../core/types';
import { getLang, locName, t } from '../i18n';
import { localizeReason } from '../i18n/reasons';
import { loadAiSettings } from '../ai/settings';
import { mapCreated, planFromText, stage1, stage2, type PlanStep } from '../ai/plan-llm';
import type { HttpTransport } from '../ai/transport';
import { btn, h } from './dom';
import { describeStep } from './plan25';
import type { SimLike } from './sim-factory';
import {
  COND_TYPES, STATUS_TONE, NAME_MAX, addMembersCommand, joinCommand, moveGoalOf, nameTooLong, removeMembersCommand, visibleTriggers, TASK_TYPES, aliveMembers, createCommand, defaultName, draftOfTask, formationsOf, formationsOn, membersCommand,
  nameLookup, newTaskDraft, newTriggerDraft, renameCommand, taskFromDraft, taskSummary, triggerFromDraft, triggerText, triggersOf,
  type CondKind, type DraftCtx, type TaskDraft, type TaskKind, type TriggerDraft,
} from './ui25';

export interface Forms25Options {
  sim: () => SimLike;
  side: Side | null;
  issue: (cmd: Command) => void;
  getSelection: () => readonly number[];
  setSelection: (ids: number[]) => void;
  /** next map click gives a point (null cancels) */
  pickPoint: (cb: ((x: number, y: number) => void) | null) => void;
  isPicking: () => boolean;
  centerOn: (x: number, y: number) => void;
  toast: (msg: string, kind?: 'info' | 'warn' | 'good') => void;
  /** 25d: HTTP transport for the plan request (tests); default = app transport */
  transport?: HttpTransport;
}

/** 25d: text -> plan state */
interface PlanUi {
  text: string;
  busy: boolean;
  error: string;
  plan: { steps: PlanStep[]; dropped: string[]; notes: string; nameOfVirtual: (id: number) => string | undefined } | null;
  chosen: Set<number>;
  /** stage 1 sent, waiting for the new formations to appear */
  applying: { before: Set<number>; chosen: Set<number>; steps: PlanStep[]; since: number } | null;
  seq: number;
}

export class Forms25 {
  readonly root: HTMLElement;
  private key = '';
  private open = false;
  private version = 0;
  private nameDraft = '';
  private renaming: number | null = null;
  private taskEdit: { fid: number; draft: TaskDraft } | null = null;
  private trig: TriggerDraft | null = null;
  /** 25e: show fired operations too */
  private showDone = false;
  /** map overlay of the formations (renderer) on / off */
  overlayOn = true;
  private lastSel = -1;
  private pl: PlanUi = { text: '', busy: false, error: '', plan: null, chosen: new Set(), applying: null, seq: 0 };

  constructor(parent: HTMLElement, private o: Forms25Options) {
    this.root = h('div', { class: 'fm25 hidden' });
    this.root.addEventListener('mousedown', (e) => e.stopPropagation());
    parent.append(this.root);
  }

  destroy(): void { this.root.remove(); }

  toggle(): void { this.open = !this.open; this.bump(); }

  private bump(): void { this.version++; }

  /** call every frame; cheap */
  update(): void {
    const { state, world } = this.o.sim();
    const side = this.o.side;
    if (!side || !formationsOn(world.rules)) {
      if (this.key !== 'off') { this.key = 'off'; this.root.classList.add('hidden'); this.root.replaceChildren(); }
      return;
    }
    const fs = formationsOf(state, side), ts = triggersOf(state, side);
    this.pollApply(side);
    const sel = this.o.getSelection();
    const key = [getLang(), this.version, this.open, this.o.isPicking(), this.overlayOn, this.showDone, state.time >= 0 && this.trig ? 'T' : '',
      this.open ? sel.length : '', this.pl.busy, this.pl.plan ? 'P' : '', this.pl.error,
      fs.map((f) => `${f.id}:${f.name}:${f.status}:${f.unitIds.length}:${aliveMembers(state, f).length}:${f.task ? JSON.stringify(f.task) : ''}:${f.note ?? ''}`).join(','),
      ts.map((x) => `${x.id}:${x.firedAt ?? ''}`).join(',')].join('|');
    if (key === this.key) return;
    const ae = document.activeElement;
    if (ae && this.root.contains(ae) && ((ae instanceof HTMLInputElement && ae.type === 'text') || ae instanceof HTMLTextAreaElement)) return; // typing
    this.key = key;
    this.lastSel = sel.length;
    this.root.classList.remove('hidden');
    this.render(side);
  }

  private cmd(c: Command): void { this.o.issue(c); this.bump(); }

  private apply(r: { ok: true; value: Command } | { ok: false; err: string }): boolean {
    if (!r.ok) { this.o.toast(t(r.err), 'warn'); return false; }
    this.cmd(r.value);
    return true;
  }

  private render(side: Side): void {
    const sim = this.o.sim();
    const { state, world } = sim;
    const fs = formationsOf(state, side);
    const nm = nameLookup(fs);
    const head = h('div', { class: 'fm25-head' });
    head.append(btn(`${t('fm25.title')} (${fs.length})`, () => this.toggle(), { class: this.open ? 'primary' : '', title: t('fm25.titleTip') }));
    if (!this.open) { this.root.replaceChildren(head); return; }
    const overlay = h('label', { class: 'small-text fm25-ov', title: t('fm25.overlayTip') });
    const cb = h('input') as HTMLInputElement;
    cb.type = 'checkbox'; cb.checked = this.overlayOn;
    cb.addEventListener('change', () => { this.overlayOn = cb.checked; this.bump(); });
    overlay.append(cb, ` ${t('fm25.overlay')}`);
    head.append(overlay);

    const body = h('div', { class: 'fm25-body panel' });
    // create row
    const nameIn = h('input') as HTMLInputElement;
    nameIn.type = 'text';
    nameIn.placeholder = defaultName(fs.map((f) => f.name));
    nameIn.value = this.nameDraft;
    const warn = this.nameWarn(nameIn);
    nameIn.addEventListener('input', () => { this.nameDraft = nameIn.value; warn.update(); });
    const create = () => {
      const name = this.nameDraft.trim() || nameIn.placeholder;
      if (this.apply(createCommand(side, name, this.o.getSelection(), state, world.rules))) this.nameDraft = '';
    };
    nameIn.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') create(); });
    body.append(h('div', { class: 'row' }, nameIn, btn(t('fm25.create'), create, { class: 'primary', title: t('fm25.createTip') })), warn.el);

    body.append(this.planSection(side));
    if (!fs.length) body.append(h('div', { class: 'muted small-text', text: t('fm25.empty') }));
    fs.forEach((f, i) => body.append(this.formationRow(side, f, i, fs, nm)));

    body.append(this.opsSection(side, fs, nm));
    this.root.replaceChildren(head, body);
  }

  private formationRow(side: Side, f: Formation, i: number, fs: readonly Formation[], nm: (id: number) => string): HTMLElement {
    const { state } = this.o.sim();
    const alive = aliveMembers(state, f).length;
    const row = h('div', { class: `fm25-row ${STATUS_TONE[f.status]}` });
    const title = h('div', { class: 'fm25-title' });
    if (this.renaming === f.id) {
      const inp = h('input') as HTMLInputElement;
      inp.type = 'text'; inp.value = f.name;
      const warn = this.nameWarn(inp);
      inp.addEventListener('input', () => warn.update());
      const done = () => { const r = renameCommand(side, f, inp.value, state); this.renaming = null; if (r.ok) this.cmd(r.value); else { this.o.toast(t(r.err), 'warn'); this.bump(); } };
      inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(); else if (e.key === 'Escape') { this.renaming = null; this.bump(); } });
      title.append(inp, btn('OK', done), warn.el);
      setTimeout(() => inp.focus(), 0);
    } else {
      const nameEl = h('b', { class: 'fm25-name', text: `${i < 9 ? `${i + 1}. ` : ''}${f.name}`, title: t('fm25.selectTip') });
      nameEl.addEventListener('click', () => this.selectFormation(f));
      nameEl.addEventListener('dblclick', () => {
        const c = this.center(f);
        if (c) this.o.centerOn(c.x, c.y);
      });
      title.append(nameEl, h('span', { class: `fm25-status ${STATUS_TONE[f.status]}`, text: t(`fm25.status.${f.status}`) }),
        h('span', { class: 'muted small-text', text: t('fm25.members', { n: alive }) }));
    }
    row.append(title, h('div', { class: 'small-text fm25-task', text: taskSummary(f.task, nm) }));
    if (f.note) row.append(h('div', { class: 'small-text fm25-note', text: '⚠ ' + localizeReason(f.note) }));
    const acts = h('div', { class: 'row fm25-acts' },
      btn(t('fm25.task'), () => {
        this.taskEdit = this.taskEdit?.fid === f.id ? null : { fid: f.id, draft: draftOfTask(f.task) };
        this.bump();
      }, { title: t('fm25.taskTip') }),
      btn(t('fm25.setMembers'), () => this.apply(membersCommand(side, f, this.o.getSelection(), state)), { class: 'ghost', title: t('fm25.setMembersTip') }),
      btn(t('fm25.addSel'), () => this.apply(addMembersCommand(side, f, this.o.getSelection(), state)), { class: 'ghost', title: t('fm25.addSelTip') }),
      btn(t('fm25.removeSel'), () => this.apply(removeMembersCommand(side, f, this.o.getSelection())), { class: 'ghost', title: t('fm25.removeSelTip') }),
      btn(t('fm25.rename'), () => { this.renaming = f.id; this.bump(); }, { class: 'ghost' }),
      btn(t('fm25.disband'), () => { if (this.taskEdit?.fid === f.id) this.taskEdit = null; this.cmd({ type: 'disbandFormation', side, formationId: f.id }); }, { class: 'ghost', title: t('fm25.disbandTip') }));
    row.append(acts);
    if (this.taskEdit?.fid === f.id) {
      const ed = this.taskEdit;
      const ctx = this.ctx(f.id);
      row.append(h('div', { class: 'fm25-edit' }, this.taskFields(ed.draft, ctx),
        h('div', { class: 'row' },
          btn(t('fm25.apply'), () => {
            const r = taskFromDraft(ed.draft, ctx);
            if (!r.ok) { this.o.toast(t(r.err), 'warn'); return; }
            this.taskEdit = null;
            this.cmd({ type: 'setFormationTask', side, formationId: f.id, task: r.value });
          }, { class: 'primary' }),
          btn(t('fm25.cancel'), () => { this.taskEdit = null; this.o.pickPoint(null); this.bump(); }, { class: 'ghost' }))));
    }
    return row;
  }

  // ---------------------------------------------------------------- 25d: plan from text

  private planSection(side: Side): HTMLElement {
    const pl = this.pl;
    const sec = h('div', { class: 'fm25-plan' });
    sec.append(h('b', { class: 'small-text', text: t('fm25d.title'), title: t('fm25d.tip') }));
    const ta = h('textarea') as HTMLTextAreaElement;
    ta.rows = 3; ta.placeholder = t('fm25d.placeholder'); ta.value = pl.text; ta.disabled = pl.busy;
    const go = btn(t('fm25d.go'), () => { void this.requestPlan(side); }, { class: 'primary', disabled: pl.busy || !pl.text.trim() || !!pl.applying, title: t('fm25d.tip') }) as HTMLButtonElement;
    // typing doesn't rebuild the panel, so the button follows the text here
    ta.addEventListener('input', () => { pl.text = ta.value; go.disabled = pl.busy || !pl.text.trim() || !!pl.applying; });
    ta.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void this.requestPlan(side); });
    sec.append(ta, h('div', { class: 'row' },
      go,
      pl.busy ? h('span', { class: 'fm25-spin small-text', text: `${t('fm25d.busy')}…` }) : null,
      pl.applying ? h('span', { class: 'small-text muted', text: t('fm25d.waiting') }) : null));
    if (pl.error) sec.append(h('div', { class: 'small-text fm25-planerr', text: t('fm25d.failed', { e: pl.error }) }));
    const plan = pl.plan;
    if (plan) {
      const { state } = this.o.sim();
      const nm = nameLookup(formationsOf(state, side));
      const nameOf = (id: number) => (id < 0 ? plan.nameOfVirtual(id) ?? `#${id}` : nm(id));
      sec.append(h('b', { class: 'small-text', text: t('fm25d.preview') }));
      if (!plan.steps.length) sec.append(h('div', { class: 'small-text muted', text: t('fm25d.nothing') }));
      plan.steps.forEach((s, i) => {
        const cb = h('input') as HTMLInputElement;
        cb.type = 'checkbox'; cb.checked = pl.chosen.has(i);
        cb.addEventListener('change', () => { if (cb.checked) pl.chosen.add(i); else pl.chosen.delete(i); });
        const warn = (s.op === 'create' || s.op === 'edit') && s.warn ? ` (${s.warn})` : '';
        sec.append(h('label', { class: 'small-text fm25-planstep' }, cb, ` ${describeStep(s, state, nameOf)}${warn}`));
      });
      if (plan.dropped.length) sec.append(h('div', { class: 'small-text fm25-planerr', text: `${t('fm25d.dropped')} ${plan.dropped.join(' · ')}` }));
      if (plan.notes) sec.append(h('div', { class: 'small-text muted', text: t('fm25d.notes', { n: plan.notes }) }));
      sec.append(h('div', { class: 'row' },
        btn(t('fm25d.apply'), () => this.applyPlan(side), { class: 'primary', disabled: !plan.steps.length || !!pl.applying }),
        btn(t('fm25d.discard'), () => { pl.plan = null; pl.error = ''; this.bump(); }, { class: 'ghost' })));
    }
    return sec;
  }

  private async requestPlan(side: Side): Promise<void> {
    const pl = this.pl;
    const order = pl.text.trim();
    if (!order || pl.busy) return;
    // the panel doesn't rebuild while a text field has focus (Ctrl+Enter keeps it there) — let the spinner / result show
    if (typeof document !== 'undefined' && this.root.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    const sim = this.o.sim();
    const my = ++pl.seq;
    pl.busy = true; pl.error = ''; pl.plan = null;
    this.bump();
    try {
      const settings = loadAiSettings();
      const unitLabel = (id: string) => { const d = sim.world.units.find((u) => u.id === id); return d ? locName(d) : id; };
      const ctx = { sim, side, selection: this.o.getSelection(), unitLabel };
      const r = await planFromText(order, ctx, sim.world.rules, { settings, transport: this.o.transport });
      if (my !== pl.seq) return;
      pl.plan = r;
      pl.chosen = new Set(r.steps.map((_, i) => i));
    } catch (err) {
      if (my !== pl.seq) return;
      pl.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (my === pl.seq) { pl.busy = false; this.bump(); }
    }
  }

  /** Stage 1: issue disband / edit / create now; stage 2 (tasks, triggers) once the new formations exist (pollApply). */
  private applyPlan(side: Side): void {
    const pl = this.pl;
    const plan = pl.plan;
    if (!plan || pl.applying) return;
    if (!pl.chosen.size) { this.o.toast(t('fm25d.noneChosen'), 'warn'); return; }
    const { state } = this.o.sim();
    const before = new Set(formationsOf(state, side).map((f) => f.id));
    const cmds = stage1(plan.steps, pl.chosen, side, state);
    for (const c of cmds) this.o.issue(c);
    pl.applying = { before, chosen: new Set(pl.chosen), steps: plan.steps, since: performance.now() };
    pl.plan = null;
    this.bump();
    this.pollApply(side, cmds.length);
  }

  private pollApply(side: Side, stage1Count = 0): void {
    const ap = this.pl.applying;
    if (!ap) return;
    const { state } = this.o.sim();
    const { map, missing } = mapCreated(ap.steps, ap.chosen, ap.before, state, side);
    const late = performance.now() - ap.since > 8000;
    if (missing.length && !late) return;
    this.pl.applying = null;
    const { commands, skipped } = stage2(ap.steps, ap.chosen, side, map);
    for (const c of commands) this.o.issue(c);
    this.o.toast(t('fm25d.applied', { n: stage1Count || commands.length }), 'good');
    const lost = [...missing, ...skipped];
    if (lost.length) this.o.toast(t('fm25d.partial', { s: lost.join(', ') }), 'warn');
    this.bump();
  }

  /** 25e: inline warning "the name will be cut to 24 characters" under a name input */
  private nameWarn(inp: HTMLInputElement): { el: HTMLElement; update: () => void } {
    const el = h('div', { class: 'small-text fm25-planerr hidden', text: t('fm25.nameCut', { n: NAME_MAX }) });
    const update = () => el.classList.toggle('hidden', !nameTooLong(inp.value));
    update();
    return { el, update };
  }

  private ctx(self?: number): DraftCtx {
    const { state, grid } = this.o.sim();
    return { formations: formationsOf(state, this.o.side), self, width: grid.width, height: grid.height };
  }

  private center(f: Formation): { x: number; y: number } | null {
    const { state } = this.o.sim();
    const ids = aliveMembers(state, f);
    if (!ids.length) return null;
    let x = 0, y = 0;
    for (const id of ids) { x += state.entities[id].x; y += state.entities[id].y; }
    return { x: x / ids.length, y: y / ids.length };
  }

  private selectFormation(f: Formation): void {
    this.o.setSelection(aliveMembers(this.o.sim().state, f));
    this.bump();
  }

  // ---------------------------------------------------------------- task fields

  private select<T extends string>(opts: readonly { v: T; label: string }[], cur: T | undefined, on: (v: T) => void): HTMLSelectElement {
    const s = h('select');
    for (const o of opts) { const op = h('option', { text: o.label }); op.value = o.v; if (o.v === cur) op.selected = true; s.append(op); }
    s.addEventListener('change', () => on(s.value as T));
    s.addEventListener('keydown', (e) => e.stopPropagation());
    return s;
  }

  private formationSelect(ctx: DraftCtx, cur: number | undefined, on: (id: number | undefined) => void): HTMLSelectElement {
    const list = ctx.formations.filter((f) => f.id !== ctx.self);
    const s = h('select');
    const none = h('option', { text: t('fm25.pickFormation') }); none.value = ''; s.append(none);
    for (const f of list) { const op = h('option', { text: f.name }); op.value = String(f.id); if (f.id === cur) op.selected = true; s.append(op); }
    s.addEventListener('change', () => on(s.value === '' ? undefined : Number(s.value)));
    return s;
  }

  private num(value: number, min: number, max: number, on: (v: number) => void, width = 52): HTMLInputElement {
    const i = h('input') as HTMLInputElement;
    i.type = 'text'; i.value = String(value); i.style.width = `${width}px`;
    i.addEventListener('keydown', (e) => e.stopPropagation());
    i.addEventListener('change', () => { const v = Number(i.value); if (Number.isFinite(v)) on(Math.min(max, Math.max(min, v))); i.value = String(Math.min(max, Math.max(min, Number.isFinite(v) ? v : min))); });
    return i;
  }

  private pointPicker(getX: () => number | undefined, getY: () => number | undefined, set: (x: number, y: number) => void): HTMLElement {
    const x = getX(), y = getY();
    const label = x === undefined || y === undefined ? t('fm25.noPoint') : `${Math.round(x)},${Math.round(y)}`;
    const picking = this.o.isPicking();
    return h('span', { class: 'fm25-pt' }, h('span', { class: 'small-text', text: label }),
      btn(picking ? t('fm25.picking') : t('fm25.pick'), () => {
        if (picking) { this.o.pickPoint(null); this.bump(); return; }
        this.o.pickPoint((px, py) => { set(px, py); this.bump(); });
        this.bump();
      }, { class: picking ? 'primary' : '', title: t('fm25.pickTip') }));
  }

  /** Type selector + fields of one task draft. */
  private taskFields(d: TaskDraft, ctx: DraftCtx): HTMLElement {
    const box = h('div', { class: 'fm25-fields' });
    box.append(this.select(TASK_TYPES.map((v) => ({ v: v as TaskKind, label: t(`fm25.task.${v}`) })), d.type, (v) => { d.type = v; this.o.pickPoint(null); this.bump(); }));
    if (d.type === 'move') {
      box.append(this.pointPicker(() => d.x, () => d.y, (x, y) => { d.x = x; d.y = y; }));
      const atk = h('label', { class: 'small-text', title: t('fm25.attackTip') });
      const c = h('input') as HTMLInputElement; c.type = 'checkbox'; c.checked = d.attack;
      c.addEventListener('change', () => { d.attack = c.checked; });
      atk.append(c, ` ${t('fm25.attack')}`);
      box.append(atk, this.select((['hold', 'entrench', 'clear'] as const).map((v) => ({ v, label: t(`fm25.arr.${v}`) })), d.onArrival, (v) => { d.onArrival = v; this.bump(); }));
      if (d.onArrival === 'clear') box.append(h('span', { class: 'small-text', text: t('fm25.radius') }), this.num(d.radius, 1, 100, (v) => { d.radius = v; }, 40));
    } else if (d.type === 'bombard') {
      box.append(this.pointPicker(() => d.x, () => d.y, (x, y) => { d.x = x; d.y = y; }));
    } else if (d.type === 'escort' || d.type === 'supply' || d.type === 'support') {
      box.append(this.formationSelect(ctx, d.formationId, (id) => { d.formationId = id; }));
      if (d.type === 'support') box.append(h('span', { class: 'small-text', title: t('fm25.followTip'), text: t('fm25.follow') }), this.num(d.followDist ?? 0, 0, 100, (v) => { d.followDist = v || undefined; }, 40));
    }
    return box;
  }

  // ---------------------------------------------------------------- operations

  private opsSection(side: Side, fs: readonly Formation[], nm: (id: number) => string): HTMLElement {
    const { state, world } = this.o.sim();
    const sec = h('div', { class: 'fm25-ops' });
    const ts = triggersOf(state, side);
    sec.append(h('div', { class: 'row' }, h('b', { text: t('fm25.ops') }), btn(this.trig ? t('fm25.cancel') : t('fm25.newOp'), () => {
      this.trig = this.trig ? null : newTriggerDraft();
      this.o.pickPoint(null);
      this.bump();
    }, { class: this.trig ? 'ghost' : '', disabled: !fs.length && !this.trig, title: t('fm25.newOpTip') })));
    const doneN = ts.filter((x) => x.firedAt !== undefined).length;
    if (doneN) {
      const lab = h('label', { class: 'small-text' });
      const cb = h('input') as HTMLInputElement; cb.type = 'checkbox'; cb.checked = this.showDone;
      cb.addEventListener('change', () => { this.showDone = cb.checked; this.bump(); });
      lab.append(cb, ` ${t('fm25.showDone', { n: doneN })}`);
      sec.append(lab);
    }
    const shown = visibleTriggers(ts, this.showDone);
    if (!shown.length && !this.trig) sec.append(h('div', { class: 'muted small-text', text: t('fm25.opsEmpty') }));
    for (const tr of shown) {
      sec.append(h('div', { class: `fm25-trig ${tr.firedAt !== undefined ? 'fired' : ''}` },
        h('span', { class: 'fm25-fired small-text', text: tr.firedAt !== undefined ? t('fm25.fired') : t('fm25.pending') }),
        h('span', { class: 'small-text fm25-trigtext', text: `${tr.name ? `${tr.name}: ` : ''}${triggerText(tr, nm)}` }),
        btn('×', () => this.cmd({ type: 'removeTrigger', side, triggerId: tr.id }), { class: 'ghost', title: t('fm25.remove') })));
    }
    if (this.trig) sec.append(this.triggerEditor(side, this.trig, fs, state, world.rules));
    return sec;
  }

  private triggerEditor(side: Side, d: TriggerDraft, fs: readonly Formation[], state: GameState, rules: RulesDef): HTMLElement {
    const ctx = this.ctx();
    const ed = h('div', { class: 'fm25-edit' });
    const nameIn = h('input') as HTMLInputElement;
    nameIn.type = 'text'; nameIn.placeholder = t('fm25.opName'); nameIn.value = d.name;
    const warn = this.nameWarn(nameIn);
    nameIn.addEventListener('input', () => { d.name = nameIn.value; warn.update(); });
    nameIn.addEventListener('keydown', (e) => e.stopPropagation());
    ed.append(nameIn, warn.el);
    // when
    const when = h('div', { class: 'fm25-fields' }, h('b', { class: 'small-text', text: t('fm25.when') }));
    when.append(this.select(COND_TYPES.map((v) => ({ v: v as CondKind, label: t(`fm25.cond.${v}`) })), d.cond, (v) => { d.cond = v; this.o.pickPoint(null); this.bump(); }));
    if (d.cond === 'arrived' || d.cond === 'contact' || d.cond === 'losses' || d.cond === 'ready' || d.cond === 'supplyLow') {
      when.append(this.formationSelect({ ...ctx, self: undefined }, d.formationId, (id) => { d.formationId = id; this.bump(); }));
      if (d.cond === 'losses') when.append(this.num(d.percent, 1, 100, (v) => { d.percent = v; }, 40), h('span', { class: 'small-text', text: '%' }));
      if (d.cond === 'ready' || d.cond === 'supplyLow') when.append(this.num(d.fracPct, 1, 100, (v) => { d.fracPct = v; }, 40), h('span', { class: 'small-text', text: '%' }));
      if (d.cond === 'arrived') {
        const g = moveGoalOf(fs, d.formationId);
        when.append(h('span', { class: `small-text ${g ? '' : 'muted'}`, text: g ? t('fm25.arrivedAt', { p: `${Math.round(g.x)},${Math.round(g.y)}` }) : t('fm25.arrivedNoGoal') }),
          h('span', { class: 'small-text', title: t('fm25.minFracTip'), text: t('fm25.minFrac') }), this.num(d.minPercent, 0, 100, (v) => { d.minPercent = v; }, 40), h('span', { class: 'small-text', text: '%' }));
      }
    } else if (d.cond === 'time') {
      const ti = h('input') as HTMLInputElement;
      ti.type = 'text'; ti.value = d.time; ti.style.width = '60px'; ti.placeholder = 'mm:ss';
      ti.addEventListener('input', () => { d.time = ti.value; });
      ti.addEventListener('keydown', (e) => e.stopPropagation());
      when.append(ti, h('span', { class: 'muted small-text', text: t('fm25.timeNow', { t: `${Math.floor(state.time / 60)}:${Math.floor(state.time % 60).toString().padStart(2, '0')}` }) }));
    } else {
      when.append(this.pointPicker(() => d.x, () => d.y, (x, y) => { d.x = x; d.y = y; }), h('span', { class: 'small-text', text: t('fm25.radius') }), this.num(d.radius, 1, 100, (v) => { d.radius = v; }, 40));
    }
    ed.append(when);
    // then
    ed.append(h('b', { class: 'small-text', text: t('fm25.then') }));
    d.then.forEach((e, i) => {
      const tctx = { ...ctx, self: e.formationId };
      const line = h('div', { class: 'fm25-fields fm25-then' },
        this.formationSelect({ ...ctx, self: undefined }, e.formationId, (id) => { e.formationId = id; this.bump(); }),
        this.taskFields(e.task, tctx));
      if (d.then.length > 1) line.append(btn('×', () => { d.then.splice(i, 1); this.bump(); }, { class: 'ghost', title: t('fm25.remove') }));
      ed.append(line);
    });
    ed.append(h('div', { class: 'row' },
      btn(t('fm25.addThen'), () => { d.then.push({ task: newTaskDraft('move') }); this.bump(); }, { class: 'ghost' }),
      btn(t('fm25.addOp'), () => { if (this.apply(triggerFromDraft(side, d, state, rules))) { this.trig = null; this.o.pickPoint(null); } }, { class: 'primary' })));
    return ed;
  }
}

/** 25e: "New units join: [formation / none]" for an own barracks / airfield (hud.ts selection panel). */
export function joinFormationControl(side: Side, e: { id: number; joinFormation?: number }, formations: readonly Formation[], issue: (c: Command) => void): HTMLElement {
  const sel = h('select');
  const none = h('option', { text: t('fm25.joinNone') }); none.value = ''; sel.append(none);
  for (const f of formations) { const op = h('option', { text: f.name }); op.value = String(f.id); if (f.id === e.joinFormation) op.selected = true; sel.append(op); }
  if (e.joinFormation !== undefined && !formations.some((f) => f.id === e.joinFormation)) { sel.value = ''; }
  sel.addEventListener('change', () => issue(joinCommand(side, e.id, sel.value === '' ? null : Number(sel.value))));
  sel.addEventListener('keydown', (ev) => ev.stopPropagation());
  return h('div', { class: 'row wrap', title: t('fm25.joinTip') }, h('span', { class: 'small-text', text: t('fm25.join') }), sel);
}

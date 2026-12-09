/**
 * Generic, schema-driven form renderer over a JSON Schema (from z.toJSONSchema).
 * Adding a field to src/core/schema.ts makes it appear here with no editor change.
 *
 * The renderer reads values from `host.world()` and writes through `host.set/mutate`;
 * the host decides when to re-render (structural edits) and marks validation errors
 * on elements carrying `data-fp` (formatted path, same format as validateWorld errors).
 */
import {
  blankFromSchema, deref, discriminatorOf, fmtPath, getAt, humanize, nullableInner, schemaAt, schemaType,
  unionVariants, type JsonSchema, type Path,
} from './json-schema';
import { blankAt, idFieldCollection, refOptions, renameRefs, type Collection, type CollectionItem } from './refs';
import { t } from '../i18n';

export interface EditOpts {
  /** Undo coalescing key (typing in one field = one undo step). */
  coalesce?: string;
  /** The DOM shape changes → host must re-render. */
  structural?: boolean;
}

export interface FormHost {
  readonly root: JsonSchema;
  world(): any;
  /** Set value at path (`undefined` deletes the key / array element). */
  set(path: Path, value: unknown, o?: EditOpts): void;
  mutate(fn: (w: any) => void, o?: EditOpts): void;
  /** Ends the coalesced edit `key` if it is still open (called when a control loses focus). */
  endCoalesce(key: string): void;
  /** Persisted UI state of the "update references" checkbox next to id fields. */
  renameRefs: boolean;
}

export interface NodeOpts {
  label?: string;
  required?: boolean;
  /** No label / row wrapper — just the control (tables). */
  compact?: boolean;
  /** Effective value inherited from a missing parent's default. */
  fallback?: unknown;
  /** Property keys to skip (objects). */
  skip?: string[];
}

// ------------------------------------------------------------------ DOM helpers

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function btn(text: string, title: string, onClick: () => void, cls = 'small'): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  b.title = title;
  b.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
  return b;
}

/**
 * Coalesce key of a field: edits while the control has focus merge into one undo step;
 * leaving the control (blur) ends the step, so the next focus starts a new one.
 */
function coalescer(host: FormHost, path: Path, ...inputs: HTMLElement[]): () => string {
  const key = `defs:${fmtPath(path)}`;
  for (const i of inputs) i.addEventListener('blur', () => host.endCoalesce(key));
  return () => key;
}

function tag(e: HTMLElement, path: Path, role = 'v'): void {
  e.dataset.fp = fmtPath(path);
  e.dataset.role = role;
}

function optLabel(o: CollectionItem): string {
  return o.name && o.name !== o.id ? `${o.id} — ${o.name}` : o.id;
}

const isProb = (s: JsonSchema) => s.minimum === 0 && s.maximum === 1;

// ------------------------------------------------------------------ entry

/** Renders the value at `path` described by `schema`. */
export function renderNode(host: FormHost, schema: JsonSchema, path: Path, opts: NodeOpts = {}): HTMLElement {
  const s = deref(schema, host.root);
  const raw = getAt(host.world(), path);
  const present = raw !== undefined;
  const effective = present ? raw : opts.fallback !== undefined ? opts.fallback : s.default;
  const isDefault = !present && effective !== undefined;
  const key = path[path.length - 1];
  const label = opts.label ?? (typeof key === 'string' ? humanize(key) : `#${Number(key) + 1}`);

  const ctrl = renderControl(host, s, path, effective, isDefault, opts);
  if (opts.compact) return ctrl;

  const block = ctrl.classList.contains('de-block');
  const row = el('div', block ? 'de-field de-field-block' : 'de-field');
  if (isDefault) row.classList.add('de-default');
  const lab = el('label', 'de-label', label);
  if (s.description) lab.title = s.description;
  if (opts.required) lab.classList.add('de-req');
  const head = block ? el('div', 'de-block-head') : null;
  if (head) { head.append(lab); row.append(head); } else row.append(lab);
  const body = el('div', 'de-control');
  body.append(ctrl);
  row.append(body);

  // reset / remove for optional fields that are set
  if (!opts.required && present && typeof key === 'string') {
    const hasDefault = s.default !== undefined;
    const r = btn('↺', hasDefault ? t('ed.form.resetDefault', { v: JSON.stringify(s.default) }) : t('ed.form.unset'),
      () => host.set(path, undefined, { structural: true }), 'small ghost de-reset');
    (head ?? row).append(r);
  }
  return row;
}

function renderControl(host: FormHost, s: JsonSchema, path: Path, value: unknown, isDefault: boolean, opts: NodeOpts): HTMLElement {
  const w = host.world();

  if (s.const !== undefined) {
    const span = el('span', 'de-const', JSON.stringify(s.const));
    tag(span, path);
    return span;
  }

  const nn = nullableInner(s);
  if (nn) return nullableControl(host, s, deref(nn, host.root), path, value, isDefault, opts);

  const disc = discriminatorOf(s);
  if (disc) return unionControl(host, s, disc, path, value, opts);

  const type = schemaType(s);
  if (type === 'string' && !s.enum) {
    const idColl = idFieldCollection(path);
    if (idColl) return idControl(host, path, value, idColl);
    const refs = refOptions(w, path);
    if (refs) return refSelect(host, path, value as string | undefined, refs, !opts.required, isDefault);
  }
  if (s.enum) return enumSelect(host, s, path, value, isDefault);

  switch (type) {
    case 'number':
    case 'integer':
      return numberControl(host, s, path, value, isDefault, opts.required ?? false);
    case 'boolean': {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(value);
      tag(cb, path);
      cb.addEventListener('change', () => host.set(path, cb.checked, { structural: isDefault }));
      return cb;
    }
    case 'string':
      return stringControl(host, s, path, value, isDefault);
    case 'array': {
      const items = s.items ? deref(s.items, host.root) : {};
      const it = schemaType(items);
      if (it === 'object' || discriminatorOf(items)) return objectArray(host, s, items, path, value);
      return chipList(host, s, items, path, value);
    }
    case 'object':
      if (s.properties) return objectControl(host, s, path, value, opts);
      if (s.additionalProperties && typeof s.additionalProperties === 'object') {
        return recordControl(host, deref(s.additionalProperties, host.root), path, value);
      }
      break;
  }
  return jsonControl(host, path, value);
}

// ------------------------------------------------------------------ primitives

function numberControl(host: FormHost, s: JsonSchema, path: Path, value: unknown, isDefault: boolean, required: boolean): HTMLElement {
  const wrap = el('span', 'de-num');
  const num = el('input');
  num.type = 'number';
  num.className = 'de-input de-number';
  if (s.minimum !== undefined) num.min = String(s.minimum);
  if (s.maximum !== undefined) num.max = String(s.maximum);
  num.step = schemaType(s) === 'integer' ? '1' : 'any';
  num.value = typeof value === 'number' ? String(value) : '';
  if (isDefault) num.classList.add('de-default-val');
  tag(num, path);
  const inputs: HTMLInputElement[] = [num];
  let slider: HTMLInputElement | null = null;
  if (isProb(s)) {
    slider = el('input');
    slider.type = 'range';
    slider.min = '0'; slider.max = '1'; slider.step = '0.01';
    slider.className = 'de-slider';
    slider.value = typeof value === 'number' ? String(value) : '0';
    tag(slider, path, 'slider');
    inputs.push(slider);
  }
  const key = coalescer(host, path, ...inputs);
  const commit = (n: number) => {
    host.set(path, n, { coalesce: key() });
    num.classList.remove('de-default-val');
  };
  num.addEventListener('input', () => {
    const n = num.valueAsNumber;
    if (!Number.isNaN(n)) { commit(n); if (slider) slider.value = String(n); }
  });
  num.addEventListener('change', () => {
    if (num.value === '' && !required) host.set(path, undefined, { structural: true });
  });
  slider?.addEventListener('input', () => {
    const n = Number(slider!.value);
    num.value = String(n);
    commit(n);
  });
  wrap.append(...(slider ? [slider, num] : [num]));
  return wrap;
}

function stringControl(host: FormHost, s: JsonSchema, path: Path, value: unknown, isDefault: boolean): HTMLElement {
  const isColor = path[path.length - 1] === 'color';
  const long = path[path.length - 1] === 'description';
  const input = long ? el('textarea') : el('input');
  if (input instanceof HTMLInputElement) input.type = 'text';
  input.className = 'de-input de-text';
  if (input instanceof HTMLTextAreaElement) input.rows = 2;
  input.value = typeof value === 'string' ? value : '';
  if (isDefault) input.classList.add('de-default-val');
  if (s.maxLength !== undefined) input.maxLength = s.maxLength;
  tag(input, path);
  const pickers: HTMLInputElement[] = [];
  let picker: HTMLInputElement | null = null;
  if (isColor) {
    picker = el('input');
    picker.type = 'color';
    picker.className = 'de-color';
    if (/^#[0-9a-fA-F]{6}$/.test(input.value)) picker.value = input.value;
    tag(picker, path, 'color');
    pickers.push(picker);
  }
  const key = coalescer(host, path, input, ...pickers);
  input.addEventListener('input', () => {
    host.set(path, input.value, { coalesce: key() });
    input.classList.remove('de-default-val');
    if (picker && /^#[0-9a-fA-F]{6}$/.test(input.value)) picker.value = input.value;
  });
  picker?.addEventListener('input', () => {
    input.value = picker!.value;
    host.set(path, picker!.value, { coalesce: key() });
  });
  if (!picker) return input;
  const wrap = el('span', 'de-colorwrap');
  wrap.append(picker, input);
  return wrap;
}

function enumSelect(host: FormHost, s: JsonSchema, path: Path, value: unknown, isDefault: boolean): HTMLElement {
  const sel = el('select', 'de-select');
  for (const v of s.enum ?? []) {
    const o = el('option', '', String(v));
    o.value = JSON.stringify(v);
    sel.append(o);
  }
  if (value === undefined) {
    const o = el('option', '', '—');
    o.value = '';
    sel.prepend(o);
  }
  sel.value = value === undefined ? '' : JSON.stringify(value);
  if (isDefault) sel.classList.add('de-default-val');
  tag(sel, path);
  sel.addEventListener('change', () => {
    if (sel.value === '') return;
    host.set(path, JSON.parse(sel.value), { structural: true });
  });
  return sel;
}

function refSelect(host: FormHost, path: Path, value: string | undefined, opts: CollectionItem[], allowNone: boolean, isDefault: boolean): HTMLElement {
  const sel = el('select', 'de-select de-ref');
  if (allowNone || value === undefined) {
    const o = el('option', '', t('ed.form.none'));
    o.value = '';
    sel.append(o);
  }
  for (const it of opts) {
    const o = el('option', '', optLabel(it));
    o.value = it.id;
    sel.append(o);
  }
  if (value !== undefined && value !== '' && !opts.some((o) => o.id === value)) {
    const o = el('option', 'de-unknown', t('ed.form.unknown', { v: value }));
    o.value = value;
    sel.append(o);
    sel.classList.add('de-unknown');
    sel.title = t('ed.form.unknownId', { id: value });
  }
  sel.value = value ?? '';
  if (isDefault) sel.classList.add('de-default-val');
  tag(sel, path);
  sel.addEventListener('change', () => host.set(path, sel.value === '' ? undefined : sel.value, { structural: true }));
  return sel;
}

/** id field of a collection item: live edit + optional reference rename on commit. */
function idControl(host: FormHost, path: Path, value: unknown, coll: Collection): HTMLElement {
  const wrap = el('span', 'de-idwrap');
  const input = el('input', 'de-input de-text de-id');
  input.type = 'text';
  input.value = typeof value === 'string' ? value : '';
  input.spellcheck = false;
  tag(input, path);
  const key = coalescer(host, path, input);
  let original = input.value;
  input.addEventListener('focus', () => { original = String(getAt(host.world(), path) ?? ''); });
  input.addEventListener('input', () => host.set(path, input.value, { coalesce: key() }));
  input.addEventListener('change', () => {
    const now = input.value;
    if (cb.checked && original && now && original !== now) {
      host.mutate((w) => renameRefs(w, coll, original, now), { coalesce: key(), structural: true });
    }
    original = now;
  });
  const lab = el('label', 'de-inline small-text muted');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = host.renameRefs;
  cb.addEventListener('change', () => { host.renameRefs = cb.checked; });
  lab.title = t('ed.form.renameRefsHint');
  lab.append(cb, ` ${t('ed.form.renameRefs')}`);
  wrap.append(input, lab);
  return wrap;
}

function jsonControl(host: FormHost, path: Path, value: unknown): HTMLElement {
  const ta = el('textarea', 'de-input de-json');
  ta.value = JSON.stringify(value ?? null, null, 1);
  ta.rows = 3;
  tag(ta, path);
  ta.addEventListener('change', () => {
    try { host.set(path, JSON.parse(ta.value), { structural: true }); ta.classList.remove('de-bad'); }
    catch { ta.classList.add('de-bad'); }
  });
  return ta;
}

// ------------------------------------------------------------------ composite

function nullableControl(host: FormHost, outer: JsonSchema, inner: JsonSchema, path: Path, value: unknown, isDefault: boolean, opts: NodeOpts): HTMLElement {
  const wrap = el('span', 'de-nullable');
  const lab = el('label', 'de-inline');
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = value === null;
  tag(cb, path, 'null');
  lab.append(cb, ` ${t('ed.form.null')}`);
  lab.title = 'null';
  cb.addEventListener('change', () => {
    const v = cb.checked ? null : (outer.default != null ? outer.default : blankFromSchema(inner, path));
    host.set(path, v, { structural: true });
  });
  wrap.append(lab);
  if (value !== null) wrap.append(renderControl(host, inner, path, value, isDefault, { ...opts, compact: true }));
  return wrap;
}

function unionControl(host: FormHost, s: JsonSchema, disc: string, path: Path, value: unknown, opts: NodeOpts): HTMLElement {
  const variants = unionVariants(s);
  const cur = (value as any)?.[disc];
  const variant = variants.find((v) => v.properties![disc].const === cur);
  const box = el('div', 'de-union');
  const sel = el('select', 'de-select de-disc');
  for (const v of variants) {
    const c = String(v.properties![disc].const);
    const o = el('option', '', c);
    o.value = c;
    sel.append(o);
  }
  if (!variant) {
    const o = el('option', 'de-unknown', t('ed.form.unknown', { v: String(cur ?? '—') }));
    o.value = '';
    sel.append(o);
  }
  sel.value = variant ? String(cur) : '';
  tag(sel, [...path, disc]);
  sel.addEventListener('change', () => {
    const v = variants.find((x) => String(x.properties![disc].const) === sel.value);
    if (!v) return;
    const fresh = blankAt(host.world(), path, v) as Record<string, unknown>;
    host.set(path, fresh, { structural: true });
  });
  const head = el('div', 'de-union-head');
  head.append(el('span', 'de-label', humanize(disc)), sel);
  box.append(head);
  if (variant) box.append(objectControl(host, variant, path, value, { ...opts, skip: [disc] }));
  return box;
}

function objectControl(host: FormHost, s: JsonSchema, path: Path, value: unknown, opts: NodeOpts): HTMLElement {
  const box = el('div', 'de-obj de-block');
  const req = new Set(s.required ?? []);
  const fb = (getAt(host.world(), path) === undefined ? value : undefined) as any;
  for (const [k, ps] of Object.entries(s.properties ?? {})) {
    if (opts.skip?.includes(k)) continue;
    box.append(renderNode(host, ps, [...path, k], { required: req.has(k), fallback: fb?.[k] }));
  }
  return box;
}

function arrayValue(host: FormHost, path: Path, value: unknown): unknown[] {
  const cur = getAt(host.world(), path);
  return Array.isArray(cur) ? cur : Array.isArray(value) ? value : [];
}

function chipList(host: FormHost, s: JsonSchema, items: JsonSchema, path: Path, value: unknown): HTMLElement {
  const arr = arrayValue(host, path, value);
  const box = el('div', 'de-chips');
  tag(box, path, 'list');
  const write = (next: unknown[]) => host.set(path, next, { structural: true });
  const opts = refOptions(host.world(), [...path, 0]);
  arr.forEach((v, i) => {
    const chip = el('span', 'de-chip');
    tag(chip, [...path, i]);
    const ref = opts?.find((o) => o.id === v);
    if (opts && !ref) { chip.classList.add('de-unknown'); chip.title = t('ed.form.unknownId', { id: String(v) }); }
    else if (ref?.name && ref.name !== ref.id) chip.title = ref.name;
    if (i > 0) chip.append(btn('‹', t('ed.form.moveEarlier'), () => { const n = [...arr]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); }, 'de-chip-btn'));
    chip.append(el('span', '', String(v)));
    chip.append(btn('×', t('ed.form.remove'), () => write(arr.filter((_, j) => j !== i)), 'de-chip-btn'));
    box.append(chip);
  });
  const choices: string[] | null = opts ? opts.map((o) => o.id) : items.enum ? items.enum.map(String) : null;
  if (choices) {
    const avail = choices.filter((c) => !arr.includes(c));
    if (avail.length) {
      const sel = el('select', 'de-select de-add');
      sel.append(el('option', '', t('ed.form.addSelect')));
      sel.options[0].value = '';
      for (const c of avail) {
        const it = opts?.find((o) => o.id === c);
        const o = el('option', '', it ? optLabel(it) : c);
        o.value = c;
        sel.append(o);
      }
      tag(sel, path, 'add');
      sel.addEventListener('change', () => { if (sel.value) write([...arr, sel.value]); });
      box.append(sel);
    }
  } else {
    const inp = el('input', 'de-input de-chip-input');
    inp.placeholder = t('ed.form.addEnter');
    const it = schemaType(items);
    inp.type = it === 'number' || it === 'integer' ? 'number' : 'text';
    tag(inp, path, 'add');
    inp.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || inp.value === '') return;
      write([...arr, inp.type === 'number' ? Number(inp.value) : inp.value]);
    });
    box.append(inp);
  }
  if (s.minItems && arr.length < s.minItems) box.append(el('span', 'de-hint-err', t('ed.form.needsMin', { n: s.minItems })));
  box.classList.add('de-block-inline');
  return box;
}

function itemSummary(v: any): string {
  if (!v || typeof v !== 'object') return '';
  const parts = [v.id, v.type, v.unitId, v.stat, v.weaponId, v.ammoTypeId, v.defId, v.layer, v.name !== v.id ? v.name : undefined]
    .filter((x) => x !== undefined && x !== '');
  return parts.slice(0, 3).join(' · ');
}

function objectArray(host: FormHost, s: JsonSchema, items: JsonSchema, path: Path, value: unknown): HTMLElement {
  const arr = arrayValue(host, path, value);
  const box = el('div', 'de-objlist de-block');
  tag(box, path, 'list');
  const write = (next: unknown[]) => host.set(path, next, { structural: true });
  arr.forEach((v, i) => {
    const card = el('div', 'de-card');
    const head = el('div', 'de-card-head');
    head.append(el('span', 'de-card-idx', `#${i + 1}`), el('span', 'de-card-sum', itemSummary(v)));
    const tools = el('span', 'de-card-tools');
    tools.append(
      btn('↑', t('ed.form.moveUp'), () => { const n = [...arr]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); }, 'small ghost'),
      btn('↓', t('ed.form.moveDown'), () => { const n = [...arr]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); }, 'small ghost'),
      btn('⧉', t('ed.form.duplicate'), () => { const n = [...arr]; n.splice(i + 1, 0, structuredClone(v)); write(n); }, 'small ghost'),
      btn('✕', t('ed.form.delete'), () => write(arr.filter((_, j) => j !== i)), 'small ghost danger'),
    );
    (tools.children[0] as HTMLButtonElement).disabled = i === 0;
    (tools.children[1] as HTMLButtonElement).disabled = i === arr.length - 1;
    head.append(tools);
    card.append(head);
    card.append(renderNode(host, items, [...path, i], { compact: true, required: true, fallback: v }));
    box.append(card);
  });
  const add = btn(t('ed.form.add'), t('ed.form.addItem'), () => {
    const blank = blankAt(host.world(), [...path, arr.length], items);
    write([...arr, blank]);
  }, 'small');
  tag(add, path, 'add');
  box.append(add);
  if (s.minItems && arr.length < s.minItems) box.append(el('span', 'de-hint-err', ` ${t('ed.form.needsMin', { n: s.minItems })}`));
  return box;
}

function recordControl(host: FormHost, valSchema: JsonSchema, path: Path, value: unknown): HTMLElement {
  const cur = getAt(host.world(), path);
  const rec = (cur && typeof cur === 'object' ? cur : value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const keyOpts = refOptions(host.world(), [...path, ''], true);
  const box = el('div', 'de-record de-block');
  tag(box, path, 'list');
  const write = (next: Record<string, unknown>) => host.set(path, next, { structural: true });
  const entries = Object.entries(rec);
  for (const [k, v] of entries) {
    const row = el('div', 'de-rec-row');
    let keyEl: HTMLElement;
    const renameTo = (nk: string) => {
      if (!nk || nk === k || nk in rec) return;
      write(Object.fromEntries(entries.map(([kk, vv]) => [kk === k ? nk : kk, vv])));
    };
    if (keyOpts) {
      const sel = el('select', 'de-select de-ref');
      for (const o of keyOpts) {
        if (o.id !== k && o.id in rec) continue;
        const op = el('option', '', optLabel(o));
        op.value = o.id;
        sel.append(op);
      }
      if (!keyOpts.some((o) => o.id === k)) {
        const op = el('option', 'de-unknown', t('ed.form.unknown', { v: k }));
        op.value = k;
        sel.append(op);
        sel.classList.add('de-unknown');
      }
      sel.value = k;
      sel.addEventListener('change', () => renameTo(sel.value));
      keyEl = sel;
    } else {
      const inp = el('input', 'de-input de-text');
      inp.value = k;
      inp.addEventListener('change', () => renameTo(inp.value));
      keyEl = inp;
    }
    tag(keyEl, [...path, k], 'key');
    row.append(keyEl);
    row.append(renderNode(host, valSchema, [...path, k], { compact: true, required: true, fallback: v }));
    row.append(btn('✕', t('ed.form.removeEntry'), () => write(Object.fromEntries(entries.filter(([kk]) => kk !== k))), 'small ghost danger'));
    box.append(row);
  }
  const blankVal = () => (valSchema.default !== undefined ? valSchema.default
    : schemaType(valSchema) === 'number' || schemaType(valSchema) === 'integer' ? 1 : blankFromSchema(valSchema));
  if (keyOpts) {
    const avail = keyOpts.filter((o) => !(o.id in rec));
    if (avail.length) {
      const sel = el('select', 'de-select de-add');
      sel.append(el('option', '', t('ed.form.addSelect')));
      sel.options[0].value = '';
      for (const o of avail) { const op = el('option', '', optLabel(o)); op.value = o.id; sel.append(op); }
      tag(sel, path, 'add');
      sel.addEventListener('change', () => { if (sel.value) write({ ...rec, [sel.value]: blankVal() }); });
      box.append(sel);
    }
  } else {
    const inp = el('input', 'de-input de-text');
    inp.placeholder = t('ed.form.addKey');
    tag(inp, path, 'add');
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && inp.value && !(inp.value in rec)) write({ ...rec, [inp.value]: blankVal() });
    });
    box.append(inp);
  }
  if (!entries.length) box.prepend(el('span', 'muted small-text', `${t('ed.form.empty')} `));
  return box;
}

// ------------------------------------------------------------------ host helpers

/** Renders a whole object (all its properties) at `path` as a form. */
export function renderForm(host: FormHost, path: Path): HTMLElement {
  const s = schemaAt(host.root, path, host.world());
  const box = el('div', 'de-form-body');
  if (!s) { box.append(el('div', 'de-hint-err', t('ed.form.noSchema', { path: fmtPath(path) }))); return box; }
  box.append(renderNode(host, s, path, { compact: true, required: true }));
  return box;
}

/** Marks controls whose `data-fp` has validation errors (errors map: formatted path → messages). */
export function applyErrors(container: HTMLElement, errors: Map<string, string[]>): void {
  container.querySelectorAll<HTMLElement>('[data-fp]').forEach((e) => {
    const msgs = errors.get(e.dataset.fp!);
    const role = e.dataset.role;
    const relevant = msgs && (role === 'v' || role === 'list' || role === 'key' || role === 'null');
    e.classList.toggle('de-err', Boolean(relevant));
    if (relevant) e.title = msgs!.join('\n');
    else if (e.classList.contains('de-err-titled')) e.removeAttribute('title');
    e.classList.toggle('de-err-titled', Boolean(relevant));
  });
}

/** Parses validateWorld error strings ("path: message") into a map. */
export function errorMap(errors: string[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const e of errors) {
    const i = e.indexOf(': ');
    const p = i >= 0 ? e.slice(0, i) : '';
    const msg = i >= 0 ? e.slice(i + 2) : e;
    const list = m.get(p) ?? [];
    list.push(msg);
    m.set(p, list);
  }
  return m;
}

/** Snapshot of focus (by data-fp/role) and scroll positions, to restore after a re-render. */
export function captureView(root: HTMLElement): () => void {
  const a = document.activeElement as HTMLElement | null;
  const focus = a && root.contains(a) && a.dataset.fp !== undefined
    ? { fp: a.dataset.fp, role: a.dataset.role, sel: a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement ? [a.selectionStart, a.selectionEnd] : null }
    : null;
  const scrolls: [string, number][] = [];
  root.querySelectorAll<HTMLElement>('[data-scroll]').forEach((e) => scrolls.push([e.dataset.scroll!, e.scrollTop]));
  return () => {
    for (const [k, top] of scrolls) {
      const e = root.querySelector<HTMLElement>(`[data-scroll="${CSS.escape(k)}"]`);
      if (e) e.scrollTop = top;
    }
    if (focus) {
      const e = root.querySelector<HTMLElement>(`[data-fp="${CSS.escape(focus.fp!)}"][data-role="${CSS.escape(focus.role ?? 'v')}"]`);
      if (e) {
        e.focus({ preventScroll: true });
        if (focus.sel && (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement)) {
          try { e.setSelectionRange(focus.sel[0], focus.sel[1]); } catch { /* number inputs */ }
        }
      }
    }
  };
}

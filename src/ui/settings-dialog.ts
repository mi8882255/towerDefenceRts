/**
 * Settings dialog (modal): enemy AI controller and LLM connection. Stored in localStorage only
 * (src/ai/settings.ts) — never in the world file.
 */
import {
  AI_LANGUAGES, DEFAULT_AI_SETTINGS, loadAiSettings, normalizeAiSettings, saveAiSettings, type AiSettings,
} from '../ai/settings';
import { apiUrl, authHeaders, defaultTransport, listModels } from '../ai/transport';

export interface SettingsDialogOptions {
  /** world.ai.enemy of the world being played, shown in the "use world setting" option */
  worldMode?: string;
  /** called once when the dialog closes; `saved` is null if cancelled */
  onClose?: (saved: AiSettings | null) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const row = el('label', 'set-row');
  row.append(el('span', 'set-label', label), control);
  if (hint) row.append(el('span', 'set-hint', hint));
  return row;
}

function option(sel: HTMLSelectElement, value: string, text: string): void {
  const o = el('option', '', text);
  o.value = value;
  sel.append(o);
}

/** Opens the dialog over the whole app. Returns a function that closes it (as cancelled). */
export function openSettingsDialog(opts: SettingsDialogOptions = {}): () => void {
  const s = loadAiSettings();
  const overlay = el('div', 'modal-overlay');
  const box = el('div', 'modal settings-dialog panel');
  overlay.append(box);

  const mode = el('select');
  option(mode, 'world', `Use world setting${opts.worldMode ? ` (${opts.worldMode})` : ''}`);
  option(mode, 'none', 'Off (waves only)');
  option(mode, 'scripted', 'Scripted (rule-based)');
  option(mode, 'llm', 'LLM (language model)');
  mode.value = s.enemyOverride;

  const endpoint = el('input');
  endpoint.type = 'url';
  endpoint.value = s.endpoint;
  endpoint.placeholder = DEFAULT_AI_SETTINGS.endpoint;

  const model = el('input');
  model.value = s.model;
  model.placeholder = 'empty = first model the server lists';
  const models = el('datalist');
  models.id = 'td-ai-models';
  model.setAttribute('list', models.id);
  const fetchBtn = el('button', 'small', 'Fetch models');
  fetchBtn.type = 'button';
  const modelRow = el('div', 'set-inline');
  modelRow.append(model, fetchBtn, models);

  const key = el('input');
  key.type = 'password';
  key.autocomplete = 'off';
  key.value = s.apiKey;
  key.placeholder = 'optional';

  const lang = el('select');
  for (const l of AI_LANGUAGES) option(lang, l, l);
  if (!AI_LANGUAGES.includes(s.language)) option(lang, s.language, s.language);
  lang.value = s.language;

  const interval = el('input');
  interval.type = 'number';
  interval.min = '1';
  interval.max = '600';
  interval.step = '1';
  interval.placeholder = 'world default';
  interval.value = s.thinkInterval != null ? String(s.thinkInterval) : '';

  const timeout = el('input');
  timeout.type = 'number';
  timeout.min = '2';
  timeout.max = '120';
  timeout.value = String(Math.round(s.timeoutMs / 1000));

  const status = el('div', 'set-status muted');
  const testBtn = el('button', '', 'Test connection');
  testBtn.type = 'button';

  const read = (): AiSettings => normalizeAiSettings({
    enemyOverride: mode.value,
    endpoint: endpoint.value,
    model: model.value,
    apiKey: key.value,
    language: lang.value,
    thinkInterval: interval.value.trim() === '' ? null : Number(interval.value),
    timeoutMs: Number(timeout.value) * 1000,
  });

  const setStatus = (text: string, kind: 'muted' | 'good' | 'bad' = 'muted') => {
    status.textContent = text;
    status.className = `set-status ${kind}`;
  };

  fetchBtn.addEventListener('click', async () => {
    const cur = read();
    fetchBtn.disabled = true;
    setStatus(`Fetching ${apiUrl(cur.endpoint, 'models')}…`);
    try {
      const ids = await listModels(cur.endpoint, cur.apiKey, defaultTransport());
      models.replaceChildren(...ids.map((id) => { const o = el('option'); o.value = id; return o; }));
      setStatus(ids.length ? `${ids.length} model(s): ${ids.slice(0, 6).join(', ')}${ids.length > 6 ? ', …' : ''}` : 'Server lists no models', ids.length ? 'good' : 'bad');
      if (!model.value && ids.length) model.value = ids.find((i) => !/embed/i.test(i)) ?? ids[0];
    } catch (err) {
      setStatus(`Failed: ${err instanceof Error ? err.message : String(err)}${window.tdNative ? '' : ' (in a browser the server must allow CORS)'}`, 'bad');
    } finally {
      fetchBtn.disabled = false;
    }
  });

  testBtn.addEventListener('click', async () => {
    const cur = read();
    testBtn.disabled = true;
    setStatus('Testing…');
    const t0 = performance.now();
    try {
      const transport = defaultTransport();
      const ids = await listModels(cur.endpoint, cur.apiKey, transport);
      const m = cur.model || ids.find((i) => !/embed/i.test(i));
      if (!m) throw new Error('server lists no models');
      if (cur.model && ids.length && !ids.includes(cur.model)) throw new Error(`model '${cur.model}' not in the server's list`);
      const r = await transport({
        url: apiUrl(cur.endpoint, 'chat/completions'), method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(cur.apiKey) },
        body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'Reply with exactly: {"ok":true}' }], max_tokens: 200, temperature: 0 }),
        timeoutMs: cur.timeoutMs,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.body.slice(0, 120)}`);
      const reply = (JSON.parse(r.body) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? '';
      setStatus(`OK — ${m} answered in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${reply.replace(/<think>[\s\S]*?<\/think>/g, '').trim().slice(0, 60) || '(empty)'}`, 'good');
    } catch (err) {
      setStatus(`Failed: ${err instanceof Error ? err.message : String(err)}${window.tdNative ? '' : ' (in a browser the server must allow CORS)'}`, 'bad');
    } finally {
      testBtn.disabled = false;
    }
  });

  const llmBox = el('fieldset', 'set-group');
  llmBox.append(
    el('legend', '', 'LLM connection (OpenAI-compatible)'),
    field('Endpoint', endpoint, 'e.g. LM Studio http://localhost:1234'),
    field('Model', modelRow),
    field('API key', key, 'stored only on this computer'),
    field('Timeout, s', timeout),
    (() => { const r = el('div', 'set-inline'); r.append(testBtn, status); return r; })(),
    el('div', 'set-hint', window.tdNative
      ? 'Requests go through the desktop app (no CORS needed).'
      : 'Browser: enable CORS on the server (LM Studio → Developer → Server settings → Enable CORS).'),
  );

  const aiBox = el('fieldset', 'set-group');
  aiBox.append(
    el('legend', '', 'Enemy AI'),
    field('Controller', mode),
    field('Taunt language', lang),
    field('Think every, s', interval, 'empty = world setting'),
  );

  let closed = false;
  const close = (saved: AiSettings | null) => {
    if (closed) return;
    closed = true;
    overlay.remove();
    opts.onClose?.(saved);
  };

  const save = el('button', 'primary', 'Save');
  save.addEventListener('click', () => {
    const v = read();
    saveAiSettings(v);
    close(v);
  });
  const cancel = el('button', 'ghost', 'Cancel');
  cancel.addEventListener('click', () => close(null));
  const reset = el('button', 'ghost', 'Reset to defaults');
  reset.addEventListener('click', () => {
    const d = DEFAULT_AI_SETTINGS;
    mode.value = d.enemyOverride;
    endpoint.value = d.endpoint;
    model.value = d.model;
    key.value = d.apiKey;
    lang.value = d.language;
    interval.value = '';
    timeout.value = String(d.timeoutMs / 1000);
    setStatus('');
  });
  const buttons = el('div', 'set-buttons');
  buttons.append(reset, el('span', 'spacer'), cancel, save);

  box.append(el('h2', '', 'Settings'), aiBox, llmBox, buttons);

  // keep keys (Space = pause, digits = build…) away from the game while the dialog is open
  overlay.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') close(null);
  });
  overlay.addEventListener('keyup', (e) => e.stopPropagation());
  overlay.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    if (e.target === overlay) close(null);
  });
  document.body.append(overlay);
  mode.focus();
  return () => close(null);
}

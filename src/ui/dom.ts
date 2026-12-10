/**
 * Tiny DOM helpers shared by the HUD panels (hud.ts, hud-orders.ts).
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; title?: string; style?: string } = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class) el.className = props.class;
  if (props.text !== undefined) el.textContent = props.text;
  if (props.title) el.title = props.title;
  if (props.style) el.setAttribute('style', props.style);
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function btn(label: string, onClick: (ev: MouseEvent) => void, opts: { class?: string; disabled?: boolean; title?: string } = {}): HTMLButtonElement {
  const b = h('button', { class: opts.class, text: label, title: opts.title });
  b.disabled = !!opts.disabled;
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick(ev);
  });
  return b;
}

export function bar(k: number, color: string, extraClass = ''): HTMLElement {
  const outer = h('div', { class: `bar ${extraClass}` });
  outer.append(h('div', { class: 'bar-fill', style: `width:${Math.round(Math.max(0, Math.min(1, k)) * 100)}%;background:${color}` }));
  return outer;
}


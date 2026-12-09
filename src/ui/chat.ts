/**
 * Chat panel (bottom-left of the HUD): enemy commander messages + system notes about the AI.
 * Collapsible (state remembered), keeps the last MAX_MESSAGES, shows an unread count when collapsed.
 */
import type { ChatMessage } from '../ai/runner';
import { t } from '../i18n';

const MAX_MESSAGES = 50;
const COLLAPSED_KEY = 'td.chatCollapsed';

function fmt(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class ChatPanel {
  readonly root: HTMLElement;
  private list: HTMLElement;
  private badge: HTMLElement;
  private unreadEl: HTMLElement;
  private toggleBtn: HTMLButtonElement;
  private collapsed: boolean;
  private unread = 0;
  private titleEl: HTMLElement;
  private input: HTMLInputElement | null = null;

  constructor(parent: HTMLElement, private speakerName?: string) {
    this.root = el('div', 'chat panel');
    const head = el('div', 'chat-head');
    this.titleEl = el('span', 'chat-title', t('chat.title'));
    head.append(this.titleEl);
    this.badge = el('span', 'chat-badge tag');
    this.unreadEl = el('span', 'chat-unread hidden');
    this.toggleBtn = el('button', 'small ghost chat-toggle');
    head.append(this.badge, el('span', 'spacer'), this.unreadEl, this.toggleBtn);
    this.list = el('div', 'chat-list');
    this.root.append(head, this.list);
    head.addEventListener('click', () => this.setCollapsed(!this.collapsed));
    this.root.addEventListener('mousedown', (e) => e.stopPropagation());
    this.root.addEventListener('wheel', (e) => e.stopPropagation());
    let c = false;
    try { c = localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { /* no storage */ }
    this.collapsed = !c; // force apply
    this.setCollapsed(c);
    parent.append(this.root);
  }

  setCollapsed(c: boolean): void {
    if (c === this.collapsed) return;
    this.collapsed = c;
    this.root.classList.toggle('collapsed', c);
    this.toggleBtn.textContent = c ? '▴' : '▾';
    this.toggleBtn.title = c ? t('chat.show') : t('chat.hide');
    try { localStorage.setItem(COLLAPSED_KEY, c ? '1' : '0'); } catch { /* no storage */ }
    if (!c) {
      this.unread = 0;
      this.unreadEl.classList.add('hidden');
      this.list.scrollTop = this.list.scrollHeight;
    }
  }

  /** Small label next to the title (AI mode); `debug` goes into its tooltip. */
  setStatus(label: string, debug: string): void {
    if (this.badge.textContent !== label) this.badge.textContent = label;
    if (this.badge.title !== debug) this.badge.title = debug;
  }

  /** Adds a text input (network games): Enter sends the line via `onSend`. */
  enableInput(onSend: (text: string) => void): void {
    if (this.root.querySelector('.chat-input')) return;
    const input = el('input', 'chat-input');
    input.type = 'text';
    input.maxLength = 300;
    input.placeholder = t('chat.placeholder');
    this.input = input;
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        const t = input.value.trim();
        if (t) onSend(t);
        input.value = '';
      } else if (e.key === 'Escape') {
        input.blur();
      }
    });
    input.addEventListener('keyup', (e) => e.stopPropagation());
    this.root.append(input);
  }

  setVisible(v: boolean): void {
    this.root.classList.toggle('hidden', !v);
  }

  add(m: ChatMessage): void {
    const row = el('div', `chat-msg ${m.kind}`);
    row.append(el('span', 'chat-time', fmt(m.time)));
    if (m.kind === 'ai') row.append(el('span', 'chat-who', `${m.who ?? this.speakerName ?? t('chat.enemyCommander')}:`));
    row.append(el('span', 'chat-text', m.text));
    const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 24;
    this.list.append(row);
    while (this.list.children.length > MAX_MESSAGES) this.list.firstElementChild?.remove();
    if (atBottom) this.list.scrollTop = this.list.scrollHeight;
    if (this.collapsed && m.kind !== 'system') {
      this.unread++;
      this.unreadEl.textContent = String(this.unread);
      this.unreadEl.classList.remove('hidden');
    }
  }

  /** Re-applies the panel's own texts in the current language (messages stay as they were). */
  relocalize(): void {
    this.titleEl.textContent = t('chat.title');
    this.toggleBtn.title = this.collapsed ? t('chat.show') : t('chat.hide');
    if (this.input) this.input.placeholder = t('chat.placeholder');
  }

  get size(): number {
    return this.list.children.length;
  }
}

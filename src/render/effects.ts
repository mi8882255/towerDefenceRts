/**
 * Visual-only effects driven by GameEvents. Own wall-clock lifetime, independent of the sim.
 */
import type { DefIndex, GameEvent, GameState } from '../core/types';
import type { Camera } from './camera';

type Fx =
  | { kind: 'tracer'; x: number; y: number; tx: number; ty: number; color: string; hit: boolean; t0: number; life: number }
  | { kind: 'ring'; x: number; y: number; r: number; color: string; t0: number; life: number }
  | { kind: 'burst'; x: number; y: number; r: number; color: string; t0: number; life: number; seed: number }
  | { kind: 'text'; x: number; y: number; text: string; color: string; t0: number; life: number };

const MAX_FX = 1500;

export class Effects {
  private list: Fx[] = [];
  /** seconds, wall clock (set via update) */
  private now = 0;

  constructor(private defs: DefIndex) {}

  showDamageNumbers = true;

  update(nowSec: number): void {
    this.now = nowSec;
    this.list = this.list.filter((f) => nowSec - f.t0 < f.life);
  }

  clear(): void {
    this.list = [];
  }

  /** consume events produced by one sim step; `state` is the post-step state */
  push(events: GameEvent[], state: GameState): void {
    const t0 = this.now;
    for (const ev of events) {
      switch (ev.type) {
        case 'shot': {
          const w = this.defs.weapons.get(ev.weaponId);
          const ammo = w ? this.defs.ammoTypes.get(w.ammoTypes[0]) : undefined;
          this.add({ kind: 'tracer', x: ev.x, y: ev.y, tx: ev.tx, ty: ev.ty, hit: ev.hit, color: ammo?.color ?? '#ffd866', t0, life: 0.1 });
          break;
        }
        case 'impact': {
          const ammo = this.defs.ammoTypes.get(ev.ammoTypeId);
          // 15c: big (artillery) shells leave a longer-lived ring plus a flash
          const big = ev.radius >= 1;
          this.add({ kind: 'ring', x: ev.x, y: ev.y, r: Math.max(0.35, ev.radius), color: ammo?.color ?? '#ffaa33', t0, life: big ? 0.8 : 0.3 });
          if (big) this.add({ kind: 'burst', x: ev.x, y: ev.y, r: ev.radius * 0.8, color: ammo?.color ?? '#ffaa33', t0, life: 0.5, seed: (Math.round(ev.x * 100) * 31 + Math.round(ev.y * 100)) >>> 0 });
          break;
        }
        case 'destroyed': {
          const big = ev.kind !== 'unit';
          this.add({
            kind: 'burst', x: ev.x, y: ev.y, r: big ? 1.8 : 0.9,
            color: ev.side === 'player' ? '#7fb2ff' : '#ff7a5c', t0, life: big ? 0.9 : 0.55,
            seed: (ev.entityId * 2654435761) >>> 0,
          });
          break;
        }
        case 'damage': {
          if (!this.showDamageNumbers) break;
          const e = state.entities[ev.entityId];
          if (!e) break;
          this.add({
            kind: 'text', x: e.x + ((ev.entityId * 7) % 5 - 2) * 0.08, y: e.y - 0.4,
            text: String(Math.round(ev.amount)), color: e.side === 'player' ? '#ffb0a0' : '#fff3b0', t0, life: 0.7,
          });
          break;
        }
        default:
          break;
      }
    }
  }

  private add(f: Fx): void {
    if (this.list.length >= MAX_FX) this.list.shift();
    this.list.push(f);
  }

  /** `visibleAt` (phase 10a fog of war): effects starting on a hidden tile are not drawn. */
  draw(ctx: CanvasRenderingContext2D, cam: Camera, visibleAt?: (x: number, y: number) => boolean): void {
    const s = cam.scale;
    ctx.save();
    for (const f of this.list) {
      if (visibleAt && !visibleAt(f.x, f.y)) continue;
      const k = Math.min(1, Math.max(0, (this.now - f.t0) / f.life)); // 0..1 progress
      const a = 1 - k;
      const p = cam.worldToScreen(f.x, f.y);
      switch (f.kind) {
        case 'tracer': {
          const q = cam.worldToScreen(f.tx, f.ty);
          ctx.globalAlpha = a;
          ctx.strokeStyle = f.color;
          ctx.lineWidth = Math.max(1, s * 0.06);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.stroke();
          if (!f.hit) {
            ctx.globalAlpha = a * 0.6;
            ctx.fillStyle = '#ccc';
            ctx.fillRect(q.x - 1.5, q.y - 1.5, 3, 3);
          }
          break;
        }
        case 'ring': {
          ctx.globalAlpha = a;
          ctx.strokeStyle = f.color;
          ctx.lineWidth = Math.max(1, s * 0.08);
          ctx.beginPath();
          ctx.arc(p.x, p.y, f.r * s * (0.3 + 0.7 * k), 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 'burst': {
          const r = f.r * s * (0.25 + 0.75 * Math.sqrt(k));
          ctx.globalAlpha = a * 0.55;
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
          g.addColorStop(0, '#fff6d0');
          g.addColorStop(0.35, '#ffb347');
          g.addColorStop(1, 'rgba(255,80,20,0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
          // debris
          ctx.globalAlpha = a;
          ctx.fillStyle = f.color;
          let seed = f.seed;
          for (let i = 0; i < 8; i++) {
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            const ang = (seed / 4294967296) * Math.PI * 2;
            const d = r * (0.6 + ((seed >>> 8) % 100) / 250);
            ctx.fillRect(p.x + Math.cos(ang) * d - 1.5, p.y + Math.sin(ang) * d - 1.5, 3, 3);
          }
          break;
        }
        case 'text': {
          ctx.globalAlpha = a;
          ctx.fillStyle = f.color;
          ctx.font = `bold ${Math.max(9, Math.round(s * 0.42))}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText(f.text, p.x, p.y - k * s * 0.8);
          break;
        }
      }
    }
    ctx.restore();
  }
}

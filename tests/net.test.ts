import { describe, it, expect } from 'vitest';
import worldJson from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { stateHash } from '../src/core/hash';
import type { Side, World } from '../src/core/schema';
import type { Command } from '../src/core/types';
import { Lockstep } from '../src/net/lockstep';
import { RelayCore, type RelayConn } from '../src/net/relay-core';
import { defaultRelayUrl, normalizeRelayUrl, type ClientMsg, type ServerMsg } from '../src/net/protocol';
import { ScriptedAi } from '../src/ai/scripted';
import { buildAiView } from '../src/ai/view';
import { quietWorld } from './helpers/sim-helpers';

function demoWorld(): World {
  const r = validateWorld(worldJson);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

/** deterministic test RNG (mulberry32) */
function rng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    let t = (s = (s + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fake relay connection: frames land in an inbox and are delivered after a random latency (in rounds). */
class FakeConn implements RelayConn {
  inbox: { at: number; text: string }[] = [];
  round = 0;
  constructor(private random: () => number, private maxLatency: number) {}
  send(text: string): void {
    this.inbox.push({ at: this.round + Math.floor(this.random() * (this.maxLatency + 1)), text });
  }
  /** delivered in order (a WebSocket is ordered): everything up to the first not-yet-due frame */
  take(): ServerMsg[] {
    const out: ServerMsg[] = [];
    while (this.inbox.length && this.inbox[0].at <= this.round) out.push(JSON.parse(this.inbox.shift()!.text) as ServerMsg);
    return out;
  }
}

interface Peer {
  side: Side;
  conn: FakeConn;
  sim: Simulation;
  ls: Lockstep;
  ai: ScriptedAi;
  nextThink: number;
  issued: number;
}

describe('stateHash', () => {
  it('is stable for equal states and independent of key order', () => {
    const w = demoWorld();
    const a = new Simulation(w, 7);
    const b = new Simulation(w, 7);
    expect(stateHash(a.state)).toBe(stateHash(b.state));
    for (let i = 0; i < 50; i++) { a.step(); b.step(); }
    expect(stateHash(a.state)).toBe(stateHash(b.state));
    const reordered = JSON.parse(JSON.stringify(a.state, Object.keys(a.state).reverse()));
    const copy = { ...reordered, ...a.state };
    expect(stateHash(copy)).toBe(stateHash(a.state));
    expect(stateHash(structuredClone(a.state))).toBe(stateHash(a.state));
  });

  it('changes when the state changes', () => {
    const sim = new Simulation(demoWorld(), 1);
    const h0 = stateHash(sim.state);
    sim.state.sides.player.money += 1;
    expect(stateHash(sim.state)).not.toBe(h0);
    sim.state.sides.player.money -= 1;
    expect(stateHash(sim.state)).toBe(h0);
    const e = Object.values(sim.state.entities)[0];
    e.x += 1e-9;
    expect(stateHash(sim.state)).not.toBe(h0);
    expect(stateHash(new Simulation(demoWorld(), 2).state)).not.toBe(h0); // rng seed is part of the state
  });
});

describe('relay rooms', () => {
  class Rec implements RelayConn {
    got: ServerMsg[] = [];
    send(t: string) { this.got.push(JSON.parse(t)); }
    last() { return this.got[this.got.length - 1]; }
  }
  const setup = { world: { meta: { name: 'w' } }, seed: 5, waves: 'world' as const };

  it('hosts, joins, forwards and closes', () => {
    const relay = new RelayCore({ random: rng(1) });
    const host = new Rec(), guest = new Rec(), third = new Rec();
    relay.message(host, JSON.stringify({ t: 'host', v: 1, setup }));
    const room = host.last();
    expect(room.t).toBe('room');
    const code = (room as { code: string }).code;
    expect(code).toMatch(/^[A-Z2-9]{4}$/);

    relay.message(guest, JSON.stringify({ t: 'join', v: 1, code: 'ZZZZ' === code ? 'YYYY' : 'ZZZZ' }));
    expect(guest.last().t).toBe('error');
    // forwarding before the game starts goes nowhere
    relay.message(host, JSON.stringify({ t: 'input', tick: 5, cmds: [] }));
    expect(guest.got.length).toBe(1);

    relay.message(guest, JSON.stringify({ t: 'join', v: 1, code: code.toLowerCase() }));
    expect(host.last()).toEqual({ t: 'start', side: 'player', setup, code });
    expect(guest.last()).toEqual({ t: 'start', side: 'enemy', setup, code });

    relay.message(third, JSON.stringify({ t: 'join', v: 1, code }));
    expect(third.last()).toEqual({ t: 'error', message: `room ${code} is full` });

    relay.message(host, JSON.stringify({ t: 'input', tick: 5, cmds: [] }));
    expect(guest.last()).toEqual({ t: 'input', tick: 5, cmds: [] });
    relay.message(guest, JSON.stringify({ t: 'hash', tick: 100, hash: 42 }));
    expect(host.last()).toEqual({ t: 'hash', tick: 100, hash: 42 });
    relay.message(guest, JSON.stringify({ t: 'chat', text: 'gg' }));
    expect(host.last()).toEqual({ t: 'chat', text: 'gg' });

    expect(relay.roomCount).toBe(1);
    relay.close(guest);
    expect(host.last()).toEqual({ t: 'peerLeft' });
    expect(relay.roomCount).toBe(0);
  });

  it('rejects bad frames, version mismatch, double hosting', () => {
    const relay = new RelayCore();
    const c = new Rec();
    relay.message(c, 'not json');
    expect(c.last().t).toBe('error');
    relay.message(c, JSON.stringify({ t: 'host', v: 999, setup }));
    expect(c.last().t).toBe('error');
    relay.message(c, JSON.stringify({ t: 'host', v: 1, setup: { seed: 1 } }));
    expect(c.last().t).toBe('error');
    relay.message(c, JSON.stringify({ t: 'host', v: 1, setup }));
    expect(c.last().t).toBe('room');
    relay.message(c, JSON.stringify({ t: 'host', v: 1, setup }));
    expect(c.last()).toEqual({ t: 'error', message: 'already in a room' });
    relay.message(c, JSON.stringify({ t: 'leave' }));
    expect(relay.roomCount).toBe(0);
  });
});

describe('relay URL', () => {
  it('defaults to the page origin and normalises typed addresses', () => {
    expect(defaultRelayUrl({ protocol: 'http:', host: '192.168.1.5:5173' })).toBe('ws://192.168.1.5:5173/relay');
    expect(defaultRelayUrl({ protocol: 'https:', host: 'x.org' })).toBe('wss://x.org/relay');
    expect(defaultRelayUrl({ protocol: 'file:', host: '' })).toBe('');
    expect(normalizeRelayUrl('192.168.1.5:8080')).toBe('ws://192.168.1.5:8080/relay');
    expect(normalizeRelayUrl('http://host:8080/')).toBe('ws://host:8080/relay');
    expect(normalizeRelayUrl('wss://host/custom')).toBe('wss://host/custom');
    expect(normalizeRelayUrl('  ')).toBe('');
  });
});

describe('lockstep', () => {
  it('stalls until the peer packet for the tick arrives', () => {
    const sent: ClientMsg[] = [];
    const sim = new Simulation(quietWorld(), 1);
    const ls = new Lockstep({ sim, localSide: 'player', send: (m) => sent.push(m), inputDelay: 4, hashInterval: 1000 });
    for (let i = 0; i < 4; i++) expect(ls.step()).not.toBeNull(); // ticks < delay need no packets
    expect(sim.state.tick).toBe(4);
    expect(ls.ready()).toBe(false);
    expect(ls.step()).toBeNull();
    expect(ls.waitingFor()).toBe('enemy');
    // one packet per tick was sent, for ticks 4..8 (tick + delay)
    expect(sent.map((m) => (m.t === 'input' ? m.tick : -1))).toEqual([4, 5, 6, 7, 8]);
    ls.receive({ t: 'input', tick: 5, cmds: [] });
    expect(ls.step()).toBeNull(); // still missing tick 4
    ls.receive({ t: 'input', tick: 4, cmds: [] });
    expect(ls.step()).not.toBeNull();
    expect(ls.step()).not.toBeNull();
    expect(sim.state.tick).toBe(6);
    expect(ls.step()).toBeNull();
  });

  it('applies commands of both sides at the same tick, player first, and drops foreign-side commands', () => {
    const w = quietWorld((wi) => { wi.rules = { ...wi.rules, startMoney: { player: 1000, enemy: 1000 } }; });
    const sim = new Simulation(w, 1);
    const ls = new Lockstep({ sim, localSide: 'enemy', send: () => {}, inputDelay: 2 });
    const unit = w.units.find((u) => u.behavior !== 'supply' && !u.locked);
    const spawn = w.map.spawns.find((s) => s.side === 'player');
    expect(unit && spawn).toBeTruthy();
    // the remote (player) tries to command the enemy side: dropped
    ls.receive({ t: 'input', tick: 2, cmds: [
      { type: 'spawnUnit', side: 'player', unitId: unit!.id, spawnId: spawn!.id },
      { type: 'spawnUnit', side: 'enemy', unitId: unit!.id, spawnId: spawn!.id } as Command,
    ] });
    ls.queue({ type: 'spawnUnit', side: 'player', unitId: unit!.id, spawnId: spawn!.id }); // not ours: dropped
    ls.step(); ls.step();
    expect(sim.state.tick).toBe(2);
    const before = sim.state.sides.player.money;
    ls.step();
    expect(sim.state.sides.player.money).toBeLessThan(before);
    expect(Object.values(sim.state.entities).filter((e) => e.kind === 'unit' && e.side === 'player' && e.defId === unit!.id).length).toBe(1);
    expect(Object.values(sim.state.entities).some((e) => e.kind === 'unit' && e.side === 'enemy' && e.defId === unit!.id)).toBe(false);
  });

  it('two clients over a fake relay stay hash-identical for 2000 ticks with commands from both sides', async () => {
    const world = demoWorld();
    const random = rng(12345);
    const relay = new RelayCore({ random });
    const peers: Peer[] = [];
    const conns = { player: new FakeConn(random, 3), enemy: new FakeConn(random, 3) };
    // room setup through the relay
    relay.message(conns.player, JSON.stringify({ t: 'host', v: 1, setup: { world: {}, seed: 99, waves: 'world' } }));
    conns.player.round = 99; // deliver now
    const code = (conns.player.take()[0] as { code: string }).code;
    conns.player.round = 0;
    relay.message(conns.enemy, JSON.stringify({ t: 'join', v: 1, code }));
    for (const side of ['player', 'enemy'] as const) {
      const conn = conns[side];
      conn.round = 99;
      const start = conn.take().find((m) => m.t === 'start') as Extract<ServerMsg, { t: 'start' }>;
      conn.round = 0;
      expect(start.side).toBe(side);
      const sim = new Simulation(world, start.setup.seed);
      const ls = new Lockstep({ sim, localSide: side, send: (m) => relay.message(conn, JSON.stringify(m)), inputDelay: 5, hashInterval: 100 });
      peers.push({ side, conn, sim, ls, ai: new ScriptedAi({ random: rng(side === 'player' ? 1 : 2) }), nextThink: 20, issued: 0 });
    }

    const TICKS = 2000;
    let stalls = 0;
    for (let round = 0; round < 20000 && peers.some((p) => p.sim.state.tick < TICKS && p.sim.state.outcome === 'playing'); round++) {
      const order = random() < 0.5 ? peers : [...peers].reverse();
      for (const p of order) {
        p.conn.round = round;
        for (const m of p.conn.take()) p.ls.receive(m);
        if (p.sim.state.tick >= p.nextThink) {
          p.nextThink = p.sim.state.tick + 40;
          const d = await p.ai.think(buildAiView(p.sim, p.side));
          for (const c of d.commands) { p.ls.queue(c); p.issued++; }
        }
        const n = Math.floor(random() * 4); // uneven client speed
        for (let i = 0; i < n && p.sim.state.tick < TICKS; i++) {
          if (!p.ls.step()) { stalls++; break; }
        }
      }
    }
    const [a, b] = peers;
    // the faster one may be a few ticks ahead: bring both to the same tick by delivering everything
    for (let k = 0; k < 50 && (a.sim.state.tick !== b.sim.state.tick); k++) {
      for (const p of peers) { p.conn.round = 1e9; for (const m of p.conn.take()) p.ls.receive(m); }
      const slow = a.sim.state.tick < b.sim.state.tick ? a : b;
      slow.ls.step();
    }
    expect(a.sim.state.tick).toBe(b.sim.state.tick);
    expect(a.sim.state.tick).toBeGreaterThan(TICKS * 0.5);
    expect(a.issued).toBeGreaterThan(0);
    expect(b.issued).toBeGreaterThan(0);
    expect(stalls).toBeGreaterThan(0);
    expect(a.ls.desync).toBeNull();
    expect(b.ls.desync).toBeNull();
    expect(a.ls.hashChecks + b.ls.hashChecks).toBeGreaterThan(10);
    expect(stateHash(a.sim.state)).toBe(stateHash(b.sim.state));
    // both sides actually built something
    const built = (s: Side) => Object.values(a.sim.state.entities).filter((e) => e.side === s && e.kind !== 'unit').length;
    const initial = new Simulation(world, 99);
    const built0 = (s: Side) => Object.values(initial.state.entities).filter((e) => e.side === s && e.kind !== 'unit').length;
    expect(built('player') + built('enemy')).toBeGreaterThan(built0('player') + built0('enemy'));
  }, 60000);

  it('flags a desync when the states diverge', () => {
    const w = quietWorld();
    const sims = [new Simulation(w, 1), new Simulation(w, 1)];
    const boxes: ServerMsg[][] = [[], []];
    const lss = sims.map((sim, i) => new Lockstep({
      sim, localSide: i === 0 ? 'player' : 'enemy', inputDelay: 2, hashInterval: 10,
      send: (m) => boxes[1 - i].push(m as ServerMsg),
    }));
    let desynced = 0;
    sims[1].state.sides.enemy.money += 5; // corrupt one side
    for (let t = 0; t < 30; t++) {
      for (let i = 0; i < 2; i++) {
        for (const m of boxes[i].splice(0)) lss[i].receive(m);
        lss[i].step();
      }
    }
    for (let i = 0; i < 2; i++) for (const m of boxes[i].splice(0)) lss[i].receive(m);
    for (const l of lss) if (l.desync) desynced++;
    expect(desynced).toBe(2);
    expect(lss[0].desync!.tick).toBe(10);
  });
});

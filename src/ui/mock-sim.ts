/**
 * Throw-away stand-in for core/sim.ts so the front-end can be developed before the core exists.
 * NOT deterministic-faithful and NOT the real rules — just enough motion/events/commands to
 * exercise the renderer and HUD. Delete once `Simulation` lands (see sim-factory.ts).
 */
import type { Side, World, WorldInput } from '../core/schema';
import { WorldSchema } from '../core/schema';
import { buildDefIndex } from '../core/defs';
import { createGrid, occupy, release } from '../core/grid';
import type { Command, DefIndex, Entity, GameEvent, GameState, Grid } from '../core/types';
import type { SimLike } from './sim-factory';

// ------------------------------------------------------------------ fallback world

const ROWS = (() => {
  const W = 36, H = 22;
  const rows: string[] = [];
  for (let y = 0; y < H; y++) {
    let r = '';
    for (let x = 0; x < W; x++) {
      let c = '.';
      if ((x - 14) ** 2 + (y - 4) ** 2 < 7) c = '~';
      if ((x > 22 && x < 26 && y > 14 && y < 19)) c = '#';
      if (y === 10 && x <= 30) c = '=';
      if (x === 12 && y >= 10 && y <= 18) c = '=';
      if (y === 18 && x >= 12 && x <= 30) c = '=';
      if (x === 30 && y >= 10 && y <= 18) c = '=';
      if (x > 30 && y === 14) c = '=';
      r += c;
    }
    rows.push(r);
  }
  return rows;
})();

const FALLBACK_INPUT: WorldInput = {
  formatVersion: 1,
  meta: { name: 'Fallback test world', description: 'Inline world used when content/default-world.json is absent.' },
  rules: { tickRate: 20, startMoney: { player: 600, enemy: 0 }, income: { player: 3, enemy: 0 } },
  armorClasses: [{ id: 'light', name: 'Light' }, { id: 'heavy', name: 'Heavy' }, { id: 'structure', name: 'Structure' }],
  ammoTypes: [
    { id: 'bullet', name: 'Bullets', damage: 6, cost: 0.2, color: '#ffe08a', vsArmor: { heavy: 0.3 } },
    { id: 'ap', name: 'AP rounds', damage: 9, cost: 0.6, color: '#ff9f43', vsArmor: { heavy: 1.2 } },
    { id: 'shell', name: 'HE shells', damage: 30, cost: 2, color: '#ff6b6b', splashRadius: 1.2 },
    { id: 'flak', name: 'Flak', damage: 14, cost: 1, color: '#9be7ff' },
  ],
  weapons: [
    { id: 'mg', name: 'Machine gun', range: 4.5, reloadTime: 0.25, accuracy: 0.7, ammoTypes: ['bullet', 'ap'], targets: ['ground'] },
    { id: 'cannon', name: 'Cannon', range: 6, minRange: 1.5, reloadTime: 1.6, projectileSpeed: 9, accuracy: 0.6, ammoTypes: ['shell'], targets: ['ground'] },
    { id: 'aa', name: 'Flak gun', range: 7, reloadTime: 0.6, projectileSpeed: 14, accuracy: 0.6, ammoTypes: ['flak'], targets: ['air'] },
    { id: 'rifle', name: 'Rifle', range: 3, reloadTime: 1, accuracy: 0.5, ammoTypes: ['bullet'], targets: ['ground'] },
  ],
  towers: [
    { id: 'mg_tower', name: 'MG Nest', cost: 80, hp: 120, armorClass: 'structure', detectionRange: 5, weapons: ['mg'], ammoCapacity: 200, color: '#6d7a5a', upgrades: ['mg_range', 'mg_ap'] },
    { id: 'cannon_tower', name: 'Cannon', cost: 160, hp: 200, armorClass: 'structure', detectionRange: 6.5, weapons: ['cannon'], ammoCapacity: 30, color: '#7a6a5a', upgrades: [] },
    { id: 'aa_tower', name: 'Flak Tower', cost: 140, hp: 140, armorClass: 'structure', detectionRange: 8, weapons: ['aa', 'mg'], ammoCapacity: 120, color: '#5a6a7a', locked: true },
  ],
  units: [
    { id: 'infantry', name: 'Infantry', cost: 20, hp: 30, armorClass: 'light', detectionRange: 3.5, weapons: ['rifle'], infiniteAmmo: true, movement: 'road', speed: 1.2, radius: 0.22, bounty: 4, color: '#b5a27a' },
    { id: 'tank', name: 'Tank', cost: 120, hp: 220, armorClass: 'heavy', detectionRange: 5, weapons: ['cannon'], ammoCapacity: 20, movement: 'ground', speed: 0.8, radius: 0.42, bounty: 20, color: '#8a8f6a' },
    { id: 'plane', name: 'Bomber', cost: 150, hp: 80, armorClass: 'light', detectionRange: 5, weapons: [], movement: 'air', speed: 2.2, radius: 0.4, bounty: 25, color: '#c0c4cc' },
    { id: 'truck', name: 'Supply truck', cost: 40, hp: 50, armorClass: 'light', detectionRange: 2, movement: 'road', speed: 2, behavior: 'supply', cargo: 100, radius: 0.28, color: '#c9a45c' },
    { id: 'jeep', name: 'Recon jeep', cost: 60, hp: 60, armorClass: 'light', detectionRange: 6, weapons: ['mg'], ammoCapacity: 100, movement: 'ground', speed: 2.4, radius: 0.3, color: '#7d9a6a' },
  ],
  buildings: [
    { id: 'hq', name: 'Headquarters', kind: 'hq', cost: 0, hp: 1000, armorClass: 'structure', detectionRange: 0, w: 3, h: 3, color: '#4b5563' },
    { id: 'factory', name: 'Ammo Factory', kind: 'factory', cost: 250, hp: 400, armorClass: 'structure', detectionRange: 0, w: 2, h: 2, productionRate: 5, produces: ['bullet', 'ap', 'shell', 'flak'], storage: 300, truckUnit: 'truck', truckCount: 2, color: '#6b5b4b' },
    { id: 'lab', name: 'Lab', kind: 'lab', cost: 200, hp: 200, armorClass: 'structure', detectionRange: 0, w: 2, h: 2, color: '#4b6b6b', locked: true },
  ],
  upgrades: [
    { id: 'unlock_aa', name: 'Flak research', description: 'Unlocks the Flak Tower.', cost: 200, researchTime: 8, scope: 'global', effects: [{ type: 'unlock', defId: 'aa_tower' }] },
    { id: 'unlock_lab', name: 'Science', description: 'Unlocks the Lab.', cost: 100, researchTime: 5, scope: 'global', effects: [{ type: 'unlock', defId: 'lab' }] },
    { id: 'better_optics', name: 'Better optics', description: '+20% detection range for towers.', cost: 150, researchTime: 10, scope: 'global', requires: ['unlock_lab'], appliesTo: { kind: 'tower', ids: [] }, effects: [{ type: 'stat', stat: 'detectionRange', op: 'mul', value: 1.2 }] },
    { id: 'mg_range', name: 'Long barrel', description: '+1 range', cost: 60, scope: 'local', appliesTo: { kind: 'tower', ids: ['mg_tower'] }, effects: [{ type: 'stat', stat: 'range', op: 'add', value: 1 }] },
    { id: 'mg_ap', name: 'AP feed', description: 'Can load AP rounds', cost: 50, scope: 'local', appliesTo: { kind: 'tower', ids: ['mg_tower'] }, effects: [{ type: 'addAmmoType', ammoTypeId: 'ap' }] },
  ],
  terrainTypes: [
    { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#3d5a32' },
    { id: 'road', char: '=', name: 'Road', groundCost: 0.7, isRoad: true, buildable: false, color: '#8a7f6a' },
    { id: 'water', char: '~', name: 'Water', groundCost: null, buildable: false, color: '#2b4f6e' },
    { id: 'rock', char: '#', name: 'Rocks', groundCost: null, buildable: false, color: '#5b5650' },
  ],
  map: {
    width: 36, height: 22, rows: ROWS,
    spawns: [
      { id: 'enemy_west', side: 'enemy', x: 0.5, y: 10.5 },
      { id: 'player_base', side: 'player', x: 33.5, y: 12.5 },
    ],
    structures: [
      { defId: 'hq', side: 'player', x: 32, y: 15 },
      { defId: 'factory', side: 'player', x: 31, y: 11 },
      { defId: 'mg_tower', side: 'player', x: 14, y: 11 },
      { defId: 'mg_tower', side: 'player', x: 20, y: 9 },
      { defId: 'cannon_tower', side: 'player', x: 26, y: 11 },
      { defId: 'mg_tower', side: 'enemy', x: 3, y: 8 },
      { defId: 'hq', side: 'enemy', x: 0, y: 1 },
    ],
    buildZones: [
      { side: 'player', rect: { x: 13, y: 6, w: 23, h: 16 } },
      { side: 'enemy', rect: { x: 0, y: 0, w: 8, h: 21 } },
    ],
  },
  waves: [
    { at: 2, spawnId: 'enemy_west', groups: [{ unitId: 'infantry', count: 6, interval: 0.8 }] },
    { at: 10, spawnId: 'enemy_west', groups: [{ unitId: 'tank', count: 2, interval: 3 }, { unitId: 'plane', count: 2, interval: 2 }] },
  ],
};

export const FALLBACK_WORLD: World = WorldSchema.parse(FALLBACK_INPUT);

// ------------------------------------------------------------------ mock simulation

export class MockSim implements SimLike {
  readonly world: World;
  readonly defs: DefIndex;
  readonly grid: Grid;
  state: GameState;
  private queue: Command[] = [];
  private projId = 1;
  private waveCursor: { wave: number; group: number; spawned: number; next: number }[] = [];

  constructor(world: World) {
    this.world = world;
    this.defs = buildDefIndex(world);
    this.grid = createGrid(world, this.defs);
    this.state = {
      tick: 0, time: 0, nextId: 1, rngState: 12345,
      entities: {}, projectiles: [],
      sides: {
        player: { money: world.rules.startMoney.player, researched: [], researching: [] },
        enemy: { money: world.rules.startMoney.enemy, researched: [], researching: [] },
      },
      waveProgress: world.waves.map((w) => ({ spawned: w.groups.map(() => 0) })),
      outcome: 'playing',
    };
    for (const s of world.map.structures) this.place(s.side, s.defId, s.x, s.y, true);
    world.waves.forEach((w, wi) => w.groups.forEach((_, gi) => this.waveCursor.push({ wave: wi, group: gi, spawned: 0, next: w.at })));
  }

  private rng(): number {
    let t = (this.state.rngState = (this.state.rngState + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  enqueue(cmd: Command): void {
    this.queue.push(cmd);
  }

  private place(side: Side, defId: string, x: number, y: number, instant: boolean): Entity | null {
    const tower = this.defs.towers.get(defId);
    const b = this.defs.buildings.get(defId);
    const def = tower ?? b;
    if (!def) return null;
    const w = b?.w ?? 1, h = b?.h ?? 1;
    const id = this.state.nextId++;
    const e: Entity = {
      id, kind: tower ? 'tower' : 'building', defId, side,
      x: x + w / 2, y: y + h / 2, layer: 'ground', hp: def.hp, angle: 0,
      weapons: def.weapons.map((wid) => ({ weaponId: wid, angle: side === 'player' ? 180 : 0, cooldown: 0, targetId: null })),
      ammo: {}, upgrades: [], buildRemaining: instant ? 0 : def.buildTime,
      tile: { x, y, w, h },
    };
    if (def.ammoCapacity > 0) {
      const wd = this.defs.weapons.get(def.weapons[0]);
      if (wd) e.ammo[wd.ammoTypes[0]] = Math.round(def.ammoCapacity * (instant ? 0.25 + 0.7 * ((id * 37) % 10) / 10 : 0.5));
    }
    if (b?.kind === 'factory') { e.producing = b.produces[0] ?? null; e.productionProgress = 0; e.trucks = []; e.truckRebuild = 0; }
    occupy(this.grid, id, x, y, w, h);
    this.state.entities[id] = e;
    return e;
  }

  private spawn(side: Side, unitId: string, x: number, y: number): Entity | null {
    const def = this.defs.units.get(unitId);
    if (!def) return null;
    const id = this.state.nextId++;
    const e: Entity = {
      id, kind: 'unit', defId: unitId, side, x, y, layer: def.movement === 'air' ? 'air' : 'ground',
      hp: def.hp, angle: 0,
      weapons: def.weapons.map((wid) => ({ weaponId: wid, angle: 0, cooldown: 0, targetId: null })),
      ammo: {}, upgrades: [], buildRemaining: 0, state: 'moving',
    };
    if (def.ammoCapacity > 0) {
      const wd = this.defs.weapons.get(def.weapons[0]);
      if (wd) e.ammo[wd.ammoTypes[0]] = def.ammoCapacity;
    }
    this.state.entities[id] = e;
    return e;
  }

  private remove(id: number, events: GameEvent[]): void {
    const e = this.state.entities[id];
    if (!e) return;
    events.push({ type: 'destroyed', entityId: id, defId: e.defId, kind: e.kind, side: e.side, x: e.x, y: e.y });
    if (e.tile) release(this.grid, id);
    delete this.state.entities[id];
  }

  private hq(side: Side): Entity | undefined {
    for (const k in this.state.entities) {
      const e = this.state.entities[k];
      if (e.side === side && e.kind === 'building' && this.defs.buildings.get(e.defId)?.kind === 'hq') return e;
    }
    return undefined;
  }

  private applyCommand(cmd: Command, events: GameEvent[]): void {
    const side = this.state.sides[cmd.side];
    const reject = (reason: string): void => void events.push({ type: 'commandRejected', command: cmd, reason });
    switch (cmd.type) {
      case 'build': {
        const def = this.defs.towers.get(cmd.defId) ?? this.defs.buildings.get(cmd.defId);
        if (!def) return reject('unknown def');
        if (side.money < def.cost) return reject('not enough money');
        side.money -= def.cost;
        this.place(cmd.side, cmd.defId, cmd.x, cmd.y, false);
        return;
      }
      case 'sell': {
        const e = this.state.entities[cmd.entityId];
        if (!e || e.side !== cmd.side || e.kind === 'unit') return reject('cannot sell');
        const def = this.defs.towers.get(e.defId) ?? this.defs.buildings.get(e.defId);
        side.money += Math.floor((def?.cost ?? 0) * this.world.rules.sellRefund);
        this.remove(e.id, events);
        return;
      }
      case 'upgradeEntity': {
        const e = this.state.entities[cmd.entityId];
        const up = this.defs.upgrades.get(cmd.upgradeId);
        if (!e || !up || e.upgrades.includes(up.id)) return reject('invalid upgrade');
        if (side.money < up.cost) return reject('not enough money');
        side.money -= up.cost;
        e.upgrades.push(up.id);
        return;
      }
      case 'research': {
        const up = this.defs.upgrades.get(cmd.upgradeId);
        if (!up || side.researched.includes(up.id) || side.researching.some((r) => r.upgradeId === up.id)) return reject('invalid research');
        if (side.money < up.cost) return reject('not enough money');
        side.money -= up.cost;
        side.researching.push({ upgradeId: up.id, remaining: up.researchTime });
        return;
      }
      case 'spawnUnit': {
        const def = this.defs.units.get(cmd.unitId);
        const sp = this.world.map.spawns.find((s) => s.id === cmd.spawnId);
        if (!def || !sp) return reject('invalid spawn');
        if (side.money < def.cost) return reject('not enough money');
        side.money -= def.cost;
        const u = this.spawn(cmd.side, def.id, sp.x, sp.y);
        if (u) events.push({ type: 'spawned', entityId: u.id });
        return;
      }
      case 'setProduction': {
        const e = this.state.entities[cmd.entityId];
        if (!e) return reject('no entity');
        e.producing = cmd.ammoTypeId;
        return;
      }
    }
  }

  step(): GameEvent[] {
    const events: GameEvent[] = [];
    const st = this.state;
    if (st.outcome !== 'playing') return events;
    const dt = 1 / this.world.rules.tickRate;
    for (const c of this.queue.splice(0)) this.applyCommand(c, events);

    // economy / research / construction
    for (const s of ['player', 'enemy'] as Side[]) {
      const ss = st.sides[s];
      ss.money += this.world.rules.income[s] * dt;
      for (const r of ss.researching) r.remaining -= dt;
      for (const r of ss.researching.filter((r) => r.remaining <= 0)) {
        ss.researched.push(r.upgradeId);
        events.push({ type: 'researched', side: s, upgradeId: r.upgradeId });
      }
      ss.researching = ss.researching.filter((r) => r.remaining > 0);
    }
    const ents = Object.values(st.entities).sort((a, b) => a.id - b.id);
    for (const e of ents) {
      if (e.buildRemaining > 0) {
        e.buildRemaining = Math.max(0, e.buildRemaining - dt);
        if (e.buildRemaining === 0) events.push({ type: 'built', entityId: e.id });
      }
    }

    // waves
    for (const c of this.waveCursor) {
      const w = this.world.waves[c.wave];
      const g = w.groups[c.group];
      if (c.spawned < g.count && st.time >= c.next) {
        const sp = this.world.map.spawns.find((s) => s.id === w.spawnId);
        if (sp) {
          const u = this.spawn(w.side, g.unitId, sp.x, sp.y + (this.rng() - 0.5) * 0.6);
          if (u) events.push({ type: 'spawned', entityId: u.id });
        }
        c.spawned++;
        st.waveProgress[c.wave].spawned[c.group] = c.spawned;
        c.next = st.time + g.interval;
      }
    }
    // loop waves forever in the mock so there is always something to look at
    if (this.waveCursor.every((c) => c.spawned >= this.world.waves[c.wave].groups[c.group].count) && this.waveCursor.length) {
      const base = st.time + 4;
      this.waveCursor.forEach((c) => { c.spawned = 0; c.next = base + (this.world.waves[c.wave].at - this.world.waves[0].at); });
    }

    // units: straight line toward enemy HQ (mock — the real core uses pathfinding)
    for (const e of ents) {
      if (e.kind !== 'unit' || !st.entities[e.id]) continue;
      const def = this.defs.units.get(e.defId)!;
      const target = this.hq(e.side === 'player' ? 'enemy' : 'player');
      if (!target) continue;
      const dx = target.x - e.x, dy = target.y - e.y;
      const d = Math.hypot(dx, dy);
      const engaged = e.weapons.some((w) => w.targetId != null && st.entities[w.targetId]) && e.layer === 'ground';
      e.state = engaged ? 'engaging' : 'moving';
      const desired = (Math.atan2(dy, dx) * 180) / Math.PI;
      e.angle = turn(e.angle, desired, 180 * dt);
      if (d < 1.6) {
        // reached HQ: deal damage and vanish
        target.hp -= def.hp * 0.2;
        events.push({ type: 'damage', entityId: target.id, amount: def.hp * 0.2 });
        this.remove(e.id, events);
        if (target.hp <= 0) {
          this.remove(target.id, events);
          st.outcome = target.side === 'player' ? 'lost' : 'won';
          events.push({ type: 'outcome', outcome: st.outcome });
        }
        continue;
      }
      if (!engaged) {
        const wob = e.layer === 'air' ? Math.sin(st.time * 1.5 + e.id) * 0.4 : 0;
        e.x += (dx / d) * def.speed * dt + (-dy / d) * wob * dt;
        e.y += (dy / d) * def.speed * dt + (dx / d) * wob * dt;
      }
    }

    // combat (everything with weapons)
    for (const e of ents) {
      if (!st.entities[e.id] || e.buildRemaining > 0) continue;
      const def = e.kind === 'unit' ? this.defs.units.get(e.defId) : e.kind === 'tower' ? this.defs.towers.get(e.defId) : this.defs.buildings.get(e.defId);
      if (!def) continue;
      for (const ws of e.weapons) {
        const wd = this.defs.weapons.get(ws.weaponId);
        if (!wd) continue;
        ws.cooldown = Math.max(0, ws.cooldown - dt);
        const range = wd.range + (e.upgrades.includes('mg_range') ? 1 : 0);
        let best: Entity | null = null, bd = Infinity;
        for (const k in st.entities) {
          const t = st.entities[k];
          if (t.side === e.side || !wd.targets.includes(t.layer)) continue;
          const dd = Math.hypot(t.x - e.x, t.y - e.y);
          if (dd <= range && dd >= wd.minRange && dd < bd) { bd = dd; best = t; }
        }
        ws.targetId = best ? best.id : null;
        if (!best) continue;
        const desired = (Math.atan2(best.y - e.y, best.x - e.x) * 180) / Math.PI;
        ws.angle = turn(ws.angle, desired, def.turnRate * dt);
        if (Math.abs(angDiff(ws.angle, desired)) > wd.fireArc || ws.cooldown > 0) continue;
        // ammo
        let ammoType = wd.ammoTypes[0];
        if (!def.infiniteAmmo && def.ammoCapacity > 0) {
          const avail = wd.ammoTypes.find((a) => (e.ammo[a] ?? 0) >= wd.ammoPerShot);
          if (!avail) {
            if ((e as Entity & { _dry?: boolean })._dry !== true) events.push({ type: 'outOfAmmo', entityId: e.id });
            (e as Entity & { _dry?: boolean })._dry = true;
            continue;
          }
          ammoType = avail;
          e.ammo[avail] -= wd.ammoPerShot;
        }
        ws.cooldown = wd.reloadTime;
        const ammo = this.defs.ammoTypes.get(ammoType)!;
        const hit = this.rng() < wd.accuracy;
        const tx = best.x + (hit ? 0 : (this.rng() - 0.5) * 2), ty = best.y + (hit ? 0 : (this.rng() - 0.5) * 2);
        const dmg = ammo.damage * wd.damageMul;
        if (wd.projectileSpeed > 0) {
          st.projectiles.push({ id: this.projId++, side: e.side, ammoTypeId: ammoType, weaponId: wd.id, sourceId: e.id, x: e.x, y: e.y, tx, ty, speed: wd.projectileSpeed, hit, targetId: best.id, damage: dmg, layer: best.layer });
        } else {
          events.push({ type: 'shot', sourceId: e.id, weaponId: wd.id, x: e.x, y: e.y, tx, ty, hit });
          if (hit) this.damage(best, dmg, events);
        }
      }
    }

    // projectiles
    st.projectiles = st.projectiles.filter((p) => {
      const t = p.targetId != null ? st.entities[p.targetId] : undefined;
      if (t && p.hit) { p.tx = t.x; p.ty = t.y; }
      const dx = p.tx - p.x, dy = p.ty - p.y, d = Math.hypot(dx, dy), step = p.speed * dt;
      if (d <= step) {
        const ammo = this.defs.ammoTypes.get(p.ammoTypeId);
        events.push({ type: 'impact', x: p.tx, y: p.ty, radius: ammo?.splashRadius ?? 0, ammoTypeId: p.ammoTypeId });
        if (p.hit && t) this.damage(t, p.damage, events);
        return false;
      }
      p.x += (dx / d) * step; p.y += (dy / d) * step;
      return true;
    });

    // fake logistics: factories slowly top up player towers (no trucks in the mock)
    if (st.tick % (this.world.rules.tickRate * 3) === 0) {
      for (const e of Object.values(st.entities)) {
        if (e.kind !== 'tower' || e.side !== 'player') continue;
        const def = this.defs.towers.get(e.defId)!;
        const wd = this.defs.weapons.get(def.weapons[0]);
        if (!wd) continue;
        const total = Object.values(e.ammo).reduce((a, b) => a + b, 0);
        if (total < def.ammoCapacity * 0.3 && this.rng() < 0.3) {
          e.ammo[wd.ammoTypes[0]] = (e.ammo[wd.ammoTypes[0]] ?? 0) + Math.round(def.ammoCapacity * 0.5);
          (e as Entity & { _dry?: boolean })._dry = false;
          events.push({ type: 'delivered', truckId: 0, toId: e.id, rounds: Math.round(def.ammoCapacity * 0.5) });
        }
      }
    }

    st.tick++;
    st.time = st.tick * dt;
    return events;
  }

  private damage(t: Entity, amount: number, events: GameEvent[]): void {
    if (!this.state.entities[t.id]) return;
    t.hp -= amount;
    events.push({ type: 'damage', entityId: t.id, amount });
    if (t.hp <= 0) {
      if (t.side === 'enemy') this.state.sides.player.money += this.defs.units.get(t.defId)?.bounty ?? 0;
      this.remove(t.id, events);
    }
  }
}

function angDiff(a: number, b: number): number {
  return ((b - a) % 360 + 540) % 360 - 180;
}
function turn(from: number, to: number, maxStep: number): number {
  const d = angDiff(from, to);
  const r = Math.abs(d) <= maxStep ? to : from + Math.sign(d) * maxStep;
  return ((r % 360) + 360) % 360;
}

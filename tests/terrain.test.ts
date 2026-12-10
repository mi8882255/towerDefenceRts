import { describe, expect, it } from 'vitest';
import type { World, WorldInput } from '../src/core/schema';
import { WorldSchema } from '../src/core/schema';
import { Simulation } from '../src/core/sim';
import type { Entity, GameEvent, GameState } from '../src/core/types';
import { isRoad } from '../src/core/grid';
import { placeStructure, removeEntity, spawnUnit } from '../src/core/economy';
import { findPath, pathStats } from '../src/core/pathfinding';
import { PATH_BUDGET, moveAlongPath } from '../src/core/movement';
import { minTerrainCost, nearestPassableTile, pathMode, routeCost, terrainCost, tileCost, unitMobility } from '../src/core/terrain';
import { ctxOf, quietWorld } from './helpers/sim-helpers';

/*
 * Tiny map (16x10), road along row 5; HQs at (0,3) and (14,6).
 * Terrain for these tests:  '.' grass (wheeled 3, foot 1.5, tracked → groundCost 1), '=' road (no moveCost: 1),
 * 's' swamp (wheeled impassable, foot 2, tracked → groundCost 2), '#' rock, '~' water.
 */
function terrainWorld(mod: (w: WorldInput) => void = () => {}): World {
  return quietWorld((w) => {
    w.terrainTypes = [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, moveCost: { wheeled: 3, foot: 1.5 }, color: '#4a7' },
      { id: 'road', char: '=', name: 'Road', groundCost: 0.7, isRoad: true, buildable: false, color: '#aa9' },
      { id: 'swamp', char: 's', name: 'Swamp', groundCost: 2, moveCost: { wheeled: null, foot: 2 }, color: '#585' },
      { id: 'rock', char: '#', name: 'Rock', groundCost: null, buildable: false, color: '#666' },
      { id: 'water', char: '~', name: 'Water', groundCost: null, buildable: false, color: '#36c' },
    ];
    const base = { cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, speed: 1 } as const;
    w.units.push(
      { ...base, id: 'car', name: 'Car', movement: 'road' },                       // wheeled
      { ...base, id: 'tank', name: 'Tank', movement: 'ground' },                   // tracked
      { ...base, id: 'grunt', name: 'Grunt', movement: 'road', mobility: 'foot' }, // foot
      { ...base, id: 'jet', name: 'Jet', movement: 'air' },
    );
    mod(w);
  });
}

const sim0 = (mod?: (w: WorldInput) => void) => new Simulation(terrainWorld(mod));
const tileIdx = (s: Simulation, ch: string) => s.defs.terrainByChar.get(ch)!;
const setRow = (w: WorldInput, y: number, x0: number, s: string) => {
  const r = w.map.rows[y];
  w.map.rows[y] = r.slice(0, x0) + s + r.slice(x0 + s.length);
};

describe('terrain: mobility and tile cost', () => {
  it('derives mobility from movement unless set', () => {
    expect(unitMobility({ movement: 'road' })).toBe('wheeled');
    expect(unitMobility({ movement: 'ground' })).toBe('tracked');
    expect(unitMobility({ movement: 'road', mobility: 'foot' })).toBe('foot');
    expect(unitMobility({ movement: 'ground', mobility: 'wheeled' })).toBe('wheeled');
    expect(unitMobility({ movement: 'air', mobility: 'foot' })).toBe('air');
    // rules.offRoad = false: the legacy movement mode
    expect(pathMode({ offRoad: false }, { movement: 'road' })).toBe('road');
    expect(pathMode({ offRoad: false }, { movement: 'ground', mobility: 'foot' })).toBe('ground');
    expect(pathMode({ offRoad: true }, { movement: 'road' })).toBe('wheeled');
  });

  it('moveCost columns, fallbacks (road 1, else groundCost) and impassable', () => {
    const s = sim0();
    const g = tileIdx(s, '.'), r = tileIdx(s, '='), sw = tileIdx(s, 's'), rock = tileIdx(s, '#');
    expect(terrainCost(s.defs, 'wheeled', g)).toBe(3);
    expect(terrainCost(s.defs, 'foot', g)).toBe(1.5);
    expect(terrainCost(s.defs, 'tracked', g)).toBe(1);      // no column → groundCost
    expect(terrainCost(s.defs, 'wheeled', r)).toBe(1);      // road without moveCost → 1 (not groundCost 0.7)
    expect(terrainCost(s.defs, 'ground', r)).toBe(0.7);     // legacy ground keeps groundCost
    expect(terrainCost(s.defs, 'road', g)).toBeNull();      // legacy road: roads only
    expect(terrainCost(s.defs, 'wheeled', sw)).toBeNull();  // explicit null column
    expect(terrainCost(s.defs, 'tracked', sw)).toBe(2);
    expect(terrainCost(s.defs, 'foot', rock)).toBeNull();
    expect(minTerrainCost(s.defs, 'wheeled')).toBe(1);
    // structures and out of bounds are impassable
    expect(tileCost(s.grid, s.defs, 'tracked', 0.5, 3.5)).toBeNull(); // player HQ
    expect(tileCost(s.grid, s.defs, 'tracked', -1, 3)).toBeNull();
    expect(tileCost(s.grid, s.defs, 'wheeled', 3.5, 5.5)).toBe(1);
  });

  it('a tile impassable for one mobility is passable for another', () => {
    // swamp wall across the map at x=8 except rock... wheeled can't cross, foot / tracked can
    const s = sim0((w) => { for (let y = 0; y < 10; y++) setRow(w, y, 8, 's'); });
    const from = { x: 2.5, y: 1.5 }, to = { x: 12.5, y: 1.5 };
    expect(findPath(s.grid, s.defs, 'wheeled', from, to)).toBeNull();
    const foot = findPath(s.grid, s.defs, 'foot', from, to)!;
    expect(foot).not.toBeNull();
    expect(foot.some((p) => Math.floor(p.x) === 8)).toBe(true);
    expect(findPath(s.grid, s.defs, 'tracked', from, to)).not.toBeNull();
  });

  it('time-weighted path prefers the road when it is faster; tracked drives straight', () => {
    const s = sim0();
    const from = { x: 2.5, y: 3.5 }, to = { x: 13.5, y: 3.5 };
    const wheeled = findPath(s.grid, s.defs, 'wheeled', from, to)!;
    const onRoad = wheeled.filter((p) => isRoad(s.grid, s.defs, p.x, p.y)).length;
    expect(onRoad).toBeGreaterThanOrEqual(7);
    const tracked = findPath(s.grid, s.defs, 'tracked', from, to)!;
    expect(tracked.every((p) => p.y === 3.5)).toBe(true);
    // the road detour is cheaper in time than the straight grass line for wheeled
    const straight = [...tracked];
    expect(routeCost(s.grid, s.defs, 'wheeled', from, wheeled)).toBeLessThan(routeCost(s.grid, s.defs, 'wheeled', from, straight));
  });

  it('8-connected without corner cutting', () => {
    const s = sim0((w) => { setRow(w, 1, 3, '#'); setRow(w, 2, 2, '#'); });
    // (2,1) → (3,2) diagonal is blocked by rocks at (3,1) and (2,2)
    const p = findPath(s.grid, s.defs, 'tracked', { x: 2.5, y: 1.5 }, { x: 3.5, y: 2.5 })!;
    expect(p.length).toBeGreaterThan(1);
  });

  it('land units leave the start building footprint and reach a goal inside a footprint', () => {
    const s = sim0();
    const p = findPath(s.grid, s.defs, 'wheeled', { x: 1, y: 4 }, { x: 15, y: 7 })!; // HQ centre → enemy HQ centre
    expect(p).not.toBeNull();
    expect(p[p.length - 1]).toEqual({ x: 15, y: 7 });
  });

  it('nearestPassableTile skips impassable tiles and structures', () => {
    const s = sim0();
    const p = nearestPassableTile(s.grid, s.defs, 'tracked', { x: 1, y: 4 })!;
    expect(tileCost(s.grid, s.defs, 'tracked', p.x, p.y)).not.toBeNull();
    expect(Math.hypot(p.x - 1, p.y - 4)).toBeLessThan(2);
  });
});

describe('terrain: movement, fuel', () => {
  function mover(s: Simulation, unitId: string, at = { x: 2.5, y: 1.5 }): Entity {
    const e = spawnUnit(ctxOf(s), 'player', unitId, at);
    e.path = [{ x: 12.5, y: at.y }];
    e.pathIndex = 0;
    return e;
  }

  it('off-road is slower in time (speed / cost); road at full speed', () => {
    const s = sim0();
    const ctx = ctxOf(s);
    const car = mover(s, 'car');                       // grass: wheeled 3
    const tank = mover(s, 'tank', { x: 2.5, y: 0.5 }); // grass: tracked 1
    const road = mover(s, 'car', { x: 2.5, y: 5.5 });  // road
    for (let i = 0; i < 20; i++) { moveAlongPath(ctx, car, 1); moveAlongPath(ctx, tank, 1); moveAlongPath(ctx, road, 1); }
    expect(car.x - 2.5).toBeCloseTo(1 / 3, 6);
    expect(tank.x - 2.5).toBeCloseTo(1, 6);
    expect(road.x - 2.5).toBeCloseTo(1, 6);
  });

  it('cost is taken tile by tile (split at tile borders)', () => {
    const s = sim0((w) => setRow(w, 0, 3, '===')); // road on tiles 3..5 of row 0
    const ctx = ctxOf(s);
    const car = mover(s, 'car', { x: 2.5, y: 0.5 });
    // 0.5 tile of grass (cost 3 → 1.5) + 2.5 tiles of road... budget 2.5 per 2.5 s: 1.5 grass + 1 road
    for (let i = 0; i < 50; i++) moveAlongPath(ctx, car, 1);
    expect(car.x).toBeCloseTo(4, 6);
  });

  it('fuel = fuelUse × cost per tile', () => {
    const s = sim0((w) => { w.units.find((u) => u.id === 'car')!.fuelUse = 2; });
    const ctx = ctxOf(s);
    const car = mover(s, 'car');
    car.fuel = 100;
    for (let i = 0; i < 20; i++) moveAlongPath(ctx, car, 1);
    // 1/3 tile on cost-3 grass: 1/3 × 3 × 2
    expect(car.fuel).toBeCloseTo(98, 6);
    const r = mover(s, 'car', { x: 2.5, y: 5.5 });
    r.fuel = 100;
    for (let i = 0; i < 20; i++) moveAlongPath(ctx, r, 1);
    expect(r.fuel).toBeCloseTo(98, 6); // 1 tile of road × 2
    // a tank: fuel limits the cost-weighted budget
    const lim = mover(s, 'car');
    lim.fuel = 1.5;
    for (let i = 0; i < 40; i++) moveAlongPath(ctx, lim, 1);
    expect(lim.fuel).toBe(0);
    expect(lim.x - 2.5).toBeCloseTo(0.25, 6); // 1.5 fuel / (2 × 3)
  });

  it('air ignores terrain', () => {
    const s = sim0();
    const ctx = ctxOf(s);
    const jet = mover(s, 'jet');
    for (let i = 0; i < 20; i++) moveAlongPath(ctx, jet, 1);
    expect(jet.x - 2.5).toBeCloseTo(1, 6);
  });
});

describe('terrain: rules.offRoad (12f)', () => {
  it('offRoad false keeps road units on the road; offRoad true lets them cut across', () => {
    const run = (offRoad: boolean) => {
      const s = new Simulation(quietWorld((w) => {
        w.rules!.offRoad = offRoad;
        w.units.push({ id: 'car', name: 'Car', cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, speed: 2, movement: 'road' });
      }));
      const u = spawnUnit(ctxOf(s), 'enemy', 'car', { x: 12.5, y: 1.5 });
      let offRoadTicks = 0;
      for (let i = 0; i < 20 * 10; i++) { s.step(); if (!isRoad(s.grid, s.defs, u.x, u.y)) offRoadTicks++; }
      return { offRoadTicks, u };
    };
    const legacy = run(false);
    // legacy: snaps onto the road first, then never leaves it
    expect(legacy.u.y).toBe(5.5);
    expect(legacy.offRoadTicks).toBeLessThan(20 * 3);
    const rts = run(true);
    // tiny world: grass groundCost 1 = road speed, so the car drives straight across the grass to the HQ
    expect(rts.offRoadTicks).toBeGreaterThan(20 * 3);
    expect(rts.u.y).toBeLessThan(5);
    expect(rts.u.x).toBeLessThan(2.6);
  });
});

// ---------------------------------------------------------------- logistics

function logiWorld(mod: (w: WorldInput) => void = () => {}): World {
  return terrainWorld((w) => {
    w.rules = { ...w.rules, startMoney: { player: 500, enemy: 0 } };
    w.ammoTypes = [{ id: 'bullet', name: 'Bullet', damage: 10, cost: 1 }];
    w.units.push({ id: 'truck', name: 'Truck', cost: 0, hp: 10, armorClass: 'light', detectionRange: 0,
      movement: 'road', speed: 4, behavior: 'supply', cargo: 40 });
    w.buildings.push({ id: 'factory', name: 'Factory', kind: 'factory', cost: 200, hp: 100, armorClass: 'light',
      detectionRange: 0, w: 2, h: 2, productionRate: 10, produces: ['bullet'], storage: 100,
      truckUnit: 'truck', truckCount: 1, truckRebuildTime: 5 });
    mod(w);
  });
}
const delivered = (ev: GameEvent[], id: number) => ev.filter((e) => e.type === 'delivered' && e.toId === id);
const byDef = (s: Simulation, id: string) => Object.values(s.state.entities).filter((e) => e.defId === id);

describe('terrain: logistics', () => {
  it('trucks deliver off-road (a tower far from any road); offRoad false does not', () => {
    const run = (offRoad: boolean) => {
      const s = new Simulation(logiWorld((w) => {
        w.rules!.offRoad = offRoad;
        w.map.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 6 }, { defId: 'mg', side: 'player', x: 3, y: 9 });
      }));
      const mg = byDef(s, 'mg')[0];
      mg.ammo = { bullet: 5 };
      byDef(s, 'factory')[0].ammo = { bullet: 100 };
      return { n: delivered(s.run(30), mg.id).length, ammo: mg.ammo.bullet };
    };
    const rts = run(true);
    expect(rts.n).toBeGreaterThan(0);
    expect(rts.ammo).toBeGreaterThan(5);
    expect(run(false).n).toBe(0);
  });

  it('maxServiceDistance is measured in path cost (slow terrain counts more)', () => {
    // tower 8 grass tiles from the factory: in range at cost 1 (tracked trucks), out of range at wheeled cost 3
    const run = (mobility: 'wheeled' | 'tracked') => {
      const s = new Simulation(logiWorld((w) => {
        w.rules!.logistics = { maxServiceDistance: 12 };
        w.units.find((u) => u.id === 'truck')!.mobility = mobility;
        for (let y = 5; y < 6; y++) setRow(w, y, 0, '................'); // no road at all
        w.map.structures!.push({ defId: 'factory', side: 'player', x: 0, y: 0 }, { defId: 'mg', side: 'player', x: 6, y: 8 });
      }));
      const mg = byDef(s, 'mg')[0];
      mg.ammo = { bullet: 5 };
      byDef(s, 'factory')[0].ammo = { bullet: 100 };
      return delivered(s.run(30), mg.id).length;
    };
    expect(run('tracked')).toBeGreaterThan(0);
    expect(run('wheeled')).toBe(0);
  });

  it('12c.2: an orphan truck adopts the nearest own factory as its new home', () => {
    const s = new Simulation(logiWorld((w) => {
      w.map.structures!.push({ defId: 'factory', side: 'player', x: 2, y: 6 }, { defId: 'factory', side: 'player', x: 5, y: 7 });
    }));
    s.step();
    const [f1, f2] = byDef(s, 'factory');
    const t = byDef(s, 'truck').find((e) => e.homeId === f1.id)!;
    removeEntity(ctxOf(s), f1.id);
    s.step();
    expect(t.homeId).toBe(f2.id);
    // no factory left: it stays an orphan
    removeEntity(ctxOf(s), f2.id);
    s.step();
    expect(t.homeId).toBeUndefined();
  });
});

// ---------------------------------------------------------------- sim: save / load, queue, budget

describe('terrain: simulation', () => {
  it('save / load mid-move on mixed terrain is exact', () => {
    const w = terrainWorld((w) => { for (let y = 0; y < 5; y++) setRow(w, y, 6, 'ss'); });
    const a = new Simulation(w, 7);
    const ctx = ctxOf(a);
    for (let i = 0; i < 6; i++) spawnUnit(ctx, 'enemy', i % 2 ? 'grunt' : 'tank', { x: 12.5 - i * 0.3, y: 1.5 + i * 0.2 });
    a.run(3.05);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    const b = Simulation.fromState(w, saved);
    a.run(5); b.run(5);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
  });

  it('12c.3: loadState keeps commands enqueued before it', () => {
    const w = terrainWorld((w) => { w.rules!.startMoney = { player: 1000, enemy: 0 }; });
    const a = new Simulation(w);
    const saved = JSON.parse(JSON.stringify(a.state)) as GameState;
    a.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    expect(a.pendingCommands()).toHaveLength(1);
    a.loadState(saved);
    a.step();
    expect(byDef(a, 'mg')).toHaveLength(1);
    expect(a.pendingCommands()).toHaveLength(0);
  });

  it('path requests are budgeted per tick (deterministic, id order); the rest wait', () => {
    const s = sim0();
    const ctx = ctxOf(s);
    const units: Entity[] = [];
    for (let i = 0; i < PATH_BUDGET + 10; i++) units.push(spawnUnit(ctx, 'enemy', 'tank', { x: 12.5, y: 0.5 + (i % 9) }));
    s.step();
    const withPath = units.filter((u) => u.path);
    expect(withPath).toHaveLength(PATH_BUDGET);
    expect(withPath.map((u) => u.id)).toEqual(units.slice(0, PATH_BUDGET).map((u) => u.id));
    s.step();
    expect(units.every((u) => u.path)).toBe(true);
  });
});

// ---------------------------------------------------------------- big map performance

/** 160×100: grass, forest blobs, rock / swamp blobs, a road grid every 25 tiles, HQs in opposite corners. */
function bigWorld(): World {
  const W = 160, H = 100;
  let seed = 12345;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const g: string[][] = Array.from({ length: H }, () => Array.from({ length: W }, () => '.'));
  for (let k = 0; k < 140; k++) {
    const cx = Math.floor(rnd() * W), cy = Math.floor(rnd() * H), r = 1 + Math.floor(rnd() * 4);
    const ch = k % 3 === 0 ? '#' : k % 3 === 1 ? 's' : 'f';
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      if (x >= 0 && y >= 0 && x < W && y < H && (x - cx) ** 2 + (y - cy) ** 2 <= r * r) g[y][x] = ch;
    }
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (y % 25 === 12 || x % 25 === 12) g[y][x] = '=';
  for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) g[y][x] = '.';
  for (let y = H - 6; y < H - 2; y++) for (let x = W - 6; x < W - 2; x++) g[y][x] = '.';
  const input: WorldInput = {
    formatVersion: 1, meta: { name: 'big' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'bullet', name: 'Bullet', damage: 10 }],
    weapons: [], towers: [],
    units: [
      { id: 'car', name: 'Car', cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, movement: 'road', speed: 1.5 },
      { id: 'tank', name: 'Tank', cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, movement: 'ground', speed: 1 },
      { id: 'grunt', name: 'Grunt', cost: 0, hp: 100, armorClass: 'light', detectionRange: 0, movement: 'road', mobility: 'foot', speed: 0.6 },
    ],
    buildings: [{ id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 500, armorClass: 'light', detectionRange: 0, w: 2, h: 2 }],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, moveCost: { wheeled: 1.6, foot: 1.2, tracked: 1.3 }, color: '#4a7' },
      { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, buildable: false, color: '#aa9' },
      { id: 'forest', char: 'f', name: 'Forest', groundCost: 2, moveCost: { wheeled: 3, foot: 1.5, tracked: 2 }, color: '#252' },
      { id: 'swamp', char: 's', name: 'Swamp', groundCost: 2, moveCost: { wheeled: null, foot: 2.5, tracked: 3 }, color: '#585' },
      { id: 'rock', char: '#', name: 'Rock', groundCost: null, buildable: false, color: '#666' },
    ],
    map: {
      width: W, height: H, rows: g.map((r) => r.join('')),
      spawns: [{ id: 'p1', side: 'player', x: 3.5, y: 3.5 }, { id: 'e1', side: 'enemy', x: W - 3.5, y: H - 3.5 }],
      structures: [{ defId: 'hq', side: 'player', x: 3, y: 3 }, { defId: 'hq', side: 'enemy', x: W - 5, y: H - 5 }],
      buildZones: [],
    },
    waves: [],
    rules: { income: { player: 0, enemy: 0 }, winOnWavesCleared: false },
  };
  return WorldSchema.parse(input);
}

describe('terrain: big map performance (160×100, ~300 units)', () => {
  it('A* time and tick time stay bounded', () => {
    const w = bigWorld();
    const s = new Simulation(w);
    // raw A*: 200 cross-map searches, cold cache (distinct endpoints)
    const modes = ['wheeled', 'tracked', 'foot'] as const;
    let worst = 0;
    const t0 = performance.now();
    const before = pathStats.searches;
    for (let i = 0; i < 200; i++) {
      const from = { x: 10.5 + (i % 20) * 2, y: 10.5 + Math.floor(i / 20) * 3 };
      const ts = performance.now();
      findPath(s.grid, s.defs, modes[i % 3], from, { x: w.map.width - 4, y: w.map.height - 4 });
      worst = Math.max(worst, performance.now() - ts);
    }
    const astarMs = (performance.now() - t0) / (pathStats.searches - before);

    // sim: 150 units per side marching across the map
    const ctx = ctxOf(s);
    const ids = ['car', 'tank', 'grunt'];
    for (let i = 0; i < 300; i++) {
      const side = i % 2 ? 'enemy' : 'player';
      const x = side === 'player' ? 8.5 + (i % 15) : w.map.width - 8.5 - (i % 15);
      const y = side === 'player' ? 8.5 + Math.floor(i / 30) : w.map.height - 8.5 - Math.floor(i / 30);
      const p = s.grid.occupancy[Math.floor(y) * w.map.width + Math.floor(x)] === 0 ? { x, y } : { x: x + 0.5, y };
      spawnUnit(ctx, side, ids[i % 3], p);
    }
    const ticks: number[] = [];
    for (let i = 0; i < 400; i++) {
      if (i === 200) placeStructure(ctxOf(s), 'player', 'hq', 80, 60, true); // grid.version bump: everyone re-paths
      const ts = performance.now();
      s.step();
      ticks.push(performance.now() - ts);
    }
    ticks.sort((a, b) => a - b);
    const avg = ticks.reduce((a, b) => a + b, 0) / ticks.length;
    const max = ticks[ticks.length - 1];
    process.stderr.write(`[perf] A* avg ${astarMs.toFixed(2)} ms, worst ${worst.toFixed(2)} ms; ` +
      `tick avg ${avg.toFixed(2)} ms, p95 ${ticks[Math.floor(ticks.length * 0.95)].toFixed(2)} ms, max ${max.toFixed(2)} ms\n`);
    expect(astarMs).toBeLessThan(25);
    expect(max).toBeLessThan(400);
    expect(avg).toBeLessThan(50);
  });
});

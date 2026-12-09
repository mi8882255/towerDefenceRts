// Generates src/content/default-world.json from tools/demo-defs.json + a procedurally drawn map.
// Usage: node tools/gen-demo-world.mjs
import fs from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const defs = JSON.parse(fs.readFileSync(root + 'tools/demo-defs.json', 'utf8'));

const W = 64, H = 36;
const g = Array.from({ length: H }, () => Array(W).fill('.'));
const set = (x, y, c) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y][x] = c; };
const blob = (cx, cy, r, c) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r + 1) set(x, y, c); };

// forests and rocks
[[12, 4, 2], [20, 30, 3], [46, 8, 2], [50, 27, 3], [24, 13, 1], [41, 20, 2]].forEach(([x, y, r]) => blob(x, y, r, 'f'));
[[16, 21, 1], [26, 3, 2], [52, 13, 1], [38, 31, 2], [10, 31, 1]].forEach(([x, y, r]) => blob(x, y, r, '#'));
// river, wiggling around x=34
for (let y = 0; y < H; y++) { const x0 = 34 + Math.round(Math.sin(y / 5) * 1.2); set(x0, y, '~'); set(x0 + 1, y, '~'); }
// roads as polylines (axis-aligned segments); river tiles become bridges
const road = (pts) => { for (let i = 1; i < pts.length; i++) { let [x, y] = pts[i - 1]; const [tx, ty] = pts[i];
  while (true) { set(x, y, g[y][x] === '~' || g[y][x] === 'b' ? 'b' : '='); if (x === tx && y === ty) break; x += Math.sign(tx - x); y += Math.sign(ty - y); } } };
road([[6, 17], [57, 17]]);                                // main road
road([[63, 5], [40, 5], [40, 10], [28, 10], [28, 17]]);   // north approach
road([[63, 30], [44, 30], [44, 24], [30, 24], [30, 17]]); // south approach
road([[6, 17], [6, 8], [20, 8]]);                         // player rear supply roads
road([[6, 17], [6, 26], [20, 26]]);
road([[57, 17], [57, 10], [62, 10]]);                     // enemy rear road

const world = {
  formatVersion: 1,
  meta: { name: 'Demo: River Crossing', author: 'tdrts', description: 'Hold the river line. Keep the ammo trucks rolling.' },
  rules: { tickRate: 20, startMoney: { player: 500, enemy: 300 }, income: { player: 3, enemy: 3 }, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: true,
    logistics: { maxServiceDistance: 40, dangerMemory: 45, dangerRadius: 3, avoidVisibleThreats: true } },
  ...defs,
  terrainTypes: [
    { id: 'grass', char: '.', name: 'Grass', groundCost: 1, isRoad: false, buildable: true, color: '#3f6b35' },
    { id: 'road', char: '=', name: 'Road', groundCost: 0.7, isRoad: true, buildable: false, color: '#8a7a5c' },
    { id: 'bridge', char: 'b', name: 'Bridge', groundCost: 1, isRoad: true, buildable: false, color: '#6e5a3a' },
    { id: 'forest', char: 'f', name: 'Forest', groundCost: 2.5, isRoad: false, buildable: true, color: '#2a4d27' },
    { id: 'rock', char: '#', name: 'Rock', groundCost: null, isRoad: false, buildable: false, color: '#6b6b6b' },
    { id: 'water', char: '~', name: 'Water', groundCost: null, isRoad: false, buildable: false, color: '#2d5f8a' },
  ],
  map: {
    width: W, height: H, rows: g.map((r) => r.join('')),
    spawns: [
      { id: 'p_main', side: 'player', x: 6, y: 17 },
      { id: 'e_north', side: 'enemy', x: 63, y: 5 },
      { id: 'e_south', side: 'enemy', x: 63, y: 30 },
      { id: 'e_main', side: 'enemy', x: 57, y: 17 },
      { id: 'e_air', side: 'enemy', x: 63, y: 18 },
    ],
    structures: [
      { defId: 'hq', side: 'player', x: 3, y: 14 },
      { defId: 'ammo_factory', side: 'player', x: 4, y: 9 },
      { defId: 'mg_nest', side: 'player', x: 27, y: 15 },
      { defId: 'cannon_tower', side: 'player', x: 25, y: 18 },
      { defId: 'hq', side: 'enemy', x: 59, y: 18 },
      { defId: 'ammo_factory', side: 'enemy', x: 59, y: 12 },
      { defId: 'munitions_plant', side: 'enemy', x: 52, y: 19 },
      { defId: 'mg_nest', side: 'enemy', x: 42, y: 15 },
      { defId: 'cannon_tower', side: 'enemy', x: 45, y: 18 },
      { defId: 'flak_tower', side: 'enemy', x: 54, y: 15 },
    ],
    buildZones: [
      { side: 'player', rect: { x: 0, y: 0, w: 32, h: H } },
      { side: 'enemy', rect: { x: 37, y: 0, w: 27, h: H } },
    ],
  },
  waves: [
    { at: 20, spawnId: 'e_north', groups: [{ unitId: 'infantry', count: 6, interval: 1.2 }] },
    { at: 45, spawnId: 'e_south', groups: [{ unitId: 'infantry', count: 8, interval: 1 }, { unitId: 'apc', count: 1, interval: 3 }] },
    { at: 75, spawnId: 'e_main', groups: [{ unitId: 'buggy', count: 3, interval: 2 }] },
    { at: 100, spawnId: 'e_north', groups: [{ unitId: 'infantry', count: 10, interval: 0.8 }, { unitId: 'apc', count: 2, interval: 3 }] },
    { at: 130, spawnId: 'e_air', groups: [{ unitId: 'attack_plane', count: 2, interval: 4 }] },
    { at: 160, spawnId: 'e_north', groups: [{ unitId: 'tank', count: 2, interval: 4 }, { unitId: 'infantry', count: 8, interval: 1 }] },
    { at: 200, spawnId: 'e_south', groups: [{ unitId: 'apc', count: 4, interval: 2.5 }, { unitId: 'buggy', count: 4, interval: 1.5 }] },
    { at: 240, spawnId: 'e_air', groups: [{ unitId: 'stealth_drone', count: 3, interval: 2 }, { unitId: 'bomber', count: 1, interval: 1 }] },
    { at: 270, spawnId: 'e_main', groups: [{ unitId: 'tank', count: 2, interval: 3 }, { unitId: 'apc', count: 3, interval: 2 }] },
    { at: 320, spawnId: 'e_north', groups: [{ unitId: 'infantry', count: 15, interval: 0.6 }, { unitId: 'tank', count: 2, interval: 3 }] },
    { at: 320, spawnId: 'e_south', groups: [{ unitId: 'buggy', count: 6, interval: 1 }, { unitId: 'apc', count: 4, interval: 2 }] },
    { at: 370, spawnId: 'e_air', groups: [{ unitId: 'bomber', count: 2, interval: 3 }, { unitId: 'attack_plane', count: 3, interval: 2 }] },
    { at: 420, spawnId: 'e_main', groups: [{ unitId: 'tank', count: 4, interval: 2 }, { unitId: 'infantry', count: 24, interval: 0.5 }, { unitId: 'apc', count: 4, interval: 2 }] },
  ],
};
fs.writeFileSync(root + 'src/content/default-world.json', JSON.stringify(world, null, 2) + '\n');
console.log(world.map.rows.join('\n'));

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
// ore deposits ('$', resource terrain): two safe ones behind each line, one exposed near each front,
// and two in the middle strip by the river that both sides may build on (see the shared build zones)
const DEPOSITS = [
  [[10, 12], [11, 12]], [[11, 22], [12, 22]],   // player rear (the first one has a free extractor)
  [[24, 20], [25, 20]],                         // player front, by the south junction
  [[61, 24], [62, 24]], [[50, 3], [51, 3]],     // enemy rear
  [[39, 14], [40, 14]],                         // enemy front
  [[31, 1], [32, 1]], [[31, 32], [32, 32]],     // contested, north and south of the crossing
];
for (const d of DEPOSITS) for (const [x, y] of d) { if (g[y][x] !== '.') throw new Error(`deposit on '${g[y][x]}' at ${x},${y}`); set(x, y, '$'); }

const world = {
  formatVersion: 1,
  meta: {
    name: 'Demo: River Crossing', author: 'tdrts', description: 'Hold the river line. Keep the ammo trucks rolling.',
    briefing: 'The enemy attacks across the river by three roads, then by air. Towers fire only what trucks bring them: ' +
      'keep the ammo factory producing what your towers lack and protect the trucks. Tanks need shells and fuel — build a refinery ' +
      'before you send your own armor from the barracks. Golden ore deposits pay: an Ore Extractor on one earns money every second ' +
      '(one already works behind your HQ). Damaged structures repair themselves for money. Your troops can dig in on order; ' +
      'a lab opens camouflage for ambushes, missiles, the airfield and combat aviation. ' +
      'Survive every wave, or destroy the enemy HQ.',
    loc: {
      ru: { name: 'Демо: Переправа', description: 'Удержите рубеж реки. Грузовики с патронами должны ехать.',
        briefing: 'Враг наступает через реку по трём дорогам, потом с воздуха. Башни стреляют только тем, что им привезли грузовики: ' +
          'пусть завод выпускает то, чего башням не хватает, и берегите грузовики. Танкам нужны снаряды и топливо — постройте НПЗ, ' +
          'прежде чем отправлять свою бронетехнику из казарм. Золотистые месторождения приносят доход: рудник на месторождении даёт деньги ' +
          'каждую секунду (один уже работает за штабом). Повреждённые строения чинятся сами за деньги. Войска по приказу окапываются; ' +
          'лаборатория открывает маскировку для засад, ракеты, аэродром и боевую авиацию. ' +
          'Переживите все волны или уничтожьте вражеский штаб.' },
      uk: { name: 'Демо: Переправа', description: 'Утримайте рубіж річки. Вантажівки з набоями мають їхати.',
        briefing: 'Ворог наступає через річку трьома дорогами, потім з повітря. Вежі стріляють лише тим, що їм привезли вантажівки: ' +
          'хай завод випускає те, чого вежам бракує, і бережіть вантажівки. Танкам потрібні снаряди й пальне — збудуйте НПЗ, ' +
          'перш ніж відправляти власну бронетехніку з казарм. Золотаві родовища приносять дохід: рудня на родовищі дає гроші ' +
          'щосекунди (одна вже працює за штабом). Пошкоджені споруди лагодяться самі за гроші. Війська за наказом окопуються; ' +
          'лабораторія відкриває маскування для засідок, ракети, аеродром і бойову авіацію. ' +
          'Переживіть усі хвилі або знищіть ворожий штаб.' },
    },
  },
  rules: { tickRate: 20, startMoney: { player: 750, enemy: 300 }, income: { player: 3.5, enemy: 2 }, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: false,
    // stationary defences start with a little ammo and stockpile it (topUpStructures); units start full
    startAmmo: { builtStructures: 0.3, placedStructures: 0.6, units: 1 },
    logistics: { maxServiceDistance: 40, dangerMemory: 45, dangerRadius: 3, avoidVisibleThreats: true, topUpStructures: true },
    fuel: { enabled: true, ammoType: 'fuel' },
    retreat: { enabled: true, resumeFraction: 0.9, maxWait: 30, baseRepairRate: 0.01 },
    squads: { enabled: false },
    // a fully repaired cannon tower costs ~80, well under its price; ~1.5 money/s while it mends
    repair: { enabled: true, delay: 6, rate: 0.02, costPerHp: 0.06 } },
  ...defs,
  terrainTypes: [
    { id: 'grass', char: '.', name: 'Grass', loc: { ru: { name: 'Трава' }, uk: { name: 'Трава' } }, groundCost: 1, isRoad: false, buildable: true, color: '#3f6b35' },
    { id: 'road', char: '=', name: 'Road', loc: { ru: { name: 'Дорога' }, uk: { name: 'Дорога' } }, groundCost: 0.7, isRoad: true, buildable: false, color: '#8a7a5c' },
    { id: 'bridge', char: 'b', name: 'Bridge', loc: { ru: { name: 'Мост' }, uk: { name: 'Міст' } }, groundCost: 1, isRoad: true, buildable: false, color: '#6e5a3a' },
    { id: 'forest', char: 'f', name: 'Forest', loc: { ru: { name: 'Лес' }, uk: { name: 'Ліс' } }, groundCost: 2.5, isRoad: false, buildable: true, color: '#2a4d27' },
    { id: 'rock', char: '#', name: 'Rock', loc: { ru: { name: 'Скалы' }, uk: { name: 'Скелі' } }, groundCost: null, isRoad: false, buildable: false, color: '#6b6b6b' },
    { id: 'water', char: '~', name: 'Water', loc: { ru: { name: 'Вода' }, uk: { name: 'Вода' } }, groundCost: null, isRoad: false, buildable: false, color: '#2d5f8a' },
    { id: 'ore', char: '$', name: 'Ore Deposit', loc: { ru: { name: 'Месторождение руды' }, uk: { name: 'Родовище руди' } }, groundCost: 1, isRoad: false, buildable: true, resource: true, color: '#c9a227' },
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
      { defId: 'mg_nest', side: 'player', x: 27, y: 11 },
      { defId: 'barracks', side: 'player', x: 8, y: 18 },
      { defId: 'extractor', side: 'player', x: 10, y: 11 },
      { defId: 'hq', side: 'enemy', x: 59, y: 18 },
      { defId: 'ammo_factory', side: 'enemy', x: 59, y: 12 },
      { defId: 'munitions_plant', side: 'enemy', x: 52, y: 19 },
      { defId: 'mg_nest', side: 'enemy', x: 42, y: 15 },
      { defId: 'cannon_tower', side: 'enemy', x: 45, y: 18 },
      { defId: 'flak_tower', side: 'enemy', x: 54, y: 15 },
      // enemy rear: fuel for its armor, an airfield its aircraft return to (rearm / refuel), barracks for the AI
      { defId: 'refinery', side: 'enemy', x: 58, y: 6 },
      { defId: 'airfield', side: 'enemy', x: 56, y: 27 },
      { defId: 'barracks', side: 'enemy', x: 54, y: 18 },
    ],
    buildZones: [
      { side: 'player', rect: { x: 0, y: 0, w: 32, h: H } },
      { side: 'enemy', rect: { x: 37, y: 0, w: 27, h: H } },
      // the contested deposits by the crossing: both sides may build there
      { side: 'player', rect: { x: 32, y: 0, w: 2, h: 3 } }, { side: 'enemy', rect: { x: 30, y: 0, w: 4, h: 3 } },
      { side: 'player', rect: { x: 32, y: 31, w: 2, h: 4 } }, { side: 'enemy', rect: { x: 30, y: 31, w: 4, h: 4 } },
    ],
  },
  // gentle start: small infantry waves first, no raiders before 2:30, armor from 3:00
  waves: [
    { at: 30, spawnId: 'e_north', groups: [{ unitId: 'infantry', count: 5, interval: 1.5 }] },
    { at: 60, spawnId: 'e_south', groups: [{ unitId: 'infantry', count: 6, interval: 1.2 }, { unitId: 'apc', count: 1, interval: 3 }] },
    { at: 100, spawnId: 'e_main', groups: [{ unitId: 'infantry', count: 8, interval: 1 }, { unitId: 'apc', count: 1, interval: 3 }] },
    { at: 140, spawnId: 'e_air', groups: [{ unitId: 'attack_plane', count: 2, interval: 4 }] },
    { at: 150, spawnId: 'e_main', groups: [{ unitId: 'buggy', count: 3, interval: 2 }] },
    { at: 180, spawnId: 'e_north', groups: [{ unitId: 'tank', count: 2, interval: 4 }, { unitId: 'infantry', count: 10, interval: 1 }, { unitId: 'apc', count: 1, interval: 3 }] },
    { at: 220, spawnId: 'e_south', groups: [{ unitId: 'apc', count: 4, interval: 2.5 }, { unitId: 'buggy', count: 3, interval: 1.5 }, { unitId: 'tank', count: 2, interval: 4 }] },
    { at: 260, spawnId: 'e_air', groups: [{ unitId: 'stealth_drone', count: 2, interval: 2 }, { unitId: 'bomber', count: 1, interval: 1 }] },
    { at: 270, spawnId: 'e_main', groups: [{ unitId: 'tank', count: 3, interval: 3 }, { unitId: 'apc', count: 3, interval: 2 }, { unitId: 'infantry', count: 8, interval: 1 }] },
    { at: 320, spawnId: 'e_north', groups: [{ unitId: 'infantry', count: 14, interval: 0.6 }, { unitId: 'tank', count: 2, interval: 3 }] },
    { at: 320, spawnId: 'e_south', groups: [{ unitId: 'buggy', count: 5, interval: 1 }, { unitId: 'apc', count: 3, interval: 2 }] },
    { at: 390, spawnId: 'e_air', groups: [{ unitId: 'bomber', count: 2, interval: 3 }, { unitId: 'attack_plane', count: 2, interval: 2 }] },
    { at: 440, spawnId: 'e_main', groups: [{ unitId: 'tank', count: 4, interval: 2 }, { unitId: 'infantry', count: 20, interval: 0.5 }, { unitId: 'apc', count: 4, interval: 2 }] },
  ],
};
fs.writeFileSync(root + 'src/content/default-world.json', JSON.stringify(world, null, 2) + '\n');
console.log(world.map.rows.join('\n'));

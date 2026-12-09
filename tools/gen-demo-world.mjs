// Generates src/content/default-world.json from tools/demo-defs.json + a procedurally drawn map.
// Usage: node tools/gen-demo-world.mjs
import fs from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const defs = JSON.parse(fs.readFileSync(root + 'tools/demo-defs.json', 'utf8'));

const W = 64, H = 36;
const g = Array.from({ length: H }, () => Array(W).fill('.'));
const set = (x, y, c) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y][x] = c; };
const blob = (cx, cy, r, c) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r + 1) set(x, y, c); };

// Phase 11c: the map is exactly mirror-symmetric (x -> W-1-x): tiles, roads, deposits, spawns, structures and build zones.
// Everything is drawn for the player half (x < 32) and mirrored for the enemy.
const MX = (x) => W - 1 - x;
const mirror = (list) => list.map(([x, y, ...r]) => [MX(x), y, ...r]);
// forests and rocks
const FORESTS = [[12, 4, 2], [20, 30, 3], [24, 13, 1], [22, 22, 1]];
const ROCKS = [[16, 21, 1], [26, 3, 2], [10, 31, 1]];
[...FORESTS, ...mirror(FORESTS)].forEach(([x, y, r]) => blob(x, y, r, 'f'));
[...ROCKS, ...mirror(ROCKS)].forEach(([x, y, r]) => blob(x, y, r, '#'));
// river down the middle (x = 31, 32), straight so that it mirrors onto itself
for (let y = 0; y < H; y++) { set(31, y, '~'); set(32, y, '~'); }
// roads as polylines (axis-aligned segments); river tiles become bridges
const road = (pts) => { for (let i = 1; i < pts.length; i++) { let [x, y] = pts[i - 1]; const [tx, ty] = pts[i];
  while (true) { set(x, y, g[y][x] === '~' || g[y][x] === 'b' ? 'b' : '='); if (x === tx && y === ty) break; x += Math.sign(tx - x); y += Math.sign(ty - y); } } };
const ROADS = [
  [[6, 17], [57, 17]],                                      // main road
  [[63, 5], [40, 5], [40, 10], [28, 10], [28, 17]],         // north approach (enemy's; the player's is its mirror image)
  [[63, 30], [44, 30], [44, 24], [30, 24], [30, 17]],       // south approach
  [[57, 17], [57, 8], [43, 8]],                             // rear supply roads
  [[57, 17], [57, 26], [43, 26]],
];
for (const pts of ROADS) { road(pts); road(pts.map(([x, y]) => [MX(x), y])); }
// ore deposits ('$', resource terrain), per side: two safe ones behind the line, one exposed by the south junction, and on each
// bank of the river at the north and south edges the shared ones (see the shared build zones)
const DEPOSITS = [
  [[10, 12], [11, 12]], [[11, 22], [12, 22]],   // rear (the first one has a free extractor)
  [[24, 20], [25, 20]],                         // front, by the south junction
  [[29, 1], [30, 1]], [[29, 32], [30, 32]],     // contested, north and south of the crossing
];
for (const d of DEPOSITS) for (const [x, y] of [...d, ...d.map(([x, y]) => [MX(x), y])]) { if (g[y][x] !== '.') throw new Error(`deposit on '${g[y][x]}' at ${x},${y}`); set(x, y, '$'); }

// structures: the player's, mirrored for the enemy (top-left corner x' = W - x - w; towers 1x1, buildings 2x2 unless the def says otherwise)
const sizeOf = (id) => (defs.towers.some((t) => t.id === id) ? 1 : (defs.buildings.find((e) => e.id === id).w ?? 2)); // towers are always 1x1
const PLAYER_STRUCTURES = [
  ['hq', 3, 14], ['ammo_factory', 4, 9], ['munitions_plant', 10, 19], ['refinery', 4, 6], ['airfield', 5, 27],
  ['barracks', 8, 18], ['extractor', 10, 11], ['flak_tower', 8, 15],
  ['mg_nest', 27, 15], ['cannon_tower', 25, 18], ['mg_nest', 27, 11],
];
const structures = [];
for (const [defId, x, y] of PLAYER_STRUCTURES) structures.push({ defId, side: 'player', x, y });
for (const [defId, x, y] of PLAYER_STRUCTURES) structures.push({ defId, side: 'enemy', x: W - x - sizeOf(defId), y });
const SPAWNS = [['north', 0, 5], ['south', 0, 30], ['main', 6, 17], ['air', 0, 18]];
const spawns = [
  ...SPAWNS.map(([n, x, y]) => ({ id: 'p_' + n, side: 'player', x, y })),
  ...SPAWNS.map(([n, x, y]) => ({ id: 'e_' + n, side: 'enemy', x: MX(x), y })),
];

const world = {
  formatVersion: 1,
  meta: {
    name: 'Demo: River Crossing', author: 'tdrts', description: 'Hold the river line. Keep the ammo trucks rolling.',
    briefing: 'The enemy attacks across the river by three roads, then by air. Towers fire only what trucks bring them: ' +
      'keep the ammo factory producing what your towers lack and protect the trucks. Tanks need shells and fuel — build a refinery ' +
      'before you send your own armor from the barracks. Golden ore deposits pay: an Ore Extractor on one earns money every second ' +
      '(one already works behind your HQ). Damaged structures repair themselves for money. Your troops can dig in on order; ' +
      'a lab opens camouflage for ambushes, missiles, the airfield and combat aviation. ' +
      'The two armies start equal and the map is mirrored: every wave that hits you also hits the enemy from your side. Survive, and destroy the enemy HQ.',
    loc: {
      ru: { name: 'Демо: Переправа', description: 'Удержите рубеж реки. Грузовики с патронами должны ехать.',
        briefing: 'Враг наступает через реку по трём дорогам, потом с воздуха. Башни стреляют только тем, что им привезли грузовики: ' +
          'пусть завод выпускает то, чего башням не хватает, и берегите грузовики. Танкам нужны снаряды и топливо — постройте НПЗ, ' +
          'прежде чем отправлять свою бронетехнику из казарм. Золотистые месторождения приносят доход: рудник на месторождении даёт деньги ' +
          'каждую секунду (один уже работает за штабом). Повреждённые строения чинятся сами за деньги. Войска по приказу окапываются; ' +
          'лаборатория открывает маскировку для засад, ракеты, аэродром и боевую авиацию. ' +
          'Армии начинают на равных, карта зеркальна: каждая волна против вас идёт и на врага — с вашей стороны. Выживите и уничтожьте вражеский штаб.' },
      uk: { name: 'Демо: Переправа', description: 'Утримайте рубіж річки. Вантажівки з набоями мають їхати.',
        briefing: 'Ворог наступає через річку трьома дорогами, потім з повітря. Вежі стріляють лише тим, що їм привезли вантажівки: ' +
          'хай завод випускає те, чого вежам бракує, і бережіть вантажівки. Танкам потрібні снаряди й пальне — збудуйте НПЗ, ' +
          'перш ніж відправляти власну бронетехніку з казарм. Золотаві родовища приносять дохід: рудня на родовищі дає гроші ' +
          'щосекунди (одна вже працює за штабом). Пошкоджені споруди лагодяться самі за гроші. Війська за наказом окопуються; ' +
          'лабораторія відкриває маскування для засідок, ракети, аеродром і бойову авіацію. ' +
          'Армії починають нарівні, мапа дзеркальна: кожна хвиля проти вас іде й на ворога — з вашого боку. Вціліть і знищте ворожий штаб.' },
    },
  },
  rules: { tickRate: 20, startMoney: { player: 750, enemy: 750 }, income: { player: 3.5, enemy: 3.5 }, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: false,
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
    spawns, structures,
    buildZones: [
      { side: 'player', rect: { x: 0, y: 0, w: 29, h: H } },
      { side: 'enemy', rect: { x: 35, y: 0, w: 29, h: H } },
      // the contested deposits by the crossing (both banks): both sides may build there
      { side: 'player', rect: { x: 28, y: 0, w: 8, h: 4 } }, { side: 'enemy', rect: { x: 28, y: 0, w: 8, h: 4 } },
      { side: 'player', rect: { x: 28, y: 30, w: 8, h: 5 } }, { side: 'enemy', rect: { x: 28, y: 30, w: 8, h: 5 } },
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
// every wave also has a player-side copy that attacks the enemy (the sides are equal)
world.waves = world.waves.flatMap((w) => [w, { ...w, side: 'player', spawnId: w.spawnId.replace('e_', 'p_') }]);
fs.writeFileSync(root + 'src/content/default-world.json', JSON.stringify(world, null, 2) + '\n');
console.log(world.map.rows.join('\n'));

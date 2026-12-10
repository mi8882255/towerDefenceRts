// Generates src/content/default-world.json from tools/demo-defs.json + a procedurally drawn map.
// Usage: node tools/gen-demo-world.mjs [--waves 0.4] [--income 12] [--money 1500] [--ex 3] [--depot x,y|''] [--hq at] [--out path]
//   --waves S  multiplies the unit counts of every wave (default 0.5, 14b; 1 = full waves); --out writes elsewhere (e.g. for probes).
import fs from 'node:fs';
import { rtsDefs, rtsRules, rtsTerrainTypes, rtsExtraDefs, startBuildersWave, scaleWaves } from './rts-overlay.mjs';
const root = new URL('..', import.meta.url).pathname;
const defs = JSON.parse(fs.readFileSync(root + 'tools/demo-defs.json', 'utf8'));
const argv = process.argv.slice(2);
const argOf = (name, def) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : def);
const WAVE_SCALE = Number(argOf('--waves', 0.5));
// phase 14b: HQ variants (probed): `hp` = 2500 hp, `at` = +tank gun, `both`, `none` = TD's 1500 hp, mg only
const HQ_MODE = argOf('--hq', 'at');
// phase 16 (probed, see ARCHITECTURE 16): a richer economy and a shorter field make the scripted AI finish games (0/10 -> ~7/10 decisive)
const START_MONEY = Number(argOf('--money', 1500));
const INCOME = Number(argOf('--income', 12));
const EXTRA_EX = Number(argOf('--ex', 3)); // extra extractors that stand from the start (rear 2nd deposit, front, contested north)
const DEPOT = argOf('--depot', '44,41').split(',').filter(Boolean).map(Number);
const OUT = argOf('--out', root + 'src/content/default-world.json');
// phase 13e: the demo is an RTS world: crews, materials, timed production (the structures' / units' times re-set from the TD values)
rtsDefs(defs, defs.ammoTypes.find((a) => a.id === 'materials'), defs.upgrades);
rtsExtraDefs(defs);
const hq = defs.buildings.find((b) => b.id === 'hq');
if (HQ_MODE === 'hp' || HQ_MODE === 'both') hq.hp = 2500;
if (HQ_MODE === 'at' || HQ_MODE === 'both') hq.weapons = [...hq.weapons, 'tank_gun'];

// phase 16c: a big map (110 x 90 before the cut, 90 x 90 by default). Half = 55 columns, mirrored; the field between the bases is wide enough that field depots, forward
// extractors and the army's staging area matter (the AI's final leg starts only when the enemy HQ is within ~48 route tiles of its last depot).
// --cut N removes the strip [22, 22 + N) of each half (features there are pulled onto its edge): the map is 110 - 2N wide (default 10 -> 90 wide: the scripted AI vs AI finishes ~8/10 games there, ~3-4/10 at 110 wide, see ARCHITECTURE 16c)
const CUT = Number(argOf('--cut', 10)), CUT_FROM = 22;
const X = (x) => (x < CUT_FROM ? x : Math.max(CUT_FROM, x - CUT));
const FOR_X = (l) => l.map(([x, ...r]) => [X(x), ...r]);
const W = 110 - 2 * CUT, H = 90;
const g = Array.from({ length: H }, () => Array(W).fill('.'));
const set = (x, y, c) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y][x] = c; };
const blob = (cx, cy, r, c) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r + 1) set(x, y, c); };

// Phase 11c/12d: the map is exactly mirror-symmetric (x -> W-1-x): tiles, roads, deposits, spawns, structures and build zones.
// Everything is drawn for the player half (x < 55) and mirrored for the enemy.
const MX = (x) => W - 1 - x;
const mirror = (list) => list.map(([x, y, ...r]) => [MX(x), y, ...r]);
const both = (list) => [...list, ...mirror(list)];
// Terrain. Forests (phase 16: good camouflage, ambush spots by the roads and bridges, a few by the bases so that clearing has a purpose),
// sand (phase 16: bad camouflage), mountains stop vehicles (infantry crosses slowly); swamps stop wheels and slow tracks;
// the river is crossed by three bridges (all) and two fords (infantry and tanks, slowly).
const FORESTS = [
  [28, 12, 2], [36, 17, 2], [49, 11, 2], [47, 17, 2], [28, 77, 2], [36, 72, 2], [49, 78, 2], [47, 72, 2],  // beside the north / south roads and bridges
  [30, 40, 2], [35, 48, 2], [51, 40, 2], [51, 48, 2], [22, 41, 1],                                              // beside the main road and its bridge
  [13, 39, 2], [13, 50, 2], [20, 31, 2], [20, 58, 2], [11, 28, 2], [11, 61, 2],                                // by the bases: ambush cover for raiders
  [8, 8, 3], [8, 81, 3], [40, 6, 2], [40, 83, 2], [24, 24, 2], [24, 65, 2], [44, 30, 2], [44, 59, 2],
];
const SANDS = [[24, 30, 3], [30, 59, 3], [40, 22, 3], [41, 67, 3], [18, 20, 2], [18, 69, 2], [34, 8, 2], [34, 81, 2], [28, 44, 2], [14, 8, 2], [14, 81, 2], [44, 40, 1], [44, 49, 1]];
const MOUNTAINS = [[40, 38, 3], [43, 39, 2], [40, 50, 3], [43, 49, 2],                                          // a canyon round the main road
  [30, 22, 2], [33, 24, 2], [27, 29, 2], [30, 67, 2], [33, 65, 2], [27, 60, 2],                              // north / south ridges
  [18, 4, 1], [18, 85, 1], [46, 6, 1], [46, 83, 1]];
const SWAMPS = [[46, 20, 2], [49, 24, 3], [51, 28, 2], [46, 69, 2], [49, 65, 3], [51, 61, 2], [22, 33, 1], [22, 56, 1], [31, 35, 0], [31, 54, 0]];
both(FOR_X(SANDS)).forEach(([x, y, r]) => blob(x, y, r, 'd'));
both(FOR_X(FORESTS)).forEach(([x, y, r]) => blob(x, y, r, 'f'));
both(FOR_X(MOUNTAINS)).forEach(([x, y, r]) => blob(x, y, r, '#'));
both(FOR_X(SWAMPS)).forEach(([x, y, r]) => blob(x, y, r, 's'));
// river down the middle (x = 53..56), straight so that it mirrors onto itself; fords at y 29-30 and 59-60
for (let y = 0; y < H; y++) for (let x = W / 2 - 2; x <= W / 2 + 1; x++) set(x, y, [29, 30, 59, 60].includes(y) ? 'w' : '~');
// roads as polylines (axis-aligned segments); river tiles become bridges
const road = (pts) => { for (let i = 1; i < pts.length; i++) { let [x, y] = pts[i - 1]; const [tx, ty] = pts[i];
  while (true) { set(x, y, g[y][x] === '~' || g[y][x] === 'b' ? 'b' : '='); if (x === tx && y === ty) break; x += Math.sign(tx - x); y += Math.sign(ty - y); } } };
const ROADS = [
  [[6, 44], [W - 7, 44]],                                      // main road
  [[0, 14], [W - 1, 14]],                                      // north road (crosses the river by its own bridge)
  [[0, 75], [W - 1, 75]],                                      // south road
  [[16, 14], [16, 44]], [[16, 75], [16, 44]],               // links to the HQ hub
  [[6, 44], [6, 35], [20, 35]],                             // rear supply roads
  [[6, 44], [6, 53], [20, 53]],
];
for (const pts of ROADS) { road(pts); road(pts.map(([x, y]) => [MX(x), y])); }
// ore deposits ('$', resource terrain), per side: two safe ones behind the line, two on the flanks mid-field, one exposed by the canyon,
// two far out on the north / south edges, and the shared ones on each bank at the very edge (see the shared build zones)
const DEPOSITS = [
  [[10, 38], [11, 38], [10, 39], [11, 39]], [[11, 48], [12, 48], [11, 49], [12, 49]],   // rear (the first one has a free extractor)
  [[27, 24], [28, 24], [27, 25], [28, 25]], [[27, 64], [28, 64], [27, 65], [28, 65]],   // mid-field flanks
  [[45, 46], [46, 46], [45, 47], [46, 47]],                                             // front, by the canyon
  [[35, 3], [36, 3], [35, 4], [36, 4]], [[35, 85], [36, 85], [35, 86], [36, 86]],       // far edges
  [[51, 1], [52, 1], [51, 2], [52, 2]], [[51, 87], [52, 87], [51, 88], [52, 88]],       // contested, north and south of the crossing
];
for (const d0 of DEPOSITS) { const d = d0.map(([x, y]) => [X(x), y]); for (const [x, y] of [...d, ...d.map(([x, y]) => [MX(x), y])]) { if (g[y][x] === '~' || (CUT === 0 && g[y][x] === '#')) throw new Error(`deposit on '${g[y][x]}' at ${x},${y}`); set(x, y, '$'); } }

// structures: the player's, mirrored for the enemy (top-left corner x' = W - x - w; towers 1x1, buildings 2x2 unless the def says otherwise)
const sizeOf = (id) => (defs.towers.some((t) => t.id === id) ? 1 : (defs.buildings.find((e) => e.id === id).w ?? 2)); // towers are always 1x1
const PLAYER_STRUCTURES = [
  ['hq', 3, 41], ['ammo_factory', 4, 36], ['munitions_plant', 10, 46], ['refinery', 4, 33], ['airfield', 5, 54],
  ['barracks', 8, 45], ['extractor', 10, 38], ['flak_tower', 8, 42],
  ['mg_nest', 49, 42], ['cannon_tower', 47, 45], ['mg_nest', 49, 38],
  ...[['extractor', 11, 48], ['extractor', 45, 46], ['extractor', 27, 24]].slice(0, EXTRA_EX),
];
if (DEPOT.length) PLAYER_STRUCTURES.push(['depot', DEPOT[0], DEPOT[1]]);
const structures = [];
const PS = PLAYER_STRUCTURES.map(([d, x, y]) => [d, X(x), y]);
for (const [defId, x, y] of PS) structures.push({ defId, side: 'player', x, y });
for (const [defId, x, y] of PS) structures.push({ defId, side: 'enemy', x: W - x - sizeOf(defId), y });
const SPAWNS = [['north', 0, 14], ['south', 0, 75], ['main', 6, 44], ['air', 0, 46]];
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
      '(three already work for you from the start). Damaged structures repair themselves for money. Your troops can dig in on order; ' +
      'a lab opens camouflage for ambushes, missiles, the airfield and combat aviation. ' +
      'You may build anywhere, but slowly: infantry builders work at the site while trucks bring materials from the factory (the builders stay on guard afterwards); units take time to train. ' +
      'Plan your logistics: an offensive needs field depots along the way, a defender hunts trucks from camouflaged nests. ' +
      'The two armies start equal and the map is mirrored: every wave that hits you also hits the enemy from your side. Survive, and destroy the enemy HQ.',
    loc: {
      ru: { name: 'Демо: Переправа', description: 'Удержите рубеж реки. Грузовики с патронами должны ехать.',
        briefing: 'Враг наступает через реку по трём дорогам, потом с воздуха. Башни стреляют только тем, что им привезли грузовики: ' +
          'пусть завод выпускает то, чего башням не хватает, и берегите грузовики. Танкам нужны снаряды и топливо — постройте НПЗ, ' +
          'прежде чем отправлять свою бронетехнику из казарм. Золотистые месторождения приносят доход: рудник на месторождении даёт деньги ' +
          'каждую секунду (три уже работают с самого начала). Повреждённые строения чинятся сами за деньги. Войска по приказу окапываются; ' +
          'лаборатория открывает маскировку для засад, ракеты, аэродром и боевую авиацию. ' +
          'Строить можно где угодно, но медленно: пехотинцы-строители работают на площадке, а грузовики привозят материалы с завода (после стройки строители остаются охраной); войска обучаются не мгновенно. ' +
          'Планируйте снабжение: наступлению нужны полевые склады по пути, а обороняющийся охотится на грузовики из замаскированных гнёзд. ' +
          'Армии начинают на равных, карта зеркальна: каждая волна против вас идёт и на врага — с вашей стороны. Выживите и уничтожьте вражеский штаб.' },
      uk: { name: 'Демо: Переправа', description: 'Утримайте рубіж річки. Вантажівки з набоями мають їхати.',
        briefing: 'Ворог наступає через річку трьома дорогами, потім з повітря. Вежі стріляють лише тим, що їм привезли вантажівки: ' +
          'хай завод випускає те, чого вежам бракує, і бережіть вантажівки. Танкам потрібні снаряди й пальне — збудуйте НПЗ, ' +
          'перш ніж відправляти власну бронетехніку з казарм. Золотаві родовища приносять дохід: рудня на родовищі дає гроші ' +
          'щосекунди (три вже працюють із самого початку). Пошкоджені споруди лагодяться самі за гроші. Війська за наказом окопуються; ' +
          'лабораторія відкриває маскування для засідок, ракети, аеродром і бойову авіацію. ' +
          'Будувати можна де завгодно, але повільно: піхотинці-будівельники працюють на майданчику, а вантажівки привозять матеріали із заводу (після будівництва будівельники лишаються охороною); війська навчаються не миттєво. ' +
          'Плануйте постачання: наступу потрібні польові склади дорогою, а той, хто обороняється, полює на вантажівки із замаскованих гнізд. ' +
          'Армії починають нарівні, мапа дзеркальна: кожна хвиля проти вас іде й на ворога — з вашого боку. Вціліть і знищте ворожий штаб.' },
    },
  },
  rules: rtsRules({ tickRate: 20, startMoney: { player: START_MONEY, enemy: START_MONEY }, income: { player: INCOME, enemy: INCOME }, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: false,
    // stationary defences start with a little ammo and stockpile it (topUpStructures); units start full
    startAmmo: { builtStructures: 0.3, placedStructures: 0.6, units: 1 },
    logistics: { maxServiceDistance: 90, dangerMemory: 45, dangerRadius: 3, avoidVisibleThreats: true, topUpStructures: true },
    fuel: { enabled: true, ammoType: 'fuel' },
    retreat: { enabled: true, resumeFraction: 0.9, maxWait: 30, baseRepairRate: 0.01 },
    squads: { enabled: false },
    // a fully repaired cannon tower costs ~80, well under its price; slow (0.7 %/s after 15 s: a HQ cannot out-heal an attack)
    repair: { enabled: true, delay: 15, rate: 0.007, costPerHp: 0.06 } }),
  ...defs,
  terrainTypes: rtsTerrainTypes(defs.terrainTypes),

  map: {
    width: W, height: H, rows: g.map((r) => r.join('')),
    spawns, structures,
    buildZones: [], // phase 13e: build anywhere (slowly: crews + materials)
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
world.waves = scaleWaves(world.waves, WAVE_SCALE).flatMap((w) => [w, { ...w, side: 'player', spawnId: w.spawnId.replace('e_', 'p_') }]);
// starting builders: each side starts two MG nests behind its HQ with two builders each (they stay as the nests' guards)
const START_SITES = [[8, 40], [8, 49]];
world.waves.unshift(
  startBuildersWave('player', 'p_main', 'infantry', 4, START_SITES.map(([x, y]) => ['mg_nest', x, y])),
  startBuildersWave('enemy', 'e_main', 'infantry', 4, START_SITES.map(([x, y]) => ['mg_nest', MX(x), y])),
);
fs.writeFileSync(OUT, JSON.stringify(world, null, 2) + '\n');
console.log(world.map.rows.join('\n'));

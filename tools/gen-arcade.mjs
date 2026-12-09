// Generates the arcade levels src/content/arcade/NN-slug.json from tools/demo-defs.json.
// Each level is a complete world with only the defs it needs (plus whatever they reference).
// Usage: node tools/gen-arcade.mjs
import fs from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const DEFS = JSON.parse(fs.readFileSync(root + 'tools/demo-defs.json', 'utf8'));
const OUT = root + 'src/content/arcade/';
const clone = (x) => JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------- defs subset

/**
 * pick: { towers, units, buildings, upgrades } (ids). Referenced weapons / ammo / truck units are
 * pulled in; upgrade lists, factory products and unlock targets are trimmed to what the level has.
 * patch: { [defId]: partial def } applied after picking.
 */
function subset(pick, patch = {}, extraAmmo = []) {
  const get = (coll, id) => { const x = DEFS[coll].find((e) => e.id === id); if (!x) throw new Error(`${coll}: ${id}`); return clone(x); };
  const towers = pick.towers.map((id) => get('towers', id));
  const buildings = pick.buildings.map((id) => get('buildings', id));
  const unitIds = new Set(pick.units);
  for (const b of buildings) if (b.truckUnit) unitIds.add(b.truckUnit);
  const units = [...unitIds].map((id) => get('units', id));
  const all = [...towers, ...units, ...buildings];
  for (const e of all) Object.assign(e, patch[e.id] ?? {});
  const defIds = new Set(all.map((e) => e.id));
  const upIds = new Set(pick.upgrades ?? []);
  // upgrades: drop the ones the level does not offer; trim targets / unlocks / requirements
  const upgrades = DEFS.upgrades.filter((u) => upIds.has(u.id)).map(clone).map((u) => {
    u.requires = (u.requires ?? []).filter((r) => upIds.has(r));
    if (u.appliesTo?.ids?.length) u.appliesTo.ids = u.appliesTo.ids.filter((id) => defIds.has(id));
    u.effects = u.effects.filter((f) => f.type !== 'unlock' || defIds.has(f.defId));
    return u;
  }).filter((u) => u.effects.length && !(u.appliesTo?.ids?.length === 0 && DEFS.upgrades.find((o) => o.id === u.id).appliesTo?.ids?.length));
  const kept = new Set(upgrades.map((u) => u.id));
  for (const e of [...towers, ...buildings]) if (e.upgrades) e.upgrades = e.upgrades.filter((id) => kept.has(id));
  for (const u of units) if (u.requiresBuilding && !defIds.has(u.requiresBuilding)) delete u.requiresBuilding;
  // (a locked def nobody can unlock here stays locked: enemy-only, e.g. its aircraft and airfield before level 6)
  // weapons and ammo
  const wIds = new Set(all.flatMap((e) => e.weapons ?? []));
  for (const u of upgrades) for (const f of u.effects) if (f.type === 'addWeapon') wIds.add(f.weaponId);
  const weapons = DEFS.weapons.filter((w) => wIds.has(w.id)).map(clone);
  const ammoIds = new Set([...weapons.flatMap((w) => w.ammoTypes), ...extraAmmo]);
  for (const b of buildings) if (b.produces) b.produces = b.produces.filter((a) => ammoIds.has(a));
  const ammoTypes = DEFS.ammoTypes.filter((a) => ammoIds.has(a.id)).map(clone);
  return { armorClasses: clone(DEFS.armorClasses), ammoTypes, weapons, towers, units, buildings, upgrades };
}

// ---------------------------------------------------------------- map

const TERRAIN = [
  { id: 'grass', char: '.', name: 'Grass', loc: { ru: { name: 'Трава' }, uk: { name: 'Трава' } }, groundCost: 1, isRoad: false, buildable: true, color: '#3f6b35' },
  { id: 'road', char: '=', name: 'Road', loc: { ru: { name: 'Дорога' }, uk: { name: 'Дорога' } }, groundCost: 0.7, isRoad: true, buildable: false, color: '#8a7a5c' },
  { id: 'bridge', char: 'b', name: 'Bridge', loc: { ru: { name: 'Мост' }, uk: { name: 'Міст' } }, groundCost: 1, isRoad: true, buildable: false, color: '#6e5a3a' },
  { id: 'forest', char: 'f', name: 'Forest', loc: { ru: { name: 'Лес' }, uk: { name: 'Ліс' } }, groundCost: 2.5, isRoad: false, buildable: true, color: '#2a4d27' },
  { id: 'rock', char: '#', name: 'Rock', loc: { ru: { name: 'Скалы' }, uk: { name: 'Скелі' } }, groundCost: null, isRoad: false, buildable: false, color: '#6b6b6b' },
  { id: 'water', char: '~', name: 'Water', loc: { ru: { name: 'Вода' }, uk: { name: 'Вода' } }, groundCost: null, isRoad: false, buildable: false, color: '#2d5f8a' },
];

/**
 * W×H map. roads: polylines (axis-aligned). river: x column (wiggling) or null. Player zone: x < pz,
 * enemy zone: x ≥ ez.
 */
function makeMap({ W = 40, H = 20, roads, river = null, forests = [], rocks = [], spawns, structures, pz = 20, ez = 30 }) {
  const g = Array.from({ length: H }, () => Array(W).fill('.'));
  const set = (x, y, c) => { if (x >= 0 && y >= 0 && x < W && y < H) g[y][x] = c; };
  const blob = (cx, cy, r, c) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r + 1) set(x, y, c); };
  forests.forEach(([x, y, r]) => blob(x, y, r, 'f'));
  rocks.forEach(([x, y, r]) => blob(x, y, r, '#'));
  if (river !== null) for (let y = 0; y < H; y++) { const x0 = river + Math.round(Math.sin(y / 4) * 1); set(x0, y, '~'); set(x0 + 1, y, '~'); }
  for (const pts of roads) for (let i = 1; i < pts.length; i++) {
    let [x, y] = pts[i - 1]; const [tx, ty] = pts[i];
    while (true) { set(x, y, g[y][x] === '~' || g[y][x] === 'b' ? 'b' : '='); if (x === tx && y === ty) break; x += Math.sign(tx - x); y += Math.sign(ty - y); }
  }
  // structures stand on grass
  for (const s of structures) {
    const d = [...DEFS.towers, ...DEFS.buildings].find((e) => e.id === s.defId);
    const w = d.w ?? 1, h = d.h ?? 1;
    for (let y = s.y; y < s.y + h; y++) for (let x = s.x; x < s.x + w; x++) {
      if (g[y]?.[x] !== '.' && g[y]?.[x] !== 'f') throw new Error(`structure ${s.defId} at ${s.x},${s.y} on '${g[y]?.[x]}'`);
    }
  }
  return {
    width: W, height: H, rows: g.map((r) => r.join('')), spawns, structures,
    buildZones: [
      { side: 'player', rect: { x: 0, y: 0, w: pz, h: H } },
      { side: 'enemy', rect: { x: ez, y: 0, w: W - ez, h: H } },
    ],
  };
}

// Shared layout (40×20): player HQ west, enemy HQ east, main road along y=9.
const MAIN = [[2, 9], [39, 9]];
const NORTH = [[39, 3], [26, 3], [26, 9]];
const SOUTH = [[39, 16], [30, 16], [30, 13], [22, 13], [22, 9]];
const REAR = [[6, 9], [6, 4], [12, 4]]; // player rear road to the factory row
const P_HQ = { defId: 'hq', side: 'player', x: 1, y: 6 };
const E_HQ = { defId: 'hq', side: 'enemy', x: 36, y: 5 };
const SP = {
  p_main: { id: 'p_main', side: 'player', x: 2.5, y: 9.5 },
  e_main: { id: 'e_main', side: 'enemy', x: 39.5, y: 9.5 },
  e_north: { id: 'e_north', side: 'enemy', x: 39.5, y: 3.5 },
  e_south: { id: 'e_south', side: 'enemy', x: 39.5, y: 16.5 },
  e_air: { id: 'e_air', side: 'enemy', x: 39.5, y: 12.5 },
};
const sp = (...ids) => ids.map((id) => SP[id]);

const wave = (at, spawnId, ...groups) => ({ at, spawnId, groups: groups.map(([unitId, count, interval = 1]) => ({ unitId, count, interval })) });

const rules = (o = {}) => ({
  tickRate: 20, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: true,
  logistics: { maxServiceDistance: 30, dangerMemory: 45, dangerRadius: 3, avoidVisibleThreats: true },
  fuel: { enabled: false }, retreat: { enabled: true, resumeFraction: 0.9, maxWait: 30, baseRepairRate: 0.01 },
  squads: { enabled: false },
  ...o,
});

const meta = (name, description, briefing, ru, uk) => ({
  name, author: 'tdrts', description, briefing,
  loc: { ru: { name: ru[0], description: ru[1], briefing: ru[2] }, uk: { name: uk[0], description: uk[1], briefing: uk[2] } },
});

// ---------------------------------------------------------------- levels

const LEVELS = [];

// 01 — towers basics: MG nests with infinite ammo vs infantry.
LEVELS.push({
  slug: '01-first-line',
  meta: meta('1. First Line', 'Build machine-gun nests along the road.',
    'Enemy infantry marches down the road to your headquarters. Click the build menu and place MG Nests next to the road: ' +
    'they shoot anything that comes within range. In this training level the nests never run out of ammo. ' +
    'Hint: build the first nest right away, then add more as the money comes in; spread them along the road so every soldier walks past several guns.',
    ['1. Первый рубеж', 'Постройте пулемётные гнёзда вдоль дороги.',
      'Вражеская пехота идёт по дороге к вашему штабу. Откройте меню постройки и ставьте пулемётные гнёзда рядом с дорогой: ' +
      'они стреляют по всему, что входит в радиус. В этом учебном уровне у гнёзд бесконечные патроны. ' +
      'Подсказка: первое гнездо стройте сразу, остальные — по мере появления денег; растяните их вдоль дороги, чтобы каждый солдат проходил мимо нескольких пулемётов.'],
    ['1. Перший рубіж', 'Збудуйте кулеметні гнізда вздовж дороги.',
      'Ворожа піхота йде дорогою до вашого штабу. Відкрийте меню будівництва й ставте кулеметні гнізда поруч із дорогою: ' +
      'вони стріляють по всьому, що входить у радіус. У цьому навчальному рівні гнізда мають нескінченні набої. ' +
      'Підказка: перше гніздо будуйте одразу, решту — щойно з\'являються гроші; розтягніть їх уздовж дороги, щоб кожен солдат проходив повз кілька кулеметів.']),
  defs: subset({ towers: ['mg_nest'], units: ['infantry'], buildings: ['hq'], upgrades: [] },
    { mg_nest: { infiniteAmmo: true, upgrades: [] }, hq: { hp: 1200 } }),
  rules: rules({ startMoney: { player: 220, enemy: 0 }, income: { player: 2.5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN], forests: [[12, 4, 2], [30, 15, 2]], rocks: [[18, 15, 1]], spawns: sp('p_main', 'e_main'),
    structures: [P_HQ, E_HQ] }),
  waves: [
    wave(15, 'e_main', ['infantry', 5, 1.5]),
    wave(45, 'e_main', ['infantry', 8, 1.2]),
    wave(80, 'e_main', ['infantry', 12, 1]),
    wave(120, 'e_main', ['infantry', 16, 0.8]),
    wave(165, 'e_main', ['infantry', 24, 0.6]),
  ],
});

// 02 — ammo is finite: factory and trucks.
LEVELS.push({
  slug: '02-supply-lines',
  meta: meta('2. Supply Lines', 'Towers need ammo. Trucks bring it.',
    'From now on every tower has a limited magazine. Your Ammo Factory turns money into rifle rounds and its trucks drive them ' +
    'by road to any tower that runs low. Trucks only use roads and must stop within 3 tiles of a tower, so build next to the road. ' +
    'Buggies raid trucks and factories. Hint: keep a nest near the factory road and do not overbuild — every shot costs money.',
    ['2. Линии снабжения', 'Башням нужны патроны. Их возят грузовики.',
      'Теперь у каждой башни ограниченный боезапас. Оружейный завод превращает деньги в патроны, а его грузовики везут их ' +
      'по дороге к башням, у которых заканчиваются патроны. Грузовики ездят только по дорогам и должны остановиться в пределах 3 клеток от башни — стройте у дороги. ' +
      'Багги охотятся на грузовики и заводы. Подсказка: держите гнездо у дороги к заводу и не стройте лишнего — каждый выстрел стоит денег.'],
    ['2. Лінії постачання', 'Вежам потрібні набої. Їх возять вантажівки.',
      'Тепер кожна вежа має обмежений боєзапас. Збройовий завод перетворює гроші на набої, а його вантажівки везуть їх ' +
      'дорогою до веж, у яких закінчуються набої. Вантажівки їздять лише дорогами й мають зупинитися в межах 3 клітинок від вежі — будуйте біля дороги. ' +
      'Баггі полюють на вантажівки й заводи. Підказка: тримайте гніздо біля дороги до заводу й не будуйте зайвого — кожен постріл коштує грошей.']),
  defs: subset({ towers: ['mg_nest'], units: ['infantry', 'buggy'], buildings: ['hq', 'ammo_factory'], upgrades: [] },
    { mg_nest: { upgrades: [] }, hq: { hp: 1200 } }),
  rules: rules({ startMoney: { player: 300, enemy: 0 }, income: { player: 3, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, REAR], forests: [[14, 15, 2], [31, 4, 2]], rocks: [[20, 3, 1]], spawns: sp('p_main', 'e_main'),
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }] }),
  waves: [
    wave(15, 'e_main', ['infantry', 6, 1.5]),
    wave(50, 'e_main', ['infantry', 10, 1]),
    wave(90, 'e_main', ['buggy', 2, 2], ['infantry', 8, 1]),
    wave(130, 'e_main', ['infantry', 16, 0.8]),
    wave(170, 'e_main', ['buggy', 4, 1.5], ['infantry', 14, 0.7]),
    wave(215, 'e_main', ['infantry', 26, 0.5]),
  ],
});

// 03 — armor and ammo types.
LEVELS.push({
  slug: '03-armor',
  meta: meta('3. Armor', 'Cannons, AP and HE shells against armor.',
    'APCs and tanks shrug off machine guns. Cannon Towers fire shells: AP (armor-piercing) cracks tanks, HE (high explosive) shreds infantry and light vehicles. ' +
    'Select the factory to choose what it produces — it makes one ammo type at a time. Tanks dig in at the first structure they meet. ' +
    'Hint: build a Cannon Tower before the first APC arrives, switch the factory to AP shells when tanks show up, and keep MG nests for the infantry.',
    ['3. Броня', 'Пушки, бронебойные и фугасные снаряды против брони.',
      'БТР и танкам пулемёты почти не страшны. Пушечные башни стреляют снарядами: бронебойные пробивают танки, фугасные выкашивают пехоту и лёгкую технику. ' +
      'Выберите завод, чтобы указать, что он производит, — он делает один тип боеприпасов за раз. Танки окапываются у первого встреченного строения. ' +
      'Подсказка: поставьте пушечную башню до первого БТР, переключите завод на бронебойные, когда появятся танки, а пехоту оставьте пулемётам.'],
    ['3. Броня', 'Гармати, бронебійні й фугасні снаряди проти броні.',
      'БТР і танкам кулемети майже не страшні. Гарматні вежі стріляють снарядами: бронебійні пробивають танки, фугасні викошують піхоту й легку техніку. ' +
      'Виберіть завод, щоб указати, що він виробляє, — він робить один тип боєприпасів за раз. Танки окопуються біля першої зустрінутої споруди. ' +
      'Підказка: поставте гарматну вежу до першого БТР, перемкніть завод на бронебійні, коли з\'являться танки, а піхоту залиште кулеметам.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq', 'ammo_factory'], upgrades: [] },
    { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 450, enemy: 0 }, income: { player: 3.5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'mg_nest', side: 'player', x: 16, y: 10 }] }),
  waves: [
    wave(15, 'e_main', ['infantry', 8, 1.2]),
    wave(50, 'e_north', ['apc', 2, 3], ['infantry', 6, 1]),
    wave(90, 'e_main', ['infantry', 12, 0.8], ['apc', 2, 3]),
    wave(130, 'e_north', ['tank', 2, 4]),
    wave(170, 'e_main', ['apc', 3, 2], ['infantry', 14, 0.7]),
    wave(215, 'e_north', ['tank', 3, 3], ['infantry', 10, 0.8]),
  ],
});

// 04 — upgrades and research.
LEVELS.push({
  slug: '04-research',
  meta: meta('4. Research', 'Upgrade towers, research in the lab.',
    'Select a tower to buy upgrades for it alone: a faster turret, radar, a bigger ammo rack or a coaxial machine gun. ' +
    'Build a Research Lab for global research: better optics for every tower, faster production, and Missile Technology, which unlocks the long-range Missile Tower. ' +
    'Hint: an Ammo Rack on a tower that keeps running dry is cheap; save for the lab once your line holds — the last waves bring a lot of armor.',
    ['4. Исследования', 'Улучшайте башни, исследуйте в лаборатории.',
      'Выберите башню, чтобы купить улучшение только для неё: быстрый поворот, радар, увеличенный боекомплект или спаренный пулемёт. ' +
      'Постройте лабораторию для глобальных исследований: оптика для всех башен, ускоренное производство и ракетные технологии, открывающие дальнобойную ракетную башню. ' +
      'Подсказка: увеличенный боекомплект для башни, которая часто пустеет, стоит недорого; копите на лабораторию, когда рубеж держится, — последние волны приводят много брони.'],
    ['4. Дослідження', 'Покращуйте вежі, досліджуйте в лабораторії.',
      'Виберіть вежу, щоб купити покращення лише для неї: швидший поворот, радар, більший боєкомплект або спарений кулемет. ' +
      'Збудуйте лабораторію для глобальних досліджень: оптика для всіх веж, прискорене виробництво й ракетні технології, що відкривають далекобійну ракетну вежу. ' +
      'Підказка: більший боєкомплект для вежі, яка часто порожніє, коштує недорого; збирайте на лабораторію, коли рубіж тримається, — останні хвилі приводять багато броні.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'missile_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq', 'ammo_factory', 'lab'],
    upgrades: ['up_turret_motor', 'up_radar', 'up_ammo_rack', 'up_coax_mg', 'research_missiles', 'research_better_optics', 'research_fast_factory'] },
  { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 500, enemy: 0 }, income: { player: 4, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'mg_nest', side: 'player', x: 16, y: 10 },
      { defId: 'cannon_tower', side: 'player', x: 18, y: 8 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 10, 1], ['apc', 1, 2]),
    wave(60, 'e_north', ['apc', 3, 2], ['infantry', 8, 1]),
    wave(100, 'e_main', ['tank', 2, 4], ['infantry', 10, 0.8]),
    wave(145, 'e_north', ['tank', 3, 3], ['apc', 2, 2]),
    wave(190, 'e_main', ['infantry', 20, 0.6], ['apc', 3, 2]),
    wave(240, 'e_north', ['tank', 4, 3], ['infantry', 12, 0.7]),
  ],
});

// 05 — sending allied units.
LEVELS.push({
  slug: '05-counterattack',
  meta: meta('5. Counter-attack', 'Send your own troops from the barracks.',
    'Your Barracks can send troops: cheap infantry, APCs and tanks. They march down the road to the enemy HQ and fight whatever they meet; ' +
    'tanks dig in at enemy structures. A tank that runs out of shells drives back to a factory to rearm. Destroy the enemy HQ to win early — or simply survive every wave. ' +
    'Hint: towers first; then send tanks with an infantry screen in one group — units sent one by one die one by one.',
    ['5. Контратака', 'Отправляйте свои войска из казарм.',
      'Из казарм можно отправлять войска: дешёвую пехоту, БТР и танки. Они идут по дороге к вражескому штабу и бьют всё, что встретят; ' +
      'танки окапываются у вражеских строений. Танк без снарядов возвращается к заводу перевооружиться. Уничтожьте вражеский штаб, чтобы победить досрочно, — или просто переживите все волны. ' +
      'Подсказка: сначала башни; потом отправляйте танки с пехотным прикрытием одной группой — по одному юниты и гибнут по одному.'],
    ['5. Контратака', 'Відправляйте власні війська з казарм.',
      'З казарм можна відправляти війська: дешеву піхоту, БТР і танки. Вони йдуть дорогою до ворожого штабу й б\'ють усе, що зустрінуть; ' +
      'танки окопуються біля ворожих споруд. Танк без снарядів повертається до заводу переозброїтися. Знищіть ворожий штаб, щоб перемогти достроково, — або просто переживіть усі хвилі. ' +
      'Підказка: спершу вежі; потім відправляйте танки з піхотним прикриттям однією групою — поодинці юніти й гинуть поодинці.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq', 'ammo_factory', 'barracks'],
    upgrades: ['up_turret_motor', 'up_ammo_rack'] }, { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 600, enemy: 0 }, income: { player: 4, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'barracks', side: 'player', x: 4, y: 10 },
      { defId: 'mg_nest', side: 'enemy', x: 31, y: 10 }, { defId: 'cannon_tower', side: 'enemy', x: 34, y: 7 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 10, 1]),
    wave(55, 'e_north', ['apc', 2, 2], ['infantry', 8, 1]),
    wave(90, 'e_main', ['tank', 2, 4], ['infantry', 10, 0.8]),
    wave(130, 'e_north', ['apc', 3, 2], ['infantry', 12, 0.7]),
    wave(170, 'e_main', ['tank', 3, 3], ['infantry', 14, 0.6]),
    wave(210, 'e_north', ['tank', 3, 3], ['apc', 3, 2]),
  ],
});

// 06 — aircraft and anti-air.
LEVELS.push({
  slug: '06-air-raid',
  meta: meta('6. Air Raid', 'Flak against planes; your own airfield.',
    'Enemy aircraft fly straight at your base, ignoring roads. Only anti-air weapons can hit them: build Flak Towers near the HQ and the factory. ' +
    'Enemy planes return to their airfield to rearm, so they come back. With a lab you can research the Airfield and then Combat Aviation — ' +
    'expensive, but planes launched from your airfield strike anywhere and return there to rearm. ' +
    'Hint: one or two flak towers before the first raid at 1:40; AA Shells research lets cannon towers fire at aircraft too.',
    ['6. Авианалёт', 'Зенитки против самолётов; свой аэродром.',
      'Вражеские самолёты летят прямо на базу, не разбирая дорог. Сбить их может только ПВО: стройте зенитные башни у штаба и завода. ' +
      'Вражеские самолёты возвращаются на свой аэродром перевооружиться — и прилетают снова. С лабораторией можно исследовать аэродром, а затем боевую авиацию — ' +
      'дорого, но самолёты с вашего аэродрома бьют куда угодно и возвращаются туда за боеприпасами. ' +
      'Подсказка: одна-две зенитки до первого налёта в 1:40; исследование «Зенитные снаряды» позволяет и пушечным башням стрелять по авиации.'],
    ['6. Авіаналіт', 'Зенітки проти літаків; власний аеродром.',
      'Ворожі літаки летять просто на базу, не розбираючи доріг. Збити їх може лише ППО: будуйте зенітні вежі біля штабу й заводу. ' +
      'Ворожі літаки повертаються на свій аеродром переозброїтися — і прилітають знову. З лабораторією можна дослідити аеродром, а потім бойову авіацію — ' +
      'дорого, але літаки з вашого аеродрому б\'ють будь-де й повертаються туди по боєприпаси. ' +
      'Підказка: одна-дві зенітки до першого нальоту о 1:40; дослідження «Зенітні снаряди» дозволяє й гарматним вежам стріляти по авіації.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower'], units: ['infantry', 'apc', 'tank', 'attack_plane', 'bomber'],
    buildings: ['hq', 'ammo_factory', 'barracks', 'lab', 'airfield', 'munitions_plant'],
    upgrades: ['up_turret_motor', 'up_radar', 'up_ammo_rack', 'research_aa_shells', 'research_airfield', 'research_aviation'] },
  { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 600, enemy: 300 }, income: { player: 4.5, enemy: 2 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR, [[35, 9], [35, 13]]], forests: [[14, 15, 2], [24, 16, 2]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_air'),
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'barracks', side: 'player', x: 4, y: 10 },
      { defId: 'airfield', side: 'enemy', x: 36, y: 14 }, { defId: 'munitions_plant', side: 'enemy', x: 32, y: 11 },
      { defId: 'mg_nest', side: 'enemy', x: 31, y: 8 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 10, 1]),
    wave(60, 'e_north', ['apc', 2, 2], ['infantry', 8, 1]),
    wave(100, 'e_air', ['attack_plane', 2, 3]),
    wave(140, 'e_main', ['tank', 2, 4], ['infantry', 12, 0.8]),
    wave(185, 'e_air', ['bomber', 1, 1], ['attack_plane', 2, 3]),
    wave(230, 'e_north', ['tank', 2, 3], ['apc', 3, 2], ['infantry', 10, 0.8]),
    wave(270, 'e_air', ['bomber', 2, 3], ['attack_plane', 2, 3]),
  ],
});

// 07 — fuel, depots, retreat.
LEVELS.push({
  slug: '07-fuel',
  meta: meta('7. Fuel', 'Refinery, fuel trucks, depots and retreat.',
    'Vehicles and aircraft now burn fuel. Out of fuel, a tank stops where it is and a plane crashes. A Fuel Refinery produces fuel and its truck ' +
    'delivers it like ammo. A Depot near the front stores factory surplus, lets trucks reload closer to the fighting and rearms retreating units. ' +
    'Damaged or dry units retreat to the nearest factory or depot; enemy tanks do the same — their convoys can be cut. ' +
    'Hint: build the refinery before sending tanks; a depot halfway to the front halves truck trips.',
    ['7. Топливо', 'НПЗ, топливозаправщики, склады и отступление.',
      'Техника и авиация теперь расходуют топливо. Без топлива танк встаёт на месте, а самолёт падает. НПЗ производит топливо, а его грузовик ' +
      'возит его, как патроны. Склад у фронта хранит излишки заводов, позволяет грузовикам загружаться ближе к бою и перевооружает отступивших. ' +
      'Повреждённые или пустые юниты отходят к ближайшему заводу или складу; вражеские танки тоже — их снабжение можно перерезать. ' +
      'Подсказка: постройте НПЗ до отправки танков; склад на полпути к фронту вдвое сокращает рейсы грузовиков.'],
    ['7. Пальне', 'НПЗ, паливозаправники, склади й відступ.',
      'Техніка й авіація тепер витрачають пальне. Без пального танк стає на місці, а літак падає. НПЗ виробляє пальне, а його вантажівка ' +
      'возить його, як набої. Склад біля фронту зберігає надлишки заводів, дозволяє вантажівкам завантажуватися ближче до бою й переозброює тих, хто відступив. ' +
      'Пошкоджені або порожні юніти відходять до найближчого заводу чи складу; ворожі танки теж — їхнє постачання можна перерізати. ' +
      'Підказка: збудуйте НПЗ до відправлення танків; склад на півдорозі до фронту вдвічі скорочує рейси вантажівок.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower'], units: ['infantry', 'apc', 'tank', 'buggy', 'attack_plane'],
    buildings: ['hq', 'ammo_factory', 'refinery', 'depot', 'barracks', 'munitions_plant', 'airfield'],
    upgrades: ['up_turret_motor', 'up_ammo_rack'] }, { hq: { hp: 1500 } }, ['fuel']),
  rules: rules({ startMoney: { player: 650, enemy: 300 }, income: { player: 4.5, enemy: 3 }, fuel: { enabled: true, ammoType: 'fuel' } }),
  map: makeMap({ roads: [MAIN, NORTH, SOUTH, REAR, [[35, 9], [35, 13]]], river: 27, forests: [[14, 16, 2], [33, 17, 1]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_south', 'e_air'), pz: 21, ez: 30,
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'barracks', side: 'player', x: 4, y: 10 },
      { defId: 'cannon_tower', side: 'player', x: 19, y: 10 },
      { defId: 'refinery', side: 'enemy', x: 37, y: 1 }, { defId: 'munitions_plant', side: 'enemy', x: 32, y: 11 },
      { defId: 'airfield', side: 'enemy', x: 36, y: 14 }, { defId: 'mg_nest', side: 'enemy', x: 31, y: 8 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 10, 1], ['apc', 1, 2]),
    wave(60, 'e_south', ['buggy', 3, 2], ['apc', 2, 2]),
    wave(100, 'e_north', ['tank', 2, 4], ['infantry', 10, 0.8]),
    wave(145, 'e_air', ['attack_plane', 2, 3]),
    wave(150, 'e_main', ['apc', 3, 2], ['infantry', 12, 0.7]),
    wave(200, 'e_south', ['tank', 2, 3], ['buggy', 3, 1.5]),
    wave(250, 'e_north', ['tank', 3, 3], ['apc', 3, 2], ['infantry', 14, 0.6]),
  ],
});

// 08 — full arsenal vs the scripted AI.
const FULL = subset({ towers: DEFS.towers.map((t) => t.id), units: DEFS.units.map((u) => u.id), buildings: DEFS.buildings.map((b) => b.id),
  upgrades: DEFS.upgrades.map((u) => u.id) }, { hq: { hp: 2000 } }, ['fuel']);
LEVELS.push({
  slug: '08-full-arsenal',
  meta: meta('8. Full Arsenal', 'Everything you have learned, against a commanding AI.',
    'The full arsenal on both sides. Besides the waves, the enemy commander now builds towers, runs its factories and sends its own squads. ' +
    'Watch what it fields and answer it: AP shells against armor, flak against aircraft, radar against stealth drones, raiders against its trucks. ' +
    'Hint: a solid tower line on both roads first, a refinery before your armor, the lab when the line holds; a push that kills its factories starves its towers.',
    ['8. Полный арсенал', 'Всё, чему вы научились, против ИИ-командира.',
      'Полный арсенал у обеих сторон. Кроме волн, вражеский командир сам строит башни, управляет заводами и отправляет свои отряды. ' +
      'Следите, что он выставляет, и отвечайте: бронебойные против брони, зенитки против авиации, радар против стелс-дронов, рейдеры против его грузовиков. ' +
      'Подсказка: сначала крепкий рубеж на обеих дорогах, НПЗ — до своей бронетехники, лаборатория — когда рубеж держится; удар по его заводам оставит его башни без патронов.'],
    ['8. Повний арсенал', 'Усе, чого ви навчилися, проти ШІ-командира.',
      'Повний арсенал в обох сторін. Крім хвиль, ворожий командир сам будує вежі, керує заводами й відправляє свої загони. ' +
      'Стежте, що він виставляє, і відповідайте: бронебійні проти броні, зенітки проти авіації, радар проти стелс-дронів, рейдери проти його вантажівок. ' +
      'Підказка: спершу міцний рубіж на обох дорогах, НПЗ — до власної бронетехніки, лабораторія — коли рубіж тримається; удар по його заводах залишить його вежі без набоїв.']),
  defs: FULL,
  rules: rules({ startMoney: { player: 700, enemy: 600 }, income: { player: 5, enemy: 5 }, fuel: { enabled: true, ammoType: 'fuel' } }),
  map: makeMap({ roads: [MAIN, NORTH, SOUTH, REAR, [[35, 9], [35, 13]]], river: 27, forests: [[14, 16, 2], [33, 17, 1]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_south', 'e_air'), pz: 21, ez: 30,
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'barracks', side: 'player', x: 4, y: 10 },
      { defId: 'mg_nest', side: 'player', x: 17, y: 10 }, { defId: 'cannon_tower', side: 'player', x: 19, y: 7 },
      { defId: 'ammo_factory', side: 'enemy', x: 32, y: 1 }, { defId: 'refinery', side: 'enemy', x: 37, y: 1 },
      { defId: 'munitions_plant', side: 'enemy', x: 32, y: 11 }, { defId: 'barracks', side: 'enemy', x: 33, y: 6 },
      { defId: 'airfield', side: 'enemy', x: 36, y: 14 }, { defId: 'mg_nest', side: 'enemy', x: 31, y: 8 }] }),
  waves: [
    wave(25, 'e_main', ['infantry', 10, 1]),
    wave(65, 'e_north', ['apc', 2, 2], ['infantry', 8, 1]),
    wave(105, 'e_south', ['buggy', 3, 2], ['tank', 1, 1]),
    wave(140, 'e_air', ['attack_plane', 2, 3]),
    wave(175, 'e_main', ['tank', 2, 3], ['infantry', 12, 0.7]),
    wave(215, 'e_air', ['stealth_drone', 2, 2], ['bomber', 1, 1]),
    wave(250, 'e_north', ['tank', 3, 3], ['apc', 3, 2], ['infantry', 12, 0.6]),
  ],
  ai: { enemy: 'scripted', thinkInterval: 10, personality: 'A methodical armor commander who taunts about the player\'s supply lines.' },
});

// ---------------------------------------------------------------- write

fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) if (/^\d\d-.*\.json$/.test(f)) fs.unlinkSync(OUT + f);
for (const L of LEVELS) {
  const world = {
    formatVersion: 1, meta: L.meta, rules: L.rules, ...L.defs, terrainTypes: TERRAIN, map: L.map, waves: L.waves,
    ai: L.ai ?? { enemy: 'none', thinkInterval: 10, personality: '' },
  };
  fs.writeFileSync(OUT + L.slug + '.json', JSON.stringify(world, null, 2) + '\n');
  console.log(L.slug);
}

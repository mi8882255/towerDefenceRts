// Generates the arcade levels src/content/arcade/NN-slug.json from tools/demo-defs.json.
// Each level is a complete world with only the defs it needs (plus whatever they reference).
// Usage: node tools/gen-arcade.mjs
// The helpers (subset, makeMap, rules, meta, wave, the shared layout) are exported for tools/gen-simple.mjs;
// files are written only when this script is run directly.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rtsDefs, rtsRules, rtsTerrainTypes, rtsExtraDefs, startBuildersWave } from './rts-overlay.mjs';
const root = new URL('..', import.meta.url).pathname;
export const DEFS = JSON.parse(fs.readFileSync(root + 'tools/demo-defs.json', 'utf8'));
const OUT = root + 'src/content/arcade/';
export const clone = (x) => JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------- defs subset

/**
 * pick: { towers, units, buildings, upgrades } (ids). Referenced weapons / ammo / truck units are
 * pulled in; upgrade lists, factory products and unlock targets are trimmed to what the level has.
 * patch: { [defId]: partial def } applied after picking.
 */
export function subset(pick, patch = {}, extraAmmo = []) {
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

/** Terrain types shared by every world (tools/demo-defs.json, phase 12d): moveCost per mobility, legacy groundCost. */
export const TERRAIN = DEFS.terrainTypes;

/**
 * W×H map. roads: polylines (axis-aligned). river: x column (wiggling) or null. Player zone: x < pz,
 * enemy zone: x ≥ ez. deposits: [x, y] tiles of ore (resource terrain, for extractors).
 */
export function makeMap({ W = 40, H = 20, roads, river = null, forests = [], rocks = [], deposits = [], spawns, structures, pz = 20, ez = 30 }) {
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
  for (const [x, y] of deposits) { if (g[y][x] !== '.') throw new Error(`deposit at ${x},${y} on '${g[y][x]}'`); set(x, y, '$'); }
  // structures stand on grass (extractors on ore)
  for (const s of structures) {
    const d = [...DEFS.towers, ...DEFS.buildings].find((e) => e.id === s.defId);
    const w = d.w ?? 1, h = d.h ?? 1;
    for (let y = s.y; y < s.y + h; y++) for (let x = s.x; x < s.x + w; x++) {
      if (g[y]?.[x] !== '.' && g[y]?.[x] !== 'f' && g[y]?.[x] !== '$') throw new Error(`structure ${s.defId} at ${s.x},${s.y} on '${g[y]?.[x]}'`);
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
export const MAIN = [[2, 9], [39, 9]];
export const NORTH = [[39, 3], [26, 3], [26, 9]];
export const SOUTH = [[39, 16], [30, 16], [30, 13], [22, 13], [22, 9]];
export const REAR = [[6, 9], [6, 4], [12, 4]]; // player rear road to the factory row
export const P_HQ = { defId: 'hq', side: 'player', x: 1, y: 6 };
export const E_HQ = { defId: 'hq', side: 'enemy', x: 36, y: 5 };
export const SP = {
  p_main: { id: 'p_main', side: 'player', x: 2.5, y: 9.5 },
  e_main: { id: 'e_main', side: 'enemy', x: 39.5, y: 9.5 },
  e_north: { id: 'e_north', side: 'enemy', x: 39.5, y: 3.5 },
  e_south: { id: 'e_south', side: 'enemy', x: 39.5, y: 16.5 },
  e_air: { id: 'e_air', side: 'enemy', x: 39.5, y: 12.5 },
};
export const sp = (...ids) => ids.map((id) => SP[id]);

export const wave = (at, spawnId, ...groups) => ({ at, spawnId, groups: groups.map(([unitId, count, interval = 1]) => ({ unitId, count, interval })) });

/**
 * Levels that play as classic tower defense (rules.offRoad = false: 'road' units keep to the roads, as before phase 12).
 * Every other level is RTS-ish: land units cross terrain by their mobility (phase 12d).
 */
export const RTS_LEVELS = new Set(['06-counterattack', '09-fuel', '10-full-arsenal', '05-assault-breach', '06-assault-armor', '07-assault-two-fronts', '08-assault-air']);

/**
 * Phase 13e: levels that play with construction crews, materials and timed production (the RTS ones: the player builds anywhere but slowly).
 * Value: starting MG-nest sites per side ([x, y]; their builders become guards); the enemy gets builders only where it has money;
 * `placed`: finished player towers at the start (crews make new ones slow); `delay`: seconds added to every wave (time to organise).
 */
export const CREW_LEVELS = {
  '06-counterattack': { player: [[4, 5], [4, 8]], delay: 90, placed: [['mg_nest', 12, 8], ['mg_nest', 12, 10], ['cannon_tower', 14, 7], ['mg_nest', 15, 10]] },
  '09-fuel': { player: [[4, 5], [4, 8]], delay: 120, placed: [['mg_nest', 12, 8], ['mg_nest', 12, 10], ['mg_nest', 15, 8], ['mg_nest', 15, 10], ['cannon_tower', 14, 7], ['cannon_tower', 14, 11], ['flak_tower', 9, 7]] },
  '10-full-arsenal': { player: [[4, 5], [4, 8]], enemy: [[35, 4], [35, 8]], delay: 120, placed: [['mg_nest', 12, 8], ['mg_nest', 12, 10], ['mg_nest', 15, 8], ['mg_nest', 15, 10], ['cannon_tower', 14, 11], ['flak_tower', 9, 7]] },
};

export const rules = (o = {}) => ({
  tickRate: 20, sellRefund: 0.5, resupplyThreshold: 0.5, winOnWavesCleared: true,
  logistics: { maxServiceDistance: 30, dangerMemory: 45, dangerRadius: 3, avoidVisibleThreats: true },
  fuel: { enabled: false }, retreat: { enabled: true, resumeFraction: 0.9, maxWait: 30, baseRepairRate: 0.01 },
  squads: { enabled: false },
  // as in the demo: towers start with a little ammo and stockpile it; repair for money is cheap enough to leave on
  startAmmo: { builtStructures: 0.3, placedStructures: 0.6, units: 1 },
  repair: { enabled: true, delay: 6, rate: 0.02, costPerHp: 0.06 },
  ...o,
});

export const meta = (name, description, briefing, ru, uk) => ({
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
    'The factory makes whatever your towers are short of on its own; select it to pin one type if you want. Tanks dig in at the first structure they meet. ' +
    'Hint: build a Cannon Tower before the first APC arrives, add a second one when tanks show up, and keep MG nests for the infantry.',
    ['3. Броня', 'Пушки, бронебойные и фугасные снаряды против брони.',
      'БТР и танкам пулемёты почти не страшны. Пушечные башни стреляют снарядами: бронебойные пробивают танки, фугасные выкашивают пехоту и лёгкую технику. ' +
      'Завод сам выпускает то, чего не хватает башням; выберите его, чтобы при желании закрепить один тип. Танки окапываются у первого встреченного строения. ' +
      'Подсказка: поставьте пушечную башню до первого БТР, добавьте вторую, когда появятся танки, а пехоту оставьте пулемётам.'],
    ['3. Броня', 'Гармати, бронебійні й фугасні снаряди проти броні.',
      'БТР і танкам кулемети майже не страшні. Гарматні вежі стріляють снарядами: бронебійні пробивають танки, фугасні викошують піхоту й легку техніку. ' +
      'Завод сам випускає те, чого бракує вежам; виберіть його, щоб за бажання закріпити один тип. Танки окопуються біля першої зустрінутої споруди. ' +
      'Підказка: поставте гарматну вежу до першого БТР, додайте другу, коли з\'являться танки, а піхоту залиште кулеметам.']),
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

// 05 — economy: deposits, extractors, repair for money.
LEVELS.push({
  slug: '05-economy',
  meta: meta('5. Economy', 'Ore deposits, extractors and repair.',
    'Money does not only trickle in: golden ore deposits pay. Build an Ore Extractor over a deposit tile — it earns money every second ' +
    'while it stands and pays for itself in a few minutes. Passive income here is low, so extractors decide this fight. ' +
    'Damaged structures repair themselves a few seconds after the shooting stops, paying for every hit point, so keep some money in hand. ' +
    'Hint: an extractor right away on a safe deposit, the next one after your first towers; the deposit by the main road is rich but exposed — cover it with a nest.',
    ['5. Экономика', 'Месторождения, рудники и ремонт.',
      'Деньги не только капают сами: золотистые месторождения приносят доход. Постройте рудник поверх тайла месторождения — он даёт деньги каждую секунду, ' +
      'пока стоит, и окупается за несколько минут. Пассивный доход здесь мал, так что исход боя решают рудники. ' +
      'Повреждённые строения сами чинятся через несколько секунд после боя, платя за каждую единицу прочности, — держите немного денег про запас. ' +
      'Подсказка: рудник сразу на безопасном месторождении, следующий — после первых башен; месторождение у главной дороги богатое, но открытое — прикройте его гнездом.'],
    ['5. Економіка', 'Родовища, рудні й ремонт.',
      'Гроші не лише капають самі: золотаві родовища приносять дохід. Збудуйте рудню поверх клітинки родовища — вона дає гроші щосекунди, ' +
      'поки стоїть, і окупається за кілька хвилин. Пасивний дохід тут малий, тож результат бою вирішують рудні. ' +
      'Пошкоджені споруди самі лагодяться за кілька секунд після бою, платячи за кожну одиницю міцності, — тримайте трохи грошей про запас. ' +
      'Підказка: рудня одразу на безпечному родовищі, наступна — після перших веж; родовище біля головної дороги багате, але відкрите — прикрийте його гніздом.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'buggy'], buildings: ['hq', 'ammo_factory', 'extractor'], upgrades: [] },
    { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 350, enemy: 0 }, income: { player: 1, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    deposits: [[2, 14], [3, 14], [13, 2], [14, 2], [17, 11], [18, 11]],
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 8, y: 2 }, { defId: 'mg_nest', side: 'player', x: 16, y: 10 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 5, 1.5]),
    wave(60, 'e_main', ['infantry', 8, 1.2]),
    wave(100, 'e_north', ['buggy', 2, 2], ['infantry', 6, 1]),
    wave(140, 'e_main', ['apc', 2, 3], ['infantry', 8, 1]),
    wave(185, 'e_north', ['apc', 3, 2], ['infantry', 12, 0.8]),
    wave(230, 'e_main', ['apc', 3, 2], ['buggy', 3, 1.5], ['infantry', 14, 0.7]),
    wave(275, 'e_north', ['apc', 4, 2], ['infantry', 20, 0.6]),
  ],
});

// 06 — sending allied units.
LEVELS.push({
  slug: '06-counterattack',
  meta: meta('6. Counter-attack', 'Send your own troops from the barracks.',
    'Your Barracks can send troops: cheap infantry, APCs and tanks. They march down the road to the enemy HQ and fight whatever they meet; ' +
    'tanks dig in at enemy structures. A tank that runs out of shells drives back to a factory to rearm. Destroy the enemy HQ to win early — or simply survive every wave. ' +
    'Hint: towers first; then send tanks with an infantry screen in one group — units sent one by one die one by one.',
    ['6. Контратака', 'Отправляйте свои войска из казарм.',
      'Из казарм можно отправлять войска: дешёвую пехоту, БТР и танки. Они идут по дороге к вражескому штабу и бьют всё, что встретят; ' +
      'танки окапываются у вражеских строений. Танк без снарядов возвращается к заводу перевооружиться. Уничтожьте вражеский штаб, чтобы победить досрочно, — или просто переживите все волны. ' +
      'Подсказка: сначала башни; потом отправляйте танки с пехотным прикрытием одной группой — по одному юниты и гибнут по одному.'],
    ['6. Контратака', 'Відправляйте власні війська з казарм.',
      'З казарм можна відправляти війська: дешеву піхоту, БТР і танки. Вони йдуть дорогою до ворожого штабу й б\'ють усе, що зустрінуть; ' +
      'танки окопуються біля ворожих споруд. Танк без снарядів повертається до заводу переозброїтися. Знищіть ворожий штаб, щоб перемогти достроково, — або просто переживіть усі хвилі. ' +
      'Підказка: спершу вежі; потім відправляйте танки з піхотним прикриттям однією групою — поодинці юніти й гинуть поодинці.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq', 'ammo_factory', 'barracks', 'field_depot'],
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

// 07 — unit orders: entrench, ambush with a trigger, camouflage research, guards.
LEVELS.push({
  slug: '07-ambush',
  meta: meta('7. Ambush', 'Dig in, ambush with a trigger, camouflage and guards.',
    'You may only build next to your HQ, and machine-gun nests cannot stop the enemy tanks: fight in the field. Select your troops and order them to dig in — ' +
    'dug-in units take less damage and hold the spot. An ambush order also makes them hold fire until the enemies you choose come in range ' +
    '(the trigger: only armor, say, or at least three units), then the whole group opens fire at once. Research Camouflage in the lab and ambushers stay ' +
    'invisible until they shoot. Any structure can also ask for guards: units that stand by it, fight what it sees and patch it up. ' +
    'Hint: send tanks with an infantry screen, set the ambush in the forest along the road and trigger it on armor.',
    ['7. Засада', 'Окапывание, засада с триггером, маскировка и охрана.',
      'Строить можно только у штаба, а пулемётные гнёзда вражеские танки не остановят: воюйте в поле. Выделите свои войска и прикажите им окопаться — ' +
      'окопавшиеся получают меньше урона и держат место. Приказ «засада» вдобавок запрещает им стрелять, пока в радиус не войдут выбранные враги ' +
      '(триггер: например, только бронетехника или не меньше трёх юнитов), — тогда вся группа открывает огонь разом. Исследуйте в лаборатории маскировку — и засада ' +
      'невидима, пока не выстрелит. Любое строение может запросить охрану: юниты стоят рядом, бьют то, что оно видит, и подлатывают его. ' +
      'Подсказка: отправьте танки с пехотным прикрытием, устройте засаду в лесу у дороги и поставьте триггер на бронетехнику.'],
    ['7. Засідка', 'Окопування, засідка з тригером, маскування й охорона.',
      'Будувати можна лише біля штабу, а кулеметні гнізда ворожих танків не зупинять: воюйте в полі. Виділіть свої війська й накажіть їм окопатися — ' +
      'окопані отримують менше шкоди й тримають місце. Наказ «засідка» ще й забороняє їм стріляти, доки в радіус не ввійдуть обрані вороги ' +
      '(тригер: наприклад, лише бронетехніка або щонайменше три юніти), — тоді вся група відкриває вогонь разом. Дослідіть у лабораторії маскування — і засідка ' +
      'невидима, доки не вистрелить. Будь-яка споруда може запросити охорону: юніти стоять поруч, б\'ють те, що вона бачить, і латають її. ' +
      'Підказка: відправте танки з піхотним прикриттям, влаштуйте засідку в лісі біля дороги й поставте тригер на бронетехніку.']),
  defs: subset({ towers: ['mg_nest'], units: ['infantry', 'apc', 'tank'], buildings: ['hq', 'ammo_factory', 'barracks', 'lab'],
    upgrades: ['research_camouflage'] }, { hq: { hp: 1500 } }),
  rules: rules({ startMoney: { player: 700, enemy: 0 }, income: { player: 3.5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, REAR], forests: [[16, 6, 2], [21, 12, 2], [33, 13, 2]], rocks: [[13, 15, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    pz: 9,
    structures: [P_HQ, E_HQ, { defId: 'ammo_factory', side: 'player', x: 7, y: 2 }, { defId: 'barracks', side: 'player', x: 4, y: 10 },
      { defId: 'lab', side: 'player', x: 1, y: 12 }, { defId: 'mg_nest', side: 'player', x: 7, y: 10 }, { defId: 'mg_nest', side: 'enemy', x: 31, y: 10 }] }),
  waves: [
    // vehicle columns come on their own (an ambush triggered on vehicles gets them), infantry in between
    wave(25, 'e_main', ['infantry', 6, 1.2]),
    wave(60, 'e_main', ['apc', 2, 2]),
    wave(100, 'e_north', ['infantry', 8, 1], ['apc', 1, 2]),
    wave(140, 'e_main', ['apc', 3, 2]),
    wave(185, 'e_north', ['infantry', 10, 0.8], ['apc', 2, 2]),
    wave(230, 'e_main', ['tank', 2, 4], ['apc', 2, 2]),
    wave(270, 'e_north', ['apc', 3, 2], ['infantry', 10, 0.8]),
  ],
});

// 08 — aircraft and anti-air.
LEVELS.push({
  slug: '08-air-raid',
  meta: meta('8. Air Raid', 'Flak against planes; your own airfield.',
    'Enemy aircraft fly straight at your base, ignoring roads. Only anti-air weapons can hit them: build Flak Towers near the HQ and the factory. ' +
    'Enemy planes return to their airfield to rearm, so they come back. With a lab you can research the Airfield and then Combat Aviation — ' +
    'expensive, but planes launched from your airfield strike anywhere and return there to rearm. ' +
    'Hint: one or two flak towers before the first raid at 1:40; AA Shells research lets cannon towers fire at aircraft too.',
    ['8. Авианалёт', 'Зенитки против самолётов; свой аэродром.',
      'Вражеские самолёты летят прямо на базу, не разбирая дорог. Сбить их может только ПВО: стройте зенитные башни у штаба и завода. ' +
      'Вражеские самолёты возвращаются на свой аэродром перевооружиться — и прилетают снова. С лабораторией можно исследовать аэродром, а затем боевую авиацию — ' +
      'дорого, но самолёты с вашего аэродрома бьют куда угодно и возвращаются туда за боеприпасами. ' +
      'Подсказка: одна-две зенитки до первого налёта в 1:40; исследование «Зенитные снаряды» позволяет и пушечным башням стрелять по авиации.'],
    ['8. Авіаналіт', 'Зенітки проти літаків; власний аеродром.',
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

// 09 — fuel, depots, retreat.
LEVELS.push({
  slug: '09-fuel',
  meta: meta('9. Fuel', 'Refinery, fuel trucks, depots and retreat.',
    'Vehicles and aircraft now burn fuel. Out of fuel, a tank stops where it is and a plane crashes. A Fuel Refinery produces fuel and its truck ' +
    'delivers it like ammo. A Depot near the front stores factory surplus, lets trucks reload closer to the fighting and rearms retreating units. ' +
    'Damaged or dry units retreat to the nearest factory or depot; enemy tanks do the same — their convoys can be cut. ' +
    'Hint: build the refinery before sending tanks; a depot halfway to the front halves truck trips.',
    ['9. Топливо', 'НПЗ, топливозаправщики, склады и отступление.',
      'Техника и авиация теперь расходуют топливо. Без топлива танк встаёт на месте, а самолёт падает. НПЗ производит топливо, а его грузовик ' +
      'возит его, как патроны. Склад у фронта хранит излишки заводов, позволяет грузовикам загружаться ближе к бою и перевооружает отступивших. ' +
      'Повреждённые или пустые юниты отходят к ближайшему заводу или складу; вражеские танки тоже — их снабжение можно перерезать. ' +
      'Подсказка: постройте НПЗ до отправки танков; склад на полпути к фронту вдвое сокращает рейсы грузовиков.'],
    ['9. Пальне', 'НПЗ, паливозаправники, склади й відступ.',
      'Техніка й авіація тепер витрачають пальне. Без пального танк стає на місці, а літак падає. НПЗ виробляє пальне, а його вантажівка ' +
      'возить його, як набої. Склад біля фронту зберігає надлишки заводів, дозволяє вантажівкам завантажуватися ближче до бою й переозброює тих, хто відступив. ' +
      'Пошкоджені або порожні юніти відходять до найближчого заводу чи складу; ворожі танки теж — їхнє постачання можна перерізати. ' +
      'Підказка: збудуйте НПЗ до відправлення танків; склад на півдорозі до фронту вдвічі скорочує рейси вантажівок.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower'], units: ['infantry', 'apc', 'tank', 'buggy', 'attack_plane'],
    buildings: ['hq', 'ammo_factory', 'refinery', 'depot', 'field_depot', 'barracks', 'munitions_plant', 'airfield'],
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
    wave(60, 'e_south', ['buggy', 2, 2], ['apc', 2, 2]),
    wave(100, 'e_north', ['tank', 2, 4], ['infantry', 8, 0.8]),
    wave(145, 'e_air', ['attack_plane', 2, 3]),
    wave(150, 'e_main', ['apc', 3, 2], ['infantry', 12, 0.7]),
    wave(200, 'e_south', ['tank', 2, 3], ['buggy', 3, 1.5]),
    wave(250, 'e_north', ['tank', 2, 3], ['apc', 3, 2], ['infantry', 14, 0.6]),
    wave(290, 'e_main', ['tank', 4, 3], ['apc', 3, 2], ['infantry', 16, 0.6]),
    // phase 16: the idle player again outlasted the waves on the ready towers: one more heavy wave from both roads
    wave(295, 'e_north', ['tank', 5, 3], ['apc', 4, 2], ['infantry', 18, 0.5]),
    wave(300, 'e_south', ['tank', 5, 3], ['buggy', 4, 1.5], ['infantry', 14, 0.5]),
  ],
});

// 10 — full arsenal vs the scripted AI.
const FULL = subset({ towers: DEFS.towers.map((t) => t.id), units: DEFS.units.map((u) => u.id), buildings: DEFS.buildings.map((b) => b.id),
  upgrades: DEFS.upgrades.map((u) => u.id) }, { hq: { hp: 2000 } }, ['fuel']);
LEVELS.push({
  slug: '10-full-arsenal',
  meta: meta('10. Full Arsenal', 'Everything you have learned, against a commanding AI.',
    'The full arsenal on both sides. Besides the waves, the enemy commander now builds towers, runs its factories and sends its own squads. ' +
    'Watch what it fields and answer it: AP shells against armor, flak against aircraft, radar against stealth drones, raiders against its trucks. ' +
    'Hint: a solid tower line on both roads first, a refinery before your armor, the lab when the line holds; a push that kills its factories starves its towers.',
    ['10. Полный арсенал', 'Всё, чему вы научились, против ИИ-командира.',
      'Полный арсенал у обеих сторон. Кроме волн, вражеский командир сам строит башни, управляет заводами и отправляет свои отряды. ' +
      'Следите, что он выставляет, и отвечайте: бронебойные против брони, зенитки против авиации, радар против стелс-дронов, рейдеры против его грузовиков. ' +
      'Подсказка: сначала крепкий рубеж на обеих дорогах, НПЗ — до своей бронетехники, лаборатория — когда рубеж держится; удар по его заводам оставит его башни без патронов.'],
    ['10. Повний арсенал', 'Усе, чого ви навчилися, проти ШІ-командира.',
      'Повний арсенал в обох сторін. Крім хвиль, ворожий командир сам будує вежі, керує заводами й відправляє свої загони. ' +
      'Стежте, що він виставляє, і відповідайте: бронебійні проти броні, зенітки проти авіації, радар проти стелс-дронів, рейдери проти його вантажівок. ' +
      'Підказка: спершу міцний рубіж на обох дорогах, НПЗ — до власної бронетехніки, лабораторія — коли рубіж тримається; удар по його заводах залишить його вежі без набоїв.']),
  defs: FULL,
  // phase 16: the enemy commander's economy is cut (money 600 -> 300, income 5 -> 3, no deposits on its side: its extractors and the bounty of a
  // feeding player army made it unbeatable for the probe bot); the player keeps 700 / 5 (boosted x1.8 below)
  rules: rules({ startMoney: { player: 700, enemy: 300 }, income: { player: 5, enemy: 3 }, fuel: { enabled: true, ammoType: 'fuel' } }),
  map: makeMap({ roads: [MAIN, NORTH, SOUTH, REAR, [[35, 9], [35, 13]]], river: 27, forests: [[14, 16, 2], [33, 17, 1]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_south', 'e_air'), pz: 21, ez: 30,
    deposits: [[3, 14], [4, 14], [15, 5], [16, 5], [19, 12], [20, 12]],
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

/** Writes levels as NN-slug.json into dir (stale NN-*.json files there are removed first). */
export function writeLevels(dir, levels) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (/^\d\d-.*\.json$/.test(f)) fs.unlinkSync(dir + f);
  for (const L of levels) {
    const crew = CREW_LEVELS[L.slug];
    if (crew) {
      rtsDefs(L.defs, DEFS.ammoTypes.find((a) => a.id === 'materials'), DEFS.upgrades);
      rtsExtraDefs(L.defs); // phase 16c: terrain works, observer
      rtsRules(L.rules);
      L.map.buildZones = []; // build anywhere
      for (const [defId, x, y] of crew.placed ?? []) L.map.structures.push({ defId, side: 'player', x, y });
      for (const w of L.waves) w.at += crew.delay ?? 0;
      const sp = { player: 'p_main', enemy: 'e_main' };
      for (const side of ['player', 'enemy']) if (crew[side]) L.waves.unshift(startBuildersWave(side, sp[side], 'infantry', 4, crew[side].map(([x, y]) => ['mg_nest', x, y])));
    }
    const world = {
      formatVersion: 1, meta: L.meta, rules: { ...L.rules, offRoad: RTS_LEVELS.has(L.slug) }, ...L.defs, terrainTypes: crew ? rtsTerrainTypes(TERRAIN) : TERRAIN, map: L.map, waves: L.waves,
      ai: L.ai ?? { enemy: 'none', thinkInterval: 10, personality: '' },
    };
    fs.writeFileSync(dir + L.slug + '.json', JSON.stringify(world, null, 2) + '\n');
    console.log(L.slug);
  }
}

/**
 * Phase 11c: players found arcade money catastrophically short. Arcade-only boost (the simple-mode levels keep their numbers):
 * the player's start money and passive income x1.8, bounties of all units x1.5, extractor income x1.5. The enemy's money is untouched.
 */
export const ARCADE_MONEY = { start: 1.8, income: 1.8, bounty: 1.5, extractor: 1.5 };
function boostMoney(L) {
  const m = ARCADE_MONEY, r10 = (v) => Math.round(v / 10) * 10, r1 = (v) => Math.round(v * 10) / 10;
  L.rules.startMoney.player = r10(L.rules.startMoney.player * m.start);
  L.rules.income.player = r1(L.rules.income.player * m.income);
  for (const u of L.defs.units) if (u.bounty) u.bounty = Math.ceil(u.bounty * m.bounty);
  for (const b of L.defs.buildings) if (b.income) b.income = r1(b.income * m.extractor);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) { LEVELS.forEach(boostMoney); writeLevels(OUT, LEVELS); }

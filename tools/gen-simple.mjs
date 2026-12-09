// Generates the simple-mode levels src/content/simple/NN-slug.json from tools/demo-defs.json (phase 10b).
// Simple mode: rules.infiniteAmmo (no ammo / fuel logistics) and rules.roles (each side does only part of the game).
//   01–04 "Defense": the player only builds (role structures) — classic tower defense against waves.
//   05–08 "Assault": the player only sends units (role units) against a fortified enemy that only builds
//          (role structures; pre-placed towers, later a scripted AI adding towers). Enemy waves keep coming,
//          so an idle player loses; the win is the enemy HQ (no waves-cleared win).
// Helpers (defs subset, map, rules, meta, waves) come from tools/gen-arcade.mjs.
// Usage: node tools/gen-simple.mjs
import { subset, makeMap, rules as arcadeRules, meta, wave, sp, writeLevels, MAIN, NORTH, SOUTH, P_HQ, E_HQ } from './gen-arcade.mjs';

const root = new URL('..', import.meta.url).pathname;
const OUT = root + 'src/content/simple/';

/** Simple-mode rules: infinite ammo, roles, no fuel / squads. */
const rules = (roles, o = {}) => arcadeRules({
  infiniteAmmo: true, roles, fuel: { enabled: false },
  startAmmo: { builtStructures: 1, placedStructures: 1, units: 1 },
  ...o,
});
const DEFENSE = { player: 'structures', enemy: 'full' };
const ASSAULT = { player: 'units', enemy: 'structures' };
/** Assault: repairs are slow and dear (the fortress must not out-heal a siege). */
const FIELD_REPAIR = { enabled: true, delay: 8, rate: 0.015, costPerHp: 0.25 };
/** Units sent without barracks (role units cannot build one): from the spawn point. */
const noLaunch = { infantry: { requiresBuilding: undefined }, apc: { requiresBuilding: undefined }, tank: { requiresBuilding: undefined }, buggy: { requiresBuilding: undefined } };
/** Waves may field aircraft without an airfield on the map. */
const wavePlanes = { attack_plane: { locked: false, requiresBuilding: undefined }, bomber: { locked: false, requiresBuilding: undefined },
  stealth_drone: { locked: false, requiresBuilding: undefined } };

const LEVELS = [];

// ================================================================ Defense (player: structures)

LEVELS.push({
  slug: '01-defense-road',
  meta: meta('Defense 1. Hold the Road', 'Machine-gun nests against infantry and buggies.',
    'Simple mode: you only build — towers never run out of ammo, no factories, no trucks. Enemy infantry marches down the road to your HQ. ' +
    'Place MG Nests next to the road and spread them out so every soldier walks past several guns. Fast buggies come later. Survive every wave to win.',
    ['Оборона 1. Удержать дорогу', 'Пулемётные гнёзда против пехоты и багги.',
      'Простой режим: вы только строите — у башен бесконечные патроны, нет заводов и грузовиков. Вражеская пехота идёт по дороге к штабу. ' +
      'Ставьте пулемётные гнёзда у дороги и растягивайте их, чтобы каждый солдат проходил мимо нескольких пулемётов. Позже придут быстрые багги. Переживите все волны.'],
    ['Оборона 1. Утримати дорогу', 'Кулеметні гнізда проти піхоти й баггі.',
      'Простий режим: ви лише будуєте — вежі мають нескінченні набої, немає заводів і вантажівок. Ворожа піхота йде дорогою до штабу. ' +
      'Ставте кулеметні гнізда біля дороги й розтягуйте їх, щоб кожен солдат проходив повз кілька кулеметів. Згодом прийдуть швидкі баггі. Переживіть усі хвилі.']),
  defs: subset({ towers: ['mg_nest'], units: ['infantry', 'buggy'], buildings: ['hq'], upgrades: ['up_turret_motor'] },
    { ...noLaunch, hq: { hp: 1200 } }),
  rules: rules(DEFENSE, { startMoney: { player: 200, enemy: 0 }, income: { player: 2.5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN], forests: [[12, 4, 2], [30, 15, 2]], rocks: [[18, 15, 1]], spawns: sp('p_main', 'e_main'),
    structures: [P_HQ, E_HQ] }),
  waves: [
    wave(15, 'e_main', ['infantry', 6, 1.5]),
    wave(50, 'e_main', ['infantry', 10, 1]),
    wave(90, 'e_main', ['buggy', 3, 2], ['infantry', 8, 1]),
    wave(130, 'e_main', ['infantry', 18, 0.7]),
    wave(175, 'e_main', ['buggy', 5, 1.5], ['infantry', 16, 0.6]),
    wave(220, 'e_main', ['infantry', 30, 0.4], ['buggy', 4, 2]),
  ],
});

LEVELS.push({
  slug: '02-defense-armor',
  meta: meta('Defense 2. Iron Column', 'Cannon towers against APCs and tanks, on two roads.',
    'Armor shrugs off machine guns. Cannon Towers hit hard at long range and pick the right shell by themselves — armor-piercing against tanks, ' +
    'high explosive against infantry. The enemy now comes along two roads that meet in front of your base. ' +
    'Hint: MG nests for the infantry, a cannon tower before the first APC, more cannons when tanks show up.',
    ['Оборона 2. Стальная колонна', 'Пушечные башни против БТР и танков, на двух дорогах.',
      'Броне пулемёты почти не страшны. Пушечные башни бьют сильно и далеко и сами выбирают снаряд — бронебойный против танков, ' +
      'фугасный против пехоты. Враг идёт по двум дорогам, которые сходятся перед вашей базой. ' +
      'Подсказка: гнёзда для пехоты, пушка до первого БТР, ещё пушки, когда появятся танки.'],
    ['Оборона 2. Сталева колона', 'Гарматні вежі проти БТР і танків, на двох дорогах.',
      'Броні кулемети майже не страшні. Гарматні вежі б\'ють сильно й далеко та самі обирають снаряд — бронебійний проти танків, ' +
      'фугасний проти піхоти. Ворог іде двома дорогами, що сходяться перед вашою базою. ' +
      'Підказка: гнізда для піхоти, гармата до першого БТР, ще гармати, коли з\'являться танки.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq'], upgrades: ['up_turret_motor', 'up_coax_mg'] },
    { ...noLaunch, hq: { hp: 1500 } }),
  rules: rules(DEFENSE, { startMoney: { player: 350, enemy: 0 }, income: { player: 3.5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ] }),
  waves: [
    wave(15, 'e_main', ['infantry', 8, 1.2]),
    wave(50, 'e_north', ['apc', 2, 3], ['infantry', 6, 1]),
    wave(90, 'e_main', ['infantry', 12, 0.8], ['apc', 2, 3]),
    wave(130, 'e_north', ['tank', 2, 4], ['infantry', 6, 1]),
    wave(175, 'e_main', ['apc', 4, 2], ['infantry', 16, 0.6]),
    wave(220, 'e_north', ['tank', 3, 3], ['infantry', 12, 0.7]),
    wave(260, 'e_main', ['tank', 3, 3], ['apc', 3, 2], ['infantry', 12, 0.6]),
  ],
});

LEVELS.push({
  slug: '03-defense-air',
  meta: meta('Defense 3. Clear Skies', 'Flak towers against aircraft.',
    'Enemy aircraft fly straight at your HQ, ignoring roads, and only anti-air weapons can hit them. Flak Towers shred planes but cannot shoot at ground units. ' +
    'Hint: keep the ground line on the roads and add a second and third flak tower around the HQ before the raids grow.',
    ['Оборона 3. Чистое небо', 'Зенитные башни против авиации.',
      'Вражеские самолёты летят прямо на штаб, не разбирая дорог, и сбить их может только ПВО. Зенитные башни рвут самолёты, но по наземным целям не стреляют. ' +
      'Подсказка: держите наземный рубеж на дорогах и добавьте вокруг штаба вторую и третью зенитку, пока налёты не стали сильнее.'],
    ['Оборона 3. Чисте небо', 'Зенітні вежі проти авіації.',
      'Ворожі літаки летять просто на штаб, не розбираючи доріг, і збити їх може лише ППО. Зенітні вежі рвуть літаки, але по наземних цілях не стріляють. ' +
      'Підказка: тримайте наземний рубіж на дорогах і додайте навколо штабу другу й третю зенітку, доки нальоти не стали сильнішими.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower'], units: ['infantry', 'apc', 'tank', 'attack_plane', 'bomber'], buildings: ['hq'],
    upgrades: ['up_turret_motor', 'up_coax_mg', 'up_radar'] },
  { ...noLaunch, ...wavePlanes, hq: { hp: 1500 } }),
  rules: rules(DEFENSE, { startMoney: { player: 450, enemy: 0 }, income: { player: 4, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH], forests: [[14, 15, 2], [24, 16, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north', 'e_air'),
    structures: [P_HQ, E_HQ, { defId: 'mg_nest', side: 'player', x: 16, y: 10 }, { defId: 'flak_tower', side: 'player', x: 5, y: 5 }] }),
  waves: [
    wave(15, 'e_main', ['infantry', 10, 1]),
    wave(50, 'e_north', ['apc', 2, 2], ['infantry', 8, 1]),
    wave(90, 'e_air', ['attack_plane', 1, 1]),
    wave(125, 'e_main', ['tank', 2, 4], ['infantry', 12, 0.8]),
    wave(165, 'e_air', ['bomber', 1, 1], ['attack_plane', 2, 3]),
    wave(205, 'e_north', ['tank', 2, 3], ['apc', 3, 2], ['infantry', 10, 0.8]),
    wave(245, 'e_air', ['bomber', 2, 3], ['attack_plane', 3, 2]),
  ],
});

LEVELS.push({
  slug: '04-defense-missiles',
  meta: meta('Defense 4. Last Stand', 'Upgrades, the lab and missile towers against everything.',
    'Everything comes at once: infantry, armor and aircraft on three roads. Select a tower to buy upgrades for it alone — a faster turret, radar, a coaxial machine gun. ' +
    'A Research Lab unlocks global research: better optics for every tower, AA shells for the cannons and Missile Technology — the long-range Missile Tower hits both ground and air. ' +
    'Hint: hold the line first, then the lab; missile towers behind the cannons.',
    ['Оборона 4. Последний рубеж', 'Улучшения, лаборатория и ракетные башни против всего.',
      'Всё и сразу: пехота, броня и авиация по трём дорогам. Выберите башню, чтобы купить улучшения только для неё — быстрый поворот, радар, спаренный пулемёт. ' +
      'Лаборатория открывает глобальные исследования: оптика для всех башен, зенитные снаряды для пушек и ракетные технологии — дальнобойная ракетная башня бьёт и по земле, и по воздуху. ' +
      'Подсказка: сначала удержите рубеж, потом лаборатория; ракетные башни — за пушками.'],
    ['Оборона 4. Останній рубіж', 'Покращення, лабораторія й ракетні вежі проти всього.',
      'Усе й одразу: піхота, броня й авіація трьома дорогами. Виберіть вежу, щоб купити покращення лише для неї — швидший поворот, радар, спарений кулемет. ' +
      'Лабораторія відкриває глобальні дослідження: оптика для всіх веж, зенітні снаряди для гармат і ракетні технології — далекобійна ракетна вежа б\'є і по землі, і по повітрю. ' +
      'Підказка: спершу втримайте рубіж, потім лабораторія; ракетні вежі — за гарматами.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower', 'missile_tower'], units: ['infantry', 'apc', 'tank', 'buggy', 'attack_plane', 'bomber'],
    buildings: ['hq', 'lab'],
    upgrades: ['up_turret_motor', 'up_radar', 'up_coax_mg', 'research_missiles', 'research_better_optics', 'research_aa_shells'] },
  { ...noLaunch, ...wavePlanes, hq: { hp: 1800 } }),
  rules: rules(DEFENSE, { startMoney: { player: 600, enemy: 0 }, income: { player: 5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN, NORTH, SOUTH], river: 27, forests: [[14, 16, 2], [33, 17, 1]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_south', 'e_air'), pz: 21, ez: 30,
    structures: [P_HQ, E_HQ, { defId: 'mg_nest', side: 'player', x: 17, y: 10 }, { defId: 'cannon_tower', side: 'player', x: 19, y: 7 }] }),
  waves: [
    wave(20, 'e_main', ['infantry', 10, 1], ['apc', 1, 2]),
    wave(55, 'e_south', ['buggy', 3, 2], ['apc', 2, 2]),
    wave(95, 'e_north', ['tank', 2, 4], ['infantry', 10, 0.8]),
    wave(130, 'e_air', ['attack_plane', 2, 3]),
    wave(165, 'e_main', ['apc', 3, 2], ['infantry', 16, 0.6]),
    wave(205, 'e_south', ['tank', 3, 3], ['buggy', 3, 1.5]),
    wave(240, 'e_air', ['bomber', 2, 3], ['attack_plane', 2, 3]),
    wave(280, 'e_north', ['tank', 4, 3], ['apc', 3, 2], ['infantry', 16, 0.5]),
  ],
});

// ================================================================ Assault (player: units, enemy: structures)

/** Assault: the enemy's towers are field fortifications, not the thick defence towers of the defense series
 *  (the player has only units; a 1300-hp cannon tower out-trades a 300-money tank many times over). */
const fieldWorks = { mg_nest: { hp: 350 }, cannon_tower: { hp: 550 }, flak_tower: { hp: 400 } };
/** Assault: small bounties — the fortress must not rebuild itself from the troops it kills. */
const lowBounty = { infantry: { bounty: 2 }, apc: { bounty: 8 }, tank: { bounty: 20 }, buggy: { bounty: 6 }, attack_plane: { bounty: 30 }, bomber: { bounty: 40 } };
/** Merges per-def patches (later ones win field by field). */
const patch = (...ps) => { const out = {}; for (const p of ps) for (const [k, v] of Object.entries(p)) out[k] = { ...out[k], ...v }; return out; };

const ASSAULT_TIP_EN = 'Simple mode: you only send troops — nothing to build, ammo never runs out. Units march down the road to the enemy HQ and fight whatever they meet. ';
const ASSAULT_TIP_RU = 'Простой режим: вы только отправляете войска — строить нечего, патроны бесконечны. Юниты идут по дороге к вражескому штабу и бьют всё, что встретят. ';
const ASSAULT_TIP_UK = 'Простий режим: ви лише відправляєте війська — будувати нічого, набої нескінченні. Юніти йдуть дорогою до ворожого штабу й б\'ють усе, що зустрінуть. ';

LEVELS.push({
  slug: '05-assault-breach',
  meta: meta('Assault 1. Breach', 'Infantry and APCs against a line of machine-gun nests.',
    ASSAULT_TIP_EN + 'The enemy sits behind MG nests and keeps sending infantry at your HQ — destroy its HQ to win. ' +
    'Hint: MG nests mow down infantry but APC autocannons crack them; send APCs with infantry behind, in groups, not one by one.',
    ['Штурм 1. Прорыв', 'Пехота и БТР против линии пулемётных гнёзд.',
      ASSAULT_TIP_RU + 'Враг засел за пулемётными гнёздами и шлёт пехоту на ваш штаб — уничтожьте его штаб, чтобы победить. ' +
      'Подсказка: гнёзда косят пехоту, а автопушки БТР их ломают; отправляйте БТР с пехотой позади, группами, а не по одному.'],
    ['Штурм 1. Прорив', 'Піхота й БТР проти лінії кулеметних гнізд.',
      ASSAULT_TIP_UK + 'Ворог засів за кулеметними гніздами й шле піхоту на ваш штаб — знищіть його штаб, щоб перемогти. ' +
      'Підказка: гнізда косять піхоту, а автогармати БТР їх ламають; відправляйте БТР із піхотою позаду, групами, а не поодинці.']),
  defs: subset({ towers: ['mg_nest'], units: ['infantry', 'apc'], buildings: ['hq'], upgrades: [] },
    patch(noLaunch, fieldWorks, lowBounty, { hq: { hp: 1000 } })),
  rules: rules(ASSAULT, { winOnWavesCleared: false, repair: FIELD_REPAIR, startMoney: { player: 400, enemy: 0 }, income: { player: 5, enemy: 0 } }),
  map: makeMap({ roads: [MAIN], forests: [[12, 4, 2], [30, 15, 2]], rocks: [[18, 15, 1]], spawns: sp('p_main', 'e_main'),
    structures: [P_HQ, E_HQ, { defId: 'mg_nest', side: 'enemy', x: 24, y: 10 }, { defId: 'mg_nest', side: 'enemy', x: 29, y: 8 },
      { defId: 'mg_nest', side: 'enemy', x: 34, y: 10 }] }),
  waves: [
    // light waves keep the pressure on; the last ones crush an HQ nobody defends
    wave(40, 'e_main', ['infantry', 4, 1.5]),
    wave(110, 'e_main', ['infantry', 6, 1.2]),
    wave(180, 'e_main', ['infantry', 8, 1]),
    wave(250, 'e_main', ['infantry', 10, 1], ['apc', 1, 1]),
    wave(320, 'e_main', ['apc', 3, 2], ['infantry', 12, 0.8]),
    wave(390, 'e_main', ['apc', 5, 2], ['infantry', 20, 0.5]),
    wave(460, 'e_main', ['apc', 8, 1.5], ['infantry', 30, 0.4]),
  ],
});

LEVELS.push({
  slug: '06-assault-armor',
  meta: meta('Assault 2. Armored Fist', 'Tanks against cannon towers; the enemy builds more.',
    ASSAULT_TIP_EN + 'Cannon towers guard the enemy HQ, and its commander builds new towers with its income — strike before the line grows. ' +
    'Tanks dig in at the first structure they meet and take a long time to kill. Hint: two tanks with an APC and infantry as a screen, then keep the pressure on.',
    ['Штурм 2. Бронированный кулак', 'Танки против пушечных башен; враг строит новые.',
      ASSAULT_TIP_RU + 'Вражеский штаб прикрывают пушечные башни, а командир строит новые на свой доход — бейте, пока рубеж не вырос. ' +
      'Танки окапываются у первого встреченного строения, убить их долго. Подсказка: два танка с БТР и пехотным прикрытием, дальше — не давайте передышки.'],
    ['Штурм 2. Бронований кулак', 'Танки проти гарматних веж; ворог будує нові.',
      ASSAULT_TIP_UK + 'Ворожий штаб прикривають гарматні вежі, а командир будує нові за свій дохід — бийте, доки рубіж не виріс. ' +
      'Танки окопуються біля першої зустрінутої споруди, знищити їх довго. Підказка: два танки з БТР і піхотним прикриттям, далі — не давайте перепочинку.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank'], buildings: ['hq'], upgrades: [] },
    patch(noLaunch, fieldWorks, lowBounty, { hq: { hp: 1100 } })),
  rules: rules(ASSAULT, { winOnWavesCleared: false, repair: FIELD_REPAIR, startMoney: { player: 800, enemy: 0 }, income: { player: 8, enemy: 1 } }),
  map: makeMap({ roads: [MAIN, NORTH], forests: [[14, 15, 2], [33, 13, 2]], rocks: [[18, 2, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ, { defId: 'mg_nest', side: 'enemy', x: 27, y: 10 }, { defId: 'cannon_tower', side: 'enemy', x: 30, y: 8 },
      { defId: 'mg_nest', side: 'enemy', x: 33, y: 10 }, { defId: 'cannon_tower', side: 'enemy', x: 34, y: 8 }] }),
  waves: [
    wave(40, 'e_main', ['infantry', 4, 1.5]),
    wave(110, 'e_north', ['apc', 1, 1], ['infantry', 4, 1]),
    wave(180, 'e_main', ['apc', 1, 1], ['infantry', 8, 1]),
    wave(250, 'e_north', ['tank', 1, 1], ['infantry', 8, 1]),
    wave(330, 'e_main', ['tank', 2, 3], ['apc', 2, 2], ['infantry', 10, 0.8]),
    wave(410, 'e_north', ['tank', 4, 3], ['apc', 4, 2], ['infantry', 20, 0.5]),
    wave(480, 'e_main', ['tank', 6, 2], ['apc', 6, 2], ['infantry', 30, 0.4]),
  ],
  ai: { enemy: 'scripted', thinkInterval: 10, personality: 'A stubborn fortress commander who believes no wall of his can fall.' },
});

LEVELS.push({
  slug: '07-assault-two-fronts',
  meta: meta('Assault 3. Two Fronts', 'Unit orders, raiders and camouflage against a fortress on two roads.',
    ASSAULT_TIP_EN + 'The fortress covers two roads. Select your troops to give orders: keep a column at the speed of its slowest member, dig in, ' +
    'or set an ambush that holds fire until the enemies you choose come close. Research Camouflage and ambushers stay hidden until they shoot. ' +
    'Buggies drive cross-country and outrun anything. Hint: an ambush on the road stops the enemy waves cheaply; the big column goes for the HQ.',
    ['Штурм 3. Два фронта', 'Приказы, рейдеры и маскировка против крепости на двух дорогах.',
      ASSAULT_TIP_RU + 'Крепость прикрывает две дороги. Выделите войска, чтобы отдать приказ: держать колонну на скорости самого медленного, окопаться ' +
      'или устроить засаду, которая молчит, пока не подойдут выбранные враги. Исследуйте маскировку — засада невидима, пока не выстрелит. ' +
      'Багги едут напрямик и обгоняют всех. Подсказка: засада на дороге дёшево останавливает волны врага, а большая колонна идёт на штаб.'],
    ['Штурм 3. Два фронти', 'Накази, рейдери й маскування проти фортеці на двох дорогах.',
      ASSAULT_TIP_UK + 'Фортеця прикриває дві дороги. Виділіть війська, щоб віддати наказ: тримати колону на швидкості найповільнішого, окопатися ' +
      'або влаштувати засідку, яка мовчить, доки не підійдуть обрані вороги. Дослідіть маскування — засідка невидима, доки не вистрелить. ' +
      'Баггі їдуть навпростець і обганяють усіх. Підказка: засідка на дорозі дешево зупиняє хвилі ворога, а велика колона йде на штаб.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower'], units: ['infantry', 'apc', 'tank', 'buggy'], buildings: ['hq'], upgrades: ['research_camouflage'] },
    patch(noLaunch, fieldWorks, lowBounty, { hq: { hp: 1200 } })),
  rules: rules(ASSAULT, { winOnWavesCleared: false, repair: FIELD_REPAIR, startMoney: { player: 1000, enemy: 0 }, income: { player: 10, enemy: 1.5 } }),
  map: makeMap({ roads: [MAIN, NORTH], forests: [[16, 6, 2], [21, 12, 2], [33, 13, 2]], rocks: [[13, 15, 1]], spawns: sp('p_main', 'e_main', 'e_north'),
    structures: [P_HQ, E_HQ, { defId: 'mg_nest', side: 'enemy', x: 27, y: 10 }, { defId: 'cannon_tower', side: 'enemy', x: 29, y: 8 },
      { defId: 'mg_nest', side: 'enemy', x: 28, y: 5 }, { defId: 'cannon_tower', side: 'enemy', x: 33, y: 10 }, { defId: 'mg_nest', side: 'enemy', x: 33, y: 4 }] }),
  waves: [
    wave(40, 'e_main', ['infantry', 5, 1.2]),
    wave(100, 'e_north', ['apc', 1, 1], ['infantry', 5, 1]),
    wave(160, 'e_main', ['buggy', 2, 2], ['infantry', 8, 1]),
    wave(220, 'e_north', ['tank', 1, 1], ['apc', 2, 2]),
    wave(290, 'e_main', ['tank', 2, 3], ['infantry', 12, 0.8]),
    wave(360, 'e_north', ['tank', 3, 3], ['apc', 3, 2], ['infantry', 14, 0.6]),
    wave(430, 'e_main', ['tank', 5, 2], ['apc', 5, 2], ['infantry', 24, 0.4]),
    wave(500, 'e_north', ['tank', 7, 2], ['apc', 6, 2], ['infantry', 30, 0.4]),
  ],
  ai: { enemy: 'scripted', thinkInterval: 10, personality: 'A cautious engineer-general who taunts about his walls.' },
});

LEVELS.push({
  slug: '08-assault-air',
  meta: meta('Assault 4. Air Strike', 'Aircraft from your airfield against a fortress with flak.',
    ASSAULT_TIP_EN + 'You have an airfield: Attack Planes and Bombers fly straight to the target, ignoring roads and towers that cannot shoot up, ' +
    'and return to the airfield to repair. The enemy has flak and builds more once it sees your planes. ' +
    'Hint: ground columns draw the fire of the cannons, planes kill the flak and the HQ; research Better Optics when rich.',
    ['Штурм 4. Удар с воздуха', 'Авиация с вашего аэродрома против крепости с зенитками.',
      ASSAULT_TIP_RU + 'У вас есть аэродром: штурмовики и бомбардировщики летят прямо к цели, не разбирая дорог и не боясь башен, не стреляющих вверх, ' +
      'и возвращаются на аэродром чиниться. У врага есть зенитки, и он строит новые, когда видит ваши самолёты. ' +
      'Подсказка: наземные колонны отвлекают пушки, самолёты выбивают зенитки и штаб; когда богаты — исследуйте оптику.'],
    ['Штурм 4. Удар з повітря', 'Авіація з вашого аеродрому проти фортеці із зенітками.',
      ASSAULT_TIP_UK + 'У вас є аеродром: штурмовики й бомбардувальники летять просто до цілі, не розбираючи доріг і не боячись веж, що не стріляють угору, ' +
      'і повертаються на аеродром лагодитися. Ворог має зенітки й будує нові, коли бачить ваші літаки. ' +
      'Підказка: наземні колони відволікають гармати, літаки вибивають зенітки й штаб; коли багаті — дослідіть оптику.']),
  defs: subset({ towers: ['mg_nest', 'cannon_tower', 'flak_tower'], units: ['infantry', 'apc', 'tank', 'attack_plane', 'bomber'],
    buildings: ['hq', 'airfield'], upgrades: ['research_better_optics'] },
  patch(noLaunch, fieldWorks, lowBounty, { attack_plane: { locked: false }, bomber: { locked: false }, hq: { hp: 1400 } })),
  rules: rules(ASSAULT, { winOnWavesCleared: false, repair: FIELD_REPAIR, startMoney: { player: 1200, enemy: 100 }, income: { player: 10, enemy: 2 },
    retreat: { enabled: true, resumeFraction: 0.9, maxWait: 30, baseRepairRate: 0.03 } }),
  map: makeMap({ roads: [MAIN, NORTH, SOUTH], river: 27, forests: [[14, 16, 2], [33, 17, 1]], rocks: [[18, 2, 1]],
    spawns: sp('p_main', 'e_main', 'e_north', 'e_south'), pz: 21, ez: 30,
    structures: [P_HQ, E_HQ, { defId: 'airfield', side: 'player', x: 2, y: 13 },
      { defId: 'cannon_tower', side: 'enemy', x: 31, y: 10 }, { defId: 'mg_nest', side: 'enemy', x: 31, y: 8 },
      { defId: 'cannon_tower', side: 'enemy', x: 33, y: 14 }, { defId: 'mg_nest', side: 'enemy', x: 34, y: 7 },
      { defId: 'flak_tower', side: 'enemy', x: 35, y: 2 }, { defId: 'mg_nest', side: 'enemy', x: 37, y: 15 }] }),
  waves: [
    wave(40, 'e_main', ['infantry', 6, 1.2]),
    wave(100, 'e_north', ['apc', 2, 2], ['infantry', 4, 1]),
    wave(160, 'e_south', ['tank', 1, 1], ['infantry', 8, 1]),
    wave(230, 'e_main', ['apc', 2, 2], ['infantry', 8, 0.8]),
    wave(300, 'e_north', ['tank', 2, 3], ['infantry', 10, 0.7]),
    wave(370, 'e_south', ['tank', 3, 3], ['apc', 3, 2], ['infantry', 16, 0.5]),
    wave(440, 'e_main', ['tank', 5, 2], ['apc', 5, 2], ['infantry', 24, 0.4]),
    wave(510, 'e_north', ['tank', 7, 2], ['apc', 6, 2], ['infantry', 30, 0.4]),
  ],
  ai: { enemy: 'scripted', thinkInterval: 10, personality: 'A sharp-tongued air-defence colonel.' },
});

writeLevels(OUT, LEVELS);

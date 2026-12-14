# Tower Defense RTS — архитектура

Tower defense с элементами RTS: враги идут по дорогам и напрямик, башни прокачиваются,
боезапас конечный и подвозится грузовиками с заводов, игрок тоже может пускать юнитов.
Весь мир (карта + юниты + оружие + апгрейды + волны) — один JSON, редактируется во
встроенном редакторе и экспортируется/импортируется.

## Стек
- **TypeScript**, Node 26 (через nvm: `source ~/.nvm/nvm.sh`), ESM.
- **Vite** — dev-сервер и сборка веба; **Vitest** — тесты; **zod** — схема и валидация мира.
- Рендер — **Canvas 2D**, графика примитивами (без ассетов). UI — обычный DOM поверх канваса, без фреймворков.
- **Electron** — тонкая обёртка над собранным `dist/` (последняя фаза).

## Ключевые принципы
1. **Ядро симуляции (`src/core`) не знает про DOM.** Чистый TS, гоняется в Node/тестах.
2. **Детерминизм.** Фиксированный тик (`rules.tickRate`, по умолчанию 20/с), seeded RNG
   (`core/rng.ts`, состояние в `GameState.rngState`), никаких `Math.random`/`Date.now` в core.
   Итерация по сущностям — в порядке возрастания id.
3. **Всё через данные.** Никаких захардкоженных юнитов/оружия в коде — только `World` JSON.
4. **UI → sim только командами** (`Command`), **sim → UI только состоянием + событиями** (`GameEvent`).
5. **Симметрия сторон.** `player` и `enemy` подчиняются одним правилам: союзные юниты,
   грузовики, заводы, башни есть у обеих сторон. Отличается только кто отдаёт команды
   (игрок через UI, враг — через волны из JSON).

## Контракты (написаны, менять только через архитектора)
- `src/core/schema.ts` — zod-схема `World` (формат файла мира). Типы `World`, `UnitDef`, ...
- `src/core/types.ts` — runtime: `GameState`, `Entity`, `Projectile`, `Command`, `GameEvent`, `Grid`, `SimContext`, `DefIndex`.
- `src/core/rng.ts` — детерминированный RNG.

## Модули

```
src/
  core/                     чистая симуляция
    schema.ts  types.ts  rng.ts          (контракты)
    defs.ts         buildDefIndex(world): DefIndex
    validate.ts     validateWorld(json): {ok, world?, errors[]}  — zod + перекрёстные ссылки
    grid.ts         карта, занятость тайлов, проверки постройки
    pathfinding.ts  A* для road/ground, flow fields, air = прямая
    spatial.ts      пространственный хеш для поиска целей
    stats.ts        эффективные статы с учётом апгрейдов
    combat.ts       обнаружение, выбор цели, поворот турели, выстрел, снаряды, урон
    movement.ts     движение юнитов и поведения (assault/entrench/raider)
    logistics.ts    производство патронов, грузовики, доставка
    danger.ts       опасные места для грузовиков: память (GameState.danger) + видимые угрозы
    economy.ts      доход, исследования, команды build/sell/upgrade/spawn/setRally/releaseSquad
    sustain.ts      топливо (крушения), отступление, перевооружение на базе, уход с карты (фаза 8a)
    waves.ts        спавн волн
    sim.ts          class Simulation — оркестратор
  content/
    default-world.json      демо-мир
  render/
    renderer.ts     отрисовка GameState на canvas, камера (pan/zoom)
    effects.ts      визуальные эффекты по GameEvent (трассеры, взрывы)
  ui/
    game.ts         игровой цикл (fixed step + interpolation), input → Command
    hud.ts          деньги, меню постройки, панель выделенной сущности, исследования
  editor/
    editor.ts       оболочка: верхняя панель, вкладки Map | Definitions | Waves & rules, панель валидации
    store.ts        EditorStore — общее состояние редактора (сырой WorldInput), undo/redo, focus-канал
    map-editor.ts   кисти террейна, спавны, структуры, зоны постройки
    defs-editor.ts  вкладки Definitions и Waves & rules (списки, формы, таймлайн волн)
    form.ts         генерация форм по JSON Schema (без знания конкретных полей)
    json-schema.ts  z.toJSONSchema(WorldSchema) + чистые хелперы: schemaAt, getAt/setAt, fmtPath/parsePath, blank
    refs.ts         id-ссылки: правила из метаданных Ref(...) схемы, поиск использований, rename, uniqueId
    io.ts           экспорт/импорт JSON (файл + буфер обмена), localStorage
  main.ts           роутинг: меню → игра / редактор
electron/
  main.cjs          окно, грузит dist/index.html
tests/              vitest
```

### API модулей ядра (сигнатуры — обязательны)

```ts
// defs.ts
export function buildDefIndex(world: World): DefIndex;
export function footprint(defs: DefIndex, defId: string): {w,h} | null;   // башни всегда 1x1

// validate.ts
export interface ValidationResult { ok: boolean; world?: World; errors: string[] }
export function validateWorld(json: unknown): ValidationResult;   // zod + все id-ссылки существуют, rows соответствуют width/height, chars известны

// grid.ts
export function createGrid(world: World, defs: DefIndex): Grid;
export function inBounds(grid: Grid, x: number, y: number): boolean;
export function terrainAt(grid: Grid, defs: DefIndex, x: number, y: number): TerrainTypeDef;   // целые тайлы
export function isRoad(grid, defs, x, y): boolean;
export function groundCost(grid, defs, x, y): number | null;   // null = непроходимо (террейн или занято структурой)
export function canPlace(grid, defs, world, side: Side, x, y, w, h): boolean;  // в пределах, buildable, не дорога, свободно, в buildZone стороны
export function occupy(grid, entityId, x, y, w, h): void;       // version++
export function release(grid, entityId): void;                  // version++

// pathfinding.ts
export function findPath(grid, defs, mode: PathMode, from: Vec2, to: Vec2): Vec2[] | null;   // 12a: mode = mobility | air | легаси road/ground
//   foot/wheeled/tracked: A* по времени (terrain.ts tileCost × длина шага), 8-связность без срезания углов
//   road (легаси, rules.offRoad=false): A* только по isRoad тайлам; старт/финиш притягиваются к ближайшему дорожному тайлу
//   ground (легаси): A* с весами groundCost, 8-связность без срезания углов
//   air:    [to]
//   Возвращает центры тайлов (x+0.5, y+0.5), последний = to. Кэш по (mode, from-tile, to-tile, grid.version).
export function nearestRoadTile(grid, defs, p: Vec2): Vec2 | null;

// spatial.ts
export class SpatialHash { constructor(cellSize: number); clear(); insert(e: Entity); queryRadius(x, y, r): Entity[]; }

// stats.ts — эффективные значения с учётом глобальных (sides[side].researched) и локальных (entity.upgrades) апгрейдов
export function entityStat(ctx: SimContext, e: Entity, stat: StatName): number;
export function weaponStat(ctx: SimContext, e: Entity, weaponId: string, stat: StatName): number;
export function entityWeapons(ctx: SimContext, e: Entity): string[];         // def.weapons + addWeapon
export function weaponTargets(ctx, e, weaponId): Layer[];                    // def.targets + addTargetLayer
export function weaponAmmoTypes(ctx, e, weaponId): string[];                 // def.ammoTypes + addAmmoType
export function isUnlocked(ctx, side, defId): boolean;
export function getDef(ctx, e): TowerDef | UnitDef | BuildingDef;

// combat.ts
export function updateCombat(ctx: SimContext, spatial: SpatialHash): void;   // все сущности с оружием
export function updateProjectiles(ctx: SimContext, spatial: SpatialHash): void;
export function applyDamage(ctx, target: Entity, amount: number, sourceSide: Side, sourceId?: EntityId): void; // учитывает entrench, bounty, destroyed, метки опасности

// movement.ts
export function updateUnits(ctx: SimContext, spatial: SpatialHash): void;    // кроме behavior='supply' (их двигает logistics через moveAlongPath)
export function moveAlongPath(ctx, e: Entity, speed: number): boolean;       // true = дошёл

// logistics.ts
export function updateLogistics(ctx: SimContext): void;

// economy.ts
export function applyCommand(ctx: SimContext, cmd: Command): void;           // валидирует, при отказе — событие commandRejected
export function updateEconomy(ctx: SimContext): void;                         // доход, исследования, стройка
export function spawnUnit(ctx, side, unitId, at: Vec2): Entity;
export function placeStructure(ctx, side, defId, x, y, instant: boolean): Entity;
export function removeEntity(ctx, id): void;                                 // освобождает grid, чистит ссылки

// waves.ts
export function updateWaves(ctx: SimContext): void;

// sim.ts
export class Simulation {
  constructor(world: World, seed?: number);
  readonly world: World; readonly defs: DefIndex; readonly grid: Grid;
  state: GameState;
  enqueue(cmd: Command): void;
  step(): GameEvent[];                 // один тик: commands → economy → construction → waves → logistics → sustain → units → combat → projectiles → cleanup → outcome
  run(seconds: number): GameEvent[];   // для тестов
}
```

### Редактор (`src/editor`)

Формы целиком строятся по схеме: новое поле в `schema.ts` появляется в редакторе без правок
редактора. Метаданные схемы, которые читает редактор (семантику не меняют):
- `.describe('...')` — подсказка (tooltip) у поля формы; единицы измерения пишем в тексте (tiles, s, deg/s, 0..1).
- **`Ref(target)`** — поле является id другой сущности (`Id.meta({ ref })`, в JSON Schema это ключ `ref`).
  `target`: `armorClasses | ammoTypes | weapons | towers | units | buildings | structures` (tower|building)
  `| anyDef` (tower|unit|building) `| upgrades | spawns`. Ключи record'ов помечаются так же
  (`z.record(z.string().meta({ ref: 'armorClasses' }), …)` у `vsArmor`).
  **Каждое новое поле-ссылка на id обязано использовать `Ref(...)`** — иначе не будет выпадающего
  списка, поиска использований и переименования; тест `tests/editor-refs.test.ts` падает на
  Id-поле без `Ref` (кроме собственного `id` элемента). Контекстные уточнения — в коде `refs.ts`
  (`REF_OVERRIDES`: `upgrades[].appliesTo.ids[]` сужается по `appliesTo.kind`).
- `validate.ts` проверяет ссылки своим кодом (core не зависит от editor); согласованность с
  метаданными проверяет тест: битый id в любом месте, известном `refs.ts`, даёт ошибку validateWorld по тому же пути.

```ts
// store.ts — единственный канал изменений мира из UI редактора
class EditorStore {
  readonly world: WorldInput;                       // сырой JSON (может быть невалиден)
  update(origin: string, mutator: (w) => void, coalesceKey?: string): void;
  endCoalesce(key?: string): void;                  // закрыть шаг undo (blur поля, конец мазка кисти); с key — только если он открыт
  replace(world: WorldInput, origin?: string): void; // импорт/загрузка, сбрасывает историю
  undo(): void; redo(): void;
  readonly canUndo: boolean; readonly canRedo: boolean;
  validate(): ValidationResult;
  subscribe(fn: (world, origin) => void): () => void;
  focus(path: string): void;                        // «покажи это место»: путь в формате ошибок validateWorld (`a.b[2].c`)
  onFocus(fn: (path: string) => void): () => void;  // оболочка переключает вкладку, панели выделяют/скроллят
}
```
Клик по ошибке в панели валидации → `store.focus(path)`: `map.*` → вкладка Map (структура/спавн/зона
выделяется, камера центрируется), `waves|meta|rules` → Waves & rules, остальное → Definitions
(выбирается коллекция и элемент, поле подсвечивается). Смена `terrainTypes[i].char` в форме
переписывает `map.rows` тем же шагом undo; символ, занятый другим типом террейна, отклоняется.

## Игровые правила (формулы)

- **Координаты**: тайлы, float; центр тайла (x+0.5, y+0.5). Угол 0° = +x, 90° = +y.
- **Дистанции**: здания — прямоугольник футпринта, башни и юниты — точка-центр; дальность/обнаружение меряются
  от края до края (ближайшие точки).
- **Сохранения**: всё состояние систем — в `GameState`/`Entity` (никаких module-level WeakMap/кэшей, влияющих на логику).
  Память опасности логистики — `GameState.danger` (`{player, enemy}: {x, y, until}[]`), таймер окопавшегося — `Entity.entrenchIdle`.
- **Обнаружение**: наблюдатель видит цель, если `dist <= detectionRange` и `target.stealth <= detectionAccuracy`.
  Цель может быть атакована оружием, только если её видит сам стрелок (общего зрения стороны пока нет).
- **Выбор цели** (на каждое оружие): видимые, в `[minRange, range]`, слой в `weaponTargets`.
  Приоритет: текущая цель, если валидна → иначе минимальный угол поворота турели, при равенстве — ближайшая.
- **Турель** поворачивается к цели со скоростью `turnRate`; стреляет, если `|разница| <= fireArc` и `cooldown <= 0`.
- **Боезапас**: при выстреле тратится `ammoPerShot` патронов первого доступного типа из `weaponAmmoTypes`
  (предпочитая тип с макс. `vsArmor[target.armorClass]`). Нет патронов → не стреляет, событие `outOfAmmo` (раз на опустошение).
  `infiniteAmmo` (def или `rules.infiniteAmmo`) — не тратит, все типы «в наличии»: выбирается тип с макс. `vsArmor` (равенство — порядок списка).
- **Попадание**: `hit = rng() < clamp(accuracy * (0.5 + 0.5*detectionAccuracy) - target.evasion, 0.05, 0.98)`.
  Промах — снаряд летит в точку со смещением 0.5–1.5 тайла.
- **Урон**: `ammo.damage * (ammo.vsArmor[armorClass] ?? 1) * damageMul`; entrenched — ×`entrenchedDamageTaken`.
  Сплэш: всем врагам в `splashRadius` (по тому же слою) с линейным спадом до 0 на краю.
  Hitscan (`projectileSpeed=0`) — в тот же тик; иначе снаряд летит, урон в момент прилёта.
- **Одновременность** (11f): в проходе боя все стреляют по состоянию начала прохода — попадания hitscan (урон, убийства,
  награда) и раскрытие засадников применяются в конце прохода, убитый в этот тик тоже стреляет в этот тик. Пачка попаданий
  (hitscan прохода, долетевшие за тик снаряды): сначала весь урон, потом смерти (0 hp — уже не цель).
  Движение юнитов тоже одновременно: решения (бой / окоп / погоня / шаг) — по позициям начала прохода, новые позиции применяются после.
- **Движение**: юнит идёт к HQ противника по `findPath` своего типа движения. Если в радиусе
  оружия есть цель — `assault` останавливается и стреляет (air не останавливается, кружит/пролетает).
  `entrench` — при бое со структурой переходит в `entrenched` (стоит, урон ×`entrenchedDamageTaken`). Выкапывается
  (обратно в `moving` к своей цели), если `entrenchReleaseTime` с (UnitDef, по умолчанию 6) подряд: нет валидной цели
  ни для одного оружия, **или** все оружия без патронов и ни один свой грузовик не назначен на него (`deliverToId`).
  Счётчик — `entity.entrenchIdle`. У следующей структуры окапывается снова. Сухой юнит не окапывается (цель
  «вступаемая» только с патронами) — идёт к цели, пока не подвезут.
  `raider` — цели-приоритеты: грузовики, заводы, депо.
  Путь перестраивается при изменении `grid.version`.
- **Логистика**: завод производит `productionRate` патр/с типа `producing` в свой склад (`storage`), списывая `ammo.cost`
  с денег стороны. Держит `truckCount` грузовиков (`truckUnit`), погибшие пересоздаёт за `truckRebuildTime`.
  Свободный грузовик берёт башню/юнита своей стороны с `ammo <= resupplyThreshold * ammoCapacity` и свободным местом
  (`ammoCapacity > 0`; свежепостроенная башня с ровно 50% запроса — уже потребитель)
  (ближайшую, без уже назначенного грузовика), грузится на заводе (до `cargo`), едет своим типом движения
  (`road` — до ближайшей к цели дорожной точки; `air` — напрямую) и разгружается, если до цели ≤ 3 тайлов
  (`SUPPLY_RADIUS`); иначе цель считается недоступной для этого грузовика. Затем возвращается.
  Депо: грузовик может грузиться в ближайшем депо со складом вместо завода; заводы раз в N секунд
  отправляют излишки в депо тем же механизмом. Башни далеко от дорог снабжаются только авиацией — это фича.
  Детали: разгрузка 1.5 с; грузовик уезжает, только набрав ≥25% `cargo` (или всё свободное место цели);
  излишки завода (>75%) везутся в депо (<50%) с низшим приоритетом; к движущимся потребителям — перепрокладка раз в 1 с;
  грузовики проданного/уничтоженного завода — «сироты»: довозят что везут, грузятся в депо, домой не возвращаются.
  Тип патронов — те, что принимает оружие цели. Нет завода — нет подвоза: башни стреляют пока есть запас.
  Стартовый боезапас (структуры: построенные 50%, расставленные на карте 100%; юниты 100%) делится поровну между
  различными *первыми* типами патронов оружий сущности (`initialAmmo` в economy.ts); остальные типы — только подвозом.
- **Безопасность логистики** (`rules.logistics`, `danger.ts`):
  - `maxServiceDistance` (тайлы, по умолчанию 25; 0 = без лимита): road/ground-грузовик обслуживает потребителя, только
    если длина пути от источника (свой завод грузовика или любое своё достроенное депо) до точки обслуживания ≤ лимита.
    Юниты в пределах своих `buildZones` обслуживаются без лимита; юниты вне зон — только в лимите (враг не возит
    патроны своим БТР в базу игрока). **Авиа-снабжение лимит игнорирует** (ради него и строят вертолёты), опасность — нет.
  - Память опасности: если по грузовику стороны попал не-воздушный стрелок (наземный юнит/структура; `sourceId`
    снаряда) и HP после попадания ≤ `dangerHpFraction` (0.5) от макс. (или он уничтожен), сторона запоминает точку
    на `dangerMemory` с (45; 0 = выкл), радиус `dangerRadius` (3). Метки ближе 1 тайла сливаются (продлевается `until`),
    не больше 64 на сторону, просроченные удаляются в начале `updateLogistics`. Авиация меток не оставляет — она улетает.
  - Видимые угрозы (`avoidVisibleThreats`, вкл): вражеские достроенные башни с оружием и окопавшиеся юниты, которых
    сейчас видит любая своя сущность (`detectionRange`/`stealth`), опасны в радиусе макс. дальности их оружия (+ полудиагональ
    футпринта для зданий) для слоёв, по которым это оружие бьёт. Считаются раз в тик на сторону, не хранятся.
  - Маршрут (от грузовика по точкам пути, шаг 0.5 тайла) через опасность = потребитель недоступен: грузовик берёт
    следующего или ждёт дома (перепроверка каждые `DISPATCH_INTERVAL`). То же для пути к депо загрузки и для пуша в депо.
    Едущий (delivering/loading) грузовик, у которого опасность появилась на оставшемся пути (в т.ч. его самого подбили),
    разворачивается домой. Дорогу домой опасность не блокирует.
- **Экономика**: доход `income`/с, `bounty` за убийство, постройка/апгрейд/исследование/спавн стоят `cost`.
  Строить можно только в `buildZones` своей стороны. Продажа — `sellRefund`.
- **Победа/поражение**: HQ стороны уничтожен → она проиграла (оба HQ в один тик — решает монета тика, 11f). Опционально победа, когда все волны
  отыграны и вражеских юнитов не осталось.

## Порядок работ

| Фаза | Задача | Исполнитель |
|---|---|---|
| 0 | Каркас, контракты, этот документ | архитектор |
| 1a | `defs.ts`, `validate.ts`, `grid.ts`, `pathfinding.ts`, `spatial.ts` + тесты | воркер A |
| 1b | `content/default-world.json` (демо-мир) | локальная модель → проверка |
| 1c | `render/`, `ui/game.ts`, `ui/hud.ts`, `main.ts`, `index.html` против контрактов | воркер D |
| 2 | `stats.ts`, `combat.ts`, `movement.ts`, `economy.ts`, `waves.ts`, `sim.ts` + тесты | воркер B (после 1a) |
| 3 | `logistics.ts` + тесты, интеграция | воркер C |
| 4 | Редактор: карта, формы по схеме, импорт/экспорт | воркеры E, F |
| 5 | Electron-обёртка, сборка | воркер / локальная модель |
| — | Ревью каждой фазы, интеграционные прогоны | архитектор |

**Правила для воркеров**: не менять `schema.ts`/`types.ts` без согласования (если нужно — опишите в отчёте,
что и зачем); не трогать чужие модули; `npx tsc --noEmit` и `npx vitest run` для своих файлов должны проходить.

## Фаза 6 (согласовано 2026-12-09): стройка через логистику, вражеский ИИ

Всё новое **выключаемо** правилами мира — по умолчанию поведение как раньше.

### 6a. Стройка и ремонт (`rules.construction`)
- `hpStartFraction` (0..1, по умолчанию 0.1): HP строящейся структуры растут линейно с прогрессом от этой доли до max.
- `materials` (bool, выкл): стройматериалы — отдельный `ammoType` (`materialsAmmoType`), завод может их выпускать,
  грузовики возят их тем же механизмом, что и патроны. У башни/здания поле `materials` (int, сколько единиц нужно,
  напр. 300 = 3 грузовика по 100). Стройка идёт, только пока доставлено достаточно: прогресс ограничен
  `доставлено / materials`. Строящаяся структура — потребитель для логистики с приоритетом выше патронов.
- `repair` (bool, вкл при `materials`): повреждённая структура запрашивает материалы; каждая единица чинит
  `repairHpPerMaterial` HP. Без материалов ремонта нет.
- `requireEngineers` (bool, выкл): стройка идёт, только пока рядом (≤1.5 тайла) инженер (`behavior: 'engineer'`).
  Инженеров держат HQ/барраки (`engineerUnit`, `engineerCount`, как грузовики у завода), отправляются к ближайшей
  незавершённой постройке; несколько инженеров ускоряют стройку.

### 6a — решения (реализовано в `construction.ts`, `logistics.ts`, `waves.ts`)
- Порядок тика: команды → экономика → **стройка** (`updateConstruction`) → волны → логистика → …
- **HP**: старт `hpStartFraction × maxHp`; за тик `+= Δпрогресса × (1 − hpStartFraction) × maxHp` (приращения,
  полученный при стройке урон не восстанавливается).
- **Материалы**: прогресс ≤ израсходовано / `def.materials`; расход непрерывный, пропорционально прогрессу,
  из `entity.materials`. Запрос логистике: `ceil(оставшаяся доля × materials − запас)`.
- **Приоритет логистики**: материалы на стройку > материалы на ремонт > патроны, затем расстояние.
  Патроны — один грузовик на потребителя; материалы — несколько грузовиков параллельно, пока
  доставлено + в пути < потребности («в пути» выводится из `deliverToId` и груза грузовиков, без нового состояния;
  грузящийся грузовик считается со свободным местом в кузове).
- **Ремонт**: материалы доставляются в `entity.materials`, превращаются в HP со скоростью 100/1.5 ед./с
  (≈ кузов за время разгрузки), `repairHpPerMaterial` HP за единицу; одно событие `repaired` (суммарные HP,
  `entity.repairedHp`), когда запас кончился или HP полные. Инженеры для ремонта не нужны.
- **`constructionStalled`**: раз на простой (`entity.stalled`), повторно — при смене причины, сброс при возобновлении.
  Сначала проверяются инженеры: `engineer` — нет ни одного инженера рядом **и** назначенного (идущий инженер — не простой);
  затем `materials`.
- **Инженеры**: спавнятся только при `requireEngineers`, у достроенных hq/barracks (`engineerUnit`), как грузовики у завода.
  Присутствие: ≤ 1.5 тайла от края footprint, у `road`-инженеров (стоят на ближайшей дороге) ≤ 3. Скорость стройки ×
  число присутствующих (макс. 3). Свободный инженер раз в 0.5 с идёт к ближайшей своей недостройке; без работы стоит на месте.
- **Продажа недостройки**: `cost × sellRefund`, материалы теряются.
- **Волновые постройки**: на первом тике с `time ≥ at` (выводится из номера тика, без состояния), бесплатно, стройка
  не мгновенная, `canPlace` (с зонами); занято → `commandRejected` с синтетической командой `build`.
- **Валидация**: при `materials` нужен `materialsAmmoType`, производимый хотя бы одним заводом; `engineerUnit` —
  юнит с `behavior: 'engineer'`; волна — хотя бы одна группа или постройка; постройки волн в границах карты.

### 6b. Вражеский ИИ (`src/ai/`, вне детерминированного ядра)
- Волны могут содержать `builds: [{defId, x, y}]` — скриптовая постройка врагом (бесплатно, в момент волны).
- `AiController` — интерфейс `think(view: AiView): Promise<AiDecision>`; `AiView` — компактная сводка состояния
  для стороны (деньги, свои/видимые чужие сущности, угрозы на дорогах, доступные defs). `AiDecision = { commands: Command[]; say?: string }`.
  Игровой цикл зовёт `think` раз в `thinkInterval` с, команды попадают в `sim.enqueue` на ближайшем тике.
  Ядро остаётся детерминированным: реплей = лог команд с номерами тиков.
- Реализации: `ScriptedAi` (правила: строит ПВО при авиации игрока, пушки на атакуемых дорогах, тратит деньги на юнитов),
  `LlmAi` (OpenAI-совместимый `/v1/chat/completions`: LM Studio localhost:1234 или любой; ответ — JSON
  `{commands, say}`, валидация, мусор отбрасывается, при ошибке — fallback на ScriptedAi). `say` — колкие сообщения в чат игры.
- В мире: `ai: { enemy: 'none' | 'scripted' | 'llm', thinkInterval, personality }` (personality — флейвор для промпта).
  Эндпоинт/модель/ключ — **не в мире** (мир шарится другу), а в настройках приложения (localStorage). В Electron
  запрос идёт через main-процесс (нет CORS), в браузере — напрямую (в LM Studio включить CORS).
- HUD: панель чата (сообщения ИИ + системные), можно свернуть.

## Фаза 8 (согласовано 2026-12-09): топливо, отступление, авиабазы, режимы игры, аркада, точки сбора

Контракты уже в `schema.ts`/`types.ts` (поля помечены «phase 8»). Новое правило выключено по умолчанию,
кроме `rules.retreat.enabled` (оно чинит «сухие танки стоят у HQ»).

### 8a. Ядро: топливо, отступление, перевооружение, запуск с авиабазы, точки сбора (`core/sustain.ts` + правки)
- **Топливо** (`rules.fuel.enabled`, `rules.fuel.ammoType`): юниты с `def.fuel > 0` получают `entity.fuel = def.fuel` при спавне,
  тратят `fuelUse` за пройденный тайл (по фактическому смещению). Топливо — это `ammoType`, как стройматериалы: завод его
  производит, склады (`storage`) хранят в `ammo`, грузовики возят тем же механизмом. Потребитель топлива: `fuel <= resupplyThreshold × def.fuel`
  (приоритет как у патронов, один грузовик на потребителя; при выборе типа груза — того, чего у потребителя меньше в долях).
  `fuel == 0`: наземный юнит стоит (стрелять может), событие `outOfFuel` один раз; воздушный — уничтожен (`destroyed` с `cause: 'fuel'`, без bounty).
  При выключенном правиле топливо игнорируется полностью (поле `fuel` не заводится).
- **Отступление** (`rules.retreat`, вкл): триггеры юнита (не supply/engineer):
  `retreatAmmo` (не null, не infiniteAmmo, ammoCapacity > 0): сумма патронов ≤ доля × ёмкость (0 = все оружия сухие);
  `retreatFuel` (при fuel): fuel ≤ доля × ёмкость, у авиации также fuel ≤ 1.25 × расход до базы; `retreatHp` (не null): hp ≤ доля × max.
  Событие `retreat {reason}`, `state='retreating'`, `retreatReason`, `rearmAtId`.
- **База** (куда отступать, ближайшая по прямой своя достроенная): авиация — `kind: 'airfield'`; наземные — `factory`/`depot`,
  иначе `hq`. Нет базы → `rearmAtId = null`: идёт к ближайшей своей точке спавна и **уходит с карты** (`departed`, удаляется,
  без bounty). Авиация волн без авиабазы так и делает: отстрелялась → улетела.
- **Перевооружение**: на базе (≤ `SUPPLY_RADIUS` от края футпринта; road-юниты — ближайшая дорожная точка) `state='rearming'`.
  База отдаёт из своего склада (`entity.ammo`) до `rearmRate` единиц/с на юнит (патроны принимаемых типов, топливо) — у HQ склада нет,
  там только подвоз грузовиком (юниты в своих buildZones обслуживаются без лимита дальности) и ремонт `baseRepairRate`.
  Грузовики обслуживают отступивших как обычных потребителей. Возврат в бой (`state='moving'`, событие `rearmed`): патроны и топливо
  ≥ `resumeFraction` ёмкости и hp > retreatHp-порога. Пока стоит — стреляет тем, что есть. `rearmIdle` копит секунды без получения
  чего-либо и без назначенного грузовика; ≥ `maxWait`: есть патроны → в бой, нет → уходит с карты через спавн.
- **Авиабаза как склад**: `kind: 'airfield'` со `storage > 0` получает излишки завода тем же механизмом, что и депо
  (грузиться на авиабазе грузовики не могут).
- **Запуск**: `spawnUnit` для юнита с `requiresBuilding` — только из своей достроенной постройки этого def (`fromId` или первая по id),
  появляется рядом с ней (центр); `spawnId` не нужен. Волны требование игнорируют.
- **Победа по волнам**: вражеские юниты в состояниях `retreating`/`rearming` её не блокируют.
- **Точки сбора** (`rules.squads.enabled`, выкл): `setRally {point|null}`, `releaseSquad`. Пока у стороны есть `rally`,
  юниты из `spawnUnit` (не волны, не supply/engineer) идут к точке (`state='holding'`), стоят и стреляют по тому, что в радиусе;
  если холдящих уже `maxHolding` — сразу в бой. `releaseSquad` — все холдящие в бой. При выключенном правиле команды отклоняются.
- Порядок тика: команды → экономика → стройка → волны → логистика → **sustain** (топливо, триггеры, перевооружение) → юниты → бой → …

### 8a — решения (реализовано в `sustain.ts`, `movement.ts`, `logistics.ts`, `economy.ts`, `sim.ts`, `validate.ts`)
- **API**: `updateSustain(ctx)` (sustain.ts), вызывается после `updateLogistics`. `movement.computePath` экспортирован,
  `logistics.isStore`/`needLists` экспортированы. Всё состояние — в `Entity` (`fuel`, `retreatReason`, `rearmAtId`, `rearmIdle`,
  `path…`) и `SideState.rally`; save/load точный (тест).
- **Топливо**: заводится только боевым юнитам — `supply`/`engineer` топливо не тратят (поле не заводится), иначе логистика
  может встать насмерть. Расход — в `moveAlongPath` (через неё идёт всё движение): ход за тик ограничен `fuel / fuelUse`,
  списывается `пройдено × fuelUse`. `outOfFuel` — в момент перехода в 0 (раз на опустошение; после дозаправки — снова).
  Авиа с пустым баком разбивается в начале sustain следующего тика (кроме `rearming` — она на земле).
- **Топливо в логистике**: потребность `into: 'fuel'` (tier 0, как патроны, `claimed` — один грузовик), доставка в `entity.fuel`
  (не в `ammo`), обрезается по `def.fuel`. Порядок патроны/топливо — меньшая доля первой. Уходящие с карты
  (`retreating` и `rearmAtId === null`) — не потребители.
- **Триггеры**: порядок проверки ammo → fuel → hp (в событие идёт первый). `retreatAmmo = 0` — ни одно оружие не может выстрелить
  (`weaponHasAmmo`, учитывает `ammoPerShot`); юниты без оружия, `infiniteAmmo` или с ёмкостью 0 по патронам не отступают.
  Авиа «на дорогу домой»: прямая до центра базы (нет авиабазы — до ближайшего своего спавна) × `fuelUse` × 1.25.
- **Сдался с патронами** (`maxWait`): `state='moving'`, но `retreatReason` остаётся и **глушит этот триггер**, пока его условие
  не пройдёт (иначе при `retreatAmmo > 0` юнит бы тут же развернулся обратно). При `rearmed` причина стирается.
- **База**: ближайшая по прямой до центра, равенство — меньший id. Потеряна (продана/уничтожена) в пути или при перевооружении →
  следующая ближайшая, нет → уход с карты. Отступающих двигает sustain (movement.ts пропускает `retreating`/`rearming`),
  стреляют они как обычно (combat).
- **Прибытие**: наземные — ≤ `SUPPLY_RADIUS` от футпринта **или** конец пути (road — ближайшая дорожная точка, даже если дальше 3);
  авиа — центр базы. Уход — ≤ 0.5 тайла от спавна или конец пути; у стороны нет спавнов → исчезает сразу (`departed`).
- **Перевооружение**: склад отдают только factory/depot/airfield-со-складом (у HQ и прочих — только ремонт и грузовики).
  Бюджет `rearmRate × dt` общий на патроны и топливо, сначала то, чего меньше в долях; патроны делятся поровну между оружиями,
  внутри — по предпочтению типов. Количества дробные (накопитель не нужен). Ремонт базой тоже считается «получением» для `rearmIdle`.
- **Возврат**: патроны (если учитываются, см. триггеры) и топливо ≥ `resumeFraction`, hp > `retreatHp × max` → `moving`, путь сброшен.
- **Авиабаза-склад**: `isStore` = depot или airfield со `storage > 0` — получает пуш излишков и разгружается как депо.
  Источником загрузки грузовиков и точкой отсчёта `maxServiceDistance` остаются только депо (и свой завод).
- **Запуск** (`requiresBuilding`): отказы `requires <имя постройки>` (нет своей достроенной) и `invalid launch building`
  (`fromId` не своя/не та/недостроена). Точка — центр постройки, road-юниты — ближайшая к центру дорожная клетка.
  Юнит без `requiresBuilding` без `spawnId` → `unknown spawn`.
- **Точки сбора**: `holding` не останавливается для боя — идёт к точке и стоит (стреляет из всего, что достаёт); авиа кружит над
  точкой (и тратит топливо). `setRally` вне карты → `point is outside the map`; новая точка сбрасывает пути холдящих (идут к ней);
  `setRally null` — холдящие стоят где стоят до `releaseSquad`. `maxHolding` — по числу юнитов стороны в `holding`.
  Отступление действует и на холдящих; после `rearmed` они идут в бой, не на точку.
- **Валидация**: `rules.fuel.ammoType` — существующий ammoType; при `fuel.enabled` обязателен и производится хотя бы одним
  заводом. `units[].requiresBuilding` — id постройки (id башни/юнита → «is not a building»).
- Старые тесты окапывания сухих юнитов (фаза 7) явно выключают `rules.retreat` — с ним сухой юнит отступает.

### 8b. Режимы игры и сеть (`src/net/`, `server/`, UI)
- Режим — свойство запуска, не мира: `{ player: 'human'|'ai'|'remote', enemy: … }` + `waves: 'world'|'off'` (off = мир с `waves: []`).
  Человек/компьютер (как сейчас), компьютер/компьютер (оба `AiRunner`, UI в режиме зрителя, переключатель скорости),
  человек/человек по сети.
- UI стороно-независим: `localSide` (HUD, постройка, камера стартует у своего HQ, исход игры переворачивается для `enemy`).
- **Сеть — lockstep**: ядро детерминировано, по сети ходят только команды. Relay-сервер (`ws`), комнаты по коду; хост
  отправляет мир (JSON) + seed, гость получает. Каждый тик T клиент отправляет `{tick: T + INPUT_DELAY, cmds}` (даже пустой);
  шаг T выполняется, когда есть пакеты обеих сторон для T, команды применяются в порядке player→enemy. Каждые 100 тиков
  обмен `stateHash` (`core/hash.ts`) → при расхождении предупреждение «desync».
  Relay подключается к Vite dev/preview (`/relay`), так что `npm run dev -- --host` сразу даёт сетевую игру; плюс `npm run serve` —
  статика `dist/` + relay на `0.0.0.0:8080`. Electron — клиент, адрес сервера вводится.

### 8b — решения (реализовано в `src/net/`, `server/`, `core/hash.ts`, `ui/game.ts`, `ui/hud.ts`, `ui/net-dialog.ts`, `main.ts`)
- **Запуск**: `LaunchOptions {player, enemy: 'human'|'ai'|'remote', waves: 'world'|'off'}` (`net/protocol.ts`), передаётся в `Game`.
  Меню: режим «Human vs Computer» (+ выбор стороны Blue/Red) / «Computer vs Computer (watch)», галочка волн (localStorage `td.launch.v1`),
  кнопка «Network game…». `waves: 'off'` → мир с `waves: []` (`launchWorld`). Редактор по-прежнему запускает HvC.
- **ИИ любой стороны**: `createSideAi(sim, side, settings, onMessage, {mode,label,speaker})`, `createEnemyAi` — обёртка. Режим — как раньше
  (настройки/мир); если он `none`, то для стороны `player` и для зрителя подставляется `scripted` (иначе сторона бы стояла).
  `AiRunner` получил `label` (тексты «Blue sent…»), `ChatMessage.who` — имя говорящего.
- **UI стороно-независим**: `Game.localSide` (null = зритель), все команды UI/ИИ идут через `Game.issue()` → `sim.enqueue` или буфер lockstep;
  HUD (`HudOptions {localSide, net, settings}`) без `PLAYER`; зритель: нет меню постройки, видны деньги обеих сторон, инспекция любых
  сущностей без кнопок; исход: `state.outcome` с точки зрения player → для enemy перевёрнут, для зрителя «Blue/Red wins».
  Камера: fit карты; если карта не влезает при zoom 1 — zoom 1 и центр на своём HQ (клавиша H — то же). Рендер подсвечивает зоны `localSide`.
- **Протокол** (JSON-текст по WebSocket, путь `/relay`, версия 1): клиент → `host {v, setup:{world, seed, waves}}` → `room {code}`;
  `join {v, code}` → обоим `start {side, setup, code}` (хост = player, гость = enemy); далее relay пересылает пиру как есть
  `input {tick, cmds}`, `hash {tick, hash}`, `chat {text}`; уход/обрыв → пиру `peerLeft`, комната закрывается. Код комнаты — 4 символа без 0/O/1/I.
  Мир оба клиента берут из `setup.world` через JSON + `parseWorld` (хост тоже — симметрично), seed — случайный у хоста.
- **Lockstep** (`net/lockstep.ts`, транспорт-независим): перед шагом T клиент отправляет свой пакет на T+`INPUT_DELAY` (=5 тиков, 250 мс),
  даже пустой; тики < старт+delay пустые неявно. Шаг T — только когда есть пакеты обеих сторон; порядок `enqueue`: player, затем enemy.
  Чужие команды отфильтровываются (локальные — только своей стороны, от пира — только его стороны), ≤64 команд на тик.
  Каждые `HASH_INTERVAL`=100 тиков `stateHash` → `hash`; несовпадение → `desync` (красный статус в топбаре + сообщение в чате, игра идёт дальше).
- **`stateHash`** (`core/hash.ts`): FNV-1a 32 бит по каноническому обходу (ключи отсортированы, `undefined` пропускается, числа — байты float64).
- **Цикл в сети**: скорость фиксирована 1×, пауза/рестарт выключены; накопитель времени до 1 с (догонять после лагов), шаг только при `ready()`;
  при ожидании > 300 мс — «Waiting for opponent… N s». Фоновая вкладка: rAF тормозится, поэтому lockstep дополнительно крутит `setInterval(50 мс)`.
  Обрыв соединения / уход соперника во время игры → в меню с сообщением; после конца игры — только строка в чате. Чат между игроками — поле ввода в панели чата.
- **Сервер**: `src/net/relay-core.ts` — чистая логика комнат (без рантайм-импортов, Node запускает его напрямую через type stripping);
  `server/relay.mjs` — `attachRelay(httpServer)` на `ws` (noServer, только путь `/relay`, HMR Vite не трогает, ping 30 с) и `relayPlugin()`
  для Vite (`configureServer`/`configurePreviewServer`); `server/serve.mjs` (`npm run serve`) — статика `dist/` + relay на `0.0.0.0:$PORT` (8080).
- **Адрес**: по умолчанию `ws(s)://<origin>/relay`; в Electron (file://) поле пустое — вводится `host:port` (нормализуется в `ws://host:port/relay`),
  последний адрес помнится (`td.net.server`).
- **Ограничения**: нет переподключения и наблюдателей в сети; при desync игра не восстанавливается; ИИ в сетевой игре не поддержан меню
  (но `issue()` это позволяет); задержка ввода фиксирована.

### 8c. Контент
- Демо-мир: авиация `locked` + `requiresBuilding: airfield`, открывается исследованием (нужна лаборатория), цена ≫ пехоты; ПВО — только
  оружие с `targets: air`. Пехота — `infiniteAmmo`, малая дальность; башни/танки толстые. Топливо и НПЗ (завод топлива) включены в демо.
- **Аркада**: последовательность миров `src/content/arcade/NN-*.json` с растущим арсеналом (обучение), `meta.briefing` показывается
  на старте, прогресс в localStorage (`td.arcade.v1`), следующий уровень открывается победой. Генератор `tools/gen-arcade.mjs`.

### 8c — решения (контент: `tools/demo-defs.json`, `tools/gen-demo-world.mjs`, `tools/gen-arcade.mjs`, `tools/sim-probe.ts`)
- **Источник defs один** — `tools/demo-defs.json` (с `description` + `loc.ru/uk` у каждой башни/юнита/здания); демо-мир и аркада
  генерируются из него (`node tools/gen-demo-world.mjs`, `node tools/gen-arcade.mjs`), руками JSON в `src/content` не правим.
- **Авиация**: `attack_plane`/`bomber`/`stealth_drone` — `locked`, `requiresBuilding: airfield`, 500–750 (≥15× пехоты). Цепочка:
  лаборатория → `research_airfield` (400, открывает аэродром) → `research_aviation` (900, открывает самолёты). Аэродром — склад 300,
  `rearmRate` 15. По воздуху бьют только `flak_gun` и `sam_launcher` (+ исследование `research_aa_shells` для пушек).
  `rocket_pod` стреляет ракетами **или** фугасами — чтобы вражеская авиация могла перевооружиться от снарядного цеха.
- **Вражеская авиация возвращается**: у врага на карте стоит аэродром (и НПЗ, и казармы); склад аэродрома пополняется излишками
  заводов врага (снарядный цех → фугасы, завод → патроны, НПЗ → топливо). Выбрано вместо «отстрелялся — улетел»: налёты повторяются,
  а удар по вражескому аэродрому/заводам (push) реально ослабляет врага.
- **Казармы**: наземные боевые юниты (`infantry`, `apc`, `tank`, `buggy`) — `requiresBuilding: barracks`; казармы стоят на карте у обеих
  сторон (ИИ, шлющий `spawnId`, запускается из своих казарм). Волны требование игнорируют.
- **Топливо** включено в демо: отдельное здание **НПЗ** (`refinery`, factory, `produces: [fuel]`, 1 грузовик) — не тип завода, т.к. без ИИ
  враг производит только `produces[0]`, а игроку не нужно переключать производство. Ёмкости: танк 150, БТР 120, багги 140, самолёты 220–260
  (`fuelUse` 1).
- **Отступление**: пехота — никогда (`retreatAmmo: null`, бесконечные патроны, дальность 3); танк — при 10% снарядов или 20% топлива;
  БТР/багги — пустые или 20% топлива; авиация — пустая, 20% топлива или 30% HP. `baseRepairRate` 0.01. Отряды (`squads`) выключены.
- **Толстые**: башни 600–1200 HP, танк 700 HP. Экономика демо: старт 600, доход 4/с (было 500/3).
- **Probe**: `--push` по умолчанию шлёт колонну «2 танка + БТР + 2 пехоты» (`PUSH_UNIT=armor|cheap|heavy`), строит НПЗ перед бронёй и копит,
  пока линия обороны цела; `--air` — то же, но лаборатория → исследования → аэродром → штурмовики (`spawnUnit fromId`); производство
  учитывает топливо; юниты с `requiresBuilding` запускаются из своей постройки. Мир с `ai.enemy != 'none'` гоняет `ScriptedAi` врага
  (`--no-ai` — только волны). В сводке — строка `sustain:` (retreat/rearmed/departed/outOfFuel/crashed по сторонам).
- **Баланс демо** (600 с, сиды 1–5): ничего не делать — поражение на 237–265 с; `--bot` — 2 победы + 3 выжил (к 900 с — 5/5 побед);
  `--push` — 2 победы, 2 выжил, 1 поражение (к 900 с — 3 победы). Было: bot 2/5 побед, 2 поражения; push 0/5.
- **Аркада** (`src/content/arcade/NN-slug.json`, карта 40×20, `winOnWavesCleared`, последняя волна ≤ 300 с, тест `tests/arcade.test.ts`):
  01 `first-line` — пулемётные гнёзда с бесконечными патронами против пехоты; 02 `supply-lines` — конечные патроны, завод и грузовики,
  багги-рейдеры; 03 `armor` — пушки, AP/HE, переключение производства, БТР и танки; 04 `research` — локальные улучшения, лаборатория,
  глобальные исследования, ракетная башня; 05 `counterattack` — казармы и свои войска, вражеские башни и штаб; 06 `air-raid` — авиация и ПВО,
  вражеский аэродром, аэродром и авиация через исследования; 07 `fuel` — топливо, НПЗ, склад, отступление; 08 `full-arsenal` — всё
  против `ai.enemy: 'scripted'`. Probe: `--bot` выигрывает все уровни на сидах 1–3 (204–372 с), бездействие проигрывает все (117–270 с;
  01 — на 236 с).

### 8d. Справка и локализация (после 8b)
- Язык интерфейса: `en` / `ru` / `uk`, переключатель в меню и в игре, хранится в localStorage (`td.lang.v1`), по умолчанию — язык браузера.
  Все строки UI/редактора/HUD — через `t(key, params)` (`src/i18n/`, словари по языкам, отсутствующий ключ → `en`).
- Тексты мира: у башен/юнитов/зданий `description` и `loc: {ru: {name, description}, uk: …}`; показывается перевод текущего языка,
  иначе `name`/`description`. Описания полей в редакторе (схема) остаются английскими.
- Справка по юнитам: в игре (кнопка «?» и в панели выбранного/в меню постройки) — карточка def: описание, статы с учётом
  исследований стороны, оружие (дальность, цели air/ground, патроны), против какой брони эффективно, движение, топливо, откуда
  запускается; плюс «энциклопедия» — список всех defs мира. Генерируется из данных, без захардкоженных юнитов.

### 8d — решения (реализовано в `src/i18n/`, `ui/help.ts`, `ui/help-view.ts`, `ui/arcade.ts`, `ui/hud.ts`, `ui/game.ts`, `main.ts`, `render/renderer.ts`, `editor/*`)
- **i18n** (`src/i18n/index.ts`, чистый модуль): `t(key, params)` (`{name}`-плейсхолдеры), `tIn(lang,…)`, `tOr(key, fallback)` для открытых
  перечислений; ключ без перевода → `en` → сам ключ. Словари: `dict-ui.ts` (меню/HUD/диалоги/справка) и `dict-editor.ts` (`ed.*`).
  Язык: localStorage `td.lang.v1`, иначе `navigator.language` (uk → uk, ru/be/kk → ru, иначе en). `setLang` + `onLangChange` — подписчики
  перерисовывают себя: меню/аркада/выбор редактора — пересоздаются; игра — `Hud.relocalize()` (верхняя панель, панели, чат; состояние, выбор
  и история чата сохраняются, сим не трогается); редактор — пересоздаётся `mountEditor` с тем же `EditorStore` (`opts.store`, `initialTab`),
  undo-история и мир сохраняются. Переключатель (`ui/lang-switch.ts`) — в меню, аркаде, верхней панели игры и редактора.
  Тексты мира: `locName/locDesc(def)` (defs, апгрейды, оружие, патроны, броня), `locMeta(meta, 'name'|'description'|'briefing')`.
  Тест `tests/i18n.test.ts`: ru/uk покрывают все ключи en с теми же плейсхолдерами. Счётчики формулируются без склонений («Ошибок: 3»).
  Не переводятся: описания и подписи полей схемы, id, сообщения валидации ядра, системные строки `AiRunner` (src/ai) и реплики ИИ.
- **Справка**: `buildHelpCard(ctx, defId, side, lang)` (`ui/help.ts`, без DOM) — статы через `core/stats.ts` на пробной сущности
  (как `ai/view.ts`), исследования стороны применены, `side = null` — базовые значения (энциклопедия из меню). Карточка: цена, HP (база → с
  исследованиями), броня, обнаружение, оружие (дальность/minRange, перезарядка, точность, ≈урон/с по первому патрону, hitscan/скорость
  снаряда, цели, патроны с уроном/сплэшем/vsArmor), таблица «против брони» (лучший множитель по всем патронам всех оружий + ≈урон/с),
  «уязвим для» (патроны с vsArmor[своя броня] > 1), движение/поведение/уклонение/скрытность, топливо (если `rules.fuel` и `fuel > 0`),
  пороги отступления (если `rules.retreat`), `requiresBuilding`, `locked` + какие исследования открывают; у зданий — склад, производство,
  грузовики/инженеры, `rearmRate`, какие юниты запускает. `encyclopediaGroups(world)` — башни/юниты/здания. Тест `tests/help.test.ts`.
  DOM: модалки «?» (меню постройки, список юнитов, панель выбранного) и «Энциклопедия» (HUD, главное меню); одиночная игра на паузе, пока открыта.
- **HUD 8a**: состояние юнита с причиной (`отступает (топливо)`, `уходит с карты`, база отхода), полоса топлива в панели выбранного и тонкая
  циановая полоса в рендере (при `rules.fuel`); склад показывается у любого здания со `storage > 0` (завод, депо, аэродром).
  Юниты с `requiresBuilding`: кнопка активна только при своей достроенной постройке этого def, `spawnUnit` с `fromId` = выбранная постройка,
  если подходит, иначе первая по id; у выбранной постройки — блок «Запуск». Закрытые юниты видны в списке с замком (подсказка — справка).
  Выбор точки спавна показывается, только если есть юниты без `requiresBuilding` и спавнов > 1.
  Отряды (только при `rules.squads.enabled`): «Точка сбора» → режим выбора (клик по карте → `setRally`, Esc/ПКМ — отмена, Shift — остаться
  в режиме), «Убрать» (`setRally null`), «В атаку!» (`releaseSquad`) + число ждущих / `maxHolding`; флажок точки сбора рисует рендер
  (своя сторона, зритель — обе). События в чат (раз в 8 с на вид): `retreat`, `departed`, `outOfFuel`; крушение своего (`destroyed cause: fuel`) —
  всегда, вражеского — с лимитом.
- **Аркада** (`ui/arcade.ts`): `import.meta.glob('../content/arcade/*.json')`, сортировка по имени файла, `validateWorld`; id уровня — имя
  файла без `.json`; прогресс `td.arcade.v1 = {completed: string[]}`; уровень открыт, если он первый, пройден или пройден предыдущий.
  Нет файлов — «уровней нет». Запуск: Human vs Computer, волны мира, ИИ врага строго из `world.ai.enemy` (`GameOptions.worldAi`, без
  оверрайда из настроек). `GameOptions.onOutcome(won)` отмечает прохождение; на баннере победы — «Следующий уровень» (`GameOptions.next`;
  на последнем — «К списку уровней»); выход из уровня — в список аркады.
- **Брифинг**: любой мир с непустым локализованным `meta.briefing` — модалка при старте (одиночная игра на паузе до закрытия;
  в сети — без паузы).
- **Ограничения**: уже выведенные сообщения чата/тосты не переводятся задним числом; при смене языка в редакторе камера карты
  перецентрируется; тексты `AiRunner`/ИИ — на английском (язык подколок ИИ — отдельная настройка).

## Фаза 9 (согласовано 2026-12-09): экономика, ремонт, приказы юнитам, засады

Запрос игрока после первых партий: переключатель производства глючит и им сложно управлять; башни разносят насовсем; на старте
враг (багги) давит сразу; заработать можно только ожиданием; оборона должна быть чуть сильнее нападения; топливо у танков —
формальность; пехота бегает со скоростью танков; хочется регулировать скорость (прикрывать танки пехотой/БМП), окапывать технику
для засад, маскировку (через исследование) и триггер «кого ждать». Контракты — в `schema.ts`/`types.ts` («phase 9»).

### 9a. Экономика и ремонт (core: `logistics.ts`/`economy.ts`/`construction.ts`/`grid.ts`)
- **Авто-производство** (по умолчанию у всех заводов, `producing` null/нет): завод выпускает все типы из `produces` попеременно,
  выбор типа каждой порции — по дефициту: `цель(тип) − запас(тип)`, где цель = незакрытые запросы этого типа у потребителей стороны
  (патроны/топливо/материалы, которые этот завод может обслужить) + базовая доля `storage / число типов`. При равенстве — порядок `produces`.
  Детерминированно. `setProduction` с id — закрепить один тип; с `null` — вернуть авто. («Выкл» больше нет: полный склад и так останавливает выпуск.)
- **Ремонт** (`rules.repair`, вкл): достроенная структура без урона `delay` с чинится на `rate × maxHp`/с, платя `costPerHp` за HP; нет денег — пауза.
  `entity.lastDamagedAt` ставит `applyDamage`. При `construction.materials` и `construction.repair` — ремонт материалами как раньше (этот правило не действует).
- **Доход от зданий**: `building.income` денег/с, пока достроено (любой kind; для этого `kind: 'extractor'`). `needsResource`: футпринт
  должен накрыть ≥1 тайл террейна с `resource: true` (месторождение) — проверка в `canPlace`. Месторождения на карте — за них и воюют.
- **Топливо при стрельбе**: `fuelPerShot` списывается за выстрел (при `rules.fuel.enabled`); без топлива юнит не стреляет.

### 9b. Приказы юнитам (core: новый `orders.ts` + хуки в movement/combat/sustain/stats; `applyCommand` только диспатчит)
- `orderUnits {ids, order}` — только свои юниты (не supply/engineer); чужие/мёртвые id тихо пропускаются, пустой итог → `commandRejected`.
- **speed**: `speedLimit = clamp(limit, >0, def speed)`; `null` — снять. **matchSpeed**: всем — скорость самого медленного из группы (эффективная, с апгрейдами).
  Ограничение действует на любое движение, включая отступление.
- **entrench** (нужна способность `entrench`: `def.abilities` или глобальный апгрейд `grantAbility`): точка обрезается до `entrenchRadius`
  от текущей позиции (путь своим типом движения; air не может), едет, `digInTime` с окапывается → `state='entrenched'`, урон × `entrenchedDamageTaken`.
  Стоит до `resume`; автоматическое «выкапывание» (`entrenchReleaseTime`) на приказ не действует; отступление по патронам/топливу/HP — действует (приказ снимается).
- **ambush**: как entrench + если у юнита есть `camouflage` — пока окопан и не раскрыт, его stealth = `max(stealth, camoStealth)`.
  Не стреляет, пока не сработал триггер: видимые враги в дальности его оружия, подходящие под фильтр (armorClasses/unitIds; пусто = любые),
  в количестве ≥ `minCount` (1). Срабатывание у любого юнита группы (`group` — один на команду) → все юниты группы `sprung` и стреляют
  (по любым целям), событие `ambushSprung`. Выстрел раскрывает (`revealed = revealTime`, stealth обычный). Неподходящие враги проходят мимо.
- **resume**: снять приказ (лимит скорости остаётся, его снимает `speed null`); юнит возвращается к своему `behavior`.

### 9c. UI, ИИ, контент — после 9a/9b
- UI: множественный выбор своих юнитов (рамка, shift-клик), панель приказов (скорость: макс/как у самого медленного/ползунок; окопаться;
  засада с выбором триггера; отмена), курсор с радиусом приказа; завод — «Авто» + закрепление типа; доход и ремонт в панели; месторождения на карте.
- ИИ: строит добывающие здания на своих месторождениях, авто-производство; LLM-промпт — новые команды.
- Контент: месторождения на картах, добывающее здание, больше стартовых денег и бесплатная стартовая обвязка, мягкий старт волн;
  оборона чуть сильнее нападения, пехота медленнее, топливо у танков кончается чаще (`fuelPerShot`), маскировка — исследование;
  аркада: уровень про экономику и уровень про засады.

### 9b+. Охранение структур (`rules.guards`, вкл) — тоже в `orders.ts`
- Назначить: `spawnUnit` с `guardId` (запрос охраны у здания/башни: юнит покупается и запускается как обычно — из казармы/спавна —
  и идёт к структуре) или приказ `orderUnits {type:'guard', targetId}` существующим юнитам. Только своя достроенная структура,
  не больше `maxPerStructure` охранников (лишние — отказ/пропуск). `entity.guardOf`.
- Поведение: стоит у структуры (≤ 2 тайла от края футпринта). Цели — враги, которых видит **сама структура** (её `detectionRange`/
  `detectionAccuracy`) или сам охранник. Поводок: охранник может отойти от края структуры не дальше чем
  `detectionRange(структуры) − дальность его оружия` (минимум 2), чтобы достать цель; цели нет — возвращается.
  Пример: обзор здания 50, у пехоты дальность 10 → отходит до 40.
- Ремонт: каждый охранник рядом с повреждённой структурой чинит `repairRate × maxHp`/с за `rules.repair.costPerHp` (и во время `delay`).
- Структура уничтожена/продана → охранники возвращаются к своему `behavior`. `resume` снимает охрану. Отступление (sustain) охрану
  не снимает: после перевооружения юнит возвращается к своей структуре.

### 9a+. Боезапас структур
- `rules.startAmmo` (`builtStructures` 0.5, `placedStructures` 1, `units` 1) — доли ёмкости стартового боезапаса (вместо констант в `initialAmmo`).
- `rules.logistics.topUpStructures` (вкл): свободный грузовик, когда реальных запросов нет, доливает свои достроенные башни/здания с оружием
  до полной ёмкости (низший приоритет, ниже пуша излишков в депо; один грузовик на структуру; те же ограничения дальности/опасности).
- Контент: у стационарных структур `ammoCapacity` в несколько раз больше, чем у мобильных юнитов; старт небольшой, копится подвозом.

### 9a — решения (реализовано в `logistics.ts`, `upkeep.ts` (новый), `combat.ts`, `grid.ts`, `economy.ts`, `waves.ts`, `validate.ts`, `sim.ts`)
- **Авто-производство** (`logistics.produce`): `producing` null/нет — авто (новые заводы ставятся с `null`), id — закреплён.
  Выбор — на каждый целый патрон тика (дефицит пересчитывается после каждого). Цель типа = `storage / число типов` + открытые
  dispatch-потребности (`needs(…, true)`: патроны ниже порога, топливо, материалы стройки/ремонта) всех сущностей стороны; `room` потребности
  делится поровну между её списками типов, доля каждого списка идёт первому типу списка, который этот завод выпускает. Чужие стороны не считаются,
  «в пути» не вычитается. Спрос считается лениво раз в тик на сторону и только если есть завод с >1 типом. Нет денег на выбранный тип — стоп
  (на более дешёвый не переключаемся). Тест-хак «`producing = null` = выкл» заменён на `productionRate = 0` в def.
- **Ремонт за деньги** (`upkeep.ts`, после `updateConstruction`): достроенные структуры, `rules.repair.enabled`, `rate > 0`, и не
  (`construction.materials && construction.repair`). Задержка от `lastDamagedAt` (ставит `applyDamage` для не-юнитов); нет `lastDamagedAt`
  (урон получен при стройке не учитывается как «недавний») — чинится сразу после достройки. HP за тик = min(нехватка, `rate×maxHp×dt`,
  деньги/`costPerHp`). Пауза без денег пачку не закрывает; событие `repaired` (сумма пачки, `entity.repairedHp`) — при полном HP или когда
  пачку прервал новый урон. Чинят обе стороны (враг тоже платит).
- **Доход зданий** — там же: `building.income × dt` за каждый достроенный живой building (не стат, апгрейды не влияют).
- **needsResource**: `canPlace(…, defId?)` — новый необязательный 9-й аргумент; с ним требуется ≥1 тайл `resource` под футпринтом
  (`coversResource`). Передают: команда `build`, волновые постройки, `ui/game.ts` (призрак), `ai/llm.ts`. `ai/view.ts` (споты) и
  `tools/sim-probe.ts` пока без defId — для 9c. `validate`: предрасставленный needsResource вне месторождения — ошибка
  (волновые постройки статически не проверяются — отклоняются в рантайме `commandRejected`).
- **fuelPerShot** (`combat.ts`): только при `rules.fuel.enabled` и заведённом `entity.fuel`; нужно `fuel ≥ fuelPerShot`, иначе оружие
  молчит (без `outOfAmmo`). Выстрел, опустошивший бак, даёт `outOfFuel` (наземным), как в движении. `weaponHasAmmo`/отступление топливо
  за выстрел не учитывают (сработает `retreatFuel`).
- **ИИ**: `ScriptedAi` оставляет заводы в авто; закрепляет тип только при большом дефиците (`ammoNeed ≥ 1`) у многотипного завода без
  топлива, возвращает авто при `< 0.3` (у завода с топливом — всегда авто); выделенный НПЗ закрепляет на топливо (безвредно). `view.fuel.making`
  считает авто-заводы. LLM-промпт: авто по умолчанию, `null` = авто.
- **9a+**: `initialAmmo` берёт доли из `rules.startAmmo` (константы `*_AMMO_FRACTION` удалены). Долив (`dispatchTopUp`): свободный грузовик
  **у своего завода** (после `dispatchConsumer` и `dispatchDepot`) везёт из склада завода (не из депо) самой пустой (доля, затем расстояние, id)
  своей достроенной вооружённой структуре с местом; `claimed`, `MIN_LOAD_FRACTION`, `inServiceRange`, опасность — как у потребителей.
  `holdsAmmo` теперь допускает здания с оружием, чей `ammo` не склад (не factory/depot/store-airfield) — им же идёт обычный подвоз.
- **Probe** (`--bot`, сиды 1–3, 600 с): все три — поражение (482–501 с); до фазы 9 — 2 победы/3 выжил на 1–5. Главный фактор —
  авто-производство врага (снабжается всеми типами: доставок врага ~11 против ~5); вклад ремонта за деньги — траты бота
  (строит 12 башен против 16–22). Контент не перебалансирован (9c).

### 9b — решения (реализовано в `orders.ts`; хуки: `stats.ts`, `movement.ts`, `combat.ts`, `sustain.ts`, `danger.ts`, `economy.ts`, `ai/view.ts`)
- **API** (`orders.ts`): `applyOrderCommand` (из `applyCommand`), `updateOrderedUnit` и `updateGuard` (из `movement.updateUnits`
  вместо поведения), `updateAmbushes` (в начале `updateCombat`: таймеры `revealed`, триггеры), `holdsFire`/`onFired`/`guardSees` (combat),
  `guardRequestError`/`assignGuard` (`spawnUnit` с `guardId`). `stats.ts`: `entityAbilities(ctx,e)` (def.abilities + `grantAbility`
  с учётом `appliesTo`, в том же мемо), `effectiveStealth(ctx,e)` — используется везде, где читалась скрытность (combat, danger, ai/view).
- **Отбор юнитов**: свои живые, не supply/engineer, дубликаты убираются; пусто → `no units to order`. entrench/ambush: air, без
  способности `entrench` и отступающие/перевооружающиеся тихо пропускаются; никого → `cannot entrench`; точка вне карты → отказ.
- **Скорость**: `speedLimit = min(limit, эффективная скорость)`, `limit ≤ 0`/не число → `invalid speed`; применяется в `moveAlongPath`
  (всё движение, включая отступление). `matchSpeed` — минимум эффективных скоростей (без учёта уже стоящих лимитов).
- **Окапывание**: точка обрезается до `entrenchRadius` по прямой от юнита. Состояния: `moving` (едет, путь своим типом движения,
  перепрокладка при смене `grid.version`; путь недоступен или кончился (road — у дороги) → окапывается где стоит) → `idle` (копает
  `digLeft`) → `entrenched` (`dug`). По пути стреляет как обычно (кроме засады). Авто-выкапывание не действует. `resume` → `moving`
  (к поведению), лимит скорости остаётся. Приказ entrench/ambush снимает охрану и наоборот.
- **Засада**: `group` = `state.nextId++` (один на команду). Триггер проверяется с момента приказа (и в пути), до стрельбы в тике: враги-юниты
  (не структуры), которых видит сам юнит, в `[minRange, range]` и слое хотя бы одного оружия; фильтр — `unitIds` **или** `armorClasses`
  (оба пусты — любые); `minCount` нормализуется (целое ≥1). Сработал → `sprung` у всех юнитов стороны с этим `group`, одно `ambushSprung`
  (координаты сработавшего). Несработавшая засада не стреляет вовсе (цели оружий сбрасываются).
- **Маскировка**: `effectiveStealth = max(stealth, camoStealth)`, если ambush, `dug`, нет `revealed` и есть `camouflage`. Любой выстрел
  юнита с ambush-приказом ставит `revealed = revealTime` (тикает в начале боя следующих тиков).
- **Отступление** снимает приказ (`order`, `revealed`), но не охрану и не лимит скорости.
- **Охрана**: проверка — включено, своя живая достроенная структура, лимит `maxPerStructure` (приказ: уже охраняющие этой структуры
  считаются успешными, лишние пропускаются, никого → `too many guards`; `spawnUnit` проверяет до оплаты и отклоняется целиком).
  Пост — ≤ 2 тайла (`GUARD_POST`) от края футпринта. Цель погони — вражеский юнит, видимый структурой или охранником, в слое оружия,
  ≤ поводок + макс. дальность от края; ближайший к структуре. Поводок `max(2, detectionRange структуры − макс. дальность оружия)`;
  шаг, выводящий за поводок (и удаляющий от структуры), откатывается. В дальности → `engaging`. Бой: охранник стреляет и по целям,
  которые видит только его структура (`validTarget`), радиус поиска — дальность оружия. Перепрокладка погони/возврата раз в 0.5 с.
  Ремонт — в `updateGuard`: охранник на посту чинит `repairRate × maxHp × dt`, ограничено деньгами (`costPerHp`), независимо от 9a
  (`lastDamagedAt` не трогается). Структура пропала → `guardOf` снимается, тот же тик — обычное поведение.

### 9c UI — решения (реализовано в `ui/orders.ts` (новый, чистый), `ui/hud-orders.ts` (новый), `ui/dom.ts` (новый), `ui/hud.ts`, `ui/game.ts`, `ui/help.ts`, `ui/help-view.ts`, `render/renderer.ts`, `editor/map-editor.ts`, `i18n/dict-orders.ts`)
- **Выбор**: `Game.selection: number[]` (одна любая сущность или несколько своих юнитов; `selectedId` рендера = единственный). ЛКМ по пустому
  месту без режима — рамка (порог 4 px, выделяет свои юниты кроме supply/engineer, центр в рамке; Shift — добавить); клик выбирает на
  отпускании; Shift-клик по своему юниту — добавить/убрать (если выбраны только свои юниты); двойной клик (≤350 мс, тот же def) — все свои
  юниты этого def на экране. Esc/ПКМ: режим приказа → стройка → точка сбора → снять выбор. Мёртвые выпадают из выбора каждый кадр.
- **Панель группы**: «Выбрано юнитов: N», чипы по def (клик — оставить только этих), до 8 строк (имя → выбрать одного, HP, теги приказа).
  Панель выбора разделена на info (частая перестройка) и ctrl (кнопки, перестройка только при смене своего ключа: приказы, производство,
  охрана, улучшения; доступность по деньгам — число доступных цен, а не сумма) — кнопки/ползунок/чекбоксы не пересоздаются под курсором.
- **Приказы** (`orderUnits` для своих приказуемых из выбора): «Макс.» (`speed null`), «Как у медленного» (`matchSpeed`, при ≥2), ползунок
  0.1…скорость самого медленного (эффективная, `entityStat`), отправка на `change`. «Окопаться»/«Засада…» активны, если хоть один может
  (`entityAbilities` ∋ entrench, не air, не отступает — как в core); иначе подсказка: нужна способность, какие исследования её дают
  (`grantAbility` с подходящим `appliesTo`), авиация не может. Режим выбора точки (`OrderPick`) рисует круги `entrenchRadius` вокруг
  каждого способного юнита и линию к точке, обрезанной как в core. «Охранять» — клик по своей достроенной постройке (иначе тост).
  «Отмена приказа» — `resume`. Shift при клике — остаться в режиме.
- **Триггер засады**: черновик `AmbushDraft` живёт в HUD (переживает перестройки, закрывается при новом выборе без общих юнитов): классы
  брони (только те, что есть у юнитов), конкретные юниты (не supply/engineer), «не меньше» (≥1); пусто = любой враг. Строка маскировки:
  сколько из способных окопаться умеют прятаться, иначе — каким исследованием открывается.
- **Состояние приказа** (`unitOrderStatus` → теги): идёт окапываться / окапывается N с / окопан; засада: идёт / окапывается / ждёт / сработала,
  замаскирован (по `effectiveStealth > stealth`) / раскрыт; охраняет X; скорость ≤ v. Рендер (только своей стороне, зрителю — всем):
  дуга прогресса окапывания, «мешки» (пунктирное кольцо) у окопанных по приказу, значки A (засада, ! — сработала), G (охрана), » (лимит
  скорости); замаскированные свои — полупрозрачные (тумана войны нет, чужих не прячем); пунктир от выбранного охранника к постройке и от
  выбранной постройки к её охранникам; рамка выделения.
- **Постройка**: доход (`income` > 0; «после достройки»), ремонт (`repairStatus`: чинится / через N с после урона / пауза: не хватает денег —
  денег меньше, чем стоит один тик ремонта; при ремонте материалами не показывается). Охрана: «Охрана · n / max», список (клик — выбрать),
  «Запросить охрану» — кнопка на каждый доступный боевой def: `spawnUnit` с `guardId`; с `requiresBuilding` — из своей достроенной
  постройки, ближайшей к охраняемой; иначе — из выбранной в HUD точки высадки. Отключено с причиной (не достроено / лимит / нет постройки /
  нет спавна / денег).
- **Завод**: вместо `<select>` (его перестраивала частая перестройка панели — открытый список закрывался) — кнопки «Авто» (`null`, по
  умолчанию) + по кнопке на тип (закрепить). «Выкл.» нет. Рендер: закреплённый — точка цвета патрона, авто — «пирог» из цветов всех типов
  (раньше `null` = без значка, как «выкл.»). `mock-sim` ставит заводам `null`.
- **Месторождения**: тайлы `resource` в кэше террейна — золотая подложка + ромбики (`drawDepositTile`, тот же в редакторе карты). Призрак
  постройки с `needsResource` обводит видимые месторождения и, если футпринт их не накрывает, пишет «Строится только на месторождении».
- **Справка**: `unit.abilities` (entrench/camouflage: изначально и/или какими исследованиями, ✓ — изучено), `unit.fuelPerShot` (при `rules.fuel`),
  `unit.canGuard`, `building.income`, `building.needsResource`, `structure.maxGuards` (при `rules.guards`). Тесты: `tests/help.test.ts`, `tests/ui-orders.test.ts`.
- **Чат**: `ambushSprung` своей стороны — «Засада!» (лимит 8 с); ремонт на паузе без денег — при новой паузе любой своей постройки (проверка
  раз в игровую секунду, лимит 30 с).
- **Ограничения**: нет групп по Ctrl+цифра и приказа «двигаться в точку» (в core его нет); панель группы не показывает больше 8 строк;
  выбор рамкой только своих юнитов (чужое — кликом); двойной клик определяется по времени между двумя кликами (`DOUBLE_CLICK_MS`).

### 9c контент — решения (реализовано в `tools/demo-defs.json`, `tools/gen-demo-world.mjs`, `tools/gen-arcade.mjs`, `src/ai/*`, `tools/sim-probe.ts`)
- **Месторождения**: terrain `ore` (`$`, `resource`, строимый, #c9a227). Демо: по 2 пары в тылу каждой стороны, по 1 паре у фронта, 2 спорные пары
  (сверху/снизу по центру, в зонах обеих сторон). Здание `extractor` («Рудник»/«Рудня»): `kind: extractor`, `needsResource`, `income 1`,
  цена 200, 2×2. Игроку один дан бесплатно.
- **Мягкий старт**: деньги 750/300 (игрок/враг), доход 3.5/2; бесплатно ещё mg_nest у фронта. Первая волна на 30 с (5 пехотинцев), багги не раньше 150 с.
- **Оборона/атака**: башни дороже и крепче (mg 90/700 hp, cannon 240/1300 hp); ёмкость башен в 3–5 раз выше, чем у юнитов (mg 600, cannon 120,
  flak 300, missile 48). `startAmmo` 0.3/0.6/1, `topUpStructures`. Ремонт: задержка 6 с, 2 %/с, 0.06 за hp.
  Пехота медленнее (0.5), у танка бак 80 и `fuelPerShot 1`, у БТР бак 90 и 0.5.
- **Способности**: окапывание есть у infantry/apc/tank. Маскировка: глобальное исследование `research_camouflage` (350, 40 с, `grantAbility`).
- **ИИ**: в `spots.resource` (с `canPlace(..., defId)`) нет места под башни. ScriptedAi строит рудники после обороны, если рядом нет угрозы,
  и снимает закреплённое производство (ставит null, т.е. авто). В LLM: команда `orderUnits` и `mine.squads`; вид до 4 КБ.
- **Пробник**: бот строит рудники и держит заводы на авто. `--push`: колонны с matchSpeed. `--ambush` включается сам, если нет противотанковых башен:
  2 танка в засаде за зоной, срабатывание на броню при маскировке; маскировка исследуется после первой засады.
- **Аркада (10 уровней)**: 01 first-line, 02 supply-lines, 03 armor, 04 research, 05 economy (новый: рудники), 06 counterattack,
  07 ambush (новый: только mg_nest + танки/БТР/пехота + маскировка; колонны техники идут отдельно от пехоты), 08 air-raid,
  09 fuel (волны смягчены), 10 full-arsenal (+месторождения). Бот выигрывает каждый уровень на сидах 1–3 (217–395 с),
  без действий игрок проигрывает (119–304 с).
- **Баланс демо (600 с, сиды 1–5)**, было → стало:
  - без действий: проигрыш на 253–286 с → проигрыш на 332–343 с (линия башен падает к ~4 мин, штаб добивает волна на 320 с);
  - `--bot`: 4 проигрыша из 5 (419–543 с) → 5/5 побед (518–572 с);
  - `--push`: 0/5 → 4/5 побед, на сиде 4 игра ещё идёт к 600 с;
  - `--bot --ai`: 1/5 → 2 победы и 3 «игра идёт» к 600 с.
- **Фикс core** (`sustain.retreatTrigger`): подавленная причина отхода 'ammo' снова срабатывает, когда сухи все оружия.
  Раньше вражеские танки без снарядов навсегда стояли у штаба и не давали засчитать победу (аркада 06, `--bot`, сид 1).

## Фаза 10 (согласовано 2026-12-09): туман войны, простой режим с ролями

### 10a. Туман войны (`rules.fog`, + переопределение при запуске; по умолчанию `off`)
- Уровни: `off`; `territory` — свои buildZones видны целиком, остальное — только то, что видят свои сущности; `vision` — только то,
  что видят свои сущности (+1 тайл «капелька»). Для экспериментов: переключатель при запуске (как волны) и в настройках партии.
- **Ядро не меняется**: видимость — чистая функция `core/visibility.ts`
  `computeVisibility(ctx|sim, side, fog): { tiles: Uint8Array /*0 скрыт,1 виден*/, entities: Set<EntityId> }`:
  тайл виден, если в `detectionRange + 1` от своей достроенной сущности (или своя зона при `territory`); вражеская сущность видна,
  если её тайл виден **и** хоть один свой наблюдатель её обнаруживает (`effectiveStealth <= detectionAccuracy`, дальность обнаружения) —
  т.е. замаскированная засада не видна, даже если тайл открыт. Свои — всегда.
- UI (только для `localSide`, зритель CvC — переключатель «чья сторона / всё»): скрытые тайлы затемнены; разведанные ранее —
  полутемно, на них «призраки» вражеских **структур** в последнем увиденном состоянии (память — в UI, не в GameState; при сетевой
  игре каждый клиент считает свою). Вражеские юниты/снаряды/эффекты вне видимости не рисуются; выбрать/навести их нельзя.
  Миникарты нет — не нужно.
- AI: `AiView` уже ограничена обнаружением; при fog ≠ off — ещё и видимостью (структуры врага — по памяти ИИ не храним, только видимые).

### 10a — решения (реализовано в `core/visibility.ts` (новый), `ui/fog.ts` (новый), `i18n/dict-fog.ts` (новый), `render/renderer.ts`, `render/effects.ts`, `ui/game.ts`, `ui/hud.ts`, `ui/net-dialog.ts`, `net/protocol.ts`, `ai/view.ts`, `main.ts`)
- **`computeVisibility(src, side, fog)`** (`src` = `{world, defs, grid, state}`, чистая, без памяти): тайл виден, если его центр в
  `detectionRange + 1` (`VISION_MARGIN`) от формы своей **достроенной** сущности (край футпринта / центр); `territory` — плюс свои buildZones.
  Свои сущности всегда отмечают свои тайлы (и стройка), но **недостроенные — не наблюдатели** (как в бою/`ai/view`). Перебор — круг тайлов
  вокруг каждого наблюдателя (O(наблюдатели × r²)).
- **Видимость врага** (уточнение спеки): виден, если хоть один его тайл (футпринт / тайл центра) виден **и** при `effectiveStealth > 0`
  его обнаруживает свой наблюдатель (`detectionAccuracy ≥ stealth`, `entityDist ≤ detectionRange`). Нескрытые видны на любом видимом тайле —
  иначе `territory` не показывала бы врагов в своей зоне, а «капелька» +1 — только землю. Замаскированная засада не видна на открытом тайле.
- **Запуск**: `LaunchOptions.fog: 'world'|'off'|'territory'|'vision'` и `victory: 'world'|'hq'|'survive'` (необязательные, по умолчанию `world`);
  `launchWorld(world, launch)` всегда копирует `rules` и перекрывает `rules.fog` / `rules.winOnWavesCleared` (`hq` → false, `survive` → true).
  Меню: селекты «Туман войны» и «Победа» рядом с волнами (localStorage `td.launch.v1`). Туман действует и в аркаде (`world` = значение уровня),
  победа в аркаде не перекрывается (уровни рассчитаны на своё условие). Редактор — значения мира.
- **Сеть**: `GameSetup.fog/victory` (необязательные; хост берёт из меню, гость читает через `asFogOption/asVictoryOption`, неизвестное → `world`),
  relay не менялся. В сетевой игре туман фиксирован (в топбаре — метка уровня); каждый клиент считает свою видимость и память.
- **Переключатель в топбаре** (одиночная игра, вкл. CvC): уровень off/territory/vision меняет `world.rules.fog` копии игры (ядро его не читает,
  детерминизм не страдает) — значит, переключается и туман ИИ. Зритель: «Вид: Всё / Синие / Красные» (`Всё` = без тумана); при выбранной стороне
  деньги в топбаре — только её, рендер рисует знаки приказов/сбор как для этой стороны. Рестарт сбрасывает память, уровень и вид сохраняются.
- **UI-память** (`ui/fog.ts`, `FogOfWar`): пересчёт не чаще раза в 200 мс и только если сим продвинулся (или сменились уровень/вид); память
  по стороне: `explored` (тайлы) и «призраки» вражеских **структур** (копия сущности при последнем виде). Призрак удаляется, когда его тайл
  снова виден, а структуры там нет. Оверлей — канвас W×H (1 px на тайл, альфа: скрыто 215, разведано 120, видно 0), растягивается со
  сглаживанием (мягкие края), рисуется поверх тел, под полосками HP. Призраки — под оверлеем (поэтому полутемные), без полосок.
- **Скрытие**: рендер не рисует вражеские сущности вне набора и их полоски; снаряды чужой стороны — на скрытых тайлах; эффекты (трассеры,
  взрывы, цифры урона) — если точка начала на скрытом тайле. `pick` (наведение/клик) пропускает невидимых; невидимые враги выпадают из выбора.
  Чат: «вражеский самолёт разбился» — только если точка видна. Деньги врага игроку и так не показываются.
- **ИИ** (`ai/view.ts`): при `fog ≠ off` враги = `computeVisibility(sim, side, fog).entities` (юниты, башни, ПВО); старая проверка
  маскировки осталась. Без памяти. Известно всегда: `enemyHq` (позиция с карты — цель атаки) и кого из своих обстреливают (`attacked`).
- **Перф** (демо 64×36, 426 сущностей, headless Chrome): `computeVisibility` ≈ 0.2 мс (vision и territory), пересчёт UI с памятью и
  оверлеем ≈ 0.6 мс раз в 200 мс; медиана кадра с туманом и без — одинаковая (~16–17 мс, vsync).
- Тесты: `tests/visibility.test.ts` (off, vision и +1, territory, засада/раскрытие/детектор, стройка, футпринт структур, детерминизм,
  ИИ-вид с туманом, `launchWorld`).

### 10b. Простой режим и роли (`rules.infiniteAmmo`, `rules.roles`)
- `infiniteAmmo`: все оружия не тратят патроны (как `def.infiniteAmmo`), подвоз патронов не нужен, `rules.fuel` игнорируется,
  отступление по патронам/топливу не срабатывает. Грузовики возят только стройматериалы (если включены).
- `roles[side]`: `structures` — отклоняются `spawnUnit` и `orderUnits` (охрана тоже, это юниты); `units` — отклоняются `build`
  (и постройки волн этой стороны не трогаем — это сценарий), разрешены `spawnUnit`, `orderUnits`, `research`, `upgradeEntity`, `sell` своих структур.
  Проверка в `applyCommand` (одна функция `roleAllows(cmd, role)`), причина отказа `role`. UI прячет недоступные панели.
- Меню «Простой режим»: (1) готовые уровни `src/content/simple/NN-*.json` — серия «Оборона» (только постройки, классический TD) и серия
  «Штурм» (только юниты против укреплённой обороны врага); (2) «любой мир» — выбрать мир/демо + роль + infiniteAmmo как параметры запуска
  (трансформация мира перед созданием Simulation).

### 10b — решения (реализовано в `core/stats.ts`, `combat.ts`, `economy.ts`, `logistics.ts`, `sustain.ts`, `ai/*`, `ui/simple.ts` (новый), `ui/hud.ts`, `ui/help.ts`, `ui/arcade.ts`, `ui/game.ts`, `render/renderer.ts`, `main.ts`, `i18n/dict-simple.ts` (новый), `tools/gen-simple.mjs` (новый), `tools/gen-arcade.mjs`, `tools/sim-probe.ts`)
- **infiniteAmmo — одна точка**: `stats.hasInfiniteAmmo(ctx, e)` = `rules.infiniteAmmo || def.infiniteAmmo`; ей заменены все проверки
  `def.infiniteAmmo` в ядре (выбор/трата патронов в `combat`, `weaponHasAmmo`, стартовый боезапас `initialAmmo` — пустой, потребители и
  долив `logistics.holdsAmmo`, ёмкость для отступления `sustain.ammoCap` → триггер `ammo` выкл.). `stats.fuelRuleOn(rules)` =
  `fuel.enabled && !infiniteAmmo` — топливо не заводится юнитам (`e.fuel` нет → нет расхода, триггера `fuel`, потребностей, крушений),
  не тратится на выстрел, не отдаётся базой. Заводы при `infiniteAmmo` выпускают только стройматериалы (`materialsAmmoType`), иначе стоят
  (деньги на патроны не тратятся); грузовики возят только материалы. Отступление по HP работает.
- **Выбор патрона при бесконечных**: лучший `vsArmor` против цели (раньше — первый тип; в контенте у бесконечных оружий один тип, баланс
  аркады/демо не изменился — проверено пробником против HEAD).
- **Роли**: `economy.roleAllows(cmd, role)` (экспорт): `structures` отклоняет `spawnUnit` (и запрос охраны), `orderUnits`, `setRally`,
  `releaseSquad`; `units` — `build`; остальное (`sell`, `upgradeEntity`, `research`, `setProduction`) открыто всем. Проверка первой в
  `applyCommand` для обеих сторон, отказ `commandRejected {reason: 'role'}`. Постройки/юниты волн — не команды, роль их не трогает.
- **ИИ**: `AiView.role` (только если не `full`) и `AiView.infiniteAmmo`. ScriptedAi: `units` — не строит ничего (завод, НПЗ, башни, рудники,
  лаборатория, казармы), отряды шлёт и под давлением; `structures` — не шлёт юнитов и не строит казармы, норма башен растёт быстрее
  (`3 + t/30`, до 24), лишние деньги — в локальные улучшения башен; при `infiniteAmmo` не восстанавливает завод, рудники без завода можно.
  В конце все команды фильтруются `roleAllows`. LlmAi: `validateAiCommands` выбрасывает запрещённые ролью (`dropped`), промпт описывает
  `role`/`infiniteAmmo`. Тест: ScriptedAi обеих ролей за обе стороны демо 300 с — ни одной запрещённой команды и ни одного отказа `role`.
- **Пробник**: роль игрока читается из мира (`--role X` / `--enemy-role X` / `--infinite` — перекрыть). `structures`: бот не шлёт юнитов,
  без засад, место башни не требует подъезда грузовика (при infinite), больше башен (до 26) + улучшения (в т.ч. `addWeapon`, без
  `ammoCapacity`) + дешёвые исследования. `units`: «штурмовой бот» — колонны `pushColumn` (2 сета, 3 после 180 с, не дороже ~1600 денег) с
  matchSpeed; отряд обороны, если враг в 12 клетках от штаба и своих там нет/мало; пары штурмовиков через раз (с резервом 250);
  исследования с избытка. В `RESULT` — `role=…/inf roleRej=игрок/враг` (отказы `role`, всегда 0/0).
- **Контент** (`node tools/gen-simple.mjs`; хелперы `subset/makeMap/rules/meta/wave/writeLevels` и раскладка экспортируются из
  `gen-arcade.mjs`, запись аркады — только при прямом запуске, вывод аркады не изменился). Все: `infiniteAmmo`, топливо выкл., без заводов
  и грузовиков, `startAmmo` 1. Юниты без `requiresBuilding` казарм (роль `units` не может их построить; запуск со спавна).
  - **Оборона** (`roles.player = structures`, враг — только волны, победа по волнам, последняя волна ≤ 280 с):
    01 `defense-road` — гнёзда против пехоты и багги; 02 `defense-armor` — пушки против БТР/танков, две дороги; 03 `defense-air` — зенитки,
    одна стоит у штаба заранее (налёт 1 самолёта на 90 с); 04 `defense-missiles` — три дороги, всё сразу, лаборатория, ракеты/оптика/
    зенитные снаряды, улучшения.
  - **Штурм** (`roles = {player: units, enemy: structures}`, `winOnWavesCleared: false` — победа только по штабу): предрасставленные башни
    врага с пониженным HP («полевые укрепления»: гнездо 350, пушка 550, зенитка 400 — иначе 1300-hp пушка разменивает танки многократно),
    маленькие награды за юнитов (крепость не отстраивается на убитых), дорогой медленный ремонт (`rate 0.015`, `0.25`/hp). Волны врага
    лёгкие вначале и сокрушительные к 400–500 с — бездействие проигрывает, без лимита времени. 05 `assault-breach` — пехота/БТР против 3
    гнёзд; 06 `assault-armor` — танки против пушек, враг `ai: scripted` (роль structures) достраивает башни; 07 `assault-two-fronts` —
    две дороги, багги, маскировка (исследование без лаборатории); 08 `assault-air` — свой аэродром, штурмовики/бомбардировщики, у врага
    зенитка у штаба и ИИ, строящий ПВО при виде авиации.
- **Probe** (600 с, сиды 1–3, `--bot` / без действий): 01 победа 280–283 / поражение 197–199; 02 327–357 / 125–128; 03 275–295 / 178–182;
  04 335–348 / 153; 05 143–157 / 364–367; 06 281–300 / 346–354; 07 217–226 / 269–280; 08 185–200 / 222–240. Отказов `role` — 0 у обеих
  сторон. Демо в простом режиме (`--role units|structures --infinite`) ботом не выигрывается (поражение 171 с / «идёт» к 600 с) —
  демо на это не балансировалось.
- **UI**: меню → «Простой режим» (`ui/simple.ts`, стиль списка аркады): две серии (по `roles.player` уровня), прогресс `td.simple.v1 =
  {completed}` (`arcade.loadProgress/markCompleted` получили параметр ключа), открытие как в аркаде внутри серии, «Следующий уровень» —
  в своей серии. «Любой мир»: демо или уровень аркады + роль → `simpleWorld(world, role)` (копия, `infiniteAmmo = true`,
  `roles.player = role`, роль врага как в мире), запуск с опциями меню (туман/победа/волны), человек против компьютера. Уровни простого
  режима запускаются как аркада (ИИ врага из мира, туман из меню). HUD: роль `units` — меню постройки скрыто (и цифры-хоткеи постройки
  в `game.ts`), `structures` — скрыты список юнитов/спавн/точка сбора, приказы (одиночные и группы), «Запуск» у здания и запрос охраны.
  Патроны «∞» в панели и подсказке постройки, справка (`help.ts`: `infiniteAmmo` карточки, топливо и пороги отступления по патронам/
  топливу скрыты), рендер не рисует полосу патронов. Строки — `i18n/dict-simple.ts` (en/ru/uk).
- Тесты: `tests/simple-mode.test.ts` (`roleAllows`, роли в `applyCommand` обеих сторон, волновые постройки при `units`, башня без
  патронов стреляет, демо с infinite: нет патронов/топлива/доставок/отступлений по патронам, заводы стоят; save/load; ИИ и LLM-валидация
  с ролями), `tests/simple.test.ts` (валидность, нумерация серий, infinite/роли/условие победы, свои defs, нет заводов/грузовиков,
  переводы, `simpleWorld`/серии). Хелпер ссылок вынесен в `tests/helpers/world-refs.ts` (общий с `arcade.test.ts`).
- **Ограничения**: роль врага в «любом мире» не меняется (враг-ИИ играет полностью); у уровней простого режима нет отдельного выбора
  тумана; причина отказа `role` в тосте не переведена (как и остальные причины ядра).

## Фаза 11 (2026-12-10): дуэльные карты, генератор карт, баланс сторон

Фидбек игрока: в аркаде постоянно не хватает денег; охранение — хорошо; ремонт охраной — только пехотой (иначе соблазн
просить в охрану одни танки); нужна симметричная карта и генератор случайных карт с настройками; в демо синие/красные — примерно
на равных. Турнир DeepSeek показал: демо решают волны (идут только на синих), у красных нищий старт.

### 11a. Ремонт охраной — способность `repair`
- `UnitAbilitySchema` += `'repair'`. Охранник чинит свою структуру, только если у него есть `repair` (`entityAbilities`). Контент: пехота.

### 11b. Генератор карт (`src/mapgen/`, чистый, детерминированный по seed)
```ts
export interface MapGenOptions {
  seed: number; width: number; height: number;            // 32..128 × 20..96
  symmetry: 'mirror' | 'rotate';                           // зеркально по X / поворот 180°
  lanes: number;                                           // 1..4 дорог между базами
  rivers: boolean; bridges: number;                        // река поперёк с мостами
  obstacles: number;                                       // 0..1 плотность леса/скал
  deposits: number;                                        // месторождений на сторону (+ спорные в центре)
  startMoney: number; income: number;                      // одинаково обеим сторонам
  waves: 'none' | 'mirrored';                              // mirrored — одинаковые волны в обе стороны
}
export function generateWorld(base: World, opts: MapGenOptions): World;   // defs берутся из base, карта/правила/волны — новые
```
- Обе стороны получают одинаковые HQ, завод, НПЗ (если fuel), казарму, 1–2 башни, зоны постройки = свои половины минус нейтральная полоса.
- Террейн — только типы из `base.terrainTypes` (по ролям: дорога, трава, лес/скалы, вода, мост, месторождение — находит по свойствам, не по id).
- Гарантии (проверяются в генераторе, иначе перегенерация с seed+1): связность дорог HQ↔HQ по каждому lane, ground-путь существует,
  `validateWorld` ok, симметрия тайлов и структур точная.
- UI: «Случайная карта» в меню (и кнопка в редакторе): форма опций + seed, превью, «Играть» / «В редактор».
- Готовая дуэльная карта `src/content/duel/01-*.json` (генератор с фиксированными опциями, вручную не правится).

### 11c. Баланс
- Демо: симметричный старт (деньги/доход/здания) и зеркальные волны (или без волн) — синие и красные примерно равны
  (скриптовый ИИ vs скриптовый ИИ на 10 сидах ≈ 50/50).
- Аркада: денег больше (старт/доход/bounty), уровни остаются проходимы ботом, бездействие проигрывает.

### 11d. «Claude играет сам»
- `tools/duel.ts` — пошаговый CLI поверх сохранений (`init` → state-файл; `step <cmds.json> [--sec N]`: загрузить, применить команды
  своей стороны, прокрутить N с со скриптовым/LLM противником, сохранить, напечатать компактный `AiView` + события). Агент-игрок
  играет 2 партии на дуэльной карте против скриптового ИИ и пишет отчёт о том, что в игре неудобно/сломано/дисбалансно.

### 11a/11c — решения (`core/orders.ts`, `ui/help.ts`, `i18n/dict-orders.ts`, `tools/demo-defs.json`, `tools/gen-demo-world.mjs`, `tools/gen-arcade.mjs`, `tools/sim-probe.ts`)
- **11a**: `guardRepair` работает, только если у охранника есть способность `repair` (`entityAbilities`, т.е. и выданная исследованием).
  `UnitAbilitySchema` уже содержала `repair`. Пехота в `demo-defs.json` получила `abilities: [entrench, repair]` — через `subset()` это
  попало в аркаду и простой режим (перегенерированы). Справка: `ABILITIES` += `repair`, ключ `help.ability.repair` (en/ru/uk).
  Тест: охранник без `repair` (scout) не чинит и не тратит деньги.
- **Аркада — деньги** (`gen-arcade.mjs`, `ARCADE_MONEY`, применяется только при прямой записи аркады; простой режим не затронут):
  стартовые деньги и пассивный доход игрока ×1.8, награды (`bounty`) всех юнитов ×1.5 (округление вверх), доход рудника ×1.5;
  деньги/доход врага не менялись. Бот сид 1–3 выигрывает все 10 уровней, бездействие проигрывает (как раньше).
- **Демо — симметрия** (`gen-demo-world.mjs`): карта точно зеркальна по X (`x → 63−x`): тайлы, дороги, месторождения, спавны, структуры
  (угол `x' = W − x − w`), зоны постройки (игрок x<29, враг x≥35, общие полосы у реки сверху/снизу с месторождениями на обоих берегах).
  Река теперь прямая (колонки 31–32). Обе стороны: 750 денег, доход 3.5, одинаковые HQ, завод патронов, снарядный завод, НПЗ, аэродром,
  казарма, рудник на месторождении, зенитка, 2 гнезда и пушка. Каждая волна дублируется волной `side: 'player'` со спавна
  `p_north/p_south/p_main/p_air` (зеркало `e_*`); `winOnWavesCleared: false`. Тест `default-world.test.ts` проверяет зеркальность.
- **Пробник**: в `RESULT` добавлены `hq=игрок/враг` (hp штабов), `str=` (число структур), `spent=` (потрачено по прайсу; в итоговом блоке
  тоже). Для демо у `--bot`/«бездействия» нужен `--ai`, иначе врага-ИИ нет (в мире `ai.enemy` не задан).
- **Результат баланса демо** (900 с, сиды 1–10): ИИ против ИИ — исход всегда «идёт» (скриптовый ИИ пассивен против укреплений; и до
  правок так же), поэтому честность меряем по тратам и структурам: до правок потрачено 8.7k против 2.4k (синие в 3.6 раза богаче,
  структур 22/11 к 900 с); после — 8.8k / 8.5k, структур 399 / 358 суммарно (синие +11 %, синие ≥ красных на 9 из 10 сидов; остаточный
  перекос — порядок обработки/выбор мест, не экономика). HQ всегда целы. Решающего исхода нет и на 1800 с.

### 11b — решения (`src/mapgen/{index,options,terrain,preview}.ts`, `ui/{mapgen-form,randommap}.ts`, `i18n/dict-mapgen.ts`, `tools/gen-duel.ts`, `content/duel/`)
- **`generateWorld(base, opts)` / `generateWorldDetailed`** (последний ещё отдаёт `info`: фактический seed, число попыток, `laneYs`, `hubX`, `centerY`, `zoneWidth`). PRNG — `core/rng.makeRng` поверх «пустого» состояния
  `{rngState}`; тот же (base, opts) → побайтно тот же JSON. `normalizeOptions` зажимает значения в диапазоны; **высота округляется вверх до нечётной**
  (нужна средняя строка для симметрии/дорог), ширина 32..128, высота ≥ 21.
- **Симметрия по построению**: любая запись тайла идёт через `put` (пишет и образ), структуры/споуны ставятся парой по `imageFootprint/imageTile`
  (`mirror`: x→W−1−x; `rotate`: ещё y→H−1−y). Дороги: хаб-вертикаль на x=6 у каждой базы, по одной горизонтали на lane (1–4 строки, симметричны
  относительно средней), ствол HQ→хаб по средней строке; река — вертикальная полоса шириной 2 с синус-меандром (антисимметрична → остаётся рекой при
  `rotate`); дорога поверх воды = мост; `bridges` — **дополнительные броды** (мостовые тайлы + боковые дороги к ближайшему lane), только с рекой.
- **Роли местности по свойствам** (`terrain.ts`): трава = самая дешёвая buildable-не-дорога-не-месторождение; лес = buildable, дороже травы; дорога = самая
  дешёвая `isRoad` (мост = другая `isRoad`, иначе та же); вода/скалы = `groundCost null` (синеватый `color` — вода); руда = `resource`. Нет воды — реки
  отключаются, нет леса/скал — препятствий нет. **Дефы по свойствам** (`pickDefs`): HQ (`kind hq`), завод — больше `produces`, дешевле; НПЗ — только если
  `rules.fuel.enabled` и выбранный завод не делает топливо (самый «узкий» fuel-завод); казарма — дешёвая `barracks`; рудник — `needsResource && income>0`;
  башни — не `locked`, с оружием по земле, две самые дешёвые (по одной с краю фронта у дорог; при 1 lane — по обе стороны дороги); юниты волн — не
  `locked`, не воздух, поведение assault/entrench/raider, три яруса по цене. Нет HQ — `MapgenFatal` (без повторов).
- Зоны постройки: своя половина минус нейтральная полоса (5 тайлов от центра); два **спорных месторождения** в полосе (по зоне для обеих сторон на 2×2) при
  ширине ≥ 48. Свой «безопасный» депозит 2×2 за штабом с готовым рудником, остальные — случайно в своей половине. Споуны: `p_main`/`e_main` у штаба и
  `p_laneN`/`e_laneN` на хабе каждой дороги (`e_` — образ `p_`). Волны `mirrored`: 22 волны с t=45 через 40 с по очереди по дорогам, одинаковые группы
  от `p_laneN` (side player) и от образа `e_laneN` (side enemy), порядок записи — игрок, потом враг. `rules` — копия правил base + одинаковые деньги/доход,
  `winOnWavesCleared false`, `ai.enemy scripted`.
- **Гарантии** (иначе seed+1, до 8 попыток, затем ошибка): `validateWorld`, `checkSymmetry` (тайлы, структуры, споуны), каждый lane — непрерывная дорога
  (BFS по тайлам этого lane) от двери своего HQ до двери вражеского, ground-путь (A* `findPath` на сетке `Simulation`) от двери до вражеского HQ.
  (Путь стартует с тайла-двери: юнит внутри футпринта HQ выйти не может — `occupancy`.)
- **UI**: меню → «Случайная карта» (`ui/randommap.ts`): список дуэльных карт (Играть / В редактор) + форма (`ui/mapgen-form.ts`, общая с редактором) с кнопкой
  «Случайное» для seed и живой миникартой (`mapgen/preview.ts`, canvas); «Играть (за синих)» = человек vs компьютер, ИИ из мира (`worldAi`), туман/победа/волны
  из выбора меню; «В редактор». Опции в `localStorage td.mapgen.v1`. Редактор: «Сгенерировать…» — модалка той же формы; деф-ы берутся из **редактируемого** мира
  (он должен быть валиден), подтверждение — шаг внутри модалки («Заменить мир… → Заменить/Отмена», не `window.confirm`); замена — `store.update('generate', …)`
  на месте, поэтому **откатывается Ctrl/Cmd+Z**.
- **Дуэль** `content/duel/01-crossroads.json` (`npx tsx tools/gen-duel.ts`, вручную не править; **перегенерировать после правок defs демо**): seed 1109, 64×37,
  mirror, 3 дороги, река + 1 брод, obstacles 0.45, 3 месторождения, 800 денег, +3/с, волны mirrored.
- **Баланс (probe, `--ai --ai-player`, 900 с, 50 сидов)**: решающих партий **0/50** (оба скриптовых ИИ обороняются, HQ у обоих 1500/1500; 900 с). Лидер по числу
  структур: игрок 27, враг 18, поровну 5 (среднее +1.4 в пользу синих, ≈ +1% потраченных денег) — не значимо. Контроль — те же карта/сиды, но структуры и
  волны записаны в обратном порядке (id сущностей врага ниже): 40 сидов, 21 : 16, среднее +1.7 — перекос не уходит, значит это не порядок id/спавна.
  Без ИИ (только зеркальные волны на статичных базах, 30 сидов): убито юнитов 4857 : 4801 (синие +1.2%), потеряно структур 12 : 17 — шум. Кандидаты на
  остаточный перекос (не доказаны): тай-брейки по порядку обхода, зеркально-несимметричные в `ai/view.ts` (`sort … a.y - b.y || a.x - b.x`, `spread`) и в
  `pathfinding` (`DIRS` начинается с +x). Ядро не менялось. Чтобы партии заканчивались, ИИ нужен атакующий режим (сейчас шлёт колонны только «на остаток»).

### 11e. ScriptedAi наступает (`src/ai/scripted.ts`, `ai/view.ts`, `ai/types.ts`, `ai/llm.ts`, `core/pathfinding.ts`, `tools/sim-probe.ts`)
- **План**: экономика (рудники после 2 башен) → оборона с потолком (`towerCap`: 2 + время/80, макс. 2, плюс до 2 по «угрозе» — затухающей памяти о врагах у своей половины)
  → набор группы: удар (макс. `dps по классу брони, который носят только структуры × hp / cost²`), эскорт (по dps против войск, не медленнее 0.75 скорости ударных),
  ПВО (если видел авиацию). Юниты покупаются из своих построек и **ждут**: точка сбора (`rules.squads` → `setRally`/`releaseSquad`), иначе приказ `entrench` на месте
  запуска (если ни то ни другое — группа покупается разом). Группа стоимости `target` (1800 + 800·level + 0.3·t) выпускается: `matchSpeed` + `resume`; дальше юниты сами идут по дорогам к штабу.
  Подкрепления идут группами по 30 % target, пока волна наносит урон; «перевес» (моя армия ≥ 1.1 × видимая вражеская + 300) — выпуск без ожидания.
- **Эскалация**: волна погибла, не повредив ни одной структуры, либо 240 с без урона (убыль видимых структур/хп штаба врага) → `level++` (больше группа, исследования с level ≥ 2).
  Топливо: +1 завод топлива на ~10 топливных юнитов (макс. 3), когда ≥ 3 юнитов на исходе. Свои юниты — только те, что AI купил (мирные волны мира не трогает).
- **Вид** (`AiView`): `mine.army` (все наземные юниты: id, def, x, y, held/away; в промпт LLM не идёт), `enemy.structs`/`hqHp`, `rally`, `units[].speed`. Тай-брейки спотов — «ближе к штабу врага» (зеркально-инвариантны).
- **Перекос сторон (найден)**: `nearestRoadTile` брал первый из равных по расстоянию тайлов, а центры чётных зданий лежат на границе тайлов — игрок запускался на магистрали, враг сбоку (+3 тайла пути). Тай-брейк: меньший y, затем меньший |dx|.
  Остаточный перекос ядра: сторона, чьи команды поставлены в очередь первой на тик, получает младшие id и небольшое преимущество; `sim-probe` теперь чередует порядок AI
  (устранено в 11f: порядок больше не влияет).
- **Результаты** (пробник, `--ai --ai-player`, 1200 с): дуэль 20 сидов — 13 решающих (6 побед игрока / 7 врага), 7 не закончились; демо 10 сидов — 7 решающих (3 / 4).
  `--bot --ai` на демо: за 1800 с ничья (бот не берёт штаб, ИИ тоже); аркада 10 с ботом: победа за 360–440 с (сиды 1–3).

### 11f — справедливость порядка (`core/combat.ts`, `movement.ts`, `pathfinding.ts`, `sim.ts`, `tools/sim-probe.ts`, `tests/fairness.test.ts`)
- **Проблема**: системы обходят сущности по возрастанию id (принцип 2), а младшие id получает сторона, чьи команды/спавны
  применены первыми (lockstep всегда ставит игрока первым). Измерено на зеркальных армиях с переставленным порядком создания
  (6×6, 100 сидов): hitscan 52:48 при «игрок первый» и 18:82 при «враг первый».
- **Причины и исправления**:
  1. *Hitscan сразу наносил урон* — младший id убивал цель до её выстрела. Теперь попадания hitscan и `onFired` (раскрытие засады)
     копятся и применяются в конце прохода боя; пачка попаданий — сначала урон всем, потом смерти (`impactAll`, `applyDamage(…, dying)`),
     так что источник попадания (метка опасности «не авиация») не зависит от порядка. То же для снарядов, долетевших за тик.
  2. *Движение по очереди*: младший юнит делал шаг, старший видел его уже ближе и останавливался раньше (зеркальная пара
     расходилась на шаг). Теперь `updateUnits` откладывает новые позиции до конца прохода.
  3. *Пути не зеркальны*: центр чётного здания (штаб 2×2) лежит на границе тайлов, `floor` брал правый/нижний тайл — цель врага
     и игрока была разной (на дуэли ~40 % зеркальных пар путей различались). Теперь точка на границе берёт тайл со стороны
     другого конца пути (`tileOf`). Порядок `DIRS` в A* проверен — на зеркальных парах пути и так совпадают.
  4. *Команды двух сторон в одном тике* (спорные тайлы — общие зоны у месторождений): применяются не в порядке очереди, а сначала
     сторона `coinSide(state)` — детерминированная монета из (`rngState`, `tick`) без сдвига RNG (сейвы/реплеи точны, нового состояния нет).
     Она же решает исход, если оба HQ пали в один тик (раньше — всегда поражение игрока; ничьей в контракте `Outcome` нет).
- **Не трогали** (не дают стороне систематического преимущества): общий поток RNG (кто тянет первым — зависит от id, но в среднем
  честно), логистика/стройка/отступление (только своя сторона; `dangerView` считается лениво, но наблюдатели — свои).
- **Проверка**: `tests/fairness.test.ts` — зеркальные бои с обоими порядками создания (50 сидов, допуск ±15), одновременная
  стрельба, зеркальные пути, спорный тайл, сейв посреди боя. `sim-probe --order player-first|enemy-first` фиксирует порядок
  AI (по умолчанию чередует); после 11f оба порядка дают одинаковые партии.
- **Дуэль** (`--ai --ai-player`, 1200 с, сиды 1–20, победы синих : красных : не закончено): до — `player-first` 4 : 7 : 9,
  `enemy-first` 3 : 7 : 10; после — оба порядка 2 : 5 : 13, партии побитово совпадают. На 60 сидах после: синие слева 11 : 17,
  та же карта со сменой сторон (синие справа) 18 : 11 — по метке стороны перекоса нет (29 : 28), остаток «правая база»
  35 : 22 статистически не значим (p≈0.1); кандидаты вне ядра — тай-брейки `ai/view.ts` по x, в ядре — `overshootPoint` (+90° раньше −90°, только авиация).


## Фаза 12 (2026-12-10): бездорожье и местность, приказы движения, очередь, фиксы плейтеста, большие карты, миникарта

Источник: плейтест агента (2 партии на дуэли) + запрос игрока: «танки/пехота/грузовики могут ехать вне дорог, но медленнее, тратя
больше топлива; местности, непроходимые для техники (горы, болота, реки); карты больше + миникарта».

### 12a. Местность и проходимость (core: pathfinding/movement/logistics/sustain/grid)
- `UnitDef.mobility` (`foot|wheeled|tracked`, по умолчанию road→wheeled, ground→tracked); `TerrainType.moveCost {foot,wheeled,tracked}`
  (множитель; `null` — непроходимо; нет колонки → дорога 1, иначе `groundCost`). Хелперы в `core/terrain.ts`:
  `unitMobility(def)`, `tileCost(grid, defs, mobility, x, y): number|null` (структуры по-прежнему непроходимы).
- Движение: скорость на тайле = `speed / cost`, топливо = `fuelUse × cost` за тайл (по фактическому смещению). Air — как раньше.
- Путь: A* по времени (cost × длина шага), 8-связность без срезания углов, отдельный кэш на mobility. `findPath(grid, defs, mobilityOrAir, from, to)`.
  Старое `movement: 'road'` больше не значит «только по дорогам» — дорога просто дешевле. Производительность: карты до 160×100,
  сотни юнитов — кэш путей по (mobility, from, to, grid.version) + ограничение числа A* за тик (очередь, остальные ждут тик) — замерить.
- Логистика: грузовики (wheeled) тоже ездят по бездорожью по тем же правилам; `maxServiceDistance` — по стоимости пути.
- `canPlace`: без изменений (buildable). Мосты/броды — это просто террейн с moveCost.

### 12b. Приказы и очередь (core: orders.ts/economy.ts/sustain.ts)
- `orderUnits`: `move {x,y,attack}` (attack-move — бьёт встречных; обычный move — только отвечает огнём на ходу, не останавливается),
  по прибытии — стоит и держит точку; `hold` — стоять где стоит; `resupply` — `retreatReason='order'`, едет на базу, пополняется до 100%
  (патроны, топливо, hp при baseRepairRate), затем возвращается к прежнему приказу/месту. `spawnUnit.hold` — новый юнит сразу держит точку выхода.
- Очередь `SideState.queue` (≤10): `queue {cmd}` / `unqueue {index}`; каждый тик первая команда выполняется, если хватает денег
  (иначе ждёт; отказ по другой причине — `commandRejected` и удаляется). Роли/валидация — как у обычных команд.
- Логистика: `entity.supplyBlocked` — потребителю нужен подвоз, но все маршруты закрыты опасностью (для UI). Порог обслуживания юнитов
  с приказом `hold`/`guard` — пополнять до полного, не только при ≤ resupplyThreshold (стоящие резервы).
- Авто-производство: базовая доля только типам, которые использует хоть одна своя сущность (оружие/топливо при fuel/материалы при materials).

### 12c. Фиксы плейтеста
1. Отступающий юнит без топлива, не доехавший до базы, застревал навсегда. Теперь: стоит без движения и без назначенного грузовика
   `maxWait` с → получает приказ `hold` на месте (воюет тем, что есть, ждёт заправщик — hold-юниты грузовики пополняют до полного);
   такой юнит без топлива не блокирует победу по волнам.
2. Грузовики-сироты без депо стоят вечно: переходят к ближайшему своему заводу (новый `homeId`), если есть; иначе стоят.
3. `Simulation.loadState` теряет очередь команд: сохранять/восстанавливать (или явно документировать и проверять в game/net).
4. В view/AiView и UI: исследование с `requires lab` помечено.

### 12d. Контент, баланс, карты (после 12a/12b)
- Террейн: горы (техника нет, пехота медленно), болото (техника нет/очень медленно, пехота медленно), река (никто, кроме мостов/бродов;
  пехота вброд медленно?), лес (техника медленно), поле. Пехота foot, грузовики/БТР/багги wheeled, танки tracked.
- Карты больше (демо и дуэль 96×64 или больше), генератор — горы/болота/реки + размеры до 160×100.
- Баланс по плейтесту: топливо БТР/танков больше или fuelPerShot меньше; 2 грузовика у НПЗ; танк дешевле/толще, БТР дороже; авиация
  живучее или зенитка дороже; ремонт HQ ≈0.5%/с или задержка 20 с.

### 12e. UI (после 12a/12b): миникарта (клик — перейти, рамка камеры, туман), приказы move/attack-move/hold/resupply,
  галочка «держать при выходе», очередь постройки (shift-клик ставит в очередь, список с отменой), индикатор «снабжение перекрыто»,
  пометка «нужна лаборатория». ИИ: использовать move/attack-move для выбора направления, возвращать армию на защиту HQ, менять
  направление после неудачной атаки, очередь.

### 12f. Tower defense остаётся отдельной механикой
Решение игрока: TD-режим сохраняем как самостоятельную игромеханику («обрезать проще, чем нарастить»). Всё RTS-новое — включаемо
правилами мира, пресеты задают режим:
- `rules.offRoad` (по умолчанию true): false = классический TD — юниты с `movement: 'road'` ходят только по дорогам (старая семантика),
  `ground`/`air` как раньше. Аркада 01–04 и серия «Оборона» простого режима — `offRoad: false`.
- Остальные RTS-механики уже выключаемы: fuel, retreat, squads, orders (через abilities), guards, repair, fog, roles, infiniteAmmo.
- Позже: явный пресет «режим TD / RTS» в меню и редакторе (набор правил одной кнопкой).

### 12b / 12c.1 / 12c.4 — решения (`core/orders.ts`, `sustain.ts`, `economy.ts`, `logistics.ts`, `sim.ts`, `movement.ts` (1 строка), `ai/view.ts`, `ai/types.ts`, `i18n/reasons.ts`; тест `tests/orders12.test.ts`)
- **move / attack-move** (`orders.updateMove`, путь — `movement.computePath`, перепрокладка при смене `grid.version`, недостижимо → ждёт
  `idle` и пробует раз в 1 с): обычный move не останавливается (оружие стреляет по всему в дальности — это делает combat), attack-move
  наземных стоит в `engaging`, пока `engageableTarget` что-то видит (юниты и структуры), потом едет дальше; авиа не останавливается.
  Конец пути (точка или край дороги) → `arrived = true`: наземные стоят (`idle`), авиа кружит (точка ↔ точка в 3 тайлах по курсу).
  `updateOrderedUnit` получил необязательный `spatial` (movement передаёт).
- **hold** — `{x, y}` = где стоял при приказе; без движения; сбитый с места (после пополнения: `pathVersion` сброшен) — один раз едет
  обратно (дальше 0.25 тайла), где кончился путь — там и стоит. `spawnUnit.hold` — то же в точке выхода (охрана `guardId` важнее).
  move/hold снимают охрану/окоп; отступающих (кроме `resupply`) пропускают, никого → `units are retreating`; точка вне карты — отказ.
- **Отступление** теперь сохраняет move (→ `arrived=false`) и hold и возвращает к ним после перевооружения (как охрану); entrench/ambush
  по-прежнему снимает (9b).
- **resupply** (`sustain.beginResupply`): ближайшая база по правилам 8a, `retreatReason='order'`, события `retreat` нет (в контракте
  события нет `order`); работает и при `rules.retreat.enabled=false`. Нет базы → юнит пропущен, никого → `cannot resupply`.
  Возврат — `resumeReady`: патроны и топливо 100 % (±1e-6), hp полный только если `baseRepairRate > 0`; событие `rearmed`.
  «Прежний приказ/место»: move → `arrived=false`; entrench/ambush → `dug=false`, `digLeft=digInTime` (едет и окапывается заново);
  hold — едет на свою точку; **без приказа и охраны → attack-move к месту, где стоял** (и держит его — не уходит в наступление).
  `maxWait` без получения / база пропала и другой нет → поездка отменяется (к приказу), с карты не уходит. Приказ move/hold отменяет поездку.
- **Очередь** (`economy.updateQueue`, вызывается из `sim.step` сразу после команд тика, стороны в порядке `coinSide`): в очередь —
  только `build/research/spawnUnit/upgradeEntity` своей стороны (`cannot queue this command` / `not your command`), роль проверяется
  при постановке и выполнении (`role`), > 10 → `queue is full`; `unqueue` с неверным индексом — `invalid queue index`. Голова выполняется
  обычным `check`: `not enough money` — ждёт, другая причина — `commandRejected` и удаляется, пробуется следующая; успешно — не больше
  одной команды за тик. Пустая очередь — поле удаляется. Сейв точный (`SideState.queue`).
- **supplyBlocked** (логистика): ставится потребителю, когда опасность отклонила маршрут к нему (`tryNeed`, загружающийся/едущий грузовик
  развернулся); снимается, когда к нему отправлен грузовик или ему больше ничего не нужно (`isConsumer`) — флаг «залипает», пока
  ни один свободный грузовик не перепроверил (раз в `DISPATCH_INTERVAL`).
- **Резерв до полного** (`logistics.topsUp`): hold, move с `arrived`, охрана, поездка `resupply` — патроны и топливо заказываются при
  любом недоборе (не по `resupplyThreshold`).
- **Авто-производство**: базовая доля `storage / n` только типам, которые сторона использует (`usedTypes`: типы оружий своих сущностей,
  держащих патроны (`holdsAmmo`), топливо при `fuelRuleOn`, материалы при `construction.materials`); тип без доли и без запросов не
  выпускается вовсе (раньше склад добивался любыми типами). Закреплённый тип и однотипные заводы — как раньше. Тесты `economy9` обновлены.
- **12c.1**: отступающий, который не сдвинулся и к которому не едет грузовик `maxWait` с (счётчик `rearmIdle`, общий с ожиданием на базе),
  получает `hold` на месте; `retreatReason` остаётся (глушит свой триггер), `resupply` просто отменяется. Наземный юнит с hold и пустым
  баком не отступает (некуда; ждёт заправщик). `outOfBattle` += наземные с пустым баком — не держат победу по волнам.
- **12c.4**: `AiResearchInfo.needsLab?: true` — только пока исследование упирается в отсутствие своей достроенной лаборатории
  (поле опционально ради бюджета размера `AiView`).
- UI (12e) пока не показывает move/hold: `ui/orders.unitOrderStatus` и маркеры рендера видят только entrench/ambush.

### 12a / 12f / 12c.2 / 12c.3 — решения (`core/terrain.ts` (новый), `pathfinding.ts`, `movement.ts`, `logistics.ts`, `sustain.ts`, `construction.ts`, `sim.ts`; тест `tests/terrain.test.ts`)
- **Режим пути** (`terrain.PathMode`): `foot|wheeled|tracked` (mobility, `unitMobility`), `air`, и легаси `road`/`ground` — при
  `rules.offRoad = false` юнит ходит своим `movement` побитово как до фазы 12 (проверено пробником: демо/аркада 02/10 с `offRoad:false`
  дают те же RESULT, что до изменений). `pathMode(rules, def)` выбирает; `findPath(grid, defs, mode, from, to)` — `mode` заменил
  `movement` (старые строки `'road'|'ground'|'air'` — валидные режимы, вызовы ai/view, sim-probe, mapgen не менялись).
- **Стоимость тайла** (`terrainCost`/`tileCost`): колонка `moveCost[mobility]`; нет колонки → дорога 1, иначе `groundCost`
  (у легаси-дороги `groundCost` 0.7 в mobility-режиме не действует — там 1); `null` — непроходимо; структуры непроходимы.
  Легаси `road` — только дороги (1), `ground` — `groundCost`.
- **A\***: по времени (cost входа × длина шага), 8-связность без срезания углов, эвристика octile × мин. стоимость режима. Проходимы
  также стартовый тайл, **футпринт, в котором юнит стоит** (выход из здания запуска; раньше юнит в центре 3×3 застревал) и футпринт
  цели. Зеркальное правило концов (11f, `tileOf`) и порядок `DIRS`/тай-брейк кучи — прежние, легаси-пути совпадают со старыми (600/600).
  Ускорение: стоимости террейна по режиму — `Float64Array` на сетку (террейн не меняется), буферы g/parent/closed переиспользуются
  со «штампом» поколения, куча на typed arrays. Кэш путей — по (mode, from-тайл, to-тайл, `grid.version`), до 4000 записей; чистая
  мемоизация (результат от неё не зависит). `pathStats` — только счётчики для профилирования.
- **Бюджет путей** (`movement.PATH_BUDGET` = 32 на тик): наземные юниты в `updateUnits` (цель, точка сбора) и отступающие в sustain берут
  «жетон» (`takePathRequest`); без жетона едут по старому пути, а без пути ждут тик. Считаются **запросы, а не промахи кэша** —
  зависит только от состояния (сейвы/реплеи точны); счётчик живёт один тик (WeakMap по `GameState`). Логистика, стройка и приказы (orders.ts)
  не ограничены — им помогает кэш. Порядок — по возрастанию id (принцип 2); по 11f перекоса нет: ждущий едет по старому пути.
- **Замеры** (Node 26, M-серия; 160×100, трава/лес/болото/скалы, дороги сеткой, `tests/terrain.test.ts` + разовый бенч):
  A\* через всю карту — легаси ground 0.35 → 0.17 мс, легаси road 0.13 → 0.045 мс, mobility-режимы 0.9–1.2 мс (эвристика слабее:
  мин. стоимость = дорога 1). 300 свежих юнитов: 300 поисков за первые ~10 тиков, ~24 мс/тик; дальше тик ≈ 2 мс (p95 1.5 мс),
  пик при смене `grid.version` (все перепрокладывают) ≈ 55–65 мс (32 поиска). Следующий шаг при нужде — поле потоков к общей цели (HQ).
- **Движение** (`moveAlongPath`): бюджет тика `speed × dt` тратится как `расстояние × cost` тайла, по которому юнит едет (шаг режется на
  границах тайлов; тайл на границе — в сторону движения; внутри футпринта/на непроходимом — стоимость террейна, иначе 1). Топливо =
  потраченный бюджет × `fuelUse` (т.е. `fuelUse × cost` за тайл), бак ограничивает бюджет. Air и легаси-режимы — без множителя.
  Одновременность 11f не тронута (позиции применяются после прохода).
- **Логистика**: грузовики ездят своим режимом; точка обслуживания в mobility-режимах — центр цели (едет, пока не окажется в
  `SUPPLY_RADIUS`), легаси road — ближайшая дорожная клетка как раньше. Спавн грузовиков/инженеров и запуск road-юнитов из зданий —
  по-прежнему на ближайшей дороге (дешевле всего; `atHome` по дорожной клетке остаётся). `maxServiceDistance` — стоимость пути
  (`routeCost`: длина сегмента × стоимость тайла, куда он ведёт; легаси — длина), отсечка по прямой × мин. стоимость. Инженеры
  mobility-режимов идут к стройке (радиус 1.5), легаси road — к дороге (радиус 3). danger.ts не менялся (маршруты — те же точки).
- **12c.2**: грузовик без живого `homeId` в начале своего хода берёт ближайший свой достроенный завод (по прямой, равенство — меньший id)
  домом; в `trucks` завода не добавляется (флот завода и его пересборка не меняются). Нет завода — сирота, как раньше.
- **12c.3**: `loadState` **сохраняет** очередь ещё не применённых команд (применятся на следующем шаге загруженного состояния);
  очередь не входит в `GameState` — кто сохраняет между `enqueue` и `step`, берёт `Simulation.pendingCommands()` (копия).
- **Тесты, ожидавшие «только по дорогам»**, переведены на `offRoad: false`: movement «road unit follows the road», logistics «does not
  serve a tower farther than SUPPLY_RADIUS from any road», combat «splash…» (ползущие манекены), construction «several trucks deliver
  materials in parallel» (длинные рейсы). Контент пока только с `groundCost`: в демо с `offRoad` (по умолчанию) road-юниты режут по траве
  (трава = скорость дороги) — пробник `--bot --seed 1`: демо ничья 600 с → победа 592 с, аркада 10 победа 416 → 469 с.

### 12e UI — решения (`ui/minimap.ts`, `ui/terrain-info.ts` (новые, чистые хелперы + класс Minimap), `ui/orders.ts`, `ui/hud-orders.ts`, `ui/hud.ts`, `ui/game.ts`, `ui/dom.ts`, `ui/help.ts`, `ui/help-view.ts`, `ui/style.css`, `render/renderer.ts`, `i18n/dict-ui12.ts` (новый); тест `tests/ui-12e.test.ts`)
- **Миникарта** (`M` — показать/скрыть, запоминается в localStorage): оверлей справа внизу левее сайдбара, ≤220×150 px с сохранением пропорций
  (карта 160×100 → 220×137). Террейн — 1 px/тайл в offscreen-canvas, перерисовка при смене `grid.version` / сетки; база (террейн + оверлей
  тумана из `FogOfWar.renderView().overlay` + точки) пересобирается раз в 200 мс, рамка камеры — каждый кадр. Точки: структуры — квадрат по футпринту
  (мин. 3 px), юниты 2–3 px; чужие — только `fog.sees`, чужие структуры вне видимости — «призраки» (ghosts, alpha 0.55). ЛКМ/перетаскивание —
  камера; ПКМ при выбранных своих юнитах — `move` туда (Shift — attack-move). Курсор crosshair, когда ПКМ даёт приказ.
- **Приказы**: кнопки Идти / Атака-марш / Держать / Пополниться в панели приказов (над скоростью). Идти/Атака-марш — режим «клик по точке»
  (`OrderPick` `move`/`attackMove`; Shift сохраняет режим). ПКМ по карте при выбранных своих юнитах = move, Shift+ПКМ = attack-move (если активен режим
  карты/стройки/точки сбора или нет приказуемых — ПКМ отменяет, как раньше). Горячие клавиши: **G** идти, **Q** атака-марш, **X** держать, **R** пополниться
  (A/W/S/D заняты сдвигом камеры), **M** миникарта; Shift+цифра — постановка постройки в очередь. Подсказка управления дополнена (`hud.keys12`, полный
  текст в `title`). Состояние на юните: теги (`motionStatus` в `orders.ts`: идёт/атака-марш в (x, y), держит точку, держит позицию, пополняется),
  значки на карте (› идёт, ✱ атака-марш, ■ держит, ↺ пополняется), у выбранных — пунктир к точке приказа + флажок; кольцо-пинг при выдаче приказа.
  Пополнение = `retreatReason === 'order'` (+ ключ `reason.order`).
- **«Держать при выходе»**: чекбокс над списком юнитов и в блоке «Запуск» выбранной постройки; `spawnUnit.hold: true` (не для supply/engineer);
  значение живёт в `Hud` (на время игры; рестарт сбрасывает).
- **Очередь**: Shift-клик по кнопке юнита / исследования / улучшения / запуска = `queue {cmd}`; Shift-клик по постройке (или Shift+цифра) включает режим
  «в очередь»: каждый клик ставит `queue{build}` (режим остаётся до Esc/ПКМ), призрак не требует денег, очередные постройки рисуются пунктиром с номером.
  Кнопки без денег больше не `disabled` (класс `poor`): обычный клик — тост «Shift-клик ставит в очередь». Полоса очереди (`queue-strip`, внизу по центру):
  чипы (цвет, имя, цена), клик = `unqueue`, метка «ждёт денег: ещё N$» у первого. `btn()` теперь передаёт MouseEvent в обработчик.
- **Индикаторы**: `supplyBlocked` — оранжевый значок «⊘» у полос (только своим) + тег «снабжение перекрыто» (юниты и постройки, панель и группа);
  исследования, которым нужна лаборатория (`needsLab`: в мире есть lab, у стороны нет достроенной), — отключены, пометка «нужна лаборатория».
- **Местность**: тултип у курсора (не над сущностью, не в режиме стройки): название тайла, цена по foot/wheeled/tracked (`×N` / `✗`), флаги дорога/нельзя строить/
  месторождение. Справка юнита: строка «Проходимость» (mobility + местности с ценой ≠ 1; не для air и при `rules.offRoad = false`).
- **Ограничения**: тултип и подсказки идут по `terrainTypes[].moveCost` без учёта `offRoad:false`; миникарта не показывает точку сбора/спавны; ПКМ по
  врагу = обычный move (отдельного приказа «атаковать цель» в core нет).

### 12d — решения (`tools/demo-defs.json`, `tools/gen-{demo-world,arcade,duel}`, `src/mapgen/*`, `src/content/*`; тесты `mapgen`, `default-world`, `ai`)
- **Террейн** общий для всех миров: `terrainTypes` теперь лежит в `demo-defs.json` (gen-arcade/gen-simple/gen-demo-world берут оттуда). 9 типов, `moveCost`
  foot/wheeled/tracked (1 = дорога): дорога и мост 1/1/1; трава 1.2/1.8/1.5; лес 1.8/3.5/2.5; **горы** (`mountain`, char `#`, бывшие `rock`) 3.5/—/— (техника
  не пройдёт); **болото** (`swamp`, `s`) 3/—/4; **река** (`water`) никто; **брод** (`ford`, `w`) 3/—/3 (пехота и танки, колёсные — только по мостам); руда как трава.
  `groundCost` остался легаси-запасным (горы null, болото 4, брод 3, дорога 0.7). Юниты: infantry `foot`; apc/buggy/supply_truck `wheeled`; tank `tracked`.
- **`rules.offRoad`**: `false` — аркада 01–05, 07, 08 (классический TD с башнями/засадой по дорогам) и простой режим «Оборона» 01–04; `true` — аркада 06, 09, 10 и «Штурм»
  05–08 (там игрок водит юниты). Множество `RTS_LEVELS` в `gen-arcade.mjs`; демо/дуэль/mapgen — по умолчанию `true`. Пробник (бот сид 1–3, бездействие): все 18 уровней
  как до правок (бот побеждает, бездействие проигрывает; исключение прежнее — `04-defense-missiles` сид 2 проигрывает и до правок); время побед сдвинулось на ±10 %.
- **Демо 96×64** (`gen-demo-world.mjs`), зеркало по X: река x 46..49 (3 моста по y 12/31/51, 2 брода по y 21–22 и 41–42), каньон из гор вокруг главной дороги, хребты и болота
  между дорогами (обходы для пехоты/танков; колёсные только по дорогам), контестные месторождения у краёв реки; зоны игрок x<45 / враг x≥51. `maxServiceDistance` 40 → 90.
  **Дуэль 96×65** (`gen-duel.ts`: seed 1109, 3 дороги, 2 брода, `mountains 0.6`, `swamps 0.3`, 4 месторождения). Обе перегенерируются: `node tools/gen-demo-world.mjs && npx tsx tools/gen-duel.ts`.
- **Mapgen**: опции `mountains`/`swamps` (0..1, по умолчанию 0.4/0.3) — цепочки пятен вне базы (дороги кладутся поверх, поэтому линии остаются проходимыми); `bridges` теперь
  **броды** (`ford`, не дороги; без ford-террейна — как раньше мосты); размеры до 160×100 (высота нечётная ≤ 99); роли местности по `moveCost` (`terrainRoles`: `rock`=горы, `swamp`, `ford`);
  гарантии: путь от двери HQ до вражеского HQ для **foot/wheeled/tracked** + споуны проходимы для каждой mobility (иначе seed+1); `maxServiceDistance` ≥ 0.9·ширина.
  Форма UI (`mapgen-form.ts`) пока не показывает `mountains`/`swamps` (поля с дефолтами).
- **Баланс**: БТР fuel 90→140, cost 110→140; танк fuel 80→120, cost 300→240, hp 700→850; штурмовик hp 180→320; НПЗ 2 грузовика; ремонт демо/дуэли/mapgen `delay 15, rate 0.007`
  (HQ ≈ 10 hp/с вместо 30; аркада/простой не менялись).
- **Результаты** (скриптовый ИИ vs ИИ, `--ai --ai-player`, 1500 с, 20 сидов, ИИ из HEAD): демо 0/20 решающих, дуэль 4/20 (2 : 2); на старых картах было 6/10 и 9/10. Причина — не карта и не
  юниты (проверены варианты: старые статы, старый ремонт, без гор/болот, без доп. башен, без волн, больше денег), а ИИ: армия копится у базы (в дуэли ~40 танков с приказом `hold`
  у двери штаба), группа не уходит. Без волн ещё статичнее. Решающей доля вырастет, когда ИИ научится выпускать армию на больших картах. Бот `--bot --ai`: ничья (как в 11e), бездействие проигрывает.
- **Производительность** (нагруженная машина, load ≈ 10): демо ≈ 12 с, дуэль 96×65 ≈ 21 с (старая 64×37 — 14 с), mapgen 160×100 ≈ 16 с на 1000 с партии (2 ИИ); генерация карты 160×100 — единицы мс.
- Тесты: `ai.test.ts` — лимит размера `AiView` 4608 → 4864 и таймаут 60 с двум дуэльным тестам; `default-world.test` — fuel танка ≤ 130; `mapgen.test` — mobility-гарантии, 160×100, роли.

### 12e AI — решения (`ai/scripted.ts`, `ai/lanes.ts` (новый), `ai/view.ts`, `ai/types.ts`, `ai/llm.ts`, `tools/sim-probe.ts`; тесты `tests/ai.test.ts`)
- **Полосы атаки** (`lanes.ts`, `AiView.lanes`, ≤3, только при `rules.offRoad !== false`): режим пути — по самому дорогому наземному бойцу (`pathMode`). Прямой маршрут HQ→HQ (`findPath`, `routeCost`) + обходы через
  одну путевую точку — проходимый тайл грубой сетки 16×16 (симметрична; `nearestPassableTile`); обход оставляют, если ≤1.8× дороже лучшего и делит <50 % длины с уже выбранной
  полосой. Ничья по цене (±4) → точка ближе к вражескому HQ, потом y (зеркально-инвариантно). `AiLane {w?, c, t?}`: `c` — цена маршрута, `t` — суммарная цена видимых вражеских башен, чья дальность
  покрывает полосу. Геометрия кэшируется по `grid.version` и 30 с игрового времени. Выбор: `c·(1 + (t−tмин)/800 + 0.8·провалы)`, провал затухает с периодом 600 с.
- **Волна**: `Wave {ids, n0, lane, wps, wp}`. Запуск: `matchSpeed`, затем прямая полоса → `resume` (обычный штурм: пехота-«entrench» окапывается у структур), иначе `move attack:true` в путевую точку,
  дойдя (≥60 % юнитов) — `resume`; отставших (после `resupply`, `arrived`) досылает. Волна, у которой осталось ≤30 % состава, — провал: полоса помечается (вес 1, 0.5 если враг при этом терял структуры/HP штаба;
  волны <4 юнитов не считаются), `level++` без прогресса; остатки едут к своему штабу (`move attack`).
- **Резерв и оборона**: куплено → ждёт дома (`spawnUnit.hold`; кто умеет `entrench` — окапывается вместе, без `hold`: эмпирически на аркаде 10 бот с `hold`-резервом не побеждал, окопанные юниты прикрывают
  штаб лучше и не «дожимаются» логистикой до полного). Угроза = попадание по HQ/ключевому зданию или ≥2 вражеских юнита в моей зоне: `attack-move` к ней резерва + походных юнитов, которые ближе к дому, чем к цели,
  пока стоимость отряда не ≥1.5× врага (при ударе по ключевому зданию — все); отбой через 15 с — `hold` на месте. Пока идёт оборона, новые волны не выпускаются.
- **Размер удара**: цель `target` как раньше, но реально группа растёт до `1.3×(видимая армия врага + ½ башен лучшей полосы)+200` (≤2.5×target); ушёл бы вслепую — не уходит; через 400 с без запуска идёт и так.
- **Пополнение**: юнит с ≤25 % БК или ≤30 % топлива (`AiArmyUnit.lw`) получает `resupply` (откат 40 с; резерв в первые 120 с оставляют грузовикам).
- **Очередь**: недоступная башня обороны ставится `queue{build}` (если цена ≤ деньги + 60 с дохода, ≤2 в очереди), её цена вычитается из бюджета (`view.queue`), лишняя при сжавшемся лимите — `unqueue`;
  исследование «почти по карману» — `queue{research}`.
- **AiView**: `lanes` (≈100 Б), `queue: string[]` («build:def:x:y»), в `army` — `o` (h/m/a/e/g), `arr`, `lw` (армия в промпт LLM не идёт). Лимит размера не менялся.
- **LlmAi**: валидация и промпт для `orderUnits move/hold/resupply`, `spawnUnit.hold`, `queue` (внутренняя команда проверяется без денег), `unqueue`; JSON-схема дополнена.
- **Пробник**: строка `ai stats (lane failures / recalls / resupplies)`.
- **Результаты** (пробник, мапы после 12d, 1500 с, 10 сидов): `--ai --ai-player` — дуэль 1/10 решающих (враг), демо 0/10 (HEAD-ИИ на тех же картах: дуэль ~4/20, демо 0/20, т.е. **цель «решающих большинство» не достигнута**);
  аркада 10 с ботом — победы 494 / 489 / 645 с (сиды 1–3, как у HEAD); `--bot --ai` на демо — ничья; 0 отклонённых команд за 600 с (тест). Тесты: 474/474.
- **Что выяснено**: стоят обе стороны. Оба ИИ копят у баз огромные резервы (видимая армия врага 3–9 тыс. при группе 2–4 тыс.), волны в 8–20 юнитов гибнут у башен и резерва без прогресса. Отключение обороны, пополнения,
  выбора полос, «перевеса» (`OUTWEIGH`/`MAX_GOAL`) решающей долей не меняет (проверено 8 сидов на вариант) — упирается в симметричный дефицит наступательного преимущества, не в баги приказов.
  `hold`-резерв вместо окопа ломает аркаду 10 (бот не побеждает за 900 с), поэтому окапываются те, кто умеет. Следующие шаги: удар по логистике/экономике врага (рейдеры, грузовики), атака в обход
  башен через осаду по одной постройке, ограничение накопления резерва (продавать в экономику/башни), общий «всё на штаб» после долгого простоя (сейчас — только `STALL_AFTER` 400 с).

## Фаза 13 (2026-12-10): стройка где угодно бригадами, производство по времени, полевые склады, скрытые позиции, атака цели, фиксы плейтеста #2

Решения игрока после плейтеста #2:
- Топливо/патроны НЕ облегчаем: «чтобы добраться до базы, надо пару раз танк заправить и патроны подвозить постоянно — в том и
  разница от обычной RTS; хочешь нападать — спланируй логистику». Значит наступлению нужны полевые склады по ходу атаки,
  а обороне — замаскированные позиции для охоты на логистику.
- Строить можно на любой территории (в RTS-мирах `buildZones` пустые), но стройка дольше и требует бригады: несколько
  строителей-пехотинцев (способность `build`) + стройматериалы, привезённые грузовиками (`rules.construction.materials`).
  Стройка на чужой территории = беспрепятственно возить материалы, а там могут быть скрытые позиции.
  После постройки строители автоматически становятся охраной здания.
- Производство техники не мгновенное (`UnitDef.produceTime`), пехота — с минимальной паузой.

### 13a. Бригады и стройка (core: construction.ts, logistics.ts для материалов, orders.ts construct)
- `rules.construction.crews.enabled`: стройка идёт, только пока на площадке работают строители (юниты с `build`, в радиусе ~1.5 от
  футпринта, `Entity.buildingAt = siteId`); скорость = min(n, def.crew)/def.crew от базовой (`buildTime` — при полной бригаде).
  С `materials` прогресс также ограничен доставленными материалами (как сейчас).
- `recruit`: свободные строители (без приказа, не охрана, не в отступлении) назначаются на новые площадки — ближайшие, до crew,
  по порядку площадок (id) — детерминированно. Ручной приказ `orderUnits construct {siteId}` (добровольцы сверх crew не ускоряют).
- `guardAfter`: по завершении строители становятся охраной (`guardOf`, до `rules.guards.maxPerStructure`), остальные свободны.
- Строители на площадке — боевые юниты (отстреливаются), не уходят без приказа; брошенная площадка (0 строителей) просто стоит.
- `ConstructionRules.crews.enabled=false` — всё как раньше (TD/аркада).

### 13b. Производство по времени (core: economy.ts spawnUnit, sim)
- `rules.production.enabled`: `spawnUnit` списывает деньги сразу и кладёт `ProductionItem` в `SideState.production` (≤ maxQueue);
  площадка выпуска (`site`) — здание выпуска (fromId / requiresBuilding / ближайшие барак/аэродром/HQ — как сейчас решает
  spawnUnit) или spawnId. На каждой площадке отсчитывается только первый элемент; по 0 — юнит появляется (как обычный spawnUnit,
  с hold/guardId), событие `spawned`. Площадка уничтожена → элементы этой площадки возвращают деньги. `cancelProduction` — возврат.
- `produceTime` 0 = мгновенно (как раньше). Очередь фазы 12 (`queue`) по-прежнему ждёт денег; production — ждёт времени.

### 13c. Скрытые позиции и полевые склады
- `TowerDef/BuildingDef.camouflage`: противник не видит и не целится (как замаскированный юнит со stealth camoStealth), пока
  она не стреляла `revealTime` с или его юнит не ближе `camoRevealRange`. Склады-тайники (camouflage depot) не стреляют —
  видны только вблизи. Грузовики врага не знают о тайнике → не обходят его (danger появляется после попадания, как сейчас).
- Полевой склад — контент: дешёвый депо 1×1/2×2, мало hp, малое хранилище, быстрая стройка, crew 2; маскированный вариант —
  дороже. «Секрет»/«засадная огневая точка» — замаскированная башня малой дальности (охота на грузовики).

### 13d. Приказ «атаковать цель» и фиксы плейтеста #2
- `orderUnits attack {targetId}` (видимая вражеская сущность): путь к цели, огонь в первую очередь по ней (в радиусе — только она,
  пока жива; по другим — только если она вне досягаемости), после гибели — hold на месте. Цель пропала из видимости — идти к
  последней известной точке, затем hold.
1. Юнит без патронов на базе не уходит с карты (`departed`) по `maxWait`: ждёт (как самолёт без топлива); уход с карты — только
   если у стороны нет ни одной базы/завода вообще.
2. Профицит заводов в хранилища: в аэродром — только типы, которые используют его самолёты, + топливо; в обычный склад — как сейчас.
3. Рейд внутри базы замораживает снабжение: danger-отметки внутри своей зоны обороны (рядом с HQ/заводами, или где своих
   боевых больше, чем видимых врагов) истекают быстрее/игнорируются для маршрутов длиной < N; supplyBlocked не дольше X с,
   после чего грузовик всё равно едет (риск лучше голода).
4. Приказ move/attack/hold юнитам в отступлении/перевооружении: прерывает отступление (кроме сухих по топливу — они едут, пока
   есть топливо) — не игнорируется молча; отказ (если есть) — `commandRejected` с причиной.
5. Ambush/entrench вне `entrenchRadius`: вместо молчаливого зажима — юнит едет к точке и окапывается там (как move + entrench).
6. Очередь: research, требующий лабораторию, которая строится, ждёт (не выбрасывается); отклоняется, только если у стороны
   нет даже площадки лаборатории.
7. matchSpeed: ограничение снимается, когда группа распалась (все медленные погибли/ушли) и при новом move/attack-move без matchSpeed.
8. tools/duel.ts checkCommand — новые команды фазы 12/13. duel `spent` учитывает оплату из очереди/производства.

### 13e. Контент/баланс/ИИ/UI (после ядра)
- RTS-миры (демо, дуэль, mapgen, RTS-уровни аркады): `buildZones` пустые; `crews.enabled`, `production.enabled`, `materials`;
  `buildTime` башен 30–90 с (зенитка ≥ 40 с — «строить заранее»), зданий 40–120 с; `produceTime`: пехота 2–3 с, багги/БТР
  12–15 с, грузовик 10 с, танк 25–30 с, самолёт 45 с. Пехота-стрелки — `build`. Полевой склад, тайник, засадная точка.
  Волны пока оставляем (решение по ним — после замеров; сделать множитель силы волн в генераторах).
- ИИ: передовые склады по ходу наступления, бригады на стройку, засадные точки на путях врага к его фронту, приказ атаковать
  ключевую цель (HQ/склад), резерв, охота на грузовики, не строить башни под огнём.
- UI: бригада/прогресс стройки (строителей n/crew, материалы), очередь производства на здании (прогресс, отмена), приказ «атаковать»
  (правый клик по врагу), маскированные постройки (свои — полупрозрачные), «строители» в справке.

### 13a / 13b — решения (`core/construction.ts`, `economy.ts`, `orders.ts`, `movement.ts` (1 строка), `sim.ts`, `ai/view.ts`, `ai/types.ts`, `i18n/reasons.ts`; тесты `tests/crews13.test.ts`, `tests/production13.test.ts`)
- **Строитель** = юнит со способностью `build` (`entityAbilities`, т.е. и через `grantAbility`). Член бригады — `Entity.buildingAt = siteId`.
  Присутствие: ≤ `CREW_RADIUS` (1.5) от края футпринта и не в отступлении. Скорость стройки × `min(присутствуют, def.crew) / def.crew`
  (лишние не ускоряют); материалы ограничивают прогресс как раньше (множители независимы; с `requireEngineers` — тоже перемножаются).
  Никого нет и никто не назначен → `constructionStalled` с причиной `engineer` (нового значения в контракте нет); идущий строитель — не простой.
- **Движение строителя** — `construction.updateBuilder`, вызывается из `movement.updateUnit` после приказа/охраны (значит, одновременно
  с остальными, 11f): идёт к центру площадки своим путём (бюджет `takePathRequest`, недостижимо — повтор раз в 1 с, стоит `idle`), в радиусе —
  `state = 'building'`, стоит, оружие стреляет (combat как обычно), за врагами не бегает. Площадка пропала/достроена/правило выкл →
  `buildingAt` снимается, юнит возвращается к своему поведению. Отступление (sustain) `buildingAt` сохраняет — после перевооружения
  строитель возвращается на площадку; приказ `resupply` безприказному строителю не ставит move «назад на место».
- **recruit** (каждый тик в `updateConstruction`, до прогресса): площадки по возрастанию id, у которых назначено < `crew`, берут ближайших
  (по центру; равенство — меньший id) свободных строителей своей стороны. Свободный = без приказа **или с приказом `hold`**, не охрана,
  не в отступлении, не в отряде у точки сбора (`holding`), не в другой бригаде. Hold считается свободным сознательно: так «держащие у
  выхода» произведённые строители (spawnUnit.hold) и освобождённые после стройки уходят на следующую площадку; move/attack/entrench —
  нет. Стороны независимы (только свои строители) — порядок сторон не важен.
- **`orderUnits construct {siteId}`**: только при `crews.enabled` (`crews are disabled`), площадка — своя живая недостройка
  (`invalid construction site`), юниты без `build` пропускаются (никого — `cannot build`), отступающие по топливу — как у move
  (`units are retreating`). Снимает приказ/охрану/отступление (`endRetreat`), сверх `crew` можно. Любой другой приказ
  (move/hold/attack/entrench/ambush/guard/resume) снимает `buildingAt` (в `setStandingOrder`, `assignGuard`, ветках entrench и resume).
- **Завершение**: `guardAfter` (и `rules.guards.enabled`) — строители по id становятся охраной (`assignGuard`) до `maxPerStructure`
  (с учётом уже охраняющих); остальные получают `hold` на месте (не уходят в наступление по умолчанию; свободны для recruit).
  Отступающий в момент завершения просто теряет `buildingAt`.
- **Производство** (`rules.production.enabled` и `produceTime > 0`): `spawnUnit` проверяет всё как раньше (здание/спавн, охрана),
  затем `production queue is full` (≥ `maxQueue`, до проверки денег), списывает `cost` и кладёт `ProductionItem`: `site` = id здания
  строкой (+`fromId` — здание фиксируется в момент заказа, даже если `fromId` не дан) или id спавна (+`spawnId`), `left = produceTime`,
  `hold`/`guardId`. `produceTime 0` или правило выкл — мгновенно, как раньше (общий хелпер `launchUnit`: отряд/охрана/hold).
- **`updateProduction(ctx, side)`** — в `sim.step` сразу после очередей фазы 12, стороны в порядке `coinSide` (id новых юнитов не дают
  стороне систематического преимущества): элементы, чьё здание уже не своё живое достроенное — возврат `cost` (без события); первый элемент
  каждой площадки `left -= dt`, при ≤ 0 — юнит появляется (`spawned`), следующий элемент начинает со следующего тика. Охрана, ставшая
  невалидной (цель пропала/полна), → юнит держит точку выхода (`hold`). `cancelProduction {index}` — полный возврат
  (`invalid production index`). Очередь фазы 12 по-прежнему ждёт только денег; переполненное производство её команду отклоняет.
- **AiView**: `mine.structures[].done` (% построено) и `crew: "n/crew"` (строителей на площадке / нужно, только при crews);
  `production: ["unit@site:сек", …]` (только непустое). Тест размера `AiView` не менялся.
- Не делали (13e): UI бригад/производства, ИИ (construct/cancelProduction в `llm.ts`/`scripted.ts`), контент.

### 13c / 13d — решения (`core/stats.ts`, `orders.ts`, `combat.ts`, `movement.ts`, `sustain.ts`, `logistics.ts`, `danger.ts`, `economy.ts` (очередь), `types.ts` (2 поля), `ai/view.ts`, `ui/hud-orders.ts` (1 строка), `i18n/reasons.ts`, `tools/duel.ts`; тест `tests/fixes13.test.ts`)
- **Маскировка структур** (13c): `stats.camoHidden` — у def `camouflage` и нет `revealed`; `effectiveStealth` структуры = `orders.camoStealth`
  (иначе 0) — значит работает везде, где читается скрытность: цели боя (`validTarget` теперь для всех видов), `computeVisibility`,
  `dangerView` (тайник/секрет не угроза — грузовики не объезжают), охрана, `ai/view` (при тумане — через видимость; **без тумана** ИИ тоже не
  видит скрытые структуры, кроме обнаруженных детектором). Детектор (`detectionAccuracy ≥ camoStealth` в `detectionRange`) видит, как засаду.
  Раскрытие — то же поле `revealed`: выстрел → `revealTime` (`onFired`); вражеский юнит (любой, и грузовик) в `camoRevealRange` от края
  футпринта → `revealed = dt` в `updateAmbushes` (каждый тик заново: держится на бой этого тика и на виды после тика). `findGoal` (наступление
  волн/юнитов без приказа) скрытые структуры не выбирает. Стройка тоже скрыта. Туман `off` в UI показывает всё (как и засады в 9c).
- **attack {targetId}**: цель — живая вражеская сущность; при `effectiveStealth > 0` должна быть обнаружена своими (`orders.detected` —
  «видит» как в бою, без тумана: ядро не читает `rules.fog`), иначе `target is not visible`; чужая/мёртвая — `invalid attack target`;
  юниты без оружия по её слою пропускаются, никого — `cannot attack this target`. Едет к цели (перепрокладка раз в 1 с), в досягаемости
  хоть одного оружия — стоит (`engaging`); `acquireTarget` ставит цель первой для каждого оружия, которое её достаёт (остальные оружия бьют
  своё). Авиа кружит над целью. Цель погибла/исчезла → `hold` на месте; перестала быть видна → приказ становится attack-move в её текущую
  точку (= последняя увиденная, разница ≤ 1 тик), дальше hold по прибытии. Отступление приказ attack сохраняет (как move/hold).
- **1**: сухой юнит на базе после `maxWait` не уходит, ждёт (как самолёт без топлива); уход с карты — только когда у стороны нет базы
  (`chooseBase` пуст) — ветка `departed` из ожидания удалена.
- **2**: `storeTypes` — аэродром принимает излишки только типов оружий своих живых авиа-юнитов и авиа-def'ов с `requiresBuilding` =
  этот аэродром, + топливо при `fuelRuleOn`; при разгрузке лишнее не отдаётся; ничего подходящего — следующий склад. Депо — как было.
- **3**: метки опасности в своей **зоне обороны** (≤ `BASE_RADIUS` 10 от края своего HQ/завода, или в радиусе `LOCAL_RADIUS` 6 своих
  вооружённых больше, чем видимых врагов) не мешают маршрутам короче `SHORT_ROUTE` 30 тайлов (`DangerView.baseMarks`); видимые угрозы — всегда.
  `Entity.supplyBlockedSince` (новое поле) — с какого времени опасность держит потребителя без подвоза; через `SUPPLY_BLOCK_MAX` 20 с грузовик
  едет всё равно и не разворачивается по опасности (риск лучше голода); сбрасывается, когда потребителю ничего не нужно. Константы — в коде,
  не в схеме (контракт не трогали). Старые тесты «грузовик объезжает/разворачивается» на крошечной карте переписаны (метка у завода = база).
- **4**: move/attack/hold прерывают отступление/перевооружение (`endRetreat`: `rearmAtId`/`rearmIdle` снимаются, `retreatReason` остаётся и
  глушит свой триггер; у сухого юнита с приказом move/hold/attack исключение «все оружия сухи → снова отступить» не действует). Кроме отступления
  **по топливу** — едут на базу; если таких все — `commandRejected 'units are retreating'`.
- **5**: entrench/ambush больше не обрезаются `entrenchRadius` — едут к точке и окапываются там (описание поля в схеме устарело; UI-превью
  `clampedSpot`/круги радиуса — поправить в 13e).
- **6**: `updateQueue`: голова `research` с отказом `requires a lab` ждёт, пока у стороны есть живая лаборатория (в т.ч. строящаяся);
  без площадки — отказ, как раньше.
- **7**: `Entity.speedGroup {id: младший id группы, tick}` (новое поле) ставит matchSpeed; `updateSpeedGroups` (начало `updateUnits`)
  снимает лимит со всей группы, когда в ней не осталось живого не отступающего юнита со скоростью ≤ лимита. Новый `move` (не в том же тике,
  что matchSpeed) снимает matched-лимит у юнита; ручной `speed` снимает группу. `nextId` не тратится (хэши/ids прежние).
- **8**: `duel.ts checkCommand`: `queue` (внутренняя команда проверяется так же), `unqueue`, `cancelProduction`, приказы
  move/hold/resupply/attack/construct (+ entrench/ambush/guard проверки полей). `spent`: прямые команды — по цене при постановке, отказ —
  возврат (только своих прямых команд); очередь — цена в тике, когда команда из очереди выполнена (симуляция pushes/unqueue по тику и
  счёт отказов с головы); производство — возврат за элемент, исчезнувший до конца отсчёта (отмена/потеря здания).
- Тесты: `tests/fixes13.test.ts` (17: маскировка — скрыта/вблизи/выстрел/детектор/ИИ-вид/опасность/цель наступления; атака — фокус и hold,
  последняя точка, отказы; фиксы 1–8, дуэль через CLI). Обновлены: `orders`, `orders12`, `sustain`, `logistics` (новая семантика 4/5/1/2/3).

### 13e UI — решения (`ui/site.ts` (новый, чистые хелперы), `ui/orders.ts`, `ui/hud-orders.ts`, `ui/hud.ts`, `ui/game.ts`, `ui/minimap.ts`, `ui/help.ts`, `ui/help-view.ts`, `ui/style.css`, `render/renderer.ts`, `i18n/dict-ui13.ts` (новый); тест `tests/ui-13e.test.ts`)
- **Стройплощадки**: `siteInfo` (progress, строителей на площадке/assigned/crew, материалы «есть/ещё нужно до конца» = `def.materials·buildRemaining/buildTime`, stalled
  из `Entity.stalled`). На карте у своей недостройки подпись «n/crew · материалы» (при stalled — мигает «!»), полоса прогресса как раньше; в панели — прогресс,
  «Строителей n/crew» (подсказка: скорость ×k), «N в пути», «Материалы h/n», тег «стоит: нет строителей / ждёт материалы». Строители: тег «строит <площадка>» (всегда
  при `buildingAt`, зелёный при `state=building`), значок «B» и жёлтая пунктирная линия к площадке. Приказ **Строить**: кнопка (только если среди выбранных есть
  `build` и `crews.enabled`) = режим клика по своей недостройке; ПКМ по своей недостройке = `construct` (только строителям из выбора; нет строителей — обычный move).
- **Производство**: в панели выбранного здания блок «В производстве» (юнит, полоса, «делается / в очереди», × = `cancelProduction {index}`); полоса обновляется на месте
  (`refreshProduction`, без пересборки — кнопки кликабельны), список — по ключу. Над производящим зданием — синяя полоса. Кнопки юнитов: «цена$ · Nс» при
  `rules.production` и `produceTime>0` (боковой список и «Запуск»). Полоса очереди: чипы производства (синие, мини-полоса, клик = отмена) отдельно от очереди фазы 12
  (оранжевая, «ждёт денег») — разные подписи «Производство n» / «Очередь n/max».
- **Атака**: ПКМ по видимому врагу = `attack {targetId}` (Shift+ПКМ по врагу = attack-move в его точку, как раньше); кнопка **Атаковать** (режим, как Идти),
  тег «атакует <цель>», значок «⌖», у выбранных — красная пунктирная линия + прицел на цели, кольцо-пинг. Выбор цели — `Game.pick` (уважает туман). Замечание:
  ядро при `target is not visible` в смысле `orders.detected` (нет своей сущности с `detectionRange` рядом) превращает приказ в attack-move в её точку — UI не дублирует.
- **Маскировка**: свои `camouflage`-постройки — alpha 0.5 (0.8 пока раскрыты), пунктирный контур и значок «C», тег «замаскировано» в панели. Чужие скрытые — туман
  режет через `core/visibility`; без тумана `hiddenFromViewer` (= `camoHidden` && !`orders.detected`) убирает их из рендера, pick/hover и миникарты (`MinimapOptions.hidden`).
  Наблюдатель (spectator, `localSide=null`) видит всё.
- **Фиксы 13d**: превью entrench/ambush больше не зажимает радиусом (кольцо `entrenchRadius` убрано, пунктир до курсора; `clampedSpot` оставлен, не используется).
  `moveCommands` (`ui/orders.ts`): юниты с `speedGroup` + `speedLimit` получают `matchSpeed` (по группам `speedGroup.id`) в том же тике перед `move` — группа не растягивается;
  UI не хранит своё состояние, читает `Entity.speedGroup`.
- **Справка**: способность «строитель» (`build`), «Время производства» (при `rules.production`), «Бригада n» (при `crews.enabled`), «Маскировка». Подсказка клавиш + `hud.keys13`.
- **Не делали**: шаблонов/подсказок «куда ставить склад», подсветки зон своей территории для стройки, отображения вражеских стройплощадок (видны как обычные структуры).

### 13e content — решения (`tools/demo-defs.json`, `tools/rts-overlay.mjs` (новый), `tools/gen-{demo-world,arcade,duel}`, `src/mapgen/*`, `tools/sim-probe.ts`; тесты `mapgen`, `default-world`, `arcade`)
- **RTS-оверлей** (`tools/rts-overlay.mjs`): базовые значения в `demo-defs.json` остаются TD-шными (buildTime 3–8 с, `produceTime` 0); RTS-миры (демо, дуэль/mapgen
  через демо, аркада 06/09/10) пропускают defs через `rtsDefs`/`rtsRules`. TD-уровни аркады 01–05/07/08 и простой режим (в т.ч. «Штурм» 05–08, где роль `units` и
  бесконечные патроны — логистики/стройки нет) **побайтово не изменились**.
- **Тайминги** (`buildTime` с / `crew` / `materials`): башни mg 30/2/100, пушка 60/2/200, зенитка 40/2/150, ракетная 90/2/300; здания: завод 90/4/300, НПЗ и
  боеприпасный 90/3/300, склад 60/3/200, казармы 60/3/250, аэродром 120/4/400, рудник 50/2/200, лаборатория 80/3/300. `produceTime`: пехота 2.5, багги 12, БТР 15,
  грузовик 10, танк 28, самолёты 45, вертолёт 30. Пехота получает способность `build`.
- **Правила RTS**: `buildZones` пусты (строить везде), `construction.crews` вкл. (`recruit`, `guardAfter`), `materials` вкл. с новым типом боеприпаса `materials`
  (damage 0, cost 0.25; его производят все заводы — автопроизводство по спросу), `construction.repair:false` (ремонт остался за деньги, как раньше),
  `production` вкл. (`maxQueue 20`).
- **Новые defs** (`demo-defs.json`, ru/uk + описания): `field_depot` (склад 1×1, 60 ₽, hp 250, хранилище 150, 40 с, бригада 2, 100 мат.), `cache_depot` (тайник, camouflage,
  150 ₽, hp 200, хр. 250, 60 с), `ambush_nest` (башня camouflage, `mg` дальность 4, 140 ₽, hp 300, 40 с — охота на грузовики/пехоту), `at_post` (camouflage, танковая пушка,
  300 ₽, hp 350, 60 с). В TD-уровни не попадают (subset выбирает по id); в демо/дуэль/10 есть; в 06/09 добавлен `field_depot`. Mapgen игнорирует `camouflage`-башни при выборе
  стартовых башен.
- **Стартовые строители**: формат мира не позволяет ставить юнитов, поэтому «волна» `at: 0` для каждой стороны: бесплатно закладывает две площадки `mg_nest` за штабом и спавнит
  4 пехотинцев-строителей; бригады их разбирают, после стройки остаются охраной гнёзд (демо `(8,27)/(8,36)`, mapgen — ближайшие свободные клетки за штабом, зеркально).
  Склады как стартовые площадки не годятся из-за бага ядра (ниже). Дальше строителей — больше пехоты из казарм (2.5 с).
- **Волны**: остались. `waveScale` (0..3, по умолчанию 1 — результат идентичен прежнему): mapgen-опция; для демо/дуэли — `node tools/gen-demo-world.mjs --waves 0.4 [--out f]`,
  `npx tsx tools/gen-duel.ts --waves 0.4 [--out f]` (счёт групп округляется, пустые группы/волны выпадают; стартовая волна строителей не масштабируется).
- **Аркада 06/09/10** (`CREW_LEVELS` в `gen-arcade.mjs`): башни теперь строятся десятки секунд, поэтому игроку даны готовые башни у базы и `delay` (+90 / +120 / +120 с ко
  всем волнам) на организацию; 09 получил ещё одну поздние волну (иначе бездействие выигрывало на готовых башнях). Ограничение по зонам в `sim-probe` бота: без зон он строит
  не дальше трети карты от своего HQ; при `crews.enabled` бот ведёт ≤ 3 открытых площадок и держит до 6 свободных строителей (`botBuilders`) — иначе он ставил десятки недостроенных
  башен под огнём и проигрывал на 150-й секунде.
- **Баг ядра** (не правил): `logistics.isStore` считает депо/аэродром складом и пока он **строится** → грузовик с материалами на стройплощадку-депо бесконечно «перераспределяется»
  (`delivering` → `!stillWanted` → release → снова), материалы не доезжают, `field_depot` не достраивается. Починка проверена в копии: в `isStore` первой строкой
  `if (e.buildRemaining > 0) return false;` (площадка депо достраивается за ~60 с). Без неё полевые склады недоступны игроку и ИИ.
- **Замеры** (скриптовый ИИ vs ИИ, `--ai --ai-player`, 1800 с, сиды 1–10, ИИ рабочего дерева на 04:17): демо волны ×1.0 — 0/10 решающих (10 «playing»), ×0.4 — 0/10; дуэль ×1.0 — 0/10,
  ×0.4 — 0/10 (перекос сторон не измерим: ни одной победы; армии стоят, ИИ строит бригады/склады мало). Как и в 12d причина — наступление ИИ, а не карта; множитель волн на исход не влияет.
  Бот (`--bot`, 900 с, сиды 1–3): 06 побеждает (377–411 с), бездействие проигрывает; 09 — нестабильно (сид 2 побеждает, сид 1 проигрывает, сид 3 не успевает), бездействие проигрывает;
  10 против ИИ-командира — проигрывает (518–525 с; ИИ с бригадами сильнее наивного бота), бездействие проигрывает. TD-уровни: байты файлов равны HEAD, результаты пробника как до правок
  (кроме `08-assault-air`, где изменился враг — правки `src/ai` другого исполнителя). `tools/duel.ts selftest` на дуэли — точный раунд-трип.

### 13e AI — решения (`ai/scripted.ts`, `ai/view.ts`, `ai/types.ts`, `ai/lanes.ts` (`routePath`), `ai/llm.ts`, `tools/sim-probe.ts`; тесты `tests/ai.test.ts`)
- **AiView (новое, только когда есть что сказать)**: `rts {crews, prod}`; `route` (≤10 точек прямого маршрута HQ→HQ, только без build zones своей стороны); `spots.field` (полевой/тайниковый склад: свободные
  тайлы у точек маршрута `[x,y,k]`), `spots.nest` (1×1 для камуфлированной башни); `enemy.trucks [id,x,y]` + `truckDefs`, `enemy.bldgs` (HQ/завод/склад/… с id — цели для `attack`), `enemy.tpos` (видимые башни: x,y,дальность);
  в `army`: `bld` (умеет строить), `at` (площадка), `o:'t'` (атакует цель); в defs: `pt` (produceTime), `crew`, `camo`. Лимит `army` 60 → 160 (производство по времени делало хвост невидимым).
  Ресурсные споты без зон — до 1.25× дальше от своего HQ, чем от чужого (спор за центральные залежи); камуфлированные башни не выбираются как обычная оборона.
- **Бригады**: пул строителей (`builders`, ≤6, пехота с `build`, берётся дешёвая, `hold`), не входит в армию/резерв; `construct` — ближайшие свободные на площадку без полной бригады; ставшие охраной выходят из пула (докупка).
  Одновременно ≤2 незавершённые площадки (`OPEN_SITES`), новую башню/здание не ставит, пока они не достроены.
- **Полевой склад**: когда волна идёт, а под рукой есть бригада (иначе докупает строителей) — самый дальний `field_depot` на маршруте позади центра волны (≥18 от HQ, ≥14 от другого склада, ≤4 складов, вне зоны вражеских групп/башен).
- **Засады на логистику**: память «где видели грузовики» (клетки 6 тайлов, затухание 150 с, в зоне ≤14 от вражеского HQ/зданий не считается). Горячая клетка (≥3 наблюдений) → 2–3 юнита с `camouflage`+`entrench` из резерва получают
  `ambush` (триггер — def грузовиков); ≥4 наблюдений и деньги ≥ RICH+цена → засадная башня (`spots.nest`, ≤14 от клетки, ≤3 за игру, ≤2 живых). Охота: на одиночный грузовик вне вражеской зоны/башен — `attack` от 2 самых быстрых
  юнитов резерва (90 с, потом домой). **Атака цели**: юниты волны ≤16 тайлов от склада/завода (HQ — ≤22) со `strike`-dps получают `attack` на него (HQ первым), если рядом нет сильной группы (>0.7 числа юнитов).
- **Производство**: покупка идёт через `source()` — наименее загруженная площадка, ≤2 в очереди на площадку (одна делается, одна следующая: не простаивает, не копится); купленное считается в `goal` (`inProd`); claim юнитов — с TTL
  (юнит появляется позже). Все площадки заняты, а деньги есть — докупается ещё одно здание выпуска (≤3 вида). Планы сменились (очередь+резерв >1.35·цель+300, или нужны деньги на завод/очередь) — `cancelProduction` с хвоста, не голову.
- **Резерв/волны (при `rts`)**: 25% каждого типа (ближайшие к HQ) остаются дома, `goal` без раздувания по армии врага (`OUTWEIGH` отключён: оба ИИ копили 5–13 тыс. и не шли), подкрепления при давлении ≥0.6 цели (было 0.3), «ahead»-запуски мелких волн отключены.
  Башни не ставятся ближе 10 тайлов к вражеской группе (≥2 юнитов). При выключенных правилах 13 поведение прежнее (плюс охота на грузовики и `attack` по зданиям, если они видны).
- **LlmAi**: валидация `attack` (вражеская живая сущность), `construct` (своя недострой), `cancelProduction` (индекс очереди); промпт и JSON-схема дополнены коротким абзацем про фазу 13.
- **Пробник**: строка `ai rts (depots/nests/ambushers/hunts/attacks/cancels/builders/constructs)`.
- **Тесты**: `defaultWorld`/`duel` в `tests/ai.test.ts` теперь «старый мир» (правила 13 выключены, зоны возвращены), `rtsWorld`/`rtsDuel` — как поставляется; новые: вид RTS, очередь ≤2/площадка, отмена, передовой склад + construct,
  засада/охота/гнездо, attack-цели, нет башен под огнём, 600 с без отказов, зеркальность, LLM-валидация. Лимит размера вида 6400 (контент богаче).
- **Итоги и что выяснено**: см. отчёт ниже в таблицах работника (дуэль/демо 10 сидов, 1800 с). Главное ограничение прежнее: симметричные ИИ упираются в логистику (волны отступают за БК/топливом,
  не доходя) и в дефицит дохода; передовые склады и охота на грузовики — первые рычаги, но решающей доли сами не дают. Бот аркады 10 проигрывает ~520 с и HEAD-ИИ (~480 с) на новом контенте — слабость бота/контента, не регрессия ИИ.

## Фаза 14 (2026-12-10): логистика как ограничитель, планы стройки, фиксы плейтеста #3, ИИ-логистика

Плейтест #3: игрок выиграл обе партии (≈1400 с), но армию ограничивали производство топлива/снарядов, а не деньги (2–4.7k лежали
без дела); склады почти бесполезны; ИИ не масштабирует грузовики. Решения игрока:
- Пропускную способность заводов/НПЗ поднять — ограничивать должна логистика (доставка), а не доступность ресурса; дальнейший
  рост — прокачкой через науку. Запас хода (топливо танка, fuelUse) НЕ облегчаем.
- Стройка сначала только размечается планом; реальная стройка (hp, уязвимость) начинается, когда пришли строители и материалы —
  ошибки не сжигают деньги, но спам недостроек ограничен лимитом планов.

### 14a. Ядро
1. **Планы стройки** (`rules.construction.plans`): `build` создаёт сущность с `planned: true`, `hp` 0/не цель, не видна врагу
   (ни в бою, ни в тумане, ни в AiView), не блокирует движение (не в grid blocking), но занимает место для других построек.
   Деньги списываются сразу; `sell` плана = полный возврат. Лимит `maxPlans` незапущенных планов на сторону.
   Старт: на площадке ≥1 строитель (или без crews — сразу при доставке/без materials сразу) и, если materials, доставлена первая
   партия; в футпринте нет юнитов (иначе ждёт) → `planned` снимается, hp = hpStartFraction, блокирует grid, событие
   `constructionStarted`. Грузовики везут материалы к плану как к площадке. Дальше — как обычная стройка.
2. **Склад как потребитель**: depot (и field/cache) с запасом < 60% по «используемым поблизости» типам (оружие своих юнитов/башен
   в радиусе ~12 клеток, топливо при fuel, материалы при открытых площадках/планах рядом) заказывает подвоз — приоритет ниже юнитов
   и башен, выше профицита. Достроенный склад сразу получает стартовый запас по `startAmmo.builtStructures`.
3. **attack**: требовать обнаружения только если `effectiveStealth(target) > 0`; иначе цель видна по правилам видимости стороны
   (rules.fog off = всегда; fog on — в зоне видимости стороны). Не превращать в attack-move без причины.
4. **guardAfter**: после постройки свободными остаются ≥ `guardKeepBuilders` строителей бригады (в охрану — остальные до лимита).
5. **Производство на недостроенной/строящейся площадке выпуска**: spawnUnit с fromId площадки, которая ещё строится, —
   ставится в production и ждёт её завершения (не отказ). Грузовик можно покупать с `fromId` завода (выезжает у завода).
6. **Пополнение**: возобновление после отступления по топливу — при `rules.retreat.resumeFuelFraction` (новое правило, по умолчанию
   = resumeFraction; в RTS-мирах 0.7). Танк с 89% топлива и полным БК не едет доливаться.

### 14b. Контент/баланс
- НПЗ 3→5/с, завод снарядов 4→6/с, munitions 2→3/с; исследования «Ускоренное производство» I/II (+40% каждое, II требует I)
  для НПЗ и заводов. Штаб: 1500→2500 hp или противотанковое орудие (выбрать по пробам). Волны: проверить waveScale 0.5.
- RTS-миры: `plans.enabled`, `resumeFuelFraction 0.7`.

### 14c. ИИ
- Грузовики ≈ бронеединицы / 2.5 (мин. 8), НПЗ/заводы по спросу на топливо/снаряды, исследования производства.
- Штаб под ударом → весь резерв в 30 клетках на защиту.
- Склады/засады только за своей линией фронта (за окопавшейся группой), с охраной; планы вместо мгновенных площадок.
- Волна выходит, только если топлива хватит на дорогу до цели или до следующего склада; окапываться перед контактом; не по частям.

### 14d. UI
- План стройки: контур «план», что нужно для старта (строитель / материалы / освободить место), отмена с возвратом.
- Склад: что заказывает, запас по типам. Покупка грузовика у завода. Исследования производства в панели.

### 14a (склады/атака/пополнение) — решения (`core/logistics.ts`, `orders.ts`, `visibility.ts`, `sustain.ts`; тест `tests/depots14.test.ts`)
- **Склад-потребитель (14a.2)**: достроенный живой не-план `kind: 'depot'` (полевой/тайник — тоже; аэродром — нет). «Используемые
  поблизости» (`depotUsedTypes`, ≤ `DEPOT_NEED_RADIUS` 12 от края футпринта, мемо на тик): типы оружий своих сущностей с боезапасом
  (`holdsAmmo`), топливо — если рядом свой юнит с баком (rules.fuel), материалы — если рядом своя площадка/план. Доля типа =
  `storage / число типов`; заявка (`Need.into = 'stock'`, `tier −1` — после всех юнитов/башен/материалов, до пуша профицита и долива),
  когда какой-то тип < `DEPOT_REQUEST_FILL` 0.6 доли; берёт все используемые типы до доли (самый пустой первым, в пределах свободного
  места), `caps` — по типам; грузится ровно `caps`, не «полный кузов». Один грузовик на склад (`claimed`). Склад-заявитель не считается
  своим источником в `inServiceRange`. Опасность: заявка склада не ставит `supplyBlocked` и не «голодает» (не форсирует опасный маршрут).
- **Без пинг-понга**: склад-источник отдаёт тип другому складу только сверх своей доли, если сам его использует (`spareFor`), — иначе
  весь запас (тыловой склад без потребителей рядом). Получатель заполняется максимум до своей доли → ни один склад не опускается ниже
  своей доли ради другого и не заказывает обратно. Завод отдаёт всё. Остатки в кузове после разгрузки на склад не везутся (только свежая
  загрузка из источника). Сортировки — по запасу/имени/расстоянию/id, детерминированно.
- **Стартовый запас**: в `updateLogistics` по событию `built` этого тика (стройка идёт раньше в `sim.step`) — склад получает
  `startAmmo.builtStructures × storage`, поровну между используемыми поблизости типами (никого рядом — типы оружий стороны + топливо,
  без материалов). Бесплатно, как стартовый БК башен. Предрасставленные склады — как раньше.
- **attack (14a.3)**: `orders.attackVisible` — при `effectiveStealth > 0` нужен `detected` (как было); иначе `rules.fog === 'off'` —
  всегда видна, иначе `visibility.entityInVision` (то же правило, что `computeVisibility`, для одной сущности: зона постройки при
  `territory`, тайл под своей сущностью, ≤ detectionRange + VISION_MARGIN от своей достроенной). План врага не виден никогда. Тем же
  проверяется и продолжение атаки (потеря видимости → attack-move в точку цели). Ядро теперь читает `rules.fog` (только здесь):
  в сети он фиксирован, в одиночной игре переключатель тумана влияет на приказы — допустимо. Старый тест «цель ушла из вида»
  переведён на `fog: 'vision'`; в `ai.test` «switches lane» отключена охота на грузовики (атака теперь длится — меняла состав волны).
- **resumeFuelFraction (14a.6)**: `resumeReady` — топливо ≥ `resumeFuelFraction ?? resumeFraction`, БК — по-прежнему `resumeFraction`;
  приказное пополнение (`resupply`) — до полного, как было.

### 14a (планы/бригады/производство) — решения (`core/economy.ts`, `construction.ts`, `stats.ts`, `visibility.ts`, `sim.ts`, `waves.ts`, `orders.ts` (1 строка), `logistics.ts` (2 строки), `ai/view.ts`, `ai/types.ts`, `ui/game.ts` (1 строка), `i18n/reasons.ts`; тест `tests/plans14.test.ts`)
- **План** (`plans.enabled`): `build` проверяет всё как раньше, затем «своё место занято планом» (`ownPlanAt` → `cannot place here`) и лимит
  (`planCount ≥ maxPlans` → `too many plans`; в очереди фазы 12 такая команда **ждёт**, как research без лаборатории), списывает `cost` и вызывает
  `placeStructure(…, planned=true)`: `planned: true`, `hp 0`, `ammo {}`, `tile` есть, но **в grid не занят** (ходят насквозь; `loadState` и `removeEntity`
  планы не занимают/не освобождают). hp 0 автоматически убирает план из боя, сплэша, danger, охраны, атаки (`invalid attack target`), сустейна.
- **Невидимость**: `effectiveStealth(план) = Infinity` (никакой детектор), `camoHidden(план) = true` — значит туман/`computeVisibility`, AiView без тумана,
  `hiddenFromViewer` (рендер, pick, миникарта), `findGoal` — всё как у маскировки; `computeVisibility` при fog `off` тоже не отдаёт чужие планы.
- **Резерв места — только для своей стороны**: свои постройки/волновые `builds`/планы не перекрывают свой план; противник о плане не знает и может
  построить на его месте → при попытке старта план видит занятый grid и **снимается с полным возвратом** (`cancelPlan`, без события; schema: «cannot start»).
- **Старт** (`updateConstruction`, по id, до прогресса; прогресс — со следующего тика): `planWaits` пуст — `builder` (crews: ≥1 строитель бригады
  в `CREW_RADIUS`, не отступает), `materials` (materials и `def.materials > 0`: доставлено > 0), `units` (живой наземный юнит любой стороны в футпринте).
  Без crews и materials план стартует в тот же тик. `startPlan`: hp = hpStartFraction, стартовые патроны `builtStructures`, `occupy`, `constructionStarted`.
  Строитель, стоящий в футпринте своего плана, сам выходит на ближайшую проходимую клетку снаружи (`planExit`) — иначе бригада блокировала бы старт.
  Другие юниты не выталкиваются (ждём, как в спеке).
- План = площадка для recruit/`construct`/`siteAlive`/`materialsNeed`; логистика: `alive()` и `sideDemand` принимают планы (грузовики везут материалы,
  заводы производят их по спросу). Инженеры (`requireEngineers`) к планам не ходят. `sell` плана — полный возврат `cost` + локальные апгрейды.
  HQ-план не считается штабом (`hasHq`); лаборатория-план держит research в очереди.
- **AiView**: свой план — `plan: ["builder"|"materials"|"units", …]` без `hp`; чужие не видны.
- **guardKeepBuilders** (14a.4): при `guardAfter` в охрану идут первые по id `crew − guardKeepBuilders` живых строителей (до `maxPerStructure`), остальные
  (старшие id) — `hold` и свободны. По умолчанию 1 → бригада из 1 строителя больше не становится охраной (старые тесты бригад этого не задевали).
- **Производство на строящейся площадке** (14a.5): при timed-производстве `spawnUnit` с `fromId` своей недостройки/плана нужного def принимается;
  элемент стоит в production, держит площадку (следующие ждут) и **не отсчитывает** время до завершения; площадка исчезла/продана — возврат. Без `fromId`,
  без production или `produceTime 0` — отказ, как раньше.
- **Грузовик с `fromId`** (юнит `behavior: supply` без `requiresBuilding`): `fromId` — свой завод (`kind: factory`; недостроенный — только при timed),
  иначе `invalid launch building`; появляется у завода (`launchPoint`, ближайшая дорога для road), `homeId` = завод (в `trucks` завода не добавляется).
  Без `fromId` — как раньше (spawnId).
- Тесты `tests/plans14.test.ts` (21): невидимость (бой, туман off/vision/territory, AiView, UI), проход насквозь, резерв места и перестройка врагом, возврат,
  maxPlans + очередь, старт (строитель, событие, hp, grid), юнит в футпринте, crews/materials вкл/выкл, правила выкл = старое, сейв посреди плана
  (побитово), зеркальность обоих порядков, guardKeepBuilders 0/1/3, производство ждёт площадку (в т.ч. план, продажа), грузовик у завода, i18n.

### 14d UI — решения (`ui/site.ts`, `ui/hud-orders.ts`, `ui/hud.ts`, `ui/game.ts`, `ui/orders.ts`, `render/renderer.ts`, `i18n/dict-ui14.ts` (новый), `ui/style.css`; тест `tests/ui-14d.test.ts`)
- **Планы**: рендер `drawPlan` — штриховой контур стороны + бледная заливка + «ПЛАН», без полос hp/патронов (не стройплощадка: без прогресса/подписи бригады). Панель плана: тег «план», «Ждёт: строителя / материалы / освободить место»
  (`planInfo` = `planWaits`), «условия выполнены» при пустом списке, кнопка «Отменить план (полный возврат N$)» = `sell` (возврат `cost`, не `sellRefund`); ammo/оружие/апгрейды/охрана скрыты.
  Счётчик «планов n/max» в заголовке панели стройки (красный на лимите). **Превью**: `planBlock` — своё место под планом (`ownPlanAt`) → красный «пересекается с вашим планом»; лимит → «слишком много планов»
  (при Shift/очереди лимит не блокирует — команда ждёт в очереди, как в ядре). `liveSelection` теперь пропускает `planned` (hp 0) — иначе план снимался с выделения мгновенно; `siteAt` видит планы (ПКМ/«Строить» по плану = construct).
- **Склад**: `depotInfo` (живой достроенный `kind: depot`): по типам запас/доля (`storage / used types`), статус «заказ» (< `DEPOT_REQUEST_FILL` доли), «заполнен», «нужен рядом» / «рядом не нужен» (запас типа, который не используется); общий тег «заказывает подвоз».
  Использует `depotUsedTypes`/`DEPOT_REQUEST_FILL` из core (кэш на тик — вне тика, например в тесте, нужен `step()`).
- **Грузовик**: в панели своего достроенного завода блок «Грузовики снабжения n/max» с кнопками юнитов `behavior: supply` без `requiresBuilding` (`truckUnits`) → `spawnUnit {fromId: завод}`; Shift = очередь, как у остальных покупок.
- **Исследования**: «Ускоренное производство I/II» идут как обычные глобальные; цепочка `requires` — строка «Требуется: …» у недоступных и в подсказке всегда.
- **События**: `constructionStarted` своей стороны → toast + строка в чате «Стройка началась: X».
- Не делали: подсветка в миникарте планов; отдельная подсказка «сколько хранит склад на тип» вне панели; в дефолтном мире планы выключены (включает контент: `rts-overlay`).

### 14b content — решения (`tools/rts-overlay.mjs`, `tools/demo-defs.json`, `tools/gen-{demo-world,duel,arcade}`; тест `default-world`)
- **Пропускная способность** (только RTS-миры, `RTS_RATES` в оверлее; базовый `demo-defs.json` и TD-уровни не тронуты): НПЗ 3→5/с, `ammo_factory` 4→6/с, `munitions_plant` 2→3/с.
  Исследования `research_fast_production_1/2` («Ускоренное производство I/II», ru/uk; I 500 ₽/45 с, II 900 ₽/70 с, требует I; ×1.4 `productionRate` у `ammo_factory`,
  `munitions_plant`, `refinery`) лежат в `demo-defs.json`; `rtsDefs(defs, mat, allUpgrades)` в RTS-мирах заменяет TD-шное `research_fast_factory` (оно осталось в TD-уровне 04) этой парой.
- **Правила RTS** (`rtsRules`): `construction.plans {enabled, maxPlans 4}`, `guardKeepBuilders 1`, `retreat.resumeFuelFraction 0.7` (если у мира есть `retreat`). Запас хода юнитов не менялся.
- **Штаб**: выбран вариант «противотанковое орудие» (`--hq at`, в демо/дуэли штабу добавлено `tank_gun`, hp 1500); `--hq hp|both|none` оставлены для замеров. Замеры дуэли (скриптовый ИИ vs ИИ, 10 сидов, 1800 с,
  один и тот же ИИ): решающих партий hp2500/волны×1: 2, at/×1: 3, none/×1: 5, hp/×0.5: 4, at/×0.5: 5, none/×0.5: 4 — шум велик; бафф hp чуть затягивает игры, орудие — нет, а даёт отпор танкам у штаба.
- **Волны**: по умолчанию теперь `waveScale 0.5` для демо (`gen-demo-world --waves`, дефолт 0.5) и дуэли (`gen-duel --waves`, дефолт 0.5; добавлен `--base world.json`). Аркада 06/09/10 не менялась (волны против бота).
- **Итог (финальный контент)**: дуэль 6/10 решающих (3 победы / 3 поражения стороны player), остальное «playing» на 1800 с; демо 0/10 решающих (ИИ не доводит наступление — зона 14c). Бот 900 с сиды 1–3:
  06 — 3/3 побед (478–496 с), 09 — 3/3 (476–483 с), 10 — 3/3 поражений (584–665 с, как и раньше против ИИ-командира); боту обработка планов не потребовалась. TD-уровни и simple побайтово равны HEAD.
  `tools/duel.ts selftest src/content/duel/01-crossroads.json --sec 300` — точный раунд-трип.

## Фаза 15 (эксперимент, 2026-12-10): артиллерия

Запрос игрока: экспериментальная артиллерия с урезанной «имбовостью». Минусы: высокая цена, малая скорострельность, малая точность,
малая живучесть, малый боезапас (и дефицит снарядов — это плюс для баланса). Плюсы: большая дальность, урон по площади.
Обстрел по туману войны — с ещё меньшей точностью и только после исследования. Если всё равно имба — меньше точность на старте.

### 15a. Ядро (combat/orders/visibility)
- Оружие `indirect`: может бить цели, обнаруженные ЛЮБОЙ своей сущностью (корректировщики), а не только собственным обзором.
  Вместо броска попадания снаряд падает равномерно в круге `scatter × mul` вокруг точки прицеливания (позиция цели в момент
  выстрела — движущиеся цели уходят из-под снаряда за время полёта, `projectileSpeed` небольшой). `mul` =
  `rules.artillery.ownSightScatterMul` (видит сама) / `spotterScatterMul` (видят другие) / `blindScatterMul` (никто не видит).
  Урон — `splashRadius` боеприпаса в точке падения; `friendlyFire` — сплэш бьёт и своих (артиллерия не может бить по врагу,
  сцепившемуся со своими, без риска). `minRange` — у артиллерии есть мёртвая зона.
- `autoTarget`: indirect-оружие само выбирает видимые/обнаруженные цели (приоритет — скопления/башни? — простое правило: цель
  с максимумом врагов в радиусе сплэша, детерминированно). Камуфляж/stealth работают как обычно (корректировщик должен обнаружить).
- Приказ `orderUnits bombard {x,y}` (юниты с indirect-оружием; остальные из выделения игнорируют) и `setFireTarget` для башен:
  стрелять по точке, пока не отменят. Точка в зоне видимости — обычный scatter; вне видимости (по туману) — только при
  способности `blindFire` (по умолчанию нет; даётся исследованием через grantAbility), scatter × blindScatterMul.
  Стоит, держит место (как hold). `resume`/другой приказ — отмена; `setFireTarget null` — авто.
- Стат `scatter` улучшаем исследованиями (mul < 1).
- AiView: indirect-оружие и scatter в описании; ИИ может использовать bombard.

### 15b. Контент (только RTS-миры, через overlay; TD не трогаем — можно добавить отдельным уровнем позже)
- Самоходная гаубица (unit, tracked): дорогая (~450), hp низкий (~250), скорострельность 1 выстрел / 6–8 с, дальность 14–16,
  minRange 4, scatter 2.5, сплэш 1.5, friendlyFire, боезапас 6–8, свой тип снаряда «арт. снаряды» (дорогой, медленно делается
  только на заводе боеприпасов), detectionRange малый (4) — без корректировщика почти слепая. Requires lab/исследование.
- Батарея (tower 2×?/1×1): дальность 16, те же минусы, дороже, долгая стройка, crew 3.
- Исследования: «Артиллерийская разведка» (blindFire), «Баллистические таблицы» (scatter ×0.7).
- Если по пробам имба: scatter больше на старте, autoTarget только по своим видимым целям.

### 15c. UI/ИИ — кнопка «Обстрел» (клик точки), круг разброса/дальности, отметка точки обстрела; ИИ: держит 1–2 орудия за
фронтом, бьёт по башням/скоплениям, использует bombard по известным позициям.

### 15d. Наблюдение за квадратом и цена маскировки (дополнение игрока)
- Приказ `watch {x, y, radius}` (юниты) / `setFireTarget {point, watchRadius}` (башни): артиллерия держит место и стреляет только
  по врагам, ОБНАРУЖЕННЫМ внутри круга (radius ≤ `rules.artillery.maxWatchRadius`). Без видимости там — молчит (blind в режиме
  watch не стреляет). Корректировщиком может быть замаскированная позиция (засада/тайник/гнездо) — корректировка НЕ демаскирует:
  раскрывает только собственный выстрел и близость врага. Сама артиллерия при выстреле раскрывается как обычно (если замаскирована).
- Цена тактики: `friendlyFire` у артиллерии (разброс задевает свою позицию рядом с квадратом → её надо чинить/менять) и
  `rules.orders.camoDetectionMul` (<1 в RTS-мирах, напр. 0.8): скрытые юниты/постройки видят меньше.

### 15a / 15d — решения (`core/combat.ts`, `orders.ts`, `stats.ts`, `economy.ts` (1 строка), `movement.ts` (1 строка), `ai/view.ts`, `ai/types.ts`, `ui/hud-orders.ts` (1 строка), `i18n/reasons.ts`; тест `tests/artillery15.test.ts`)
- **Корректировщики**: `combat.spotted(side, t)` — «видит» как в бою (detectionRange + detectionAccuracy ≥ effectiveStealth), без тумана.
  Мемо (наблюдатели стороны + ответы) сбрасывается `resetSpotting` в начале прохода движения и боя (позиции в проходе неизменны —
  одновременность 11f сохранена) и перед проверкой команды. Корректировка никого не раскрывает (раскрывают только выстрел и близость врага).
- **Цели indirect**: `validTarget` — свой обзор / охрана, иначе (indirect и `autoTarget`, или цель приказа attack) — `spotted`.
  Автовыбор: цель с макс. числом врагов (обнаруженных стороной, тот же слой, сама цель включена) в радиусе сплэша (макс. `splashRadius`
  типов боеприпаса оружия) вокруг неё; равенство — меньший id. Без «липкости» текущей цели и без `targetPriority`. `minRange` — как раньше.
- **Выстрел indirect**: без броска попадания; 2 вызова rng — угол и `R·sqrt(u)` (равномерно по кругу), `R = scatter (стат, улучшаемый) × mul`:
  `own` (стреляющий видит сам: цель — своим обнаружением, точка — в своём detectionRange) / `spotter` / `blind`. Снаряд `hit:false` летит
  в точку падения (движущаяся цель уходит), урон — в точке: сплэш с линейным спадом; без сплэша — ближайшая сущность в 0.5 тайла.
  `friendlyFire` — сплэш бьёт и своих (без награды, без меток опасности). Событие `shot.hit = true` (кольцо падения — `impact`).
  Попадания hitscan-артиллерии — в конце прохода, снаряды — в `updateProjectiles` пачкой (как 11f).
- **bombard (юниты)**: юниты с indirect-оружием (остальные из выделения не трогаются), держат место (как hold, от текущей позиции).
  Отказы: `no artillery`, `units are retreating` (по топливу), `point is out of range` (ни одно indirect-оружие не достаёт [minRange, range]
  от места), `blind fire not available` (точку никто не видит и нет `blindFire`), `point is outside the map`. Indirect-оружия бьют только
  в точку; если точка стала невидимой без blindFire или вне досягаемости — молчат (не переходят на авто); прочее оружие — авто.
  Отступление (sustain) снимает bombard/watch, как entrench (после перевооружения — обычное поведение).
- **Башни** `setFireTarget`: только своя башня с indirect-оружием (`not your entity` / `no artillery`), те же проверки; `null` — авто.
  **blindFire у башен**: способностей в def нет, но `stats.hasAbility` учитывает `grantAbility` подходящих исследований (`appliesTo` any/tower).
- **Стат `scatter`** добавлен в оружейные статы (`weaponStat`), `mul`/`add` исследованиями.
- **15d watch**: `orderUnits watch {x,y,radius}` / `setFireTarget {point, watchRadius}` (→ `Entity.fireWatchRadius`): indirect-оружие выбирает
  (тем же правилом скопления) только врагов внутри круга, обнаруженных любой своей сущностью, независимо от `autoTarget`; вслепую не
  стреляет никогда (поэтому blindFire не нужен, без обзора — молчит). Отказ `invalid watch radius` (≤0, >`maxWatchRadius`); центр должен быть
  в досягаемости. `rules.orders.camoDetectionMul`: `entityStat(detectionRange)` × mul у скрытых сейчас (`stats.camoActive`: вкопанный
  засадник со способностью camouflage, не раскрыт; замаскированная структура, не раскрыта) — действует на бой, корректировку и туман.
- **AiView**: `AiTowerInfo.ind` / `AiUnitInfo.ind = [range, minRange, scatter]` самого дальнобойного indirect-оружия (с улучшениями).
- Тесты `artillery15` (21): корректировщик/без него/autoTarget off, stealth, разброс own/spotter (равномерность), улучшение scatter, уход
  движущейся цели, minRange, friendlyFire, выбор скопления, bombard (держит место, resume), blind без/с исследованием (×3), отказы, башня
  setFireTarget/null/blind через grantAbility, AiView, сейв посреди обстрела, зеркальная дуэль; 15d: watch только в зоне, молчит без
  обзора, лимит радиуса, башня watchRadius, маскированные корректировщики не раскрываются, camoDetectionMul, свой огонь по гнезду у зоны.

### 14c AI — решения (`ai/scripted.ts`, `ai/view.ts`, `ai/types.ts`, `tools/sim-probe.ts`; тесты `tests/ai.test.ts`; тест `sim.test.ts` — таймаут 60 с)
- **AiView**: `truck {id,cost,n}` (дешёвый наземный грузовик и сколько их у меня), `rts.plans` (maxPlans), в `army` — `f` (топливо, ед.), в defs — `fu` (расход на тайл).
- **Логистика**: грузовиков ≈ бронеединицы/2.5 (мин. 8, макс. 30; бронеединица — юнит с баком или hp ≥ 250, плюс в очереди), покупка `spawnUnit supply_truck fromId` завода (≤2 за раз, ≤4 в очереди). НПЗ — один на ~8 потребителей
  (до 4, триггер и по низкому запасу `stock < 15/юнит`), оружейный завод — на ~12 бронеединиц при нехватке снарядов; одна стройка завода за раз. Исследование с `productionRate` покупается первым (лаборатория при необходимости).
- **Оборона штаба**: удар по HQ/ключевому зданию → ВСЕ свои юниты в 30 клетках (резерв, окопанные, held, в походе, не только купленные ИИ) `attack-move` к угрозе; `defending` чистится от погибших (раньше блокировал запуск волн).
- **Маршрут-геометрия**: ломаная HQ→`route`→HQ врага с длинами дуг; `supply` = дуга последнего готового склада/завода у маршрута (HQ = 0).
- **Волны ногами (staging)**: при `route` и RTS-правилах (прямая полоса) волна идёт этапами: пункт сбора на дуге `supply+38` (первый — не дальше 0.4 длины, ≤ `L−30`, не под вражескими башнями) → `move attack` → пришли ≥60% — `entrench` (опоздавшие
  подкрепления присоединяются к той же волне и тоже окапываются) → ждёт следующего склада; когда он стоит (≥12 клеток вперёд) и ≥70% состава имеют топливо до следующего пункта — `matchSpeed` и дальше. Остальным — `resupply` (затем догоняют). Когда `L − supply ≤ 48` —
  последний бросок `resume` к штабу. Нет склада `DEPOT_WAIT` 150 с — штурм на собственном топливе, если ≥70% хватает. Запуск из резерва — только юнитами, чьего топлива хватает до пункта сбора (`топливо ≥ расстояние·fu·1.3 + 0.3·бак`).
- **Склады/засады/планы**: следующий склад — на дуге `supply+14…36`, не дальше группы (за ней), ≥14 от других, вне башен/групп врага; под него допускается +1 открытая площадка сверх `OPEN_SITES`; приказ `construct` на передовую площадку только когда рядом
  ≥3 боевых юнита (эскорт, `covered`); площадки склада — первыми. Гнёзда и засады — только за фронтом (`frontArc`: дальняя позиция группы, иначе 35% пути) и с прикрытием. `build` лишь размечает план; открытые площадки ≤ `maxPlans`; план, который никто не начал,
  продаётся (`sell`, возврат): передовой через 150 с (45 с, если волн нет), тыловой — через 300 с.
- **Пробник**: строка `ai 14c (trucks bought/stages/plan cancels/defenders)`.
- **Результаты** (контент 14b, 1800 с, 10 сидов, `--ai --ai-player`): дуэль 3/10 → 6/10 решающих (3:3 по сторонам), демо 0/10 → 0/10; аркада 10 (бот, 1200 с): бот проигрывает 610/665/584 с → 634/736/672 с (HEAD-ИИ → новый). Тесты 599/599 (+7).
- **Почему стоит демо** (дамп армий): обе стороны копят ~25–35 юнитов, волны 14–18 сходятся у моста на середине (дуга 35 из 88), одна из них вымирает, победитель остаётся без запаса; порог запуска `target` растёт (1800+0.3·t, +800 за провал) быстрее,
  чем доход (~5/с, 9k за 1800 с), поэтому после 1000 с новых волн почти нет; цепочка складов (нужно 2) не успевает. Потолок `target` 2600 демо почти не меняет (1/10), но ломает дуэль (6→1/10) — отброшен. Резерв: рычаги — доход демо и размер карты, не логика ИИ.

### 15c UI — решения (`ui/orders.ts`, `ui/hud-orders.ts`, `ui/hud.ts`, `ui/game.ts`, `ui/help.ts`, `ui/help-view.ts`, `render/renderer.ts`, `render/effects.ts`, `i18n/dict-ui15.ts` (новый); тест `tests/ui-15c.test.ts`)
- **Панель «Артиллерия»** (`artilleryControl`): у выделения с indirect-оружием (юниты — в `ordersPanel`, одиночная своя башня — в панели башни) кнопки «Обстрел (B)», «Наблюдение (V)»,
  у башен ещё «Авто» (`setFireTarget point:null`); у башни строка «Приказ» (автоматический огонь / обстрел x,y / наблюдение x,y rN). Горячие клавиши B и V (свободны; G/Q/X/R/M/F/H/WASD заняты).
  Новые режимы `OrderPick`: `bombard`, `watch {center?}`; `artilleryOf` (свои юниты + башни с `hasIndirect`), `fireCommands` (юниты → `orderUnits bombard/watch`, башни → `setFireTarget`).
- **Обстрел**: клик по точке; превью — кольца дальности каждого орудия (пунктир: макс. дальность, красный пунктир: `minRange`), круг разброса у курсора = макс. `scatter × mul` по орудиям, которые могут стрелять
  (`bombardInfo`: `pointSight` own/spotter/blind, `bombardReach`, `blindFire` через `hasAbility`); красный круг с крестом и отказ с тостом, если стрелять не может ни одно орудие (дальность, мёртвая зона, слепая точка без blindFire).
  **Наблюдение**: клик 1 — центр (должен быть в досягаемости), затем курсор задаёт радиус (`watchRadius`: 1…`maxWatchRadius`), клик 2 — подтвердить. Колесо не использовали (зум); Shift держит режим; Esc/ПКМ отменяют. Режим не сбрасывается при выделении башни.
- **Карта**: `drawFireMarks` — для выбранных орудий прицел (красный) в точке обстрела / жёлтый пунктирный круг зоны наблюдения + пунктир от орудия. Падения снарядов: `impact` с radius ≥ 1 — кольцо 0.8 с + вспышка (раньше 0.3 с).
- **Огонь по своим**: события не несут источник урона, поэтому HUD запоминает посадочные точки своих friendlyFire-выстрелов (`shot` своей стороны, ключ — `tx,ty`), по совпадающему `impact` метит зону и
  `damage` своим сущностям в `radius + 1.6` даёт строку чата «Огонь по своим: X задет своей артиллерией» (кулдаун 3 с на сущность). Ограничение: совпадение только при непересекающихся точках падения.
- **Справка**: у indirect-оружия строки «Огонь», «Разброс (сам/корректировщик/вслепую)», «Мёртвая зона», «Огонь по своим»; способность `blindFire`; пункт «Артиллерия и непрямой огонь» в энциклопедии (если в мире есть indirect-оружие).
  Описания исследований: к подсказке кнопки исследования/апгрейда добавляется авто-строка (`artilleryEffectNote`): слепая стрельба / разброс ×k (точнее на n%).

### 15b content — решения (`tools/demo-defs.json`, `tools/rts-overlay.mjs`; тест `tests/artillery15b.test.ts`)
- **Где живёт**: определения — в `demo-defs.json` (TD-уровни и simple берут подмножества по id → побайтово не изменились; арсенал 10 «всё»
  и демо/дуэль получают артиллерию). RTS-часть — в оверлее: `munitions_plant.produces += artillery_shells` (только снарядный цех),
  время стройки батареи `[100 с, crew 3, 400 материалов]`, `produceTime` гаубицы 40 с, `rules.orders.camoDetectionMul = 0.8` (`RTS_CAMO_DETECTION_MUL`,
  в `rtsRules` → затронуты и RTS-аркады 06/09/10; TD-уровни без блока `orders`).
- **Снаряды** `artillery_shells`: урон 70 (пех ×1.5, лёгкие ×1.3, броня ×0.8, строения ×1.0, воздух 0), сплэш 1.5, цена 6/снаряд (фугасный 0.5 → ×12).
  Скорость производства — как у цеха (3/с): «медленность» держится ценой и боезапасом, не ставкой (в ядре нет ставки по типу — см. отчёт).
- **Гаубица** `howitzer` (unit, tracked, speed 0.6): 450, hp 250 (light), боезапас 8, топливо 100, `detectionRange 4`, requiresBuilding barracks, `locked`.
  Оружие `howitzer_gun`: range 15, minRange 4, reload 7 с, снаряд 6 т/с, scatter 2.5, friendlyFire.
- **Батарея** `artillery_battery` (tower): 700, hp 450 (structure), ammoCapacity 24, detection 4, `battery_gun` range 16 (остальное как у гаубицы), `locked`, камуфляжного варианта нет.
- **Исследования** (все global, нужна лаборатория): `research_artillery` (600 ₽/60 с, unlock гаубицы и батареи), `research_artillery_recon` («Артиллерийская разведка»,
  500/50 с, требует «Артиллерия», grantAbility blindFire для `howitzer` + `artillery_battery`), `research_ballistic_tables` («Баллистические таблицы»,
  450/45 с, требует «Артиллерия», scatter ×0.7). ru/uk названия и описания (корректировщик, watch/setFireTarget, огонь по своим) есть.
- **Баланс (сценарии `artillery15b`, настоящие дефы демо, открытая карта)**: корректировщик — безоружный «наблюдатель» (корпус танка, обзор 5): шпик дальше дальности
  башни. Практический вывод: корректировщик должен видеть цель САМ, а любая башня с пушкой (cannon 8 / missile 9.5) видит его раньше, чем он её — настоящая цена артиллерии
  против пушечных башен. Гаубица + корректировщик с бесконечным подвозом снимает 4 MG-гнезда (2800 hp) примерно за 15–20 минут, за первые 60 с — ничего;
  без корректировщика не стреляет; на 8 снарядах кластер не снесён; 3 багги-рейда убивают гаубицу за <90 с; 2 гаубицы × 8 снарядов по штабу (hp 1500) с неуязвимым
  корректировщиком в 5 клетках: авто — −45 hp (выбирает скопления, не штаб), `bombard` по точке штаба — −485 hp (≈ 1/3). Вывод: не имба; при необходимости ослаблять —
  scatter/боезапас, усиливать — урон снаряда/скорость.
- **Дуэль скриптовый ИИ vs ИИ, 1800 с** (`sim-probe --ai-player`): сиды 1–10 — до 6 решающих, после 3; сиды 11–20 — до 0, после 2; всего 6/20 → 5/20 (шум: любое
  изменение мира, даже один `camoDetectionMul`, перетасовывает партии; варианты без артиллерии / без camo дают те же 3–4/10). ИИ артиллерию пока не строит.

### 15e. Медленные снаряды (архитектор)
`AmmoType.productionWork` (по умолчанию 1): работа завода на один снаряд; завод даёт `productionRate` работы/с. Артиллерийские
снаряды — 4 (на munitions plant 3/с → 0.75 снаряда/с). Пока работа копится на медленный снаряд, она не сгорает (банк до
`productionWork`); при блокировке (полный склад / нет денег / ничего не нужно) — как раньше, не больше 1.

### Демо/аркада 10 — решения (`tools/gen-demo-world.mjs`, `tools/gen-arcade.mjs` (09, 10), `tools/sim-probe.ts` (только бот), `src/content/default-world.json`, `arcade/09,10`; тесты `ai`)
- **Диагноз демо** (отладочные дампы ИИ в копии проекта): (1) ИИ строит дополнительные рудники, только пока `threat < 1`; в демо «угроза» постоянна, поэтому после стартового рудника и одного
  второго экономика застывала (~8,5 тыс. потрачено за 1800 с против ~15 тыс. в дуэли, где вторая половина карты спокойнее). (2) Дуга HQ→HQ ≈ 87, а «последний бросок» (`FINAL_REACH 48`)
  включается, только когда последний склад на дуге ≥ L−48 = 39; склада такого нет, цепочка не успевает, волны ходят этапами и гибнут у моста, цель `target` растёт на 800 за каждую неудачу.
  Просто деньги (доход 6, 15 тыс. потрачено) не помогли: 0/10. Склад на дуге 35 (х=39) тоже: до 48 не хватает 4 клеток, а вынесенный к реке склад сносят первой же волной.
- **Что сделано** (`gen-demo-world.mjs`, параметры `--cut/--income/--money/--ex/--depot`, значения по умолчанию = финальные; зеркало сохранено точно):
  - **карта 96×64 → 72×64**: полоса `[22, 22+12)` каждой половины вырезана (объекты из неё стянуты на край полосы), река x 34..37, дуга HQ→HQ ≈ 64; 3 моста, 2 брода, каньон, хребты, болота,
    леса остались (хребты стопкой — каньон стал плотнее); месторождения теперь 2×2 (раньше 2×1);
  - **стартовый склад** (`depot`, 22,29 — на дуге ≈ 18 за каньоном, дальше от реки): `L − supply ≈ 46 ≤ 48`, ИИ идёт на «последний бросок» без цепочки складов;
  - **экономика**: доход 3.5 → 12, деньги 750 → 1500, +3 готовых рудника на сторону (второе тыловое месторождение, фронтовое у каньона, спорное северное у реки) — как у дуэли по расходу (~13–15 тыс.);
  - `--hq at` и волны ×0.5 не менялись. Дуэль и её файл не трогали (в `tests/ai.test.ts` зоны пробного мира теперь считаются от ширины карты).
- **Что не помогло** (10 сидов 1800 с, решающих): доход 6 / 1 рудник 0; + склад у реки 0; ширина 72 без экономики 0 (демо 2/10 при доходе 6, склад 22,29); без передовых башен 0; штаб без орудия 2; без волн 0;
  волны ×1 1–2, ×1.5 1; ширина 80 0; доход 8/2 рудника 2; доход 12 без склада/ширина 96 с доходом 12 — 0–1. Нужны вместе и склад на дуге ≥ L−48, и доход ~10+.
- **Результаты демо** (скриптовый ИИ vs ИИ, `--ai --ai-player`, 1800 с): **до** 0/10 (сиды 1–10, все «playing», ~8,5 тыс. потрачено на сторону); **после** сиды 1–10: 9/10 решающих (3 побед player : 6 поражений),
  сиды 11–20: 6/10 (2 : 4) — всего 15/20, 5 побед : 10 поражений; время 728–1698 с. Перекос в сторону enemy — порядок обработки команд (как и в дуэли 3/10: 2 : 1); промежуточные конфигурации (доход 9–11,
  1–2 рудника) давали 4–5/10 с разделом ~50/50, выбрана «богатая». Дуэль не менялась: 3/10 (ИИ рабочего дерева; раньше было 6/10).
- **Аркада 10 — проигрыш бота — в основном баги бота, а не уровень**: (а) окно построек «в трети карты от HQ» при HQ у края **удваивалось вперёд** (x ≤ 28 на карте 40) — бот ставил башни и строителей прямо
  под вражеские танки, скармливал врагу бойни (бонусы за убитых) и терял всех грузовиков/завод (без завода нет материалов); (б) если нужной башне (ПВО) нет места, бот `return` и копил деньги вечно
  (3–5 тыс. без трат); (в) план стройки на клетке блокирует новый `build` («cannot place here»), бот повторял его до конца партии (НПЗ). Исправлено в `sim-probe.ts`: окно режется по краю карты,
  тип без места пропускается, клетки под своими планами не выбираются. Результат без правок уровня: сид 3 побеждает (1097 с), сиды 1–2 — ничья на 1800 с (ИИ окапывается, 235 доставок башням).
  Бот с «большой колонной» (3 пакета, потом 2) проверен и отброшен — не помог (убрано).
- **Уровень 10** (`gen-arcade.mjs`): вражеские деньги 600 → 300, доход 5 → 3, месторождения на стороне врага убраны (рудники ИИ давали ~+3/с; игроку месторождения/доход/старт не менялись). Остальное (волны, штаб 2000, оружие)
  то же. Бот (1200 с, сиды 1–3): **побеждает 746 / 685 / 719 с** (было: проигрыш 634–736 с), бездействие проигрывает (628 / 546 / 556 с). Для человека уровень остаётся жёстким: те же волны, ИИ-командир с бригадами
  и окопанной бронёй, а бездействие вылетает за ≈ 9 минут; человек, в отличие от бота, держит грузовики/завод вне досягаемости и строит второй завод.
- **06 и 09**: бот выигрывает (06 — 390–393 с; 09 — 543–618 с), бездействие проигрывает. Но бездействие в 09 внезапно **выигрывало** (534–546 с, готовые башни пережили волны; вероятно, из-за правок ИИ/ядра соседних
  исполнителей) — добавлены две тяжёлые поздние волны (295 и 300 с до сдвига на +120; тест `arcade` ограничивает последнюю волну 420 с), теперь бездействие проигрывает на 478–481 с.
  TD-уровни 01–05, 07, 08: байты файлов равны прежним, бот побеждает как раньше (проверено на 01, 03, 05, 08 — те же времена).
- Тесты: 612/612 (`ai.test.ts`: зоны пробного мира от ширины, продажа стартовых рудников врага в тесте «без казарм»).

## Фаза 16 (2026-12-10): маскировка по местности, дорожные работы, ограничение огня по своим, точки сбора зданий, большие карты, фиксы плейтеста #4

Решения игрока: огонь по своим не отключаем полностью (иначе имба «пробрался, окопался, артиллерия держит периметр»);
маскировка зависит от местности (лес — хорошо, дорога — нельзя); дороги можно прокладывать (и лес вырубать), чтобы
защитить базу от лазутчиков; рядом с вражескими постройками маскировка не работает. Карты больше; точка сбора у каждой
казармы/аэродрома в любом месте карты. Всё — правилами/данными, TD-миры байт-в-байт прежние (дефолты = старое поведение).

Контракты (архитектор, `schema.ts` / `types.ts`):
- `TerrainType.camoRevealMul` (null = маскировка невозможна, нет = 1) — множитель дальностей раскрытия маскировки по клетке центра.
- `rules.orders.camoRevealRange` (0 = выкл): враг в этом радиусе (× camoRevealMul) раскрывает окопанного замаскированного юнита
  (как `revealCamoByProximity` для построек). `rules.construction.camoRevealRange` тоже × camoRevealMul.
- `rules.construction.camoDenyRadius` (0 = выкл): в радиусе от готовой вражеской постройки маскировка не работает.
- `BuildingKind 'terrain'` + `BuildingDef.terrainWork {to, from[]}`: дорожные работы/вырубка. План/площадка как у постройки (бригады,
  материалы, maxTerrainPlans отдельно от maxPlans), не блокирует движение, не цель автоогня; по готовности исчезает, клетки → `to`,
  запись в `GameState.terrainEdits` (индекс клетки → id местности), `grid.version++`; createGrid/загрузка применяют правки.
  RefTarget 'terrainTypes' (validate проверяет ссылки).
- `rules.artillery.friendlyDugInMul` (урон своим окопанным и постройкам), `autoTargetClearance` (автоцель/наблюдение не берут цель,
  если рядом свой; приказ «обстрел» игнорирует).
- `rules.construction.guardMaxNonCombat` — сколько строителей уходит в охрану небоевого здания.
- `rules.logistics.constructionTrucks` — грузовики, приоритетно возящие стройматериалы.
- `Entity.rallyPoint` + команда `setBuildingRally {entityId, point|null}`: выпущенные зданием юниты получают приказ move в точку.

Распределение: 16a ядро (Opus) → 16b UI (Sonnet, параллельно с 16a по контрактам) → 16c контент/карта/ИИ (Sonnet, после 16a).

### 16b UI — решения

- **Работы по местности** (`kind 'terrain'`): отдельная группа «Местность» в меню строительства (`hud.renderBuild`, нумерация горячих клавиш общая). Валидность призрака — `terrainWorkValid` (`ui/terrain-work.ts`): клетки в границах, без построек, местность ∈ `terrainWork.from`; `terrain.buildable` и build-зоны не проверяются (решение ядра — финальное, UI лишь подсказывает). Для 1×1: mouse down → протяжка → mouse up выдаёт по `build` на каждую валидную клетку линии (`dragLine`: прямая/«Г», по длинной оси сначала; в режиме очереди — `queue`). Shift оставляет режим. Лимит `maxTerrainPlans` в UI не проверяется — причины отказа показывает ядро.
- Площадка работ рисуется пунктиром поверх цвета целевой местности + полоса прогресса (`drawTerrainSite`); план — обычный пунктирный `drawPlan`.
- Кэш местности рендера теперь включает `grid.version` (раньше только размер/цвета) — перерисовка при правках `grid.terrain`; миникарта уже ключилась по `grid.version`.
- **Подсказка местности**: строка маскировки по `camoRevealMul` (`camoQuality`: null → «невозможна», <1 хорошая, >1 плохая) в тултипе под курсором (`TerrainInfo.camo/camoMul`).
- **Точка сбора здания**: у выбранной своей законченной казармы/аэродрома кнопка «Точка сбора» (режим `buildingRallyPick`, клик по карте → `setBuildingRally`) и «Сбросить» (`point: null`). Правый клик при выбранном здании **и отсутствии приказуемых юнитов** тоже задаёт точку (раньше в этом случае просто снимал выбор; приказы юнитам не затронуты; Esc снимает выбор). Флаг + пунктирная линия от здания рисуются, пока оно выбрано (`drawBuildingRally`). Общая точка сбора отряда (`setRally`) не изменена.
- **Артиллерия**: подсказки «Обстрел»/«Наблюдение» и строка «Огонь по своим» в справке дополняются строками из правил (`friendlyDugInMul<1`, `autoTargetClearance>0`; `artilleryRuleNotes`).
- **Баг «retreating ret:ammo при a100»**: UI-метка (`hud.stateLabel`) берёт `state`/`retreatReason` напрямую из сущности, своей производной логики нет — значит это состояние ядра (вероятно `retreatReason` / `state 'retreating'` не сбрасывается после дозарядки); UI не маскирует.
- Строки: `i18n/dict-ui16.ts` (en/ru/uk). Тесты: `tests/ui-16b.test.ts`.

### 16a — решения (`core/stats.ts`, `orders.ts`, `combat.ts`, `grid.ts`, `economy.ts`, `construction.ts`, `logistics.ts`, `sustain.ts`, `sim.ts`, `movement.ts` (1 строка), `waves.ts` (1 строка), `validate.ts`; тесты `tests/phase16a.test.ts` (19), `tests/editor-refs.test.ts` (+ работа местности в «все ссылки»))
- **Маскировка и местность**: `stats.camoTerrainMul(e)` — `camoRevealMul` клетки центра (нет = 1, вне карты = 1, null = нельзя);
  `stats.camoPossible(e)` = mul ≠ null и (при `camoDenyRadius` > 0) рядом нет готовой вражеской постройки. Проверка «рядом» — по
  `grid.occupancy` в квадрате ±r (расстояние до ближайшей точки клетки ≤ r ⇒ до контура постройки ≤ r), без кэшей: чистая функция
  состояния, дёшево. Планы и дорожные работы не в сетке — не запрещают сами собой; стройки — `buildRemaining > 0` → не считаются.
  `camoHidden` / `effectiveStealth` / `camoActive` учитывают `camoPossible` (нельзя = как без маскировки). Новый
  `stats.unitCamoCandidate` (засада, вкопан, способность camouflage) — общий для stats/orders.
- **Раскрытие близостью**: `orders.revealCamoByProximity` — для построек `construction.camoRevealRange × mul`, для юнитов-кандидатов
  `orders.camoRevealRange × mul` (0 = выкл, как раньше); `revealed ≥ dt` на тик, как в 13c. `mul = 1` — радиус не умножается (байт-в-байт).
- **Дорожные работы** (`kind 'terrain'`): `stats.isTerrainWork`. Не в сетке нигде: `placeStructure`/`startPlan` не занимают клетки,
  `removeEntity` не освобождает (и не трогает `grid.version`), `loadState` не занимает. Размещение: `grid.canPlace` с `defId` работы —
  каждая клетка ∈ `terrainWork.from` (buildable/дорога игнорируются), свободна, в зонах стройки (как у построек). Пересечения —
  `economy.terrainWorkAt` (начатые площадки работ любой стороны: они видимы) + `ownPlanAt`; общая проверка для команды и UI —
  `economy.placementError(ctx, side, defId, x, y)` (строения тоже не ставятся на площадку работы; волны — тоже). План работы, на
  который построили/начали чужую работу, — возврат денег (`planSpotTaken` видит и работы). Планы: `planCount(ctx, side, terrain)` —
  по умолчанию только обычные (UI-счётчик maxPlans не изменился), `maxTerrainPlans` — отдельно, отказ тот же `too many plans`.
  План работы не ждёт «юнитов на клетке» и строители не выходят из его контура. Бригады/материалы/грузовики/инженеры — как у построек.
  Не цель автоогня (`combat.validTarget`; приказ «атаковать» может назвать её; сплэш задевает), не цель волн (`movement.findGoal`),
  не охраняется (`invalid guard target`), камуфляж игнорируется. **Готово**: `'built'` (единственное событие; после него сущности уже
  нет — UI/рендер должны это терпеть), бригада освобождается без охраны (hold на месте → снова набирается), `economy.completeTerrainWork`:
  `grid.setTerrain` (новый массив `grid.terrain` — кэши по идентичности, напр. стоимости путей, перестраиваются; `grid.version++`),
  `state.terrainEdits[i] = to`, `removeEntity` (без возврата денег, без `destroyed`). `createGrid(world, defs, edits?)`,
  `grid.resetTerrain` — `loadState` восстанавливает карту + правки (нет правок → чистая карта); рестарт = новый Simulation.
  Хэш включает `terrainEdits` (он в GameState). validate: `terrain` без `terrainWork`, `terrainWork` у не-`terrain`, неизвестные id
  в `to`/`from[]`, работа в `map.structures` (предустановка бессмысленна — правьте карту) — ошибки.
- **Артиллерия**: `friendlyDugInMul` — множитель в `combat.impact` (и сплэш, и прямое попадание снаряда без сплэша) по своим, если
  это постройка или вкопанный юнит (`state 'entrenched'` либо entrench/ambush с `dug`). `autoTargetClearance` — `WeaponCtx.clear`
  (только `friendlyFire`-оружие); `autoValid` = validTarget + «нет своего (юнит/постройка, не план, не работа) в радиусе от цели»
  — для автоцели indirect (скопление, в т.ч. зона наблюдения), удержания текущей цели и обычного автовыбора; цель приказа attack и
  точка bombard/setFireTarget — без проверки.
- **guardMaxNonCombat**: в `releaseCrew` лимит охраны = min(guardMaxNonCombat, maxPerStructure) для построек без оружия
  (`entityWeapons` пуст); работы — 0.
- **constructionTrucks = N**: пока у стороны есть открытая потребность стройматериалов (стройка/план, за вычетом везомого), N
  грузовиков стороны с наименьшими id «закреплены»: при выборе работы (idle) берут только стройматериалы (tier 2), иначе ждут дома
  (повтор каждые 0.5 с); начатый рейс доводят до конца. Причина плейтеста — все грузовики в рейсах; обычный диспетчер и так ставит
  стройматериалы первыми, поэтому нужна именно резервация. Минус: при недостижимой стройке N грузовиков простаивают (выбор контента).
- **Точка сбора здания**: `setBuildingRally` — своё готовое здание kind barracks/airfield (`invalid launch building`,
  `structure is under construction`, `point is outside the map`, `not your entity`; новых строк-отказов нет), null — сброс; роль
  `structures` её не может (как setRally). `launchUnit(..., from)`: guardId → охрана; hold → hold; иначе боевой юнит из здания с
  `rallyPoint` получает **attack-move** в точку (`orders.sendToRally`; авиация по прибытии кружит, как обычный move), это важнее
  `rules.squads`; без точки — как раньше. Для мгновенного spawnUnit и производства. Сохранение — поле Entity.
- **Баг «retreating ret:ammo при a100»** — ядро: грузовик дозаправил/дозарядил отступающего в пути, а проверка возврата была только на
  базе. `sustain.retreatStep`: если причина больше не срабатывает (для 'order' — без этого условия) и `resumeReady` — `finishRearm`
  на месте (`rearmed`). Проверка на 20 контент-мирах с ботами (400 с): срабатывает в arcade 03/04/08 (1–4 раза), в default-world и
  simple — 0. Прочие изменения при дефолтах не меняют поведение (все старые тесты зелёные без правок, кроме `editor-refs`).
- Для 16b (UI): `placementError` для превью; `planCount(ctx, side, true)` + `maxTerrainPlans` для счётчика работ; перерисовка
  местности — по смене `grid.terrain` (идентичность) или `'built'` работы (`renderer.invalidateTerrain`), сущность к тому моменту
  удалена; `camoPossible` / `camoTerrainMul` — подсказка «здесь маскировка не работает». Для 16c (ИИ/контент): AiView не знает о работах
  и точках сбора зданий; дорожные работы в `map.structures` запрещены.

### 16c — решения (`tools/rts-overlay.mjs`, `gen-demo-world.mjs`, `gen-arcade.mjs`, `gen-duel.ts`, `src/mapgen/index.ts` (1 условие), `src/ai/scripted.ts`, `src/ai/view.ts`; тест `tests/phase16c.test.ts`)
- **Данные только для RTS-миров** (оверлей; `demo-defs.json` не тронут → TD-уровни 01–05, 07, 08 и simple байт-в-байт прежние, проверено `git diff`): `rtsTerrainTypes` (лес `camoRevealMul` 0.4, дорога/мост `null`,
  новый тип `sand` — песок, char `d`, moveCost foot 1.5 / wheeled 2.4 / tracked 1.8, 1.6; трава без поля = 1), `rtsExtraDefs` (работы `road_work` — 1×1, 10 ₽, 20 с при бригаде 2, 20 материалов, from grass/sand/forest → road; `clear_forest`
  — 5 ₽, 15 с, без материалов, forest → grass; оба не `locked`, значит доступны игроку в меню «Местность»; юнит `observer` — 120 ₽, безоружный, foot, обзор 6, точность 0.9, hp 40, `entrench`+`camouflage`, 8 с из казармы),
  `rtsRules` (+`orders.camoRevealRange 2.5`, `construction.camoDenyRadius 3 / guardKeepBuilders 2 / guardMaxNonCombat 1`, `logistics.constructionTrucks 1`, `artillery.spotterScatterMul 1.2 / friendlyDugInMul 0.3 / autoTargetClearance 3`).
  Применяется в демо, дуэли (через демо), RTS-аркадах 06/09/10 (там работы и песок есть; наблюдатель — где есть казарма). Бот на 06/09/10 по-прежнему побеждает (375 / 544 / 604 с).
- **mapgen**: роли местности ищутся по свойствам, и песок (дешевле леса) был бы выбран «лесом» → `gen-duel.ts` прячет `sand` от генератора и красит зеркальные песчаные пятна после; в `pickDefs` волны больше не берут безоружные юниты (наблюдатель).
- **Карта демо** (`gen-demo-world.mjs`): рисуется на 110×90 (деталь половины x < 55, зеркало), `--cut N` вырезает полосу [22, 22+N) в каждой половине; **по умолчанию `--cut 10` → 90×90** (было 72×64). 3 дороги по y 14/44/75, река x=44..47 (при 90),
  мосты/броды, каньон на главной дороге, хребты, болота, ~25 лесных пятен в половине (у дорог и мостов — засады; у баз — «чтобы было что вырубать»), ~13 песчаных, 9 месторождений на половину (тыл ×2, фланги ×2, фронт у каньона, дальние края ×2, спорные у реки ×2),
  стартовые рудники 3 (тыл-2, фронт, фланговое), стартовый склад теперь на точке сбора первого этапа (`--depot 44,41` до сжатия) — на дуге ≈ 0.4 L. Дуэль оставлена 96×65 (бóльшие дуэли — 0/10 решающих: слабая экономика 3/с, без склада; не дёшево).
- **ИИ — исправления**: (а) `view.buildings` не содержит `kind 'terrain'` (ИИ никогда не строит работы; заодно ломали ключ `sizes` — 1×1 «последнего определения» стал бы `clear_forest`, и подсказки склада шли бы только по лесу), `view.units` — только вооружённые (наблюдатель не армия);
  (б) подсказки: `buildingSpot` считает занятой не только точку-ключ, но любую точку footprint'а ±2 (раньше 1×1-башня/склад на (x,y) не мешала 2×2-лаборатории рядом с тем же углом — отказ «cannot place here»), тест проверяет каждый hint по `placementError` для каждого определения этого размера;
  (в) атака: в RTS-мирах ИИ **всегда** ступенчатый по маршруту (раньше при лучшей «полосе» с waypoint шёл мимо складов, кучками); точка стоянки `stageArc` — ближайшая к цели **точка маршрута** (на ней можно поставить склад), вне досягаемости видимых башен/батарей (+`STAGE_PAD 6`)
  и не дальше `0.5 L − STAGE_GAP 10` (две стоящие группы на зеркальной карте ≥ 20 тайлов друг от друга — раньше они дрались у реки и расстреливали склад-стройку); склад ставится и **на самой точке стоянки**; группа держит линию (окопана, довозят/дозаряжают на передовом складе) и идёт **одной группой** (`committed`),
  когда есть склад на точке и ≥ `COMMIT_N 20` юнитов после `STAGE_MIN 30` с и она перевешивает видимого противника (×1.3 + 200), либо `STAGE_FORCE 300` с (≥ 8 юнитов); идут только отдохнувшие (хватает топлива до цели), остальные дозаправляются и остаются; ушедшие — отдельная волна, не растаскивают остаток.
  Идущие в атаку не получают приказ «домой за патронами» поштучно (`committed` исключены из `resupply`); `FINAL_REACH` 48 → 64; «преимущество» (`ahead`) теперь работает и в RTS (≥ 0.35 цели). (г) **Точка сбора зданий**: каждой готовой казарме ИИ один раз ставит `setBuildingRally` на первую точку маршрута перед базой; купленные оттуда юниты идут туда сами (без `hold`).
  Огонь артиллерией ИИ не добавлен.
- **Замеры** (`sim-probe --ai --ai-player`, 1800 с, ИИ vs ИИ, одна и та же карта; решающих / сидов): 72×64 было 15/20; **110×90 — 2–4/10** при всех доработках (богаче экономика ×2 — 1/10; склад на точке стоянки — 4/10); 96×90 — 4/10; **90×90 — 8/10 (сиды 1–10) и 18/20 (сиды 1–20: 11 побед player : 7 поражений, 2 «playing»), средняя длина решающих ≈ 1044 с (17 мин, 793–1585)**;
  86×90 — 8/10; 82×90 — 10/10 (≈ 1100 с). Механизм: две зеркальные группы по 40–50 юнитов упираются друг в друга у реки; чем длиннее путь пополнения, тем легче обороняющемуся (передовой склад строится ~200–300 с и сносится). Компромисс: 90 в ширину (≈ ×1.9 площади, длина маршрута 82 против 64); 110 доступна `--cut 0`, но ИИ там мало заканчивает партии.
  Дуэль (96×65): 1/10 (старый файл с новым ИИ — 3/10, как раньше; шум).
- Тесты: `tests/phase16c.test.ts` (7), правки `tests/default-world.test.ts` (работы не в проверке времён стройки, guardKeepBuilders 2), `tests/ai.test.ts` (клетка дороги); всего 646/646.
- Открыто: на 110×90 ИИ упирается в «стену» у реки (нужны осадные/артиллерийские приёмы ИИ или ослабление обороны моста); `observer` ИИ не использует; дорожные работы ИИ не прокладывает.

## Фаза 17 (2026-12-11): огромные карты, покупка грузовиков, полевой склад «быстро и хлипко + укрепление», фиксы плейтеста #5

Решения игрока: генератор карт — до 300×300 и больше (сейчас лимит 160×100); грузовики можно докупать; полевой склад
строится быстро, но хлипкий, а укрепляется отдельно — за время и дополнительные материалы; баги плейтеста #5 — чинить.
Плейтест #5: партии длинные не из-за размера, а из-за одной переправы и снабжения на 40 клеток; денег девать некуда
(казарма делает по одному); 5 грузовиков на 20+ танков.

Контракты (архитектор):
- `UpgradeDef.upgradeTime` / `materials` (local): улучшение на объекте идёт по времени и требует подвоза материалов;
  `Entity.upgrading {upgradeId, remaining, materialsNeeded}`; эффекты — по завершении. Так делается «укрепление полевого склада».
- `BuildingDef.maxExtraTrucks` + команда `addTruck` + `Entity.extraTrucks`: докупка грузовиков (цена = стоимость юнита
  грузовика, время = truckRebuildTime), работает и для складов, если у них задан truckUnit.
- `BuildingDef.productionSlots` — сколько юнитов казарма/аэродром делает одновременно.
- `rules.orders.entrenchCamo` — «окопаться» юнитом с маскировкой тоже маскирует (стреляет свободно, раскрывается выстрелом).
- `rules.orders.springOnDamage` — засада срабатывает, если по ней попали.
- `rules.artillery.clearanceIgnoresDugIn` — свои окопанные не мешают автоогню/наблюдению.

Распределение: 17a ядро (Opus) ‖ 17b генератор огромных карт (Sonnet) ‖ 17c UI (Sonnet) → 17d контент/ИИ (Sonnet).

### 17c UI — решения

- **Чистые хелперы** — `ui/ui17.ts` (тесты `tests/ui-17c.test.ts`), строки — `i18n/dict-ui17.ts` (en/ru/uk; переопределяет `hud.keys`).
- **Локальные улучшения с временем**: кнопка показывает время и `▤материалы`, тултип — «занимает N с», «нужно N стройматериалов», причину блокировки; пока у сущности `upgrading`, все кнопки отключены (тултип «другое улучшение уже идёт»), под ними — строка «Улучшается: …», полоса `1 − remaining/upgradeTime` и «ждёт материалы: N» при `materialsNeeded>0`. На карте над строящимся улучшением — оранжевая полоса (серая при ожидании материалов; `renderer.drawSiteAndProduction`), выше полосы производства.
- **Подсказка требований** (исследования и локальные улучшения): тултип/причина «Требования не выполнены: <имена>» (`missingRequires`: нет ни в `researched`, ни в `entity.upgrades`).
- **addTruck**: у своего готового здания с `truckUnit` и `maxExtraTrucks>0` — «Купить грузовик (+1) · цена$», тег «доп. N/max», «Грузовиков жив X из truckCount+extra» (`trucksOwned` по `homeId`). Лимит — кнопка отключена. Строка «Фабрика» тоже считает `truckCount+extraTrucks`.
- **productionSlots**: `site.productionEntries` — `active` у первых `productionSlots` элементов площадки (число читается из def здания); заголовок списка «· в работе N» при N>1; полоса на карте — максимум прогресса по активным.
- **Приказы**: подсказка «Окопаться» добавляет строку про маскировку при `rules.orders.entrenchCamo` и юнитах с `camouflage`, а для безоружных юнитов с маскировкой (наблюдатель) — что окапывание это его основное действие; «Засада» — строку про `springOnDamage`. Метка кнопки не менялась.
- **Запас склада (`setStockTarget`)**: у своего готового склада (`storage>0`) блок «Держать запас: N%» — пресеты 0/25/50/75/100 % + «По умолчанию» (`fraction:null`), строка «Запас have/cap · %», тултип про опасные места. `depotInfo.requesting` теперь использует `e.stockTarget ?? DEPOT_REQUEST_FILL`.
- **Большие карты**: `Camera.minZoom` (по умолчанию 0.35); `game.updateMinZoom` ставит `minZoomFor(карта, вьюпорт)` = min(0.35, fit×0.9) — при 400×400 карта целиком помещается. Миникарта и так масштабируется по аспекту (клик/протяжка → `centerOn`+`clamp`), работает без изменений. Краевой прокрутки нет (только WASD/стрелки/ПКМ-тащить); скорость WASD — в экранных px/с (на малом зуме это больше тайлов), **Shift = ×2.5**.
- **Группы управления**: Ctrl/Cmd/Alt+1..9 — задать группу из выделенных своих сущностей; цифра — выбрать группу, **только если группа задана и жива**, иначе цифра остаётся горячей клавишей меню строительства (конфликт `1-9 build` решён так; с Shift — всегда стройка/очередь); повторное нажатие в пределах 400 мс центрирует камеру на центроиде. Группы не сохраняются и локальны для клиента. Мёртвые удаляются при обращении.
- Открыто: на Windows/Linux Ctrl+цифра перехватывается браузером (вкладки) — для этого есть Alt+цифра; рендер при зуме <0.1 не оптимизировался (иконки мелкие, culling есть); краевой скролл мышью не добавлялся.

### 17b — решения (`src/mapgen/{options,terrain,index}.ts`, `tools/gen-huge.ts`, `src/content/duel/02-huge.json`; тесты в `tests/mapgen.test.ts`)
- **Лимиты**: ширина 32–400, высота 20–400 (нечётная, ≤399), дорог 1–8, переправ (`bridges`) 0–16, месторождений на сторону 0–24. Схема карты допускает 512.
- **Опция `layout: 'auto' | 'classic' | 'large'`** (по умолчанию `auto` = large, если ширина×высота > 16000, т.е. больше 160×100). Classic побайтно прежний (тот же поток rnd; `01-crossroads.json` не менялся).
  Large добавляет: (а) дополнительные извилистые реки в левой половине (`floor((cx−30)/50)` штук, зеркало справа): на 300 — 2+2+центральная = 5 рек; (б) броды: `bridges` на **каждую** реку, разнесены по высоте и сдвинуты между реками
  (без ford-местности — боковые мосты только у центральной реки, остальные пересекают дороги); (в) дороги: >4 — равномерно (`evenRows`), на 300×300 с 6 дорогами ≈ 11 переходов центральной реки; (г) лесные пояса вдоль дорог (±3–6 клеток, длина 18–50) — места для засад;
  (д) песчаные пятна (~W·H/1500) поверх травы; (е) цепочки хребтов/болот длиннее; (ж) месторождения: «зоны расширения» равномерно по x от базы к фронту (точка `n`-го ≈ 12 + (zoneW−16)·(n−½)/(D−1)), плюс спорные у центра через каждые ~60 строк (в classic — одно).
- **Роль песка** (`terrainRoles().sand`): второй «обычный» проходимый дорогой тип без маскировки; лесом теперь считается тип с `camoRevealMul < 1` (иначе — самый дешёвый, как раньше). `gen-duel.ts` по-прежнему прячет песок и красит сам (classic не рисует песок — вывод `01-crossroads` не меняется); `gen-huge.ts` песок не прячет.
- **`tools/gen-huge.ts`** (`--size 300 --seed 1709 --waves 0`): `src/content/duel/02-huge.json` («Duel: Vast Lands»), 300×301 (300 — нечётная высота 301 — оставлена: генерация 30 мс, ограничений нет, 256 не нужен), 6 дорог, 5 бродов на реку, 14 месторождений на сторону, старт 1500 ₽, доход 6,
  волны выключены (`waveScale 0`; остаются стартовые строители), ИИ врага `scripted`, JSON 160 КБ. Меню дуэлей берёт `src/content/duel/*.json` через `import.meta.glob` — новая карта появляется сама, правок UI не нужно.
- **Замеры**: генерация 300×300 ≈ 30 мс (с проверками путей трёх мобильностей); `sim-probe 02-huge.json 600 --ai --ai-player --seed 1` — 30 с стенного времени на 600 с игры (≈ 20× реального), без падений; ИИ за 600 с никого не атакует (по 1 складу, 5 грузовиков, 32 поставки, 0 потерь): партия не закончена — это задача ИИ-работника.
- Тесты: нормализация лимитов, роль песка, large 300×300 (время <5 с, валидность, симметрия, ≥9 переходов центральной реки, вторая река, месторождения, пути трёх мобильностей, дороги целы), детерминизм, `auto` = classic до 160×100, 02-huge валидна и симметрична. Всего 665/665.
- Открыто: ИИ не использует передовые склады на такой дистанции (нет атак за 600 с); нет стартового передового склада на карте; поперечных дорог между полосами нет (юниты между полосами идут по бездорожью); размер мира 4 МБ в памяти не измерялся, UI-форма `mapgen-form` показывает старые максимумы только если читает `MAPGEN_LIMITS` (читает — подхватит сама).

### 17a — решения (`core/economy.ts`, `construction.ts`, `logistics.ts`, `sustain.ts`, `orders.ts`, `combat.ts`, `stats.ts`, `types.ts` (событие `upgraded`, `rally?` у приказа move); тесты `tests/phase17a.test.ts` (20), правки `fixes13` / `production13` / `phase16a`)
- **Улучшения по времени** (`upgradeTime > 0` или `materials > 0` при включённых `construction.materials`; у юнитов материалы всегда 0):
  деньги сразу, `Entity.upgrading`, эффекты — по завершении (`withHpDelta` + `syncWeaponStates`), событие **`upgraded {entityId, upgradeId}`**.
  Одно за раз: второе (любое, и мгновенное) — отказ **`already upgrading`**; на стройке/плане по времени — `structure is under construction`
  (мгновенные — как раньше). Материалы: `construction.materialsNeed` отдаёт нужду `construct` (tier 2, учитывается `constructionTrucks`),
  грузовики возят в `entity.materials`; `economy.upgradeStep` (в `updateEconomy`, до стройки) сначала забирает доставленное в улучшение,
  потом остаток идёт в ремонт. Прогресс как у стройки: доля времени ≤ доля доставленного (0 доставлено — таймер стоит; время 0 — готово, когда
  всё привезли). Продажа посреди: `sellRefund × (cost + все локальные улучшения, включая текущее)`; материалы не возвращаются. Уничтожение — всё
  пропадает. Сохранение — поле сущности. **Склад-хранилище** (готовый depot — `isStore`) теперь принимает материалы для себя (улучшение/ремонт):
  при разгрузке сначала в `materials`, остальное — в склад; `servesMaterials` считает такие рейсы материальными (раньше ремонт склада материалами
  был сломан — всё уходило в запас).
- **addTruck**: своё готовое здание с `truckUnit` и `maxExtraTrucks > 0` (`cannot add trucks here`, `structure is under construction`,
  `truck limit reached`, `not your entity`, `not enough money`); цена = `cost` грузовика; можно ставить в очередь. `maintainTrucks` держит
  `truckCount + extraTrucks`, недостающий (купленный или потерянный) — через `truckRebuildTime`; первая активация — только `truckCount`.
  Работает для любого здания с `truckUnit` (склад тоже): дом-склад — источник погрузки как любой склад, остаток рейса возвращается в него;
  излишки (`dispatchDepot`) толкает только дом-завод (без пинг-понга складов). Продажа здания — грузовики остаются сиротами (adoptHome).
- **productionSlots**: на площадку одновременно идут первые N позиций (точки появления — 1). По умолчанию 1 = как было.
- **entrenchCamo**: `stats.unitCamoCandidate` включает окопанный (dug) приказ `entrench` при способности `camouflage` → вся маскировка 16a
  (местность, `camoDenyRadius`, `camoRevealRange`, `camoDetectionMul`); стреляет свободно, `onFired` раскрывает на `revealTime`.
- **springOnDamage**: `combat.applyDamage` — урон от другой стороны по члену невзведённой засады взводит всю группу (`orders.springAmbush`,
  одно `ambushSprung`); огонь по своим — нет.
- **clearanceIgnoresDugIn**: `combat.ownNear` пропускает своих окопанных юнитов (`dugIn`).
- **stockTarget** (`setStockTarget`): своё готовое здание kind depot с `storage > 0` (`not a depot`, `structure is under construction`,
  `invalid stock target` — не число/не конечное; клэмп 0..1; null — удалить). Смысл: **уровень заполнения** — доля доли типа:
  `share = storage × target / типов`, запрос при `< DEPOT_REQUEST_FILL (0.6) × share`, заполняется до `share`; 0 — ничего не просит;
  по умолчанию (нет поля) = 1 — байт-в-байт как раньше. Излишки/разгрузка в склад/возврат домой ограничены `storage × target`.
  **Для UI**: `ui17.stockTargetOf` по умолчанию должен быть 1 (не 0.6), индикатор «просит» — `stock < 0.6 × (stockTarget ?? 1) × storage / типов`.
- **Плейтест #5**: (a) отступление, отменённое приказом move, после **прибытия** (move.arrived) снова срабатывает (приказ выполнен);
  явный hold продолжает подавлять (стоит, грузовики довозят — `topsUp`), `resume` стирает «подавляющую» причину; отказ от ожидания на базе без
  приказа — как раньше (подавлено, пока не пройдёт). Минус: юнит с move, сдавшийся на пустой базе, ездит туда-обратно (база ↔ точка).
  (b) В пути: причина больше не срабатывает → если срабатывает другая — она становится `retreatReason` (реально отступает за ней); если ни
  одна — юнит перестаёт отступать, как только своя причина достигла уровня возврата (бак 47 % > порога 20 % — не повод ехать домой). На базе
  по-прежнему заправляется до `resumeReady`. (c) Позиция производства, чьё здание погибло/продано **или ещё строится**, переезжает в
  ближайшее готовое своё здание того же def (грузовики — завод того же def; погибший — любой завод), оставшееся время сохраняется; нет
  такого — погибшее → возврат денег, строящееся → ждёт (часы стоят) и стартует по готовности. Причина зависания в плейтесте не найдена
  в коде (вероятно, стройку казармы не строили — см. d — и позиции копились до `maxQueue`). (d) `sendToRally` ставит `move.rally = true`;
  `construction.recruitable` берёт и таких строителей (в пути или на точке сбора).
- Новые строки отказов для UI (`i18n/reasons.ts`, `tests/reasons.test.ts` падает, пока их нет): `already upgrading`, `cannot add trucks here`,
  `truck limit reached`, `not a depot`, `invalid stock target`. Комментарий к `ProductionItem.left` в types.ts («только первая») устарел — слоты.

### 17d — решения (`tools/rts-overlay.mjs`, `tools/sim-probe.ts`, `src/ai/{scripted,view,types,lanes}.ts`; миры demo / duel 01 / arcade 06, 09, 10 / duel 02-huge перегенерированы; тесты `ai`, `default-world`)
- **Данные (только RTS-миры, через `rtsDefs`/`rtsRules`; TD-уровни байт-в-байт прежние — `git status`)**: `field_depot` — hp 120, storage 100, buildTime 25, 2 строителя, 60 материалов, `truckUnit supply_truck`,
  `truckCount 0`, `maxExtraTrucks 2`; локальное улучшение **`fortify_depot`** «Укрепление» (80 ₽, `upgradeTime 60`, 200 материалов; hp ×3, storage ×2; в `upgrades` склада). Заводы с `truckUnit`: `maxExtraTrucks 5`;
  казарма `productionSlots 2`. Правила: `orders.entrenchCamo`, `orders.springOnDamage`, `artillery.clearanceIgnoresDugIn` = true.
- **View**: `AiBuildingInfo.xt` (докупка), `.sl` (слоты), `AiStructure.xt / upg / tgt`; `route` на длинных картах — шаг 14 клеток (было `len/8` → 44 на 300 клетках, из-за чего передовой склад часто негде было поставить), до 40 точек;
  новое `alts[i]` = маршрут и места под склады для каждой полосы `lanes[i]` (`lanes.lanePaths`).
- **ИИ**: (a) грузовики: при «отставании поставок» (≥3 своих юнитов `lw` либо `fuel.low+dry`) цель растёт на ⌈lag/2⌉ (≤ +8), покупка через **`addTruck`** (склад у фронта первым, иначе завод с запасом; пауза 8 с), иначе старый `spawnUnit`;
  (b) цепочка: `DEPOT_MAX 16`; `depotCare` — самый передний готовый склад, где 40 с нет врага, получает «Укрепление» (деньги > резерв+150, по одному), самому переднему/под угрозой — `setStockTarget 0.5`, остальным цель снимается;
  штурм дальше середины: если следующего склада нет, а до вражеского штаба не хватает топлива (`L − supply > FINAL_REACH`), созревшая группа идёт на следующий этап за серединой (`stageArc(..., beyond)`), склад догоняет;
  (c) стоянка: до 3 слотов вдоль маршрута (шаг 3.5 клетки, слот = id mod n) для `move/entrench` (`near` 9 → 12); (d) после провала (полоса получила фэйл, волн нет) маршрут выбирается заново по `laneScore` из `alts` (`routeIdx`, `stats.routeSwitches`);
  (e) `STAGE_GAP 10 → 8`; остатки разбитой волны держатся у последнего склада на маршруте, а не уходят домой; (f) `source()` учитывает `productionSlots` (очередь на площадку `SITE_QUEUE + слоты − 1`). Огня артиллерии ИИ не добавлен.
- **Замеры** (`sim-probe --ai --ai-player`, 1800 с; «ст.» = старый ИИ на новых данных): demo сиды 1–10: 7/10 (ср. 1236 с), ст. 6/10; сиды 11–20: 10/10 (1188 с), ст. 8/10; всего **17/20, ср. 1207 с** (было 18/20, ~1044 с на старых данных; ст. на новых 14/20, ~1071 с) — не хуже по числу, партии длиннее.
  duel 01 сиды 1–10: **3/10** (ст. 1/10). **02-huge** (3600 с, сиды 1–3): решающих **0/3**; обе армии доходят до середины (арка маршрута ≈ 340 → этап 167–195 к t≈1500–2100), склады 8–11 на сторону, 8–9 укреплений, 15–25 `addTruck`,
  дальше позиционная схватка у середины (склад за серединой не поставить: враг в 12 клетках), потери 0–2 грузовика; убийств 34–39. Стенное время ≈ 460–550 с на 3600 с игры (3 прогона параллельно). `PROG=300` в `sim-probe` печатает прогресс ИИ.
- Открыто: на 02-huge зеркальные армии упираются друг в друга у середины (нужен обход по другой полосе при затяжной схватке / подкрепления с флангов); смена полосы только после разгрома волны; `STAGE_GAP`, 40 с «спокойствия» и 0.5 стока не подбирались; склад в `alts` считается только для полос с отличающимся маршрутом.

## Фаза 18 (2026-12-11): фиксы по плейтестам большой карты (A1, B1 на 02-huge)

Обе партии — ничьи по таймеру (A: армия ИИ уничтожена, но штурм штаба вставал без топлива; B: 34 башни у штаба ИИ).
Общие выводы: топливо решает всё; полевой склад бесполезен (100 запаса делится на 4–6 типов → 6–25 топлива);
грузовики берут из ближайшего источника, даже почти пустого; hold не защищает от отступления; сухие юниты стоят минутами;
рабочий ответ на расстояния — заводы/казармы у фронта (это ок как планирование, но полевые склады должны работать).
Логи: scratchpad/huge/A1, scratchpad/huge/B1. Распределение: 18a ядро (Opus) ‖ 18b UI (Sonnet) → 18c ИИ/данные (Sonnet).

### 18b UI — решения

- **Чистые хелперы** — `ui/ui18.ts` (тесты `tests/ui-18b.test.ts`), строки — `i18n/dict-ui18.ts` (en/ru/uk), причины отказов — `i18n/reasons.ts`.
- **Оценка топлива** (`tripVerdict`): `findPath` ядра + `routeCost` (длина × стоимость местности, как `moveAlongPath`) × `fuelUse`; вердикт `ok` (остаток > `retreatFuel`), `low` (≤ порога, только при `rules.retreat.enabled`), `dry` (бак пуст до прибытия). Метка у курсора: цветное кольцо + «топлива ~N% по прибытии» / «не хватит топлива» (`renderer.drawFuelMark`, опция `fuelMark`).
  Применяется к приказам move / attack-move (выбор точки; группа — худший: по одному юниту с самым пустым баком на def, ≤ 6 def), к точке сбора стороны (топливо — полный бак юнитов со спавнов) и точке сбора здания (юниты `requiresBuilding == def`, из центра здания).
  Кэш — один слот по ключу «тайл цели | размер/первый/последний id выделения | секунда | `grid.version`», то есть путь считается при смене тайла, а не каждый кадр. Правый клик/клик по точке с вердиктом `dry` — тост-предупреждение (приказ не блокируется).
- **Кольцо дальности**: у одного выбранного своего юнита с топливом — пунктирные круги «до пустого бака» (красный) и «до порога отступления» (жёлтый) в тайлах по дороге (стоимость 1); бездорожье короче (приблизительно). `reachRing` / `renderer.drawReachRing`.
- **Причина отказа постройки**: `placeBlockReason` (UI-копия проверок `canPlace`) → подсказка под призраком: `terrain not buildable` / `occupied` / `outside build zone`. В `reasons.ts` добавлены также эти три строки и `no spotter sees the target` (для ядра 18a; на призрак не влияет).
- **Застрявшие**: `strandedUnits` (раз в 0,5 с; топливо 0 у наземных с включённым правилом, либо весь боезапас 0 у боевых; `rearming` пропускаются). Значки красного/оранжевого треугольника «!» над юнитом на карте, бейджи «⛽ N без топлива» / «● N без патронов» в верхней панели; клик — выделить следующего и центрировать камеру (`cycleNext`).
- **Грузовики**: `truckStats` (supply-юниты стороны: работают = loading/delivering/unloading, возвращаются, свободны) — «🚚 занято/всего» в верхней панели, подсказка с разбивкой; жёлтый, когда свободных и возвращающихся нет («узкое место»).
- Не сделано: оценка не учитывает отступление на заправку по пути и расход на стрельбу; кольцо дальности не рисуется для групп; причина «no spotter sees the target» без UI-проверки (приходит как отказ от ядра).

### 18a — решения

- **hold**: `order.hold.system` — hold, выданный игрой (спавн, конец атаки, отпуск бригады, отказ от отступления); игроковский hold (без флага) гасит все триггеры отступления, кроме топлива у авиации; hold на отступающем отменяет отступление (принимается для любых юнитов). `holdHere(e, system)`.
- **Отступление**: база выбирается ближайшая из «снабжающих» нужный тип (завод, производящий его, или запас + груз едущих грузовиков ≥ min(нехватка, max(1, 25 % ёмкости))), иначе ближайшая. Наземный, которому не хватит топлива доехать (`routeCost − SUPPLY_RADIUS`), или опустевший в пути — «застревает» (`strandedFuel`): ждёт на месте, перепроверяет только при росте топлива, уходит только по порогам resume. Отступление за топливом на пустой базе не сдаётся (переключается на другую снабжающую или ждёт). Наземный без приказа с пустым баком отступает (застревает) даже после give-up.
- **Грузовики**: срочные (застрявшие, пустой бак, 0 патронов, отступают за топливом/патронами, ждут на базе, под hold игрока ниже порога) — тир 3; пустой грузовик, едущий грузиться по несрочной заявке, раз в `DISPATCH_INTERVAL` перехватывается срочным. Источник — min(путь грузовик→источник→потребитель + `SHORTFALL_TILES`(80) × недобор), по всем своим заводам/складам с запасом за вычетом того, что уже едут забрать другие (по типам заявки, не больше её объёма). Возвращающийся пустой грузовик продолжает искать работу; встаёт у ближайшего своего источника (если он ≥ 20 клеток ближе дома, в пределах 40 от него), а не едет домой. Цель на непроезжей для грузовика клетке (болото) обслуживается с ближайшей проходимой.
- **`rules.logistics.maxConstructionShare`** (0..1, по умолчанию 1 = без ограничения): доля грузовиков стороны на заявках материалов.
- **Склады**: запас делится по спросу рядом (`depotShares`: ёмкость патронов юнитов по первому типу оружия + баки), без материалов; push/доставка в склад со спросом кладёт только используемые типы до доли × `stockTarget`.
- **Опасность**: у планов (hp 0) `supplyBlockedSince` больше не сбрасывается каждый тик — после `SUPPLY_BLOCK_MAX` материалы везут через метку.
- **Бригады**: берутся только без приказа / system-hold / rally-move; `rules.construction.crews.recruitRadius` (опц.); пеший путь через опасность пропускается; полная бригада меняет ещё идущего авто-члена (`crewAuto`) на свободного строителя ≥ 10 клеток ближе. Строитель, чья площадка исчезла, встаёт (system hold), а не идёт в атаку (B1 #35).
- **Прочее**: move/entrench/ambush в непроходимую клетку — к ближайшей проходимой; `springOnDamage` только для окопавшихся (`order.dug`); причины: `no spotter sees the target` (вместо `blind fire not available`), постройка — `point is outside the map` / `outside build zone` / `terrain not buildable` / `occupied` / `no resource deposit here`.
- **Проверка на сейвах** (повтор с ИИ из снимков): B1 t1600 — сухие 89/91 (было: стоят до конца) заправлены к ~t1720/1780, 292/293 в болоте — к t1680/1720; B1 t2450 — 5 юнитов у пустого склада больше не уходят «сухими» на hold (было 5 outOfFuel), застревают и заправляются; A1 t1350 — сухие танки ждут на месте, а не уезжают с крохами топлива. Скорость повтора не хуже (A1 200 с: 9.9 против 11.7 с).
- Изменены тесты (намеренно): economy, economy9, orders12, plans14, artillery15, fixes13, crews13, depots14, phase16a (причины, system-hold), ai.test (ослаблено условие группы strike-плана). Новые — `tests/phase18a.test.ts`.
- Открыто: охрана разрушенного здания по-прежнему уходит в атаку; доли склада по ёмкости смешивают юнитов с разным размером боекомплекта; передние нефтезаводы быстро пустеют, и срочные грузовики всё равно ездят к дальнему (это лимит снабжения, не баг); изменения диспетчера сдвигают тайминги логистики и в TD.

### 18c — решения (`tools/rts-overlay.mjs`, `tools/gen-huge.ts`, `src/ai/{scripted,view,types}.ts`; миры RTS перегенерированы, TD-уровни байт-в-байт прежние)

- **Данные**: `rules.logistics.maxConstructionShare 0.5`, `rules.construction.crews.recruitRadius 45` (RTS-миры, через `rtsRules`); `field_depot.storage 100 → 200` (после «Укрепления» 400; hp 120 и buildTime 25 прежние).
  02-huge (`gen-huge.ts`, опции `--builders 8 --fwd-x 30 --fwd-y 146`): 8 стартовых строителей вместо 4 и на каждую сторону стартовый передовой полевой склад на 25 клеток от штаба (в радиусе набора); расход топлива не менялся.
- **Главная находка (d)**: `view` обрезал `mine.structures` до 24 (порядок: здания, повреждённые, по id) — при 10+ складах цепочки, заводах и экстракторах самые новые склады/планы пропадали из вида ИИ. Отсюда «исчезающие» склады 94/237, повторные планы на одном месте, `supply=5` после смены полосы
  и 47 башен у базы (ИИ не видел свои башни и достраивал). Лимит для RTS-миров (`crews`/`production`) — 72 (`MAX_STRUCTURES_RTS`), незавершённые/планы идут в вид первыми; TD-мир по-прежнему 24.
- **Холды (2)**: `spawnUnit hold` — системный холд, строители пула держатся им; игроковский `hold` ИИ ставит только армии (резерв без приказа/защитникам после отбоя) — на строителей не ставится, правок не потребовалось.
- **Планы-площадки**: `rtsStep` отправляет `construct` не только на стройки, но и на **планы, ждущие «builder»** (при `recruitRadius` дальних строителей игра сама не набирает); `stalePlans`: план с идущим к нему строителем не «протухает», склады-планы живут 2× (300 с) и не продаются по правилу «45 с без волны».
- **(a) резерв**: после `KEEP_QUIET 240` с без угрозы дома остаётся 10 % (`KEEP_HOME_QUIET`) вместо 25 %; при выставленной группе у фронта резерв ≥ max(500, 0.3·цели), ≥3 юнитов, догоняет её без ожидания целой волны; на длинных маршрутах (> 200 клеток) юниты резерва, у которых бак ниже нужного для следующего этапа, отправляются на `resupply`
  (раньше полрезерва стояло на 50–70 % топлива и никогда не считалось «готовым» — армия стояла дома 1000+ с), а после `STALL_AFTER` хватает 50 % цели. Смена полосы после провала — только на маршрут ≤ 1.25× кратчайшего (раньше выбирала 442 против 340 клеток, армия застывала).
- **(b) грузовики**: цель = max(8, ⌈бронь/2.5⌉, ⌈юниты с топливом/боезапасом / 4.5⌉) (`TRUCK_PER_UNIT`), потолок 30 (+10 на маршруте > 150).
- **(c) башни**: сами правила (`towerCap` ≤ 4) не менялись — «34 башни» были следствием обрезки вида (см. выше); после исправления на 02-huge у обеих сторон 4 башни.
- **(e) передовая база**: `view.spots.fwd` (места 2×2 у точек маршрута для казармы / НПЗ / завода боеприпасов; маршруты ≥ 8 точек); при маршруте > 200 клеток, цепи складов ≥ 20 % пути (`supply ≥ 0.2 L`), t ≥ 240, деньги ≥ цена+60 по одному зданию строятся казарма → НПЗ → завод боеприпасов
  в 25 клетках позади последнего склада (в охвате, вне зоны огня, не ближе 40 от штаба); передовая казарма без точки сбора у штаба. `stats.fwdBases`. На замерах казарма на x=131 появлялась после t≈1360 (деньги почти всегда ≈ 100–300).
- **Замеры** (`sim-probe --ai --ai-player`, 1800 с; данные 18c): demo сиды 1–20: **15/20**, ср. решающих 1330 с (старый ИИ на новых данных 13/20; на старых данных 17/20, 1207 с) — шум между версиями ±3 партии; duel 01 сиды 1–10: **6/10** (было 3/10); 02-huge 3600 с, сиды 1–3: **0/3** (старый ИИ на новых данных тоже 0/3).
  На 02-huge армии доходят до дуги 167–209 из 341 к t≈1200–1800 (было 80 и менее на новых данных, 167–195 к 1500–2100 в 17d), башен 4 (было до 93), топливо в норме (ooa 1–3), грузовиков 44–49, поставок 2100–3800; убийств 28–51 (в основном APC), штаб не тронут.
  Стенное время: demo 20 прогонов параллельно ≈ 8–10 мин, duel ≈ 55 с, huge 3 прогона ≈ 340–400 с.
- Открыто: на huge армия зеркально застревает у середины — этапы не доходят до `FINAL_REACH` (штаб в 64 клетках от склада), передовая база строится поздно из-за денег; ИИ не использует артиллерию; шум результатов между версиями велик (малые правки меняют исход демо на ±3/20) — нужен регресс-набор побольше.

## Фаза 19 (2026-12-11): фиксы по плейтестам C–F на 02-huge

Четыре партии на 02-huge (tools/duel.ts, сейвы scratchpad/pt-C*/pt-D/pt-E/pt-F*) — 16 багов (6 HIGH, 10 MED). Распределение: 19a ядро (Opus) → ИИ (отдельный воркер).

### 19a — решения (`core/sustain.ts`, `orders.ts`, `logistics.ts`, `danger.ts`, `combat.ts`, `construction.ts`, `economy.ts`, `stats.ts`, `types.ts`, `i18n/reasons.ts`; тест `tests/phase19a.test.ts` (22); правки `orders12`, `fixes13`, `phase16a`, `phase17a`, `plans14`)

- **Гейт**: `stats.rtsRules(rules)` = `production.enabled || crews.enabled || plans.enabled`. Всё, что могло изменить классическую TD-партию, работает только там. Проверка: simple/* и arcade 01–05, 07, 08 (сиды 1–2, 400 с, оба ИИ) — `stateHash` байт-в-байт как до правок.
- **1. Застрявший с полным баком**: застрявший (`strandedFuel`), которому грузовик уже не может добавить целую единицу (`floor(бак − топливо) < 1`), перестаёт ждать: приказанное пополнение заканчивается (`endResupply`, приказ сохраняется, без приказа — system hold), иначе — ветка give-up (system hold, `retreatReason` остаётся). Причина «ammo при полном магазине» (E6, юнит на базе): в `rearming` причина переключается на ту, что сейчас срабатывает (RTS).
- **2. Автопроизводство** (RTS): цели в сумме = ёмкость: половина поровну между используемыми типами, половина — по открытым заявкам; стройматериалы ≤ `AUTO_MATERIALS_MAX` (0.5) ёмкости, излишек — другим типам. Полный завод, которому нужен тип (дефицит ≥ 1 или закреплённый `producing`), **перерабатывает** единицу стройматериалов или чужого типа сверх цели (возврат стоимости) — НПЗ, забитый материалами, снова делает топливо, в т.ч. после `setProduction`.
- **3. Приказ после отступления** (RTS): отступление не стирает `entrench`/`ambush` (сбрасывает `dug`, `digLeft` = digInTime — после пополнения юнит едет на точку и окапывается), `bombard`/`watch` запоминают `at` (точку, где стоял; новое опц. поле) — сначала едет туда. Засадник в отступлении не держит огонь и не взводит засаду группы. move/hold/attack сохранялись и раньше.
- **4. Авиация** (`sustain.airParking`: RTS + топливо + самолёт с баком): hold/прибывший move в радиусе `PARK_RADIUS` (6) от своего аэродрома — самолёт садится на аэродром (state `idle`, топливо не тратится, доливается из склада аэродрома, `refillParked`), а не кружит. Взлёт после пополнения — только с полным баком. После пополнения/give-up цель приказа, до которой не хватает на «туда + домой» (остаток ≥ max(retreatFuel·бак, 1.25·путь)), — приказ снимается, system hold на аэродроме (паркуется), без петли «взлёт–разворот–посадка».
- **5. Опасность** (RTS): стоящий вооружённый враг (не `moving`; отступающий — только застрявший) — тоже угроза для маршрутов грузовиков (как башни/окопанные). «Голодающий» потребитель (`SUPPLY_BLOCK_MAX`) по-прежнему игнорирует метки, но не видимые угрозы по пути, кроме тех, что накрывают сам конец маршрута (потребитель в бою) — `danger.routeThreatened`, `logistics.unsafe`.
- **6. Приказы при отступлении**: move/attack/construct (и entrench/ambush в RTS) отменяют любое отступление, в т.ч. за топливом; отказ только если все юниты отступают с пустым баком — `'out of fuel'` (новая причина, en/ru/uk). bombard/watch принимаются всеми (стреляют с места).
- **7. Остатки в склады** (RTS): склад без спроса рядом принимает (разгрузка, push завода, остаток парковки) только до равной доли по используемым типам стороны × stockTarget (`limitShares`); остаток груза у склада-парковки остаётся в грузовике.
- **8. Диспетчер**: (RTS) сначала работу выбирают простаивающие грузовики с грузом, потом остальные по id; «мелкая» подпитка (топ-ап выше порога resupplyThreshold, не срочная) не везётся из источника дальше `MINOR_TRIP` (50) клеток; наземный грузовик не гоняется за летящим самолётом (только `rearming`/`idle` на земле). Остальное по пт-E/пт-C — не баг диспетчера: у фронта не было топлива (весь запас НПЗ уже «забронирован» едущими грузовиками), а на t1427 после правок 2/4 самолёты заправляются за 15–45 с.
- **9.** Причина — п.2 (НПЗ 400/400 материалов, топлива нет нигде); после правки танк 52 получает топливо через ~80 с вместо ~200. Доля `maxConstructionShare` считалась верно (ceil(0.5·5) = 3 из 5).
- **10. Площадка без прогресса** (RTS): строящаяся постройка, у которой `buildRemaining` ещё = buildTime, не цель автоогня (приказ attack — можно). Сами планы (hp 0) и так не цели; уничтоженные в пт-F начинали строиться (строитель + первые материалы) рядом с врагом — это не баг.
- **11. Без тумана** (RTS, `fog: off`): `pointSight` не бывает `blind` (рассеяние как у наводчика), `spotted` = любая нестелс-цель — бомбардировке и автоогню артиллерии наводчик не нужен.
- **12. Бригады**: пустая бригада площадки без свободного строителя в `recruitRadius` `CREW_FAR_WAIT` (20) с — берёт ближайшего свободного на любом расстоянии (`Entity.crewWaitSince`, новое опц. поле). Move строителю из пула (без приказа / system hold / rally / член бригады) помечается `order.crew` (новое опц. поле); по прибытии он снова может быть набран (RTS).
- **13. Строй** (RTS): групповой move/entrench/ambush наземных — точки по сетке шагом `FORMATION_SPACING` (1) вокруг цели (k-й по id — k-я ближайшая; клетки построек пропускаются; первый — сама точка). Допуск прибытия не нужен: движение без коллизий, «застрявшие» в пт-F шли в атаку-движении (бой) — с правками доходят. Смещение застрявших не делалось (без топлива двигать некуда).
- **14.** `setStockTarget` / `setBuildingRally` принимаются на плане/стройке и хранятся на сущности.
- **15. Предзаполнение**: склад с явным `stockTarget` и без спроса рядом (RTS) заказывает запас поровну по используемым типам стороны × stockTarget (`requestShares`; он же держит этот запас при отдаче другим складам).
- **16.** `'too many plans (max N)'` — лимит в причине (шаблон в `reasons.ts`), очередь сравнивает по префиксу.
- **Замеры** (`sim-probe --ai --ai-player`): demo 1500 с, сиды 1–4 — решающих 1/4 (до правок 3/4: 1 поражение, 2 победы), потерянных грузовиков 10–21 против 11–37 (у противника 4–12 против 11–50), ooa 15–19 против 14–48; 02-huge 900 с, сид 1 — поставок 106/89 против 80/95, стенное время 60 против 56 с. Меньше решающих партий — вероятно, ИИ ещё не учитывает новые правила (приказы/строй/угрозы) — задача ИИ-воркера.
- Риски для ИИ: самолёты ИИ с приказами за пределы дальности теперь снимают приказ и паркуются (нужно переотдавать достижимые цели); ИИ отдавал `resupply` юнитам, чья база за пределами топлива — теперь они сразу возвращаются к приказу (раньше замирали), возможна петля «resupply → сразу конец»; окопанные по приказу ИИ после пополнения возвращаются на точку; группы ИИ встают строем, а не в точку; строители, которых ИИ двигал move, снова набираются в бригады; грузовики не едут через стоящих врагов (снабжение фронта ИИ может чаще блокироваться).

### 19b — решения (`src/ai/scripted.ts`; тест `tests/phase19b.test.ts` (6))

- **Топливо (п.1, 2)**: `fuelOk` считает путь по дороге (`max(прямая, |дуга цели − дуга юнита| + отход от маршрута)`) и не требует больше `FUEL_CAP` 0.75 бака (или «бак полон, −1»); раньше этап в 64 клетки требовал 119 из 120 — резерв 110–118/120 вечно «не готов» и гонялся на заправку (пинг-понг 200+ с). Подкрепления к стоящей группе проверяются по её точке (`host.sp`), а не по новой точке этапа. `thirsty` больше не нужен отдельный порог: «не готов» = ниже min(нужно, 0.75 бака).
- **resupply-петля (19a)**: `resupOk`/`noteResup` — кулдаун 40 с удваивается за каждый бесплодный заход (подряд < 160 с), до ×8; сбрасывается после паузы.
- **Резерв (п.3)**: на огромных картах (маршрут > 200) цель группы ×0.8 (`HUGE_GOAL`); основная причина простоя была в п.2.
- **ПВО (п.4)**: при виденной авиации (`seenAir > 0.5`, t ≥ 120) зенитная башня строится рядом (≤ 10 клеток, места `spots.field`/`nest`) с передовыми складом / заводом / казармой (> 25 от штаба) без зенитки в 14 клетках, дальнейший первым, ≤ 4 передовых, по одной площадке; доля зенитных юнитов в наборе 0.25 при `seenAir > 3` (раньше 0.15).
- **Склады и потери (п.5, 6)**: ИИ помнит башни противника 300 с (`foeTowers`) и стоящие группы ≥ 3 юнитов 150 с (`foeStands`); `depotSafe` — спот полевого склада / передовой базы вне досягаемости башен + 12 и ≥ 30 клеток от групп. `trackSites`: пропавший без продажи склад/план = потеря → спот (радиус 12) обходится 420 с × число потерь (≤ 3); проданный устаревший план — вес 0.35 (≈ 150 с). `stats.lostSites`, `stats.aaFwd`.
- **Отладка**: `AI_DBG=1 PROG=n sim-probe` печатает `dbg` (резерв, готовые, цель, волны, потери складов, ПВО).
- **Замеры** (`sim-probe --ai --ai-player`; решающих = победа/поражение игрока): demo сиды 1–20, 1800 с: 16/20 → 16/20 (11/5 → 7/9: ничья сторон, шум); duel 01 сиды 1–10: 3/10 → 4/10; 02-huge сиды 1–3, 3600 с: 0/3 → 0/3, но юниты на топливе к концу 135 → 28, убийств 41 → 188 (сид 1), потерь от «out of fuel» 10 → 0, отступлений за топливом 54 → 40; стенное время ≈ 390–420 с против 650 (не копится 130 юнитов).
- Открыто: на huge армии по-прежнему встают у середины (дуга 167–195 из 341) — зеркальное противостояние + `depotSafe` не даёт склад за линией; штаб не тронут. Авиации у ИИ-против-ИИ нет, поэтому ПВО проверено только юнит-тестом. Партии АИ-против-АИ шумные (±3/20 между версиями).

## Фаза 20 — транспорт и баланс большой карты

Решения пользователя после 6 партий на 02-huge (2026-12-12):
- Топливо НЕ облегчаем: на одной заправке до врага доехать нельзя — это и есть интерес.
- Строители не ускоряются (реализм). Вместо этого: грузовики возят пехоту (`UnitDef.passengers`, команды `embark`/`disembark`, `Entity.carrying`/`embarkedIn`); грузовики быстрее по дорогам (`UnitDef.roadSpeedMul`), но хлипче — чтобы нельзя было безнаказанно привезти пехоту на вражескую базу. Пассажиры гибнут вместе с транспортом.
- Лимит планов стройки 4 → 8.
- Стационарные конструкции остаются сильнее мобильных (зенитка бьёт дальше ракет самолёта); балансируем им боезапас / темп стрельбы, а не дальность.
Транспорт включается только данными (passengers > 0), TD-миры не затронуты.

### 20a — решения (`core/transport.ts` (новый), `movement.ts`, `pathfinding.ts`, `logistics.ts` (2 места), `orders.ts`, `construction.ts`, `economy.ts`, `sim.ts`, `types.ts`, `i18n/reasons.ts`, `tools/rts-overlay.mjs`, `tools/duel.ts`; тесты `tests/phase20a.test.ts` (14), `tests/phase20a-aa.test.ts` (4) + хелпер `tests/helpers/aa-duel.ts`; миры RTS перегенерированы, TD байт-в-байт прежние)

- **Дорога**: `moveAlongPath` — на клетке-дороге (isRoad) временная стоимость `c / roadSpeedMul`, топливная остаётся `c` (расход на клетку не меняется; отдельный счётчик `fuelLeft`). При `roadSpeedMul = 1` арифметика прежняя (TD-хэши совпадают). Только режимы-мобильности (foot/wheeled/tracked); легаси road/ground и авиация — без множителя. `findPath(..., roadMul)`: A* с дорогой дешевле в `roadMul` раз (отдельный кэш стоимостей и ключ пути), передают `computePath` и маршруты грузовиков (`routeTo`/`routeHome`); оценки дальности (`routeCost`) — без множителя (консервативно).
- **Где пассажиры**: новое опц. поле `GameState.embarked: Record<id, Entity>` — севший юнит **уходит из `entities`**, поэтому ни одна система его не видит (не цель, не стреляет, нет обзора, не в бригадах/охране, не считается в победе по волнам) без правок в ~65 циклах. `embarkedIn` / `carrying` — как в контракте; координаты пассажиров каждый тик = транспорт. Пустой `embarked` удаляется (TD-хэш без изменений).
- **Посадка**: новое опц. поле `Entity.boarding` (id транспорта) вместо нового типа приказа (новый вариант `UnitOrder` ломал бы сужение типов в `ui/hud-orders.ts`). Команда `embark`: свой живой наземный транспорт с `passengers > 0` (авиатранспорт — 'not a transport'), свои пешие (`unitMobility = foot`, не supply/engineer); места = passengers − сидящие − уже идущие (повтор команды место не занимает; лишние по id отбрасываются; ни одного — 'transport full'). Юнит: отступление снимается, приказ/охрана/бригада сбрасываются, идёт к транспорту (перепрокладка раз в 1 с, транспорт может ехать), садится в радиусе `BOARD_RADIUS` 1 после одновременного движения (порядок id, повторная проверка мест). Транспорт погиб/полон/недостижим → `boarding` снимается, системный hold на месте. Любой другой приказ, guard, construct, resupply, resume снимают `boarding`; такого юнита не набирают в бригады.
- **Резерв транспорта**: `carrying` задан (в т.ч. `[]` — ждёт идущих) ⇒ грузовик вне логистики (`updateLogistics` его пропускает): доставка бросается (`deliverToId = null`, idle), груз остаётся в кузове; принимает `orderUnits` move / hold / speed / matchSpeed / resume (остальные — 'no units to order'), без приказа стоит. `updateTransports` (перед логистикой): никого внутри и никто не идёт → `carrying` удаляется, приказ и лимит скорости снимаются, idle — снова в логистике (груженый idle выбирает работу первым, 19a). Боевой транспорт (passengers у не-supply) просто возит, его поведение не меняется.
- **Высадка** `disembark`: свободные проходимые (для пассажира) клетки в радиусе 2 от клетки транспорта, ближние первыми (затем строка, столбец), k-й пассажир — k-я клетка (по кругу, если мало); каждому системный hold (строитель снова набирается). Транспорт останавливается (непришедший move → системный hold). Никого — 'nobody aboard'.
- **Гибель**: `removeEntity` транспорта (бой, crash и т.п.) убивает пассажиров — событие `destroyed` с `cause: 'transport'` (без награды убийце), чистит списки `engineers`/`trucks`. При посадке у других сбрасываются цели/снаряды/`deliverToId` на севшего.
- **События** (аддитивно): `embarked {entityId, transportId}`, `disembarked {transportId, unitIds}`; `destroyed.cause` += `'transport'`. Причины (en/ru/uk): 'not a transport', 'transport full', 'only foot units can board', 'nobody aboard'. Роль `structures` не может embark/disembark.
- **duel.ts**: команды `embark {unitIds, transportId}` / `disembark {transportId}` (costOf 0), строка `ABOARD:` в отчёте, потеря пассажира — `(aboard)`.
- **Данные** (`rts-overlay.mjs`, только RTS): supply_truck passengers 4, roadSpeedMul 1.5, hp 150 → 90; maxPlans 4 → 8; flak_tower ammoCapacity 300 → 120, flak_gun reload 0.4 → 0.6, accuracy 0.8 → 0.65 (оружие только у этой башни, TD-файлы не тронуты). Топливо танков/БТР не менялось.
- **Мобильная ПВО** (решение пользователя, `rtsExtraDefs`, при казарме и заводе, делающем их боеприпас; в arcade 06 нет — там нет aa_flak/авиации): `spaa` «Зенитная самоходка» (tracked, казарма, 220, hp 300 light, fuel 120, `spaa_gun` дальн. 5, перезарядка 0.8, точность 0.75, aa_flak, магазин 20) и `manpads` «Пехота с ПЗРК» (foot, казарма, 80, hp 90, entrench + camouflage, `manpads_launcher` дальн. 4, 2 с, 0.85, missiles, магазин 6). Обе слабее башни (дальность 6). Замер (`aa-duel`, 40 сидов, поле, туман выкл., самолёт приказом атакует): 2 spaa сбивают 45 % (в сбитых партиях потрачено ~41 % боезапаса пары), 1 spaa — 2.5 %; 2 manpads — 35 % (~53 % потрачено, теряют в среднем 0.4 юнита), 1 — 0 %; одна зенитная башня — 7.5 % (самолёт уходит на 30 % hp / пустом магазине). Тест держит широкие полосы (пара 25–75 %, одиночка ≤ 15 %, потрачено ≥ 25 %, башня ≥ одиночки).

### 20b — решения (UI транспорта: `ui/ui20.ts` (чистые хелперы), `i18n/dict-ui20.ts`, правки `ui/hud.ts`, `ui/game.ts`, `render/renderer.ts`; тест `tests/ui-20b.test.ts`)

- **Посадка**: ПКМ по своему наземному транспорту при выбранной своей пехоте = `embark` (иначе — обычный move); подсказка у курсора «Посадка (n/cap)» / «Транспорт полон». Кнопка «К ближайшему транспорту» в панели выбранной пехоты и группы (`nearestTransport` — со свободным местом).
- **Панель транспорта** (`transportPanel` в `renderSingleCtrl`): «В кузове n/cap», сколько идёт, список типов пассажиров, кнопка «Высадить» (горячая клавиша **U**, свободна; работает на все выбранные гружёные транспорты), пометка про выход из логистики. Если транспорт был выбран — после `disembarked` выбираются высаженные.
- **Карта**: бейдж с числом пассажиров на своём гружёном транспорте, пунктир от идущих на посадку к транспорту (`drawTransports`, только свои).
- **Выбор**: севший юнит исчезает из `entities`, `liveSelection` убирает его сам; ничего не добавлялось.
- **События** (feedback-строки): `embarked`, `disembarked`, `destroyed cause 'transport'` (пассажиры погибли с машиной, со сливом в одну строку по кулдауну).
- Производство spaa/manpads — по данным (`world.units` + цвет `color`), отдельных иконок нет.

### 20c — решения (`src/ai/scripted.ts`, `view.ts`, `types.ts`; тест `tests/phase20c.test.ts` (6))

- **Мобильная ПВО (RTS)**: строится только после виденной авиации (`seenAir > 0.5`), число — `min(10, ceil(2 · seenAir))` (`AA_PER_AIR`, `AA_UNITS_MAX`), считаются живые + в производстве. Два типа: гусеничный (`spaa`, к броне) и пеший (`manpads`, `AiUnitInfo.foot` — только у ПВО-юнитов RTS), доля набора 0.15 / 0.25 делится между ними; дальше цель идёт в обычный набор. Вместе с волной уходят как любые резервные юниты. Классика (без `v.rts`) — прежняя логика, TD-хэши те же.
- **Транспорт строителей** (RTS, маршрут > 150, `ferryStart/ferryTick`): план дальше 60 клеток от ближайшего свободного строителя → свободный пустой грузовик (idle, не в резерве, ≥ 4 остаются в логистике, не дальше 120 от строителей) → `embark` ≤ 4 строителей, грузовик едет к ним, затем к точке высадки (на маршруте в 3–32 клетках домой от плана, вне угроз `safe` + `depotSafe`), `disembark`, строители становятся свободными и идут на `construct`; пустой грузовик сам возвращается в логистику. Одна поездка за раз. Сбои (отказ embark за 4 с, посадка > 40 с, грузовик погиб, площадка исчезла, угроза у грузовика, 360 с в пути) — высадка/hold, пауза 90 с (`ferryFails`). Пехоту в бой не возим.
- **AiView** (минимально): `mine.trucks` (id, x, y, idle, res, riders, cargo, seats; только пока есть план / стройка с бригадой / резерв), `mine.aboard` (мои пассажиры — вне `army`, пул их не теряет), `AiUnitInfo.foot`.
- **Замеры** (AI vs AI, `AI_STATS=1` печатает `aistats` в `progress`): demo 1–20, 1800 с: решающих 16/20 → 12/20 (победы игрока 5 → 9, поражения 11 → 3; шум ±4), мобильной ПВО у игрока ≈ 10 за партию (было 23–24 манпадса; суммарно потеряно 470 → 200); duel 01 сиды 1–10: 5/10 → 5/10; 02-huge сиды 1–3, 3600 с: решающих 0/3, поездок строителей 3 (все удачные), 0 сбоев.

## Фаза 21 (2026-12-12): фиксы по проверочной партии G на 02-huge

Партия G (tools/duel.ts, сейв scratchpad/pt-G, снимки pt-G-snap1647 / pt-G-snap2218): 1 HIGH, 4 MED, 3 LOW. 21a — ядро, ИИ — отдельный воркер.

### 21a — решения (`core/sustain.ts`, `orders.ts`, `construction.ts`, `combat.ts` (1 место), `logistics.ts`, `economy.ts`, `types.ts`; тест `tests/phase21a.test.ts` (15); правки `phase19a` (2 ожидания))

Всё только в RTS-мирах (`rtsRules`); TD (simple/*, arcade 01–05, 07, 08, 400 с) — `stateHash` байт-в-байт прежний.
- **1. Застрявший с топливом** (HIGH; #717 129/140, #989 72/140 стояли 150+ с): ветка `strandedFuel` ждала только роста топлива, без таймаута. Причина «грузовики не едут» — не баг: маршруты шли мимо стоящих юнитов игрока (угроза по 19a.5, `supplyBlockedSince`), а у #989 грузовик был назначен, но ехал грузиться за 80 клеток и не доезжал. Теперь (`strandWait`): застрявший с непустым баком считает `rearmIdle` без своего грузовика; через `maxWait` (или через `STRAND_MAX_MUL` 3 × maxWait с момента застревания `Entity.strandedSince`, даже если грузовик «едет») — приказанное пополнение заканчивается (приказ / system hold), иное отступление ищет другую базу, до которой хватит топлива (`reachableBase`: до 3 ближайших подходящих, путь без `wouldRunDry`), иначе give-up (`giveUpHold`: system hold, причина остаётся, грузовики доливают). Пустой бак ждёт как прежде.
- **5. Повтор после give-up**: system hold с причиной `ammo` (нет патронов совсем) или `fuel` (триггер держится), без едущего грузовика — каждые `GIVEUP_RETRY` 30 с (`Entity.resupplyRetryAt`; старый сейв без поля — сразу) пробует `reachableBase`; нашлась — обычное отступление туда (hold сохраняется и возобновляется после пополнения). `hp` не повторяется (без ремонта на базе была бы петля).
- **2. Авиация**: system hold самолёта (цель погибла, give-up, спавн) вне `PARK_RADIUS` своего аэродрома переносится на ближайший аэродром — летит домой и садится. Hold игрока остаётся на месте (кружит), прибывший move игрока — тоже.
- **3. Возобновление атак**: после пополнения (`finishRearm`, give-up приказанного пополнения) наземный юнит с приказом attack / незавершённым attack-move дальше `RESUME_ATTACK_MAX` 30 клеток получает system hold у базы — в одиночку обратно в атаку не идёт; move / hold / entrench / bombard / watch возобновляются. Касается обеих сторон: ИИ сам переотдаёт приказы стоящим членам волн (resume / стадия).
  **Эскорт**: `guard` своего юнита (RTS) — следует за ним в пределах `GUARD_POST` 2, гонится за врагами, которых видит он или эскорт, не дальше `ESCORT_LEASH` 4 от него; лимит `maxPerStructure`, ремонта нет; себя — 'invalid guard target'. Охраняемый (постройка или юнит) исчез — охранник получает system hold (RTS), а не идёт в атаку по поведению.
- **4. Строители**: дальний набор (19a.12) — не дальше `CREW_FAR_MUL` 2 × recruitRadius. Огонь: урон от врага по площадке (строящейся) или члену бригады пишет `crewHitAt` (combat.applyDamage); площадка «под огнём» (`underFire`) `CREW_FIRE_PAUSE` 20 с — бригада отходит на `crewFallback` (`CREW_PULLBACK` 5 клеток за край в сторону ближайшей своей постройки), стройка стоит, новых строителей туда не набирают; 20 с без урона — возвращаются.
- **6. setStockTarget на аэродроме** (с хранилищем): принимается; такой аэродром заказывает запас как склад — его типы (топливо + боеприпасы его самолётов) по спросу авиации стороны (`airfieldShares`), объём ≤ stockTarget × хранилище.
- **7. Доли склада**: вес типа = чего не хватает рядом (`ёмкость − запас`, бак − топливо) + `DEMAND_BASE` 0.25 × ёмкость (было: только ёмкость); без спроса рядом (`evenShares`) — по такому же спросу всей стороны, а не поровну. В пт-G склад у танков: ap 138 / топливо 62 → топливо большая часть.
- **8a. Спавн без точки сбора**: боевой юнит без hold / guard / rally (здания и стороны) получает system hold на месте появления (строитель — в пуле, самолёт садится). Новое опц. поле `spawnUnit.march` (и `ProductionItem.march`) — прежнее поведение. **ИИ на старое поведение опирался**: `scripted.ts` (покупка армии) не даёт hold юнитам, умеющим окапываться, и потом окапывает их как «без приказа» (`lost`) — теперь они стоят на hold, не окапываясь; ИИ-воркеру: передавать `march: true` (или окапывать и holding-юнитов резерва). LLM-ИИ: в праймере «без hold — идёт в бой» устарело.
- **8b. resume** не менялся: ИИ использует его как «штурмовой марш» (scripted.ts, волны). Для игрока — UI может слать hold вместо resume.
- **8c.** Явный hold убирает строителя из пула (как раньше); теперь и `move`, и `construct` любому строителю (не охраннику) возвращают его в пул (move помечается `crew`).
- **8d. Очередь**: голова ждёт денег — выполняется первая следующая команда, на которую хватает (`queuedCost`; не более одной за тик; отказ по другой причине — 'commandRejected', ждущие лимита планов / лаборатории остаются).
- **Замеры** (`sim-probe --ai --ai-player`, рабочее дерево с параллельными правками ИИ 21b): demo сиды 1–6, 1800 с — решающих 4/6 (3 победы игрока, 1 поражение); 02-huge сид 1, 1800 с — без решения (поставок 145 / 262); падений нет.

### 21b — решения (`src/ai/scripted.ts`, `view.ts`, `types.ts`, `llm.ts`; тест `tests/phase21b.test.ts` (3))

- **Причина перебора ПВО (pt-G, ~37 единиц)**: `seenAir` = max(затухающее, число видимых самолётов) — повторные виды одних и тех же машин и колебания видимости держали его высоким, а погибшая ПВО тут же заменялась (cap считал только живых + очередь). Теперь `AiView.enemy.airIds` (id видимых самолётов); AI ведёт `airSeen` (id → время последней встречи), в счёт идут самолёты, виденные ≤ 300 с назад (`AA_WINDOW`). Нужно ПВО (живая + в очереди) = `min(10, ceil(1.5 · различных самолётов))` (`AA_PER_AIR` 2 → 1.5); не видели авиацию 300 с — 0. Плюс скользящий бюджет: не более 20 покупок ПВО за 600 с. Классика (без `v.rts`) и башенная ПВО (`seenAir`) не тронуты, TD-хэши те же.
- **Гусеничная ПВО (spaa) не ведёт колонну**: члены волны вида `trk` не входят в `mem` (не управляют и не задерживают волну), а идут `move` (не attack) к центроиду остальных на 4 клетки к дому (`AA_BACK`), переприказ не чаще раза в 4 с.
- **Пешая ПВО (manpads) не ходит в штурм**: исключена из резерва/волн, гарнизонит до 3 передовых готовых депо (по дуге маршрута; нет депо — HQ), `entrench` на месте. Камуфляж в лесу не делался (ambush держит огонь до триггера — для ПВО плохо).
- **Адаптация к ядру 21a**: в RTS новые юниты покупаются с `hold` (раньше dig-capable шёл маршем и потом окапывался); резерв, простоявший в hold ≥ 20 с, один раз получает `entrench` (`reserveDug`, `heldSince`). `march` в `llm.ts` — поле spawnUnit в схеме и строка праймера обновлены. Волны уже подхватывают hold-юнитов (`resume` / `back` в `stageWave`).
- **Замеры** (AI vs AI, 1800 с, после 21a): demo 1–20 решающих 13/20 (было 12/20; шум ±4), duel 01 сиды 1–10: 4/10 (было 5/10).

## Фаза 22 (2026-12-12): фиксы по партиям H, I и self-play sp-1 / sp-2 на 02-huge

14 пунктов (логистика аэродромов/складов, авто-производство, отступления, bombard, помощь своим, оборона HQ, очередь, строители, самолёты). 22a — ядро; ИИ / UI — отдельные воркеры.

### 22a — решения (`core/logistics.ts`, `sustain.ts`, `orders.ts`, `combat.ts`, `construction.ts`, `economy.ts`, `types.ts`; `i18n/reasons.ts`, `tools/duel.ts`; тест `tests/phase22a.test.ts` (18); правка `phase17a` (1 ожидание))

Всё только в RTS-мирах (`rtsRules`); TD (simple/*, arcade 01–05, 07, 08, 400 с) — `stateHash` байт-в-байт прежний.
- **Контракт**: `Entity.stockTypes?`, команда `setStockTypes {side, entityId, types|null}` (те же хранилища, что `setStockTarget`, вкл. планы/площадки; null / [] — авто; тип не из `stockableTypes` — 'unknown ammo type'; дубли убираются). Хранилище с `stockTypes` заказывает только их (даже без спроса рядом) и не принимает прочее. Доп. поля: `Entity.regroupAt`, `Entity.attackedAt`, событие `structureAttacked {entityId, defId, side, x, y}`.
- **1. Аэродромы** (HIGH): типы склада аэродрома были «все типы оружия» — самолёт, полный HE (запасной тип rocket_pod), считался полным и ничего не просил, ракеты получали крошечную долю, один грузовик блокировал остальных. Теперь типы = топливо + предпочтительный (первый) тип оружия живых и строящихся самолётов стороны (`airTypes`); аэродром заказывает запас сам, если у стороны есть авиация (или stockTarget / stockTypes). RTS-нужды запаса не блокируются чужим `claimed` — вычитается груз/погрузка других грузовиков (`stockOpen`).
- **2. Доли склада**: вес типа = `DEMAND_BASE` + недостача/ёмкость в «заправках» потребителей, топливо × `FUEL_WEIGHT` 2; доля типа ≤ `REFILL_CAP` 2 ёмкости его потребителей, излишек перераспределяется (`splitShares`, water-filling). Хранилище, которому не хватает места под нужные типы, утилизирует тип без доли (`scrapJunk`, `STORE_SCRAP_RATE` 2/с, возврат стоимости) — #178 со 127 rifle.
- **3. Авто-производство**: базовая часть целей — по ёмкости потребителей стороны по типам (`baseWeights`, пол `AUTO_FLOOR` 0.25; материалы — среднее прочих).
- **4. Смена базы**: отступающий раз в `BASE_RECHECK` 10 с (со сдвигом по id) или при постройке хранилища в `REBASE_BUILT_RADIUS` ищет базу ближе на `REBASE_GAIN` (`reachableBase`, затем «любой запас»).
- **5. Петля БТР** (#164): пустой бак, грузовик разворачивается от угрозы, конец приказанного пополнения → move → снова топливо. Теперь застрявший с пустым баком через `STRAND_MAX_MUL` × maxWait — system hold (приказ / give-up), причина остаётся.
- **6. Bombard**: a) группа — вне дальности едут в точку подхода (`order.at`, range−1 по линии), отказ только если никто не может; b) едущий к `o.at` останавливается, как только достаёт (sp-2: гаубицы 75 с ехали назад — не баг цели, а долгий путь); c) `friendlyFire`-обстрел ждёт, пока свой неокопанный наземный юнит в зоне разброса+сплеша.
- **7. После пополнения**: дальняя атака / attack-move → attack-move к `regroupAt` (точка начала отступления), если она дальше `REGROUP_MIN` 6, иначе hold (было: hold у базы).
- **8. Помощь**: юнит на hold / прибывший move в `ASSIST_RADIUS` 8 от своего под огнём едет к стрелку (поводок `ASSIST_LEASH` 2 за дальность), потом возвращается. Цели без патронов не считаются.
- **9. Оборона HQ** (pt-H 2880–2907): не баг наведения — 4 своих танка стреляли с макс. темпом, 2 стояли в 0.65 клетки вне дальности (→ п. 8), пушечные башни в 8 клетках при дальности 7.5, mg-гнёзда бесполезны против брони. Добавлено событие `structureAttacked` (не чаще `ATTACKED_EVENT_GAP` 15 с на постройку).
- **10.** Элемент с явным `fromId` недостроенной своей постройки ждёт её (не переносится на готовую того же типа).
- **11. Очередь** ждёт идущего исследования, которое откроет / требуется голове (`waitsForResearch`).
- **12. Строители**: дальний набор и для неполных бригад; снятый строитель возвращается в пул; не забираем строителя, если ему ближе на `CREW_SWAP_MARGIN` другая нуждающаяся площадка.
- **13. Самолёты**: стоящий на hold доливается (причина — п. 1); переприказ при заправке на аэродроме не поднимает недолитый самолёт (`keepFilling`: остаётся rearming с новым приказом, вылет — полным).
- **14 (LOW, без правок)**: путь ищется по времени; топливо = стоимость клетки c, поэтому при `roadSpeedMul` 1 путь и так оптимален по топливу, при >1 дороги чуть предпочтительнее, чем требует топливо — расхождение мало.
- **Замеры** (`sim-probe --ai --ai-player`, 1800 с): demo сиды 1–6 — решающих 3/6 (2 победы игрока, 1 поражение); 02-huge сид 1 — без решения, поставок 288 / 195 (в 21a 145 / 262); падений нет.

### 22b — решения (`ui/ui22.ts`, `ui/hud.ts`, `ui/game.ts`, `i18n/dict-ui22.ts`; тест `tests/ui-22b.test.ts`)
- **«Под атакой»**: `ownAttackEvents` → `foldAlert` (склейка серии в окне 4 с, HQ приоритетнее, значок живёт 15 с). Тост «Штаб под атакой!» / «<имя> под атакой (+N)», строка в чате (`feedback`), красный значок в верхней панели (клик — камера в точку, как у значков 18b), `onAttackPing` → кольцо-пинг на карте (атакующий цвет). Миникарта пингов не имеет — не трогали. Звука в проекте нет.
- **Типы склада**: панель `stockTypesPanel` для депо / аэродромов / их планов и площадок: кнопки по `stockableTypes` (имя + запас), «Авто» = `types:null`; повторное нажатие снимает тип, пустой набор = авто (`toggleStockType`). Ключ перерисовки включает `stockTypes`.
- **rearming + приказ**: строка состояния юнита дописывает «· затем: <приказ>» (`pendingOrder`: move / attack-move / attack / bombard / watch).

### 22c — решения (`src/ai/scripted.ts`, `view.ts`, `types.ts`, `llm.ts`; тест `tests/phase22c.test.ts` (1))

- **Пополнение с линии (п. 1)**: в `stageWave` назад к депо шли все, у кого не хватало топлива на следующий этап (ходка в 80 клеток раскалывала волну). Теперь — только с баком < `LOW_FUEL_SEND` 0.5; 50–75 % ждут грузовиков, а после `BAND_WAIT` 120 с на линии считаются годными к этапу. Ammo-путь (`lw`) не менялся.
- **ПВО (п. 2)**: скользящий бюджет покупок = `max(2, ceil(1.5 · различных самолётов за 600 с))` (`aaBudget`, `airSeenLong`; было фиксированные 20). Пешая ПВО гарнизонит только депо в `AA_POST_R` 40 клеток от HQ, иначе остаётся у HQ.
- **Артобстрел / обход (п. 3)**: `AiArmyUnit.hit` — по оружию врага, нацеленному на юнит (видно и от скрытых стрелков). Окопанная группа, у которой ≥ 15 % членов под огнём `UNDER_FIRE_T` 60 с: сильная (≥ 8 юнитов, перевес `OUTWEIGH`) атакует сразу (`dugAt` назад на `STAGE_FORCE`); слабая считает провал линии (`noteFail`) и, если есть другая линия в лимите 1.25× (маршрут есть), расформировывается домой — следующий пуш выбирает другой маршрут; иначе отходит на `PULLBACK` 24 клетки по маршруту и окапывается там.
- **`setStockTypes` (п. 4)**: передовые (> 25 клеток от HQ) полевые депо хранят топливо + основной боеприпас бронетехники (`AiUnitInfo.am` — первый тип каждого оружия, `inf` — пехота, не считается); команда один раз на смену набора. Аэродромам не нужно.
- **LLM (п. 5)**: в схему и парсер добавлены `setStockTypes`, `setBuildingRally`; в промпт — «купленные юниты стоят у здания, дайте приказ или rally», поведения 21/22 (hold без rally, возврат после пополнения, помощь в 8 клетках, аэродромы сами), «строить только на spots.*, отклонённую постройку не повторять». `tools/llm-primer.md` не менялся (общий, без этих фаз).
- **Замеры** (AI vs AI; база 22a → 22c): demo 1–20 1800 с решающих 11/20 → 13/20 (сиды 1–6: 3/6 → 2/6, шум); duel 01 сиды 1–10: 2/10 → 2/10; 02-huge сиды 1–3 3600 с: без решения в обоих (поставки 790/846/849 → 600/356/562 у игрока; 22c не доказал улучшения на huge). TD-хэши прежние.

## Фаза 23 — инструменты снабжения (A/B)

Пользователь (2026-12-12): цифры логистики не облегчаем; даём игроку инструменты, каждый включается отдельно (rules.logistics.attachments / supplyLinks / priorities; тяжёлый грузовик — данными), чтобы A/B-прогонами оценить вклад каждого:
1. Приданные грузовики (`attachTrucks`, `Entity.attachedTo`): следуют за группой, обслуживают её в первую очередь (заготовка под будущие «подразделения»).
2. Цепочки складов (`setSupplyLink`, `Entity.supplyLink`): склад A питает склад B, грузовики челночат по связи.
3. Тяжёлый грузовик (`UnitDef.roadOnly`, `bulkOnly`): большой груз, только дороги, только склад↔склад.
4. Приоритеты (`setSupplyPriority`, `Entity.supplyPriority`).
Только RTS-миры (большая карта в первую очередь); TD не затронут.

## Фаза 24 — пауза-планирование и исход по очкам

Решения пользователя (2026-12-12), реализация после фазы 23:
- Сетевая игра: у каждого бюджет пауз-планирования (≈5 мин на час игры), включается сразу для обоих. Плюс внеплановая пауза по запросу: один шлёт запрос, второй соглашается → пауза 5 мин, по согласию дольше. По согласию сторон можно «продолжить позже»: партия сохраняется; при загрузке стартует в паузе до подключения второго игрока и его «Продолжить» — до этого оба могут планировать.
- Во время паузы оба планируют (подразделения, маршруты, поведение, постройки; затем операции с условиями; затем текст→план через лёгкую модель).
- Лимит партии 2 часа. Для тестов ИИ/агентов — победа по очкам по истечении. В игре человека против ИИ — решает человек: до победы, или кнопка «Довольно» → итоговая сводка с вердиктом «по очкам».
- Обкатка на большой карте.
- Дополнение (2026-12-12): в игре человек–человек выход из паузы — по обоюдному согласию. При долгом разрыве связи оставшегося игрока спрашиваем: подсчитать статистику и закончить или ждать переподключения. На будущее (сервер, рейтинги): правило на разрыв выбирается при создании сессии (например, техническое поражение после N минут без связи / ожидание / итог по очкам).


Баланс (2026-12-13): топливо и боекомплект не трогаем — «никто не мешает ещё НПЗ поставить, если не хватает».

Фаза 24 делится: 24 (эта) — пауза, лимит, очки, «Довольно», «продолжить позже»; подразделения/операции с условиями и текст→план — фаза 25.

#### Контракт 24 (архитектор; `schema.ts` rules.planning / rules.limit, `types.ts` PauseState / ScoreTally / ScoreBreakdown, поля GameState, команды pause / pauseRequest / endByScore, события paused / resumed / pauseAsked, Outcome 'draw')
- **Пауза — часть состояния симуляции**, а не UI: в сетевой игре оба клиента должны встать на одном кадре. Пока `state.pause` задана, `step()` применяет команды (обе стороны, порядок coinSide) и больше ничего: очереди, производство, экономика, юниты, бой — стоят; `tick` / `time` не растут, растёт `pausedFrames`. Все обычные команды разрешены (приказы, планы, постройки, покупки) — это и есть планирование. Lockstep ключует входы по кадру `tick + pausedFrames`.
- **Бюджетная пауза** (`pause start`): нужен остаток `pauseBudget[side] > 0` и нет текущей паузы. Инициатор — не готов, другой — готов (он паузу не просил). Каждый кадр бюджет каждой НЕ готовой стороны тает на dt; при 0 сторона принудительно готова. Конец — когда обе готовы. Другая сторона может `unready` (тоже планирует, за свой бюджет). Так нельзя «сжечь» чужой бюджет.
- **Пауза по запросу** (`pauseRequest ask` → `accept`): бесплатно, `left = requestSeconds`; обе не готовы; конец — обе готовы или `left` = 0. Во время неё `ask` = запрос продления, `accept` добавляет `requestSeconds`. Работает и при нулевом бюджете.
- **Пауза «продолжить позже»** (`kind 'resume'`): ставит загрузчик сохранения, обе не готовы, без таймера, конец — обе `ready`.
- **Лимит времени**: `rules.limit.time > 0` и `state.time ≥ limit` → исход по очкам (`onTime 'score'`: больше очков — победа, равно — ничья) или ничья; `endedBy 'time'`. **«Довольно»** (`endByScore ask`): когда попросили обе стороны — исход по очкам, `endedBy 'agreed'`. ИИ соглашается сразу (так в игре против ИИ решает человек).
- **Очки** (`core/score.ts`): `killed` — стоимость уничтоженного у врага, `lost` — своё потерянное (продажа не считается), `assets` — стоимость своих живых готовых сущностей; `total = killed + 0.5 × assets`. Счёт `state.score` ведётся только при `planning.enabled` или `limit.time > 0` и создаётся лениво — TD-состояние байт-в-байт прежнее.
- Всё выключено по умолчанию; включается данными (02-huge — через rts-overlay).

Исполнители: 24a — ядро + lockstep (Opus); 24b — UI (Sonnet): кнопки паузы/бюджет/готов, диалог запроса и продления, часы лимита, «Довольно», итоговая сводка с вердиктом «по очкам», сохранение «продолжить позже» (одиночная и сетевая: сохранение у обоих, загрузка в паузе 'resume'), разрыв связи → «подсчитать и закончить / сохранить на потом»; 24c — ИИ и инструменты (Sonnet): ИИ отвечает на паузы и «Довольно», sim-probe / duel / llm-match — лимит и очки, overlay 02-huge (planning on, limit 7200 'score').

### 23a — решения (`core/logistics.ts`, `economy.ts` (3 строки), `terrain.ts`, `movement.ts` (1 строка), `i18n/reasons.ts`, `tools/rts-overlay.mjs`, `tools/duel.ts`, `tools/sim-probe.ts`; тест `tests/phase23a.test.ts` (13); миры RTS перегенерированы, TD байт-в-байт прежние)

Каждый инструмент — только при своём `rules.logistics.*` (по умолчанию false; в RTS-мирах overlay включает все три). Выключено → команда отклоняется, поля на сущностях ни на что не влияют.
- **attachTrucks** `{truckIds, unitIds|null}`: свои живые supply-юниты (не `bulkOnly`, без `carrying`), повтор перезаписывает (грузовик — в одной группе); `unitIds` null / [] — открепить; невалидные id отбрасываются, если ни одного — причина первого. `attachedTo` чистится каждый тик (мёртвые, севшие в транспорт); пусто → обратно в пул. Приданный: обслуживает только свою группу (фильтр в `dispatchConsumer`, считается первым в тике); неприданные грузовики берут нужды таких юнитов только при URGENT_TIER. Между работами: груз < `ATTACH_REFILL` 0.5 → едет грузиться «для группы» (состояние loading с `deliverToId` = сам грузовик; смесь по ёмкостям группы — `groupLoad`; источник — мин. путь грузовик→источник→центр группы); иначе ждёт в `FOLLOW_DIST` 5 (4/6/8) клетках от центра группы в сторону ближайшего своего завода/склада, со сдвигом от видимых угроз, только в безопасной точке. Не паркуется и не сдаёт остаток (`startReturn` → idle). Не входит в резерв стройки и в счёт `maxConstructionShare`.
- **setSupplyLink** `{fromId, toId|null}`: A — свой завод/склад (с хранилищем), B — свой склад/аэродром; один исходящий (перезапись), входящих сколько угодно; себя / цикл — отказ; ссылка на погибшее снимается. Поведение: спрос B (и его цепочки дальше, глубина ≤ 8; аэродром — спрос авиации, stockTypes — только они) добавляется к спросу A (`depotDemand`) → A заказывает и держит запас под B; заявки B грузятся сначала у питающих (`preferredSources`), A отдаёт B всё сверх своей **собственной** доли (`spareFor` с `Need.to`); юнит/башня в 12 клетках от B — сначала из B/A, дальние источники — только если они не дают минимальной загрузки.
- **Тяжёлый грузовик** `heavy_truck` (overlay, RTS): груз 250 (2.5×), скорость 0.9 × roadSpeedMul 1.2, hp 140, 180, produceTime 20; `roadOnly` + `bulkOnly`. Покупка — существующим путём «грузовик с завода» (`spawnUnit` с `fromId` любого своего завода: оружейный, снарядный, НПЗ; дом = этот завод); отдельное ограничение «только снарядный/НПЗ» не делали (нужно было бы новое поле). `roadOnly` → `pathMode` = 'road' (только дороги; roadSpeedMul применяется к скорости на всём пути, т.к. все клетки — дорога); постройки обслуживает с дороги в `ROAD_ONLY_REACH` 6. `bulkOnly` → только заявки запаса ('stock') и излишки завода; без top-up, без перехвата срочными; минимальная загрузка — 25 % кузова (мелкие заявки не берёт); из заявок — самая дальняя первой.
- **setSupplyPriority** `{entityIds, priority}`: свои юниты (не грузовики), вооружённые постройки, склады/аэродромы; 'normal' удаляет поле. Порядок: срочные > high > normal > low > (затем прежний tier и расстояние); излишки завода — тоже по приоритету.
- **Причины** (en/ru/uk): 'attachments disabled', 'no trucks', 'not a supply truck', 'heavy trucks cannot be attached', 'truck carries passengers', 'no units to attach to', 'supply links disabled', 'not a storage', 'cannot link a storage to itself', 'supply link would make a cycle', 'priorities disabled', 'invalid priority', 'cannot set priority here'. Новых событий нет.
- **duel.ts**: три команды (стоимость 0); строки `HEAVY:`, `ATTACHED:` (груз, группа), `LINKS:`; у построек `feeds#id`, `prio:`; у юнитов `prio:`. **sim-probe**: `--rules-off attachments,supplyLinks,priorities,heavy` (heavy — `heavy_truck` убирается из мира).

### 23b — решения (UI: `ui/ui23.ts` (чистые), `i18n/dict-ui23.ts`, hud.ts `supplyControls`, game.ts `linkPick`, renderer `drawSupplyLines`; тест `tests/ui-23b.test.ts` (9))

Каждый контрол показывается только при своём `rules.logistics.*` флаге.
- **Придание**: при выборе грузовиков + боевых юнитов — кнопка «Придать грузовики юнитам» (все выбранные не-supply юниты = группа); у выбранных приданных грузовиков — «Открепить». Панель грузовика: «Придан N юнитам»; у группы: «Снабжение: грузовиков N». ПКМ-придание не делали. Тяжёлые (`bulkOnly`) и грузовики с `carrying` не придаются.
- **Карта**: пунктир грузовик → центроид группы (только свои; сам грузовик из `attachedTo`/`deliverToId` исключён — линии самодоставки нет); стрелки питающий → питаемый склад (жёлтый пунктир со стрелкой посередине).
- **Связь складов**: у завода/склада со storage кнопка «Питать другой склад» → режим `linkPick` в game.ts (курсор crosshair, клик по свободному своему депо/аэродрому без цикла → `setSupplyLink`; shift — несколько; Esc/ПКМ/смена выделения — отмена), «Разорвать связь»; в панели «Питает …», «Питают его: …». Проверку цели делает `validLinkTarget` (ядро всё равно перепроверит).
- **Приоритет**: ряд Низкий/Обычный/Высокий для юнитов (не грузовиков), вооружённых построек и складов/аэродромов, в т.ч. при мультивыборе (заголовок «Разный», если не совпадает).
- **Тяжёлый грузовик**: уже попадает в `truckUnits` (supply без requiresBuilding) → кнопка рядом с обычным; в подсказке добавлено описание (`bulkOnly`).

### 23c — решения (`src/ai/scripted.ts`, `view.ts`, `types.ts`, `llm.ts` (1 строка); `tools/sim-probe.ts`; тест `tests/phase23c.test.ts` (6))

ScriptedAi пользуется четырьмя инструментами снабжения (каждый — только при своём правиле / наличии `heavy_truck`; опция `noSupplyTools` выключает все — сторона-«контроль» для A/B).
- **Вид**: `AiView.logi` (RTS, только скриптовому ИИ; из промпта LLM вырезан): какие правила включены, `heavy {id, cost, n}`, мои наземные грузовики `{id,x,y,c (груз %),h (тяжёлый),a (придан стольким),res}`. У построек `ln` (куда питает), `pr` ('h'/'l'), `rd` (до дороги; хранилища, если в мире есть тяжёлый). `truck` — без bulkOnly (тяжёлые не в счёте обычных и не в ferry).
- **attachTrucks**: маршрут > `ATT_ROUTE` 150; группа (волна ≥ 4) «далеко» = > `ATT_FAR` 25 клеток от моего склада/завода, или committed, или её точка этапа > supply + 15; гистерезис: «вернулась» только ближе 15 (`ATT_HYST`). Далёкой группе — `ceil(n/8)` грузовиков, ≤ 3, ближайшие (полные — предпочтительнее); всего приданных ≤ 35 % обычных и ≥ 6 в пуле; приданные не считаются в пул при докупке (до 6). Состав изменился → переприданье не чаще 30 с; группа исчезла / вернулась → открепить. Грузовик с пассажирами не трогается; ferry не берёт приданных.
- **setSupplyLink**: каждый завод/склад на активном маршруте (≤ 18 клеток; заводы в 30 клетках от HQ — начало маршрута) питает ближайшее депо дальше по маршруту (> 5 клеток вперёд) → цепочка завод → депо1 → депо2 …; переднее депо и депо вне маршрута (старая линия) — без связи. Пересчёт каждый think, команды только на разницу; одинаковая команда не чаще 120 с (тихий отказ не повторяется).
- **Тяжёлый грузовик**: маршрут > 150; депо в ≤ 5.5 клетки от дороги на дуге ≥ 60 → 1 + по одному на каждые 70 клеток (≤ 4), не чаще 40 с, у тыловых заводов у дороги, при деньгах ≥ цена + 140. Места депо под дорогу не сдвигал: на 02-huge ИИ покупал 1–3 тяжёлых за партию (A-heavy), т.е. депо у дороги на дуге ≥ 60 находились.
- **setSupplyPriority**: переднее депо (дальше 25 от HQ) — high, депо на маршруте > 60 клеток позади переднего — low, прочие — normal; юниты «далёких» групп — high, вернувшиеся — normal. ≤ 4 команды инструментов за think (сверх MAX_COMMANDS).
- **sim-probe**: `--no-tools player|enemy|both`; строки `ai 23c (attaches/detaches/links/prios/heavies)` и `M23 <side>` (поставки, депо-поставки, ooa, oof, stranded = юнит·с с пустым баком, потери грузовиков, убито/потеряно, фронт = доля HQ–HQ пик/конец, урон HQ врага).
- **A/B** (02-huge, 3600 с, AI vs AI; A-x = игрок с инструментом x, враг `--no-tools`; R-on = наоборот; S-x = обе стороны; остальные правила `--rules-off`). Поля игрок/враг; фронт — конец партии; margin = фронт игрока − врага (среднее ± sd):

| вариант | n | реш. P/E | поставки | депо-пост. | ooa | stranded | грузов. потер. | убито/потеряно (P) | фронт | margin |
|---|---|---|---|---|---|---|---|---|---|---|
| S-off (никто) | 6 | 0/1 | 454/791 | 419/337 | 5/21 | 2/98 | 12/2 | 137/162 | 0.32/0.75 | −0.44 ± 0.31 |
| A-on (все, игрок) | 6 | 0/0 | 521/756 | 507/333 | 9/14 | 41/29 | 12/3 | 150/154 | 0.44/0.61 | −0.17 ± 0.29 |
| A-att | 6 | 0/0 | 590/660 | 514/336 | 18/12 | 45/60 | 8/7 | 170/152 | 0.49/0.54 | −0.04 ± 0.47 |
| A-links | 6 | 0/1 | 520/584 | 422/384 | 12/14 | 17/12 | 8/5 | 181/180 | 0.44/0.64 | −0.20 ± 0.70 |
| A-heavy | 6 | 0/0 | 439/787 | 380/308 | 10/18 | 8/347 | 5/2 | 150/169 | 0.35/0.71 | −0.36 ± 0.41 |
| A-prio | 6 | 1/0 | 576/675 | 363/350 | 11/12 | 65/297 | 11/7 | 151/144 | 0.50/0.61 | −0.11 ± 0.52 |
| R-on (все, враг) | 6 | 0/0 | 688/675 | 400/507 | 11/13 | 169/160 | 6/8 | 152/171 | 0.42/0.63 | −0.21 ± 0.28 |
| S-on (обе) | 6 | 1/0 | 482/626 | 488/528 | 9/13 | 27/22 | 12/8 | 156/171 | 0.53/0.60 | −0.07 ± 0.57 |
| S-att | 3 | 0/0 | 670/582 | 569/522 | 11/4 | 23/0 | 2/15 | 157/142 | 0.66/0.39 | +0.27 |
| S-links | 3 | 0/0 | 559/601 | 335/334 | 10/16 | 60/3 | 3/5 | 178/174 | 0.44/0.54 | −0.10 |
| S-heavy | 3 | 0/0 | 493/767 | 443/394 | 6/11 | 0/92 | 8/2 | 136/159 | 0.41/0.65 | −0.24 |
| S-prio | 3 | 0/0 | 519/687 | 451/447 | 9/15 | 0/27 | 13/1 | 150/168 | 0.41/0.69 | −0.28 |
| demo off (обе) 1800 с | 10 | 3/4 (+3 ничьи) | 583/682 | 257/288 | 15/16 | 0/47 | 9/8 | 154/165 | 0.47/0.59 | −0.13 |
| demo on (обе) 1800 с | 10 | 4/3 (+3) | 835/518 | 317/302 | 15/18 | 0/2 | 12/9 | 172/150 | 0.60/0.47 | +0.13 |

- **Вывод**: на 02-huge партия за 3600 с почти никогда не решается (2 из 66), карта играет за врага (S-off margin −0.44). Разброс по сидам огромный (sd margin 0.3–0.7), поэтому значимо (≈ 2σ) только одно: **приданные грузовики** — у пользователя больше поставок (+30 %), фронт дальше, размен лучше (убито−потеряно +18 против −26); в S-att игрок впереди. **Связи** и **приоритеты** — нейтрально (средние чуть лучше контроля, в пределах шума; у пользователя больше stranded — его группы дальше). **Тяжёлый грузовик** — нейтрально / бесполезно для ИИ (покупает 1–3, депо-поставки не выросли). Все сразу: у игрока лучше (+0.27 margin), у врага (R-on) — не лучше его контроля (враг теряет фронт 0.75 → 0.63) — т.е. эффект «всех» не устойчив. Demo (короткий маршрут: работают только связи и приоритеты) — без регрессий: решающих 7/10 в обоих, время ~1500 с.
- **Рекомендации**: оставить все четыре как инструменты игрока; ИИ — оставить attachTrucks (тюнинг: больше грузовиков на группу при committed, держать гистерезис); связи/приоритеты — оставить (дёшевы, не вредят); тяжёлый у ИИ — не покупать или только при длинной тыловой цепочке ≥ 150 клеток. Для значимых выводов нужны ≥ 20 сидов или исход по очкам (фаза 24).
- Таблица снята до последней правки (грузовик с пассажирами не (пере)придаётся, ferry не берёт приданных; было 1–11 отказов `truck carries passengers` за партию у пользователя придания). После правки отказов 0; повтор A-on s3 дал margin −0.63 вместо +0.03 — одна мелкая правка разворачивает партию, это и есть масштаб шума.

### 23d — решения (`core/logistics.ts`, `sustain.ts` (резерв), `economy.ts` (перепривязка связи, точка сбора), `movement.ts` (`computePath`), `types.ts` (`Entity.attachAwaySince`); тест `tests/phase23d.test.ts` (11); TD байт-в-байт прежние, ИИ не менялся)

Фиксы по плейтестам J (pt-J) и self-play sp-K на 02-huge.
1. **Приданные грузовики.** Запас для группы (`groupLoad`, экспорт) делится по тому, чего группе **не хватает** (`groupNeeds`: по спискам типов, топливо — отдельный список); группа ни в чём не нуждается — по ёмкостям, как раньше; типы, которых никому не надо, не догружаются. Перегрузка: кроме «груз < 50 %», грузовик едет к источнику, когда несёт «мусор» (типы, которых группе не надо) и неудовлетворённая нехватка ≥ 25 % кузова — у источника мусор сдаётся (`dropAmounts`: завод — в свободное место, склад — в пределах долей), грузится нужное; то же при погрузке под заявку члена группы (`dropJunkAt`, мусор считается свободным местом). Источник — как `tryNeed`: путь грузовик→источник→группа + SHORTFALL_TILES × недобор, минимум min(25 % кузова, нужное) — ближнее депо цепочки бьёт дальний НПЗ. Ожидание: `FOLLOW_DIST` 8/6/10/12 (было 5/4/6/8), в бою (член группы `engaging` / стреляет, или видимая угроза рядом) — `FOLLOW_DIST_COMBAT` 14/12/16/18; точка не ближе радиуса видимой угрозы + 3. Члену группы в бою — только срочное. `attachAwaySince` (каждый тик: не «idle в 20 клетках от центра» и не везёт члену группы → «отлучился»): отлучился ≥ `ATTACH_AWAY_MAX` 30 с — пул берёт обычные заявки группы, сам он — только срочные, пока не вернётся.
2. **Тяжёлый грузовик.** Минимальная загрузка = min(25 % кузова, заявка), как у всех. При погрузке под заявку склада берёт и то, чего не хватает складам дальше по его цепочке (`chainNeed`); остаток после склада — вперёд (`forwardDrop`: по связям, затем ближайший склад не ближе к тылу (`rearDist` до ближайшего завода, допуск 5)), назад никогда: при возврате на стоянку груз не сдаёт. Без заявок — «пополнить цепочку» (`dispatchChain`: самая дальняя цель связи, недостающая до долей ≥ 25 % кузова, грузится у питающих). `pendingLoads` (RTS) считает чужие погрузки по типам (`loadFor`), а не весь кузов против каждого типа заявки. В pt-J / sp-K тяжёлые простаивали в основном из-за **голода по топливу** (НПЗ 3–160 топлива, чужих погрузок на 200–280) — это фиксом не лечится.
3. **Связи.** Склад погиб/продан → питавшие его теперь питают его цель (`removeEntity`, только при правиле). Склад с исходящей связью держит резерв (`linkReserve`, экспорт): `LINK_RESERVE` 0.5 × часть его долей, приходящаяся на спрос цепочки; юниты у склада (`handOver`) и грузовики под заявки юнитов / придание (`stockView`) берут только сверх резерва; исключения — срочные заявки грузовиков и почти сухие юниты (топливо ≤ 10 % (`LINK_DRY_FUEL`) / застрял; ноль снарядов).
4. **Приоритеты.** Склад 'high' в опасности (`storeInDanger`: урон < 30 с назад, видимая угроза или метка опасности в её радиусе + 4) получает ранг −1: его обслуживают после безопасных, питающие (держат запас под него) — раньше.
5. **Непроходимая местность** (RTS, наземные не-road): `computePath` — юнит на клетке, куда не может въехать, сначала шагает на ближайшую проходимую (≤ `ESCAPE_MAX` 4), цель на такой клетке сдвигается на ближайшую проходимую (≤ `GOAL_SNAP_MAX` 6). Точка сбора казармы для наземного юнита сдвигается так же (`rallySpot`). pt-J t510: юниты 86/87/95 с брода у 48,124 теперь уходят на восток.
6. **Остатки.** Простаивающий грузовик пула (RTS) с грузом, который никто не берёт, сдаёт его в ближайший свой завод / склад в 80 клетках, который примет (`dropLeftovers`; на месте — сразу; поездка — только при ≥ 10 % кузова); тяжёлый — только вперёд.
- **Проверка AI-vs-AI** (sim-probe `--ai-player`, все инструменты у обеих; база = HEAD до 23d, те же сиды). Demo 1800 с, сиды 1–4: решающих 1/4 и там, и там (база s1 — победа на 1299 с, 23d s4 — на 822 с), поставки игрока 1354/1311/1319 против 630/1269/1251 на нерешённых, потери грузовиков 4–8 — без регрессий. 02-huge 3600 с, сиды 1–2: база — s1 игрок проигрывает фронт (0.20/0.93), s2 побеждает на 3582 с; 23d — оба сида фронт игрока 0.20/0.17 против 0.80 у врага, поставки 344/429 против 679/622, потери грузовиков игрока 20/31 (в s2 враг прорвался в тыл: потеряны 3 НПЗ, снарядный, казарма — грузовики гибли там), ooa 2/6. Для сравнения 23c S-on (6 сидов): поставки 482/626, потери 12/8, margin −0.07 ± 0.57. При n = 2 и таком разбросе (одна правка разворачивает партию, см. 23c) вывод о силе нельзя; явных поломок (stranded 0, ooa не выросли) нет.

### 24b — решения (UI: `ui/ui24.ts` (чистые), `ui/hud24.ts` (панель), `ui/save24.ts` (сохранение / санитайз), `ui/dialog24.ts` (разрыв связи, таблица очков), `i18n/dict-ui24.ts`; правки `hud.ts` (renderOutcome), `game.ts`, `net-dialog.ts`, `main.ts`, `sim-factory.ts`, `net/protocol.ts`; тест `tests/ui-24b.test.ts` (18))

Всё видно только при `rules.planning.enabled` / `rules.limit.time > 0` / `state.score`; иначе TD-интерфейс прежний.
- **Панель `Plan24`** (ребёнок `hud.root`, под верхней панелью) целиком выводится из `state` (`pauseView`, `endView`), поэтому корректна после загрузки и в lockstep; команды — через `issue`. Полоса: часы лимита («Осталось»), запас пауз «вы / соперник», «Пауза для планирования» (`pause start`, нужен остаток), «Попросить паузу» (`pauseRequest ask`), «Довольно» (`endByScore ask`; ждём + «Отмена»; входящая просьба — «Согласиться» / «Игнорировать» локально). Входящий запрос паузы / продления — Принять / Отказать (`pauseRequest accept|decline`). Баннер паузы: вид (budget / request / resume), кто начал, обратный отсчёт `left`, готовность обеих сторон, «Продолжить» (resume: «Готов») / «Не готов», «Попросить ещё времени», кнопки сохранения. События paused / resumed / pauseAsked — только тосты.
- **Цикл** (`game.ts advance`): при `state.pause` одиночная игра шагает всегда (даже на скорости 0 / в модалке) и в темпе ×1 (бюджет не тает быстрее); без этого команды во время паузы не применились бы.
- **Итог**: `renderOutcome` знает 'draw' (жёлтый заголовок «Ничья»), при `endedBy` заголовок «Победа / Поражение / Ничья по очкам» + строка причины («Время вышло» / «Закончено по согласию») + таблица «уничтожено / потеряно / имущество / итого» обеих сторон (`scoreOf` из `core/score.ts`) — для любого конца RTS-партии с `state.score`. `onOutcome` считает только победу (ничья = false).
- **«Продолжить позже»**: `Save24` {v1, world (как запущен), seed, state, pending (`sim.pendingCommands()`), launch, side}; `localStorage 'td.save24.v1'` (при переполнении тост + скачивание файла `.json`). Старт: главное меню → «Продолжить сохранённую игру» (или «Загрузить сохранение из файла») → выбор «Продолжить здесь» (remote → ИИ) / «Создать сетевую игру» (хост играет за Blue; сторона сохранившего не восстанавливается) / «Удалить». `Game` с `opts.resume` грузит состояние (`createSim(world, seed, resume)` → `loadState` + повторный enqueue) и ставит `startResumePause` (+ сбрасывает `endRequest`): до «Готов» обеих сторон идёт пауза `resume`.
- **Сеть**: `GameSetup.state?` / `pending?`; хост кладёт их в setup, оба клиента (в т. ч. хост) прогоняют через `sanitizeSetupResume` (форма состояния, outcome 'playing', сущности с числовыми полями, `__proto__` / `constructor` вырезаются, pending ≤ 2000 команд с валидной стороной); мир проверяется как раньше (`worldFromSetup`); мусор → «сохранённая игра от хоста повреждена». Релей setup не разбирает — менять не пришлось.
- **Разрыв связи** (`onPeerLeft` / `onClose` при идущей игре): вместо мгновенного выхода — диалог «Закончить и показать итоги» (локальная сводка очков + вердикт `scoreVerdict`, без изменения состояния игры) / «Сохранить на потом» (в браузер, иначе файл; затем выход) / «Выйти без сохранения». Правила рейтинга на сервере — на будущее.
- **Проверено только юнит-тестами и tsc** (в браузере вручную не прогонялось): в одиночной игре против ИИ пауза выходит по «Ready» обеих сторон — нужно, чтобы ИИ (24c) отвечал `pause ready` / `pauseRequest accept` / `endByScore ask`.

### 24a — решения (`core/planning.ts` (новый), `core/score.ts` (новый), `sim.ts`, `economy.ts` (3 case + импорт), `combat.ts` / `sustain.ts` / `transport.ts` (по 1 строке — счёт), `net/lockstep.ts`, `i18n/reasons.ts`; тест `tests/phase24a.test.ts` (11); контракты не менялись; TD байт-в-байт прежние)

- **step() в паузе**: команды (порядок coinSide — монетка от tick, всю паузу одна и та же) → если `state.pause` задана (в т.ч. начата командой этого кадра — действует сразу, системы этого кадра уже не идут) → `updatePause` → `pausedFrames++` → `checkOutcome(paused)` → выход. tick / time / rngState не меняются. Очередь ожидания денег (`updateQueue`) и производство — тоже стоят (это системы).
- **Все переходы паузы — в `updatePause`** (после команд): бюджет каждой не готовой стороны −dt, при ≤ 0 → 0 и принудительно готова; request: `left` −dt, при ≤ 0 конец; обе готовы → конец. Кадр, в котором пауза кончилась, ещё паузный; системы — со следующего. Пример: бюджет 1 с = ровно 20 паузных кадров.
- **pause**: `start` — нужно `planning.enabled`, нет паузы, остаток > 0 (`pauseBudget` создаётся лениво при первом старте); инициатор не готов, другой готов. `ready` / `unready` — только при идущей паузе любого вида (правила не проверяются — так работает пауза 'resume' и с выключенным planning); `unready` в бюджетной — нужен свой остаток. Повторный `ready` — без отказа.
- **pauseRequest**: нужен `planning.enabled`; во время бюджетной / resume паузы — отказ 'pause already running'. Без паузы: `ask` ставит `pauseRequest` (+ событие pauseAsked 'pause'); встречный `ask` другой стороны = согласие; `accept` — только на запрос другой стороны → пауза 'request' (`by` = просивший, обе не готовы, `left` = requestSeconds). В паузе 'request': `ask` → `extendBy` (+ pauseAsked 'extend'), `accept` другой стороной → `left += requestSeconds` (готовность не сбрасывается). `decline` снимает любой висящий запрос (и чужой, и свой). Начало любой паузы снимает `pauseRequest`.
- **startResumePause(state)** (planning.ts): `pause = {kind:'resume', ready: оба false}` — для загрузчика «продолжить позже».
- **endByScore**: нужен `planning.enabled || limit.time > 0` ('score ending disabled'); `endRequest` — отсортированный список сторон, `cancel` удаляет (пусто → поле удаляется). Когда обе — `checkOutcome` (работает и в паузе): исход `scoreVerdict`, `endedBy 'agreed'`.
- **Лимит**: проверяется после HQ и «волны зачищены»; время — `(tick+1)·dt` (то, что станет после шага), т.е. лимит 2 с → конец на шаге, дающем time = 2. `onTime 'draw'` → 'draw', иначе `scoreVerdict`; `endedBy 'time'`. Событие outcome как обычно.
- **score.ts**: `ASSET_WEIGHT` 0.5; `scoreOf({defs,state}, side)` (подходит и SimContext, и Simulation); `scoreVerdict(src)` с точки зрения игрока, равенство в пределах 1e-6 = 'draw'; `entityCost` = цена def + купленные локальные улучшения (у уничтоженного — и устанавливаемое, оно оплачено); assets — живые готовые (не план, не открытая стройка, не terrain-работа), пассажиры в `embarked` тоже; `scoreRulesOn(rules)`.
- **Счёт** (`tallyDestroyed`): во всех трёх местах события 'destroyed' — `combat.finishKill`, `sustain.crash` (кончилось топливо у авиации), `transport.killPassengers` (пассажиры с транспортом). Цена → `lost` владельца и `killed` другой стороны всегда (в т.ч. огонь по своим и крушение), так что killed[A] = lost[B]. Продажа, отмена плана, завершение terrain-работы, уход (departed) — не считаются. `state.score` создаётся лениво и только при `scoreRulesOn`.
- **Lockstep**: `frameOf(state) = tick + (pausedFrames ?? 0)` (экспорт); ключ слотов, firstTick, sentThrough, stale-проверка, хеш (`frame % hashInterval`) — по кадру; поле протокола по-прежнему зовётся `tick`, но несёт кадр. Без пауз кадр = tick — поведение прежнее, net.test без изменений.
- Причины (en/ru/uk): 'planning pauses disabled', 'pause already running', 'no pause budget left', 'no pause running', 'no pause request', 'score ending disabled'.

### 24c — решения (`src/ai/pause.ts` (новый), `runner.ts` (4 строки), `tools/sim-probe.ts`, `duel.ts`, `llm-match.ts`, `rts-overlay.mjs`, `gen-huge.ts`; тест `tests/phase24c.test.ts` (5); миры RTS перегенерированы, TD байт-в-байт прежние)

- **`respondToPause(state, side): Command[]`** (чистая, без модели): пауза идёт и сторона не готова → `pause ready` (`unready` — никогда); `extendBy` другой стороны или висящий `pauseRequest` другой стороны → `pauseRequest accept`; `endRequest` содержит другую сторону, но не эту → `endByScore ask`. Сама ИИ паузу не начинает, паузу и «Довольно» не просит. Для ИИ, у которого игровое время стоит (интервал раздумья — в игровом времени), ответы идут каждый кадр: `AiRunner.onStep` зовёт её до проверки `nextAt` (так работает и `game.ts` — `afterStep` вызывается и в паузе; LlmAi — те же автоответы, не через модель). Инструменты, не использующие AiRunner (sim-probe, llm-match, duel), зовут её сами каждый кадр, если есть `pause` / `pauseRequest` / `endRequest`.
- **sim-probe** `--limit <s>`: `rules.limit {time, onTime 'score'}`, длительность не меньше лимита + 1; новая строка `end: outcome=… endedBy=… t=… paused=…f | score player killed/lost/assets/total | … enemy …` (только если есть счёт); прежние строки не менялись. **llm-match** `--limit`: исход «by score» в `summary.json` (`endedBy`, `scores`) и строка `game N end: …`. **duel**: `init --limit S --planning`; команды `pause`, `pauseRequest`, `endByScore` (`{"type":"pause","action":"start"}`); в отчёт добавлена строка `SCORE:` (очки обеих сторон, осталось времени, запас пауз, пауза / запросы / «Довольно», `ENDED BY`) — только при счёте или паузе; ИИ-сторона отвечает автоматически; `step` в паузе возвращает управление через 1 кадр (иначе бюджет сгорел бы за шаг) — планируйте приказами, затем `pause ready`.
- **Контент (поправка архитектора)**: пауза-планирование пока только на 02-huge (`gen-huge.ts`: planning + limit) — пользователь просил обкатывать фазу 24 на большой карте; остальные RTS-миры без изменений. Исходный вариант исполнителя: `rtsRules` включал `rules.planning {enabled, budget 600, requestSeconds 300}` во ВСЕХ RTS-мирах (demo / default-world, duel 01 / 02, arcade 06 / 09 / 10): пауза даёт планирование человеку, без лимита времени (игрок решает сам — до победы или «Довольно»). Лимит `{time 7200, onTime 'score'}` — только 02-huge (`gen-huge.ts`; у остальных `limit.time` 0). TD-уровни (arcade 01–05, 07, 08) не менялись (`git diff --stat src/content`: 6 RTS-файлов).
- **Обкатка** (02-huge, ИИ против ИИ, seed 1, `--limit`): лимит 7200 — партия решилась раньше, враг уничтожил штаб игрока на t = 4079 (счёт на тот момент: игрок killed 27640 / lost 48600 / assets 4200 = 29740; враг 48600 / 27640 / 27990 = 62595). Путь по времени проверен на `--limit 1500`: `outcome=lost endedBy=time`, игрок 7810 (killed 2720, lost 6260, assets 10180) против врага 13425 (6260 / 2720 / 14330) — карта по-прежнему играет за врага.

## Фаза 25 — подразделения и операции (обкатка на 02-huge)

Пользователь (2026-12-12): программа-минимум детерминированная — «юниты 1 сюда, юниты 2 возить по надобности отсюда сюда, юниты 3 защищать юнитов 1»; программа-максимум — планы подразделений со связями и условиями начала операций (артиллерия выдвигается, когда Альфа дошла; Альфа при контакте вызывает авиацию); затем текст→план через лёгкую модель. Планируется удобно в паузе фазы 24.

#### Контракт 25 (архитектор; `schema.ts` rules.formations, `types.ts` Formation / FormationTask / Trigger / TriggerCondition, `Entity.formation`, `GameState.formations / triggers`, команды createFormation / editFormation / disbandFormation / setFormationTask / addTrigger / removeTrigger, события triggerFired / formationStatus)
- **Подразделение** — именованная группа своих юнитов (юнит максимум в одном), с задачей. Погибшие выпадают; пустое остаётся до роспуска. Идентификаторы подразделений и триггеров — из `state.nextId`.
- **Задачи** переводятся ядром в существующие приказы (move / entrench / guard / bombard / attachTrucks / matchSpeed), а не дублируют их:
  - `move` — наземные идут вместе (скорость самого медленного), `attack false` = избегать боя (только ответный огонь, не останавливаться); по прибытии `hold` / `entrench` / `clear` (прочесать радиус attack-move, затем окопаться).
  - `escort` — держаться у другого подразделения и бить тех, кто его атакует.
  - `supply` — грузовики подразделения приданы (фаза 23) текущему составу другого подразделения, состав отслеживается.
  - `support` — артиллерия бьёт точку контакта указанного подразделения (в пределах дальности), авиация вылетает туда и возвращается.
  - `hold`.
- Индивидуальный приказ (orderUnits и т.п.) члену подразделения выводит его из подразделения — предсказуемо и видно в UI.
- **Статус** (idle / moving / arrived / engaged / empty) считает ядро каждый тик; смена → событие `formationStatus`. Контакт = член стрелял или получил урон от врага; «engaged» держится CONTACT_MEMORY с.
- **Триггеры** (операции): условие (`arrived`, `contact`, `losses` ≥ доли, `time`, `enemyNear` — враг виден своими в круге) → список «подразделение: задача». Срабатывают один раз (`firedAt`), событие `triggerFired`. Порядок проверки — по id, детерминированно.
- Всё за `rules.formations.enabled` (по умолчанию выкл., TD байт-в-байт). Включаем только на 02-huge (`gen-huge.ts`).
- **Работает и в паузе**: команды подразделений/триггеров применяются в паузе (как все команды), исполнение — после неё.

Исполнители: 25a — ядро (Opus): `core/formations.ts`, интеграция в sim (после команд, до logistics), тесты; 25b — UI (Sonnet): панель подразделений (создать из выделения, имя, задача, состав), выбор цели задачи на карте, редактор триггеров «когда … → кому … что», отображение плана (линии/метки на карте, список операций), горячие клавиши выбора подразделения; 25c — ИИ и инструменты (Sonnet): duel.ts — команды и строка FORMATIONS, ИИ (ScriptedAi) может использовать подразделения для атакующих групп (по желанию, A/B); 25d (позже) — текст→план: LLM из настроек приложения переводит фразу в команды createFormation / setFormationTask / addTrigger (JSON, проверка схемой, предпросмотр и подтверждение игроком).


### 25b — решения
- Чистые помощники — `ui/ui25.ts` (имена по умолчанию NATO на en/ru/uk, тексты задач/условий, черновики → команды с проверкой, данные оверлея, тосты); панель — `ui/hud25.ts` (`Forms25`, слева под верхней панелью, свёрнута до кнопки «Подразделения (n)»); строки — `i18n/dict-ui25.ts`.
- Всё только при `rules.formations.enabled` и своей стороне; панель целиком выводится из `state.formations / triggers`, пересборка по ключу и не при фокусе в текстовом поле.
- Выбор точки на карте (цель move, круг enemyNear) — режим `formPick` в `game.ts` (по образцу `linkPick`; Esc / ПКМ отменяют). Целевые подразделения escort/supply/support и условий — выпадающие списки, не клик по карте.
- Горячая клавиша выбора подразделения: Shift+Alt+1..9 (Ctrl/Alt+цифра заняты группами управления, цифры — стройкой). Клик по имени — выделить состав, двойной клик — центрировать камеру.
- Оверлей (`Renderer.drawFormations`, опция `formations`, переключатель «План на карте»): метка «имя N» у центроида, линия к цели + ромб (залитый = атака, контур = избегать боя) и круг clear, линии escort/support/supply, пунктир от условия к целевому подразделению для ожидающих триггеров и круг enemyNear. Только своя сторона.
- Тосты: `triggerFired` (имя операции или текст условия), `formationStatus` только arrived/engaged, троттлинг 8 с на пару подразделение+статус. Отказ команд уже показывает общий `commandRejected`.
- Редактор операций: условие arrived/contact/losses(%)/time(m:ss)/enemyNear + список «кому: задача» (несколько записей); работает в паузе (команды как обычно). Лимиты из `rules.formations` проверяются заранее.

### 25a — решения
- `core/formations.ts`: команды (`formationCommand`, диспетчер в `economy.check`; роль `structures` их не может), `updateFormations` в `sim.step` после transports, до logistics (в паузе не вызывается — команды применяются, исполнение после паузы), хук контакта `noteContact` из `combat` (выстрел члена — точка цели; урон от врага — точка стрелявшего, иначе сам член). Без команд подразделений `state.formations / triggers` не создаются; TD байт-в-байт (проверено).
- **Контракт расширен** (необязательные поля ядра): `Formation.contact` (точка последнего контакта), `leg` / `done` (ход задачи move: 0 — сам марш, 1.. — проходы clear; done = onArrival выполнен), `goal` (escort/support: последняя точка приказа), `issuedAt` (троттлинг); `Trigger.addedAt` (контакт до добавления не считается), `Trigger.base` (члены подразделения при добавлении losses-триггера; потери = сколько из них погибло; ушедшие/севшие в транспорт не считаются потерями).
- Члены — любые свои живые юниты в `entities` (в транспорте — нет); create с пустым/чужим составом → `no units for formation`; edit с `unitIds: []` — разрешено (пустое подразделение). Имя: trim, обрезка до 24, пустое → отказ. Цель задачи — другое своё подразделение (не само). Лимиты считают и сработавшие триггеры. Новые причины отказа — в `i18n/reasons.ts`.
- Исполнение — существующими приказами, вызов `applyOrderCommand` / `holdHere(…, system)` / `attachTrucksCommand` напрямую (не через `applyCommand`) → свои приказы не выводят из подразделения. Приказ выдаётся только членам, чей текущий приказ не соответствует задаче (новые, вернувшиеся после пополнения, сброшенные), не чаще `ISSUE_GAP` 1 с на подразделение. Отступающие / пополняющиеся / садящиеся в транспорт не трогаются: sustain возвращает их к приказу, при несоответствии ядро даёт задачу снова. Move-приказы формации снимают `crew` (строители не уходят на стройку).
- Выводит из подразделения успешный приказ игрока: `orderUnits` (любой, включая speed), `embark`, `attachTrucks` (грузовики). Отклонённый — нет. Посадка в транспорт и гибель чистят состав в тике.
- `move`: наземным `matchSpeed` (самый медленный; восстанавливается, если группу скорости распустили), затем move с attack (false = простой move: не останавливается, стреляет по тому, что в радиусе). Прибытие: все наземные (если их нет — воздушные) не занятые члены у точки (≤ max(3, spread−2)) либо их move arrived / упёрся. Затем скорость снимается; `hold` — стоят (arrived move); `entrench` — умеющие окапываются в точке, прочие стоят; `clear` — attack-move по 4 точкам на 0.6·radius (по умолчанию 6, максимум 30) вокруг цели и обратно в центр, затем как entrench.
- `escort`: attack-move к центроиду наземных членов цели; если цель в контакте и точка контакта ≤ `ESCORT_LEASH` 12 от центроида — туда; переприказ при смещении > `ESCORT_SLACK` 3.
- `supply`: грузовики подразделения (не тяжёлые, не транспорт) `attachTrucks` к текущим нетранспортным членам цели, сверка каждый тик. Решение: в подразделении с другой задачей грузовики приданы своим же членам (иначе отстают — orderUnits их не берёт). Прочие члены supply-подразделения приказов не получают.
- `support`: члены с навесным оружием `bombard` точки контакта цели (RTS-подъезд 22a в дальность встроен; недостижимые/слепые — повтор раз в ISSUE_GAP), авиация — attack-move туда; точка обновляется при смещении > `SUPPORT_SLACK` 2. Контакт кончился → system hold (авиация по 21a летит на ближайший аэродром и садится).
- `hold`: system hold (отступление за пополнением не подавляется). `task: null` — speed null + resume всем.
- Статус: empty → engaged (`CONTACT_MEMORY` 10 с) → idle (нет задачи) → move: moving/arrived; hold: arrived; escort/supply/support: moving. Событие при смене.
- Триггеры: каждый тик по стороне (player, enemy), по id; `arrived` = move done или задача hold; `enemyNear` — `attackVisible` (туман/скрытность) вражеского юнита в круге (≤ 100). Сработав, ставят задачи существующим подразделениям (удалённые пропускаются).
- Проверка на 02-huge (скрипт в scratchpad): Alpha (2 tank + apc) марш 60 клеток с entrench, howitzer escort, грузовик supply — дошли и окопались за ~210 с, грузовик придан; 240 с игры ≈ 1.2 с. `gen-huge.ts`: `rules.formations = { enabled: true, 20, 40 }`, JSON отличается только этим.

### 25c — решения
- **`tools/duel.ts`**: принимает шесть команд подразделений в JSON, как остальные (`createFormation {name, unitIds, task?}`, `editFormation`, `disbandFormation`, `setFormationTask {formationId, task|null}`, `addTrigger {trigger: {name?, when, then}}` — внимание, условие и список внутри `trigger`, как в контракте, `removeTrigger {triggerId}`); проверка формы и принадлежности до постановки в очередь (`(duel) …` в REJECTED), остальное — отказы ядра. Отчёт получил секции `FORMATIONS(n): имя#id [число: состав] статус task … @центроид goal [contact@…]` и `TRIGGERS(n): T<id> "имя" when … -> цель: задача [waiting|fired t=…]`, только когда у стороны есть подразделения/триггеры (при `--as enemy` в self-play — этой стороны). Существующие строки не менялись. Примеры в заголовке файла.
- **`AiView.forms`** (только при `rules.formations.enabled`): лимиты и список своих подразделений `{id, name, ids живых, task, status}`. У миров без правила вид не меняется.
- **`ScriptedAi({ formations: true })`** (по умолчанию выкл., выкл = поведение байт-в-байт прежнее, `tests/ai.test.ts` без изменений; sim-probe `--ai-formations player|enemy|both`, строка `FORM (25c)`): `formStep` после `strikeTargets`. Закоммиченная волна (финальный штурм) → «Assault n» (наземные, кроме артиллерии и сопровождающей ПВО): `move` атакой на вражеский штаб, `onArrival clear` r=10; артиллерия волны → «Fire n» (escort Assault, триггер `contact(Assault) → Fire: support Assault`); придаваемые грузовики волны → «Supply n» (supply Assault, `supplyTools` не переприкрепляет их — иначе они выходят из подразделения). Идентификаторы известны лишь на следующем think — ищутся по имени; подразделения исчезнувшей волны / опустевшие Assault распускаются. Индивидуальные приказы ИИ (resupply, оборона, strikeTargets) выводят юнит из подразделения — это ожидаемо; «idle→resume» ветка волны пропускает членов подразделений.
- **LLM-ИИ**: команды подразделений в промпт не добавлял — валидатор (`validateAiCommands`) и строгая JSON-схема в `llm.ts` — белые списки, нужно ~40 строк правил; не коротко, пропущено.
- **A/B** (02-huge, `--ai --ai-player`, 3600 с, сиды 1–4; счёт = итог `score total`, player | enemy; «вкл» = подразделения у этой стороны; created = создано Assault-подразделений; stranded = юнит-с без топлива, M23):

| seed | выкл/выкл | player вкл (created, stranded P) | enemy вкл (created, stranded E) |
|---|---|---|---|
| 1 | 26765 \| 51875 | 35100 \| 37175 (1, 67) | 38665 \| 39945 (3, 42) |
| 2 | 30500 \| 50710 | 30220 \| 49200 (1, 0) | 33885 \| 32985 (1, 0) |
| 3 | 32445 \| 34035 | 39180 \| 30680 (6, 452) | 32590 \| 36695 (2, 42) |
| 4 | 23825 \| 54190 | 23825 \| 54190 (0, 0) | 34670 \| 35865 (1, 0) |

  Штаб никто не взял (foeHqDmg 0 везде), исход `playing`. Базовая пара сильно перекошена в пользу enemy (сиды 1, 2, 4) — шум порядка тиков/сидов велик. Сторона с подразделениями: player лучше в сидах 1 и 3 (+23k / +10k к разнице счёта), равна в 2 и 4 (в 4 не создано ни одного); enemy хуже в 1, 2, 4 (потеряла перевес базы, −22…−29k разницы), чуть лучше в 3 (+2.5k). Итог: выигрыша не видно, в среднем нейтрально-слегка хуже; заметна плата — подразделение гонит группу к штабу, не считаясь с топливом (stranded 452 в сиде 3, player вкл), чего staged-логика ИИ избегает. Fire / Supply / триггеры не сработали ни разу (в армиях ИИ нет артиллерии, а придаваемые грузовики появляются позже), так что A/B проверяет по сути только «Assault». Выводы: оставить выкл; дальнейшее — учёт топлива (move по этапам staged, а не прямо на штаб) и артиллерия в армии ИИ.
- Тесты `tests/phase25c.test.ts`: duel (создание, отказы, триггер, `status --as enemy` без секции), ИИ вкл создаёт Assault и распускает его с волной (и через `decide`), выкл — ни одной команды подразделений.


### 25d — решения
- **`ai/plan-llm.ts`** (чистый, без DOM; тот же endpoint / модель / ключ из `AiSettings` и тот же транспорт, что у LLM-ИИ; отдельное поле модели не добавлял; `extraBody` — опция вызова, из UI не задаётся). Поток: `buildPlanMessages` → `requestPlanText` (таймаут = 3×`timeoutMs`, 30–120 с; HTTP/пустой ответ/таймаут — читаемые ошибки) → `parsePlanReply` (fence / `<think>` / голый массив; `firstJson` экспортирован из `llm.ts`) → `compilePlan` (проверка по живому состоянию) → предпросмотр → применение.
- **Промпт** (~3 КБ данных на 02-huge): схема только команд подразделений на «дружелюбном» языке модели + 3 few-shot; данные: карта и время, свои юниты по типам (всего / свободных / до 3 скоплений по сетке 25 клеток), выделенные, подразделения (id, имя, состав, статус, задача JSON), операции, **PLACES** с координатами (свои штаб/склады/аэродром/заводы, вражеский штаб из данных карты, кластеры ford / bridge — крупнейшие первыми, имя `ford north-west 2`; север = малый y).
- **Язык плана**: `create{name, units, task}`, `task{formation, task|null}`, `trigger{name, when, then[{formation, task}]}`, `edit`, `disband`, `removeTrigger{id}`. Юниты — `{pick:{type,count|"all",near:[x,y]|"selected"|место}}` (детерминированно: ближайшие первыми, затем id; без `near` — сначала выделенные; не берёт юнитов, уже стоящих в подразделении или выбранных ранее в плане; нехватка → предупреждение, не отказ), `{selected:true}`, `{ids:[…]}` (только свои живые). Тип — id, множественное число или локализованное имя. Точки — `[x,y]` или имя места. Подразделения — по имени (регистр не важен) или id; **прямые ссылки на созданные в плане** — по имени; в скомпилированном плане они «виртуальные» отрицательные id.
- **Проверка**: каждый шаг независим; невалидный отбрасывается со строкой причины (`dropped`, показывается игроку), остальные живут. Отказы: неизвестный тип/место/подразделение/операция, чужие/мёртвые id, пустой состав, дубль имени (с учётом распусков раньше в плане), цель вне карты, задача на себя, лимиты `maxFormations/maxTriggers`, > 24 шагов. Невалидная задача у `create` — предупреждение, подразделение создаётся без задачи. Радиус clear зажат 1..30, `losses` принимает долю или проценты, `time.at` — секунды или `m:ss` (абсолютное время игры).
- **Применение в два этапа** (id подразделений выдаёт ядро): `stage1` — disband / edit / removeTrigger / create (create с задачей без виртуальных ссылок — сразу с задачей), затем UI ждёт появления новых подразделений и `mapCreated` сопоставляет имя → новый id (по id, которых не было до этапа 1; без опоры на порядок `nextId`); `stage2` — `setFormationTask` / `addTrigger` с подставленными id. Шаг, зависящий от снятой галочкой/не созданной формации, пропускается и перечисляется, неверный id не уходит. Ожидание в UI ≤ 8 с реального времени, потом применяется что есть. Работает в паузе планирования (обычные команды).
- **UI** (`hud25.ts`, секция «План из текста» в панели подразделений; тексты `i18n/dict-ui25d.ts` en/ru/uk; описание шагов `ui/plan25.ts` через `taskSummary` / `conditionText` из ui25): textarea (Ctrl+Enter) → «Составить план» → спиннер → список шагов с галочками, отклонённое проверкой, заметка модели → «Применить отмеченное» / «Сбросить». Ввод в textarea не вызывает перерисовку панели; устаревший ответ (новый запрос) отбрасывается.
- Тесты `tests/phase25d.test.ts` (11): промпт, парсер, picks (детерминизм, ближайшие, выделенные, нехватка), отказы (чужие/занятые/неизвестные/дубли/цель вне карты/задача на себя), прямые ссылки, двухэтапное применение на реальном `Simulation` 02-huge, пропуск зависимых при снятой галочке, мок транспорта (URL, ключ, extraBody, ошибки HTTP / не-JSON).
- **Ручная проверка** (LM Studio, `google/gemma-4-12b-qat`, `reasoning_effort: none`, 02-huge с 12 танками, 10 пехоты, 4 грузовиками, 4 гаубицами, 3 бомбардировщиками, 2 штурмовиками; скрипт `scratchpad/p25d/run.mts`, на каждый приказ свежее состояние, план применён к симуляции): 2–8 с на запрос.
  1. Длинный русский приказ из задания → 5 шагов, 0 отклонений: Альфа 13 юн. (6 танков + 4 пехоты + 3 грузовика) в брод `ford north` (150,19), избегать боя, clear r=8; артиллерия и авиация отдельными подразделениями; триггеры «Альфа прибыла → артиллерия идёт» и «контакт Альфы → авиация support Альфа». Разумно; замечания: артиллерия по прибытии «move» к тому же броду, а не escort/support; «авиация» — модель выбрала штурмовики (+бомбардировщик), не все.
  2. English «Bravo: 5 tanks + 2 trucks, centre ford, attack, hold; trucks supply Bravo» → первая версия промпта дала `supply` на себя (отклонено проверкой «cannot target itself»); после правила «задача не ссылается на себя, грузовики — отдельное подразделение» + примера 2 — верно: Bravo[7] move + «Bravo trucks» supply.
  3. Украинский «Повітря… підтримують Альфу при втратах >30%; Альфа — 4 танки до ворожого штабу» → 3 шага верно (Альфа 4 танка → (295,149), Повітря 5 бомб.+штурм., losses 0.3 → support). 
  4. English «Alpha 8 tanks + 5 infantry attack the enemy HQ, sweep r12; howitzers escort; after 5 minutes bombers support» → верно, кроме `time.at=300` — абсолютное время (после правки промпта: «now + 300», в данных есть Game time).
  Также «распусти всё» → disband всех + removeTrigger — корректно.
- Не сделано: отдельное поле модели для плана и `extraBody` в настройках (для моделей с рассуждениями без отключения — медленно); `edit` подразделений, созданных в этом же плане, запрещён.

## Фаза 25e — фиксы по контрольной партии pt-L (02-huge, победа игрока на 4281 с, 69145 : 27265)

Контракт (архитектор, `types.ts`): `arrived` получил `x/y` (цель, под которую написан триггер) и `minFraction`; новые условия `ready` (все готовы к следующему этапу) и `supplyLow`; задача `support.followDist` и новая задача `bombard {x,y}`; `editFormation.addIds/removeIds`; команда `setJoinFormation` + `Entity.joinFormation` (выпуск казармы/аэродрома вступает в подразделение).

Баги (по убыванию):
1. Триггер `arrived` срабатывал на прибытие в другую точку (задачу сменил другой триггер) → привязка к цели `x/y`; без неё — к задаче move, действовавшей при создании триггера (запомнить).
2. «Прибыло» при половине состава на заправке / после editFormation с дальними юнитами / с допуском 7 клеток → прибытие считает долю текущих членов в радиусе (отступающие и перезаряжающиеся — отсутствуют), `minFraction` (0.7 по умолчанию); статус arrived пересчитывается при смене состава.
3. Авиация на support летает туда-обратно на пределе топлива → вылет только если точка в радиусе топлива (туда и обратно); аэродром без топлива — видимая причина.
4. Повторный move+entrench в точку, где подразделение уже окопано, выкапывал его под огнём → no-op, если цель та же (в радиусе прибытия) и члены уже окопаны/держат.
5. Артиллерия на support без контакта стояла на месте / оставалась на старой точке контакта при отходе цели → следовать в `followDist` позади цели (по направлению от цели к своему штабу/складу), отходить вместе с ней; контакт старше CONTACT_MEMORY не держит артиллерию.
6. Приданные грузовики подразделения доделывали дальние посторонние рейсы (стройматериалы за 276 клеток) → при вступлении в подразделение / смене задачи отменять посторонний рейс, если он дальше N клеток от группы.
7. Статусы: support/escort без контакта — не «moving» навсегда (idle/arrived по смыслу: «в строю»); «engaged» — только контакт членов в пределах ~15 клеток от центра подразделения (или явно: большинства).
8. duel.ts: пауза в инструменте почти бесплатна (1 кадр на шаг) — оставить, но `pause start` + `ready` в одном пакете → отклонить ready в тот же кадр не нужно; документировать, что бюджет агента — условность.
Удобство: fired-триггеры не считаются в лимит и скрываются (UI: «показать выполненные»); триггер на распущенное подразделение — удалять вместе с ним; контакт-триггер, добавленный при уже идущем контакте, — ждать нового контакта; предупреждение при обрезке имени (UI).

Исполнители: 25e-core (Opus): `core/formations.ts` и др., `tools/duel.ts`, `src/ai/plan-llm.ts` (arrived x/y из задачи), тесты `tests/phase25e.test.ts`; 25e-ui (Sonnet): новые задачи/условия/addIds в панели и редакторе операций, «вступать в подразделение» у казармы/аэродрома, скрытие выполненных триггеров, `ui25.ts` под новый контракт.

### 25e-ui — решения
- `ui25.ts`: `TASK_TYPES` + `bombard`, `COND_TYPES` + `ready` / `supplyLow`; `TaskDraft.followDist` (0/пусто = по умолчанию ядра, 1..100), `TriggerDraft.fracPct` (ready/supplyLow) и `minPercent` (arrived, 0 = по умолчанию). Новые чистые помощники: `addMembersCommand` / `removeMembersCommand` (addIds/removeIds), `joinCommand` (setJoinFormation), `visibleTriggers`, `nameTooLong`, `moveGoalOf`.
- `arrived`: x/y подставляются при создании из текущей move-задачи выбранного подразделения (`moveGoalOf`); без move-задачи — триггер без x/y (ядро привязывает само). В тексте «X прибыло в (x,y) (≥ N% состава)»; в редакторе видна найденная цель.
- Панель: кнопки «+ выделение» / «− выделение» рядом с «Состав = выделение»; выполненные триггеры скрыты, чекбокс «показать выполненные (N)» (появляется, только если они есть); поля имён без `maxLength` + предупреждение «имя будет обрезано до 24» (создание, переименование, имя операции).
- Казарма / аэродром (свои, при `formations.enabled`): блок «Новые юниты вступают в: [подразделение / никуда]» (`joinFormationControl` из `hud25.ts`, вставлен в `hud.ts` после точки сбора; ключ панели включает `joinFormation` и список подразделений). Если подразделение исчезло, показывается «никуда».
- Оверлей: `FormationOverlay.triggerGoals` (цели ждущих `arrived`-триггеров — пунктирный круг с перекрестием); у `bombard` — мишень на точке (`goal.bombard`), без стрелки-ромба. Связи триггеров теперь и от ready/supplyLow.
- Тесты: `tests/ui-25e.test.ts` (сводки, черновик→команда, addIds/removeIds, setJoinFormation, скрытие fired, оверлей, паритет словарей en/ru/uk).

### 25e-core — решения (`core/formations.ts`, `logistics.ts` (`dropFarTrip`), `economy.ts` (хук `launchUnit` + роль/диспетчер `setJoinFormation`), `types.ts` (2 поля), `ai/view.ts` (1 строка), `ai/plan-llm.ts`, `i18n/reasons.ts`, `tools/duel.ts`; тест `tests/phase25e.test.ts` (14); правки `phase25a` (1), `phase25c` (1), `phase25d` (1); TD байт-в-байт прежние, ИИ по умолчанию не менялся)
- **Прибытие** (баги 1, 2): `arrivalShare(f, p)` — доля текущих боевых членов (наземных, если есть; грузовики — только если больше никого) в `arriveRadius(n) = ⌈√n/2⌉+2` от точки либо стоящих на своём месте (приказ move-arrived / hold / entrench / ambush в радиусе +2, сам ≤ 1.5 от него); отступающие / перезаряжающиеся / садящиеся — отсутствуют. Этап move завершается при доле ≥ `ARRIVE_FRACTION` 0.7 (раньше — все, с допуском «move arrived в spread»). Статус `arrived` у move — `done` **и** доля у цели ≥ 0.7 сейчас (смена состава / уход на заправку → `moving`).
- **Триггер `arrived`**: без x/y при `addTrigger` ядро подставляет цель текущей move-задачи (если есть); с x/y — срабатывает, когда доля у (x,y) ≥ `minFraction` (0.7) и move-задача подразделения (если она move) ведёт туда же (≤ arriveRadius); без x/y и без move-задачи при создании — по-старому (move done + доля, или hold).
- **Повторный move+entrench** (баг 4): у move без clear члены, уже окопанные / держащие точку у цели (≤ arriveRadius), не получают move; matchSpeed не выдаётся, если ехать некому → сразу done, onArrival не трогает окопанных.
- **Support** (баги 3, 5): контакт цели учитывается, только если он свежий (CONTACT_MEMORY) и ≤ `SUPPORT_LEASH` 20 от центра цели. Без контакта артиллерия едет (простой move) в точку `followDist` (`SUPPORT_FOLLOW` 8, макс. 40) от центра цели в сторону ближайшего своего штаба/склада (нет — в сторону самой артиллерии), переприказ при смещении > 3; авиация с приказом move → system hold (домой). Вылет самолёта — только если хватает топлива: дорога + `SUPPORT_LOITER` 10 с над точкой + путь до ближайшего к точке аэродрома с запасом max(retreatFuel·бак, 1.25·путь); иначе старый вылет отменяется, а `Formation.note` = `'support point beyond aircraft range'` (не долетит и с полным баком) или `'airfield has no fuel'` (ждёт на аэродроме без топлива); просто неполный бак — молча ждёт. `note` — ключ причины (`localizeReason`); **UI его пока не показывает** (duel печатает в скобках).
- **Bombard** (задача): навесные бьют точку (bombard), прочие — system hold. Статус arrived/engaged.
- **Грузовики** (баг 6): `syncTrucks` после переприкрепления вызывает `logistics.dropFarTrip` — рейс loading/delivering для чужого получателя, если получатель (или источник погрузки) дальше `FORMATION_TRIP_MAX` 40 от центра группы, бросается (`startReturn` → idle при группе, груз остаётся).
- **Статусы** (баг 7): escort / support / supply / bombard — `moving`, только пока какой-то боевой член едет по невыполненному move, иначе `arrived` («в строю»). Контакт (`noteContact`) засчитывается, только если член ≤ `CONTACT_RADIUS` 15 от центра подразделения (центр наземных); контакт после > CONTACT_MEMORY тишины начинает эпизод (`Formation.contactSince`, новое поле ядра).
- **Триггеры**: `contact` срабатывает, если эпизод начался не раньше добавления (идущий при добавлении — ждём новый); `ready {fraction}` — у всех боевых членов топливо и боезапас (только отслеживаемые) ≥ доли и никто не отступает/не перезаряжается; `supplyLow {fraction}` — среднее топливо или средний боезапас ниже доли. Лимит `maxTriggers` считает только несработавшие (и в `AiView.forms.triggers`, и в plan-llm). Роспуск подразделения удаляет триггеры с условием на него, его шаги в чужих триггерах (триггер без шагов — удаляется) и `joinFormation` у зданий.
- **Команды**: `editFormation.addIds/removeIds` (после unitIds; addIds без своих живых → `no units for formation`; одинаковый состав не перезапускает задачу); `setJoinFormation` — своя казарма/аэродром (и план/стройка, как setBuildingRally) → `'invalid launch building'` / `'unknown formation'`, роль structures не может; выпущенный юнит (`launchUnit`) вступает в подразделение после обычной обработки выпуска (точка сбора/hold), задачу даёт подразделение. `support.followDist` проверяется (0 < d ≤ 40), `bombard` — точка на карте.
- **duel.ts**: новые задачи/условия/команды в проверке и отчёте (`arrived at x,y N%`, `ready>=`, `supply<`, `bombard x,y`, `support … follow d`, `(note)`, `joins-from <здания>`); в заголовке — примеры и заметка, что пауза в инструменте почти бесплатна (шаг возвращается после одного кадра паузы, start+ready можно в одном пакете) и бюджет паузы для агента условен — отклонять не стал.
- **plan-llm**: `arrived` получает x/y из `at` либо из move-задачи подразделения на этот момент плана (create / task выше по списку; живая move-задача существующего); `minFraction` (доля или проценты); `ready` (по умолчанию 0.8) / `supplyLow` (0.3); задачи `bombard {at}` и `support.followDist`; схема в промпте дополнена тремя строками.
- ScriptedAi не менялся (его Fire теперь без контакта следует за Assault — побочно, опция выкл по умолчанию).

## Фаза 25f — фиксы по контрольной партии pt-M (02-huge, seed 11, победа игрока по очкам 85085 : 31020)

Контракты не меняются (новые поля сущностей/подразделений — только необязательные, с комментарием «25f»). TD байт-в-байт прежние; ИИ по умолчанию не меняется.

1. **`ready` с долей выше `resupplyThreshold` не срабатывал**: стоящие члены подразделения (окопанные — приказ `entrench`, держащие, дошедшие) не доливались грузовиками выше порога. Окопавшиеся / стоящие на месте члены подразделения обслуживаются как резерв (`topsUp` в logistics) — доливаются до полного (как `hold` / дошедший `move`). Тест: подразделение окопалось с 55 % топлива, рядом грузовик с топливом → долили, `ready` 0.6 сработал.
2. **Центр подразделения тянут отставшие** (подкрепления в пути, уехавшие на заправку): центр = «ядро» — медиана наземных членов, затем центроид тех, кто в пределах радиуса ядра от медианы (радиус ~ max(2·arriveRadius(n), 12)); пусто → медиана. Им пользуются escort, support (follow / leash), контакт (`noteContact` CONTACT_RADIUS), статус. Тест: 8 танков в точке + 3 в 50 клетках позади → центр у восьми, артиллерия поддержки не отходит назад.
3. **Передовой склад выводил поддержку вперёд**: точка «позади» считается от противника, а не к ближайшему складу: направление = от цели движения / последнего контакта поддерживаемого подразделения к его центру; нет ни того, ни другого — к своему HQ (не к складу); точка никогда не ближе к цели движения / контакту, чем центр поддерживаемого. Тест: склад впереди группы → артиллерия встаёт позади (со стороны HQ / против направления движения).
4. **«Обстрелять точку» гнал артиллерию за прикрытие**: артиллерия выдвигается только до дальности огня и не дальше, чем на ~3 клетки впереди переднего края своих наземных боевых не-артиллерийских частей (своего подразделения; нет их — любых своих наземных боевых в пределах ~20 клеток); если цель так не достать — стоит на допустимой точке, заметка подразделения `NOTE_BOMBARD_RANGE` («цель вне досягаемости без прикрытия», перевод в i18n/reasons + показ в панели как другие заметки). Тест: цель в 30 клетках за линией танков → гаубицы не выходят вперёд танков.
6. **Авиация подразделения не перебазировалась**: «дом» самолёта подразделения = ближайший к цели/подразделению свой готовый аэродром с топливом; припаркованный (system hold) на более дальнем аэродроме, при наличии ближнего с топливом — перелетает. Тест: построили аэродром ближе → самолёт перелетел и вылетает оттуда.
7. **Убранный из подразделения (`editFormation.removeIds`) продолжал его приказ**: убранный член получает `holdHere` (стоит на месте, без system), если его приказ был выдан подразделением.

Баг 5 (база `losses` — снимок при создании; конфликт операций в один тик) — пока не трогаем (вопрос правил к пользователю).

### 25f — решения (`core/formations.ts`, `logistics.ts` (`topsUp`, 1 условие), `i18n/reasons.ts` (1 ключ); тест `tests/phase25f.test.ts` (6, каждый падает без своего фикса); старые тесты не правились; контракты не менялись; TD байт-в-байт прежние; ИИ по умолчанию не менялся)
- **1 (долив)**: `topsUp` — член подразделения с приказом `entrench` / `ambush`, уже окопанный или стоящий на своей точке (≤ 1.5), — резерв, доливается до полного (hold / дошедший move и так были). Только члены подразделений: прочие окопанные — по-старому.
- **2 (центр)**: `centreOf` = ядро: поосевая медиана наземных членов (нет наземных — всех), затем центроид тех, кто в `max(2·arriveRadius(n), CORE_RADIUS_MIN 12)` от неё (пусто → медиана); при ≤ 2 юнитах — просто центроид. Пользуются escort, support (follow / leash), `noteContact`, а также `syncTrucks` (`dropFarTrip` меряет от ядра). Статус центр не использует.
- **3 (точка «позади»)**: `followPoint` — направление от цели move-задачи поддерживаемого (пока не дошло и центр дальше arriveRadius от неё), иначе от его последнего контакта (если он в 2·SUPPORT_LEASH от центра), к центру и дальше на `followDist` (не обрезается — точка всегда дальше от цели/контакта, чем центр); нет ни того, ни другого — к ближайшему своему HQ (склады больше не учитываются), нет HQ — к артиллерии.
- **4 (bombard)**: орудие, не достающее точку, выдвигается приказом bombard только если его точка подхода (дальность − 1, как в `orders.approachPoint`) не ближе к цели, чем `передний край − BOMBARD_COVER 3`. Передний край = ближайший к цели наземный боевой не-артиллерийский член подразделения (не отступающий); нет таких — свои такие юниты в `BOMBARD_COVER_RADIUS 20` от орудия; нет вовсе — орудие не выдвигается. Иначе — `move` (attack false) в разрешённую точку на линии цель→орудие (или hold, если уже там ±1.5; выехавшее вперёд отводится), `Formation.note = NOTE_BOMBARD_RANGE` ('bombard target out of reach without cover', перевод в reasons). Уже достающее точку — стреляет, где стоит.
- **6 (авиация)**: `rebaseAir` (в support — опорная точка контакт / центр цели, в bombard — точка, в hold — центр наземных членов): самолёт подразделения на system hold, паркующийся на аэродроме (точка hold ≤ PARK_RADIUS), переносит точку hold на ближайший к опорной точке свой готовый аэродром с топливом, если тот ближе на ≥ `REBASE_GAIN` 5 клеток (или текущий без топлива) и перелёт оставляет retreatFuel. Перезаряжающиеся ждут конца.
- **7 (removeIds)**: `editFormation`, убравший членов подразделения с задачей (removeIds или новый unitIds), вызывает `release`: снимается ограничение скорости; приказы move / bombard / не докопанный entrench/ambush → `holdHere` на месте (без system; авиация — system hold, т.е. домой на аэродром — иначе кружила бы до сухого бака); отступающим/перезаряжающимся hold ставится как приказ, к которому они вернутся. Hold и окопанные не трогаются; убранные грузовики открепляются.
- Проверка: sim-probe 02-huge 1200 с, `--ai-player --ai-formations both --seed 11` — без ошибок.

## Фаза 25g — потери и конфликт операций (решение пользователя: вариант А + предупреждение)

- **`losses`**: база — все, кто был в подразделении с момента добавления операции: каждый тик, пока операция ждёт, текущие члены дописываются в `Trigger.base` (`growBase` в `core/formations.ts`). Доля = погибшие из базы / размер базы. Подкрепления разбавляют долю, их гибель тоже считается; операция на пустом подразделении начинает работать, когда в нём появятся бойцы. Выведенные живыми остаются в базе и не считаются потерями.
- **Конфликт**: в одном тике операции проверяются по порядку добавления; если сработавшая операция задаёт подразделению задачу, отличную от той, что в этом же тике задала более ранняя, в её событии `triggerFired` есть `overrides: [id ранних]` (необязательное поле, контракт расширен). Поведение прежнее — побеждает последняя. UI (`ui25.eventToast`): тост-предупреждение `fm25.toast.override` «Операции сработали одновременно: X отменила приказ Y» (en/ru/uk).
- Тест `tests/phase25g.test.ts` (3). TD байт-в-байт прежние, ИИ не менялся.

## Фаза 25h — фиксы по 4 контрольным партиям pt3 (N/O/P/Q: 02-huge, сиды 21–24; 4 победы игрока-агента: 3 по HQ, 1 по очкам)

Только явные баги; спорные правила (ready по доле членов, поведение отступления, фильтр типов для казармы, дальность окопанных, повтор производства / лимит планов, материалы на складах) — вопросы пользователю. Контракты: только необязательные поля / новые константы заметок с комментарием «25h». TD байт-в-байт, ИИ по умолчанию не меняется.

**Ядро подразделений (`core/formations.ts`, `combat.ts` точка контакта):**
1. **Поддержка бьёт по своим** (O#1): огонь по контакту учитывает `rules.artillery.autoTargetClearance` — если в радиусе от точки свои, точка не обстреливается (сдвиг к источнику огня противника или пропуск); контакт не записывается в позицию своего члена, когда стрелявший неизвестен (`combat.ts` ~665: `src ? src.x : target.x`).
2. **Поддержка выводит пушки вперёд** (O#2, Q#3/#4, N): правило прикрытия 25f.4 применяется и в support: пушка выдвигается к огневой точке не дальше переднего края поддерживаемого подразделения (+BOMBARD_COVER), огонь с допустимой точки в пределах дальности; точка следования не берётся по контакту старше CONTACT_MEMORY.
3. **Отставшие пушки в чисто артиллерийском подразделении** (N#1, P#3, O#2, Q): если своих прикрывающих в 20 клетках нет, пушка подтягивается к ядру своего подразделения (или к поддерживаемому / ближайшему переднему краю своих), а не стоит вечно. Заметка «вне досягаемости без прикрытия» — только если ни одна пушка подразделения не может стрелять.
4. **Пустые гаубицы зацикливаются** (Q#1, P#4): подразделение не переотдаёт bombard / support-приказ члену без снарядов для непрямого огня или в отступлении / перевооружении — пусть едет перевооружаться; разобраться, почему отступление сразу «застревает» и сдаётся.
5. **Обстрел невидимой точки молча** (Q#5): отказ «no spotter sees the target» даёт заметку подразделения (`NOTE_NO_SPOTTER`), статус не «engaged/arrived» от этого.
6. **Самолёт кружит под задачей hold** (Q#6): hold подразделения переводит и самолёты с ручным hold в system hold (на аэродром).
7. **Перебазирование и для перевооружающихся** (Q#2, N#6): самолёт подразделения, ждущий на аэродроме без нужного (топливо/ракеты), уходит на ближайший аэродром с запасом (rebaseAir).
8. **Тяжёлые грузовики в supply-подразделении молча игнорируются** (P#5): заметка `NOTE_BULK_TRUCKS`.
9. Экспорт центра «ядра» (`formationCentre`) для UI / инструментов.

**Снабжение авиации (`core/sustain.ts`, `logistics.ts`):**
10. **Аэродромы не получают топливо** (P#1, O, Q#2, N#6): склад-аэродром с нехваткой (запас ниже порога своего вида) не должен вечно проигрывать юнитам — голодающий override применяется и к стоковой доставке (`logistics.ts` ~2668 `forced = !stock && starving(...)`), `supplyPriority high` реально поднимает аэродром; `supplyBlockedSince` не держит навсегда. `chooseBase` для авиации учитывает запас (аэродром с нужным > ближайший пустой); перевооружение на пустом аэродроме — через разумное время ищет другой.

**Инструменты / UI (`tools/duel.ts`, `ui/ui25.ts`):**
11. duel: исход — со своей стороны (`won/lost` для --side enemy); «enemy built X» только если видно (туман); FORMATIONS @ — центр ядра; `triggerFired.overrides` печатается; запасы складов / аэродромов своей стороны в отчёте (короткая строка `DEPOTS:`); сообщение «unknown spawn» подсказывает про spawnId/fromId.
12. UI: метка подразделения на карте — в центре ядра (`formationCentre`).

### 25h-tools — решения

- Чистые части отчёта duel вынесены в `tools/duel-fmt.ts` (duel.ts запускает main() при импорте, тесты его не импортируют): `outcomeFor` (исход со своей стороны, для `--side enemy` won/lost меняются местами; и в шапке, и в `OUTCOME`), `enemyBuiltVisible` (под туманом «enemy built X» только если здание видно — тот же `seen`, что у ENEMY STRUCT), `triggerFiredText` (`T405 fired (overrode T133)`, печатается в EVENTS; чужие — только в selfplay), `depotsLine` (`DEPOTS(n): #210 depot 75,123 150/400 fuel 120 ap 30`, склады и аэродромы своей стороны, длина ограничена хвостом `+N more`), `unknownSpawnMessage` (предпроверка spawnUnit: нужен spawnId своей точки появления или fromId; перечисляет свои spawn id).
- FORMATIONS `@x,y` и метка подразделения на карте (`formationOverlay`) берут `formationCentre` из core; в UI запасной вариант — прежний `centroid`, если вернулось null.
- Тесты: `tests/phase25h-tools.test.ts`. В core ничего не менялось.

### 25h-formations — решения (`core/formations.ts`, `combat.ts` (1 место — точка контакта), `i18n/reasons.ts` (2 ключа); тест `tests/phase25h-formations.test.ts` (9, каждый падает без своего фикса); старые тесты не правились; контракты не менялись (только новые экспортируемые константы / `formationCentre`); TD байт-в-байт прежние; ИИ не менялся)
1. **Свои под огнём поддержки**: `clearPoint` — точка обстрела support держится в `rules.artillery.autoTargetClearance` от своих наземных (окопанные не считаются при `clearanceIgnoresDugIn`, как `combat.ownNear`): контакт, иначе сдвиг дальше от центра поддерживаемого (за стрелявшего) по 1 клетке до clearance + 2; не нашлось — пушки не стреляют, следуют позади, заметка `NOTE_SUPPORT_CLEAR` (`support point too close to own troops`). Только для пушек с `friendlyFire`. Разброс по-прежнему может задеть своих. `combat.applyDamage`: стрелявший неизвестен (погиб) — `noteContact` без точки (время контакта есть, `Formation.contact` прежний), а не позиция своего члена.
2. **Пушки поддержки не выходят вперёд**: общий `planGuns` (правило прикрытия 25f) для bombard и support; в support прикрытие = наземные боевые не-артиллерийские поддерживаемого + свои. `followPoint` берёт контакт только не старше `CONTACT_MEMORY`.
3. **Отставшие пушки**: в подразделении без своего прикрытия пушка дальше `coreRadius` от ядра (и ядро ближе к цели) едет к ядру (support — к ядру поддерживаемого); без прикрытия в 20 клетках — к точке в `BOMBARD_COVER` позади своего прикрывающего юнита, ближайшего к цели (если он ближе к цели), иначе стоит. `NOTE_BOMBARD_RANGE` — только если ни одна пушка не стреляет / не получает приказ.
4. **Пустые гаубицы**: пушка без снарядов для непрямого огня (`dryGun`) не получает bombard / support / follow; на give-up hold (system hold + `retreatReason`) — только огонь с места, без перемещений. Причина петли: переотданный bombard снимал give-up hold, sustain сразу запускал отступление к `chooseBase` (ближайшая база, без проверки досягаемости) → strand → ожидание → give-up → снова bombard. Теперь повтор делает сам sustain (`retryGiveUp` → `reachableBase`).
5. **Невидимая точка**: отказ `no spotter sees the target` (теперь `issue` возвращает причину) → `NOTE_NO_SPOTTER` (ключ уже был), держится между повторами; статус bombard / support с этой заметкой — `moving` (engaged от реального контакта остаётся).
6. **hold и самолёты**: задача hold переводит самолёт с ручным hold в system hold (`updateHold` уводит его на аэродром).
7. **Перевооружение на пустом аэродроме**: `rebaseRearming` — член подразделения (любая задача) в `rearming` на аэродроме без нужного (топливо ниже resumeFuelFraction / снаряды ниже resumeFraction — `airNeeds`), ничего не получавший `REARM_REBASE_WAIT` = 10 с (`rearmIdle`), летит (`retreating`, новый `rearmAtId`) на ближайший свой аэродром, где есть всё нужное, если долетает (`AIR_HOME_FUEL_MARGIN`). Пересекается с п. 10 (sustain) — там общее правило для всех самолётов; это — для подразделений, не мешает.
8. **Тяжёлые грузовики**: член `bulkOnly` → заметка `NOTE_BULK_TRUCKS` (`heavy trucks do not serve formations`), если другой заметки нет; снимается, когда их нет.
9. `export function formationCentre(state: GameState, f: Formation): Vec2 | null` — ядро (`centreOf`), чистая, только `state.entities`.

### 25h-air — решения (`core/logistics.ts`, `core/sustain.ts`, `types.ts` (1 необязательное поле `airStarvedSince`); тест `tests/phase25h-air.test.ts` (7; 6 падают без фикса); старые тесты не правились; TD байт-в-байт прежние; ИИ не менялся; топливо на бак не облегчалось)
- **Корни** (по сохранёнкам pt3): (1) стоковый запрос аэродрома — tier −1, ниже любой нужды юнита; при постоянном наземном спросе (а в поздней игре всегда есть urgent-танки) до него не доходила очередь; `high` поднимал только над обычными, не над urgent. (2) Связь refinery → airfield давала лишь предпочтительный источник, но сам запрос оставался последним. (3) O: тяжёлый грузовик поехал грузиться на базовый НПЗ за 180 клеток, пока связанный НПЗ рядом с аэродромом наполнился, — и всё это время `stockOpen` считал запрос покрытым (минуты без топлива). (4) `supplyBlockedSince` склада ставился в 'loading', но склад всегда «потребитель» — не снимался; при этом для стока голодающий override не применялся вовсе. (5) `chooseBase` для самолёта — ближайший аэродром без проверки запаса; на пустом самолёт с низким топливом ждал вечно.
- **Голодающий аэродром** (`starvedAirfield`, RTS): какой-то вид его долей (`requestShares`: топливо / боеприпасы его авиации) < `AIR_STARVE_FILL` = 0.25 × доля × stockTarget. Пока к нему никто не едет (`storeServed`), его запрос в `openNeeds` получает tier `URGENT_TIER` — ровно один грузовик за раз, остальное — обычным tier −1 (не инверсия: наземные urgent по-прежнему конкурируют по расстоянию). `airStarvedSince` (ведёт `trackStarved` каждый тик) — голодает ≥ `AIR_STARVE_WAIT` = 60 с → +1 к рангу приоритета (выше прочих urgent, как high). `supplyPriority high` + голод → сразу выше urgent-юнитов (ранг prio уже стоит перед tier внутри urgent). Голодающему аэродрому — и таймер опасности (`blockSupply`) с override через `SUPPLY_BLOCK_MAX` (в tryNeed / delivering), как у юнита; прочие склады — как раньше.
- **supplyBlockedSince**: доставка, дошедшая до склада (n > 0, RTS), снимает `supplyBlocked` / `supplyBlockedSince`.
- **Смена источника** (`switchSource`, RTS): пустой грузовик, едущий грузиться под стоковый запрос, раз в DISPATCH_INTERVAL пересчитывает источники (как tryNeed, сначала фидеры связи) и переключается, если новый лучше на `SOURCE_SWITCH_GAIN` = 20 клеток.
- **Авиация** (`airBase`, `airParking`, причина не hp): среди своих аэродромов, до которых долетает (`AIR_BASE_FUEL_MARGIN` = 1.1 × топливо на перелёт) и не дальше ближайшего + `AIR_BASE_DETOUR` = 80 — ближайший, где есть всё недостающее (`supplies`, 'order'), иначе где есть нужное по причине, иначе ближайший (как было). Расчёт триггера «топлива на дорогу домой» — по-прежнему по ближайшему. `updateRearming`: после `maxWait` без получения на аэродроме, который не даёт всего нужного, — перелёт на `airBase` (исключая текущий), если там лучше (всё / нужное по причине, чего нет здесь); иначе ждёт как раньше. Подразделения — ещё и свой `rebaseRearming` (25h-formations п. 7), не конфликтует.
- **Замер** (300 с с конечных сохранёнок, выкл → вкл): O — доставлено на аэродромы 852 → 1063, средний запас топлива аэродромов 140 → 308, юнитам 4373 → 4201; N — 290 → 494 (юнитам 4784 → 4427); P — 1795 → 1877 (аэродромы P осушают 12 самолётов, топливо сразу уходит в баки); Q — 962 → 1034; доля «сухих» наземных почти не изменилась (N 0.164 → 0.179, P 0.024 → 0.020). Q: аэродром 2866 вдоль дороги с видимыми угрозами грузовики по-прежнему не возят (`routeThreatened` даже при override) — самолёты теперь перелетают на заправленный 69.

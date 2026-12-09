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
    economy.ts      доход, исследования, команды build/sell/upgrade/spawn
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
    map-editor.ts   кисти террейна, спавны, структуры, зоны постройки
    defs-editor.ts  формы для юнитов/оружия/башен/... (генерируются по zod-схеме)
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
export function findPath(grid, defs, movement: Movement, from: Vec2, to: Vec2): Vec2[] | null;
//   road:   A* только по isRoad тайлам; старт/финиш притягиваются к ближайшему дорожному тайлу
//   ground: A* с весами groundCost, 8-связность без срезания углов
//   air:    [to]
//   Возвращает центры тайлов (x+0.5, y+0.5), последний = to. Кэш по (movement, from-tile, to-tile, grid.version).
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
export function applyDamage(ctx, target: Entity, amount: number, sourceSide: Side): void; // учитывает entrench, bounty, destroyed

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
  step(): GameEvent[];                 // один тик: commands → economy → waves → logistics → units → combat → projectiles → cleanup → outcome
  run(seconds: number): GameEvent[];   // для тестов
}
```

## Игровые правила (формулы)

- **Координаты**: тайлы, float; центр тайла (x+0.5, y+0.5). Угол 0° = +x, 90° = +y.
- **Дистанции**: здания — прямоугольник футпринта, башни и юниты — точка-центр; дальность/обнаружение меряются
  от края до края (ближайшие точки).
- **Сохранения**: всё состояние систем — в `GameState`/`Entity` (никаких module-level WeakMap/кэшей, влияющих на логику).
- **Обнаружение**: наблюдатель видит цель, если `dist <= detectionRange` и `target.stealth <= detectionAccuracy`.
  Цель может быть атакована оружием, только если её видит сам стрелок (общего зрения стороны пока нет).
- **Выбор цели** (на каждое оружие): видимые, в `[minRange, range]`, слой в `weaponTargets`.
  Приоритет: текущая цель, если валидна → иначе минимальный угол поворота турели, при равенстве — ближайшая.
- **Турель** поворачивается к цели со скоростью `turnRate`; стреляет, если `|разница| <= fireArc` и `cooldown <= 0`.
- **Боезапас**: при выстреле тратится `ammoPerShot` патронов первого доступного типа из `weaponAmmoTypes`
  (предпочитая тип с макс. `vsArmor[target.armorClass]`). Нет патронов → не стреляет, событие `outOfAmmo` (раз на опустошение).
  `infiniteAmmo` — не тратит, урон считается по первому типу из списка.
- **Попадание**: `hit = rng() < clamp(accuracy * (0.5 + 0.5*detectionAccuracy) - target.evasion, 0.05, 0.98)`.
  Промах — снаряд летит в точку со смещением 0.5–1.5 тайла.
- **Урон**: `ammo.damage * (ammo.vsArmor[armorClass] ?? 1) * damageMul`; entrenched — ×`entrenchedDamageTaken`.
  Сплэш: всем врагам в `splashRadius` (по тому же слою) с линейным спадом до 0 на краю.
  Hitscan (`projectileSpeed=0`) — мгновенно; иначе снаряд летит, урон в момент прилёта.
- **Движение**: юнит идёт к HQ противника по `findPath` своего типа движения. Если в радиусе
  оружия есть цель — `assault` останавливается и стреляет (air не останавливается, кружит/пролетает).
  `entrench` — при первом бое со структурой переходит в `entrenched` навсегда.
  `raider` — цели-приоритеты: грузовики, заводы, депо.
  Путь перестраивается при изменении `grid.version`.
- **Логистика**: завод производит `productionRate` патр/с типа `producing` в свой склад (`storage`), списывая `ammo.cost`
  с денег стороны. Держит `truckCount` грузовиков (`truckUnit`), погибшие пересоздаёт за `truckRebuildTime`.
  Свободный грузовик берёт башню/юнита своей стороны с `ammo < resupplyThreshold * ammoCapacity`
  (ближайшую, без уже назначенного грузовика), грузится на заводе (до `cargo`), едет своим типом движения
  (`road` — до ближайшей к цели дорожной точки; `air` — напрямую) и разгружается, если до цели ≤ 3 тайлов
  (`SUPPLY_RADIUS`); иначе цель считается недоступной для этого грузовика. Затем возвращается.
  Депо: грузовик может грузиться в ближайшем депо со складом вместо завода; заводы раз в N секунд
  отправляют излишки в депо тем же механизмом. Башни далеко от дорог снабжаются только авиацией — это фича.
  Детали: разгрузка 1.5 с; грузовик уезжает, только набрав ≥25% `cargo` (или всё свободное место цели);
  излишки завода (>75%) везутся в депо (<50%) с низшим приоритетом; к движущимся потребителям — перепрокладка раз в 1 с;
  грузовики проданного/уничтоженного завода — «сироты»: довозят что везут, грузятся в депо, домой не возвращаются.
  Тип патронов — те, что принимает оружие цели. Нет завода — нет подвоза: башни стреляют пока есть запас.
- **Экономика**: доход `income`/с, `bounty` за убийство, постройка/апгрейд/исследование/спавн стоят `cost`.
  Строить можно только в `buildZones` своей стороны. Продажа — `sellRefund`.
- **Победа/поражение**: HQ стороны уничтожен → она проиграла. Опционально победа, когда все волны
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

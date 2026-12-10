/** Phase 16b strings: terrain works, camouflage quality, per-building rally points, artillery rule notes. */
import type { DictSet } from './index';

export const UI16_DICT: DictSet = {
  en: {
    'terrain.camo.impossible': 'camouflage impossible here', 'terrain.camo.good': 'good camouflage (revealed at ×{mul} range)',
    'terrain.camo.normal': 'normal camouflage', 'terrain.camo.poor': 'poor camouflage (revealed at ×{mul} range)',
    'build.groupTerrain': 'Terrain works', 'build.terrainDrag': 'Drag to lay a line of tiles (Shift keeps the mode)',
    'build.terrainFrom': 'Only on: {list}', 'build.terrainWrongGround': 'Wrong terrain for this work', 'build.terrainTo': 'Becomes: {to}',
    'build.terrainLimit': 'Too many unstarted terrain plans',
    'hud.rallyBuilding': 'Rally point', 'hud.rallyBuildingTip': 'Units launched by this building go to this point (any point on the map). Right click with the building selected also sets it.',
    'hud.rallyBuildingPick': 'Click the point on the map (Esc / RMB cancel)', 'hud.rallyBuildingMove': 'Move rally point', 'hud.rallyBuildingClear': 'Clear',
    'hud.rallyBuildingSet': 'Rally: {x}, {y}', 'hud.rallyBuildingNone': 'no rally point (units march off / to the side rally)',
    'art.ffDugIn': 'Friendly fire: own dug-in units and structures take only {pct}% damage.',
    'art.clearance': 'Automatic targeting skips targets with an own unit / structure within {r} tiles (Bombard ignores this).',
  },
  ru: {
    'terrain.camo.impossible': 'маскировка здесь невозможна', 'terrain.camo.good': 'хорошая маскировка (раскрытие на ×{mul} дальности)',
    'terrain.camo.normal': 'обычная маскировка', 'terrain.camo.poor': 'плохая маскировка (раскрытие на ×{mul} дальности)',
    'build.groupTerrain': 'Местность', 'build.terrainDrag': 'Протяните мышь, чтобы проложить линию клеток (Shift — остаться в режиме)',
    'build.terrainFrom': 'Только на: {list}', 'build.terrainWrongGround': 'Неподходящая местность для этих работ', 'build.terrainTo': 'Станет: {to}',
    'build.terrainLimit': 'Слишком много неначатых работ по местности',
    'hud.rallyBuilding': 'Точка сбора', 'hud.rallyBuildingTip': 'Юниты, выпущенные этим зданием, идут в эту точку (любую на карте). Правый клик при выбранном здании тоже задаёт её.',
    'hud.rallyBuildingPick': 'Кликните точку на карте (Esc / ПКМ — отмена)', 'hud.rallyBuildingMove': 'Сменить точку сбора', 'hud.rallyBuildingClear': 'Сбросить',
    'hud.rallyBuildingSet': 'Сбор: {x}, {y}', 'hud.rallyBuildingNone': 'точки сбора нет (юниты уходят / идут в общую точку)',
    'art.ffDugIn': 'Огонь по своим: свои окопанные юниты и постройки получают лишь {pct}% урона.',
    'art.clearance': 'Автоцель пропускает цели, рядом с которыми (до {r} кл.) есть свой юнит / постройка (приказ «Обстрел» это игнорирует).',
  },
  uk: {
    'terrain.camo.impossible': 'маскування тут неможливе', 'terrain.camo.good': 'гарне маскування (виявлення на ×{mul} дальності)',
    'terrain.camo.normal': 'звичайне маскування', 'terrain.camo.poor': 'погане маскування (виявлення на ×{mul} дальності)',
    'build.groupTerrain': 'Місцевість', 'build.terrainDrag': 'Протягніть мишу, щоб прокласти лінію клітинок (Shift — лишитися в режимі)',
    'build.terrainFrom': 'Лише на: {list}', 'build.terrainWrongGround': 'Непідходяща місцевість для цих робіт', 'build.terrainTo': 'Стане: {to}',
    'build.terrainLimit': 'Забагато непочатих робіт з місцевості',
    'hud.rallyBuilding': 'Точка збору', 'hud.rallyBuildingTip': 'Юніти, випущені цією будівлею, йдуть у цю точку (будь-яку на карті). Правий клік при вибраній будівлі теж задає її.',
    'hud.rallyBuildingPick': 'Клікніть точку на карті (Esc / ПКМ — скасувати)', 'hud.rallyBuildingMove': 'Змінити точку збору', 'hud.rallyBuildingClear': 'Скинути',
    'hud.rallyBuildingSet': 'Збір: {x}, {y}', 'hud.rallyBuildingNone': 'точки збору немає (юніти йдуть геть / у спільну точку)',
    'art.ffDugIn': 'Вогонь по своїх: свої окопані юніти та споруди отримують лише {pct}% шкоди.',
    'art.clearance': 'Автоціль пропускає цілі, поруч із якими (до {r} кл.) є свій юніт / споруда (наказ «Обстріл» це ігнорує).',
  },
};

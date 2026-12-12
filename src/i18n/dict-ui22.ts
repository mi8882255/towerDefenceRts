/** Phase 22b strings: under-attack alerts, depot / airfield stock types, "refuelling, then: order". */
import type { DictSet } from './index';

export const UI22_DICT: DictSet = {
  en: {
    'atk22.hq': 'HQ under attack!', 'atk22.other': '{name} under attack', 'atk22.more': '{name} under attack (+{n} more)',
    'atk22.badge': 'Under attack: {name}', 'atk22.badgeHq': 'HQ under attack!', 'atk22.tip': 'Click to jump the camera to the attack',
    'stk22.title': 'Stored types', 'stk22.auto': 'Auto', 'stk22.autoTip': 'The game picks what to keep (by demand)',
    'stk22.tip': 'Keep only the chosen ammo types (fuel included); none chosen = automatic',
    'stk22.cur': 'Keeping: {list}', 'stk22.curAuto': 'Keeping: automatic', 'stk22.stored': 'Stored', 'stk22.none': 'Nothing to choose yet',
    'rearm22.then': 'then: {order}', 'rearm22.move': 'move to {at}', 'rearm22.attackMove': 'attack-move to {at}',
    'rearm22.attack': 'attack {name}', 'rearm22.bombard': 'bombard {at}', 'rearm22.watch': 'watch {at}',
  },
  ru: {
    'atk22.hq': 'Штаб под атакой!', 'atk22.other': '{name} под атакой', 'atk22.more': '{name} под атакой (+{n})',
    'atk22.badge': 'Под атакой: {name}', 'atk22.badgeHq': 'Штаб под атакой!', 'atk22.tip': 'Клик: камера к месту атаки',
    'stk22.title': 'Хранимые типы', 'stk22.auto': 'Авто', 'stk22.autoTip': 'Игра сама выбирает, что хранить (по спросу)',
    'stk22.tip': 'Хранить только выбранные типы боеприпасов (включая топливо); ничего не выбрано = автоматически',
    'stk22.cur': 'Хранит: {list}', 'stk22.curAuto': 'Хранит: автоматически', 'stk22.stored': 'На складе', 'stk22.none': 'Пока нечего выбирать',
    'rearm22.then': 'затем: {order}', 'rearm22.move': 'движение в {at}', 'rearm22.attackMove': 'атака-движение в {at}',
    'rearm22.attack': 'атака {name}', 'rearm22.bombard': 'обстрел {at}', 'rearm22.watch': 'наблюдение {at}',
  },
  uk: {
    'atk22.hq': 'Штаб під атакою!', 'atk22.other': '{name} під атакою', 'atk22.more': '{name} під атакою (+{n})',
    'atk22.badge': 'Під атакою: {name}', 'atk22.badgeHq': 'Штаб під атакою!', 'atk22.tip': 'Клік: камера до місця атаки',
    'stk22.title': 'Типи на складі', 'stk22.auto': 'Авто', 'stk22.autoTip': 'Гра сама обирає, що зберігати (за попитом)',
    'stk22.tip': 'Зберігати лише обрані типи боєприпасів (включно з пальним); нічого не обрано = автоматично',
    'stk22.cur': 'Зберігає: {list}', 'stk22.curAuto': 'Зберігає: автоматично', 'stk22.stored': 'На складі', 'stk22.none': 'Поки нічого обирати',
    'rearm22.then': 'потім: {order}', 'rearm22.move': 'рух до {at}', 'rearm22.attackMove': 'атака-рух до {at}',
    'rearm22.attack': 'атака {name}', 'rearm22.bombard': 'обстріл {at}', 'rearm22.watch': 'спостереження {at}',
  },
};

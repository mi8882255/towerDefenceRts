/** Phase 9c strings: multi-selection, unit orders, ambush triggers, guards, repair / income, deposits. */
import type { DictSet } from './index';

export const ORDERS_DICT: DictSet = {
  en: {
    'sel.units': 'Units selected: {n}', 'sel.only': 'Select only these', 'sel.more': '…and {n} more',
    'sel.clear': 'Clear selection (Esc)',

    'ord.title': 'Orders', 'ord.speed': 'Speed', 'ord.speedMax': 'Max', 'ord.speedMaxTip': 'Full speed (removes the limit)',
    'ord.speedMatch': 'Match slowest', 'ord.speedMatchTip': 'Everyone moves at the speed of the slowest unit ({v} tiles/s)',
    'ord.speedSliderTip': 'Speed limit, tiles/s (up to the slowest unit’s maximum, {v})', 'ord.speedSet': 'Set',
    'ord.entrench': 'Entrench', 'ord.entrenchTip': 'Click a spot (up to {r} tiles from each unit): they dig in there and stay until Resume. Damage taken ×{k}',
    'ord.ambush': 'Ambush…', 'ord.ambushTip': 'Dig in and hold fire until the trigger enemies come into range; then the whole group opens fire',
    'ord.noEntrench': 'Needs the “entrench” ability', 'ord.grantedBy': 'research: {list}', 'ord.airCannot': 'aircraft cannot dig in',
    'ord.someCannot': '{n} of {m} can dig in; the rest ignore it',
    'ord.guard': 'Guard', 'ord.guardTip': 'Click an own structure: the units stay next to it, fight what it sees and repair it',
    'ord.guardOff': 'Guards are disabled in this world',
    'ord.resume': 'Resume', 'ord.resumeTip': 'Cancel entrench / ambush / guard (the speed limit stays)',
    'ord.pickSpot': 'Click a spot on the map (Esc / RMB cancel)', 'ord.pickGuard': 'Click an own structure (Esc / RMB cancel)',
    'ord.cancel': 'Cancel', 'ord.notStructure': 'Pick an own completed structure',

    'amb.title': 'Ambush trigger', 'amb.armor': 'Armor classes', 'amb.units': 'Specific units', 'amb.minCount': 'At least',
    'amb.anyHint': 'Nothing checked = any enemy unit', 'amb.place': 'Pick the spot',
    'amb.camo': 'Camouflage: {n} of {m} hide while dug in', 'amb.noCamo': 'No camouflage: the units stay visible while waiting',
    'amb.camoResearch': 'camouflage by research: {list}',

    'ost.order': 'Order', 'ost.entrenchMoving': 'going to dig in', 'ost.digging': 'digging in… {s}s', 'ost.dug': 'dug in',
    'ost.ambushMoving': 'ambush: moving to the spot', 'ost.ambushDigging': 'ambush: digging in… {s}s',
    'ost.ambushWaiting': 'ambush: waiting', 'ost.ambushSprung': 'ambush: sprung!',
    'ost.camouflaged': 'camouflaged', 'ost.revealed': 'revealed', 'ost.guarding': 'guarding {name}', 'ost.speed': 'speed ≤ {v}',
    'ost.trigger': 'Trigger', 'ost.triggerAny': 'any enemy', 'ost.triggerMin': 'at least {n}',

    'str.guards': 'Guards', 'str.guardsVal': '{n} / {max}', 'str.requestGuard': 'Request guard',
    'str.requestTip': 'Buy a {name} that goes to guard this structure', 'str.guardsFull': 'Guard limit reached',
    'str.notCompleted': 'Available once completed', 'str.noGuards': 'none yet',
    'str.income': 'Income', 'str.incomeVal': '+{v}$/s', 'str.incomeIdle': 'starts when completed',
    'str.repair': 'Repair', 'str.repairing': 'repairing', 'str.repairWait': 'starts in {s}s (recently damaged)',
    'str.repairNoMoney': 'paused: not enough money',

    'fac.auto': 'Auto', 'fac.autoTip': 'Automatic: makes every type in turn, by what your units and towers need',
    'fac.pinTip': 'Make only {name}', 'fac.current': 'now: {mode}',

    'build.needsDeposit': 'Must be placed on a resource deposit',

    'ev.ambushSprung': 'Ambush!', 'ev.repairNoMoney': 'Repairs paused: not enough money.',

    'help.abilities': 'Abilities', 'help.ability.entrench': 'dig in on order', 'help.ability.camouflage': 'camouflage while dug in', 'help.ability.repair': 'repairs a guarded structure',
    'help.abilityInnate': 'innate', 'help.abilityResearch': 'research: {list}', 'help.fuelPerShot': 'Fuel per shot',
    'help.income': 'Income', 'help.needsResource': 'Placement', 'help.needsResourceVal': 'only on a resource deposit',
    'help.guards': 'Guards', 'help.guardsVal': 'up to {n}, requested from the structure', 'help.canGuard': 'Can guard structures',
    'kind.extractor': 'extractor',
  },
  ru: {
    'sel.units': 'Выбрано юнитов: {n}', 'sel.only': 'Оставить только этих', 'sel.more': '…и ещё {n}',
    'sel.clear': 'Снять выделение (Esc)',

    'ord.title': 'Приказы', 'ord.speed': 'Скорость', 'ord.speedMax': 'Макс.', 'ord.speedMaxTip': 'Полная скорость (снять ограничение)',
    'ord.speedMatch': 'Как у медленного', 'ord.speedMatchTip': 'Все идут со скоростью самого медленного ({v} кл./с)',
    'ord.speedSliderTip': 'Ограничение скорости, кл./с (до максимума самого медленного, {v})', 'ord.speedSet': 'Задать',
    'ord.entrench': 'Окопаться', 'ord.entrenchTip': 'Кликните точку (не дальше {r} кл. от каждого юнита): юниты окопаются там и стоят до отмены. Получаемый урон ×{k}',
    'ord.ambush': 'Засада…', 'ord.ambushTip': 'Окопаться и не стрелять, пока в зону огня не войдут враги из триггера; потом вся группа открывает огонь',
    'ord.noEntrench': 'Нужна способность «окапываться»', 'ord.grantedBy': 'исследование: {list}', 'ord.airCannot': 'авиация не окапывается',
    'ord.someCannot': 'Окопаться могут {n} из {m}; остальные приказ пропустят',
    'ord.guard': 'Охранять', 'ord.guardTip': 'Кликните свою постройку: юниты встанут рядом, будут бить то, что она видит, и чинить её',
    'ord.guardOff': 'Охрана в этом мире выключена',
    'ord.resume': 'Отмена приказа', 'ord.resumeTip': 'Снять окапывание / засаду / охрану (ограничение скорости остаётся)',
    'ord.pickSpot': 'Кликните точку на карте (Esc / ПКМ — отмена)', 'ord.pickGuard': 'Кликните свою постройку (Esc / ПКМ — отмена)',
    'ord.cancel': 'Отмена', 'ord.notStructure': 'Выберите свою достроенную постройку',

    'amb.title': 'Триггер засады', 'amb.armor': 'Классы брони', 'amb.units': 'Конкретные юниты', 'amb.minCount': 'Не меньше',
    'amb.anyHint': 'Ничего не отмечено — любой вражеский юнит', 'amb.place': 'Выбрать точку',
    'amb.camo': 'Маскировка: прячутся в окопе {n} из {m}', 'amb.noCamo': 'Без маскировки: юниты видны, пока ждут',
    'amb.camoResearch': 'маскировка исследованием: {list}',

    'ost.order': 'Приказ', 'ost.entrenchMoving': 'идёт окапываться', 'ost.digging': 'окапывается… {s} с', 'ost.dug': 'окопан',
    'ost.ambushMoving': 'засада: идёт на точку', 'ost.ambushDigging': 'засада: окапывается… {s} с',
    'ost.ambushWaiting': 'засада: ждёт', 'ost.ambushSprung': 'засада сработала!',
    'ost.camouflaged': 'замаскирован', 'ost.revealed': 'раскрыт', 'ost.guarding': 'охраняет: {name}', 'ost.speed': 'скорость ≤ {v}',
    'ost.trigger': 'Триггер', 'ost.triggerAny': 'любой враг', 'ost.triggerMin': 'не меньше {n}',

    'str.guards': 'Охрана', 'str.guardsVal': '{n} / {max}', 'str.requestGuard': 'Запросить охрану',
    'str.requestTip': 'Купить: {name} — пойдёт охранять эту постройку', 'str.guardsFull': 'Лимит охраны достигнут',
    'str.notCompleted': 'Доступно после достройки', 'str.noGuards': 'пока нет',
    'str.income': 'Доход', 'str.incomeVal': '+{v}$/с', 'str.incomeIdle': 'после достройки',
    'str.repair': 'Ремонт', 'str.repairing': 'чинится', 'str.repairWait': 'через {s} с (недавно повреждено)',
    'str.repairNoMoney': 'пауза: не хватает денег',

    'fac.auto': 'Авто', 'fac.autoTip': 'Автоматически: выпускает все типы по очереди — чего больше не хватает своим',
    'fac.pinTip': 'Выпускать только: {name}', 'fac.current': 'сейчас: {mode}',

    'build.needsDeposit': 'Строится только на месторождении',

    'ev.ambushSprung': 'Засада!', 'ev.repairNoMoney': 'Ремонт на паузе: не хватает денег.',

    'help.abilities': 'Способности', 'help.ability.entrench': 'окапывается по приказу', 'help.ability.camouflage': 'маскировка в окопе', 'help.ability.repair': 'чинит охраняемое здание',
    'help.abilityInnate': 'изначально', 'help.abilityResearch': 'исследование: {list}', 'help.fuelPerShot': 'Топливо на выстрел',
    'help.income': 'Доход', 'help.needsResource': 'Размещение', 'help.needsResourceVal': 'только на месторождении',
    'help.guards': 'Охрана', 'help.guardsVal': 'до {n}, запрашивается у постройки', 'help.canGuard': 'Может охранять постройки',
    'kind.extractor': 'добывающее',
  },
  uk: {
    'sel.units': 'Вибрано юнітів: {n}', 'sel.only': 'Залишити лише цих', 'sel.more': '…і ще {n}',
    'sel.clear': 'Зняти виділення (Esc)',

    'ord.title': 'Накази', 'ord.speed': 'Швидкість', 'ord.speedMax': 'Макс.', 'ord.speedMaxTip': 'Повна швидкість (зняти обмеження)',
    'ord.speedMatch': 'Як у повільного', 'ord.speedMatchTip': 'Усі йдуть зі швидкістю найповільнішого ({v} кл./с)',
    'ord.speedSliderTip': 'Обмеження швидкості, кл./с (до максимуму найповільнішого, {v})', 'ord.speedSet': 'Задати',
    'ord.entrench': 'Окопатися', 'ord.entrenchTip': 'Клацніть точку (не далі {r} кл. від кожного юніта): юніти окопаються там і стоять до скасування. Отримувана шкода ×{k}',
    'ord.ambush': 'Засідка…', 'ord.ambushTip': 'Окопатися й не стріляти, доки в зону вогню не ввійдуть вороги з тригера; потім уся група відкриває вогонь',
    'ord.noEntrench': 'Потрібна здатність «окопуватися»', 'ord.grantedBy': 'дослідження: {list}', 'ord.airCannot': 'авіація не окопується',
    'ord.someCannot': 'Окопатися можуть {n} з {m}; решта наказ пропустить',
    'ord.guard': 'Охороняти', 'ord.guardTip': 'Клацніть свою споруду: юніти стануть поруч, битимуть те, що вона бачить, і лагодитимуть її',
    'ord.guardOff': 'Охорону в цьому світі вимкнено',
    'ord.resume': 'Скасувати наказ', 'ord.resumeTip': 'Зняти окопування / засідку / охорону (обмеження швидкості лишається)',
    'ord.pickSpot': 'Клацніть точку на мапі (Esc / ПКМ — скасувати)', 'ord.pickGuard': 'Клацніть свою споруду (Esc / ПКМ — скасувати)',
    'ord.cancel': 'Скасувати', 'ord.notStructure': 'Виберіть свою добудовану споруду',

    'amb.title': 'Тригер засідки', 'amb.armor': 'Класи броні', 'amb.units': 'Конкретні юніти', 'amb.minCount': 'Не менше',
    'amb.anyHint': 'Нічого не позначено — будь-який ворожий юніт', 'amb.place': 'Вибрати точку',
    'amb.camo': 'Маскування: ховаються в окопі {n} з {m}', 'amb.noCamo': 'Без маскування: юніти видимі, поки чекають',
    'amb.camoResearch': 'маскування дослідженням: {list}',

    'ost.order': 'Наказ', 'ost.entrenchMoving': 'йде окопуватися', 'ost.digging': 'окопується… {s} с', 'ost.dug': 'окопаний',
    'ost.ambushMoving': 'засідка: йде на точку', 'ost.ambushDigging': 'засідка: окопується… {s} с',
    'ost.ambushWaiting': 'засідка: чекає', 'ost.ambushSprung': 'засідка спрацювала!',
    'ost.camouflaged': 'замаскований', 'ost.revealed': 'розкритий', 'ost.guarding': 'охороняє: {name}', 'ost.speed': 'швидкість ≤ {v}',
    'ost.trigger': 'Тригер', 'ost.triggerAny': 'будь-який ворог', 'ost.triggerMin': 'не менше {n}',

    'str.guards': 'Охорона', 'str.guardsVal': '{n} / {max}', 'str.requestGuard': 'Запросити охорону',
    'str.requestTip': 'Купити: {name} — піде охороняти цю споруду', 'str.guardsFull': 'Ліміт охорони досягнуто',
    'str.notCompleted': 'Доступно після добудови', 'str.noGuards': 'поки немає',
    'str.income': 'Дохід', 'str.incomeVal': '+{v}$/с', 'str.incomeIdle': 'після добудови',
    'str.repair': 'Ремонт', 'str.repairing': 'лагодиться', 'str.repairWait': 'через {s} с (нещодавно пошкоджено)',
    'str.repairNoMoney': 'пауза: бракує грошей',

    'fac.auto': 'Авто', 'fac.autoTip': 'Автоматично: випускає всі типи по черзі — чого найбільше бракує своїм',
    'fac.pinTip': 'Випускати лише: {name}', 'fac.current': 'зараз: {mode}',

    'build.needsDeposit': 'Будується лише на родовищі',

    'ev.ambushSprung': 'Засідка!', 'ev.repairNoMoney': 'Ремонт на паузі: бракує грошей.',

    'help.abilities': 'Здатності', 'help.ability.entrench': 'окопується за наказом', 'help.ability.camouflage': 'маскування в окопі', 'help.ability.repair': 'ремонтує охоронювану споруду',
    'help.abilityInnate': 'від початку', 'help.abilityResearch': 'дослідження: {list}', 'help.fuelPerShot': 'Пальне на постріл',
    'help.income': 'Дохід', 'help.needsResource': 'Розміщення', 'help.needsResourceVal': 'лише на родовищі',
    'help.guards': 'Охорона', 'help.guardsVal': 'до {n}, запитується у споруди', 'help.canGuard': 'Може охороняти споруди',
    'kind.extractor': 'видобувна',
  },
};

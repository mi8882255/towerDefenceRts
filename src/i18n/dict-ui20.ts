/** Phase 20b strings: transport (board / disembark, passenger list, badges, events). */
import type { DictSet } from './index';

export const UI20_DICT: DictSet = {
  en: {
    'tr20.title': 'Transport', 'tr20.aboard': 'Aboard {n}/{cap}', 'tr20.walking': '{n} on the way',
    'tr20.empty': 'Nobody aboard', 'tr20.disembark': 'Disembark (U)', 'tr20.disembarkTip': 'Everybody gets off next to the vehicle (hotkey U)',
    'tr20.manual': 'Loaded: out of logistics, manual control (move / hold only)',
    'tr20.board': 'Board nearest', 'tr20.boardTip': 'Selected infantry walk to the nearest own transport with a free seat',
    'tr20.hint': 'Board ({n}/{cap})', 'tr20.hintFull': 'Transport full ({n}/{cap})',
    'tr20.noTransport': 'No own transport with a free seat',
    'ev.embarked': '{name} boarded {transport}', 'ev.disembarked': '{n} unit(s) got off {transport}',
    'ev.passengersLost': '{name} lost with its transport',
  },
  ru: {
    'tr20.title': 'Транспорт', 'tr20.aboard': 'В кузове {n}/{cap}', 'tr20.walking': '{n} идут к машине',
    'tr20.empty': 'Внутри никого', 'tr20.disembark': 'Высадить (U)', 'tr20.disembarkTip': 'Все выходят рядом с машиной (горячая клавиша U)',
    'tr20.manual': 'Загружен: вне логистики, ручное управление (только движение / удержание)',
    'tr20.board': 'К ближайшему транспорту', 'tr20.boardTip': 'Выбранная пехота идёт к ближайшему своему транспорту со свободным местом',
    'tr20.hint': 'Посадка ({n}/{cap})', 'tr20.hintFull': 'Транспорт полон ({n}/{cap})',
    'tr20.noTransport': 'Нет своего транспорта со свободным местом',
    'ev.embarked': '{name} сел в {transport}', 'ev.disembarked': 'Высадились {n} из {transport}',
    'ev.passengersLost': '{name} погиб вместе с транспортом',
  },
  uk: {
    'tr20.title': 'Транспорт', 'tr20.aboard': 'У кузові {n}/{cap}', 'tr20.walking': '{n} йдуть до машини',
    'tr20.empty': 'Усередині нікого', 'tr20.disembark': 'Висадити (U)', 'tr20.disembarkTip': 'Усі виходять поруч із машиною (гаряча клавіша U)',
    'tr20.manual': 'Завантажений: поза логістикою, ручне керування (лише рух / утримання)',
    'tr20.board': 'До найближчого транспорту', 'tr20.boardTip': 'Вибрана піхота йде до найближчого свого транспорту з вільним місцем',
    'tr20.hint': 'Посадка ({n}/{cap})', 'tr20.hintFull': 'Транспорт повний ({n}/{cap})',
    'tr20.noTransport': 'Немає свого транспорту з вільним місцем',
    'ev.embarked': '{name} сів у {transport}', 'ev.disembarked': 'Висадилися {n} з {transport}',
    'ev.passengersLost': '{name} загинув разом із транспортом',
  },
};

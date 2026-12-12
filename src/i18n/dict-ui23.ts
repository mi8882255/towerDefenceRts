/** Phase 23b strings: attached trucks, storage supply links, supply priority, heavy truck. */
import type { DictSet } from './index';

export const UI23_DICT: DictSet = {
  en: {
    'att23.btn': 'Attach trucks to units', 'att23.tip': 'Selected trucks follow the selected units and serve them first',
    'att23.detach': 'Detach', 'att23.detachTip': 'Return the selected attached trucks to the common pool',
    'att23.truck': 'Attached to {n} units', 'att23.group': 'Supply: {n} trucks',
    'lnk23.btn': 'Feed another storage', 'lnk23.pick': 'Click a depot or airfield…', 'lnk23.tip': 'Trucks shuttle from this storage to the one you click',
    'lnk23.unlink': 'Unlink', 'lnk23.unlinkTip': 'Stop feeding the other storage',
    'lnk23.feeds': 'Feeds {name} #{id}', 'lnk23.fedBy': 'Fed by {list}', 'lnk23.hint': 'Click a depot / airfield to feed (Esc cancels)',
    'pri23.title': 'Supply priority', 'pri23.tip': 'Who trucks serve first (urgent needs still go first)',
    'pri23.low': 'Low', 'pri23.normal': 'Normal', 'pri23.high': 'High', 'pri23.mixed': 'Mixed',
    'hv23.tip': 'Heavy truck: big cargo ({cargo}), roads only, storage to storage only',
  },
  ru: {
    'att23.btn': 'Придать грузовики юнитам', 'att23.tip': 'Выбранные грузовики следуют за выбранными юнитами и обслуживают их в первую очередь',
    'att23.detach': 'Открепить', 'att23.detachTip': 'Вернуть выбранные приданные грузовики в общий пул',
    'att23.truck': 'Придан {n} юнитам', 'att23.group': 'Снабжение: грузовиков {n}',
    'lnk23.btn': 'Питать другой склад', 'lnk23.pick': 'Клик по складу или аэродрому…', 'lnk23.tip': 'Грузовики челночат от этого склада к выбранному',
    'lnk23.unlink': 'Разорвать связь', 'lnk23.unlinkTip': 'Больше не питать другой склад',
    'lnk23.feeds': 'Питает {name} #{id}', 'lnk23.fedBy': 'Питают его: {list}', 'lnk23.hint': 'Клик по складу / аэродрому для питания (Esc — отмена)',
    'pri23.title': 'Приоритет снабжения', 'pri23.tip': 'Кого грузовики обслуживают первым (срочные нужды всё равно впереди)',
    'pri23.low': 'Низкий', 'pri23.normal': 'Обычный', 'pri23.high': 'Высокий', 'pri23.mixed': 'Разный',
    'hv23.tip': 'Тяжёлый грузовик: большой груз ({cargo}), только дороги, только склад ↔ склад',
  },
  uk: {
    'att23.btn': 'Придати вантажівки юнітам', 'att23.tip': 'Обрані вантажівки їдуть за обраними юнітами й обслуговують їх у першу чергу',
    'att23.detach': 'Відкріпити', 'att23.detachTip': 'Повернути обрані придані вантажівки до спільного пулу',
    'att23.truck': 'Придана {n} юнітам', 'att23.group': 'Постачання: вантажівок {n}',
    'lnk23.btn': 'Живити інший склад', 'lnk23.pick': 'Клік по складу чи аеродрому…', 'lnk23.tip': 'Вантажівки курсують від цього складу до обраного',
    'lnk23.unlink': 'Розірвати зв’язок', 'lnk23.unlinkTip': 'Більше не живити інший склад',
    'lnk23.feeds': 'Живить {name} #{id}', 'lnk23.fedBy': 'Живлять його: {list}', 'lnk23.hint': 'Клік по складу / аеродрому для живлення (Esc — скасувати)',
    'pri23.title': 'Пріоритет постачання', 'pri23.tip': 'Кого вантажівки обслуговують першим (термінові потреби все одно попереду)',
    'pri23.low': 'Низький', 'pri23.normal': 'Звичайний', 'pri23.high': 'Високий', 'pri23.mixed': 'Різний',
    'hv23.tip': 'Важка вантажівка: великий вантаж ({cargo}), лише дороги, лише склад ↔ склад',
  },
};

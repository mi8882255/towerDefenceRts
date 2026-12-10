/** Phase 14d strings: construction plans, depot stock, trucks bought at a factory, construction-started event. */
import type { DictSet } from './index';

export const UI14_DICT: DictSet = {
  en: {
    'plan.tag': 'plan', 'plan.badge': 'PLAN', 'plan.tip': 'Not started yet: no hp, invisible to the enemy, units walk through. Paid in full, cancelling refunds everything.',
    'plan.waitsFor': 'Waiting for:', 'plan.starting': 'conditions met: starts now',
    'plan.waitBuilder': 'a builder', 'plan.waitMaterials': 'materials', 'plan.waitUnits': 'clear the footprint (units on it)',
    'plan.cancel': 'Cancel plan (full refund {n}$)',
    'plan.count': 'plans {n}/{max}', 'plan.countTip': 'Construction plans not started yet / limit. Over the limit a new build is refused (Shift = queue).',
    'plan.ghostOverlap': 'overlaps your own plan', 'plan.ghostLimit': 'too many plans',
    'depot.title': 'Depot stock', 'depot.requesting': 'requesting a delivery', 'depot.requestingTip': 'Some used type is below 60% of its share: trucks are asked to bring it',
    'depot.noUse': 'Nothing is used nearby: the depot orders nothing', 'depot.unused': 'not used nearby', 'depot.unusedTip': 'No unit / tower within ~12 tiles uses it, the depot does not order it',
    'depot.reqTag': 'requesting', 'depot.filled': 'filled', 'depot.usedNearby': 'used nearby', 'depot.shareTip': 'Share of the storage for this type: {share}',
    'truck.title': 'Supply trucks {n}/{max}', 'truck.buyTip': 'Buy a truck: it appears at this factory',
    'ev.constructionStarted': 'Construction started: {name}',
  },
  ru: {
    'plan.tag': 'план', 'plan.badge': 'ПЛАН', 'plan.tip': 'Ещё не начато: нет hp, враг не видит, юниты проходят насквозь. Оплачено полностью, отмена вернёт всё.',
    'plan.waitsFor': 'Ждёт:', 'plan.starting': 'условия выполнены: начнётся сейчас',
    'plan.waitBuilder': 'строителя', 'plan.waitMaterials': 'материалы', 'plan.waitUnits': 'освободить место (юниты на площадке)',
    'plan.cancel': 'Отменить план (полный возврат {n}$)',
    'plan.count': 'планов {n}/{max}', 'plan.countTip': 'Не начатые планы стройки / лимит. Сверх лимита новая постройка отклоняется (Shift = в очередь).',
    'plan.ghostOverlap': 'пересекается с вашим планом', 'plan.ghostLimit': 'слишком много планов',
    'depot.title': 'Запас склада', 'depot.requesting': 'заказывает подвоз', 'depot.requestingTip': 'Какой-то используемый тип ниже 60% своей доли: грузовики должны привезти',
    'depot.noUse': 'Рядом ничего не используется: склад ничего не заказывает', 'depot.unused': 'рядом не нужен', 'depot.unusedTip': 'В ~12 клетках нет юнита / башни, которым это нужно, склад не заказывает',
    'depot.reqTag': 'заказ', 'depot.filled': 'заполнен', 'depot.usedNearby': 'нужен рядом', 'depot.shareTip': 'Доля хранилища под этот тип: {share}',
    'truck.title': 'Грузовики снабжения {n}/{max}', 'truck.buyTip': 'Купить грузовик: появится у этого завода',
    'ev.constructionStarted': 'Стройка началась: {name}',
  },
  uk: {
    'plan.tag': 'план', 'plan.badge': 'ПЛАН', 'plan.tip': 'Ще не розпочато: немає hp, ворог не бачить, юніти проходять крізь. Оплачено повністю, скасування поверне все.',
    'plan.waitsFor': 'Чекає:', 'plan.starting': 'умови виконано: почнеться зараз',
    'plan.waitBuilder': 'будівельника', 'plan.waitMaterials': 'матеріали', 'plan.waitUnits': 'звільнити місце (юніти на майданчику)',
    'plan.cancel': 'Скасувати план (повне повернення {n}$)',
    'plan.count': 'планів {n}/{max}', 'plan.countTip': 'Нерозпочаті плани будівництва / ліміт. Понад ліміт нова споруда відхиляється (Shift = в чергу).',
    'plan.ghostOverlap': 'перетинається з вашим планом', 'plan.ghostLimit': 'забагато планів',
    'depot.title': 'Запас складу', 'depot.requesting': 'замовляє підвіз', 'depot.requestingTip': 'Якийсь потрібний тип нижче 60% своєї частки: вантажівки мають привезти',
    'depot.noUse': 'Поруч нічого не використовується: склад нічого не замовляє', 'depot.unused': 'поруч не потрібен', 'depot.unusedTip': 'У ~12 клітинках немає юніта / вежі, яким це потрібно, склад не замовляє',
    'depot.reqTag': 'замовлення', 'depot.filled': 'заповнено', 'depot.usedNearby': 'потрібен поруч', 'depot.shareTip': 'Частка сховища під цей тип: {share}',
    'truck.title': 'Вантажівки постачання {n}/{max}', 'truck.buyTip': 'Купити вантажівку: з’явиться біля цього заводу',
    'ev.constructionStarted': 'Будівництво розпочато: {name}',
  },
};

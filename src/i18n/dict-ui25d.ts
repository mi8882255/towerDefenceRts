/** Phase 25d strings: "plan from text" in the formations panel. */
import type { DictSet } from './index';

export const UI25D_DICT: DictSet = {
  en: {
    'fm25d.title': 'Plan from text', 'fm25d.tip': 'Describe the order in words; the language model from Settings (same endpoint as the LLM AI) turns it into a plan you can check and apply',
    'fm25d.placeholder': 'e.g. make Alpha of 6 tanks and 3 trucks, go to the north ford avoiding contact, then dig in; artillery moves up when Alpha arrives',
    'fm25d.go': 'Make plan', 'fm25d.busy': 'Thinking', 'fm25d.preview': 'Proposed plan', 'fm25d.apply': 'Apply selected', 'fm25d.discard': 'Discard',
    'fm25d.dropped': 'Rejected by the checker:', 'fm25d.notes': 'Model: {n}', 'fm25d.failed': 'Plan failed: {e}', 'fm25d.nothing': 'The model returned no usable steps',
    'fm25d.applied': 'Plan sent ({n} commands)', 'fm25d.partial': 'Skipped: {s}', 'fm25d.noneChosen': 'Tick at least one step', 'fm25d.waiting': 'Waiting for the formations to appear…',
    'fm25d.s.create': 'Create "{name}": {units}', 'fm25d.s.createTask': ' → {task}', 'fm25d.s.edit': 'Change "{name}"{extra}', 'fm25d.s.editName': ' (rename to "{to}")', 'fm25d.s.editUnits': ' (members: {units})',
    'fm25d.s.disband': 'Disband "{name}"', 'fm25d.s.task': '"{name}": {task}', 'fm25d.s.trigger': 'Operation{n}: when {when} → {then}', 'fm25d.s.removeTrigger': 'Remove operation #{id}',
    'fm25d.s.units': '{n} units ({types})', 'fm25d.s.noTask': 'drop the task',
  },
  ru: {
    'fm25d.title': 'План из текста', 'fm25d.tip': 'Опишите приказ словами; языковая модель из настроек (тот же адрес, что у LLM-ИИ) превратит его в план, который можно проверить и применить',
    'fm25d.placeholder': 'например: собери 6 танков и 3 грузовика, назови Альфа, иди к северному броду избегая контакта, окопайся; артиллерия выдвигается, когда Альфа дошла',
    'fm25d.go': 'Составить план', 'fm25d.busy': 'Думаю', 'fm25d.preview': 'Предлагаемый план', 'fm25d.apply': 'Применить отмеченное', 'fm25d.discard': 'Сбросить',
    'fm25d.dropped': 'Отклонено проверкой:', 'fm25d.notes': 'Модель: {n}', 'fm25d.failed': 'Не удалось составить план: {e}', 'fm25d.nothing': 'Модель не вернула пригодных шагов',
    'fm25d.applied': 'План отправлен ({n} команд)', 'fm25d.partial': 'Пропущено: {s}', 'fm25d.noneChosen': 'Отметьте хотя бы один шаг', 'fm25d.waiting': 'Ждём появления подразделений…',
    'fm25d.s.create': 'Создать «{name}»: {units}', 'fm25d.s.createTask': ' → {task}', 'fm25d.s.edit': 'Изменить «{name}»{extra}', 'fm25d.s.editName': ' (новое имя «{to}»)', 'fm25d.s.editUnits': ' (состав: {units})',
    'fm25d.s.disband': 'Распустить «{name}»', 'fm25d.s.task': '«{name}»: {task}', 'fm25d.s.trigger': 'Операция{n}: когда {when} → {then}', 'fm25d.s.removeTrigger': 'Убрать операцию №{id}',
    'fm25d.s.units': '{n} юн. ({types})', 'fm25d.s.noTask': 'снять задачу',
  },
  uk: {
    'fm25d.title': 'План із тексту', 'fm25d.tip': 'Опишіть наказ словами; мовна модель із налаштувань (та сама адреса, що в LLM-ШІ) перетворить його на план, який можна перевірити й застосувати',
    'fm25d.placeholder': 'наприклад: збери 6 танків і 3 вантажівки, назви Альфа, йди до північного броду уникаючи бою, окопайся; артилерія висувається, коли Альфа дійшла',
    'fm25d.go': 'Скласти план', 'fm25d.busy': 'Думаю', 'fm25d.preview': 'Запропонований план', 'fm25d.apply': 'Застосувати позначене', 'fm25d.discard': 'Скинути',
    'fm25d.dropped': 'Відхилено перевіркою:', 'fm25d.notes': 'Модель: {n}', 'fm25d.failed': 'Не вдалося скласти план: {e}', 'fm25d.nothing': 'Модель не повернула придатних кроків',
    'fm25d.applied': 'План надіслано ({n} команд)', 'fm25d.partial': 'Пропущено: {s}', 'fm25d.noneChosen': 'Позначте хоча б один крок', 'fm25d.waiting': 'Чекаємо появи підрозділів…',
    'fm25d.s.create': 'Створити «{name}»: {units}', 'fm25d.s.createTask': ' → {task}', 'fm25d.s.edit': 'Змінити «{name}»{extra}', 'fm25d.s.editName': ' (нова назва «{to}»)', 'fm25d.s.editUnits': ' (склад: {units})',
    'fm25d.s.disband': 'Розпустити «{name}»', 'fm25d.s.task': '«{name}»: {task}', 'fm25d.s.trigger': 'Операція{n}: коли {when} → {then}', 'fm25d.s.removeTrigger': 'Прибрати операцію №{id}',
    'fm25d.s.units': '{n} юн. ({types})', 'fm25d.s.noTask': 'зняти завдання',
  },
};

/**
 * Localised command-rejection reasons. The core (src/core) rejects commands with fixed English
 * strings (`{ type: 'commandRejected', reason }`); this maps each of them to en / ru / uk text.
 * Dynamic reasons (with a def name) are matched by patterns; an unknown reason is returned as is.
 * tests/reasons.test.ts scans src/core for every reason literal and checks it is covered here.
 */
import { getLang, type Lang } from './index';

type Tr = Record<Lang, string>;

/** Fixed reasons: core (economy.ts, orders.ts, waves.ts) plus the UI mock sim (ui/mock-sim.ts). */
const STATIC: Record<string, Tr> = {
  // economy.ts — applyCommand / check
  'role': { en: 'your role does not allow this', ru: 'ваша роль этого не позволяет', uk: 'ваша роль цього не дозволяє' },
  'unknown side': { en: 'unknown side', ru: 'неизвестная сторона', uk: 'невідома сторона' },
  'unknown structure': { en: 'unknown structure', ru: 'неизвестная постройка', uk: 'невідома споруда' },
  'locked': { en: 'not unlocked yet', ru: 'ещё не открыто', uk: 'ще не відкрито' },
  'not enough money': { en: 'not enough money', ru: 'не хватает денег', uk: 'бракує грошей' },
  'already upgrading': { en: 'an upgrade is already in progress', ru: 'улучшение уже идёт', uk: 'покращення вже триває' },
  'cannot add trucks here': { en: 'this building cannot get extra trucks', ru: 'здесь нельзя купить грузовик', uk: 'тут не можна купити вантажівку' },
  'truck limit reached': { en: 'truck limit reached', ru: 'достигнут лимит грузовиков', uk: 'досягнуто ліміту вантажівок' },
  'not a depot': { en: 'not a depot', ru: 'это не склад', uk: 'це не склад' },
  'unknown ammo type': { en: 'unknown ammo type', ru: 'неизвестный тип боеприпасов', uk: 'невідомий тип боєприпасів' },
  // phase 25: formations and operation triggers (formations.ts)
  'formations disabled': { en: 'formations are turned off in this game', ru: 'подразделения в этой игре отключены', uk: 'підрозділи в цій грі вимкнено' },
  'too many formations': { en: 'formation limit reached', ru: 'достигнут лимит подразделений', uk: 'досягнуто ліміту підрозділів' },
  'invalid formation name': { en: 'the formation needs a name', ru: 'подразделению нужно имя', uk: 'підрозділу потрібна назва' },
  'no units for formation': { en: 'no own units to form a formation', ru: 'нет своих юнитов для подразделения', uk: 'немає своїх юнітів для підрозділу' },
  'unknown formation': { en: 'no such formation', ru: 'такого подразделения нет', uk: 'такого підрозділу немає' },
  'invalid formation task': { en: 'invalid formation task', ru: 'неверная задача подразделения', uk: 'неправильне завдання підрозділу' },
  'too many triggers': { en: 'operation limit reached', ru: 'достигнут лимит операций', uk: 'досягнуто ліміту операцій' },
  'invalid trigger': { en: 'invalid operation condition', ru: 'неверное условие операции', uk: 'неправильна умова операції' },
  'unknown trigger': { en: 'no such operation', ru: 'такой операции нет', uk: 'такої операції немає' },
  // 25e: Formation.note (why a task can't be carried out now; formations.ts NOTE_*)
  'support point beyond aircraft range': { en: 'aircraft cannot reach the support point and return', ru: 'авиация не долетит до точки поддержки и обратно', uk: 'авіація не долетить до точки підтримки й назад' },
  'airfield has no fuel': { en: 'the airfield has no fuel for the aircraft', ru: 'на аэродроме нет топлива для авиации', uk: 'на аеродромі немає пального для авіації' },
  // 25f
  'bombard target out of reach without cover': { en: 'the target is out of range without going ahead of the covering troops', ru: 'цель вне досягаемости без выхода вперёд прикрытия', uk: 'ціль поза досяжністю без виходу попереду прикриття' },
  // 25h: formation notes (formations.ts NOTE_BULK_TRUCKS / NOTE_SUPPORT_CLEAR; NOTE_NO_SPOTTER reuses 'no spotter sees the target')
  'heavy trucks do not serve formations': { en: 'heavy trucks only haul between buildings — they do not serve formations', ru: 'тяжёлые грузовики возят только между постройками — подразделения они не снабжают', uk: 'важкі вантажівки возять лише між спорудами — підрозділи вони не постачають' },
  'support point too close to own troops': { en: 'the contact point is too close to own troops to shell', ru: 'точка контакта слишком близко к своим — артиллерия не стреляет', uk: 'точка контакту надто близько до своїх — артилерія не стріляє' },
  // phase 24: planning pauses / "Enough" (planning.ts)
  'planning pauses disabled': { en: 'planning pauses are turned off in this game', ru: 'паузы планирования в этой игре отключены', uk: 'паузи планування в цій грі вимкнено' },
  'pause already running': { en: 'a pause is already running', ru: 'пауза уже идёт', uk: 'пауза вже триває' },
  'no pause budget left': { en: 'no planning pause time left', ru: 'время пауз планирования исчерпано', uk: 'час пауз планування вичерпано' },
  'no pause running': { en: 'the game is not paused', ru: 'игра не на паузе', uk: 'гра не на паузі' },
  'no pause request': { en: 'there is no pause request to answer', ru: 'нет запроса паузы', uk: 'немає запиту паузи' },
  'score ending disabled': { en: 'ending by score is turned off in this game', ru: 'завершение по очкам в этой игре отключено', uk: 'завершення за очками в цій грі вимкнено' },
  // phase 23: supply tools (logistics.ts)
  'attachments disabled': { en: 'attaching trucks is turned off in this world', ru: 'прикрепление грузовиков в этом мире отключено', uk: 'прикріплення вантажівок у цьому світі вимкнено' },
  'no trucks': { en: 'no trucks given', ru: 'не выбраны грузовики', uk: 'не вибрано вантажівок' },
  'not a supply truck': { en: 'not a supply truck', ru: 'это не грузовик снабжения', uk: 'це не вантажівка постачання' },
  'heavy trucks cannot be attached': { en: 'heavy trucks only haul between storages and cannot be attached', ru: 'тяжёлые грузовики возят только между складами, их нельзя прикрепить', uk: 'важкі вантажівки возять лише між складами, їх не можна прикріпити' },
  'truck carries passengers': { en: 'the truck is carrying passengers', ru: 'грузовик везёт пассажиров', uk: 'вантажівка везе пасажирів' },
  'no units to attach to': { en: 'no own units to attach the trucks to', ru: 'нет своих юнитов, к которым прикрепить грузовики', uk: 'немає своїх юнітів, до яких прикріпити вантажівки' },
  'supply links disabled': { en: 'supply chains are turned off in this world', ru: 'цепочки складов в этом мире отключены', uk: 'ланцюжки складів у цьому світі вимкнено' },
  'not a storage': { en: 'not a storage', ru: 'это не хранилище', uk: 'це не сховище' },
  'cannot link a storage to itself': { en: 'a storage cannot feed itself', ru: 'склад не может снабжать сам себя', uk: 'склад не може постачати сам себе' },
  'supply link would make a cycle': { en: 'this link would close a loop', ru: 'эта связь замкнёт цепочку в кольцо', uk: 'цей зв\'язок замкне ланцюжок у кільце' },
  'priorities disabled': { en: 'supply priorities are turned off in this world', ru: 'приоритеты снабжения в этом мире отключены', uk: 'пріоритети постачання в цьому світі вимкнено' },
  'invalid priority': { en: 'invalid priority', ru: 'неверный приоритет', uk: 'неправильний пріоритет' },
  'cannot set priority here': { en: 'supply priority applies to units, armed structures and storages', ru: 'приоритет снабжения задаётся юнитам, вооружённым постройкам и складам', uk: 'пріоритет постачання задається юнітам, озброєним спорудам і складам' },
  'invalid stock target': { en: 'invalid stock target', ru: 'неверный уровень запаса', uk: 'неправильний рівень запасу' },
  'terrain not buildable': { en: 'terrain cannot be built on', ru: 'на этой местности строить нельзя', uk: 'на цій місцевості будувати не можна' },
  'occupied': { en: 'the place is occupied', ru: 'место занято', uk: 'місце зайняте' },
  'outside build zone': { en: 'outside the build zone', ru: 'вне зоны строительства', uk: 'поза зоною будівництва' },
  'no spotter sees the target': { en: 'no spotter sees the target', ru: 'цель никто не видит (нужен наводчик)', uk: 'ціль ніхто не бачить (потрібен коригувальник)' },
  'cannot place here': { en: 'cannot build here', ru: 'здесь нельзя строить', uk: 'тут не можна будувати' },
  'not your entity': { en: 'not yours', ru: 'это не ваше', uk: 'це не ваше' },
  'units cannot be sold': { en: 'units cannot be sold', ru: 'юнитов нельзя продать', uk: 'юнітів не можна продати' },
  'cannot sell HQ': { en: 'the HQ cannot be sold', ru: 'штаб нельзя продать', uk: 'штаб не можна продати' },
  'unknown upgrade': { en: 'unknown upgrade', ru: 'неизвестное улучшение', uk: 'невідоме покращення' },
  'not a local upgrade': { en: 'this upgrade is researched, not bought for a structure', ru: 'это улучшение исследуется, а не покупается для постройки', uk: 'це покращення досліджують, а не купують для споруди' },
  'upgrade not available for this entity': { en: 'this upgrade is not available here', ru: 'это улучшение здесь недоступно', uk: 'це покращення тут недоступне' },
  'already upgraded': { en: 'already upgraded', ru: 'уже улучшено', uk: 'вже покращено' },
  'requirements not met': { en: 'requirements not met', ru: 'не выполнены требования', uk: 'не виконано вимог' },
  'not a global upgrade': { en: 'this upgrade is bought for a structure, not researched', ru: 'это улучшение покупается для постройки, а не исследуется', uk: 'це покращення купують для споруди, а не досліджують' },
  'already researched': { en: 'already researched', ru: 'уже исследовано', uk: 'вже досліджено' },
  'already researching': { en: 'already being researched', ru: 'уже исследуется', uk: 'вже досліджується' },
  'requires a lab': { en: 'requires a lab', ru: 'нужна лаборатория', uk: 'потрібна лабораторія' },
  'unknown unit': { en: 'unknown unit', ru: 'неизвестный юнит', uk: 'невідомий юніт' },
  'unknown spawn': { en: 'unknown spawn point', ru: 'неизвестная точка появления', uk: 'невідома точка появи' },
  'spawn belongs to the other side': { en: 'this spawn point belongs to the other side', ru: 'эта точка появления принадлежит противнику', uk: 'ця точка появи належить супротивникові' },
  'invalid launch building': { en: 'this building cannot launch the unit', ru: 'эта постройка не может выпустить юнита', uk: 'ця споруда не може випустити юніта' },
  'squads are disabled': { en: 'squads are disabled', ru: 'отряды отключены', uk: 'загони вимкнено' },
  'point is outside the map': { en: 'the point is outside the map', ru: 'точка за пределами карты', uk: 'точка поза межами мапи' },
  'not a factory': { en: 'not a factory', ru: 'это не завод', uk: 'це не завод' },
  'factory cannot produce this ammo': { en: 'this factory cannot produce that ammo', ru: 'этот завод не выпускает такие боеприпасы', uk: 'цей завод не випускає таких боєприпасів' },
  'unknown command': { en: 'unknown command', ru: 'неизвестная команда', uk: 'невідома команда' },
  // orders.ts
  'no units to order': { en: 'no units to give the order to', ru: 'некому отдать приказ', uk: 'немає кому віддати наказ' },
  'invalid speed': { en: 'invalid speed', ru: 'недопустимая скорость', uk: 'неприпустима швидкість' },
  'cannot entrench': { en: 'none of these units can entrench', ru: 'эти юниты не умеют окапываться', uk: 'ці юніти не вміють окопуватися' },
  'units are retreating': { en: 'these units are retreating', ru: 'эти юниты отступают', uk: 'ці юніти відступають' },
  'out of fuel': { en: 'out of fuel — these units cannot move until a truck refuels them', ru: 'нет топлива — юниты не двинутся, пока грузовик их не заправит', uk: 'немає пального — юніти не рушать, доки вантажівка їх не заправить' },
  'cannot resupply': { en: 'no base to resupply at', ru: 'нет базы для пополнения', uk: 'немає бази для поповнення' },
  // economy.ts — phase 12 queue
  'cannot queue this command': { en: 'this command cannot be queued', ru: 'эту команду нельзя поставить в очередь', uk: 'цю команду не можна поставити в чергу' },
  'not your command': { en: 'not your command', ru: 'это не ваша команда', uk: 'це не ваша команда' },
  'queue is full': { en: 'the queue is full', ru: 'очередь заполнена', uk: 'черга заповнена' },
  'invalid queue index': { en: 'no such queue entry', ru: 'нет такой позиции в очереди', uk: 'немає такої позиції в черзі' },
  'unknown order': { en: 'unknown order', ru: 'неизвестный приказ', uk: 'невідомий наказ' },
  'guards are disabled': { en: 'guarding is disabled', ru: 'охрана отключена', uk: 'охорону вимкнено' },
  'invalid guard target': { en: 'only your own structure can be guarded', ru: 'охранять можно только свою постройку', uk: 'охороняти можна лише власну споруду' },
  'structure is under construction': { en: 'the structure is still under construction', ru: 'постройка ещё строится', uk: 'споруда ще будується' },
  'cannot guard': { en: 'this unit cannot guard', ru: 'этот юнит не может охранять', uk: 'цей юніт не може охороняти' },
  'too many guards': { en: 'guard limit reached', ru: 'лимит охраны достигнут', uk: 'ліміт охорони досягнуто' },
  // phase 13a/13b: construction crews, timed production
  'crews are disabled': { en: 'construction crews are disabled', ru: 'строительные бригады отключены', uk: 'будівельні бригади вимкнено' },
  'invalid construction site': { en: 'only your own structure under construction', ru: 'только своя строящаяся постройка', uk: 'лише власна споруда, що будується' },
  'cannot build': { en: 'none of these units can build', ru: 'эти юниты не умеют строить', uk: 'ці юніти не вміють будувати' },
  'production queue is full': { en: 'the production queue is full', ru: 'очередь производства заполнена', uk: 'черга виробництва заповнена' },
  'invalid production index': { en: 'no such unit in production', ru: 'нет такого юнита в производстве', uk: 'немає такого юніта у виробництві' },
  // phase 14a: construction plans
  'too many plans': { en: 'too many construction plans waiting to start', ru: 'слишком много планов стройки ждут начала', uk: 'забагато планів будівництва чекають початку' },
  // phase 13d: attack a target
  'invalid attack target': { en: 'only a living enemy can be attacked', ru: 'атаковать можно только живого противника', uk: 'атакувати можна лише живого супротивника' },
  'target is not visible': { en: 'the target is not visible', ru: 'цель не видна', uk: 'ціль не видно' },
  'cannot attack this target': { en: 'these units cannot hit this target', ru: 'эти юниты не могут поразить эту цель', uk: 'ці юніти не можуть уразити цю ціль' },
  // phase 15: artillery (bombard order, setFireTarget)
  'no artillery': { en: 'no indirect-fire weapon here', ru: 'здесь нет орудий навесного огня', uk: 'тут немає гармат навісного вогню' },
  'point is out of range': { en: 'the point is out of range', ru: 'точка вне досягаемости', uk: 'точка поза досяжністю' },
  'invalid watch radius': { en: 'invalid watch zone radius', ru: 'недопустимый радиус зоны наблюдения', uk: 'неприпустимий радіус зони спостереження' },
  'blind fire not available': { en: 'nobody sees this point — blind fire needs research', ru: 'эту точку никто не видит — стрельба вслепую требует исследования', uk: 'цю точку ніхто не бачить — стрільба наосліп потребує дослідження' },
  // phase 20a: transport (transport.ts)
  'not a transport': { en: 'this unit cannot carry passengers', ru: 'этот юнит не перевозит пассажиров', uk: 'цей юніт не перевозить пасажирів' },
  'transport full': { en: 'the transport is full', ru: 'транспорт заполнен', uk: 'транспорт заповнений' },
  'only foot units can board': { en: 'only foot units can board', ru: 'садиться могут только пешие юниты', uk: 'сідати можуть лише піші юніти' },
  'nobody aboard': { en: 'nobody aboard', ru: 'на борту никого нет', uk: 'на борту нікого немає' },
  // ui/mock-sim.ts (offline UI mock)
  'unknown def': { en: 'unknown object', ru: 'неизвестный объект', uk: 'невідомий об’єкт' },
  'cannot sell': { en: 'cannot be sold', ru: 'нельзя продать', uk: 'не можна продати' },
  'invalid upgrade': { en: 'upgrade not possible', ru: 'улучшение невозможно', uk: 'покращення неможливе' },
  'invalid research': { en: 'research not possible', ru: 'исследование невозможно', uk: 'дослідження неможливе' },
  'invalid spawn': { en: 'cannot send this unit', ru: 'нельзя отправить этого юнита', uk: 'не можна відправити цього юніта' },
  'no entity': { en: 'object not found', ru: 'объект не найден', uk: 'об’єкт не знайдено' },
};

interface Pattern {
  re: RegExp;
  /** text per language, `{name}`-style placeholders filled from the named groups */
  tr: Tr;
  /** groups holding a def name (passed through `nameOf`) */
  names?: string[];
}

/** Dynamic reasons (economy.ts launchBuilding: `requires ${building name or id}`; build: `too many plans (max N)`). */
const PATTERNS: Pattern[] = [
  { re: /^requires (?<name>.+)$/, tr: { en: 'requires {name}', ru: 'нужно: {name}', uk: 'потрібно: {name}' }, names: ['name'] },
  // 19a: economy.ts build — `too many plans (max ${limit})`
  { re: /^too many plans \(max (?<n>.+)\)$/, tr: {
    en: 'too many construction plans waiting to start (limit {n})',
    ru: 'слишком много планов стройки ждут начала (лимит {n})',
    uk: 'забагато планів будівництва чекають початку (ліміт {n})' } },
];

/** True if `reason` has a translation (static or pattern) — i.e. localizeReason will not fall back. */
export function isKnownReason(reason: string): boolean {
  return Object.prototype.hasOwnProperty.call(STATIC, reason) || PATTERNS.some((p) => p.re.test(reason));
}

/**
 * Localised text of a command-rejection reason. `nameOf` maps a raw def name found in a dynamic
 * reason (e.g. "requires Airfield") to its localised name; by default the name is kept as is.
 * Unknown reasons are returned unchanged.
 */
export function localizeReason(reason: string, lang: Lang = getLang(), nameOf?: (raw: string) => string): string {
  const s = Object.prototype.hasOwnProperty.call(STATIC, reason) ? STATIC[reason] : undefined;
  if (s) return s[lang];
  for (const p of PATTERNS) {
    const m = p.re.exec(reason);
    if (!m) continue;
    const g = m.groups ?? {};
    return p.tr[lang].replace(/\{(\w+)\}/g, (all, k: string) => {
      if (!(k in g)) return all;
      return nameOf && p.names?.includes(k) ? nameOf(g[k]) : g[k];
    });
  }
  return reason;
}

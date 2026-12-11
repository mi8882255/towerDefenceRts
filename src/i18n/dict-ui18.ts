/** Phase 18b strings: fuel range preview, stranded (dry) units, truck overview. */
import type { DictSet } from './index';

export const UI18_DICT: DictSet = {
  en: {
    'fuel18.ok': 'fuel ~{pct}% on arrival', 'fuel18.low': 'fuel ~{pct}% on arrival (below retreat level)', 'fuel18.dry': 'not enough fuel: runs dry on the way',
    'fuel18.warn': 'Not enough fuel to get there: units will run dry on the way',
    'dry18.fuel': '⛽ {n} out of fuel', 'dry18.fuelTip': '{n} of your units have an empty tank. Click to cycle the camera through them (they need a supply truck).',
    'dry18.ammo': '● {n} out of ammo', 'dry18.ammoTip': '{n} of your units have empty magazines. Click to cycle the camera through them.',
    'trk18.label': '🚚 {busy}/{total}', 'trk18.tip': 'Supply trucks: {busy} working, {ret} returning, {idle} idle (of {total})',
    'trk18.sat': '. All trucks are busy: supply may be a bottleneck, consider buying more trucks',
  },
  ru: {
    'fuel18.ok': 'топлива ~{pct}% по прибытии', 'fuel18.low': 'топлива ~{pct}% по прибытии (ниже порога отступления)', 'fuel18.dry': 'не хватит топлива: встанут по дороге',
    'fuel18.warn': 'Топлива не хватит, чтобы доехать: юниты встанут по дороге',
    'dry18.fuel': '⛽ {n} без топлива', 'dry18.fuelTip': 'У {n} ваших юнитов пустой бак. Клик — камера по очереди к ним (нужен грузовик снабжения).',
    'dry18.ammo': '● {n} без патронов', 'dry18.ammoTip': 'У {n} ваших юнитов пустые боезапасы. Клик — камера по очереди к ним.',
    'trk18.label': '🚚 {busy}/{total}', 'trk18.tip': 'Грузовики снабжения: {busy} в работе, {ret} возвращаются, {idle} свободны (из {total})',
    'trk18.sat': '. Все грузовики заняты: снабжение может быть узким местом, купите ещё грузовики',
  },
  uk: {
    'fuel18.ok': 'пального ~{pct}% по прибутті', 'fuel18.low': 'пального ~{pct}% по прибутті (нижче порога відступу)', 'fuel18.dry': 'не вистачить пального: стануть по дорозі',
    'fuel18.warn': 'Пального не вистачить, щоб доїхати: юніти стануть по дорозі',
    'dry18.fuel': '⛽ {n} без пального', 'dry18.fuelTip': 'У {n} ваших юнітів порожній бак. Клік — камера по черзі до них (потрібна вантажівка постачання).',
    'dry18.ammo': '● {n} без набоїв', 'dry18.ammoTip': 'У {n} ваших юнітів порожні боєзапаси. Клік — камера по черзі до них.',
    'trk18.label': '🚚 {busy}/{total}', 'trk18.tip': 'Вантажівки постачання: {busy} у роботі, {ret} повертаються, {idle} вільні (з {total})',
    'trk18.sat': '. Усі вантажівки зайняті: постачання може бути вузьким місцем, купіть ще вантажівки',
  },
};

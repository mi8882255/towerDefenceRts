/** Phase 10a strings: fog of war and victory launch options, in-game fog toggle, spectator view. */
import type { DictSet } from './index';

export const FOG_DICT: DictSet = {
  en: {
    'menu.fog': 'Fog of war',
    'menu.fogTip': 'Territory: own build zones are always visible, elsewhere only what your units and structures see. Vision: only what they see. Applies to every mode, arcade included',
    'fog.world': 'From the world', 'fog.off': 'Off', 'fog.territory': 'Territory', 'fog.vision': 'Vision',
    'menu.victory': 'Victory',
    'menu.victoryTip': 'Destroy HQ: only destroying the enemy HQ wins. Or outlast the waves: also win when every wave is spent and no enemy units remain',
    'victory.world': 'From the world', 'victory.hq': 'Destroy HQ', 'victory.survive': 'HQ or outlast the waves',
    'hud.fog': 'Fog', 'hud.fogTip': 'Fog of war (single-player: switch to experiment)',
    'hud.fogFixed': 'Fog of war: {level} (fixed for a network game)',
    'hud.fogView': 'View', 'hud.fogViewTip': 'Whose eyes to watch through', 'fogView.all': 'Everything',
  },
  ru: {
    'menu.fog': 'Туман войны',
    'menu.fogTip': 'Территория: свои зоны постройки видны всегда, остальное — только то, что видят ваши юниты и постройки. Обзор: только то, что они видят. Действует во всех режимах, включая аркаду',
    'fog.world': 'Из мира', 'fog.off': 'Выкл.', 'fog.territory': 'Территория', 'fog.vision': 'Обзор',
    'menu.victory': 'Победа',
    'menu.victoryTip': 'Уничтожить штаб: побеждает только уничтожение вражеского штаба. Или пережить волны: также победа, когда все волны прошли и вражеских юнитов не осталось',
    'victory.world': 'Из мира', 'victory.hq': 'Уничтожить штаб', 'victory.survive': 'Штаб или пережить волны',
    'hud.fog': 'Туман', 'hud.fogTip': 'Туман войны (одиночная игра: можно переключать для экспериментов)',
    'hud.fogFixed': 'Туман войны: {level} (в сетевой игре не меняется)',
    'hud.fogView': 'Вид', 'hud.fogViewTip': 'Чьими глазами смотреть', 'fogView.all': 'Всё',
  },
  uk: {
    'menu.fog': 'Туман війни',
    'menu.fogTip': 'Територія: свої зони будівництва видно завжди, решту — лише те, що бачать ваші юніти й споруди. Огляд: лише те, що вони бачать. Діє в усіх режимах, зокрема в аркаді',
    'fog.world': 'Зі світу', 'fog.off': 'Вимк.', 'fog.territory': 'Територія', 'fog.vision': 'Огляд',
    'menu.victory': 'Перемога',
    'menu.victoryTip': 'Знищити штаб: перемагає лише знищення ворожого штабу. Або пережити хвилі: також перемога, коли всі хвилі минули й ворожих юнітів не лишилося',
    'victory.world': 'Зі світу', 'victory.hq': 'Знищити штаб', 'victory.survive': 'Штаб або пережити хвилі',
    'hud.fog': 'Туман', 'hud.fogTip': 'Туман війни (одиночна гра: можна перемикати для експериментів)',
    'hud.fogFixed': 'Туман війни: {level} (у мережевій грі не змінюється)',
    'hud.fogView': 'Вид', 'hud.fogViewTip': 'Чиїми очима дивитися', 'fogView.all': 'Усе',
  },
};

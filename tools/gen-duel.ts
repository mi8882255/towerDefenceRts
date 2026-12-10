// Generates src/content/duel/01-crossroads.json: a symmetric duel map from the demo's definitions
// (src/content/default-world.json) with fixed generator options. Not edited by hand.
// Usage: npx tsx tools/gen-duel.ts [--waves 0.4] [--out path] [--base world.json]   (re-run after the demo defs change; --waves scales every wave's unit counts)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { validateWorld } from '../src/core/validate';
import { generateWorld } from '../src/mapgen';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const waveScale = Number(argOf('--waves') ?? 0.5);
const base = validateWorld(JSON.parse(readFileSync(argOf('--base') ?? resolve(here, '../src/content/default-world.json'), 'utf8')));
if (!base.world) throw new Error(base.errors.join('\n'));

const world = generateWorld(base.world, {
  seed: 1109, width: 96, height: 65, symmetry: 'mirror', lanes: 3, rivers: true, bridges: 2,
  obstacles: 0.45, mountains: 0.6, swamps: 0.3, deposits: 4, startMoney: 800, income: 3, waves: 'mirrored', waveScale,
});
world.meta = {
  name: 'Duel: Crossroads',
  author: 'mapgen',
  description: 'A symmetric duel: three roads and a river between identical bases. Same money, same income, the same waves for both.',
  briefing: 'Two identical bases face each other across a river; three roads, crossed by bridges, join them. Both sides get the same ' +
    'money, income, buildings and waves. Keep your trucks rolling, hold the roads, claim the golden deposits and destroy the enemy HQ first. Build anywhere, slowly: builders and materials from trucks; plan field depots for an offensive and camouflaged nests to hunt trucks.',
  loc: {
    ru: { name: 'Дуэль: Перекрёсток', description: 'Симметричная дуэль: три дороги и река между одинаковыми базами. Одинаковые деньги, доход и волны.',
      briefing: 'Две одинаковые базы стоят друг против друга за рекой; их соединяют три дороги с мостами. У обеих сторон одинаковые деньги, ' +
        'доход, здания и волны. Не давайте остановиться грузовикам, держите дороги, займите золотые месторождения и первыми уничтожьте вражеский штаб. Строить можно где угодно, но медленно: нужны строители и материалы от грузовиков; планируйте полевые склады для наступления и замаскированные гнёзда для охоты на грузовики.' },
    uk: { name: 'Дуель: Перехрестя', description: 'Симетрична дуель: три дороги й річка між однаковими базами. Однакові гроші, дохід і хвилі.',
      briefing: 'Дві однакові бази стоять одна проти одної за річкою; їх з\'єднують три дороги з мостами. Обидві сторони мають однакові гроші, ' +
        'дохід, будівлі та хвилі. Не давайте зупинитися вантажівкам, тримайте дороги, займіть золоті родовища й першими знищте ворожий штаб. Будувати можна де завгодно, але повільно: потрібні будівельники й матеріали від вантажівок; плануйте польові склади для наступу та замасковані гнізда для полювання на вантажівки.' },
  },
};
const out = argOf('--out') ?? resolve(here, '../src/content/duel/01-crossroads.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(world, null, 2) + '\n');
console.log(world.map.rows.join('\n'));

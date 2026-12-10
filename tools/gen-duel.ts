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

// phase 16c: mapgen's terrain roles are found by properties (the cheapest costlier-than-grass buildable type is the "forest"), so the
// sand of the demo would be picked as forest: it is hidden from the generator and sand patches are painted on afterwards.
const sandType = base.world.terrainTypes.find((t) => t.id === 'sand');
const origTypes = base.world.terrainTypes, origBuildings = base.world.buildings;
const forGen = { ...base.world, terrainTypes: origTypes.filter((t) => t.id !== 'sand'),
  buildings: origBuildings.map((b) => (b.terrainWork ? { ...b, terrainWork: { ...b.terrainWork, from: b.terrainWork.from.filter((f) => f !== 'sand') } } : b)) };

const world = generateWorld(forGen, {
  seed: 1109, width: 96, height: 65, symmetry: 'mirror', lanes: 3, rivers: true, bridges: 2,
  obstacles: 0.45, mountains: 0.6, swamps: 0.3, deposits: 4, startMoney: 800, income: 3, waves: 'mirrored', waveScale,
});
world.terrainTypes = origTypes;
world.buildings = world.buildings.map((b) => (b.terrainWork ? origBuildings.find((o) => o.id === b.id) ?? b : b));
if (sandType) {
  // sand patches on plain grass, mirrored (x -> W-1-x), away from structures, spawns and the first columns of each base
  const W = world.map.width, H = world.map.height;
  const rows = world.map.rows.map((r) => r.split(''));
  const grass = origTypes.find((t) => t.id === 'grass')!.char;
  const taken = (x: number, y: number) => world.map.structures.some((s) => Math.abs(s.x + 1 - x) < 5 && Math.abs(s.y + 1 - y) < 5);
  let k = 7;
  const rnd = () => ((k = (Math.imul(k, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let n = 0; n < 14; n++) {
    const cx = 18 + Math.floor(rnd() * (W / 2 - 24)), cy = 3 + Math.floor(rnd() * (H - 6)), r = 1 + Math.floor(rnd() * 3);
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > r * r + 1 || x < 0 || y < 0 || x >= W || y >= H || taken(x, y) || taken(W - 1 - x, y)) continue;
      if (rows[y][x] === grass && rows[y][W - 1 - x] === grass) { rows[y][x] = sandType.char; rows[y][W - 1 - x] = sandType.char; }
    }
  }
  world.map.rows = rows.map((r) => r.join(''));
}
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

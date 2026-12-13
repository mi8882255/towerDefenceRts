// Generates src/content/duel/02-huge.json: a huge symmetric duel (large layout of src/mapgen) from the demo's definitions.
// Usage: npx tsx tools/gen-huge.ts [--size 300] [--seed 1709] [--waves 0] [--out path] [--base world.json]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { validateWorld } from '../src/core/validate';
import { generateWorldDetailed } from '../src/mapgen';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const size = Number(argOf('--size') ?? 300);
const base = validateWorld(JSON.parse(readFileSync(argOf('--base') ?? resolve(here, '../src/content/default-world.json'), 'utf8')));
if (!base.world) throw new Error(base.errors.join('\n'));

const t0 = Date.now();
const { world, info } = generateWorldDetailed(base.world, {
  seed: Number(argOf('--seed') ?? 1709), width: size, height: size, symmetry: 'mirror', layout: 'large',
  lanes: 6, rivers: true, bridges: 5, obstacles: 0.35, mountains: 0.3, swamps: 0.15, deposits: 14,
  startMoney: 1500, income: 6, waves: 'mirrored', waveScale: Number(argOf('--waves') ?? 0),
});
console.error(`generated ${world.map.width}x${world.map.height} in ${Date.now() - t0} ms (attempts ${info.attempts}, lanes ${info.laneYs.join(',')})`);
// phase 18c: faster early game — 8 starting builders (not 4), and each side starts a forward field depot ~25 tiles out
// (in recruitRadius), so the first fuel hop and a place for trucks exist from t = 0. Fuel burn is not eased.
const FWD_X = Number(argOf('--fwd-x') ?? 30), FWD_Y = Number(argOf('--fwd-y') ?? 146), EXTRA_BUILDERS = Number(argOf('--builders') ?? 8);
for (const w of world.waves) {
  if (w.at !== 0 || !w.builds?.length) continue;
  const mirrored = w.side === 'enemy';
  w.groups[0].count = EXTRA_BUILDERS;
  w.builds.push({ defId: 'field_depot', x: mirrored ? world.map.width - 1 - FWD_X : FWD_X, y: FWD_Y });
}
// phase 24c: the big map is played for score: 2 hours of game time, then the higher score wins; planning pauses only here for now
// (user 2026-12-13: try phase 24 on the big map first)
world.rules.planning = { enabled: true, budget: 600, requestSeconds: 300 };
world.rules.limit = { time: 7200, onTime: 'score' };
// phase 25: formations and operation triggers — tried on the big map first
world.rules.formations = { enabled: true, maxFormations: 20, maxTriggers: 40 };
world.meta = {
  name: 'Duel: Vast Lands',
  author: 'mapgen',
  description: 'A huge symmetric duel: six roads, several rivers with bridges and fords, forest belts, sand, expansion deposits all the way. Same money and income for both.',
  briefing: 'Two identical bases are far apart. Six roads and a web of rivers, fords, ridges and swamps lie between them; there is never just one crossing. ' +
    'Deposits are scattered along the way: claim them, plant field depots for your trucks and an offensive, hide nests in the forest belts, and destroy the enemy HQ first.',
  loc: {
    ru: { name: 'Дуэль: Бескрайние земли', description: 'Огромная симметричная дуэль: шесть дорог, реки с мостами и бродами, лесные пояса, песок, месторождения вдоль пути.',
      briefing: 'Две одинаковые базы стоят далеко друг от друга. Между ними шесть дорог, реки, броды, хребты и болота; переправа не одна. Месторождения разбросаны по пути: занимайте их, ставьте полевые склады для грузовиков и наступления, прячьте гнёзда в лесных поясах и первыми уничтожьте вражеский штаб.' },
    uk: { name: 'Дуель: Безкраї землі', description: 'Величезна симетрична дуель: шість доріг, річки з мостами й бродами, лісові пояси, пісок, родовища вздовж шляху.',
      briefing: 'Дві однакові бази стоять далеко одна від одної. Між ними шість доріг, річки, броди, хребти й болота; переправа не одна. Родовища розкидані вздовж шляху: займайте їх, ставте польові склади для вантажівок і наступу, ховайте гнізда в лісових поясах і першими знищте ворожий штаб.' },
  },
};
const out = argOf('--out') ?? resolve(here, '../src/content/duel/02-huge.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(world) + '\n');

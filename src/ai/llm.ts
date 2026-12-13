/**
 * LlmAi: asks an OpenAI-compatible chat model (LM Studio, llama.cpp server, OpenAI, …) for the next
 * moves. The reply is parsed defensively (code fences, <think> blocks, prose around the JSON),
 * every command is validated against the live simulation (side forced, ids checked, build spots via
 * canPlace) and invalid ones are dropped. Errors / timeouts fall back to the ScriptedAi.
 */
import type { Side } from '../core/schema';
import type { Command, Entity } from '../core/types';
import { footprint } from '../core/defs';
import { canPlace } from '../core/grid';
import { roleAllows } from '../core/economy';
import { isUnlocked, makeStatContext } from '../core/stats';
import { ScriptedAi } from './scripted';
import type { AiSettings } from './settings';
import { apiUrl, authHeaders, defaultTransport, listModels, TimeoutError, type HttpTransport } from './transport';
import type { AiController, AiDecision, AiSimRef, AiView } from './types';

export const LLM_MAX_COMMANDS = 5;
const MAX_SAY = 200;

// ---------------------------------------------------------------- parsing

/** Text of the first balanced {...} (or [...]) JSON value that parses, else undefined. */
export function firstJson(text: string): unknown {
  for (let start = 0; start < text.length; start++) {
    const open = text[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          if (c !== close) break;
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

/**
 * Extracts `{commands, say}` from a model reply. Accepts fenced JSON, reasoning blocks, prose around
 * the object, and a bare array of commands. Throws if no usable JSON is found.
 */
export function parseLlmReply(text: string): { commands: unknown[]; say?: string } {
  let t = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ');
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(t);
  if (fence && firstJson(fence[1]) !== undefined) t = fence[1];
  const j = firstJson(t);
  if (j === undefined) throw new Error(`no JSON in reply: ${text.trim().slice(0, 80) || '(empty)'}`);
  if (Array.isArray(j)) return { commands: j };
  if (!j || typeof j !== 'object') throw new Error('reply JSON is not an object');
  const o = j as Record<string, unknown>;
  const cmds = Array.isArray(o.commands) ? o.commands : Array.isArray(o.actions) ? o.actions : [];
  const say = typeof o.say === 'string' ? o.say.trim().slice(0, MAX_SAY) : undefined;
  if (!Array.isArray(o.commands) && !Array.isArray(o.actions) && say === undefined) throw new Error('reply JSON has no commands');
  return { commands: cmds, say: say || undefined };
}

// ---------------------------------------------------------------- validation

const int = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length < 100 ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const strList = (v: unknown, known: (id: string) => boolean): string[] | null =>
  v === undefined || v === null ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string' && known(x)) ? [...new Set(v as string[])] : null;

/**
 * Turns untrusted command objects into Commands for `side`. Drops anything malformed, referencing
 * unknown ids / other side's entities, building on a blocked tile, or not affordable with what is
 * left after the earlier commands of the batch; caps the count. Other rules (lab requirement,
 * research prerequisites, …) are left to the simulation.
 */
export function validateAiCommands(raw: unknown[], sim: AiSimRef, side: Side, max = LLM_MAX_COMMANDS, queued = false): { commands: Command[]; dropped: string[] } {
  const { world, defs, grid, state } = sim;
  const ctx = makeStatContext(world, defs, grid, state);
  const commands: Command[] = [];
  const dropped: string[] = [];
  const reserved: { x: number; y: number; w: number; h: number }[] = [];
  const own = (id: number | null) => {
    const e = id != null ? state.entities[id] : undefined;
    return e && e.side === side ? e : undefined;
  };
  const ownSpawns = world.map.spawns.filter((s) => s.side === side);
  let money = state.sides[side].money;
  const afford = (cost: number) => {
    if (queued) return true; // a queued command pays when it runs
    if (cost > money + 1e-9) return false;
    money -= cost;
    return true;
  };

  const role = world.rules.roles[side];
  for (const r of raw) {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const type = typeof o.type === 'string' ? o.type : '?';
    const drop = (why: string) => { dropped.push(`${type}: ${why}`); };
    if (commands.length >= max) { drop(`over the limit of ${max} commands`); continue; }
    if (!roleAllows({ type, side } as Command, role)) { drop(`not allowed for role '${role}'`); continue; }
    switch (type) {
      case 'build': {
        const defId = str(o.defId), x = int(o.x), y = int(o.y);
        if (!defId || x === null || y === null) { drop('needs defId, x, y'); break; }
        const fp = footprint(defs, defId);
        if (!fp) { drop(`unknown structure '${defId}'`); break; }
        if (defs.buildings.get(defId)?.kind === 'hq') { drop('cannot build an HQ'); break; }
        if (!isUnlocked(ctx, side, defId)) { drop(`'${defId}' is locked`); break; }
        const overlaps = reserved.some((q) => x < q.x + q.w && q.x < x + fp.w && y < q.y + q.h && q.y < y + fp.h);
        if (overlaps || !canPlace(grid, defs, world, side, x, y, fp.w, fp.h, defId)) { drop(`cannot place ${defId} at ${x},${y}`); break; }
        if (!afford((defs.towers.get(defId) ?? defs.buildings.get(defId))!.cost)) { drop(`cannot afford ${defId}`); break; }
        reserved.push({ x, y, ...fp });
        commands.push({ type: 'build', side, defId, x, y });
        break;
      }
      case 'spawnUnit': {
        const unitId = str(o.unitId);
        const u = unitId ? defs.units.get(unitId) : undefined;
        if (!u || !unitId) { drop(`unknown unit '${String(o.unitId)}'`); break; }
        if (!isUnlocked(ctx, side, unitId)) { drop(`'${unitId}' is locked`); break; }
        if (u.requiresBuilding) {
          // launched from an own finished building of that def: fromId if it is one, else the first one
          const need = u.requiresBuilding;
          const ok = (e: Entity | undefined) => !!e && e.kind === 'building' && e.defId === need && e.buildRemaining <= 0;
          const asked = own(int(o.fromId));
          const from = ok(asked) ? asked : Object.values(state.entities).filter((e) => e.side === side && ok(e)).sort((a, b) => a.id - b.id)[0];
          if (!from) { drop(`${unitId} needs a finished ${need}`); break; }
          if (!afford(u.cost)) { drop(`cannot afford ${unitId}`); break; }
          commands.push({ type: 'spawnUnit', side, unitId, fromId: from.id, ...(o.hold === true ? { hold: true } : {}), ...(o.march === true ? { march: true } : {}) });
          break;
        }
        const sp = str(o.spawnId);
        const spawn = sp ? ownSpawns.find((s) => s.id === sp) : ownSpawns[0];
        if (!spawn) { drop(`unknown spawn '${String(o.spawnId)}'`); break; }
        if (!afford(u.cost)) { drop(`cannot afford ${unitId}`); break; }
        commands.push({ type: 'spawnUnit', side, unitId, spawnId: spawn.id, ...(o.hold === true ? { hold: true } : {}), ...(o.march === true ? { march: true } : {}) });
        break;
      }
      case 'research': {
        const id = str(o.upgradeId);
        if (!id || defs.upgrades.get(id)?.scope !== 'global') { drop(`unknown research '${String(o.upgradeId)}'`); break; }
        if (!afford(defs.upgrades.get(id)!.cost)) { drop(`cannot afford ${id}`); break; }
        commands.push({ type: 'research', side, upgradeId: id });
        break;
      }
      case 'setProduction': {
        const e = own(int(o.entityId));
        const b = e ? defs.buildings.get(e.defId) : undefined;
        if (!e || b?.kind !== 'factory') { drop(`entity ${String(o.entityId)} is not my factory`); break; }
        const a = o.ammoTypeId === null || o.ammoTypeId === undefined || o.ammoTypeId === '' ? null : str(o.ammoTypeId);
        if (a !== null && !b.produces.includes(a)) { drop(`factory cannot produce '${String(o.ammoTypeId)}'`); break; }
        commands.push({ type: 'setProduction', side, entityId: e.id, ammoTypeId: a });
        break;
      }
      case 'setStockTypes': {
        const e = own(int(o.entityId));
        if (!e || !(defs.buildings.get(e.defId)?.kind === 'depot' || defs.buildings.get(e.defId)?.kind === 'airfield')) { drop(`entity ${String(o.entityId)} is not my depot / airfield`); break; }
        const types = Array.isArray(o.types) ? (o.types as unknown[]).filter((t): t is string => typeof t === 'string' && defs.ammoTypes.has(t)) : null;
        commands.push({ type: 'setStockTypes', side, entityId: e.id, types: types && types.length ? types : null });
        break;
      }
      case 'setBuildingRally': {
        const e = own(int(o.entityId));
        if (!e || defs.buildings.get(e.defId)?.kind === undefined) { drop(`entity ${String(o.entityId)} is not my building`); break; }
        const x = num(o.x), y = num(o.y);
        commands.push({ type: 'setBuildingRally', side, entityId: e.id, point: x === null || y === null ? null : { x, y } });
        break;
      }
      case 'upgradeEntity': {
        const e = own(int(o.entityId));
        const id = str(o.upgradeId);
        if (!e) { drop(`entity ${String(o.entityId)} is not mine`); break; }
        const def = defs.towers.get(e.defId) ?? defs.buildings.get(e.defId);
        if (!id || !def || defs.upgrades.get(id)?.scope !== 'local' || !def.upgrades.includes(id)) { drop(`'${String(o.upgradeId)}' not available for ${e.defId}`); break; }
        if (!afford(defs.upgrades.get(id)!.cost)) { drop(`cannot afford ${id}`); break; }
        commands.push({ type: 'upgradeEntity', side, entityId: e.id, upgradeId: id });
        break;
      }
      case 'orderUnits': {
        // own combat units only (other ids are skipped, like the simulation does); the order is checked for shape here,
        // abilities / ranges are left to the simulation
        const ids = (Array.isArray(o.ids) ? o.ids : []).map(int).filter((id): id is number => {
          const e = own(id);
          const u = e?.kind === 'unit' ? defs.units.get(e.defId) : undefined;
          return !!u && u.behavior !== 'supply' && u.behavior !== 'engineer';
        });
        const uniq = [...new Set(ids)];
        if (!uniq.length) { drop('no units of mine in ids'); break; }
        const ord = (o.order && typeof o.order === 'object' ? o.order : {}) as Record<string, unknown>;
        const inMap = (x: number | null, y: number | null) => x !== null && y !== null && x >= 0 && y >= 0 && x < grid.width && y < grid.height;
        let order: Extract<Command, { type: 'orderUnits' }>['order'] | null = null;
        switch (ord.type) {
          case 'speed': {
            const limit = ord.limit === null || ord.limit === undefined ? null : num(ord.limit);
            if (limit !== null && !(limit > 0)) { drop('speed limit must be > 0 or null'); break; }
            order = { type: 'speed', limit };
            break;
          }
          case 'matchSpeed': order = { type: 'matchSpeed' }; break;
          case 'resume': order = { type: 'resume' }; break;
          case 'hold': order = { type: 'hold' }; break;
          case 'resupply': order = { type: 'resupply' }; break;
          case 'move': {
            const x = num(ord.x), y = num(ord.y);
            if (!inMap(x, y)) { drop('move needs x, y on the map'); break; }
            order = { type: 'move', x: x!, y: y!, attack: ord.attack === true };
            break;
          }
          case 'entrench': case 'ambush': {
            const x = num(ord.x), y = num(ord.y);
            if (!inMap(x, y)) { drop(`${ord.type} needs x, y on the map`); break; }
            if (ord.type === 'entrench') { order = { type: 'entrench', x: x!, y: y! }; break; }
            const t = (ord.trigger && typeof ord.trigger === 'object' ? ord.trigger : {}) as Record<string, unknown>;
            const armorClasses = strList(t.armorClasses, (id) => world.armorClasses.some((a) => a.id === id));
            const unitIds = strList(t.unitIds, (id) => defs.units.has(id));
            const minCount = t.minCount === undefined || t.minCount === null ? 1 : int(t.minCount);
            if (!armorClasses || !unitIds || minCount === null || minCount < 1) { drop('bad ambush trigger'); break; }
            const trigger: { armorClasses?: string[]; unitIds?: string[]; minCount?: number } = {};
            if (armorClasses.length) trigger.armorClasses = armorClasses;
            if (unitIds.length) trigger.unitIds = unitIds;
            if (minCount > 1) trigger.minCount = minCount;
            order = { type: 'ambush', x: x!, y: y!, trigger };
            break;
          }
          case 'attack': {
            // phase 13: a visible enemy entity (the simulation rejects hidden camouflaged ones)
            const t = int(ord.targetId) !== null ? state.entities[int(ord.targetId)!] : undefined;
            if (!t || t.side === side || t.hp <= 0) { drop(`attack target ${String(ord.targetId)} is not an enemy entity`); break; }
            order = { type: 'attack', targetId: t.id };
            break;
          }
          case 'construct': {
            const t = own(int(ord.siteId));
            if (!t || t.kind === 'unit' || t.buildRemaining <= 0) { drop(`construct site ${String(ord.siteId)} is not my construction site`); break; }
            order = { type: 'construct', siteId: t.id };
            break;
          }
          case 'guard': {
            const t = own(int(ord.targetId));
            if (!t || t.kind === 'unit') { drop(`guard target ${String(ord.targetId)} is not my structure`); break; }
            order = { type: 'guard', targetId: t.id };
            break;
          }
          default: drop(`unknown order '${String(ord.type)}'`);
        }
        if (order) commands.push({ type: 'orderUnits', side, ids: uniq, order });
        break;
      }
      case 'cancelProduction': {
        const index = int(o.index);
        const n = state.sides[side].production?.length ?? 0;
        if (index === null || index < 0 || index >= n) { drop(`cancelProduction needs an index 0..${n - 1}`); break; }
        commands.push({ type: 'cancelProduction', side, index });
        break;
      }
      case 'queue': {
        // build / research / spawnUnit / upgradeEntity to run when the money is there (the core keeps at most 10)
        const inner = o.cmd && typeof o.cmd === 'object' ? (o.cmd as Record<string, unknown>) : {};
        if (!['build', 'research', 'spawnUnit', 'upgradeEntity'].includes(String(inner.type))) { drop('only build / research / spawnUnit / upgradeEntity can be queued'); break; }
        const r = validateAiCommands([inner], sim, side, 1, true);
        if (!r.commands.length) { drop(`queued ${r.dropped[0] ?? 'command invalid'}`); break; }
        commands.push({ type: 'queue', side, cmd: r.commands[0] });
        break;
      }
      case 'unqueue': {
        const index = int(o.index);
        if (index === null || index < 0 || index >= 10) { drop('unqueue needs index 0..9'); break; }
        commands.push({ type: 'unqueue', side, index });
        break;
      }
      case 'sell': {
        const e = own(int(o.entityId));
        if (!e || e.kind === 'unit') { drop(`entity ${String(o.entityId)} is not my structure`); break; }
        if (defs.buildings.get(e.defId)?.kind === 'hq') { drop('cannot sell the HQ'); break; }
        commands.push({ type: 'sell', side, entityId: e.id });
        break;
      }
      default:
        drop('unknown command type');
    }
  }
  return { commands, dropped };
}

// ---------------------------------------------------------------- prompt

export function buildSystemPrompt(opts: { side: Side; personality: string; language: string; maxCommands: number; primer?: string; lessons?: string[] }): string {
  const { maxCommands } = opts;
  const extra: string[] = [];
  if (opts.primer?.trim()) extra.push('', 'RULES PRIMER (extra, read carefully):', opts.primer.trim());
  if (opts.lessons?.length) extra.push('', 'LESSONS FROM YOUR PREVIOUS GAMES (follow them):', ...opts.lessons.map((l, i) => `${i + 1}. ${l}`));
  return [
    `You are the computer commander of the "${opts.side}" side in a real-time tower-defense / RTS game against a human player.`,
    '',
    'RULES (brief):',
    '- Tile map, x to the right, y down. Each side has an HQ; whoever loses the HQ loses the game.',
    '- Units appear at your spawn points and march to the opponent HQ (road units use roads, ground units go cross-country, aircraft fly straight), shooting whatever is in range.',
    '- Towers shoot units in range. Towers and some units need ammo: factories produce ammo (it costs money per round) and trucks deliver it. Factories are automatic by default: they make every type they can, by demand; setProduction with an ammo id pins one type, null returns to automatic. A tower without ammo is useless.',
    '- dps maps give damage per second against armor classes. Only weapons with dps against airArmor classes can hit aircraft. Units of the opponent have armor classes listed in enemy.byArmor.',
    '- Money comes from passive income, kill bounties and income buildings (buildings with "income", e.g. extractors). One with "res" must stand on a resource deposit:',
    '  build it only at spots.resource (top-left tiles for that def). They pay for themselves in a few minutes: take your free deposits early. Everything',
    '  (towers, buildings, units, research, upgrades) costs money; unaffordable commands are rejected. Damaged structures repair themselves for money.',
    '- Research = global upgrades; if needsLab is true you need a finished lab building first.',
    '- If "role" is present you may do only part of the game: role "structures" = build / sell / upgrade / research only (never spawnUnit or orderUnits:',
    '  spend on towers and their upgrades); role "units" = never build (spend on units, orders, research, upgrades of what you already have).',
    '- If "infiniteAmmo" is true, weapons never run dry and fuel is off: ignore ammo, ammoNeed, factories and fuel.',
    '- A unit with "needs" (e.g. barracks, airfield) is launched from one of my finished buildings of that def: fromId = an id from launch[needs]',
    '  (spread units over them). launch[needs] = [] means I have none: build one first (if it is in buildings). Units without "needs" use a spawnId from spawns.',
    '- If "fuel" is present, units with a "fuel" tank burn fuel while moving (aircraft all the time; out of fuel: ground units stop, aircraft crash).',
    '  Fuel is the ammo type fuel.type: a factory producing it (a refinery; automatic mode includes it) must keep producing it, trucks deliver it, units refuel at factories/depots/airfields.',
    '  Never pin the refinery to another type while I have fuel units (fuel.units); fuel.makers = 0 means build a refinery before sending fuel units.',
    '- Unit orders (orderUnits, ids from mine.squads): matchSpeed = the group moves at its slowest member\'s speed (tanks keep their infantry screen);',
    '  entrench at x,y = units with ab "entrench" dig in there (within a few tiles) and hold (damage taken reduced); ambush = the same, but they hold fire until',
    '  the trigger (enemy armorClasses / unitIds, minCount in range) and stay hidden if their ab has "camouflage" (research); guard = stay by my structure',
    '  and fight what it sees; resume = back to the normal attack.',
    '  move x,y = go there and hold (attack:true = attack-move: stop and fight what it meets, false = only return fire); hold = stand and fight here;',
    '  resupply = go to a base, refill ammo / fuel / hp, then come back. Route a strike through the lanes waypoints "w" (cheaper "c" and fewer enemy towers "t" are better;',
    '  switch lane after a failed push), then resume; recall units with move attack:true when my HQ is hit (enemy.groups near=true). spawnUnit hold:true = the new unit waits',
    '  where it appears (stage a group, then send it together; in an RTS world (state has "rts") a new unit without hold / guard / rally holds at its launch point anyway, march:true makes it go to fight at once). queue = a build / research / spawnUnit / upgradeEntity cmd that runs when affordable (see "queue" in the state, max 10); unqueue by index.',
    '- Phase 13 (state has "rts"): rts.crews = a building / tower is built only while builders (units with ab "build", e.g. infantry) work at the site (structure crew "n/crew"),',
    '  and needs materials from trucks; order them with construct siteId (an own unfinished structure). Build anywhere: spots.field = field depots (x,y,k = places along "route" from my HQ',
    '  towards the enemy; put one behind the advancing army so units can resupply), spots.nest = camouflaged towers (hidden until they fire) beside the enemy supply route.',
    '  rts.prod = units are made over time: spawnUnit costs money at once and joins "production" (unit@site:seconds left, a site makes one at a time); cancelProduction index = refund.',
    '  attack targetId = focus a visible enemy entity (enemy.bldgs: hq / factory / depot ids; enemy.trucks [id,x,y] = their supply units: hunt them with fast units).',
    '',
    'STATE you receive each turn (JSON): time (s), money, income/s, mine.structures (id, def, x, y, hp % (missing = 100), ammo %, attacked, factory producing (null = automatic)/stock %), mine.units, mine.squads (my ground unit groups: x, y, ids, types, dug), lanes (attack routes: waypoint w, cost c, enemy tower cost t), queue (my queued commands),',
    'enemy (the human: visible units, clusters "groups" with near=true when inside your zone, towers, antiAir count), spots (free build tiles: spots.tower ranked by covered enemy traffic',
    '"s", spots.base near your HQ, spots.building top-left tiles per footprint, spots.resource deposit tiles per extractor def), towers/buildings/units you can buy (cost, dps, hp, range; units: needs, fuel tank, ab = orders it can take),',
    'research, localUpgrades, ammoNeed, spawns, launch (my launch buildings by def), fuel (when fuel is on: my fuel units / low / dry, stock in stores, refineries making / existing).',
    '',
    'COMMANDS (your side is implied; use only ids and tiles from the state):',
    '  {"type":"build","defId":"<tower or building id>","x":<int>,"y":<int>}   x,y = top-left tile, pick from spots',
    '  {"type":"spawnUnit","unitId":"<unit id>","spawnId":"<one of spawns>"}   units without "needs"',
    '  {"type":"spawnUnit","unitId":"<unit id>","fromId":<id from launch[needs]>}   units with "needs"',
    '  {"type":"research","upgradeId":"<research id>"}',
    '  {"type":"setProduction","entityId":<factory id>,"ammoTypeId":"<ammo id from produces>" (pin) or null (automatic)}',
    '  {"type":"setStockTypes","entityId":<depot / airfield id>,"types":["<ammo id>",...] or null (automatic)}   a store keeps only these types (a forward depot: fuel + the shells of my tanks)',
    '  {"type":"setBuildingRally","entityId":<barracks / airfield id>,"x":<n>,"y":<n>} (or no x,y = clear)   units it makes walk to that point',
    '  {"type":"upgradeEntity","entityId":<structure id>,"upgradeId":"<local upgrade id>"}',
    '  {"type":"sell","entityId":<structure id>}',
    '  {"type":"queue","cmd":{<build | research | spawnUnit | upgradeEntity as above>}}  {"type":"unqueue","index":<n>}   ("hold":true may be added to spawnUnit)',
    '  {"type":"orderUnits","ids":[<unit ids>],"order":{"type":"matchSpeed"|"resume"|"hold"|"resupply"} | {"type":"move","x":<n>,"y":<n>,"attack":<bool>} | {"type":"speed","limit":<tiles/s> or null}',
    '      | {"type":"entrench","x":<n>,"y":<n>} | {"type":"ambush","x":<n>,"y":<n>,"trigger":{"armorClasses":[...],"unitIds":[...],"minCount":<int>}} | {"type":"guard","targetId":<structure id>}',
    '      | {"type":"attack","targetId":<enemy entity id>} | {"type":"construct","siteId":<own unfinished structure id>}}   {"type":"cancelProduction","index":<n in production>}',
    `At most ${maxCommands} commands per turn; their total cost must fit your money. Keep ~40 money for ammo production. An empty list is fine when saving up.`,
    '',
    'UNITS YOU BUY STAY WHERE THEY APPEAR (in an RTS world they hold at the building) and do nothing until you give them orders: every few turns send orderUnits for the ids in mine.squads',
    '(group them, matchSpeed, then move attack:true / entrench toward the enemy) or set a setBuildingRally point. Units that ran low on ammo / fuel retreat to rearm and, after rearming, attack-move back to where they left; a held unit helps friends under fire within ~8 tiles.',
    'Airfields stock fuel and their planes\' ammo by themselves. Build ONLY at tiles listed in spots.* (a build that is not on a listed spot is rejected as occupied / out of zone); extractors only on spots.resource and only once per deposit: never repeat a build that was rejected.',
    'GOOD PLAY: extractors on free deposits early; build anti-air near the HQ when the enemy has aircraft; build towers strong against the armor you see on spots with high "s" when enemy groups are near;',
    'leave factories on automatic (pin a type only for a big shortfall in ammoNeed, then unpin); attack in groups (several units in one turn) rather than one by one; research when rich.',
    '',
    ...extra,
    '',
    `PERSONALITY: ${opts.personality.trim() || 'a confident, sarcastic veteran general who enjoys mocking the opponent'}`,
    '',
    'Reply with ONLY a JSON object, no prose, no markdown:',
    '{"commands":[...],"say":"..."}',
    `"say" is a short (under 120 characters) snarky message to the human opponent, written in ${opts.language || 'Russian'}, in character. Talk only now and then (roughly every third turn, or when something notable happens); otherwise use "". Never repeat earlier messages.`,
  ].join('\n');
}

/** The view without the parts only the scripted army plan uses (keeps prompts small). */
function promptView(view: AiView): unknown {
  const { rally: _r, logi: _l, ...rest } = view;
  const { army: _a, ...mine } = view.mine;
  return { ...rest, mine };
}

/** JSON schema for response_format (ids from the view enumerated so constrained decoding picks valid ones). */
function replySchema(view: AiView, max: number): Record<string, unknown> {
  const e = (ids: string[]) => (ids.length ? { type: 'string', enum: ids } : { type: 'string' });
  const variants: Record<string, unknown>[] = [
    { type: 'object', properties: { type: { const: 'build' }, defId: e([...view.towers.map((t) => t.id), ...view.buildings.map((b) => b.id)]), x: { type: 'integer' }, y: { type: 'integer' } }, required: ['type', 'defId', 'x', 'y'] },
  ];
  // spawnUnit: only units I can launch now; those with a launch building take fromId instead of spawnId
  const fromSpawn = view.units.filter((u) => !u.needs).map((u) => u.id);
  const fromBuilding = view.units.filter((u) => u.needs && view.launch[u.needs]?.length);
  if (fromSpawn.length && view.spawns.length) {
    variants.push({ type: 'object', properties: { type: { const: 'spawnUnit' }, unitId: e(fromSpawn), spawnId: e(view.spawns), hold: { type: 'boolean' }, march: { type: 'boolean' } }, required: ['type', 'unitId', 'spawnId'] });
  }
  if (fromBuilding.length) {
    const ids = [...new Set(fromBuilding.flatMap((u) => view.launch[u.needs!]))];
    variants.push({ type: 'object', properties: { type: { const: 'spawnUnit' }, unitId: e(fromBuilding.map((u) => u.id)), fromId: { type: 'integer', enum: ids }, hold: { type: 'boolean' }, march: { type: 'boolean' } }, required: ['type', 'unitId', 'fromId'] });
  }
  variants.push(
    { type: 'object', properties: { type: { const: 'setProduction' }, entityId: { type: 'integer' }, ammoTypeId: { type: ['string', 'null'] } }, required: ['type', 'entityId', 'ammoTypeId'] },
    { type: 'object', properties: { type: { const: 'setStockTypes' }, entityId: { type: 'integer' }, types: { type: ['array', 'null'], items: { type: 'string' } } }, required: ['type', 'entityId', 'types'] },
    { type: 'object', properties: { type: { const: 'setBuildingRally' }, entityId: { type: 'integer' }, x: { type: ['number', 'null'] }, y: { type: ['number', 'null'] } }, required: ['type', 'entityId'] },
    { type: 'object', properties: { type: { const: 'upgradeEntity' }, entityId: { type: 'integer' }, upgradeId: e(view.localUpgrades.map((u) => u.id)) }, required: ['type', 'entityId', 'upgradeId'] },
    { type: 'object', properties: { type: { const: 'sell' }, entityId: { type: 'integer' } }, required: ['type', 'entityId'] },
    { type: 'object', properties: { type: { const: 'queue' }, cmd: { type: 'object', properties: { type: { type: 'string', enum: ['build', 'research', 'spawnUnit', 'upgradeEntity'] } }, required: ['type'] } }, required: ['type', 'cmd'] },
    { type: 'object', properties: { type: { const: 'unqueue' }, index: { type: 'integer' } }, required: ['type', 'index'] },
    { type: 'object', properties: { type: { const: 'cancelProduction' }, index: { type: 'integer' } }, required: ['type', 'index'] },
  );
  const myUnitIds = view.mine.squads.flatMap((q) => q.ids);
  if (myUnitIds.length) {
    variants.push({ type: 'object', properties: {
      type: { const: 'orderUnits' }, ids: { type: 'array', items: { type: 'integer', enum: myUnitIds } },
      order: { type: 'object', properties: {
        type: { type: 'string', enum: ['speed', 'matchSpeed', 'entrench', 'ambush', 'guard', 'resume', 'move', 'hold', 'resupply', 'attack', 'construct'] },
        siteId: { type: 'integer' }, limit: { type: ['number', 'null'] }, x: { type: 'number' }, y: { type: 'number' }, attack: { type: 'boolean' }, targetId: { type: 'integer' },
        trigger: { type: 'object', properties: { armorClasses: { type: 'array', items: { type: 'string' } }, unitIds: { type: 'array', items: { type: 'string' } }, minCount: { type: 'integer' } } },
      }, required: ['type'] },
    }, required: ['type', 'ids', 'order'] });
  }
  if (view.research.length) {
    variants.push({ type: 'object', properties: { type: { const: 'research' }, upgradeId: e(view.research.map((r) => r.id)) }, required: ['type', 'upgradeId'] });
  }
  return {
    type: 'object',
    properties: { commands: { type: 'array', maxItems: max, items: { anyOf: variants } }, say: { type: 'string' } },
    required: ['commands', 'say'],
  };
}

// ---------------------------------------------------------------- controller

export interface LlmAiOptions {
  side: Side;
  /** live simulation, read-only (validation of commands) */
  sim: AiSimRef;
  settings: Pick<AiSettings, 'endpoint' | 'model' | 'apiKey' | 'language' | 'timeoutMs'>;
  transport?: HttpTransport;
  /** used when the model fails (default: a ScriptedAi with the same language) */
  fallback?: AiController;
  maxCommands?: number;
  temperature?: number;
  /** extra fields merged into the chat request body (e.g. { reasoning_effort: 'none' } for local reasoning models) */
  extraBody?: Record<string, unknown>;
  /** extra rules text appended to the system prompt (default none) */
  primer?: string;
  /** lessons from earlier games, listed in the system prompt (default none) */
  lessons?: string[];
}

export class LlmAi implements AiController {
  private busy = false;
  private useResponseFormat = true;
  private model: string;
  private history: string[] = [];
  private readonly transport: HttpTransport;
  private readonly fallback: AiController;
  private readonly max: number;
  /** last raw reply text (debugging) */
  lastReply = '';

  constructor(private opts: LlmAiOptions) {
    this.transport = opts.transport ?? defaultTransport();
    this.fallback = opts.fallback ?? new ScriptedAi({ language: opts.settings.language });
    this.max = opts.maxCommands ?? LLM_MAX_COMMANDS;
    this.model = opts.settings.model;
  }

  get inFlight(): boolean {
    return this.busy;
  }

  async think(view: AiView): Promise<AiDecision> {
    if (this.busy) return { commands: [], meta: { source: 'llm', error: 'previous request still running' } };
    this.busy = true;
    const t0 = Date.now();
    const timeoutMs = this.opts.settings.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        this.ask(view, timeoutMs),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new TimeoutError(timeoutMs)), timeoutMs + 500); }),
      ]);
      this.lastReply = reply;
      const parsed = parseLlmReply(reply);
      const { commands, dropped } = validateAiCommands(parsed.commands, this.opts.sim, this.opts.side, this.max);
      if (parsed.say) {
        this.history.push(parsed.say);
        if (this.history.length > 3) this.history.shift();
      }
      return { commands, say: parsed.say, meta: { source: 'llm', dropped, latencyMs: Date.now() - t0 } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fb = await this.fallback.think(view);
      return { ...fb, meta: { ...fb.meta, source: 'fallback', error: msg, latencyMs: Date.now() - t0 } };
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }

  private async resolveModel(timeoutMs: number): Promise<string> {
    if (this.model) return this.model;
    const ids = await listModels(this.opts.settings.endpoint, this.opts.settings.apiKey, this.transport, Math.min(timeoutMs, 8000));
    const m = ids.find((id) => !/embed/i.test(id));
    if (!m) throw new Error('no model configured and the server lists none');
    this.model = m;
    return m;
  }

  /** Sends the chat request; returns the assistant message text. */
  private async ask(view: AiView, timeoutMs: number): Promise<string> {
    const { settings, side, sim } = this.opts;
    const model = await this.resolveModel(timeoutMs);
    const system = buildSystemPrompt({ side, personality: sim.world.ai.personality, language: settings.language, maxCommands: this.max, primer: this.opts.primer, lessons: this.opts.lessons });
    const prev = this.history.length ? `\nYour previous messages (do not repeat): ${JSON.stringify(this.history)}` : '';
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: `STATE: ${JSON.stringify(promptView(view))}${prev}\nYour move (JSON only):` },
    ];
    const send = async (withFormat: boolean) => {
      const body: Record<string, unknown> = { model, messages, temperature: this.opts.temperature ?? 0.7, max_tokens: 1500, stream: false, ...(this.opts.extraBody ?? {}) };
      if (withFormat) body.response_format = { type: 'json_schema', json_schema: { name: 'ai_turn', schema: replySchema(view, this.max) } };
      return this.transport({
        url: apiUrl(settings.endpoint, 'chat/completions'), method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(settings.apiKey) },
        body: JSON.stringify(body), timeoutMs,
      });
    };
    let r = await send(this.useResponseFormat);
    if (!r.ok && this.useResponseFormat && r.status >= 400 && r.status < 500 && /response_format|json_schema|schema|grammar/i.test(r.body)) {
      // server doesn't support (this) response_format: retry once in plain mode and remember
      this.useResponseFormat = false;
      r = await send(false);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.body.slice(0, 160)}`);
    let j: { choices?: { message?: { content?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }[]; error?: unknown };
    try {
      j = JSON.parse(r.body);
    } catch {
      throw new Error('server reply is not JSON');
    }
    const choice = j.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim()) return content;
    // some servers (LM Studio + reasoning models with structured output) put the answer in reasoning_content
    const reasoning = choice?.message?.reasoning_content;
    if (typeof reasoning === 'string' && reasoning.trim()) return reasoning;
    if (j.error) throw new Error(`server error: ${JSON.stringify(j.error).slice(0, 160)}`);
    throw new Error(`empty reply${choice?.finish_reason ? ` (finish_reason: ${String(choice.finish_reason)})` : ''}`);
  }
}

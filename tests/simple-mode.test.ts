import { describe, it, expect } from 'vitest';
import worldJson from '../src/content/default-world.json';
import { validateWorld } from '../src/core/validate';
import { Simulation } from '../src/core/sim';
import { roleAllows } from '../src/core/economy';
import type { Role } from '../src/core/schema';
import type { Command, Entity, GameEvent, GameState } from '../src/core/types';
import { quietWorld, runUntil } from './helpers/sim-helpers';
import { ScriptedAi } from '../src/ai/scripted';
import { buildAiView } from '../src/ai/view';
import { validateAiCommands } from '../src/ai/llm';

const rejected = (ev: GameEvent[]) =>
  ev.filter((e): e is Extract<GameEvent, { type: 'commandRejected' }> => e.type === 'commandRejected');
const byDef = (sim: Simulation, defId: string, side = 'player') =>
  Object.values(sim.state.entities).filter((e) => e.defId === defId && e.side === side);

describe('roleAllows', () => {
  const cmds: Command[] = [
    { type: 'build', side: 'player', defId: 'mg', x: 1, y: 1 },
    { type: 'sell', side: 'player', entityId: 1 },
    { type: 'upgradeEntity', side: 'player', entityId: 1, upgradeId: 'u' },
    { type: 'research', side: 'player', upgradeId: 'u' },
    { type: 'spawnUnit', side: 'player', unitId: 'soldier', spawnId: 'p1' },
    { type: 'orderUnits', side: 'player', ids: [1], order: { type: 'resume' } },
    { type: 'setRally', side: 'player', point: null },
    { type: 'releaseSquad', side: 'player' },
    { type: 'setProduction', side: 'player', entityId: 1, ammoTypeId: null },
  ];
  const allowed = (role: Role) => cmds.filter((c) => roleAllows(c, role)).map((c) => c.type);
  it('full allows everything', () => expect(allowed('full')).toEqual(cmds.map((c) => c.type)));
  it('structures never sends or orders units', () =>
    expect(allowed('structures')).toEqual(['build', 'sell', 'upgradeEntity', 'research', 'setProduction']));
  it('units never builds', () =>
    expect(allowed('units')).toEqual(['sell', 'upgradeEntity', 'research', 'spawnUnit', 'orderUnits', 'setRally', 'releaseSquad', 'setProduction']));
});

describe('rules.roles in applyCommand', () => {
  for (const side of ['player', 'enemy'] as const) {
    it(`${side}: structures role rejects spawnUnit, units role rejects build (reason 'role')`, () => {
      const spawnId = side === 'player' ? 'p1' : 'e1';
      const bx = side === 'player' ? 3 : 10;
      const mk = (role: Role) => new Simulation(quietWorld((w) => {
        w.rules = { ...w.rules, startMoney: { player: 1000, enemy: 1000 }, roles: { [side]: role } as never };
      }));
      const s = mk('structures');
      s.enqueue({ type: 'spawnUnit', side, unitId: 'soldier', spawnId });
      s.enqueue({ type: 'build', side, defId: 'mg', x: bx, y: 1 });
      const ev1 = s.run(0.1);
      expect(rejected(ev1).map((r) => [r.command.type, r.reason])).toEqual([['spawnUnit', 'role']]);
      expect(byDef(s, 'mg', side)).toHaveLength(1);
      expect(byDef(s, 'soldier', side)).toHaveLength(0);

      const u = mk('units');
      u.enqueue({ type: 'spawnUnit', side, unitId: 'soldier', spawnId });
      u.enqueue({ type: 'build', side, defId: 'mg', x: bx, y: 1 });
      const ev2 = u.run(0.1);
      expect(rejected(ev2).map((r) => [r.command.type, r.reason])).toEqual([['build', 'role']]);
      expect(byDef(u, 'soldier', side)).toHaveLength(1);
      expect(u.state.sides[side].money).toBe(990);
    });
  }

  it('the other side is unaffected; wave builds still happen for a units-role side', () => {
    const sim = new Simulation(quietWorld((w) => {
      w.rules = { ...w.rules, startMoney: { player: 1000, enemy: 1000 }, roles: { player: 'structures', enemy: 'units' } };
      w.waves = [{ at: 0.5, spawnId: 'e1', groups: [], builds: [{ defId: 'mg', x: 10, y: 1 }] }];
    }));
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'soldier', spawnId: 'e1' });
    sim.enqueue({ type: 'build', side: 'player', defId: 'mg', x: 3, y: 1 });
    const ev = sim.run(1);
    expect(rejected(ev)).toEqual([]);
    expect(byDef(sim, 'mg', 'enemy')).toHaveLength(1);
  });
});

function demo(mod: (json: any) => void = () => {}) {
  const json: any = structuredClone(worldJson);
  mod(json);
  const r = validateWorld(json);
  if (!r.ok || !r.world) throw new Error(r.errors.join('\n'));
  return r.world;
}

describe('rules.infiniteAmmo', () => {
  it('a tower with no ammo still fires and never spends', () => {
    const sim = new Simulation(quietWorld((w) => {
      w.rules = { ...w.rules, infiniteAmmo: true, startMoney: { player: 0, enemy: 100 } };
      w.map!.structures!.push({ defId: 'mg', side: 'player', x: 6, y: 4 });
    }));
    const mg = byDef(sim, 'mg')[0];
    expect(mg.ammo).toEqual({});
    sim.enqueue({ type: 'spawnUnit', side: 'enemy', unitId: 'soldier', spawnId: 'e1' } as Command);
    const ev = runUntil(sim, 20, (e) => e.some((x) => x.type === 'shot' && x.sourceId === mg.id));
    expect(ev.some((x) => x.type === 'shot' && x.sourceId === mg.id)).toBe(true);
    expect(ev.some((x) => x.type === 'outOfAmmo')).toBe(false);
    expect(mg.ammo).toEqual({});
  });

  it('demo world: no ammo / fuel anywhere, factories idle, no ammo deliveries, no ammo/fuel retreats', () => {
    const world = demo((j) => { j.rules.infiniteAmmo = true; j.rules.repair.enabled = false; j.rules.construction.materials = false; }); // (repairs cost money; materials are the one thing trucks still carry in infinite-ammo worlds, 13e)
    expect(world.rules.fuel.enabled).toBe(true); // the rule is set in the world but ignored
    const sim = new Simulation(world, 3);
    const money0 = sim.state.sides.player.money;
    const ev = sim.run(240);
    const ents: Entity[] = Object.values(sim.state.entities);
    for (const e of ents) {
      expect(e.fuel).toBeUndefined();
      const kind = e.kind === 'building' ? sim.defs.buildings.get(e.defId)?.kind : null;
      if (kind !== 'factory' && kind !== 'depot' && kind !== 'airfield') expect(e.ammo).toEqual({});
    }
    for (const f of ents.filter((e) => sim.defs.buildings.get(e.defId)?.kind === 'factory')) expect(f.ammo).toEqual({});
    expect(ev.some((e) => e.type === 'delivered')).toBe(false);
    expect(ev.some((e) => e.type === 'outOfAmmo' || e.type === 'outOfFuel')).toBe(false);
    expect(ev.some((e) => e.type === 'retreat' && e.reason !== 'hp')).toBe(false);
    expect(ev.some((e) => e.type === 'shot')).toBe(true);
    // No production spending: an idle player's money only grows (income, extractors, bounties).
    expect(sim.state.sides.player.money).toBeGreaterThanOrEqual(money0 + world.rules.income.player * 240 - 1);
  });

  it('save / load round-trip stays identical', () => {
    const world = demo((j) => { j.rules.infiniteAmmo = true; j.rules.roles = { player: 'structures', enemy: 'units' }; });
    const a = new Simulation(world, 5);
    a.run(60);
    const b = Simulation.fromState(world, JSON.parse(JSON.stringify(a.state)) as GameState);
    const evA = a.run(60), evB = b.run(60);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
    expect(JSON.stringify(evB)).toBe(JSON.stringify(evA));
  });
});

describe('AI respects roles', () => {
  // ScriptedAi playing both sides of the demo world for a while (with plenty of money): every command it issues must be allowed.
  for (const [role, banned] of [['structures', ['spawnUnit', 'orderUnits', 'setRally', 'releaseSquad']], ['units', ['build']]] as const) {
    it(`a '${role}' ScriptedAi never issues ${banned.join(' / ')} and spends on what its role allows`, () => {
      const world = demo((j) => { j.rules.infiniteAmmo = true; j.rules.roles = { player: role, enemy: role }; });
      const sim = new Simulation(world, 2);
      const ais = { player: new ScriptedAi({ tauntChance: 0 }), enemy: new ScriptedAi({ tauntChance: 0 }) };
      const issued: Command[] = [];
      for (let t = 0; t < 300; t += 10) {
        for (const side of ['player', 'enemy'] as const) {
          sim.state.sides[side].money = Math.max(sim.state.sides[side].money, 1500);
          const view = buildAiView(sim, side);
          expect(view.role).toBe(role);
          for (const c of ais[side].decide(view).commands) { issued.push(c); sim.enqueue(c); }
        }
        const ev = sim.run(10);
        expect(rejected(ev).filter((r) => r.reason === 'role')).toEqual([]);
      }
      expect(issued.filter((c) => (banned as readonly string[]).includes(c.type))).toEqual([]);
      const spent = issued.map((c) => c.type);
      if (role === 'structures') expect(spent).toContain('build');
      else expect(spent).toContain('spawnUnit');
    });
  }

  it('LLM command validation drops what the role forbids', () => {
    const world = demo((j) => { j.rules.roles = { player: 'full', enemy: 'structures' }; });
    const sim = new Simulation(world, 1);
    const { commands, dropped } = validateAiCommands([{ type: 'spawnUnit', unitId: 'infantry', spawnId: 'x' }, { type: 'research', upgradeId: 'research_better_optics' }], sim, 'enemy');
    expect(commands.map((c) => c.type)).toEqual(['research']);
    expect(dropped[0]).toMatch(/role/);
  });
});

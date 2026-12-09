/**
 * Minimal valid world for tests. 16x10 map, road along row 5 left→right,
 * player HQ top-left (0,3), enemy HQ bottom-right (14,6).
 *
 *     0123456789012345
 *  0  ................
 *  1  ....#...........
 *  2  ....#.....~~....
 *  3  HH............#.
 *  4  HH..............
 *  5  ================
 *  6  ..............HH
 *  7  ......##......HH
 *  8  ................
 *  9  ................
 */
import type { World, WorldInput } from '../../src/core/schema';
import { validateWorld } from '../../src/core/validate';

export const TINY_ROWS = [
  '................',
  '....#...........',
  '....#.....~~....',
  '..............#.',
  '................',
  '================',
  '................',
  '......##........',
  '................',
  '................',
];

export function tinyWorldInput(): WorldInput {
  return {
    formatVersion: 1,
    meta: { name: 'tiny' },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'bullet', name: 'Bullet', damage: 10 }],
    weapons: [{
      id: 'rifle', name: 'Rifle', range: 4, reloadTime: 1, accuracy: 0.8,
      ammoTypes: ['bullet'], targets: ['ground'],
    }],
    towers: [{
      id: 'mg', name: 'MG Tower', cost: 100, hp: 100, armorClass: 'light',
      detectionRange: 5, weapons: ['rifle'], ammoCapacity: 50,
    }],
    units: [{
      id: 'soldier', name: 'Soldier', cost: 10, hp: 20, armorClass: 'light',
      detectionRange: 4, weapons: ['rifle'], infiniteAmmo: true,
      movement: 'road', speed: 1, bounty: 5,
    }],
    buildings: [{
      id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 500, armorClass: 'light',
      detectionRange: 0, w: 2, h: 2,
    }],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4a7' },
      { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, buildable: false, color: '#aa9' },
      { id: 'rock', char: '#', name: 'Rock', groundCost: null, buildable: false, color: '#666' },
      { id: 'water', char: '~', name: 'Water', groundCost: null, buildable: false, color: '#36c' },
    ],
    map: {
      width: 16,
      height: 10,
      rows: [...TINY_ROWS],
      spawns: [
        { id: 'p1', side: 'player', x: 0.5, y: 5.5 },
        { id: 'e1', side: 'enemy', x: 15.5, y: 5.5 },
      ],
      structures: [
        { defId: 'hq', side: 'player', x: 0, y: 3 },
        { defId: 'hq', side: 'enemy', x: 14, y: 6 },
      ],
      buildZones: [
        { side: 'player', rect: { x: 0, y: 0, w: 8, h: 10 } },
        { side: 'enemy', rect: { x: 8, y: 0, w: 8, h: 10 } },
      ],
    },
    waves: [{ at: 5, spawnId: 'e1', groups: [{ unitId: 'soldier', count: 3 }] }],
  };
}

export function tinyWorld(): World {
  const r = validateWorld(tinyWorldInput());
  if (!r.ok || !r.world) throw new Error(`tiny world invalid:\n${r.errors.join('\n')}`);
  return r.world;
}

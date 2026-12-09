You command ONE side in a two-sided match. The opponent is another AI model, not a human. WIN = destroy the enemy HQ (no other way: clearing the scripted waves does not win). You lose if your HQ dies. A match is capped at 30 game minutes; undecided = draw, so be proactive.

MAP / TEMPO
- 64x36 tiles. Player HQ is far left, enemy HQ far right; a river with three roads (north, centre, south) lies between. You may build only inside your own build zone (your half). Spawned units walk the roads to the enemy HQ on their own and fight what they meet.
- The game is paused while you think; you act every ~20 s of game time. Do something useful EVERY turn if money allows: idle money is wasted. Do not spam duplicates of the same structure on the same turn.
- Scripted enemy-type waves of infantry/APCs/aircraft may keep attacking the "player" side in addition to the other AI: the player side needs real defence early.

ECONOMY
- Income = passive per second + extractors (build ONLY on spots.resource; each pays back in a few minutes: take every free deposit first) + kill bounties. Everything costs money; commands you cannot afford are dropped. Keep ~40 spare for ammo.
- Factories (ammo_factory, munitions_plant, refinery) make ammo automatically by demand and spend money per round. Leave them on automatic. A tower with no ammo is a dead weight; trucks (auto-spawned per factory) carry ammo to towers and units. Depots store ammo near the front.
- Trucks only serve targets within ~40 path tiles of a factory/depot and avoid places where trucks got shot. Build a depot near distant towers, and defend your trucks.
- Fuel: tanks and aircraft burn fuel; the refinery produces it. No refinery = tanks/aircraft stall or crash. Build a refinery BEFORE sending tanks or planes, and never pin a factory to a non-fuel ammo while fuel units live.
- Damaged structures repair themselves for money; units with low ammo/fuel/hp retreat to rearm automatically and then return.

BUILDING AND UNITS
- Towers: mg_nest (cheap, anti-infantry), cannon_tower (all-round vs ground armour), flak_tower (anti-air), missile_tower (needs research_missiles + lab). Place towers on spots.tower with high s (enemy traffic) and near roads your trucks can reach.
- Structures that unlock things: barracks (infantry, apc, tank, buggy), airfield (needs research_airfield; planes, bombers, drones, supply heli), lab (needed for research). Units with a "needs" must be launched with fromId = id from launch[needs]; others use spawnId from spawns. Build the launch building first (launch[needs] = [] means you have none).
- Units cost money each and are consumed in the fight; they only win if sent in a GROUP (several spawnUnit commands in one turn, or let them accumulate). Tanks are strong but need shells + fuel. Aircraft ignore roads and can hit the HQ if the enemy has little anti-air (flak_tower / aa research).
- Raiders (buggy, stealth_drone) hunt trucks, factories and depots: good for starving enemy towers of ammo.

ORDERS (orderUnits with ids from mine.squads)
- matchSpeed: group moves at its slowest member (keeps tanks and infantry together). entrench x,y: dig in (needs ab "entrench"); damage taken is reduced; resume to leave. ambush x,y + trigger: dig in and hold fire until trigger enemies come in range, hidden if the unit has camouflage (research_camouflage). Excellent on a road the enemy waves use. guard targetId: units stay by one of your structures, fight and repair it.

RESEARCH
- Global upgrades via lab: aa_shells, missiles, airfield, aviation, heli_logistics, better_optics, fast_factory, camouflage. Local upgrades (upgradeEntity) buff single towers cheaply. Research when rich, not before basic defence and extractors.

STRATEGY HINTS
- Opening: extractors, a few towers on the high-s road spots, then barracks/lab. Keep factories running. Midgame: scout the enemy composition (enemy.byArmor, antiAir) and counter it: flak vs aircraft, cannons vs armour, mg vs infantry.
- To win you must kill the enemy HQ: mass a strong combined group (tanks + apcs + infantry with enough fuel/ammo) or an air strike against weak anti-air, then keep reinforcing. Pure defence never wins.
- Read rejections and your own earlier mistakes; do not repeat commands that were dropped (cannot place, locked, cannot afford).
- "say" is only banter, short, in English.

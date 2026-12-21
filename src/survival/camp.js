'use strict';

const { Vec3 } = require('vec3');
const { canSleepNow, isOverworld } = require('./night-survival');
const { safeFeet } = require('./threats');

const KEY = 'survival_camp_v1';
const WALL = /^(?:dirt|cobblestone|[a-z_]+_planks)$/;
const DOOR = /^(?!iron_)[a-z_]+_door$/;
const SPACE = /^(?:air|cave_air|short_grass|fern)$/;
const TURNS = [[0, 1], [1, 0], [0, -1], [-1, 0]];
const jsonPoint = p => ({ x: p.x, y: p.y, z: p.z });
const point = p => new Vec3(p.x, p.y, p.z);
const open = block => [true, 'true'].includes(block?.getProperties?.().open ?? block?._properties?.open);
const atFeet = (bot, p) => bot.entity.position.floored().equals(p);
const campWalk = (bot, p, label) => ({ key: `camp:walk:${p}`, label, tool: 'move_to', timeoutMs: 20000,
  args: { ...jsonPoint(p), range: 0.5, walkOnly: true }, verify: () => atFeet(bot, p) });

function layout(camp) {
  const inside = point(camp.inside);
  const [dx, dz] = TURNS[camp.turn];
  const offset = (forward, side) => inside.offset(forward * dx - side * dz, 0, forward * dz + side * dx);
  const door = offset(1, 0);
  const staging = offset(2, 0);
  const walls = [offset(-1, 0), offset(0, 1), offset(0, -1)];
  const roof = inside.offset(0, 2, 0);
  return { inside, door, staging, table: offset(2, 1), furnace: offset(2, -1),
    bed: offset(3, 0), bedHead: offset(4, 0),
    walls: [...walls, ...walls.map(p => p.offset(0, 1, 0)), walls[0].offset(0, 2, 0), roof] };
}

function inspectCamp(bot, camp) {
  const map = layout(camp);
  const doorBlock = bot.blockAt(map.door);
  return { ...map, doorBlock, doorOpen: open(doorBlock),
    loaded: [map.inside, map.staging, map.door, ...map.walls].every(p => bot.blockAt(p)),
    shelter: safeFeet(bot, map.inside) && DOOR.test(doorBlock?.name) &&
      bot.blockAt(map.door.offset(0, 1, 0))?.name === doorBlock.name &&
      map.walls.every(p => bot.blockAt(p)?.boundingBox === 'block'),
  };
}

class SurvivalCamp {
  constructor(memory) { this.memory = memory; }

  attach(bot) {
    this.bot = bot;
    this.camp = null;
    try {
      const saved = JSON.parse(this.memory?.getFact?.(KEY) || 'null');
      if (saved?.inside && [saved.inside.x, saved.inside.y, saved.inside.z].every(Number.isInteger) &&
          Number.isInteger(saved.turn) && TURNS[saved.turn]) this.camp = saved;
    } catch { /* An unreadable camp can be replaced after surveying. */ }
  }

  save() {
    this.memory?.rememberFact?.({ key: KEY, topic: 'survival runtime', importance: 1, content: JSON.stringify(this.camp) });
  }

  survey(bot, risk = () => 0) {
    const feet = bot.entity.position.floored();
    const dimension = bot.game.dimension;
    for (const [x, z] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const inside = feet.offset(x, 0, z);
      for (let turn = 0; turn < TURNS.length; turn++) {
        const site = { inside: jsonPoint(inside), dimension, turn };
        const map = layout(site);
        const ground = [inside, map.door, map.staging, map.table, map.furnace, map.bed, map.bedHead, ...map.walls.slice(0, 3)];
        if (![...ground, ...map.walls].every(p => !this.memory?.isProtectedPosition?.(p, dimension)?.protected) ||
            ground.some(p => !safeFeet(bot, p) || risk(p) >= 2) ||
            map.walls.some(p => !SPACE.test(bot.blockAt(p)?.name))) continue;
        this.camp = site;
        this.save(); // Save the footprint before placing the first block.
        return;
      }
    }
  }

  current(bot) {
    if (!this.camp || this.camp.dimension !== bot.game?.dimension || !bot.blockAt) return null;
    return inspectCamp(bot, this.camp);
  }

  saveSmelt(args) {
    if (!this.camp) return;
    const next = args ? { inputItem: args.inputItem, outputItem: args.outputItem } : null;
    if (JSON.stringify(this.camp.smelt || null) === JSON.stringify(next)) return;
    this.camp.smelt = next;
    this.save();
  }

  hasStation(bot, type) {
    return this.camp?.dimension === bot.game?.dimension && this.camp?.stations?.[type] === true;
  }

  returnForStation(bot, routine, type) {
    if (!this.hasStation(bot, type)) return null;
    const { staging } = layout(this.camp);
    const distance = staging.distanceTo(bot.entity.position);
    const action = campWalk(bot, staging, `Return to the camp ${type}`);
    return distance > 2.5 && distance <= 80 && routine.ready(action) ? action : null;
  }

  verifyStations(bot, map) {
    const stations = { ...this.camp.stations };
    for (const [name, p] of [['crafting_table', map.table], ['furnace', map.furnace]]) {
      const block = bot.blockAt(p);
      if (block) stations[name] = block.name === name;
    }
    if (JSON.stringify(stations) !== JSON.stringify(this.camp.stations || {})) {
      this.camp.stations = stations;
      this.save();
    }
  }

  action(bot, counts, routine, { urgent }) {
    if (!isOverworld(bot) || !Number.isFinite(bot.time?.timeOfDay)) return null;
    const time = bot.time.timeOfDay;
    const dusk = time >= 11200 || canSleepNow(bot);
    const closest = this.camp && point(this.camp.inside).distanceTo(bot.entity.position);
    if (!this.camp && !routine.biome?.underground && this.memory?.rememberFact && (counts.crafting_table || dusk || Object.keys(counts).some(n => /_planks$/.test(n))) &&
        routine.ready({ key: 'camp:survey' })) {
      this.survey(bot, routine.exploreRisk);
      if (!this.camp) routine.failures.set('camp:survey', routine.now() + 15000);
    }
    const map = this.current(bot);
    if (!map) return null;
    this.verifyStations(bot, map);
    if (map.shelter && !this.camp.shelterProtected && this.memory?.addProtectedZone) {
      this.memory.addProtectedZone({ name: 'survival-camp-refuge', dimension: this.camp.dimension,
        min: map.inside.offset(-1, -1, -1), max: map.inside.offset(1, 2, 1), reason: 'Verified survival shelter' });
      this.camp.shelterProtected = true;
      this.save();
    }
    if ((map.shelter || /_bed$/.test(bot.blockAt(map.bed)?.name || '')) && !this.camp.established) {
      this.camp.established = true;
      this.save();
    }
    const inside = atFeet(bot, map.inside);
    const position = bot.entity.position;
    const station = (name, p) => this.place(bot, name, p);
    const move = (p, label) => campWalk(bot, p, label);
    const door = wantOpen => ({ key: `camp:door:${wantOpen}`, label: wantOpen ? 'Open the camp door' : 'Close the camp door',
      tool: 'activate_block', args: jsonPoint(map.door),
      verify: () => bot.blockAt(map.door)?.name === map.doorBlock?.name && open(bot.blockAt(map.door)) === wantOpen });

    if (inside && map.shelter) {
      if (dusk && !urgent) return map.doorOpen ? door(false) : { hold: true, label: 'Shelter until dawn' };
      return map.doorOpen ? move(map.staging, 'Leave camp') : door(true);
    }
    const bed = /_bed$/.test(bot.blockAt(map.bed)?.name || '');
    const hasBed = Object.keys(counts).some(n => /_bed$/.test(n) && counts[n] > 0);
    if (!dusk && !urgent && this.camp.smelt && position.distanceTo(map.staging) > 2.5 && position.distanceTo(map.staging) <= 80 &&
        (!map.loaded || safeFeet(bot, map.staging)) && routine.ready({ key: `camp:walk:${map.staging}` })) {
      return move(map.staging, 'Return to the camp furnace for the pending batch');
    }
    if (dusk && !urgent) {
      // Set out before monsters spawn. A missing or obstructed route falls through to local recovery.
      const canUseCamp = this.camp.established || map.shelter || bed || hasBed || closest == null || closest <= 12;
      if (canUseCamp && position.distanceTo(map.staging) > 2.5 && position.distanceTo(map.staging) <= 80 &&
          (!map.loaded || safeFeet(bot, map.staging))) {
        if (routine.ready({ key: `camp:walk:${map.staging}` })) return move(map.staging, 'Return to camp before nightfall');
      }
      if (map.loaded && position.distanceTo(map.staging) <= 3) {
        if ((bed || hasBed) && canSleepNow(bot)) {
          const action = { key: 'camp:sleep', label: 'Sleep at camp', tool: 'sleep_in_bed', timeoutMs: 30000,
            args: { maxDistance: 8, wakeOnTimeout: true, campBed: { foot: jsonPoint(map.bed), head: jsonPoint(map.bedHead) } } };
          if (routine.ready(action)) return action;
        }
        if (map.shelter) return map.doorOpen ? move(map.inside, 'Enter the camp shelter') : door(true);
      }
    }
    if (!map.loaded || urgent || position.distanceTo(map.staging) > 5) return null;
    for (const [name, p] of [['crafting_table', map.table], ['furnace', map.furnace]]) {
      if (counts[name] && routine.ready({ key: `camp:place:${p}` })) {
        const action = station(name, p);
        if (action) return action;
      }
    }
    if (map.shelter || bed || !safeFeet(bot, map.staging) || !safeFeet(bot, map.inside)) return null;
    if (!dusk && !counts.wooden_pickaxe && !Object.keys(counts).some(n => /_pickaxe$/.test(n))) return null;
    const missing = map.walls.filter(p => bot.blockAt(p)?.boundingBox !== 'block');
    const doorItem = Object.keys(counts).find(n => DOOR.test(n) && counts[n] > 0);
    const doorInWorld = DOOR.test(map.doorBlock?.name);
    const material = Object.keys(counts).find(n => WALL.test(n) &&
      counts[n] > (!doorItem && !doorInWorld && n.endsWith('_planks') ? 6 : 0));
    if (!doorInWorld && !doorItem && !routine.automaticCraftingPaused) {
      const planks = Object.keys(counts).find(n => n.endsWith('_planks') && counts[n] >= 6 &&
        bot.registry?.itemsByName?.[n.replace(/_planks$/, '_door')]);
      if (planks && (dusk || material || missing.length === 0) && bot.blockAt(map.table)?.name === 'crafting_table') {
        const itemName = planks.replace(/_planks$/, '_door');
        return { key: `craft:${itemName}`, label: 'Craft a door for the camp shelter', tool: 'craft_item', args: { itemName, count: 1 } };
      }
    }
    if (inside && !map.shelter) return move(map.staging, 'Step outside to finish the camp shelter');
    if (material && missing.length && (dusk || doorItem || missing.length <= counts[material])) {
      return this.place(bot, material, missing[0]);
    }
    if (!missing.length && !doorInWorld && doorItem) {
      return safeFeet(bot, map.door) ? this.place(bot, doorItem, map.door) : null;
    }
    if (dusk && !routine.automaticCraftingPaused && (!material || (!doorItem && !doorInWorld))) {
      const log = Object.keys(counts).find(n => counts[n] > 0 && bot.registry?.itemsByName?.[n.replace(/^stripped_/, '').replace(/_(log|wood)$/, '_planks')] && /_(log|wood)$/.test(n));
      if (log) {
        const itemName = log.replace(/^stripped_/, '').replace(/_(log|wood)$/, '_planks');
        return { key: `craft:${itemName}`, label: 'Prepare wood for the camp shelter', tool: 'craft_item', args: { itemName, count: 4 } };
      }
      const supplies = routine.treeAction(bot);
      if (routine.ready(supplies) && supplies.routeTarget?.distanceTo(map.staging) <= 12) return supplies;
    }
    return null;
  }

  place(bot, name, p) {
    if (!SPACE.test(bot.blockAt(p)?.name) || this.memory?.isProtectedPosition?.(p, bot.game.dimension)?.protected) return null;
    return { key: `camp:place:${p}`, label: `Place ${name} at camp`, tool: 'place_block',
      args: { ...jsonPoint(p), blockType: name }, verify: () => bot.blockAt(p)?.name === name };
  }
}

module.exports = { SurvivalCamp, layout };

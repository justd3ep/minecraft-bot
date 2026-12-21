'use strict';

const { goals } = require('mineflayer-pathfinder');
const { isOverworld, canSleepNow } = require('./night-survival');
const { safeFeet } = require('./threats');
const { rankWalkRoutes } = require('./route-probe');
const { readyFoodPoints } = require('./meal-reserve');
const { biomeAt } = require('./biome');
const { villageSigns, villageSupplyChest, usableVillageBed, villageBlockGoal, point, xyz } = require('./village-evidence');

const KEY = 'survival_village_start_v1';
const SCOUT_UNTIL = 10500;
const COMPASS = [[1, 0], [1, 0.7], [0, 1], [-0.7, 1], [-1, 0], [-1, -0.7], [0, -1], [0.7, -1]];
const cell = p => `${Math.floor(p.x / 12)},${Math.floor(p.z / 12)}`;
const validPoint = p => p && [p.x, p.y, p.z].every(Number.isFinite);

class VillageStart {
  constructor(memory, config) { Object.assign(this, { memory, config }); }

  attach() {
    this.state = null;
    this.scan = null;
    this.visited = new Set();
    try {
      const state = JSON.parse(this.memory?.getFact?.(KEY) || 'null');
      if (validPoint(state?.origin) && Number.isInteger(state.day) && Array.isArray(state.chests)) this.state = state;
    } catch { /* A fresh survey is available when saved data cannot be read. */ }
  }

  save() {
    this.memory?.rememberFact?.({ key: KEY, topic: 'survival runtime', importance: 1, content: JSON.stringify(this.state) });
  }

  move(p, job, label, onResult) {
    return { job, action: { key: `village:walk:${p}`, label, tool: 'move_to',
      args: { ...xyz(p), range: 1, walkOnly: true }, timeoutMs: 16000, routeTarget: p, onResult } };
  }

  waypoints(bot, routine, toward) {
    const origin = point(this.state.origin);
    const feet = bot.entity.position.floored();
    const radius = this.config.safety.survivalVillageSearchRadius ?? 384;
    const candidates = [];
    for (const length of toward ? [8, 15] : [22, 14]) {
      for (const [dx, dz] of COMPASS) {
        for (const dy of [0, 1, -1, 2, -2, 3, -3, 4, -4]) {
          const p = feet.offset(Math.round(dx * length), dy, Math.round(dz * length));
          const key = `village:walk:${p}`;
          if (p.distanceTo(origin) > radius || this.visited.has(cell(p)) || !routine.ready({ key }) ||
              !routine.routeReady(bot, key, p) || !safeFeet(bot, p) ||
              this.memory?.isProtectedPosition?.(p, bot.game.dimension)?.protected) continue;
          if (!toward && bot.blockAt(p)?.skyLight < 8) continue;
          const gain = toward ? -p.distanceTo(toward) : p.distanceTo(origin);
          if (toward && p.distanceTo(toward) >= feet.distanceTo(toward) - 1) continue;
          const villageHint = !toward && biomeAt(bot, p)?.village ? 8 : 0;
          candidates.push({ position: p, kind: 'village', goal: new goals.GoalNear(p.x, p.y, p.z, 1),
            score: gain + villageHint - (routine.exploreRisk?.(p) || 0) * 12 });
          break;
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return rankWalkRoutes(bot, candidates)[0]?.position;
  }

  nearby(bot, now) {
    const feet = bot.entity.position;
    if (!this.scan || now - this.scan.at >= 2500 || feet.distanceTo(this.scan.feet) >= 4) {
      const signs = villageSigns(bot, feet, 60);
      const chests = signs.center ? (bot.findBlocks?.({ matching: b => b.name === 'chest', maxDistance: 24, count: 24 }) || [])
        .filter(p => villageSupplyChest(bot, p, this.memory, signs)) : [];
      this.scan = { at: now, feet: feet.clone(), signs, chests };
    }
    return this.scan;
  }

  action(bot, routine, { urgent }) {
    if (this.config.safety.survivalVillageStartEnabled === false || !isOverworld(bot) || !bot.findBlocks ||
        !Number.isFinite(bot.time?.timeOfDay) || !Number.isInteger(bot.time?.day)) return null;
    const { timeOfDay, day } = bot.time;
    if (!this.state) {
      if (timeOfDay >= SCOUT_UNTIL || Object.keys(routine.counts(bot)).some(n => /^(?:iron|diamond|netherite)_pickaxe$/.test(n))) return null;
      this.state = { day, origin: xyz(bot.entity.position.floored()), chests: [] };
      this.save();
    }
    if (this.state.done || day !== this.state.day) return null;
    const { signs, chests } = this.nearby(bot, routine.now());
    if (signs.center && (!this.state.center || point(this.state.center).distanceTo(signs.center) > 36)) {
      this.state.center = xyz(signs.center);
      this.save();
    }
    const center = this.state.center && point(this.state.center);
    if (!center) {
      if (timeOfDay >= SCOUT_UNTIL) {
        this.state.done = true;
        this.save();
        routine.logger?.info?.('[Survival] No village found before dusk. Returning to normal shelter and food work.');
        return null;
      }
      if (urgent) return null;
      const next = this.waypoints(bot, routine);
      if (!next) return null;
      return this.move(next, 'find-village', 'Scout loaded ground for a village', result => {
        if (result.ok) this.visited.add(cell(next));
      });
    }
    const feet = bot.entity.position;
    if (canSleepNow(bot)) {
      const beds = signs.beds.map(block => usableVillageBed(bot, block, this.memory)).filter(Boolean)
        .sort((a, b) => feet.distanceTo(point(a.foot)) - feet.distanceTo(point(b.foot)));
      const target = beds.find(candidate => routine.ready({ key: `village:bed:${point(candidate.foot)}` }) && feet.distanceTo(point(candidate.foot)) <= 24);
      return target ? { job: 'village-sleep', action: { key: `village:bed:${point(target.foot)}`,
        label: 'Sleep in a verified village bed', tool: 'sleep_in_bed', timeoutMs: 30000,
        args: { maxDistance: 24, placeBedIfNeeded: false, wakeOnTimeout: true, campBed: target } } } : null;
    }
    if (timeOfDay >= 12541) return null;
    if (!urgent && feet.distanceTo(center) > 14) {
      const next = this.waypoints(bot, routine, center);
      if (next) return this.move(next, 'reach-village', 'Walk into the village', result => {
        if (result.ok) this.visited.add(cell(next));
      });
    }
    const candidates = chests.filter(p => feet.distanceTo(p) <= 24 && !this.state.chests.includes(p.toString()) &&
      routine.ready({ key: `village:chest:${p}` }) && routine.routeReady(bot, `village:chest:${p}`, p));
    candidates.sort((a, b) => feet.distanceTo(a) - feet.distanceTo(b));
    const chest = rankWalkRoutes(bot, candidates.map(p => ({
      position: p, kind: 'village-chest', goal: villageBlockGoal(bot, p),
    })))[0]?.position;
    if (chest) return { job: 'village-supplies', action: { key: `village:chest:${chest}`, label: 'Check the village chest for starter supplies',
      tool: 'take_village_supplies', args: xyz(chest), routeTarget: chest,
      verify: result => result.checked === true || result.withdrawnCount > 0,
      onResult: result => {
        if (result.checked) {
          this.state.chests.push(chest.toString());
          this.state.chests = this.state.chests.slice(-48);
          this.save();
        }
      } } };
    if (feet.distanceTo(center) <= 20 && signs.beds.length) {
      return { job: 'village-prepare', restock: readyFoodPoints(bot) < (this.config.safety.survivalFoodReserve ?? 24) };
    }
    return null;
  }
}

module.exports = { VillageStart };

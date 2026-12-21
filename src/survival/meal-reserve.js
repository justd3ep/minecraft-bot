'use strict';

const UNREADY_FOOD = /^(?:beef|porkchop|mutton|chicken|rabbit|cod|salmon|potato|rotten_flesh|spider_eye|poisonous_potato|pufferfish|suspicious_stew|chorus_fruit)$/;

function readyFoodValue(bot, name) {
  return UNREADY_FOOD.test(name) ? 0 : (bot.registry?.foodsByName?.[name]?.foodPoints || 0);
}

function readyFoodPoints(bot) {
  return (bot.inventory?.items?.() || []).reduce((sum, item) => sum + readyFoodValue(bot, item.name) * item.count, 0);
}

module.exports = { readyFoodValue, readyFoodPoints };

'use strict';

const WOOL_COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
  'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];

function isOverworld(bot) {
  return /^(?:minecraft:)?overworld$/.test(bot.game?.dimension || '');
}

function canSleepNow(bot) {
  const time = bot.time?.timeOfDay;
  return isOverworld(bot) && ((bot.isRaining && bot.thunderState > 0) || (time >= 12541 && time <= 23458));
}

function sheepWool(bot, sheep) {
  const metadataKeys = bot.registry?.entitiesByName?.sheep?.metadataKeys || [];
  const baby = sheep.metadata?.[metadataKeys.indexOf('baby')];
  const wool = sheep.metadata?.[metadataKeys.indexOf('wool')];
  if (baby || sheep.isBaby || (Number.isInteger(wool) && (wool & 0x10))) return null;
  return Number.isInteger(wool) ? WOOL_COLORS[wool & 15] : undefined;
}

module.exports = { WOOL_COLORS, isOverworld, canSleepNow, sheepWool };

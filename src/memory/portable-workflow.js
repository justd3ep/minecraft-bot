'use strict';

// Only relative resource/recipe operations can transfer between worlds. Never
// infer portability merely by deleting the coordinates from a build/move call.
const ARGUMENTS = {
  collect_blocks: ['blockType', 'count', 'maxDistance', 'finishVein'],
  craft_item: ['itemName', 'count'],
  smelt_item: ['inputItem', 'outputItem', 'count', 'resumeExisting'],
  equip_item: ['itemName', 'destination'], equip_weapon: [], eat_food: ['foodName'],
  hunt_food: ['mobType', 'count', 'maxDistance', 'eatAfter'], collect_items: ['maxDistance', 'itemName'],
};

function isPortableWorkflow(steps) {
  return Array.isArray(steps) && steps.length > 0 && steps.length <= 12 && steps.every(step => {
    const allowed = ARGUMENTS[step.tool];
    const args = step.args || {};
    return allowed && args && !Array.isArray(args) && typeof args === 'object' &&
      Object.entries(args).every(([key, value]) => allowed.includes(key) &&
        ['string', 'number', 'boolean'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value))) &&
      Object.entries(args).every(([key, value]) => {
        if (['count', 'fuelCount'].includes(key)) return Number.isInteger(value) && value > 0 && value <= 512;
        if (key === 'maxDistance') return Number.isFinite(value) && value > 0 && value <= 128;
        if (['finishVein', 'eatAfter', 'resumeExisting'].includes(key)) return typeof value === 'boolean';
        if (key === 'destination') return ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'].includes(value);
        return typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value);
      }) &&
      ({ collect_blocks: ['blockType'], craft_item: ['itemName'], smelt_item: ['outputItem'],
        equip_item: ['itemName'], hunt_food: ['mobType'] }[step.tool] || []).every(key => typeof args[key] === 'string');
  });
}

module.exports = { isPortableWorkflow };

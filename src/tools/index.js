'use strict';

const { ToolRegistry } = require('./registry');
const { createInventoryTools } = require('./inventory');
const { createPerceptionTools } = require('./perception');
const { createMovementTools } = require('./movement');
const { createMiningTools } = require('./mining');
const { createCraftingTools } = require('./crafting');
const { createCombatTools } = require('./combat');
const { createBuildingTools } = require('./building');
const { createClearingTools } = require('./clearing');
const { createSchematicTools } = require('./schematics');
const { createStorageTools } = require('./storage');
const { createInteractionTools } = require('./interaction');
const { createSystemTools } = require('./system');

/**
 * Create and populate the complete validated tool registry for the AI agent.
 */
function createDefaultToolRegistry({ config, logger, memoryManager, autoLearner, getTaskManager, getChatHandler }) {
  const registry = new ToolRegistry({ config, logger });

  registry.registerMany([
    ...createPerceptionTools({ config, memoryManager }),
    ...createInventoryTools({ config }),
    ...createMovementTools({ config, memoryManager }),
    ...createMiningTools({ config, memoryManager, logger }),
    ...createCraftingTools({ memoryManager }),
    ...createCombatTools({ config, memoryManager }),
    ...createBuildingTools({ config, memoryManager, logger }),
    ...createClearingTools({ config, memoryManager, logger }),
    ...createSchematicTools({ config, memoryManager, logger }),
    ...createStorageTools({ config, memoryManager }),
    ...createInteractionTools({ config, memoryManager }),
    ...createSystemTools({
      config,
      memoryManager,
      autoLearner,
      getTaskManager,
      getChatHandler,
      getRegistry: () => registry,
    }),
  ]);

  return registry;
}

module.exports = {
  createDefaultToolRegistry,
};

'use strict';

const { ToolRegistry } = require('./registry');
const { projectsFor } = require('../memory/build-projects');
const { createInventoryTools } = require('./inventory');
const { createPerceptionTools } = require('./perception');
const { createMovementTools } = require('./movement');
const { createMiningTools } = require('./mining');
const { createClearingTools } = require('./clearing');
const { createProjectTools } = require('./projects');
const { createCraftingTools } = require('./crafting');
const { createCombatTools } = require('./combat');
const { createBuildingTools } = require('./building');
const { createSchematicTools } = require('./schematics');
const { createStorageTools } = require('./storage');
const { createInteractionTools } = require('./interaction');
const { createFarmingTools } = require('./farming');
const { createSystemTools } = require('./system');

/**
 * Create and populate the complete validated tool registry for the AI agent.
 */
function createDefaultToolRegistry({ config, logger, memoryManager, autoLearner, getTaskManager, getChatHandler }) {
  projectsFor(memoryManager, config);
  const registry = new ToolRegistry({ config, logger });
  registry.memoryManager = memoryManager;
  registry.projectStore = projectsFor(memoryManager, config);
  registry.refreshWorld = () => {
    const store = projectsFor(memoryManager, config);
    if (registry.projectStore === store) return;
    registry.projectStore = store;
    // Drop server-local plan IDs and closures when the connection target changes.
    registry.registerMany([
      ...createClearingTools({ config, memoryManager, logger }),
      ...createProjectTools({ config, memoryManager, logger }),
      ...createBuildingTools({ config, memoryManager, logger }),
      ...createSchematicTools({ config, memoryManager, logger }),
    ]);
  };

  registry.registerMany([
    ...createPerceptionTools({ config, memoryManager }),
    ...createInventoryTools({ config }),
    ...createMovementTools({ config, memoryManager, logger }),
    ...createMiningTools({ config, memoryManager, logger }),
    ...createClearingTools({ config, memoryManager, logger }),
    ...createProjectTools({ config, memoryManager, logger }),
    ...createCraftingTools({ memoryManager }),
    ...createCombatTools({ config, memoryManager }),
    ...createBuildingTools({ config, memoryManager, logger }),
    ...createSchematicTools({ config, memoryManager, logger }),
    ...createStorageTools({ config, memoryManager }),
    ...createInteractionTools({ config, memoryManager }),
    ...createFarmingTools({ memoryManager }),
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

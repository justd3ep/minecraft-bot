'use strict';

/**
 * Run a single autonomous objective end-to-end against the configured server.
 * Default objective: "Collect 16 oak logs and return to the starting location."
 *
 * Usage:
 *   npm run test:objective
 *   node scripts/run-goal.js "Collect 16 oak logs and return to the starting location."
 */

const { createApplication } = require('../src/index');

const DEFAULT_OBJECTIVE = 'Collect 16 oak logs and return to the starting location.';

async function main() {
  const objective = process.argv.slice(2).join(' ').trim() || DEFAULT_OBJECTIVE;
  const app = await createApplication({
    ...require('../src/utils/config').defaultConfig,
    dashboard: {
      ...require('../src/utils/config').defaultConfig.dashboard,
      enabled: false,
    },
  });

  app.logger.info(`Running autonomous objective: "${objective}"`);

  app.connectionManager.once('bot_ready', ({ bot }) => {
    const pos = bot.entity.position;
    app.memoryManager.saveLocation({
      name: 'base',
      category: 'base',
      dimension: bot.game?.dimension || 'overworld',
      x: pos.x,
      y: pos.y,
      z: pos.z,
      notes: 'Starting location for test objective',
    });

    const task = app.taskManager.enqueueTask({
      instruction: objective,
      requestedBy: 'test_objective_runner',
      priority: 10,
    });

    app.taskManager.on('task_completed', async (finished) => {
      if (finished.id !== task.id) return;
      app.logger.info(`OBJECTIVE COMPLETED: ${finished.resultSummary}`);
      await app.shutdown();
      process.exit(0);
    });

    app.taskManager.on('task_failed', async (failed) => {
      if (failed.id !== task.id) return;
      app.logger.error(`OBJECTIVE FAILED: ${failed.errorMessage}`);
      await app.shutdown();
      process.exit(1);
    });
  });

  await app.start();
}

main().catch((err) => {
  console.error('Objective runner failed:', err.message);
  process.exit(1);
});

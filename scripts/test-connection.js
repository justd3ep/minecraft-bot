'use strict';

/**
 * Connection test script for Aternos / offline-mode Minecraft Java Edition servers.
 * Usage: npm run test:connection
 */

const { defaultConfig, validateConfig } = require('../src/utils/config');
const { createLogger } = require('../src/utils/logger');
const { BotConnectionManager } = require('../src/bot/connection');

async function main() {
  const logger = createLogger({ logDir: defaultConfig.logging.dir, level: 'info' });
  const validation = validateConfig(defaultConfig);

  if (!validation.valid) {
    logger.error(`Invalid configuration: ${validation.errors.join('; ')}`);
    process.exit(1);
  }

  logger.info(
    `Testing offline connection to ${defaultConfig.minecraft.host}:${defaultConfig.minecraft.port} as "${defaultConfig.minecraft.username}"...`
  );

  // Disable automatic retry loops for one-shot connection verification
  const testConfig = {
    ...defaultConfig,
    minecraft: {
      ...defaultConfig.minecraft,
      reconnectMaxAttempts: 0,
    },
  };

  const manager = new BotConnectionManager({ config: testConfig, logger });

  try {
    const bot = await manager.connect();
    const pos = bot.entity.position;
    logger.info('SUCCESS: Bot joined server and spawned!');
    logger.info(
      `Server version=${bot.version}, dimension=${bot.game?.dimension}, pos=(${Math.round(
        pos.x
      )}, ${Math.round(pos.y)}, ${Math.round(pos.z)}), health=${bot.health}/20, food=${bot.food}/20`
    );
    await new Promise((r) => setTimeout(r, 2000));
    manager.disconnect();
    process.exit(0);
  } catch (err) {
    logger.error(`CONNECTION TEST FAILED: ${err.message}`);
    logger.error(
      'Checklist: (1) Is your Aternos server currently Online? (2) Is Cracked/Offline mode enabled in Aternos Options? (3) Do MC_HOST, MC_PORT, and MC_VERSION in .env match?'
    );
    manager.disconnect();
    process.exit(1);
  }
}

main();

'use strict';

const path = require('path');
const { validateConfig } = require('../utils/config');
const { runtimeRoot, acquireLock, openWorkerProfile } = require('./worker-identity');
const { softwareFingerprint, normalizeWorld, digest, HEARTBEAT_MS, TEAM_STAGE } = require('./protocol');
const { ActionGateway } = require('./action-gateway');
const { TeamStore } = require('./store');
const { createTeamServer } = require('./api');
const { WorkerClient } = require('./worker-client');
const { TeamWorkerRuntime } = require('./worker-runtime');

async function createTeamApplication(config, options = {}) {
  const validation = validateConfig(config);
  if (!validation.valid) throw new Error(`Invalid configuration: ${validation.errors.join('; ')}`);
  if (!['boss', 'worker'].includes(config.team?.role)) throw new Error('Team runtime requires BOT_ROLE=boss or worker.');
  const root = options.root || runtimeRoot();
  const fingerprint = options.fingerprint || softwareFingerprint();
  const logger = options.logger || require('../utils/logger').createLogger({
    logDir: path.join(root, 'logs', digest(`${config.team.role}:${config.team.teamId}:${config.team.installationDir}:${config.team.profileId}`)),
    level: config.logging.level,
    apiKeyHints: [config.team.enrollmentToken, config.team.controlToken, config.openrouter?.apiKey, config.nous?.apiKey].filter(Boolean),
  });
  let started = false;
  let closed = false;
  let release;
  let store;
  let server;
  let profile;
  let client;
  let timer;
  let pending;
  let state = 'created';
  let workerRuntime;
  let terminal;
  let ingress;

  const app = {
    config, logger,
    getStatus() {
      if (store && !closed) return store.status();
      return { stage: TEAM_STAGE, role: config.team.role, state, executionEnabled: Boolean(client?.registration?.executionEnabled), minecraftConnected: Boolean(workerRuntime?.connected),
        connecting: Boolean(workerRuntime?.connecting), lastError: workerRuntime?.lastError || '',
        workerId: profile?.workerId, username: client?.registration?.username };
    },
    get address() { return server?.address(); },
    async start() {
      if (started || closed) throw new Error('Team application can only be started once.');
      started = true;
      try {
        if (config.team.role === 'boss') {
          const directory = path.join(root, 'boss', digest(config.team.teamId));
          release = acquireLock(directory);
          store = new TeamStore(path.join(directory, 'team.db'), { teamId: config.team.teamId, world: normalizeWorld(config), fingerprint, maxActiveWorkers: config.team.maxActiveWorkers, executionEnabled: config.team.executionEnabled });
          const planner = new (require('./boss-planner').BossPlanner)({ store, config, logger, llm: options.llm });
          ingress = new (require('./objective-ingress').ObjectiveIngress)({ store, planner, config, logger });
          server = createTeamServer({ store, enrollmentToken: config.team.enrollmentToken, controlToken: config.team.controlToken, planDesign: (input) => planner.plan(input), objectiveIngress: ingress });
          await new Promise((resolve, reject) => {
            const failed = (error) => { server.off('listening', ready); reject(error); };
            const ready = () => { server.off('error', failed); resolve(); };
            server.once('error', failed); server.once('listening', ready);
            server.listen(config.team.port, config.team.bind);
          });
          state = 'listening';
          logger.info(`Team boss listening on ${config.team.bind}:${server.address().port}; stage ${TEAM_STAGE}, guarded execution ${config.team.executionEnabled ? 'enabled' : 'disabled'}.`);
          if (config.cli?.terminalPrompt !== false && process.stdin.isTTY && process.env.NODE_ENV !== 'test' && !process.argv.includes('--no-cli')) terminal = require('./boss-terminal').startBossTerminal({ store, planner, logger });
          return;
        }

        profile = openWorkerProfile({ installationDir: config.team.installationDir, profileId: config.team.profileId, root });
        client = new WorkerClient({ config, profile, fingerprint, fetchImpl: options.fetchImpl });
        const tick = async () => {
          try {
            if (!client.registration) {
              workerRuntime?.disconnect();
              state = 'registering';
              const registration = await client.register();
              client.attachGateway(new ActionGateway({ identity: client.identity(), world: registration.world, authorityKey: registration.authorityKey }));
              workerRuntime = registration.executionEnabled ? new TeamWorkerRuntime({ client, gateway: client.gateway, config, logger, createBotImpl: options.createBotImpl, executorOptions: options.executorOptions }) : null;
              state = 'registered';
              logger.info(`Worker ${registration.username} registered; guarded Minecraft execution ${registration.executionEnabled ? 'enabled' : 'disabled'}.`);
            } else {
              await client.flushRetirements();
              await client.heartbeat();
              state = 'registered';
            }
            if (workerRuntime) {
              state = 'working';
              await workerRuntime.step();
              state = client.controlMode !== 'active' ? client.controlMode
                : workerRuntime.waitingForRetirement ? 'waiting_for_retirement'
                : workerRuntime.blocked ? 'blocked'
                : workerRuntime.connected ? workerRuntime.live().gameMode === 'creative' ? 'idle' : 'waiting_for_creative'
                : workerRuntime.lastError ? 'offline'
                : 'registered';
            }
          } catch (error) {
            client.gateway?.revoke('boss contact lost');
            state = 'waiting_for_boss';
            if (error.code === 'SESSION_EXPIRED') client.rotateSession();
            else if (error.status && error.status < 500) throw error;
            logger.warn('Team boss unavailable; worker remains stopped and will retry.');
          }
        };
        pending = tick();
        await pending;
        const schedule = () => {
          if (closed) return;
          timer = setTimeout(() => {
            pending = tick();
            pending.then(schedule).catch(async (error) => {
              logger.error(`Worker enrollment blocked: ${error.message}`);
              await app.shutdown();
            });
          }, workerRuntime && state === 'idle' ? 250 : HEARTBEAT_MS);
        };
        schedule();
      } catch (error) {
        if (closed) return;
        await app.shutdown();
        throw error;
      }
    },
    async shutdown() {
      if (closed) return;
      closed = true;
      state = 'stopped';
      clearTimeout(timer);
      terminal?.close();
      workerRuntime?.disconnect();
      // Wait for an in-flight registration before releasing its local identity.
      await pending?.catch(() => {});
      await workerRuntime?.waitForEnd();
      await client?.flushRetirements().catch(() => {});
      await client?.stopAssignment().catch(() => {});
      await client?.stop().catch(() => {});
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      await ingress?.close();
      store?.close();
      profile?.close();
      release?.();
      state = 'stopped';
    },
  };
  return app;
}

module.exports = { createTeamApplication };

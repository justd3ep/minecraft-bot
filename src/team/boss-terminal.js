'use strict';

function startBossTerminal({ store, planner, logger, inputStream = process.stdin, outputStream = process.stdout }) {
  const readline = require('readline');
  const { compileDesign } = require('./design-store');
  const input = readline.createInterface({ input: inputStream, output: outputStream, prompt: 'team> ' });
  input.on('line', async (line) => {
    try {
      const [command, ...rest] = line.trim().split(' ');
      const text = rest.join(' ');
      let result;
      if (command === 'team') {
        const [action, target] = rest;
        if (action === 'status') result = store.status();
        else if (['drain', 'stop', 'resume-worker'].includes(action)) result = store.recovery.control({ worker: target, mode: action === 'drain' ? 'draining' : action === 'stop' ? 'stopped' : 'active' });
        else if (action === 'capacity') result = store.recovery.capacity({ capacity: Number(target) });
        else if (action === 'recover') result = store.recovery.retry({ projectId: target });
        else throw new Error('Use team status/drain/stop/resume-worker/capacity/recover.');
      }
      else if (command === 'status') result = store.status();
      else if (command === 'build' && text.trim().startsWith('{')) result = store.scheduler.import(await compileDesign(JSON.parse(text), store.world));
      else if (command === 'plan' && text.trim().startsWith('{')) result = await planner.plan(JSON.parse(text));
      else if (command === 'resume') result = store.scheduler.resume({ projectId: text });
      else if (command === 'cancel') {
        const project = store.reservations.project(text);
        result = store.reservations.changeProject({ projectId: text, revision: project.revision, generation: project.generation, action: 'cancel' });
      } else if (command && command !== 'help') result = await planner.plan({ projectId: `build_${Date.now()}`, instruction: line.trim() });
      else { logger.info('Commands: status | build <design JSON> | plan <projectId/instruction/origin JSON> | resume <projectId> | cancel <projectId> | a plain construction instruction'); input.prompt(); return; }
      logger.info(JSON.stringify(result));
    } catch (error) { logger.warn(`Team command failed: ${error.message}`); }
    input.prompt();
  });
  input.prompt();
  return input;
}

module.exports = { startBossTerminal };

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { buildConfig, validateConfig } = require('../src/utils/config');
const { openWorkerProfile, acquireLock } = require('../src/team/worker-identity');
const { TeamStore } = require('../src/team/store');
const { createTeamServer } = require('../src/team/api');
const { createTeamApplication } = require('../src/team/runtime');
const { PROTOCOL_VERSION, SESSION_TTL_MS, MAX_BODY_BYTES, softwareFingerprint } = require('../src/team/protocol');

const token = 'test-enrollment-credential-0123456789';
const fingerprint = 'test-compatible-build';
const world = { host: 'localhost', port: 25565, dimension: 'overworld', epoch: 'default', version: false };
const logger = { info() {}, warn() {}, error() {} };
const cleanupStacks = new WeakMap();

function cleanup(t, callback) {
  if (!cleanupStacks.has(t)) {
    const stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      let failure;
      for (const close of stack.reverse()) {
        try { await close(); } catch (error) { failure ||= error; }
      }
      if (failure) throw failure;
    });
  }
  cleanupStacks.get(t).push(callback);
}

function temp(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mineagent-team-'));
  cleanup(t, () => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function config(role, extra = {}) {
  return buildConfig({ BOT_ROLE: role, BOSS: '', TEAM_ID: 'builders', TEAM_PROFILE_ID: 'default',
    TEAM_ENROLLMENT_TOKEN: token, TEAM_CONTROL_TOKEN: '', TEAM_DIMENSION: 'overworld', TEAM_WORLD_EPOCH: 'default',
    COORDINATOR_BIND: '127.0.0.1', COORDINATOR_PORT: '8790', COORDINATOR_URL: 'http://127.0.0.1:8790',
    TEAM_MAX_ACTIVE_WORKERS: '4', WORKER_ID: 'auto', WORKER_USERNAME_MODE: 'auto', MC_HOST: 'localhost', MC_PORT: '25565', MC_VERSION: '',
    OPENROUTER_API_KEY: '', OPENROUTER_MODEL: '', NOUS_API_KEY: '', NOUS_MODEL: '', ...extra });
}

function registration(extra = {}) {
  return { teamId: 'builders', protocolVersion: PROTOCOL_VERSION, fingerprint, expectedWorld: world,
    workerId: crypto.randomUUID(), workerSecret: crypto.randomBytes(32).toString('hex'),
    sessionId: crypto.randomUUID(), sessionSecret: crypto.randomBytes(32).toString('hex'), ...extra };
}

function makeStore(t, extra = {}) {
  const store = new TeamStore(path.join(temp(t), 'team.db'), { teamId: 'builders', world, fingerprint, ...extra });
  cleanup(t, () => store.close());
  return store;
}

function identity(input, store) { return { teamId: input.teamId, bossId: store.bossId, workerId: input.workerId, sessionId: input.sessionId }; }

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('roles are explicit, aliases are validated, and team startup needs no LLM model/key', () => {
  assert.equal(config('').team.role, 'standalone');
  assert.equal(config('', { BOSS: 'true' }).team.role, 'boss');
  assert.equal(config('', { BOSS: 'false' }).team.role, 'standalone');
  for (const role of ['boss', 'worker']) assert.equal(validateConfig(config(role)).valid, true);
  for (const c of [config('worker', { BOSS: 'true' }), config('boss', { BOSS: 'false' }), config('student'), config('boss', { BOSS: 'maybe' }),
    config('boss', { TEAM_ENROLLMENT_TOKEN: '' }), config('boss', { COORDINATOR_PORT: '3.5' }),
    config('boss', { COORDINATOR_BIND: '0.0.0.0' }), config('worker', { COORDINATOR_URL: 'http://example.com:8790' }),
    config('worker', { COORDINATOR_URL: 'http://localhost:8790/redirect' }), config('worker', { WORKER_ID: 'copied-id' })]) {
    assert.equal(validateConfig(c).valid, false);
  }
});

test('copied folders get fresh private identities; restart and explicit profiles remain stable', (t) => {
  const root = temp(t);
  const first = path.join(root, 'copy-a');
  const second = path.join(root, 'copy-b');
  fs.mkdirSync(first); fs.mkdirSync(second);
  fs.mkdirSync(path.join(second, 'data'));
  fs.writeFileSync(path.join(second, 'data', 'memory.db'), 'copied-legacy-tasks');
  const runtime = path.join(root, 'external');
  const a = openWorkerProfile({ installationDir: first, root: runtime });
  const original = { id: a.workerId, secret: a.workerSecret, session: a.sessionId };
  assert.throws(() => openWorkerProfile({ installationDir: first, root: runtime }), /already running/);
  const alias = path.join(root, 'alias');
  try {
    fs.symlinkSync(first, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => openWorkerProfile({ installationDir: alias, root: runtime }), /already running/);
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('OS denied junction/symlink creation; checking canonical path aliases without a link.');
    assert.throws(() => openWorkerProfile({ installationDir: `${first}${path.sep}..${path.sep}copy-a`, root: runtime }), /already running/);
  }
  const b = openWorkerProfile({ installationDir: second, root: runtime });
  const c = openWorkerProfile({ installationDir: first, profileId: 'another', root: runtime });
  assert.notEqual(a.workerId, b.workerId);
  assert.notEqual(a.workerId, c.workerId);
  assert.equal(fs.readFileSync(path.join(second, 'data', 'memory.db'), 'utf8'), 'copied-legacy-tasks');
  a.close(); b.close(); c.close();
  const restarted = openWorkerProfile({ installationDir: first, root: runtime });
  assert.equal(restarted.workerId, original.id);
  assert.equal(restarted.workerSecret, original.secret);
  assert.notEqual(restarted.sessionId, original.session);
  restarted.close();
});

test('a crashed profile lock is reclaimed; live process ownership is never evicted', async (t) => {
  const root = temp(t);
  const modulePath = require.resolve('../src/team/worker-identity');
  const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(modulePath)}).acquireLock(process.argv[1]); console.log('locked');`, root], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  await exit;
  assert.equal(fs.existsSync(path.join(root, 'session.lock')), true);
  const release = acquireLock(root);
  assert.throws(() => acquireLock(root), /already running/);
  release();
  assert.equal(fs.existsSync(path.join(root, 'session.lock')), false);
});

test('registration reserves unique names and is idempotent for a retry of the same session', (t) => {
  const store = makeStore(t);
  const input = registration();
  const first = store.register(input);
  assert.deepEqual(store.register(input), first);
  const second = store.register(registration());
  assert.notEqual(first.username, second.username);
  assert.equal(first.executionEnabled, false);
  assert.equal(first.minecraftConnected, false);
  assert.equal(store.status().workers.length, 2);
  assert.throws(() => store.register({ ...input, sessionId: crypto.randomUUID() }), { code: 'DUPLICATE_WORKER' });
  assert.throws(() => store.register({ ...input, workerSecret: '0'.repeat(64) }), { code: 'WORKER_CREDENTIAL' });
});

test('manual names are case-insensitively reserved and auto allocation skips them', (t) => {
  const store = makeStore(t);
  store.register(registration({ requestedUsername: 'Build_w00002' }));
  assert.throws(() => store.register(registration({ requestedUsername: 'build_W00002' })), { code: 'USERNAME_TAKEN' });
  assert.equal(store.register(registration()).username, 'build_w00003');
  assert.throws(() => store.register(registration({ requestedUsername: 'bad name' })), { code: 'INVALID_USERNAME' });
});

test('incompatible software, authority, team, and world scopes are refused before enrollment', (t) => {
  const store = makeStore(t);
  for (const [overrides, code] of [
    [{ fingerprint: 'old-code' }, 'INCOMPATIBLE_BUILD'], [{ protocolVersion: 900 }, 'INCOMPATIBLE_BUILD'],
    [{ teamId: 'other' }, 'WRONG_TEAM'], [{ bossId: crypto.randomUUID() }, 'BOSS_CHANGED'],
    [{ expectedWorld: { ...world, epoch: 'reset' } }, 'WRONG_WORLD'],
    [{ expectedWorld: { ...world, host: 'other-server' } }, 'WRONG_WORLD'],
    [{ expectedWorld: { ...world, dimension: 'the_nether' } }, 'WRONG_WORLD'],
    [{ workerId: 'invalid' }, 'INVALID_IDENTITY'],
  ]) assert.throws(() => store.register(registration(overrides)), { code });
  assert.equal(store.status().workers.length, 0);
});

test('heartbeat credentials are session-scoped, expire, and cannot revive stopped work', (t) => {
  let now = 100;
  const store = makeStore(t, { now: () => now });
  const input = registration();
  store.register(input);
  const id = identity(input, store);
  assert.throws(() => store.heartbeat(id, token), { code: 'INVALID_SESSION' });
  now += SESSION_TTL_MS - 1;
  assert.equal(store.heartbeat(id, input.sessionSecret).executionEnabled, false);
  now += SESSION_TTL_MS;
  assert.throws(() => store.heartbeat(id, input.sessionSecret), { code: 'SESSION_EXPIRED' });
  assert.equal(store.status().workers[0].state, 'offline');
  store.register(input);
  store.stop(id, input.sessionSecret);
  store.stop(id, input.sessionSecret);
  assert.throws(() => store.register(input), { code: 'SESSION_STOPPED' });
});

test('boss restart preserves authority/name but invalidates sessions and rejects world replacement', (t) => {
  const file = path.join(temp(t), 'team.db');
  const options = { teamId: 'builders', world, fingerprint };
  let store = new TeamStore(file, options);
  const input = registration();
  const first = store.register(input);
  store.close();
  store = new TeamStore(file, options);
  try {
    assert.equal(store.bossId, first.bossId);
    assert.throws(() => store.heartbeat(identity(input, store), input.sessionSecret), { code: 'SESSION_EXPIRED' });
    assert.throws(() => store.register(input), { code: 'SESSION_ROTATION_REQUIRED' });
    assert.equal(store.register({ ...input, sessionId: crypto.randomUUID(), sessionSecret: crypto.randomBytes(32).toString('hex') }).username, first.username);
  } finally { store.close(); }
  assert.throws(() => new TeamStore(file, { ...options, world: { ...world, epoch: 'replacement' } }), /different team\/server\/world/);
});

test('HTTP API enforces authentication, body limits, JSON validation, and disabled execution', async (t) => {
  const store = makeStore(t);
  const server = createTeamServer({ store, enrollmentToken: token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup(t, () => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${url}team/status`)).status, 401);
  assert.equal((await fetch(`${url}workers/register`, { method: 'POST', headers, body: '{bad' })).status, 400);
  assert.equal((await fetch(`${url}workers/register`, { method: 'POST', headers, body: ' '.repeat(MAX_BODY_BYTES + 1) })).status, 413);
  const input = registration();
  const result = await (await fetch(`${url}workers/register`, { method: 'POST', headers, body: JSON.stringify(input) })).json();
  assert.equal(result.workerId, input.workerId);
  const response = await fetch(`${url}assignments/claim`, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 403);
  const status = await (await fetch(`${url}team/status`, { headers })).json();
  assert.equal(status.executionEnabled, false);
  assert.equal(JSON.stringify(status).includes(input.workerSecret), false);
  assert.equal(JSON.stringify(status).includes(input.sessionSecret), false);
});

test('runtime waits through a boss outage and pins the authority when enrollment succeeds', async (t) => {
  const root = temp(t);
  const installation = path.join(root, 'worker');
  fs.mkdirSync(installation);
  const port = await freePort();
  const workerConfig = config('worker', { COORDINATOR_URL: `http://127.0.0.1:${port}` });
  workerConfig.team.installationDir = installation;
  const worker = await createTeamApplication(workerConfig, { root, fingerprint, logger });
  cleanup(t, () => worker.shutdown());
  await worker.start();
  assert.equal(worker.getStatus().state, 'waiting_for_boss');
  assert.equal(worker.getStatus().minecraftConnected, false);
  const boss = await createTeamApplication(config('boss', { COORDINATOR_PORT: String(port) }), { root, fingerprint, logger });
  cleanup(t, () => boss.shutdown());
  await boss.start();
  const deadline = Date.now() + 10000;
  while (worker.getStatus().state !== 'registered' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(worker.getStatus().state, 'registered');
  assert.equal(boss.getStatus().workers.length, 1);
  assert.equal(worker.getStatus().executionEnabled, false);
  await worker.shutdown();
  assert.equal(boss.getStatus().workers[0].state, 'stopped');
});

test('one boss enrolls four independent processes and a fifth copy without restoring legacy jobs', async (t) => {
  const root = temp(t);
  const port = await freePort();
  const boss = await createTeamApplication(config('boss', { COORDINATOR_PORT: String(port) }), { root, fingerprint, logger });
  cleanup(t, () => boss.shutdown());
  await boss.start();
  const duplicates = await createTeamApplication(config('boss', { COORDINATOR_PORT: String(await freePort()) }), { root, fingerprint, logger });
  await assert.rejects(duplicates.start(), /already running/);
  const runtimePath = require.resolve('../src/team/runtime');
  const configPath = require.resolve('../src/utils/config');
  const source = `
    const {createTeamApplication}=require(${JSON.stringify(runtimePath)});
    const {buildConfig}=require(${JSON.stringify(configPath)});
    const input=JSON.parse(process.argv[1]);
    let app;
    (async()=>{
      app=await createTeamApplication(buildConfig(input.env),{root:input.root,fingerprint:input.fingerprint,logger:{info(){},warn(){},error(){}}});
      await app.start();
      process.send(app.getStatus());
    })().catch(e=>{process.send({error:e.message});process.exitCode=1;});
    process.on('message',async()=>{await app?.shutdown();process.disconnect();process.exit(0);});
  `;
  async function child(index) {
    const folder = path.join(root, `copy-${index}`);
    fs.mkdirSync(path.join(folder, 'data'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'data', 'memory.db'), 'old job: demolish another house');
    const env = { BOT_ROLE: 'worker', BOSS: '', TEAM_ID: 'builders', TEAM_PROFILE_ID: 'default',
      TEAM_ENROLLMENT_TOKEN: token, TEAM_CONTROL_TOKEN: '', TEAM_WORLD_EPOCH: 'default', TEAM_DIMENSION: 'overworld',
      COORDINATOR_URL: `http://127.0.0.1:${port}`, MC_HOST: 'localhost', MC_PORT: '25565', MC_VERSION: '',
      WORKER_ID: 'auto', WORKER_USERNAME_MODE: 'auto', MC_USERNAME: 'same_copied_name' };
    const processRef = spawn(process.execPath, ['-e', source, JSON.stringify({ env, root, fingerprint })], { cwd: folder, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    cleanup(t, async () => {
      if (processRef.exitCode !== null) return;
      const exit = once(processRef, 'exit');
      if (processRef.connected) processRef.send('stop');
      else processRef.kill();
      await exit;
    });
    const [message] = await once(processRef, 'message', { signal: AbortSignal.timeout(10000) });
    assert.equal(message.error, undefined);
    assert.equal(message.state, 'registered');
    assert.equal(message.minecraftConnected, false);
    assert.equal(fs.readFileSync(path.join(folder, 'data', 'memory.db'), 'utf8'), 'old job: demolish another house');
    return message;
  }
  const firstFour = await Promise.all([1, 2, 3, 4].map(child));
  assert.equal(boss.getStatus().workers.length, 4);
  const fifth = await child(5);
  assert.equal(boss.getStatus().workers.length, 5);
  assert.equal(new Set([...firstFour, fifth].map((w) => w.workerId)).size, 5);
  assert.equal(new Set([...firstFour, fifth].map((w) => w.username)).size, 5);
  assert.equal(boss.getStatus().executionEnabled, false);
});

test('role dispatch does not import standalone AI or Minecraft modules in a fresh process', async () => {
  const index = require.resolve('../src/index');
  const runtime = require.resolve('../src/team/runtime');
  const script = `(async()=>{const {createApplication}=require(${JSON.stringify(index)});require(${JSON.stringify(runtime)}).createTeamApplication=async()=>({team:true}); const result=await createApplication({team:{role:'worker'}}); if(!result.team)process.exit(3); const loaded=Object.keys(require.cache); if(loaded.some(p=>/[\\/]ai[\\/]openrouter.js$|[\\/]bot[\\/]connection.js$/.test(p))) process.exit(2);})().catch(()=>process.exit(4));`;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('an explicitly missing env profile stops startup instead of falling back to standalone', async (t) => {
  const index = require.resolve('../src/index');
  const child = spawn(process.execPath, ['-e', `try{require(${JSON.stringify(index)});process.exit(2);}catch(e){process.exit(e.message.includes('BOT_ENV_FILE')?0:3);}`], {
    stdio: 'ignore', env: { ...process.env, BOT_ENV_FILE: path.join(temp(t), 'missing.env') },
  });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});

test('software compatibility covers source/dependencies but excludes copied settings and memory', (t) => {
  const root = temp(t);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'src', 'worker.js'), 'original');
  const first = softwareFingerprint(root);
  fs.writeFileSync(path.join(root, '.env'), 'BOT_ROLE=worker');
  assert.equal(softwareFingerprint(root), first);
  fs.writeFileSync(path.join(root, 'src', 'worker.js'), 'new-placement-code');
  assert.notEqual(softwareFingerprint(root), first);
});

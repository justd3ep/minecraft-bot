'use strict';

const http = require('http');
const crypto = require('crypto');
const { MAX_BODY_BYTES, digest, fault } = require('./protocol');

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) reject(fault(413, 'BODY_TOO_LARGE', 'Request body is too large.'));
      else chunks.push(chunk);
    });
    request.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(fault(400, 'INVALID_JSON', 'Request body must be JSON.')); }
    });
    request.on('error', reject);
    request.on('aborted', () => reject(fault(400, 'ABORTED', 'Request was interrupted.')));
  });
}

function createTeamServer({ store, enrollmentToken, controlToken = '', planDesign = null, objectiveIngress = null }) {
  const expected = Buffer.from(digest(enrollmentToken), 'hex');
  const server = http.createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    try {
      const secret = /^Bearer ([^\s]+)$/.exec(request.headers.authorization || '')?.[1];
      const route = `${request.method} ${request.url}`;
      const controlRoutes = {
        'POST /api/v1/safety/projects': 'createProject',
        'POST /api/v1/safety/batches': 'createBatch',
        'POST /api/v1/safety/protection': 'protect',
        'POST /api/v1/safety/projects/change': 'changeProject',
        'POST /api/v1/safety/revoke': 'revoke',
        'POST /api/v1/designs/import': 'importDesign',
        'POST /api/v1/designs/plan': 'planDesign',
        'POST /api/v1/designs/resume': 'resumeDesign',
        'POST /api/v1/team/worker-control': 'workerControl',
        'POST /api/v1/team/capacity': 'capacity',
        'POST /api/v1/recovery/confirm-termination': 'confirmTermination',
        'POST /api/v1/recovery/retry': 'retryRecovery',
      };
      if (controlRoutes[route] && (!controlToken || !secret || !crypto.timingSafeEqual(Buffer.from(digest(controlToken), 'hex'), Buffer.from(digest(secret), 'hex')))) throw fault(403, 'CONTROL_REQUIRED', 'This operation requires the separate boss control credential.');
      const enrollmentRoute = ['POST /api/v1/workers/register', 'GET /api/v1/team/status'].includes(route);
      if (enrollmentRoute && (!secret || !crypto.timingSafeEqual(expected, Buffer.from(digest(secret), 'hex')))) throw fault(401, 'UNAUTHORIZED', 'Valid enrollment credentials are required.');
      let result;
      if (route === 'GET /api/v1/team/status') result = store.status();
      else if (route === 'POST /api/v1/workers/register') result = store.register(await readBody(request));
      else if (route === 'POST /api/v1/workers/heartbeat') result = store.heartbeat(await readBody(request), secret);
      else if (route === 'POST /api/v1/workers/stop') result = store.stop(await readBody(request), secret);
      else if (route === 'POST /api/v1/designs/import') {
        const plan = await require('./design-store').compileDesign(await readBody(request), store.world);
        result = store.scheduler.import(plan);
      }
      else if (route === 'POST /api/v1/designs/plan') {
        if (!planDesign) throw fault(409, 'PLANNER_UNAVAILABLE', 'Boss planner is unavailable.');
        result = await planDesign(await readBody(request));
      }
      else if (route === 'POST /api/v1/designs/resume') result = store.scheduler.resume(await readBody(request));
      else if (route === 'POST /api/v1/team/worker-control') result = store.recovery.control(await readBody(request));
      else if (route === 'POST /api/v1/team/capacity') result = store.recovery.capacity(await readBody(request));
      else if (route === 'POST /api/v1/recovery/confirm-termination') result = store.recovery.confirmTermination(await readBody(request));
      else if (route === 'POST /api/v1/recovery/retry') result = store.recovery.retry(await readBody(request));
      else if (controlRoutes[route]) result = store.reservations[controlRoutes[route]](await readBody(request));
      else if (route === 'POST /api/v1/assignments/claim') result = store.reservations.claim(await readBody(request), secret);
      else if (route === 'POST /api/v1/workers/live') result = store.scheduler.recordLive(await readBody(request), secret);
      else if (route === 'POST /api/v1/workers/connection-permit') result = store.recovery.permit(await readBody(request), secret);
      else if (route === 'POST /api/v1/workers/connection-opened') result = store.recovery.opened(await readBody(request), secret);
      else if (route === 'POST /api/v1/workers/connection-ended') result = store.recovery.terminated(await readBody(request), secret);
      else if (route === 'POST /api/v1/objectives/chat') {
        if (!objectiveIngress) throw fault(409, 'OBJECTIVES_UNAVAILABLE', 'In-game objective ingress is unavailable.');
        result = objectiveIngress.submit(await readBody(request), secret);
      }
      else if (route === 'POST /api/v1/assignments/results') result = store.scheduler.results(await readBody(request), secret);
      else if (route === 'POST /api/v1/assignments/next') {
        const input = await readBody(request);
        result = store.scheduler.next(input, secret);
        if (result.idle && input.waitMs === 1000) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          result = store.scheduler.next(input, secret);
        }
      }
      else if (route === 'POST /api/v1/assignments/renew') result = store.reservations.renew(await readBody(request), secret);
      else if (route === 'POST /api/v1/assignments/stopped') result = store.reservations.stopped(await readBody(request), secret);
      else throw fault(404, 'NOT_IMPLEMENTED', 'Endpoint is unavailable; team world execution remains disabled.');
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(error.status || 500);
      response.end(JSON.stringify({ error: { code: error.code || 'INTERNAL_ERROR', message: error.status ? error.message : 'Coordinator request failed.' } }));
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  return server;
}

module.exports = { createTeamServer };

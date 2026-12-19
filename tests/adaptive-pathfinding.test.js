'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installAdaptivePathfinding } = require('../src/bot/adaptive-pathfinding');

function fixture(statuses, { first = 'partial' } = {}) {
  const budgets = [];
  let context;
  const bot = { pathfinder: {
    * getPathFromTo(movements, start, goal, options) {
      context = { timeout: options.timeout, tickTimeout: 40, explored: new Set(['existing-node']),
        compute() { budgets.push(this.timeout); return { status: statuses.shift() || 'timeout', path: [], context: this }; } };
      let result = { status: first, path: [], context };
      yield { result, astarContext: context };
      while (result.status === 'partial') { result = context.compute(); yield { result, astarContext: context }; }
    },
  } };
  installAdaptivePathfinding(bot);
  return { bot, budgets, get context() { return context; } };
}

test('unfinished ground searches expand 2 -> 3 -> 4 -> 5 seconds on the same context', () => {
  const f = fixture(['timeout', 'partial', 'timeout', 'partial', 'timeout', 'success']);
  const slices = [...f.bot.pathfinder.getPathFromTo({}, {}, {})];
  assert.deepEqual(f.budgets, [2000, 3000, 3000, 4000, 4000, 5000]);
  assert.equal(slices.at(-1).result.status, 'success');
  assert.equal(slices.every((slice) => slice.astarContext === f.context), true);
  assert.equal(f.context.explored.has('existing-node'), true);
  assert.equal(f.context.tickTimeout, 40);
});

test('five seconds is the final search limit', () => {
  const f = fixture(['timeout', 'timeout', 'timeout', 'timeout']);
  const slices = [...f.bot.pathfinder.getPathFromTo({}, {}, {})];
  assert.deepEqual(f.budgets, [2000, 3000, 4000, 5000]);
  assert.equal(slices.at(-1).result.status, 'timeout');
});

test('success and genuine noPath do not increase the budget', () => {
  for (const status of ['success', 'noPath']) {
    const f = fixture([status]);
    [...f.bot.pathfinder.getPathFromTo({}, {}, {})];
    assert.deepEqual(f.budgets, [2000]);
  }
});

test('explicit deadlines and subsequent fresh searches retain their own budgets', () => {
  const f = fixture(['timeout', 'success']);
  [...f.bot.pathfinder.getPathFromTo({}, {}, {}, { timeout: 750 })];
  [...f.bot.pathfinder.getPathFromTo({}, {}, {})];
  assert.deepEqual(f.budgets, [750, 2000]);
  assert.equal(installAdaptivePathfinding(f.bot), false);
});

test('a first-slice timeout can continue the original iterator', () => {
  const f = fixture(['partial', 'success'], { first: 'timeout' });
  const slices = [...f.bot.pathfinder.getPathFromTo({}, {}, {})];
  assert.equal(slices.at(-1).result.status, 'success');
});

test('timeout expansion yields as partial instead of blocking synchronously', () => {
  const f = fixture(['timeout', 'success']);
  const gen = f.bot.pathfinder.getPathFromTo({}, {}, {});
  const first = gen.next().value;
  assert.equal(first.result.status, 'partial');
  const second = gen.next().value;
  assert.equal(second.result.status, 'partial');
  assert.deepEqual(f.budgets, [2000]);
  const third = gen.next().value;
  assert.equal(third.result.status, 'success');
  assert.deepEqual(f.budgets, [2000, 3000]);
});

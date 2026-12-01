'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionRuntimeRegistry } = require('../session-runtime-registry.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakeRuntime() {
  return { closeCalls: 0, async close() { this.closeCalls += 1; } };
}

test('independent sessions can hold prompts in flight concurrently', async () => {
  const registry = new SessionRuntimeRegistry();
  const first = fakeRuntime();
  const second = fakeRuntime();
  registry.set('first', first);
  registry.set('second', second);
  const firstTurn = deferred();
  const secondTurn = deferred();
  let started = 0;

  const firstPrompt = registry.withPrompt('first', async (runtime) => {
    assert.equal(runtime, first);
    started += 1;
    await firstTurn.promise;
  });
  const secondPrompt = registry.withPrompt('second', async (runtime) => {
    assert.equal(runtime, second);
    started += 1;
    await secondTurn.promise;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 2);
  firstTurn.resolve();
  secondTurn.resolve();
  await Promise.all([firstPrompt, secondPrompt]);
});

test('the same session cannot receive overlapping prompts', async () => {
  const registry = new SessionRuntimeRegistry();
  registry.set('first', fakeRuntime());
  const turn = deferred();
  const firstPrompt = registry.withPrompt('first', () => turn.promise);
  await assert.rejects(registry.withPrompt('first', async () => {}), /already has a prompt in progress/);
  turn.resolve();
  await firstPrompt;
  await registry.withPrompt('first', async () => 'ready');
});

test('concurrent opens for a session share one runtime creation', async () => {
  const registry = new SessionRuntimeRegistry();
  const gate = deferred();
  const runtime = fakeRuntime();
  let starts = 0;
  const factory = async () => {
    starts += 1;
    await gate.promise;
    return runtime;
  };
  const a = registry.getOrOpen('first', factory);
  const b = registry.getOrOpen('first', factory);
  gate.resolve();
  assert.equal(await a, runtime);
  assert.equal(await b, runtime);
  assert.equal(starts, 1);
});

test('a disconnected runtime can be reopened without changing other sessions', async () => {
  const registry = new SessionRuntimeRegistry();
  const disconnected = fakeRuntime();
  const other = fakeRuntime();
  registry.set('first', disconnected);
  registry.set('second', other);
  assert.equal(registry.detach('first', disconnected), true);
  assert.equal(registry.get('first'), null);
  assert.equal(registry.status('first'), 'disconnected');

  const resumed = fakeRuntime();
  await registry.getOrOpen('first', async () => resumed);
  assert.equal(registry.get('first'), resumed);
  assert.equal(registry.status('first'), 'ready');
  assert.equal(registry.get('second'), other);
});

test('closing one session leaves other runtimes running', async () => {
  const registry = new SessionRuntimeRegistry();
  const first = fakeRuntime();
  const second = fakeRuntime();
  registry.set('first', first);
  registry.set('second', second);

  await registry.close('first');

  assert.equal(first.closeCalls, 1);
  assert.equal(registry.get('first'), null);
  assert.equal(registry.get('second'), second);
  assert.equal(second.closeCalls, 0);
});

test('stop targets only the session whose Stop action was requested', async () => {
  const registry = new SessionRuntimeRegistry();
  const notices = [];
  const first = { sessionId: 'native-first', notify: (...args) => notices.push(['first', ...args]), close: async () => {} };
  const second = { sessionId: 'native-second', notify: (...args) => notices.push(['second', ...args]), close: async () => {} };
  registry.set('first', first);
  registry.set('second', second);
  registry.beginPrompt('first');
  registry.beginPrompt('second');

  assert.equal(registry.cancel('second'), true);
  assert.equal(registry.cancel('missing'), false);
  assert.deepEqual(notices, [['second', 'session/cancel', { sessionId: 'native-second' }]]);
  assert.equal(registry.hasPrompt('first'), true);
  assert.equal(registry.hasPrompt('second'), true);
});

test('unknown foreground state prevents another prompt while keeping Stop available', () => {
  const registry = new SessionRuntimeRegistry();
  const notices = [];
  const runtime = { sessionId: 'native-first', notify: (...args) => notices.push(args), close: async () => {} };
  registry.set('first', runtime);
  registry.setStatus('first', 'unknown');

  assert.throws(() => registry.beginPrompt('first'), /still has foreground work/);
  assert.equal(registry.cancel('first'), true);
  assert.deepEqual(notices, [['session/cancel', { sessionId: 'native-first' }]]);
});

test('shutdown waits for opening sessions and closes every runtime', async () => {
  const registry = new SessionRuntimeRegistry();
  const gate = deferred();
  const runtime = fakeRuntime();
  const opening = registry.getOrOpen('first', async () => {
    await gate.promise;
    return runtime;
  });
  const shutdown = registry.closeAll();
  gate.resolve();

  await assert.rejects(opening, /Desktop is closing/);
  await shutdown;
  assert.equal(runtime.closeCalls, 1);
  assert.equal(registry.get('first'), null);
  await assert.rejects(registry.getOrOpen('later', async () => fakeRuntime()), /Desktop is closing/);
});

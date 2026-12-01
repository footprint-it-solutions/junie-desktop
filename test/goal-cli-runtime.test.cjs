'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  JsonlDecoder,
  GoalRunRegistry,
  acpAdvertisesGoal,
  assertGoalSessionId,
  buildGoalArguments,
  buildGoalContextTask,
  encodeGoalTaskInput,
  formatGoalFailure,
  formatGoalResult,
  parseGoalCommand,
} = require('../goal-cli-runtime.cjs');

test('parses only complete /goal composer commands and retains multiline task text', () => {
  assert.deepEqual(parseGoalCommand('/goal refactor this service'), { task: 'refactor this service' });
  assert.deepEqual(parseGoalCommand('/GOAL\nInspect the flow\nand summarize it'), { task: 'Inspect the flow\nand summarize it' });
  assert.deepEqual(parseGoalCommand('/goal'), { task: '' });
  assert.equal(parseGoalCommand('Please /goal refactor this'), null);
  assert.equal(parseGoalCommand('/goals refactor this'), null);
});

test('native ACP Goal handling takes precedence only when the session advertises the command', () => {
  assert.equal(acpAdvertisesGoal([{ name: '/goal', description: 'Run Goal' }]), true);
  assert.equal(acpAdvertisesGoal([{ name: 'model' }]), false);
  assert.equal(acpAdvertisesGoal(null), false);
});

test('a resumed Goal run must keep the requested CLI session ID', () => {
  assert.doesNotThrow(() => assertGoalSessionId('', 'session-new'));
  assert.doesNotThrow(() => assertGoalSessionId('session-existing', 'session-existing'));
  assert.throws(() => assertGoalSessionId('session-existing', 'session-new'), /prior Goal context was not carried forward/);
  assert.throws(() => assertGoalSessionId('session-existing', ''), /prior Goal context was not carried forward/);
});

test('builds safe JSON-input CLI arguments and keeps task text out of the command line', () => {
  const args = buildGoalArguments({
    task: "Fix the $() `quoted` task; path is /tmp/a b.",
    workspace: '/tmp/project with spaces',
    model: 'gpt-6.1-terra',
    effort: 'high',
  });
  assert.deepEqual(args, [
    '--input-format', 'json', '--project', '/tmp/project with spaces', '--output-format', 'json-stream', '--skip-update-check',
    '--model', 'gpt-6.1-terra', '--effort', 'high',
  ]);
  assert.throws(() => buildGoalArguments({ task: '', workspace: '/tmp/project' }), /Enter a task/);
  assert.equal(encodeGoalTaskInput("Fix the $() `quoted` task; path is /tmp/a b."), '{"orchestratedTask":{"task":"Fix the $() `quoted` task; path is /tmp/a b."}}\n');
  assert.equal(encodeGoalTaskInput('Continue prior context.', 'session-abc'), '{"sessionId":"session-abc","orchestratedTask":{"task":"Continue prior context."}}\n');
});

test('bridges recent conversation messages into the first Goal task with an explicit omission note', () => {
  const messages = [
    { role: 'user', text: 'old context' },
    { role: 'assistant', text: 'x'.repeat(100) },
    { role: 'user', text: 'latest context' },
  ];
  const context = buildGoalContextTask('continue the work', messages, 60);
  assert.equal(context.includedMessages, 1);
  assert.equal(context.omittedMessages, 2);
  assert.match(context.task, /User:\nlatest context/);
  assert.match(context.task, /2 earlier messages omitted/);
  assert.match(context.task, /Goal task:\ncontinue the work/);
  const continuation = buildGoalContextTask('continue the work', [messages[2]], 50000, { continuation: true });
  assert.match(continuation.task, /Newer conversation from this Junie Desktop session since the previous Goal task/);
  assert.deepEqual(buildGoalContextTask('fresh task', []), { task: 'fresh task', includedMessages: 0, omittedMessages: 0 });
});

test('decodes JSONL across chunk boundaries and ignores non-JSON stdout lines', () => {
  const events = [];
  const decoder = new JsonlDecoder((event) => events.push(event));
  decoder.push('{"type":"step","name":"Plan"}\nnot json\n{"type":"res');
  decoder.push('ult","status":"success"}\n');
  decoder.finish();
  assert.deepEqual(events, [
    { type: 'step', name: 'Plan' },
    { type: 'result', status: 'success' },
  ]);
});

test('formats successful and failed CLI result records for the transcript and UI', () => {
  assert.equal(formatGoalResult({ result: 'Implemented and checked.' }), 'Implemented and checked.');
  assert.equal(formatGoalResult({ changes: ['src/a.js'] }), 'Goal completed.\n\n- src/a.js');
  assert.equal(formatGoalFailure({ errors: ['model stopped', 'build failed'] }), 'model stopped\nbuild failed');
  assert.equal(formatGoalFailure({}, 'CLI exited early'), 'CLI exited early');
});

test('Goal cancellation targets only the requested desktop session', async () => {
  const registry = new GoalRunRegistry();
  const first = new EventEmitter();
  const second = new EventEmitter();
  const firstDone = Promise.resolve();
  const secondDone = Promise.resolve();
  registry.register('first', first, firstDone);
  registry.register('second', second, secondDone);
  const terminated = [];

  assert.equal(registry.cancel('second', (child) => terminated.push(child)), true);
  assert.equal(registry.cancel('missing', (child) => terminated.push(child)), false);
  assert.deepEqual(terminated, [second]);
  assert.equal(registry.get('first').cancelled, false);
  assert.equal(registry.get('second').cancelled, true);
  assert.equal(registry.finish('first', registry.get('first')), true);
});

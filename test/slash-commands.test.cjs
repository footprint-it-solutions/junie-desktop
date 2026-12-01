'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAppCommand, normalizeAvailableCommands } = require('../renderer/slash-commands.js');

test('model and reasoning commands are reserved while /goal remains available to Junie Desktop', () => {
  assert.deepEqual(parseAppCommand('/model gpt'), { command: 'model', argument: 'gpt' });
  assert.equal(parseAppCommand('/goal refactor the service'), null);
  assert.equal(parseAppCommand('/goal stop'), null);
});

test('ACP command suggestions expose Goal only when Junie advertises it', () => {
  assert.deepEqual(normalizeAvailableCommands([
    { type: 'command', name: 'goal', description: 'Orchestrated task mode' },
    { type: 'future-command', name: 'unsupported' },
    { type: 'command', name: 'model', description: 'Reserved in Junie Desktop' },
  ], ['model', 'reasoning', 'effort']), [
    { name: 'goal', description: 'Orchestrated task mode' },
  ]);
});

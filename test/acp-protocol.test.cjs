'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeInitializeResult, statusFromV2Update, sessionUpdateScope, upsertSubagent, applyPlanUpdate } = require('../acp-protocol.cjs');

test('ACP V2 capabilities normalize to session operations and form support', () => {
  const result = normalizeInitializeResult({
    protocolVersion: 2,
    capabilities: {
      elicitation: { form: {} },
      session: { prompt: { image: {}, embeddedContext: {} }, delete: {} },
    },
  });

  assert.equal(result.protocolVersion, 2);
  assert.equal(result.formElicitation, true);
  assert.deepEqual(result.capabilities.sessionCapabilities, { list: {}, resume: {}, close: {}, delete: {} });
  assert.equal(result.capabilities.promptCapabilities.image, true);
  assert.equal(result.capabilities.promptCapabilities.embeddedContext, true);
  assert.equal(result.capabilities.promptCapabilities.audio, false);
});

test('ACP V1 agents remain supported after a V2-first negotiation', () => {
  const result = normalizeInitializeResult({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
      sessionCapabilities: { list: {}, resume: {}, close: {} },
    },
  });

  assert.equal(result.protocolVersion, 1);
  assert.equal(result.formElicitation, false);
  assert.equal(result.capabilities.loadSession, true);
  assert.equal(result.capabilities.promptCapabilities.image, true);
});

test('unsupported ACP versions fail explicitly', () => {
  assert.throws(() => normalizeInitializeResult({ protocolVersion: 3 }), /unsupported protocol version 3/);
});

test('ACP V2 foreground state, rather than prompt response, controls session activity', () => {
  assert.equal(statusFromV2Update({ sessionUpdate: 'state_update', state: 'running' }), 'working');
  assert.equal(statusFromV2Update({ sessionUpdate: 'state_update', state: 'requires_action' }), 'needs-action');
  assert.equal(statusFromV2Update({ sessionUpdate: 'state_update', state: 'unknown' }), 'unknown');
  assert.equal(statusFromV2Update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' }), 'ready');
  assert.equal(statusFromV2Update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error' }), 'error');
  assert.equal(statusFromV2Update({ sessionUpdate: 'agent_message' }), null);
});

test('ACP V2 child updates stay scoped to their subagent instead of the root session', () => {
  assert.deepEqual(sessionUpdateScope({ sessionId: 'root' }, 'root'), { sessionId: 'root', isRoot: true });
  assert.deepEqual(sessionUpdateScope({ sessionId: 'child' }, 'root'), { sessionId: 'child', isRoot: false });
  assert.deepEqual(sessionUpdateScope({}, 'root'), { sessionId: '', isRoot: true });
});

test('subagent updates preserve omitted fields and clear fields set to null', () => {
  const subagents = new Map();
  const first = upsertSubagent(subagents, {
    sessionId: 'child', title: 'Test investigator', state: 'running', capabilities: { cancel: {} },
  }, 'root');
  const second = upsertSubagent(subagents, { sessionId: 'child', state: 'idle', title: null }, 'other-parent');

  assert.equal(first, second);
  assert.equal(second.title, undefined);
  assert.equal(second.state, 'idle');
  assert.deepEqual(second.capabilities, { cancel: {} });
  assert.equal(second.parentSessionId, 'root');
});

test('ACP V2 plans replace by ID and known plans can be removed', () => {
  const plans = new Map();
  applyPlanUpdate(plans, { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'goal', entries: [{ content: 'Inspect', status: 'pending' }] } });
  applyPlanUpdate(plans, { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'goal', content: '# Updated plan' } });

  assert.deepEqual([...plans.values()], [{ type: 'markdown', planId: 'goal', content: '# Updated plan' }]);
  assert.equal(applyPlanUpdate(plans, { sessionUpdate: 'plan_removed', planId: 'missing' }), null);
  assert.equal(applyPlanUpdate(plans, { sessionUpdate: 'plan_removed', planId: 'goal' }).content, '# Updated plan');
  assert.equal(plans.size, 0);
});

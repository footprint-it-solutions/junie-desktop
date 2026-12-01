'use strict';

function normalizeInitializeResult(result = {}) {
  const protocolVersion = Number(result.protocolVersion);
  const steering = result._meta?.steering || result.agentCapabilities?._meta?.steering || {};
  const steeringCapabilities = {
    supported: steering.supported === true,
    idleBehaviors: Array.isArray(steering.idleBehaviors) ? steering.idleBehaviors.filter((item) => typeof item === 'string') : [],
  };
  if (protocolVersion === 1) {
    return {
      protocolVersion,
      capabilities: result.agentCapabilities || {},
      formElicitation: false,
      steeringCapabilities,
    };
  }
  if (protocolVersion === 2) {
    const session = result.capabilities?.session;
    const prompt = session?.prompt || {};
    return {
      protocolVersion,
      formElicitation: true,
      steeringCapabilities,
      capabilities: {
        loadSession: false,
        promptCapabilities: {
          image: prompt.image != null,
          audio: prompt.audio != null,
          embeddedContext: prompt.embeddedContext != null,
        },
        sessionCapabilities: session ? {
          list: {}, resume: {}, close: {},
          ...(session.delete != null ? { delete: {} } : {}),
        } : {},
      },
    };
  }
  throw new Error(`Junie ACP selected unsupported protocol version ${result.protocolVersion}.`);
}

function statusFromV2Update(update = {}) {
  if (update.sessionUpdate !== 'state_update') return null;
  if (update.state === 'running') return 'working';
  if (update.state === 'requires_action') return 'needs-action';
  if (update.state === 'idle') return update.stopReason === 'error' ? 'error' : 'ready';
  if (update.state === 'unknown') return 'unknown';
  return null;
}

function sessionUpdateScope(params = {}, rootSessionId = '') {
  const sessionId = String(params.sessionId || '');
  const rootId = String(rootSessionId || '');
  return { sessionId, isRoot: !sessionId || !rootId || sessionId === rootId };
}

function upsertSubagent(subagents, update = {}, parentSessionId = '') {
  const sessionId = String(update.sessionId || '');
  if (!sessionId) return null;
  const current = subagents.get(sessionId) || { sessionId };
  if (!current.parentSessionId) current.parentSessionId = String(parentSessionId || '');
  for (const key of ['title', 'description', 'capabilities', 'state', 'cwd', 'additionalDirectories']) {
    if (!Object.prototype.hasOwnProperty.call(update, key)) continue;
    if (update[key] === null) delete current[key];
    else current[key] = update[key];
  }
  subagents.set(sessionId, current);
  return current;
}

function applyPlanUpdate(plans, update = {}) {
  if (update.sessionUpdate === 'plan_update' && update.plan?.planId) {
    const plan = { ...update.plan };
    plans.set(String(plan.planId), plan);
    return plan;
  }
  if (update.sessionUpdate === 'plan_removed') {
    const planId = String(update.planId || '');
    if (!plans.has(planId)) return null;
    const removed = plans.get(planId);
    plans.delete(planId);
    return removed;
  }
  return null;
}

module.exports = { normalizeInitializeResult, statusFromV2Update, sessionUpdateScope, upsertSubagent, applyPlanUpdate };

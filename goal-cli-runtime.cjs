'use strict';

const MAX_JSONL_LINE_LENGTH = 10 * 1024 * 1024;

function parseGoalCommand(text) {
  const match = String(text || '').trim().match(/^\/goal(?:[ \t]+([\s\S]*)|(?:\r?\n+)([\s\S]*))?$/i);
  return match ? { task: String(match[1] || match[2] || '').trim() } : null;
}

function acpAdvertisesGoal(commands) {
  return (Array.isArray(commands) ? commands : []).some((command) => (
    String(command?.name || '').replace(/^\//, '').toLowerCase() === 'goal'
  ));
}

function buildGoalArguments({ task, workspace, model = '', effort = '' }) {
  const prompt = String(task || '').trim();
  const project = String(workspace || '').trim();
  if (!prompt) throw new Error('Enter a task after /goal.');
  if (!project) throw new Error('Choose a project before starting a Goal.');

  const args = ['--input-format', 'json', '--project', project, '--output-format', 'json-stream', '--skip-update-check'];
  if (model) args.push('--model', String(model));
  if (effort && model) args.push('--effort', String(effort));
  return args;
}

function encodeGoalTaskInput(task, sessionId = '') {
  const prompt = String(task || '').trim();
  if (!prompt) throw new Error('Enter a task after /goal.');
  const input = {
    ...(sessionId ? { sessionId: String(sessionId) } : {}),
    orchestratedTask: { task: prompt },
  };
  return `${JSON.stringify(input)}\n`;
}

function assertGoalSessionId(requestedSessionId, actualSessionId) {
  const requested = String(requestedSessionId || '');
  const actual = String(actualSessionId || '');
  if (requested && actual !== requested) {
    throw new Error('Junie started a new Goal session instead of resuming this session, so the prior Goal context was not carried forward.');
  }
}

function parseJsonLine(line) {
  try {
    const value = JSON.parse(String(line || '').trim());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

class JsonlDecoder {
  constructor(onRecord, maxLineLength = MAX_JSONL_LINE_LENGTH) {
    this.onRecord = onRecord;
    this.maxLineLength = maxLineLength;
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += String(chunk || '');
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        const record = parseJsonLine(line);
        if (record) this.onRecord(record);
      }
    }
    if (this.buffer.length > this.maxLineLength) throw new Error('Junie returned an oversized JSONL record.');
  }

  finish() {
    const line = this.buffer.trim();
    this.buffer = '';
    if (!line) return;
    if (line.length > this.maxLineLength) throw new Error('Junie returned an oversized JSONL record.');
    const record = parseJsonLine(line);
    if (record) this.onRecord(record);
  }
}

function buildGoalContextTask(task, messages, maxContextCharacters = 50000, { continuation = false } = {}) {
  const prompt = String(task || '').trim();
  const prior = (Array.isArray(messages) ? messages : [])
    .filter((message) => ['user', 'assistant'].includes(message?.role) && String(message.text || '').trim())
    .map((message) => ({ role: message.role, text: String(message.text).trim() }));
  if (!prior.length) return { task: prompt, includedMessages: 0, omittedMessages: 0 };

  const selected = [];
  let used = 0;
  let omittedMessages = 0;
  for (let index = prior.length - 1; index >= 0; index -= 1) {
    const message = prior[index];
    const blockLength = message.text.length + 24;
    if (used + blockLength > maxContextCharacters) {
      omittedMessages += 1;
      continue;
    }
    selected.unshift(message);
    used += blockLength;
  }
  if (!selected.length) return { task: prompt, includedMessages: 0, omittedMessages: prior.length };

  const transcript = selected.map((message) => `${message.role === 'user' ? 'User' : 'Junie'}:\n${message.text}`).join('\n\n');
  const omittedNote = omittedMessages ? `\n\n[${omittedMessages} earlier message${omittedMessages === 1 ? '' : 's'} omitted because the context limit was reached.]` : '';
  const heading = continuation
    ? 'Newer conversation from this Junie Desktop session since the previous Goal task follows. Use it as additional context.'
    : 'Prior conversation from this Junie Desktop session follows. Use it as context for the Goal task.';
  const context = `${heading}\n\n${transcript}${omittedNote}`;
  return {
    task: `${context}\n\nGoal task:\n${prompt}`,
    includedMessages: selected.length,
    omittedMessages,
  };
}

function formatGoalResult(result = {}) {
  const answer = typeof result.result === 'string' ? result.result.trim() : '';
  if (answer) return answer;
  const changes = Array.isArray(result.changes) ? result.changes : [];
  if (changes.length) return `Goal completed.\n\n${changes.map((change) => `- ${typeof change === 'string' ? change : JSON.stringify(change)}`).join('\n')}`;
  return 'Goal completed.';
}

function formatGoalFailure(result = {}, fallback = '') {
  const errors = Array.isArray(result.errors) ? result.errors.filter(Boolean).map(String) : [];
  if (errors.length) return errors.join('\n');
  if (fallback) return String(fallback);
  return 'The Junie CLI Goal run failed. Check the Junie CLI log for details.';
}

class GoalRunRegistry {
  constructor() {
    this.runs = new Map();
  }

  register(sessionId, child, done) {
    const key = String(sessionId || '');
    if (!key || !child) throw new Error('A desktop session and Goal process are required.');
    if (this.runs.has(key)) throw new Error('A Goal task is already running in this session.');
    const run = { child, done, cancelled: false };
    this.runs.set(key, run);
    return run;
  }

  get(sessionId) {
    return this.runs.get(String(sessionId || '')) || null;
  }

  cancel(sessionId, terminate) {
    const run = this.get(sessionId);
    if (!run || run.cancelled) return false;
    run.cancelled = true;
    terminate(run.child);
    return true;
  }

  finish(sessionId, run) {
    const key = String(sessionId || '');
    if (this.runs.get(key) !== run) return false;
    this.runs.delete(key);
    return true;
  }

  async cancelAll(terminate) {
    const active = [...this.runs.entries()];
    for (const [sessionId] of active) this.cancel(sessionId, terminate);
    await Promise.allSettled(active.map(([, run]) => run.done));
  }
}

module.exports = {
  JsonlDecoder,
  GoalRunRegistry,
  buildGoalArguments,
  buildGoalContextTask,
  encodeGoalTaskInput,
  acpAdvertisesGoal,
  assertGoalSessionId,
  formatGoalFailure,
  formatGoalResult,
  parseGoalCommand,
  parseJsonLine,
};

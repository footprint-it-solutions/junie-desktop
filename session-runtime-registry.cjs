'use strict';

class SessionRuntimeRegistry {
  constructor() {
    this.runtimes = new Map();
    this.openings = new Map();
    this.statuses = new Map();
    this.prompts = new Set();
    this.closing = null;
  }

  get(sessionId) {
    return this.runtimes.get(String(sessionId || '')) || null;
  }

  set(sessionId, runtime) {
    const key = String(sessionId || '');
    if (!key || !runtime) throw new Error('A session ID and runtime are required.');
    if (this.closing) throw new Error('Junie Desktop is closing.');
    this.runtimes.set(key, runtime);
    if (!this.statuses.has(key)) this.statuses.set(key, 'ready');
    return runtime;
  }

  async getOrOpen(sessionId, factory) {
    const key = String(sessionId || '');
    if (!key) throw new Error('A session ID is required.');
    if (this.closing) throw new Error('Junie Desktop is closing.');
    const existing = this.get(key);
    if (existing) return existing;
    const pending = this.openings.get(key);
    if (pending) return pending;

    const opening = Promise.resolve().then(factory).then(async (runtime) => {
      if (this.closing) {
        await runtime?.close?.();
        throw new Error('Junie Desktop is closing.');
      }
      this.set(key, runtime);
      if (this.status(key) === 'opening') this.setStatus(key, 'ready');
      return runtime;
    }).catch((error) => {
      this.setStatus(key, 'error');
      throw error;
    }).finally(() => {
      if (this.openings.get(key) === opening) this.openings.delete(key);
    });
    this.openings.set(key, opening);
    this.statuses.set(key, 'opening');
    return opening;
  }

  setStatus(sessionId, status) {
    const key = String(sessionId || '');
    if (key) this.statuses.set(key, String(status || 'ready'));
  }

  status(sessionId) {
    return this.statuses.get(String(sessionId || '')) || (this.get(sessionId) ? 'ready' : 'idle');
  }

  hasPrompt(sessionId) {
    return this.prompts.has(String(sessionId || ''));
  }

  delete(sessionId) {
    const key = String(sessionId || '');
    this.statuses.delete(key);
    this.prompts.delete(key);
    return this.runtimes.delete(key);
  }

  detach(sessionId, runtime, status = 'disconnected') {
    const key = String(sessionId || '');
    if (this.runtimes.get(key) !== runtime) return false;
    this.runtimes.delete(key);
    this.endPrompt(key);
    this.setStatus(key, status);
    return true;
  }

  get size() {
    return this.runtimes.size;
  }

  snapshotStatuses() {
    return Object.fromEntries(this.statuses);
  }

  async withPrompt(sessionId, operation) {
    const key = String(sessionId || '');
    const runtime = this.get(key);
    if (!runtime) throw new Error('Open the session before sending a message.');
    this.beginPrompt(key);
    try {
      return await operation(runtime);
    } finally {
      this.endPrompt(key);
    }
  }

  beginPrompt(sessionId) {
    const key = String(sessionId || '');
    if (!this.get(key)) throw new Error('Open the session before sending a message.');
    if (this.prompts.has(key)) throw new Error('This session already has a prompt in progress.');
    if (['working', 'needs-action', 'unknown'].includes(this.status(key))) throw new Error('Junie still has foreground work in this session.');
    this.prompts.add(key);
  }

  endPrompt(sessionId) {
    this.prompts.delete(String(sessionId || ''));
  }

  cancel(sessionId) {
    const key = String(sessionId || '');
    const runtime = this.get(key);
    if (!runtime || (!this.hasPrompt(key) && !['working', 'needs-action', 'unknown'].includes(this.status(key)))) return false;
    runtime.notify('session/cancel', { sessionId: runtime.sessionId });
    return true;
  }

  async close(sessionId) {
    const key = String(sessionId || '');
    const pending = this.openings.get(key);
    if (pending) {
      try { await pending; } catch {}
    }
    const runtime = this.runtimes.get(key);
    this.runtimes.delete(key);
    this.statuses.delete(key);
    this.prompts.delete(key);
    if (runtime) await runtime.close();
  }

  async closeAll() {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      await Promise.allSettled([...this.openings.values()]);
      await Promise.allSettled([...this.runtimes.keys()].map((sessionId) => this.close(sessionId)));
    })();
    return this.closing;
  }
}

module.exports = { SessionRuntimeRegistry };

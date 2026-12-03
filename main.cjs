'use strict';

const { app, BrowserWindow, dialog, ipcMain, session, Menu, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn, execFile, execFileSync } = require('node:child_process');
const readline = require('node:readline');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const unbzip2 = require('unbzip2-stream');
const tar = require('tar');
const yaml = require('js-yaml');
const { SessionRuntimeRegistry } = require('./session-runtime-registry.cjs');
const { normalizeInitializeResult, statusFromV2Update, sessionUpdateScope, upsertSubagent, applyPlanUpdate } = require('./acp-protocol.cjs');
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
} = require('./goal-cli-runtime.cjs');

const APP_VERSION = app.getVersion();
const DEFAULT_PREFERENCES = {
  theme: 'system',
  model: '',
  effort: '',
  sttProvider: 'parakeet',
  sttUrl: '',
  ttsUrl: '',
  ttsVoice: 'bf_lily',
  ttsSpeed: 1,
  audioInputDeviceId: '',
  audioOutputDeviceId: '',
  appLanguage: 'en-GB',
};

let mainWindow;
let stateFile;
let state;
let remoteVoiceServicesEnabled = false;
let stateNeedsPersistence = false;
const sessionRuntimes = new SessionRuntimeRegistry();
const acpProcesses = new Set();
const goalRuns = new GoalRunRegistry();
let imagePreviewWindow = null;
let pendingImagePreview = null;
let persistTimer;
let junieExecutable = '';
let junieInstalled = false;
let junieVersion = '';
let junieVersionPromise = null;
let kokoroTts = null;
let kokoroTtsPromise = null;
let g2pProcess = null;
let g2pRequestId = 0;
const g2pPendingRequests = new Map();
let kokoroModelPromise = null;
let parakeetModelPromise = null;
let parakeetRuntimePromise = null;
let parakeetServerPromise = null;
let parakeetServer = null;
let parakeetServerUrl = '';
let parakeetDownloadController = null;
let appQuitting = false;

const KOKORO_MODEL_ARCHIVE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2';
const KOKORO_MODEL_DIRECTORY = 'kokoro-multi-lang-v1_0';
const PARAKEET_MODEL_URL = 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3/resolve/541d1f99c6b0c3cd0b11a95167540bb8edefd82b/parakeet-tdt-0.6b-v3.q8_0.gguf?download=true';
const PARAKEET_MODEL_FILENAME = 'parakeet-tdt-0.6b-v3.q8_0.gguf';
const PARAKEET_MODEL_SIZE = 713975456;
const PARAKEET_MODEL_SHA256 = 'e3880d0aaaaf2c308ea2c35016b2b895c423eb3fda924c1b463d1c19b7f4d32e';
const NEMO_SPEECH_VERSION = '0.3.0';
const NEMO_SPEECH_ARCHIVE_FILENAME = `nemo-speech-${NEMO_SPEECH_VERSION}-windows-x86_64-cpu.zip`;
const NEMO_SPEECH_ARCHIVE_SHA256 = '4ed9740e361e4653f56c3dce7d1e81883a1c8b831c1bd7d01567fff1130b5b05';
const NEMO_SPEECH_DIRECTORY = `nemo-speech-${NEMO_SPEECH_VERSION}-windows-x86_64-cpu`;
const KOKORO_SPEAKER_IDS = {
  af_alloy: 0, af_aoede: 1, af_bella: 2, af_heart: 3, af_jessica: 4, af_kore: 5,
  af_nicole: 6, af_nova: 7, af_river: 8, af_sarah: 9, af_sky: 10,
  am_adam: 11, am_echo: 12, am_eric: 13, am_fenrir: 14, am_liam: 15,
  am_michael: 16, am_onyx: 17, am_puck: 18, am_santa: 19,
  bf_alice: 20, bf_emma: 21, bf_isabella: 22, bf_lily: 23,
  bm_daniel: 24, bm_fable: 25, bm_george: 26, bm_lewis: 27,
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeWorkspace(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Choose a project folder first.');
  const workspace = path.resolve(raw);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error('Choose an existing project folder.');
  }
  return workspace;
}

function defaultState() {
  return {
    version: 1,
    activeWorkspace: '',
    activeSessionId: '',
    workspaces: [],
    sessions: [],
    hiddenNativeSessions: [],
    preferences: { ...DEFAULT_PREFERENCES },
  };
}

function loadApplicationConfig() {
  const configFile = path.join(app.getPath('userData'), 'config.yaml');
  if (!fs.existsSync(configFile)) return false;
  try {
    const config = yaml.load(fs.readFileSync(configFile, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
    const experimentalFeatures = config.experimentalFeatures;
    return config.enableRemoteVoiceServices === true
      || experimentalFeatures === true
      || (experimentalFeatures && typeof experimentalFeatures === 'object' && experimentalFeatures.remoteVoiceServices === true);
  } catch {
    return false;
  }
}

function loadState() {
  try {
    const stored = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const preferences = { ...DEFAULT_PREFERENCES, ...(stored.preferences && typeof stored.preferences === 'object' ? stored.preferences : {}) };
    delete preferences.parakeetUrl;
    if (remoteVoiceServicesEnabled) {
      try { preferences.sttUrl = safeVoiceUrl(preferences.sttUrl, ''); }
      catch { preferences.sttUrl = ''; }
      try { preferences.ttsUrl = safeVoiceUrl(preferences.ttsUrl, ''); }
      catch { preferences.ttsUrl = ''; }
    } else {
      if (preferences.sttProvider !== 'parakeet' || preferences.sttUrl || preferences.ttsUrl) stateNeedsPersistence = true;
      preferences.sttProvider = 'parakeet';
      preferences.sttUrl = '';
      preferences.ttsUrl = '';
    }
    if (!Object.hasOwn(KOKORO_SPEAKER_IDS, preferences.ttsVoice)) preferences.ttsVoice = DEFAULT_PREFERENCES.ttsVoice;
    delete preferences.sshHost;
    if (![1, 1.1, 1.15, 1.2].includes(Number(preferences.ttsSpeed))) preferences.ttsSpeed = DEFAULT_PREFERENCES.ttsSpeed;
    else preferences.ttsSpeed = Number(preferences.ttsSpeed);
    if (typeof preferences.audioInputDeviceId !== 'string') preferences.audioInputDeviceId = DEFAULT_PREFERENCES.audioInputDeviceId;
    if (typeof preferences.audioOutputDeviceId !== 'string') preferences.audioOutputDeviceId = DEFAULT_PREFERENCES.audioOutputDeviceId;
    return {
      ...defaultState(),
      ...stored,
      workspaces: Array.isArray(stored.workspaces) ? stored.workspaces.filter((item) => typeof item === 'string') : [],
      sessions: Array.isArray(stored.sessions) ? stored.sessions.filter((item) => item && typeof item.id === 'string' && typeof item.nativeId === 'string') : [],
      hiddenNativeSessions: Array.isArray(stored.hiddenNativeSessions) ? stored.hiddenNativeSessions.filter((item) => item && typeof item.workspace === 'string' && typeof item.nativeId === 'string') : [],
      preferences,
    };
  } catch {
    return defaultState();
  }
}

function persistState() {
  if (!stateFile || !state) return;
  const temporary = `${stateFile}.tmp`;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, stateFile);
}

function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try { persistState(); } catch (error) { sendEvent({ type: 'error', message: `Could not save local session history: ${error.message}` }); }
  }, 300);
}

function sendEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('junie:event', event);
}

function snapshot() {
  const selectedRuntime = sessionRuntimes.get(state.activeSessionId);
  const model = selectedRuntime ? selectedRuntime.model : state.preferences.model;
  const effort = selectedRuntime ? selectedRuntime.effort : state.preferences.effort;
  return {
    version: APP_VERSION,
    activeWorkspace: state.activeWorkspace,
    activeSessionId: state.activeSessionId,
    workspaces: [...state.workspaces],
    sessions: clone(state.sessions),
    sessionStatuses: sessionRuntimes.snapshotStatuses(),
    hiddenNativeSessions: state.hiddenNativeSessions.map(({ nativeId, workspace }) => ({ nativeId, workspace })),
    preferences: { ...state.preferences },
    currentModel: model || '',
    currentEffort: effort || '',
    modelSettingsActive: Boolean(selectedRuntime),
    screenshotToolAvailable: process.platform === 'win32',
    junieInstalled,
    junieVersion,
    juniePath: junieExecutable,
    features: { remoteVoiceServices: remoteVoiceServicesEnabled },
  };
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function expandWindowsEnvironment(value) {
  const environment = new Map(Object.entries(process.env).map(([key, item]) => [key.toLowerCase(), item]));
  return String(value).replace(/%([^%]+)%/g, (match, name) => environment.get(name.toLowerCase()) || match);
}

function readWindowsRegistryPath(key) {
  try {
    const output = execFileSync('reg.exe', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true });
    const line = output.split(/\r?\n/).find((entry) => /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+/i.test(entry));
    return line ? line.replace(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+/i, '').trim() : '';
  } catch {
    return '';
  }
}

function searchPathEntries() {
  const values = [process.env.PATH || process.env.Path || ''];
  if (process.platform === 'win32') {
    values.push(readWindowsRegistryPath('HKCU\\Environment'));
    values.push(readWindowsRegistryPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'));
    values.push(path.join(process.env.USERPROFILE || os.homedir(), '.local', 'bin'));
  }

  const seen = new Set();
  return values.flatMap((value) => expandWindowsEnvironment(value).split(path.delimiter))
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter((entry) => {
      if (!entry) return false;
      const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function junieEnvironment() {
  const environment = { ...process.env };
  if (process.platform === 'win32') environment.PATH = searchPathEntries().join(path.delimiter);
  return environment;
}

function findOnPath(names) {
  const extensions = process.platform === 'win32'
    ? [...new Set((process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => ext.toLowerCase()))]
    : [''];
  for (const directory of searchPathEntries()) {
    for (const name of names) {
      const ext = path.extname(name) ? [''] : extensions;
      for (const suffix of ext) {
        const candidate = path.join(directory.replace(/^"|"$/g, ''), `${name}${suffix}`);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
      }
    }
  }
  return '';
}

function junieLaunch(args) {
  if (!junieInstalled || !junieExecutable) throw new Error('Junie CLI was not found when Junie Desktop started. Install it and restart Junie Desktop.');
  const executable = junieExecutable;
  if (process.platform !== 'win32') return { command: executable, args, shell: false };
  if (/\.(exe|com)$/i.test(executable)) return { command: executable, args, shell: false };

  // PowerShell invokes the official Windows .cmd/.bat launcher without cmd.exe
  // parsing user-selected project paths as shell syntax.
  const commandLine = `& ${quotePowerShell(executable)} ${args.map(quotePowerShell).join(' ')}`;
  return { command: process.env.POWERSHELL_EXE || 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', commandLine], shell: false };
}

function checkJunie() {
  try {
    if (process.platform === 'win32') {
      junieExecutable = findOnPath(['junie.exe', 'junie.com', 'junie.cmd', 'junie.bat']);
      return Boolean(junieExecutable);
    }
    junieExecutable = execFileSync('which', ['junie'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return Boolean(junieExecutable);
  } catch {
    return false;
  }
}

function readJunieVersion() {
  if (junieVersionPromise) return junieVersionPromise;
  if (!junieInstalled) return Promise.resolve('');
  const launch = junieLaunch(['--version']);
  junieVersionPromise = new Promise((resolve) => {
    execFile(launch.command, launch.args, {
      env: junieEnvironment(),
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const rawOutput = String(stdout || '').trim() || String(stderr || '').trim();
      const output = rawOutput.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
      junieVersion = output.slice(0, 300);
      if (!junieVersion) junieVersion = 'Unavailable';
      sendEvent({ type: 'cli-info-updated', version: junieVersion });
      resolve(junieVersion);
    });
  });
  return junieVersionPromise;
}

function installApplicationMenu() {
  const isMac = process.platform === 'darwin';
  const toggleWindowZoom = () => {
    const target = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!target || target.isDestroyed()) return;
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
  };
  const template = [
    { label: 'File', submenu: [
      { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => sendEvent({ type: 'open-preferences' }) },
      { type: 'separator' },
      { role: 'close' },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'delete' }, { type: 'separator' }, { role: 'selectAll' },
    ] },
    { label: 'View', submenu: [
      { role: 'reload', accelerator: 'CmdOrCtrl+R' },
      { role: 'forceReload', accelerator: 'CmdOrCtrl+Shift+R' },
      { role: 'toggleDevTools', accelerator: isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I' },
      { type: 'separator' },
      { role: 'resetZoom', label: 'Actual Size', accelerator: 'CmdOrCtrl+0' },
      { role: 'zoomIn', accelerator: 'CmdOrCtrl+=' },
      { role: 'zoomOut', accelerator: 'CmdOrCtrl+-' },
      { type: 'separator' },
      { role: 'togglefullscreen', accelerator: isMac ? 'Control+Command+F' : 'F11' },
    ] },
    { label: 'Window', submenu: [
      { role: 'minimize' },
      { label: 'Zoom', click: toggleWindowZoom },
      { type: 'separator' },
      { role: 'close' },
      ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
    ] },
    { label: 'Help', submenu: [
      { label: 'About Junie Desktop', click: async () => {
        const cliVersion = await readJunieVersion();
        const cliInfo = junieInstalled ? (cliVersion || 'Checking…') : 'Not found at startup';
        await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'About Junie Desktop',
          message: `Junie Desktop ${APP_VERSION}`,
          detail: `Junie Desktop uses the Junie CLI installed on this computer. Model access and billing follow your Junie account.\n\nJunie CLI: ${cliInfo}`,
        });
      } },
      { label: 'Diagnostics', click: () => sendEvent({ type: 'open-diagnostics' }) },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function listJunieModels(workspace) {
  const cwd = normalizeWorkspace(workspace || state.activeWorkspace);
  const launch = junieLaunch(['list-models']);
  return new Promise((resolve, reject) => {
    execFile(launch.command, launch.args, {
      cwd,
      env: junieEnvironment(),
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const details = String(stderr || stdout || '').trim();
        reject(new Error(details || `Junie could not list available models (${error.message}).`));
        return;
      }
      try {
        const jsonStart = String(stdout).indexOf('{');
        if (jsonStart < 0) throw new Error('Junie did not return model data.');
        const parsed = JSON.parse(String(stdout).slice(jsonStart));
        if (!Array.isArray(parsed.models)) throw new Error('Junie returned an invalid model list.');
        const models = parsed.models.filter((model) => model && typeof model.id === 'string' && typeof model.displayName === 'string').map((model) => ({
          id: model.id,
          displayName: model.displayName,
          efforts: Array.isArray(model.efforts) ? model.efforts.filter((effort) => typeof effort === 'string') : [],
          defaultEffort: typeof model.defaultEffort === 'string' ? model.defaultEffort : '',
          default: Boolean(model.default),
        }));
        if (!models.length) throw new Error('Junie returned no available models.');
        resolve({ models, default: String(parsed.default || ''), defaultEffort: String(parsed.defaultEffort || '') });
      } catch (parseError) {
        reject(new Error(`Could not read Junie's model list: ${parseError.message}`));
      }
    });
  });
}

class AcpProcess {
  constructor(workspace, appSessionId = '', settings = {}) {
    this.workspace = workspace;
    this.appSessionId = appSessionId;
    this.model = String(settings.model || '').trim();
    this.effort = String(settings.effort || '').trim();
    this.child = null;
    this.buffer = '';
    this.pending = new Map();
    this.requestId = 0;
    this.closed = false;
    this.restarting = false;
    this.sessionId = '';
    this.protocolVersion = 1;
    this.capabilities = {};
    this.steeringCapabilities = { supported: false, idleBehaviors: [] };
    this.configOptions = [];
    this.availableCommands = [];
    this.formElicitation = false;
    this.currentAssistantId = '';
    this.pendingUserMessageId = '';
    this.pendingSteerMessageIds = [];
    this.isReplaying = false;
    this.replayMessages = [];
    this.permissionRequests = new Set();
    this.elicitationRequests = new Map();
    this.subagents = new Map();
    this.plans = new Map();
    this.rootSessionIdHint = '';
    acpProcesses.add(this);
  }

  start() {
    if (appQuitting) throw new Error('Junie Desktop is closing.');
    const args = ['--acp', 'true', '--project', this.workspace, '--skip-update-check'];
    if (this.model) args.push('--model', this.model);
    if (this.effort && this.model) args.push('--effort', this.effort);
    const launch = junieLaunch(args);
    this.child = spawn(launch.command, launch.args, {
      cwd: this.workspace,
      env: junieEnvironment(),
      shell: launch.shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.read(chunk));
    this.child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) sendEvent({ type: 'cli-log', sessionId: this.appSessionId, text: text.slice(-1200) });
    });
    this.child.on('error', (error) => this.failAll(error));
    this.child.on('exit', (code, signal) => {
      if (!this.closed && !this.restarting && this.appSessionId) {
        sessionRuntimes.detach(this.appSessionId, this, 'disconnected');
        sendEvent({ type: 'session-status', sessionId: this.appSessionId, status: 'disconnected', message: `Junie exited (${signal || code || 'unknown'}).` });
      }
      this.failAll(new Error(`Junie process stopped (${signal || code || 'unknown'}).`));
    });
  }

  read(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      this.handleMessage(message);
    }
  }

  handleMessage(message) {
    if (message.method) {
      if (Object.prototype.hasOwnProperty.call(message, 'id')) this.handleRequest(message);
      else this.handleNotification(message);
      return;
    }
    const key = String(message.id);
    const pending = this.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(key);
    if (message.error) pending.reject(new Error(message.error.message || 'Junie ACP request failed.'));
    else pending.resolve(message.result || {});
  }

  write(message) {
    if (!this.child || this.child.killed || !this.child.stdin.writable) throw new Error('Junie ACP is not connected.');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}, timeoutMs = 120000) {
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`Junie did not answer ${method} in time.`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
      try { this.write({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(String(id)); reject(error); }
    });
  }

  notify(method, params = {}) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id, result) {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id, code, message) {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  respondElicitation(id, result) {
    const key = String(id);
    if (!this.elicitationRequests.has(key)) throw new Error('This form request is no longer active.');
    this.respond(id, result);
    this.elicitationRequests.delete(key);
  }

  async initialize() {
    this.start();
    let result = await this.request('initialize', {
      protocolVersion: 2,
      info: { name: 'junie-desktop', title: 'Junie Desktop', version: APP_VERSION },
      capabilities: { elicitation: { form: {} } },
    });
    let normalized = normalizeInitializeResult(result);
    if (normalized.protocolVersion === 1) {
      await this.restartForV1();
      result = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'junie-desktop', title: 'Junie Desktop', version: APP_VERSION },
        clientCapabilities: { session: { configOptions: {} } },
      });
      normalized = normalizeInitializeResult(result);
      if (normalized.protocolVersion !== 1) throw new Error('Junie changed protocol versions during ACP fallback.');
    }
    this.protocolVersion = normalized.protocolVersion;
    this.formElicitation = normalized.formElicitation;
    this.capabilities = normalized.capabilities;
    this.steeringCapabilities = normalized.steeringCapabilities || { supported: false, idleBehaviors: [] };
    this.notify('initialized', {});
    return this.capabilities;
  }

  async restartForV1() {
    const child = this.child;
    this.restarting = true;
    this.buffer = '';
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      let timer;
      await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 1000); })]);
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && child.pid) {
          try { spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
        }
        try { child.kill('SIGKILL'); } catch {}
        await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 500); })]);
        clearTimeout(timer);
      }
    }
    if (this.closed || appQuitting) throw new Error('Junie Desktop is closing.');
    this.child = null;
    this.restarting = false;
    this.start();
  }

  handleRequest(message) {
    if (message.method === 'session/request_permission') {
      this.permissionRequests.add(String(message.id));
      const nativeSessionId = String(message.params?.sessionId || '');
      const childSessionId = nativeSessionId && nativeSessionId !== (this.sessionId || this.rootSessionIdHint) ? nativeSessionId : '';
      sendEvent({ type: 'permission-request', sessionId: this.appSessionId, ...(childSessionId ? { childSessionId, sessionLabel: this.subagents.get(childSessionId)?.title || 'Junie subagent' } : {}), requestId: message.id, params: message.params || {} });
      return;
    }
    if (message.method === 'elicitation/create' && this.protocolVersion === 2) {
      if (!this.formElicitation || message.params?.mode !== 'form') {
        this.respondError(message.id, -32602, 'Junie Desktop supports form elicitation only.');
        return;
      }
      this.elicitationRequests.set(String(message.id), message.params || {});
      const nativeSessionId = String(message.params?.sessionId || '');
      const childSessionId = nativeSessionId && nativeSessionId !== (this.sessionId || this.rootSessionIdHint) ? nativeSessionId : '';
      sendEvent({ type: 'elicitation-request', sessionId: this.appSessionId, ...(childSessionId ? { childSessionId, sessionLabel: this.subagents.get(childSessionId)?.title || 'Junie subagent' } : {}), requestId: message.id, params: message.params || {} });
      return;
    }
    this.respondError(message.id, -32601, 'Unsupported ACP client request.');
  }

  handleNotification(message) {
    if (message.method === '$/cancel_request') {
      const requestId = message.params && message.params.requestId;
      if (requestId !== undefined && this.permissionRequests.has(String(requestId))) {
        this.permissionRequests.delete(String(requestId));
        this.respond(requestId, { outcome: { outcome: 'cancelled' } });
        sendEvent({ type: 'permission-cancelled', sessionId: this.appSessionId, requestId });
      } else if (requestId !== undefined && this.elicitationRequests.has(String(requestId))) {
        this.elicitationRequests.delete(String(requestId));
        this.respond(requestId, { action: 'cancel' });
        sendEvent({ type: 'elicitation-cancelled', sessionId: this.appSessionId, requestId });
      }
      return;
    }
    if (message.method !== 'session/update') return;
    const params = message.params || {};
    const update = params.update || {};
    const scope = sessionUpdateScope(params, this.sessionId || this.rootSessionIdHint);
    const event = { type: 'acp-update', sessionId: this.appSessionId, update, ...(!scope.isRoot ? { childSessionId: scope.sessionId } : {}) };
    if (scope.isRoot && this.protocolVersion === 2 && ['plan_update', 'plan_removed'].includes(update.sessionUpdate)) {
      const changedPlan = applyPlanUpdate(this.plans, update);
      if (changedPlan) {
        event.plans = [...this.plans.values()];
        const record = findSession(this.appSessionId);
        if (record) {
          record.plans = event.plans;
          schedulePersist();
        }
      }
    }
    if (this.isReplaying) {
      if (update.sessionUpdate === 'replay_complete' && scope.isRoot) {
        this.isReplaying = false;
        const record = findSession(this.appSessionId);
        if (record && this.replayMessages.length) record.messages = this.replayMessages;
        sendEvent({ type: 'history-end', sessionId: this.appSessionId });
        return;
      }
      if (scope.isRoot && this.protocolVersion === 2) publishRootV2Status(this, update);
      if (update.sessionUpdate === 'subagent_update') {
        event.subagent = publicSubagent(upsertSubagent(this.subagents, update, scope.sessionId || this.sessionId || this.rootSessionIdHint));
      } else if (scope.isRoot) captureReplayMessage(this.replayMessages, update);
      else {
        const child = this.subagents.get(scope.sessionId) || upsertSubagent(this.subagents, { sessionId: scope.sessionId }, this.sessionId || this.rootSessionIdHint);
        if (child) {
          child.messages ||= [];
          child.currentAssistantId ||= '';
          child.plans ||= new Map();
          applyPlanUpdate(child.plans, update);
          updateStoredMessage(child, update, child);
        }
      }
      return;
    }
    if (update.sessionUpdate === 'user_message_chunk' && this.protocolVersion === 1) return;
    if (update.sessionUpdate === 'subagent_update') {
      event.subagent = publicSubagent(upsertSubagent(this.subagents, update, scope.sessionId || this.sessionId || this.rootSessionIdHint));
    }
    if (!scope.isRoot) {
      const child = this.subagents.get(scope.sessionId) || upsertSubagent(this.subagents, { sessionId: scope.sessionId }, this.sessionId || this.rootSessionIdHint);
      if (child) {
        child.messages ||= [];
        child.currentAssistantId ||= '';
        child.plans ||= new Map();
        if (update.sessionUpdate === 'state_update') child.state = update.state;
        applyPlanUpdate(child.plans, update);
        updateStoredMessage(child, update, child);
        if (!event.subagent) event.subagent = publicSubagent(child);
      }
      sendEvent(event);
      return;
    }
    if (this.protocolVersion === 2) publishRootV2Status(this, update);
    if (update.sessionUpdate === 'available_commands_update') this.availableCommands = Array.isArray(update.availableCommands) ? update.availableCommands : [];
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
      syncRuntimeModelSettings(this);
      const record = findSession(this.appSessionId);
      if (record) {
        record.model = this.model;
        record.effort = this.effort;
        schedulePersist();
      }
    }
    const record = findSession(this.appSessionId);
    if (record) updateStoredMessage(record, update, this);
    sendEvent(event);
    if (record && ['agent_message', 'agent_message_chunk', 'user_message', 'user_message_chunk'].includes(update.sessionUpdate)) schedulePersist();
  }

  failAll(error) {
    for (const [key, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(key);
    }
  }

  async close() {
    if (this.closed) { acpProcesses.delete(this); return; }
    this.closed = true;
    for (const id of this.permissionRequests) {
      try { this.respond(Number.isNaN(Number(id)) ? id : Number(id), { outcome: { outcome: 'cancelled' } }); } catch {}
      sendEvent({ type: 'permission-cancelled', sessionId: this.appSessionId, requestId: id });
    }
    this.permissionRequests.clear();
    for (const id of this.elicitationRequests.keys()) {
      try { this.respond(Number.isNaN(Number(id)) ? id : Number(id), { action: 'cancel' }); } catch {}
      sendEvent({ type: 'elicitation-cancelled', sessionId: this.appSessionId, requestId: id });
    }
    this.elicitationRequests.clear();
    if (this.sessionId && this.capabilities.sessionCapabilities?.close) {
      try { await this.request('session/close', { sessionId: this.sessionId }, 3000); } catch {}
    }
    if (this.child && this.child.pid) {
      const pid = this.child.pid;
      try { this.child.kill(); } catch {}
      if (process.platform === 'win32') {
        const timer = setTimeout(() => {
          try { spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
        }, 1800);
        timer.unref();
      }
    }
    this.failAll(new Error('Junie session was closed.'));
    acpProcesses.delete(this);
  }
}

function publishRootV2Status(runtime, update) {
  const status = statusFromV2Update(update);
  if (!status) return;
  if (status === 'ready' || status === 'error') sessionRuntimes.endPrompt(runtime.appSessionId);
  sessionRuntimes.setStatus(runtime.appSessionId, status);
  if (status === 'ready') {
    runtime.pendingSteerMessageIds = [];
    runtime.pendingUserMessageId = '';
  }
  sendEvent({ type: 'session-status', sessionId: runtime.appSessionId, status, ...(update.error?.message ? { message: update.error.message } : {}) });
  if (status === 'ready') void drainQueuedPrompts(runtime.appSessionId);
}

function findSession(id) {
  return state.sessions.find((item) => item.id === id) || null;
}

function imagePreviewData(block) {
  if (!block || block.type !== 'image' || !block.data || block.data.length > 180000) return '';
  return `data:${block.mimeType || 'image/png'};base64,${block.data}`;
}

function captureReplayMessage(messages, update) {
  const role = ['user_message', 'user_message_chunk'].includes(update.sessionUpdate) ? 'user'
    : ['agent_message', 'agent_message_chunk'].includes(update.sessionUpdate) ? 'assistant' : '';
  if (!role) return;
  const content = update.content || [];
  const messageId = String(update.messageId || '');
  let message = messageId ? messages.find((item) => item.acpId === messageId && item.role === role) : null;
  if (!message && !messageId) {
    const last = messages[messages.length - 1];
    if (last && last.role === role) message = last;
  }
  if (!message) {
    message = { id: crypto.randomUUID(), acpId: messageId, role, text: '', attachments: [], createdAt: Date.now(), complete: false };
    messages.push(message);
  }
  appendACPContent(message, content, update.sessionUpdate === 'user_message' || update.sessionUpdate === 'agent_message');
  if (update.sessionUpdate === 'user_message' || update.sessionUpdate === 'agent_message') message.complete = true;
}

function updateStoredMessage(record, update, runtime) {
  const role = ['user_message', 'user_message_chunk'].includes(update.sessionUpdate) ? 'user'
    : ['agent_message', 'agent_message_chunk'].includes(update.sessionUpdate) ? 'assistant' : '';
  if (!role) return;
  const content = update.content || [];
  const acpId = String(update.messageId || '');
  let message = acpId ? record.messages.find((item) => item.acpId === acpId && item.role === role) : null;
  const pendingSteerMessageId = role === 'user' ? runtime.pendingSteerMessageIds?.[0] : '';
  const pendingUserMessageId = pendingSteerMessageId || runtime.pendingUserMessageId;
  if (!message && role === 'user' && pendingUserMessageId) {
    message = record.messages.find((item) => item.id === pendingUserMessageId);
    if (message && acpId) message.acpId = acpId;
  }
  if (!message && role === 'assistant' && !acpId && runtime.currentAssistantId) {
    message = record.messages.find((item) => item.id === runtime.currentAssistantId);
  }
  if (!message && !acpId) {
    const last = record.messages[record.messages.length - 1];
    if (last && last.role === role) message = last;
  }
  if (!message) {
    message = { id: crypto.randomUUID(), acpId, role, text: '', attachments: [], createdAt: Date.now(), complete: false };
    record.messages.push(message);
    if (role === 'assistant') runtime.currentAssistantId = message.id;
  }
  const whole = update.sessionUpdate === 'user_message' || update.sessionUpdate === 'agent_message';
  appendACPContent(message, content, whole);
  if (pendingSteerMessageId && message.id === pendingSteerMessageId && (whole || acpId)) runtime.pendingSteerMessageIds.shift();
  if (role === 'user' && runtime.pendingUserMessageId === message.id && (whole || acpId)) runtime.pendingUserMessageId = '';
  if (update.sessionUpdate === 'agent_message_chunk' && !String(content.text || '').trim()) runtime.currentAssistantId = message.id;
  if (whole) message.complete = true;
}

function publicSubagent(subagent) {
  if (!subagent) return null;
  const result = {};
  for (const key of ['sessionId', 'parentSessionId', 'title', 'description', 'capabilities', 'state', 'cwd', 'additionalDirectories']) {
    if (subagent[key] !== undefined) result[key] = subagent[key];
  }
  if (subagent.plans instanceof Map) result.plans = [...subagent.plans.values()];
  return result;
}

function appendACPContent(message, content, replace = false) {
  const blocks = Array.isArray(content) ? content : content && typeof content === 'object' ? [content] : [];
  if (replace) {
    message.text = '';
    message.attachments = [];
  }
  for (const block of blocks) {
    if (block.type === 'text') message.text += String(block.text || '');
    if (block.type === 'image') message.attachments.push({ name: 'Screenshot', mimeType: block.mimeType || 'image/png', previewData: imagePreviewData(block) });
  }
}

function ensureWorkspaceRegistered(workspace) {
  if (!state.workspaces.some((item) => samePath(item, workspace))) state.workspaces.unshift(workspace);
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);
}

function findKnownSession(nativeId, workspace) {
  return state.sessions.find((item) => item.nativeId === nativeId && samePath(item.workspace, workspace)) || null;
}

function isNativeSessionHidden(nativeId, workspace) {
  return state.hiddenNativeSessions.some((item) => item.nativeId === nativeId && samePath(item.workspace, workspace))
    || state.sessions.some((item) => item.goalCliSessionId === nativeId && samePath(item.workspace, workspace));
}

function runtimeForSession(sessionId) {
  return sessionRuntimes.get(sessionId);
}

function terminateGoalProcess(child) {
  if (!child) return;
  const pid = Number(child.pid) || 0;
  if (process.platform === 'win32') {
    if (pid) {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => {});
      } catch {}
    }
    try { child.kill('SIGTERM'); } catch {}
    return;
  }

  let groupSignalled = false;
  try {
    if (pid) { process.kill(-pid, 'SIGTERM'); groupSignalled = true; }
    else child.kill('SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  if (!groupSignalled) return;
  const timer = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }, 1500);
  child.once('close', () => clearTimeout(timer));
  timer.unref();
}

function runGoalCli({ sessionId, record, task, model, effort }) {
  if (goalRuns.get(sessionId)) throw new Error('A Goal task is already running in this session.');
  const requestedGoalSessionId = String(record.goalCliSessionId || '');
  const args = buildGoalArguments({
    task,
    workspace: record.workspace,
    model,
    effort,
  });
  const launch = junieLaunch(args);
  const child = spawn(launch.command, launch.args, {
    cwd: record.workspace,
    env: junieEnvironment(),
    shell: launch.shell,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let resolveRun;
  let rejectRun;
  let resultRecord = null;
  let lastError = '';
  let latestSessionId = '';
  let parseError = null;
  let settled = false;
  const done = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject; });
  const run = goalRuns.register(sessionId, child, done);
  const complete = (error, value) => {
    if (settled) return;
    settled = true;
    goalRuns.finish(sessionId, run);
    if (error) rejectRun(error);
    else resolveRun(value);
  };
  const decoder = new JsonlDecoder((event) => {
    if (event.type === 'session' && event.sessionId) {
      latestSessionId = String(event.sessionId);
      if (!requestedGoalSessionId || latestSessionId === requestedGoalSessionId) {
        record.goalCliSessionId = latestSessionId;
        record.updatedAt = Date.now();
        schedulePersist();
      }
    } else if (event.type === 'step') {
      const name = String(event.name || 'Working').replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').slice(0, 160);
      sendEvent({ type: 'goal-progress', sessionId, message: `Goal · ${name}` });
    } else if (event.type === 'error') {
      lastError = String(event.message || event.errors?.join?.('\n') || lastError).slice(0, 4000);
    } else if (event.type === 'result') {
      resultRecord = event;
      if (event.sessionId) {
        latestSessionId = String(event.sessionId);
        if (!requestedGoalSessionId || latestSessionId === requestedGoalSessionId) record.goalCliSessionId = latestSessionId;
      }
    }
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    try { decoder.push(chunk); }
    catch (error) { parseError = error; terminateGoalProcess(child); }
  });
  child.stderr.on('data', (chunk) => {
    const detail = String(chunk || '').trim();
    if (detail) lastError = detail.slice(-4000);
  });
  child.stdin.on('error', (error) => { if (!lastError) lastError = error.message || String(error); });
  child.once('error', (error) => complete(run.cancelled ? null : error, run.cancelled ? { cancelled: true } : null));
  child.once('close', (code, signal) => {
    if (run.cancelled) { complete(null, { cancelled: true }); return; }
    try { decoder.finish(); } catch (error) { parseError ||= error; }
    if (parseError) { complete(parseError); return; }
    try { assertGoalSessionId(requestedGoalSessionId, latestSessionId); }
    catch (error) { complete(error); return; }
    const status = String(resultRecord?.status || '').toLowerCase();
    if (!resultRecord) {
      complete(new Error(lastError || `Junie ended the Goal process without a JSONL result (${signal || code || 'unknown'}).`));
      return;
    }
    if (code !== 0 || ['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      complete(new Error(formatGoalFailure(resultRecord, lastError)));
      return;
    }
    complete(null, { result: resultRecord, sessionId: latestSessionId });
  });
  sendEvent({ type: 'goal-progress', sessionId, message: 'Goal · separate Junie CLI session' });
  try { child.stdin.end(encodeGoalTaskInput(task, record.goalCliSessionId || '')); }
  catch (error) { complete(error); terminateGoalProcess(child); }
  return done;
}

async function closeSessionRuntime(sessionId) {
  const goalRun = goalRuns.get(sessionId);
  if (goalRun) {
    goalRuns.cancel(sessionId, terminateGoalProcess);
    await goalRun.done.catch(() => {});
  }
  if (!sessionRuntimes.get(sessionId)) {
    const opening = [...acpProcesses].find((runtime) => runtime.appSessionId === sessionId);
    if (opening) await opening.close();
  }
  await sessionRuntimes.close(sessionId);
}

async function closeAllSessionRuntimes() {
  const goalClose = goalRuns.cancelAll(terminateGoalProcess);
  const registryClose = sessionRuntimes.closeAll();
  await Promise.allSettled([...acpProcesses].map((runtime) => runtime.close()));
  await Promise.all([goalClose, registryClose]);
}

async function goalCliModelSettings(runtime, record) {
  const configured = String(runtime.model || record.modelPreference || state.preferences.model || '').trim();
  let model = '';
  if (configured && !['default', '__default__'].includes(configured.toLowerCase())) {
    if (/^mix\.(lite|normal|hard|frontier)$/i.test(configured)) model = configured;
    else {
      const catalog = await listJunieModels(record.workspace);
      const selected = listedModelForConfigValue(configured, catalog);
      if (!selected) throw new Error(`The Junie CLI Goal fallback cannot use the selected model “${configured}”. Choose a model listed by the installed Junie CLI.`);
      model = selected.id;
    }
  }
  const effort = String(runtime.effort || record.effortPreference || state.preferences.effort || '').trim();
  return { model, effort: model ? effort : '' };
}

async function listJunieSessions(workspace) {
  const runtime = new AcpProcess(workspace);
  try {
    const capabilities = await runtime.initialize();
    if (!capabilities.sessionCapabilities?.list) return { supported: false, sessions: [] };
    const sessions = [];
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const params = { cwd: workspace };
      if (cursor) params.cursor = cursor;
      const result = await runtime.request('session/list', params, 30000);
      for (const item of result.sessions || []) {
        if (!item.sessionId || !item.cwd || !samePath(item.cwd, workspace)) continue;
        sessions.push({
          nativeId: String(item.sessionId),
          workspace,
          title: String(item.title || '').trim() || 'Junie session',
          updatedAt: item.updatedAt || '',
          imported: true,
        });
      }
      cursor = result.nextCursor || '';
      if (!cursor) break;
    }
    return { supported: true, sessions };
  } finally {
    await runtime.close();
  }
}

async function removeWorkspaceFromDesktop(value) {
  const workspace = path.resolve(String(value || ''));
  const knownWorkspace = state.workspaces.find((item) => samePath(item, workspace));
  if (!knownWorkspace) return { cancelled: false, snapshot: snapshot() };
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Remove project',
    message: `Remove “${path.basename(knownWorkspace)}” from Junie Desktop?`,
    detail: 'This removes the project from the app’s project list only. Its folder, files, and Junie sessions stay as they are and can be opened again later.',
    buttons: ['Remove project', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (result.response !== 0) return { cancelled: true };

  const removingActiveWorkspace = samePath(state.activeWorkspace, knownWorkspace);
  state.workspaces = state.workspaces.filter((item) => !samePath(item, knownWorkspace));
  if (removingActiveWorkspace) {
    state.activeWorkspace = state.workspaces[0] || '';
    state.activeSessionId = '';
  }
  persistState();
  return { cancelled: false, snapshot: snapshot() };
}

async function removeSessionFromDesktop(input = {}) {
  const nativeId = String(input.nativeId || '').trim();
  const workspace = path.resolve(String(input.workspace || ''));
  if (!nativeId || nativeId.length > 500 || !state.workspaces.some((item) => samePath(item, workspace))) {
    throw new Error('This session is no longer available in Junie Desktop.');
  }
  const record = findKnownSession(nativeId, workspace);
  const title = String(input.title || record?.title || 'Junie session').slice(0, 200);
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Delete session',
    message: `Delete “${title}” from Junie Desktop?`,
    detail: 'This removes the session from the visible app history. If Junie CLI advertises session deletion over ACP, it will also be deleted from Junie history. Otherwise it will be hidden here and can be restored with the Sessions history button. Project files are not affected.',
    buttons: ['Delete session', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (confirmation.response !== 0) return { cancelled: true };

  let nativeDeleted = false;
  let nativeDeleteError = '';
  const matchingRuntime = [...sessionRuntimes.runtimes.values()].find((runtime) => runtime.sessionId === nativeId && samePath(runtime.workspace, workspace)) || null;
  const isActive = Boolean(matchingRuntime);
  if (isActive) {
    try {
      if (matchingRuntime.capabilities.sessionCapabilities?.delete) {
        await matchingRuntime.request('session/delete', { sessionId: nativeId }, 30000);
        nativeDeleted = true;
      }
    } catch (error) {
      nativeDeleteError = error.message || String(error);
    }
    await closeSessionRuntime(matchingRuntime.appSessionId);
  } else if (fs.existsSync(workspace)) {
    const runtime = new AcpProcess(workspace);
    try {
      const capabilities = await runtime.initialize();
      if (capabilities.sessionCapabilities?.delete) {
        await runtime.request('session/delete', { sessionId: nativeId }, 30000);
        nativeDeleted = true;
      }
    } catch (error) {
      nativeDeleteError = error.message || String(error);
    } finally {
      await runtime.close();
    }
  }

  state.sessions = state.sessions.filter((item) => !(item.nativeId === nativeId && samePath(item.workspace, workspace)));
  if (nativeDeleted) {
    state.hiddenNativeSessions = state.hiddenNativeSessions.filter((item) => !(item.nativeId === nativeId && samePath(item.workspace, workspace)));
  } else if (!isNativeSessionHidden(nativeId, workspace)) {
    state.hiddenNativeSessions.push({ nativeId, workspace, ...(record ? { sessionRecord: clone(record) } : {}) });
  }
  if (record && state.activeSessionId === record.id) state.activeSessionId = '';
  if (record) await closeSessionRuntime(record.id);
  persistState();
  return { cancelled: false, nativeDeleted, nativeDeleteError, snapshot: snapshot() };
}

function renameSessionInDesktop(input = {}) {
  const nativeId = String(input.nativeId || '').trim();
  const workspace = path.resolve(String(input.workspace || ''));
  const title = String(input.title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  if (!nativeId || nativeId.length > 500 || !state.workspaces.some((item) => samePath(item, workspace))) {
    throw new Error('This session is no longer available in Junie Desktop.');
  }
  if (!title) throw new Error('Enter a name for this session.');
  let record = findKnownSession(nativeId, workspace);
  if (!record) {
    const timestamp = Date.now();
    record = {
      id: crypto.randomUUID(), nativeId, workspace, title: 'Junie session', managed: false,
      customTitle: false, imported: true, messages: [],
      createdAt: input.createdAt || input.updatedAt || timestamp,
      updatedAt: input.updatedAt || input.createdAt || timestamp,
    };
    state.sessions.unshift(record);
    ensureWorkspaceRegistered(workspace);
  }
  record.title = title;
  record.customTitle = true;
  persistState();
  return { session: clone(record), snapshot: snapshot() };
}

function recordSession({ id = crypto.randomUUID(), nativeId, workspace, title, managed = true }) {
  const known = findKnownSession(nativeId, workspace);
  if (known) {
    if (title && !known.customTitle && (!known.title || known.title === 'Junie session')) known.title = title;
    return known;
  }
  const record = { id, nativeId, workspace, title: title || 'New session', managed, customTitle: false, messages: [], createdAt: Date.now(), updatedAt: Date.now() };
  state.sessions.unshift(record);
  ensureWorkspaceRegistered(workspace);
  persistState();
  return record;
}

function syncRuntimeModelSettings(runtime) {
  const modelOption = runtime.configOptions.find((option) => option.category === 'model');
  const effortOption = runtime.configOptions.find((option) => option.category === 'thought_level');
  if (modelOption) runtime.model = String(modelOption.currentValue || '');
  if (effortOption) runtime.effort = String(effortOption.currentValue || '');
}

async function createSession(workspace, title = '') {
  workspace = normalizeWorkspace(workspace || state.activeWorkspace);
  const appSessionId = crypto.randomUUID();
  const runtime = new AcpProcess(workspace, appSessionId, state.preferences);
  sessionRuntimes.set(appSessionId, runtime);
  sessionRuntimes.setStatus(appSessionId, 'opening');
  try {
    await runtime.initialize();
    const result = await runtime.request('session/new', { cwd: workspace, mcpServers: [] });
    if (!result.sessionId) throw new Error('Junie ACP did not return a session ID. Update Junie CLI and try again.');
    runtime.sessionId = result.sessionId;
    runtime.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    runtime.availableCommands = Array.isArray(result.availableCommands) ? result.availableCommands : runtime.availableCommands;
    syncRuntimeModelSettings(runtime);
    const record = recordSession({ id: appSessionId, nativeId: result.sessionId, workspace, title: title.trim() || 'New session', managed: true });
    record.model = runtime.model;
    record.effort = runtime.effort;
    runtime.appSessionId = record.id;
    ensureWorkspaceRegistered(workspace);
    persistState();
    sessionRuntimes.setStatus(record.id, 'ready');
    return runtimeSessionResult(runtime, record, false);
  } catch (error) {
    await closeSessionRuntime(appSessionId);
    throw error;
  }
}

function runtimeSessionResult(runtime, record, replayed = false) {
  return {
    session: clone(record), replayed,
    imageSupport: Boolean(runtime.capabilities.promptCapabilities?.image),
    steeringSupport: Boolean(runtime.steeringCapabilities?.supported),
    model: runtime.model, effort: runtime.effort, configOptions: runtime.configOptions,
    availableCommands: runtime.availableCommands,
    subagents: [...runtime.subagents.values()].map(publicSubagent),
    plans: [...runtime.plans.values()],
    status: sessionRuntimes.status(record.id),
  };
}

async function openSession(input) {
  const workspace = normalizeWorkspace(input.workspace || state.activeWorkspace);
  const nativeId = String(input.nativeId || '');
  if (!nativeId) throw new Error('Choose a Junie session to open.');
  let record = findKnownSession(nativeId, workspace);
  if (!record) record = recordSession({ nativeId, workspace, title: input.title || 'Junie session', managed: false });
  const runtime = await sessionRuntimes.getOrOpen(record.id, async () => {
    const created = new AcpProcess(workspace, record.id, {
      model: record.modelPreference || state.preferences.model,
      effort: record.effortPreference || state.preferences.effort,
    });
      created.plans = new Map((Array.isArray(record.plans) ? record.plans : []).filter((plan) => plan?.planId).map((plan) => [String(plan.planId), plan]));
    try {
      const capabilities = await created.initialize();
      const sessionCapabilities = capabilities.sessionCapabilities || {};
      const useLoad = Boolean(created.protocolVersion === 1 && capabilities.loadSession && (!record.managed || !sessionCapabilities.resume));
      if (!useLoad && !sessionCapabilities.resume && !capabilities.loadSession) {
        throw new Error('This Junie version does not expose session load or resume over ACP. Update Junie CLI to reopen saved sessions here.');
      }
      let result;
      if (useLoad) {
        created.rootSessionIdHint = nativeId;
        created.isReplaying = true;
        created.replayMessages = [];
        sendEvent({ type: 'history-start', sessionId: record.id });
        result = await created.request('session/load', { sessionId: nativeId, cwd: workspace, mcpServers: [] }, 180000);
        created.isReplaying = false;
        if (created.replayMessages.length) record.messages = created.replayMessages;
      } else {
        created.rootSessionIdHint = nativeId;
        const shouldReplay = created.protocolVersion === 2 && !record.messages.length;
        if (shouldReplay) {
          created.isReplaying = true;
          created.replayMessages = [];
          sendEvent({ type: 'history-start', sessionId: record.id });
        }
        result = await created.request('session/resume', {
          sessionId: nativeId, cwd: workspace, mcpServers: [],
          ...(shouldReplay ? { replayFrom: { type: 'start' } } : {}),
        }, 180000);
        if (shouldReplay && created.replayMessages.length) record.messages = created.replayMessages;
        if (shouldReplay && created.isReplaying) sendEvent({ type: 'history-end', sessionId: record.id });
        created.isReplaying = false;
      }
      created.sessionId = result.sessionId || nativeId;
      created.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
      created.availableCommands = Array.isArray(result.availableCommands) ? result.availableCommands : created.availableCommands;
      syncRuntimeModelSettings(created);
      created.appSessionId = record.id;
      record.managed = true;
      record.updatedAt = Date.now();
      record.model = created.model;
      record.effort = created.effort;
      ensureWorkspaceRegistered(workspace);
      persistState();
      created.openedByLoad = useLoad;
      return created;
    } catch (error) {
      created.isReplaying = false;
      await created.close();
      throw error;
    }
  });
  const result = runtimeSessionResult(runtime, record, Boolean(runtime.openedByLoad));
  if (sessionRuntimes.status(record.id) === 'ready' && queuedPromptList(record).length) void drainQueuedPrompts(record.id);
  return result;
}

function addUserMessage(record, text, attachments) {
  const message = {
    id: crypto.randomUUID(), role: 'user', text,
    attachments: attachments.map((item) => ({ name: item.name, mimeType: item.mimeType, previewData: item.previewData || '' })),
    createdAt: Date.now(),
  };
  record.messages.push(message);
  record.updatedAt = Date.now();
  return message;
}

function savePromptImages(workspace, attachments, sessionId) {
  const directory = path.join(workspace, '.junie-desktop', 'attachments');
  fs.mkdirSync(directory, { recursive: true });
  const ignoreFile = path.join(workspace, '.junie-desktop', '.gitignore');
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, 'attachments/\n', { flag: 'wx' });
  const lines = [];
  for (const image of attachments) {
    const extension = image.mimeType === 'image/jpeg' ? '.jpg' : image.mimeType === 'image/webp' ? '.webp' : image.mimeType === 'image/gif' ? '.gif' : '.png';
    const filename = `${new Date().toISOString().replace(/[:.]/g, '-')}-${sessionId.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}${extension}`;
    const target = path.join(directory, filename);
    fs.writeFileSync(target, Buffer.from(image.data, 'base64'), { flag: 'wx' });
    lines.push(path.relative(workspace, target).split(path.sep).join('/'));
  }
  return lines;
}

function attachContextFiles(workspace, filePaths, sessionId) {
  const selected = Array.isArray(filePaths) ? filePaths : [];
  if (!selected.length) return [];
  if (selected.length > 20) throw new Error('Choose up to 20 files at a time.');

  const sources = selected.map((value) => {
    const source = path.resolve(String(value || ''));
    const stats = fs.statSync(source);
    if (!stats.isFile()) throw new Error(`${path.basename(source)} is not a file.`);
    if (stats.size > 50 * 1024 * 1024) throw new Error(`${path.basename(source)} is larger than 50 MiB.`);
    return { source, size: stats.size, name: path.basename(source) };
  });
  const totalBytes = sources.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > 100 * 1024 * 1024) throw new Error('Selected files must total less than 100 MiB.');

  const directory = path.join(workspace, '.junie-desktop', 'attachments');
  fs.mkdirSync(directory, { recursive: true });
  const ignoreFile = path.join(workspace, '.junie-desktop', '.gitignore');
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, 'attachments/\n', { flag: 'wx' });

  const references = [];
  for (const item of sources) {
    const extension = path.extname(item.name).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 16);
    const rawStem = path.basename(item.name, path.extname(item.name));
    const stem = rawStem.replace(/[^a-z0-9_-]+/gi, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 72) || 'document';
    const filename = `${stem}-${crypto.randomUUID().slice(0, 8)}${extension}`;
    const target = path.join(directory, filename);
    fs.copyFileSync(item.source, target, fs.constants.COPYFILE_EXCL);
    references.push(path.relative(workspace, target).split(path.sep).join('/'));
  }
  return references;
}

async function sendPrompt(sessionId, payload) {
  const runtime = runtimeForSession(sessionId);
  if (!runtime) throw new Error('Open the session before sending a message.');
  const record = findSession(sessionId);
  if (!record) throw new Error('This session is no longer in local history.');
  const mode = ['queue', 'steer'].includes(payload.mode) ? payload.mode : 'send';
  const text = String(payload.text || '').trim();
  const attachments = Array.isArray(payload.images) ? payload.images : [];
  validatePrompt(text, attachments);
  const goalCommand = parseGoalCommand(text);
  if (goalCommand && !acpAdvertisesGoal(runtime.availableCommands) && !goalCommand.task && !attachments.length) {
    throw new Error('Enter a task after /goal.');
  }
  if (mode === 'queue' && isPromptBusy(sessionId)) return queuePrompt(sessionId, record, text, attachments);
  if (mode === 'steer' && isPromptBusy(sessionId)) {
    if (!runtime.steeringCapabilities?.supported) throw new Error('This Junie CLI version does not advertise prompt steering.');
    return steerPrompt(sessionId, record, runtime, text, attachments);
  }
  if (isPromptBusy(sessionId)) throw new Error('This session already has a prompt in progress.');
  const result = await dispatchPrompt(sessionId, record, runtime, { text, attachments });
  if (sessionRuntimes.status(sessionId) === 'ready') void drainQueuedPrompts(sessionId);
  return result;
}

function isPromptBusy(sessionId) {
  return sessionRuntimes.hasPrompt(sessionId) || ['working', 'needs-action', 'unknown'].includes(sessionRuntimes.status(sessionId));
}

function validatePrompt(text, attachments) {
  if (!text && !attachments.length) throw new Error('Type a message or attach a screenshot.');
  const totalBytes = attachments.reduce((sum, item) => sum + Math.floor(String(item.data || '').length * 0.75), 0);
  if (attachments.length > 5 || totalBytes > 10 * 1024 * 1024) throw new Error('Attach up to five screenshots with a combined size under 10 MiB.');
}

function preparePrompt(record, sessionId, text, attachments, imageSupport) {
  const imagePaths = attachments.length ? savePromptImages(record.workspace, attachments, sessionId) : [];
  let promptText = text;
  if (imagePaths.length) {
    promptText = `${promptText}${promptText ? '\n\n' : ''}Attached screenshot${imagePaths.length > 1 ? 's are' : ' is'} available in the project:\n${imagePaths.map((item) => `- @${item}`).join('\n')}`;
  }
  const imageContent = imageSupport
    ? attachments.map((item) => ({ type: 'image', data: item.data, mimeType: item.mimeType }))
    : [];
  return {
    text: promptText,
    displayText: text,
    attachments,
    imagePaths: imagePaths.map((file, index) => ({ path: file, name: attachments[index]?.name || 'Screenshot', mimeType: attachments[index]?.mimeType || 'image/png' })),
    imageContent,
  };
}

function queuedPromptList(record) {
  if (!Array.isArray(record.queuedPrompts)) record.queuedPrompts = [];
  return record.queuedPrompts;
}

function queuePrompt(sessionId, record, text, attachments) {
  const prepared = preparePrompt(record, sessionId, text, attachments, false);
  const message = addUserMessage(record, prepared.text || 'Please inspect the attached screenshot.', attachments);
  message.displayText = prepared.displayText;
  message.queued = true;
  queuedPromptList(record).push({
    id: message.id,
    text: prepared.text,
    displayText: prepared.displayText,
    images: prepared.imagePaths,
  });
  persistState();
  sendEvent({ type: 'local-message', sessionId, message });
  return { ok: true, queued: true, queueLength: queuedPromptList(record).length };
}

function queueExistingPrompt(sessionId, record, message, prepared) {
  message.queued = true;
  message.sending = false;
  queuedPromptList(record).push({
    id: message.id,
    text: prepared.text,
    displayText: prepared.displayText,
    images: prepared.imagePaths,
  });
  persistState();
  sendEvent({ type: 'message-updated', sessionId, message });
  return { ok: true, queued: true, queueLength: queuedPromptList(record).length, steered: false };
}

async function steerPrompt(sessionId, record, runtime, text, attachments) {
  const prepared = preparePrompt(record, sessionId, text, attachments, Boolean(runtime.capabilities.promptCapabilities?.image));
  const message = addUserMessage(record, prepared.text || 'Please inspect the attached screenshot.', attachments);
  message.displayText = prepared.displayText;
  message.sending = true;
  sendEvent({ type: 'local-message', sessionId, message });
  persistState();

  const operation = (runtime.steeringTail || Promise.resolve()).then(async () => {
    if (!isPromptBusy(sessionId)) return queueExistingPrompt(sessionId, record, message, prepared);
    runtime.pendingSteerMessageIds.push(message.id);
    runtime.pendingUserMessageId = message.id;
    const result = await runtime.request('_session/steering', {
      sessionId: runtime.sessionId,
      prompt: [
        ...(prepared.text ? [{ type: 'text', text: prepared.text }] : []),
        ...prepared.imageContent,
      ],
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    }, 60000);
    if (result.outcome === 'promptRequired') {
      runtime.pendingSteerMessageIds = runtime.pendingSteerMessageIds.filter((id) => id !== message.id);
      return queueExistingPrompt(sessionId, record, message, prepared);
    }
    if (result.outcome !== 'injected') throw new Error(result.message || 'Junie could not apply the steering prompt.');
    message.sending = false;
    message.steered = true;
    persistState();
    sendEvent({ type: 'message-updated', sessionId, message });
    return { ok: true, steered: true };
  });
  runtime.steeringTail = operation.catch(() => {});
  try {
    const result = await operation;
    if (result.queued && !isPromptBusy(sessionId)) void drainQueuedPrompts(sessionId);
    return result;
  } catch (error) {
    runtime.pendingSteerMessageIds = runtime.pendingSteerMessageIds.filter((id) => id !== message.id);
    message.sending = false;
    message.sendFailed = true;
    persistState();
    sendEvent({ type: 'message-updated', sessionId, message });
    throw error;
  }
}

function readQueuedPromptImages(record, images) {
  const directory = path.resolve(record.workspace, '.junie-desktop', 'attachments');
  return (Array.isArray(images) ? images : []).map((item) => {
    const file = path.resolve(record.workspace, String(item.path || ''));
    const relative = path.relative(directory, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('A queued screenshot path is invalid.');
    return { ...item, data: fs.readFileSync(file).toString('base64') };
  });
}

async function dispatchPrompt(sessionId, record, runtime, { text, attachments = [], queuedPrompt = null }) {
  let prepared;
  let message;
  if (queuedPrompt) {
    const queuedImages = readQueuedPromptImages(record, queuedPrompt.images);
    prepared = {
      text: queuedPrompt.text,
      displayText: queuedPrompt.displayText,
      attachments: queuedImages,
      imagePaths: queuedPrompt.images || [],
      imageContent: runtime.capabilities.promptCapabilities?.image
        ? queuedImages.map((item) => ({ type: 'image', data: item.data, mimeType: item.mimeType }))
        : [],
    };
    message = record.messages.find((item) => item.id === queuedPrompt.id);
    if (!message) throw new Error('The queued prompt is no longer in this session history.');
    message.queued = false;
    message.sending = true;
    sendEvent({ type: 'message-updated', sessionId, message });
  } else {
    prepared = preparePrompt(record, sessionId, text, attachments, Boolean(runtime.capabilities.promptCapabilities?.image));
    message = addUserMessage(record, prepared.text || 'Please inspect the attached screenshot.', attachments);
    message.displayText = prepared.displayText;
  }
  const displayText = prepared.displayText;
  const goalCommand = parseGoalCommand(displayText);
  const useGoalCli = Boolean(goalCommand && !acpAdvertisesGoal(runtime.availableCommands));
  if (useGoalCli && !goalCommand.task && !prepared.attachments.length) throw new Error('Enter a task after /goal.');
  sessionRuntimes.beginPrompt(sessionId);
  sessionRuntimes.setStatus(sessionId, 'working');
  sendEvent({ type: 'session-status', sessionId, status: 'working' });
  let promptRemainsActive = false;
  try {
    const promptText = prepared.text;
    const imageContent = prepared.imageContent;

    let goalTask = '';
    let goalModelSettings = null;
    let goalContextSummary = null;
    if (useGoalCli) {
      const attachedContext = promptText.slice(displayText.length).trim();
      goalTask = [goalCommand.task, attachedContext].filter(Boolean).join('\n\n');
      if (!goalTask) throw new Error('Enter a task after /goal.');
      const requestedGoalSessionId = String(record.goalCliSessionId || '');
      const storedCursor = Number(record.goalCliMessageCursor);
      const contextStart = requestedGoalSessionId
        ? (Number.isInteger(storedCursor) && storedCursor >= 0 ? Math.min(storedCursor, record.messages.length) : record.messages.length)
        : 0;
      const currentMessageIndex = record.messages.findIndex((item) => item.id === message.id);
      const contextEnd = currentMessageIndex >= 0 ? currentMessageIndex : record.messages.length;
      if (!requestedGoalSessionId || contextStart < contextEnd) {
        goalContextSummary = buildGoalContextTask(
          goalTask,
          record.messages.slice(contextStart, contextEnd),
          50000,
          { continuation: Boolean(requestedGoalSessionId) },
        );
        goalTask = goalContextSummary.task;
      }
      goalModelSettings = await goalCliModelSettings(runtime, record);
    }

    if (useGoalCli) record.goalCliMessageCursor = record.messages.length;
    runtime.pendingUserMessageId = useGoalCli ? '' : message.id;
    runtime.currentAssistantId = '';
    sendEvent({ type: 'local-message', sessionId, message });
    persistState();

    if (useGoalCli) {
      if (goalContextSummary?.omittedMessages) {
        sendEvent({ type: 'goal-progress', sessionId, message: `Goal · ${goalContextSummary.omittedMessages} prior messages omitted by context limit` });
      }
      const outcome = await runGoalCli({ sessionId, record, task: goalTask, ...goalModelSettings });
      if (outcome.cancelled) {
        message.sending = false;
        sendEvent({ type: 'message-updated', sessionId, message });
        const stoppedMessage = {
          id: crypto.randomUUID(), role: 'assistant', text: 'Goal stopped.',
          attachments: [], createdAt: Date.now(), complete: true,
        };
        record.messages.push(stoppedMessage);
        record.goalCliMessageCursor = record.messages.length;
        record.updatedAt = Date.now();
        schedulePersist();
        sessionRuntimes.endPrompt(sessionId);
        sessionRuntimes.setStatus(sessionId, 'ready');
        sendEvent({ type: 'goal-result', sessionId, message: stoppedMessage });
        sendEvent({ type: 'session-status', sessionId, status: 'ready' });
        return { ok: true, cancelled: true };
      }
      if (outcome.sessionId) record.goalCliSessionId = outcome.sessionId;
      const assistantMessage = {
        id: crypto.randomUUID(), role: 'assistant', text: formatGoalResult(outcome.result),
        attachments: [], createdAt: Date.now(), complete: true,
      };
      record.messages.push(assistantMessage);
      record.goalCliMessageCursor = record.messages.length;
      record.updatedAt = Date.now();
      if (!record.customTitle && record.title === 'New session') record.title = displayText.split(/\s+/).slice(0, 9).join(' ').slice(0, 72);
      message.sending = false;
      persistState();
      sendEvent({ type: 'message-updated', sessionId, message });
      sessionRuntimes.endPrompt(sessionId);
      sessionRuntimes.setStatus(sessionId, 'ready');
      sendEvent({ type: 'goal-result', sessionId, message: assistantMessage });
      sendEvent({ type: 'session-status', sessionId, status: 'ready' });
      return { ok: true, goal: true };
    }

    const content = [];
    if (promptText) content.push({ type: 'text', text: promptText });
    content.push(...imageContent);
    const result = await runtime.request('session/prompt', { sessionId: runtime.sessionId, prompt: content }, 3600000);
    if (runtime.protocolVersion === 2) {
      if (!result.messageId) throw new Error('Junie ACP V2 did not acknowledge the submitted message.');
      const accepted = record.messages.find((item) => item.id === runtime.pendingUserMessageId);
      if (accepted) {
        accepted.acpId = String(result.messageId);
        accepted.sending = false;
        sendEvent({ type: 'message-updated', sessionId, message: accepted });
      }
      runtime.pendingUserMessageId = '';
      promptRemainsActive = true;
    } else {
      sessionRuntimes.endPrompt(sessionId);
      sessionRuntimes.setStatus(sessionId, 'ready');
      runtime.pendingSteerMessageIds = [];
      runtime.pendingUserMessageId = '';
      if (message.sending) {
        message.sending = false;
        sendEvent({ type: 'message-updated', sessionId, message });
      }
      sendEvent({ type: 'session-status', sessionId, status: 'ready' });
    }
    const updated = findSession(sessionId);
    if (updated) {
      updated.updatedAt = Date.now();
      if (!updated.customTitle && updated.title === 'New session' && displayText) updated.title = displayText.split(/\s+/).slice(0, 9).join(' ').slice(0, 72);
    }
    schedulePersist();
    return { ok: true };
  } catch (error) {
    runtime.pendingSteerMessageIds = [];
    runtime.pendingUserMessageId = '';
    message.sending = false;
    message.sendFailed = true;
    sendEvent({ type: 'message-updated', sessionId, message });
    sessionRuntimes.endPrompt(sessionId);
    sessionRuntimes.setStatus(sessionId, 'error');
    schedulePersist();
    sendEvent({ type: 'session-status', sessionId, status: 'error', message: error.message });
    throw error;
  } finally {
    if (!promptRemainsActive && runtime.protocolVersion === 1) sessionRuntimes.endPrompt(sessionId);
  }
}

const drainingPromptSessions = new Set();

async function drainQueuedPrompts(sessionId) {
  if (drainingPromptSessions.has(sessionId)) return;
  const runtime = runtimeForSession(sessionId);
  const record = findSession(sessionId);
  if (!runtime || !record || isPromptBusy(sessionId)) return;
  const queue = queuedPromptList(record);
  if (!queue.length) return;
  drainingPromptSessions.add(sessionId);
  try {
    while (queue.length && !isPromptBusy(sessionId) && sessionRuntimes.status(sessionId) === 'ready') {
      const queuedPrompt = queue.shift();
      persistState();
      try {
        await dispatchPrompt(sessionId, record, runtime, { queuedPrompt });
      } catch (error) {
        const message = record.messages.find((item) => item.id === queuedPrompt.id);
        if (message) {
          message.queued = false;
          message.sending = false;
          message.sendFailed = true;
          sendEvent({ type: 'message-updated', sessionId, message });
        }
        sendEvent({ type: 'session-status', sessionId, status: 'error', message: error.message || String(error) });
        break;
      }
    }
  } finally {
    drainingPromptSessions.delete(sessionId);
  }
}

async function setRuntimeConfigOption(runtime, option, value, allowUnlisted = false) {
  if (!option || option.type !== 'select') throw new Error('Junie does not expose this setting for the active session.');
  const selected = option.options?.find((item) => String(item.value) === String(value));
  if (!selected && !allowUnlisted) throw new Error('Choose one of the options Junie provided.');
  const result = await runtime.request('session/set_config_option', {
    sessionId: runtime.sessionId,
    configId: String(option.id || option.configId),
    ...(runtime.protocolVersion === 2 ? { type: 'id' } : {}),
    value: selected ? selected.value : String(value),
  });
  if (!Array.isArray(result.configOptions)) throw new Error('Junie did not return the updated session settings.');
  runtime.configOptions = result.configOptions;
  syncRuntimeModelSettings(runtime);
  const record = findSession(runtime.appSessionId);
  if (record) {
    record.model = runtime.model;
    record.effort = runtime.effort;
    record.updatedAt = Date.now();
    persistState();
  }
  sendEvent({ type: 'session-config-updated', sessionId: runtime.appSessionId, configOptions: runtime.configOptions, model: runtime.model, effort: runtime.effort });
  return { configOptions: runtime.configOptions, model: runtime.model, effort: runtime.effort };
}

async function setSessionConfigOption(sessionId, configId, value) {
  const runtime = runtimeForSession(sessionId);
  if (!runtime) throw new Error('Open the session before changing its settings.');
  const option = runtime.configOptions.find((item) => String(item.id || item.configId || '') === String(configId || ''));
  return setRuntimeConfigOption(runtime, option, value);
}

function listedModelForConfigValue(value, catalog) {
  const raw = String(value || '').trim().toLocaleLowerCase();
  if (!raw || raw === 'default' || raw === '__default__') return catalog.models.find((item) => item.id === catalog.default) || catalog.models.find((item) => item.default) || null;
  return catalog.models.find((item) => raw === item.id.toLocaleLowerCase() || raw.endsWith(`:${item.id.toLocaleLowerCase()}`)) || null;
}

function liveModelConfigValue(option, model, catalog) {
  const matching = (option.options || []).find((item) => listedModelForConfigValue(item.value, catalog)?.id === model.id);
  if (matching) return { value: String(matching.value), allowUnlisted: false };

  const currentValue = String(option.currentValue || '');
  if (/^v\d+:\d+:[^:]+:.+$/i.test(currentValue)) {
    // Junie uses a provider-qualified ACP value. Preserve its provider key and
    // replace only the model ID with the equivalent ID from `junie list-models`.
    return { value: `${currentValue.slice(0, currentValue.lastIndexOf(':') + 1)}${model.id}`, allowUnlisted: true };
  }
  const directValue = (option.options || []).find((item) => String(item.value).toLocaleLowerCase() === model.id.toLocaleLowerCase());
  return directValue ? { value: String(directValue.value), allowUnlisted: false } : null;
}

async function applyLiveSessionModelSettings(runtime, selectedModel, selectedEffort, catalog) {
  let modelOption = runtime.configOptions.find((option) => option.category === 'model' && option.type === 'select');
  if (!modelOption) throw new Error('Junie does not expose a live model selector for this session.');
  const modelSelection = liveModelConfigValue(modelOption, selectedModel, catalog);
  if (!modelSelection) throw new Error(`Junie does not expose ${selectedModel.id} as a live model option.`);
  if (String(modelOption.currentValue) !== modelSelection.value) {
    await setRuntimeConfigOption(runtime, modelOption, modelSelection.value, modelSelection.allowUnlisted);
  }

  modelOption = runtime.configOptions.find((option) => option.category === 'model' && option.type === 'select');
  const actualModel = listedModelForConfigValue(modelOption?.currentValue, catalog);
  if (!actualModel || actualModel.id !== selectedModel.id) throw new Error('Junie did not confirm the requested model through ACP.');

  const effortOption = runtime.configOptions.find((option) => option.category === 'thought_level' && option.type === 'select');
  const desiredEffort = selectedEffort || selectedModel.defaultEffort || catalog.defaultEffort;
  if (desiredEffort) {
    if (!effortOption) throw new Error('Junie does not expose a live reasoning effort selector for this session.');
    const selected = (effortOption.options || []).find((item) => String(item.value).toLocaleLowerCase() === desiredEffort.toLocaleLowerCase());
    if (!selected) throw new Error(`Junie does not expose ${desiredEffort} as a live reasoning effort option for ${selectedModel.id}.`);
    if (String(effortOption.currentValue).toLocaleLowerCase() !== String(selected.value).toLocaleLowerCase()) {
      await setRuntimeConfigOption(runtime, effortOption, selected.value);
    }
    if (String(runtime.effort).toLocaleLowerCase() !== desiredEffort.toLocaleLowerCase()) throw new Error('Junie did not confirm the requested reasoning effort through ACP.');
  }
}

async function configureSessionModel(sessionId, payload = {}) {
  const runtime = runtimeForSession(sessionId);
  if (!runtime) throw new Error('Open the session before changing its model.');
  if (sessionRuntimes.hasPrompt(sessionId)) throw new Error('Wait for this session to finish before changing its model.');
  const record = findSession(sessionId);
  if (!record) throw new Error('This session is no longer in local history.');
  const catalog = await listJunieModels(record.workspace);
  const defaultModel = catalog.models.find((model) => model.id === catalog.default) || catalog.models.find((model) => model.default) || catalog.models[0];
  const wantsDefault = String(payload.modelId || '') === '__default__';
  let model = wantsDefault ? '' : String(payload.modelId || '').trim();
  const selectedModel = model ? catalog.models.find((item) => item.id === model) : defaultModel;
  if (!selectedModel) throw new Error('Choose a model from Junie’s available model list.');
  let effort = String(payload.effort || '').trim();
  if (effort === '__default__') effort = '';
  if (effort && !selectedModel.efforts.includes(effort)) throw new Error('Choose a reasoning effort supported by the selected model.');
  if (wantsDefault && effort) model = selectedModel.id;

  const previousModelPreference = record.modelPreference;
  const previousEffortPreference = record.effortPreference;
  let liveFallbackReason = '';
  try {
    await applyLiveSessionModelSettings(runtime, selectedModel, effort, catalog);
    const liveRecord = findSession(sessionId);
    if (liveRecord) {
      liveRecord.model = runtime.model;
      liveRecord.effort = runtime.effort;
      liveRecord.modelPreference = model;
      liveRecord.effortPreference = effort;
      liveRecord.updatedAt = Date.now();
    }
    persistState();
    sendEvent({ type: 'session-config-updated', sessionId, configOptions: runtime.configOptions, model: runtime.model, effort: runtime.effort });
    return {
      session: clone(liveRecord), imageSupport: Boolean(runtime.capabilities.promptCapabilities?.image),
      model: runtime.model, effort: runtime.effort, configOptions: runtime.configOptions,
      catalog, appliedLive: true, plans: [...runtime.plans.values()],
    };
  } catch (liveError) {
    // Some Junie versions expose only coarse ACP model choices. Keep the full
    // model catalog usable by falling back to the existing resume-with-flags path.
    liveFallbackReason = liveError.message || String(liveError);
  }

  record.modelPreference = model;
  record.effortPreference = effort;
  persistState();
  try {
    await closeSessionRuntime(sessionId);
    const result = await openSession({ nativeId: record.nativeId, workspace: record.workspace, title: record.title });
    return { ...result, catalog, appliedLive: false, liveFallbackReason };
  } catch (error) {
    record.modelPreference = previousModelPreference;
    record.effortPreference = previousEffortPreference;
    persistState();
    try { await closeSessionRuntime(sessionId); await openSession({ nativeId: record.nativeId, workspace: record.workspace, title: record.title }); } catch {}
    throw error;
  }
}

function safeVoiceUrl(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw && fallback === '') return '';
  const url = new URL(raw || fallback);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Voice endpoints must be HTTP or HTTPS URLs without embedded credentials.');
  return url.toString();
}

async function voiceRequest(url, init, timeoutMs, unreachableMessage) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`Voice service returned HTTP ${response.status}.`);
    return response;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Voice service request timed out.');
    if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.cause?.code || error.code)) {
      throw new Error(unreachableMessage || 'Could not reach the voice service. Start it or update its endpoint in Preferences.');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function nemoSpeechArchivePath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'nemo-speech-runtime.zip');
  return path.join(__dirname, 'vendor', NEMO_SPEECH_ARCHIVE_FILENAME);
}

async function hashFile(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function ensureParakeetRuntime() {
  if (process.platform !== 'win32') {
    const command = findOnPath(['nemo-speech']);
    if (command) return { command, cwd: path.dirname(command) };
    throw new Error('The app-managed Parakeet CPU runtime is currently included with Windows builds only.');
  }

  const runtimeDirectory = path.join(app.getPath('userData'), `nemo-speech-${NEMO_SPEECH_VERSION}`);
  const executable = path.join(runtimeDirectory, 'bin', 'nemo-speech.exe');
  try {
    if (fs.statSync(executable).isFile()) return { command: executable, cwd: path.dirname(executable) };
  } catch {}
  if (parakeetRuntimePromise) return parakeetRuntimePromise;

  parakeetRuntimePromise = (async () => {
    const archive = nemoSpeechArchivePath();
    if (!fs.existsSync(archive)) throw new Error('The bundled Parakeet CPU runtime is missing. Reinstall Junie Desktop.');
    sendEvent({ type: 'voice-progress', message: 'Preparing the Parakeet CPU runtime…' });
    const actualHash = await hashFile(archive);
    if (actualHash !== NEMO_SPEECH_ARCHIVE_SHA256) throw new Error('The bundled Parakeet runtime failed its integrity check. Reinstall Junie Desktop.');

    const stagingDirectory = path.join(app.getPath('userData'), `nemo-speech-${NEMO_SPEECH_VERSION}.extract-${process.pid}-${Date.now()}`);
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    await fs.promises.mkdir(stagingDirectory, { recursive: true });
    try {
      const command = `Expand-Archive -LiteralPath ${quotePowerShell(archive)} -DestinationPath ${quotePowerShell(stagingDirectory)} -Force`;
      await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, maxBuffer: 1024 * 1024 }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      const extractedDirectory = path.join(stagingDirectory, NEMO_SPEECH_DIRECTORY);
      const extractedExecutable = path.join(extractedDirectory, 'bin', 'nemo-speech.exe');
      if (!fs.existsSync(extractedExecutable)) throw new Error('The runtime archive did not contain nemo-speech.exe.');
      await fs.promises.rm(runtimeDirectory, { recursive: true, force: true });
      await fs.promises.rename(extractedDirectory, runtimeDirectory);
      return { command: executable, cwd: path.dirname(executable) };
    } catch (error) {
      throw new Error(`Could not prepare the bundled Parakeet runtime: ${error.message}`);
    } finally {
      await fs.promises.rm(stagingDirectory, { recursive: true, force: true }).catch(() => {});
    }
  })().finally(() => { parakeetRuntimePromise = null; });
  return parakeetRuntimePromise;
}

async function isParakeetModelInstalled(filename) {
  try {
    const stat = await fs.promises.stat(filename);
    if (!stat.isFile() || stat.size !== PARAKEET_MODEL_SIZE) return false;
    const checksumFile = `${filename}.sha256`;
    try {
      if ((await fs.promises.readFile(checksumFile, 'utf8')).trim() === PARAKEET_MODEL_SHA256) return true;
    } catch {}
    if (await hashFile(filename) !== PARAKEET_MODEL_SHA256) return false;
    await fs.promises.writeFile(checksumFile, `${PARAKEET_MODEL_SHA256}\n`).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function downloadParakeetModel(filename) {
  const stagingFile = `${filename}.download-${process.pid}-${Date.now()}`;
  const controller = new AbortController();
  parakeetDownloadController = controller;
  let downloadedBytes = 0;
  let lastUpdate = 0;
  const hash = crypto.createHash('sha256');
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      hash.update(chunk);
      const now = Date.now();
      if (now - lastUpdate >= 400) {
        lastUpdate = now;
        sendEvent({ type: 'voice-progress', message: 'Downloading Parakeet model…', current: downloadedBytes, total: PARAKEET_MODEL_SIZE });
      }
      callback(null, chunk);
    },
  });

  try {
    sendEvent({ type: 'voice-progress', message: 'Downloading Parakeet model…', indeterminate: true });
    const response = await fetch(PARAKEET_MODEL_URL, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`Parakeet model download failed (HTTP ${response.status}).`);
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(stagingFile, { flags: 'wx' }), { signal: controller.signal });
    if (downloadedBytes !== PARAKEET_MODEL_SIZE) throw new Error(`Parakeet model download was incomplete (${downloadedBytes} of ${PARAKEET_MODEL_SIZE} bytes).`);
    if (hash.digest('hex') !== PARAKEET_MODEL_SHA256) throw new Error('The downloaded Parakeet model failed its SHA-256 integrity check.');
    await fs.promises.rm(filename, { force: true });
    await fs.promises.rename(stagingFile, filename);
    await fs.promises.writeFile(`${filename}.sha256`, `${PARAKEET_MODEL_SHA256}\n`).catch(() => {});
  } catch (error) {
    await fs.promises.rm(stagingFile, { force: true }).catch(() => {});
    if (error.name === 'AbortError' || appQuitting) throw new Error('Parakeet setup was canceled because Junie Desktop is closing.');
    throw error;
  } finally {
    if (parakeetDownloadController === controller) parakeetDownloadController = null;
    sendEvent({ type: 'voice-progress', message: '' });
  }
}

async function ensureParakeetModel() {
  const modelFile = path.join(app.getPath('userData'), PARAKEET_MODEL_FILENAME);
  if (await isParakeetModelInstalled(modelFile)) return modelFile;
  if (parakeetModelPromise) return parakeetModelPromise;

  parakeetModelPromise = (async () => {
    const existingCache = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'NeMoSpeech', 'models', PARAKEET_MODEL_FILENAME)
      : '';
    if (existingCache && await isParakeetModelInstalled(existingCache)) {
      sendEvent({ type: 'voice-progress', message: 'Using the existing Parakeet model…' });
      return existingCache;
    }
    await fs.promises.mkdir(path.dirname(modelFile), { recursive: true });
    await fs.promises.rm(`${modelFile}.sha256`, { force: true }).catch(() => {});
    await downloadParakeetModel(modelFile);
    if (!(await isParakeetModelInstalled(modelFile))) throw new Error('The Parakeet model could not be verified after download.');
    return modelFile;
  })().finally(() => { parakeetModelPromise = null; });
  return parakeetModelPromise;
}

function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, 'localhost', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function stopParakeetServer() {
  const child = parakeetServer;
  parakeetServer = null;
  parakeetServerUrl = '';
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill(); } catch {}
}

async function ensureParakeetServer() {
  if (parakeetServerPromise) return parakeetServerPromise;
  if (parakeetServerUrl && parakeetServer && parakeetServer.exitCode === null && parakeetServer.signalCode === null) return parakeetServerUrl;

  parakeetServerPromise = (async () => {
    if (appQuitting) throw new Error('Junie Desktop is closing.');
    const runtime = await ensureParakeetRuntime();
    const model = await ensureParakeetModel();
    if (appQuitting) throw new Error('Junie Desktop is closing.');
    const port = await reserveLoopbackPort();
    const baseUrl = `http://localhost:${port}`;
    const child = spawn(runtime.command, ['serve', '--asr-model', model, '--host', 'localhost', '--port', String(port), '--no-ui'], {
      cwd: runtime.cwd,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let startupError = '';
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${String(chunk || '')}`.slice(-5000); });
    child.once('error', (error) => { startupError = error.message || String(error); });
    parakeetServer = child;
    child.once('exit', (code) => {
      if (parakeetServer === child) {
        parakeetServer = null;
        parakeetServerUrl = '';
      }
      if (!appQuitting && code !== 0) sendEvent({ type: 'voice-progress', message: 'The Parakeet service stopped unexpectedly.' });
    });
    const deadline = Date.now() + 180000;
    try {
      sendEvent({ type: 'voice-progress', message: 'Starting Parakeet and loading its model…' });
      while (!appQuitting && Date.now() < deadline) {
        if (startupError || child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`Parakeet failed to start.${startupError ? ` ${startupError}` : ''}${stderr.trim() ? ` ${stderr.trim().slice(-1200)}` : ''}`);
        }
        try {
          const response = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(1500) });
          if (response.ok) {
            parakeetServerUrl = `${baseUrl}/v1/audio/transcriptions`;
            sendEvent({ type: 'voice-progress', message: 'Transcribing with Parakeet locally…' });
            return parakeetServerUrl;
          }
        } catch {}
        await delay(400);
      }
      if (appQuitting) throw new Error('Junie Desktop is closing.');
      throw new Error('Parakeet took too long to load. Try again after closing other apps.');
    } catch (error) {
      if (parakeetServer === child) stopParakeetServer();
      throw error;
    }
  })().finally(() => { parakeetServerPromise = null; });
  return parakeetServerPromise;
}

async function transcribeAudio(payload) {
  const encoded = String(payload.data || '');
  if (!encoded || encoded.length > 36 * 1024 * 1024) throw new Error('Recording is empty or larger than 25 MiB.');
  const data = Buffer.from(encoded, 'base64');
  const mimeType = String(payload.mimeType || 'audio/webm').split(';')[0];
  const provider = remoteVoiceServicesEnabled && state.preferences.sttProvider === 'whisper' ? 'whisper' : 'parakeet';
  try {
    const filename = provider === 'parakeet' ? 'recording.wav' : (mimeType.includes('wav') ? 'recording.wav' : 'recording.webm');
    if (provider === 'parakeet' && (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE')) {
      throw new Error('Parakeet needs WAV audio. Record again after the Parakeet provider is selected.');
    }
    const form = new FormData();
    form.append('file', new Blob([data], { type: provider === 'parakeet' ? 'audio/wav' : mimeType }), filename);
    form.append('language', String(state.preferences.appLanguage || 'en-GB').split('-')[0].toLowerCase());
    if (provider === 'whisper') form.append('prompt', state.preferences.appLanguage === 'en-GB' ? 'Transcribe in British English.' : 'Transcribe clearly and accurately.');
    let endpoint;
    if (provider === 'parakeet') endpoint = await ensureParakeetServer();
    else {
      endpoint = safeVoiceUrl(state.preferences.sttUrl, '');
      if (!endpoint) throw new Error('Enter a Whisper endpoint URL in Preferences.');
    }
    const response = await voiceRequest(endpoint, { method: 'POST', body: form }, 300000,
      provider === 'parakeet'
        ? 'The local Parakeet service stopped. Try the recording again.'
        : 'Could not reach Whisper. Start the service or update its endpoint in Preferences.');
    const result = await response.json();
    if (typeof result.text !== 'string') throw new Error('Speech recognition did not return transcribed text.');
    return result.text.trim();
  } finally {
    if (provider === 'parakeet') sendEvent({ type: 'voice-progress', message: '' });
  }
}

async function speakText(payload) {
  const text = String(payload.text || '').trim();
  if (!text) throw new Error('There is no reply text to speak.');
  if (text.length > 20000) throw new Error('Reply is too long for speech playback. Select a shorter section and try again.');
  const speaker = Object.hasOwn(KOKORO_SPEAKER_IDS, state.preferences.ttsVoice) ? state.preferences.ttsVoice : DEFAULT_PREFERENCES.ttsVoice;
  const remoteUrl = remoteVoiceServicesEnabled ? safeVoiceUrl(state.preferences.ttsUrl, '') : '';
  const speechText = text.normalize('NFC').replace(/[\u2018\u2019\u201B\u02BC\uFF07]/g, "'");
  if (remoteUrl) {
    sendEvent({ type: 'voice-progress', message: 'Trying remote Kokoro…' });
    try {
      const audio = await generateRemoteKokoro(remoteUrl, speechText, speaker);
      sendEvent({ type: 'voice-progress', message: '' });
      return audio.toString('base64');
    } catch {
      sendEvent({ type: 'voice-progress', message: 'Remote Kokoro is unavailable; switching to local CPU…' });
    }
  }
  sendEvent({ type: 'voice-progress', message: 'Generating speech locally…' });
  // Electron's Windows runtime can fail while settling the addon's default
  // external ArrayBuffer result. Ask sherpa-onnx-node to copy samples into a
  // Node-managed ArrayBuffer before returning them across IPC.
  const dialect = speaker.startsWith('a') ? 'us' : 'gb';
  try {
    const [tts, pronunciation] = await Promise.all([
      getKokoroTts(),
      phonemizeForKokoro(speechText, dialect),
    ]);
    if (pronunciation.unknownTokens?.length) {
      throw new Error(`Could not find a pronunciation for: ${pronunciation.unknownTokens.join(', ')}.`);
    }
    const audio = await tts.generateAsync({
      text: speechText,
      sid: KOKORO_SPEAKER_IDS[speaker],
      speed: 1.0,
      enableExternalBuffer: false,
      generationConfig: {
        // sherpa reads sid and speed from GenerationConfig when phoneme
        // codepoints are supplied; the top-level request fields are ignored
        // on that path. Keep the selected Kokoro voice explicit here.
        sid: KOKORO_SPEAKER_IDS[speaker],
        speed: 1.0,
        phonemeCodepoints: pronunciation.phonemeCodepoints,
      },
    });
    if (!audio?.samples?.length || !audio.sampleRate) throw new Error('Kokoro did not return audio.');
    if (audio.samples.length > audio.sampleRate * 60 * 20) throw new Error('Generated speech is too long to play in the app.');
    return encodeWav(audio.samples, audio.sampleRate).toString('base64');
  } finally {
    sendEvent({ type: 'voice-progress', message: '' });
  }
}

async function generateRemoteKokoro(url, text, voice) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/wav' },
      body: JSON.stringify({ model: 'kokoro', input: text, voice, response_format: 'wav', speed: 1 }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Remote Kokoro returned HTTP ${response.status}.`);
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Remote Kokoro did not return a WAV file.');
    }
    if (audio.length > 80 * 1024 * 1024) throw new Error('Remote Kokoro returned an audio file that is too large.');
    return audio;
  } finally {
    clearTimeout(timeout);
  }
}

function g2pExecutablePath() {
  if (app.isPackaged) return path.join(process.resourcesPath, process.platform === 'win32' ? 'junie-g2p.exe' : 'junie-g2p');
  const extension = process.platform === 'win32' ? '.exe' : '';
  return path.join(__dirname, 'tools', 'junie-g2p', 'target', 'release', `junie-g2p${extension}`);
}

function stopG2pProcess() {
  if (!g2pProcess) return;
  const child = g2pProcess;
  g2pProcess = null;
  child.kill();
  for (const [id, pending] of g2pPendingRequests) {
    clearTimeout(pending.timeout);
    pending.reject(new Error('The local pronunciation helper stopped. Restart Junie Desktop and try again.'));
    g2pPendingRequests.delete(id);
  }
}

function ensureG2pProcess() {
  if (g2pProcess && !g2pProcess.killed) return g2pProcess;
  const executable = g2pExecutablePath();
  if (!fs.existsSync(executable)) {
    throw new Error('The bundled pronunciation helper is missing. Rebuild Junie Desktop with its G2P runtime and try again.');
  }
  const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  g2pProcess = child;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let response;
    try { response = JSON.parse(line); }
    catch { console.error('Pronunciation helper returned invalid JSON.'); return; }
    const pending = g2pPendingRequests.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    g2pPendingRequests.delete(response.id);
    if (response.error) pending.reject(new Error(`Pronunciation failed: ${response.error}`));
    else pending.resolve(response);
  });
  child.once('error', (error) => {
    if (g2pProcess === child) g2pProcess = null;
    for (const [id, pending] of g2pPendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(`Could not start the pronunciation helper: ${error.message}`));
      g2pPendingRequests.delete(id);
    }
  });
  child.once('exit', (code, signal) => {
    if (g2pProcess === child) g2pProcess = null;
    if (appQuitting) return;
    const detail = stderr.trim() ? ` ${stderr.trim()}` : '';
    for (const [id, pending] of g2pPendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(`The pronunciation helper exited (${code ?? signal ?? 'unknown'}).${detail}`));
      g2pPendingRequests.delete(id);
    }
  });
  return child;
}

function phonemizeForKokoro(text, dialect) {
  const child = ensureG2pProcess();
  const id = ++g2pRequestId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      g2pPendingRequests.delete(id);
      reject(new Error('Pronunciation conversion timed out. Try a shorter reply.'));
    }, 60000);
    g2pPendingRequests.set(id, { resolve, reject, timeout });
    child.stdin.write(`${JSON.stringify({ id, text, dialect })}\n`, (error) => {
      if (!error) return;
      const pending = g2pPendingRequests.get(id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      g2pPendingRequests.delete(id);
      reject(new Error(`Could not send text to the pronunciation helper: ${error.message}`));
    });
  });
}

function kokoroModelPaths(directory) {
  return {
    model: path.join(directory, 'model.onnx'),
    voices: path.join(directory, 'voices.bin'),
    tokens: path.join(directory, 'tokens.txt'),
    ukLexicon: path.join(directory, 'lexicon-gb-en.txt'),
    usLexicon: path.join(directory, 'lexicon-us-en.txt'),
  };
}

function kokoroModelIsInstalled(directory) {
  const files = kokoroModelPaths(directory);
  return [files.model, files.voices, files.tokens, files.ukLexicon, files.usLexicon].every((file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  });
}

async function ensureKokoroModel() {
  const modelDirectory = path.join(app.getPath('userData'), KOKORO_MODEL_DIRECTORY);
  if (kokoroModelIsInstalled(modelDirectory)) return modelDirectory;
  if (kokoroModelPromise) return kokoroModelPromise;

  kokoroModelPromise = (async () => {
    const parent = path.dirname(modelDirectory);
    const stagingDirectory = path.join(parent, `${KOKORO_MODEL_DIRECTORY}.download-${process.pid}-${Date.now()}`);
    await fs.promises.mkdir(parent, { recursive: true });
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    await fs.promises.mkdir(stagingDirectory, { recursive: true });
    try {
      sendEvent({ type: 'voice-progress', message: 'Downloading Kokoro voice model…', indeterminate: true });
      const response = await fetch(KOKORO_MODEL_ARCHIVE);
      if (!response.ok || !response.body) throw new Error(`Kokoro model download failed (HTTP ${response.status}).`);
      const totalBytes = Number(response.headers.get('content-length')) || 0;
      let downloadedBytes = 0;
      let lastUpdate = 0;
      const source = Readable.fromWeb(response.body);
      source.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        const now = Date.now();
        if (now - lastUpdate < 400) return;
        lastUpdate = now;
        sendEvent({ type: 'voice-progress', message: 'Downloading Kokoro voice model…', current: downloadedBytes, total: totalBytes, indeterminate: !totalBytes });
      });
      await pipeline(source, unbzip2(), tar.x({ cwd: stagingDirectory, strip: 1, preservePaths: false }));
      if (!kokoroModelIsInstalled(stagingDirectory)) throw new Error('The Kokoro download did not contain all required model files.');
      await fs.promises.rm(modelDirectory, { recursive: true, force: true });
      await fs.promises.rename(stagingDirectory, modelDirectory);
      return modelDirectory;
    } catch (error) {
      await fs.promises.rm(stagingDirectory, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Could not prepare the local Kokoro model: ${error.message}`);
    } finally {
      sendEvent({ type: 'voice-progress', message: '' });
      kokoroModelPromise = null;
    }
  })();
  return kokoroModelPromise;
}

async function getKokoroTts() {
  if (kokoroTts) return kokoroTts;
  if (kokoroTtsPromise) return kokoroTtsPromise;
  kokoroTtsPromise = (async () => {
    const directory = await ensureKokoroModel();
    sendEvent({ type: 'voice-progress', message: 'Loading Kokoro for local synthesis…' });
    try {
      const sherpa = require('sherpa-onnx-node');
      const files = kokoroModelPaths(directory);
      kokoroTts = await sherpa.OfflineTts.createAsync({
        model: {
          kokoro: {
            model: files.model,
            voices: files.voices,
            tokens: files.tokens,
            lexicon: `${files.ukLexicon},${files.usLexicon}`,
            lang: 'en-gb',
          },
        },
        maxNumSentences: 1,
        numThreads: Math.max(1, Math.min(4, os.cpus().length - 1)),
        provider: 'cpu',
      });
      return kokoroTts;
    } catch (error) {
      throw new Error(`Could not load sherpa-onnx-node for Kokoro: ${error.message}`);
    } finally {
      sendEvent({ type: 'voice-progress', message: '' });
      kokoroTtsPromise = null;
    }
  })();
  return kokoroTtsPromise;
}

function encodeWav(samples, sampleRate) {
  const output = Buffer.alloc(44 + samples.length * 2);
  output.write('RIFF', 0);
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVE', 8);
  output.write('fmt ', 12);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36);
  output.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    output.writeInt16LE(sample < 0 ? sample * 0x8000 : sample * 0x7fff, 44 + index * 2);
  }
  return output;
}

function registerNumpadZoomShortcuts(window) {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.shift || input.alt) return;
    const commandModifier = process.platform === 'darwin' ? input.meta : input.control;
    if (!commandModifier) return;

    if (input.code === 'Numpad0') {
      event.preventDefault();
      window.webContents.setZoomLevel(0);
      return;
    }
    const delta = input.code === 'NumpadAdd' ? 0.5 : input.code === 'NumpadSubtract' ? -0.5 : 0;
    if (!delta) return;
    event.preventDefault();
    window.webContents.setZoomLevel(window.webContents.getZoomLevel() + delta);
  });
}

function configureBritishEnglishSpellChecker() {
  const browserSession = session.defaultSession;
  browserSession.setSpellCheckerEnabled(true);
  const britishEnglish = browserSession.availableSpellCheckerLanguages.find((language) => language.toLowerCase() === 'en-gb');
  if (!britishEnglish) {
    console.warn('British English spellchecking is unavailable in this Electron build.');
    return;
  }
  browserSession.setSpellCheckerLanguages([britishEnglish]);
}

const RENDERER_ENTRY = path.join(__dirname, 'renderer', 'index.html');
const RENDERER_URL = new URL(pathToFileURL(RENDERER_ENTRY));

function isRendererEntryUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === RENDERER_URL.protocol && url.pathname === RENDERER_URL.pathname && !url.search;
  } catch {
    return false;
  }
}

function getExternalUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return '';
    if (url.protocol !== 'mailto:' && (!url.hostname || url.username || url.password)) return '';
    return url.href;
  } catch {
    return '';
  }
}

function openExternalUrl(value) {
  const url = getExternalUrl(value);
  if (!url) return Promise.reject(new Error('This link cannot be opened externally.'));
  return shell.openExternal(url);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0d1017',
    title: 'Junie Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  registerNumpadZoomShortcuts(mainWindow);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url).catch((error) => console.warn(`Could not open external link: ${error.message || error}`));
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isRendererEntryUrl(url)) return;
    event.preventDefault();
    const externalUrl = getExternalUrl(url);
    if (externalUrl) void shell.openExternal(externalUrl).catch((error) => console.warn(`Could not open external link: ${error.message || error}`));
  });
  mainWindow.loadFile(RENDERER_ENTRY);
  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('app:get-state', () => snapshot());
ipcMain.handle('workspace:remove', async (_event, workspace) => removeWorkspaceFromDesktop(workspace));
ipcMain.handle('workspace:choose', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { title: 'Choose a project folder', buttonLabel: 'Open project', properties: ['openDirectory', 'createDirectory'] });
  if (result.canceled || !result.filePaths[0]) return null;
  const workspace = normalizeWorkspace(result.filePaths[0]);
  state.activeSessionId = '';
  ensureWorkspaceRegistered(workspace);
  state.activeWorkspace = workspace;
  persistState();
  return snapshot();
});
ipcMain.handle('workspace:activate', async (_event, value) => {
  const workspace = normalizeWorkspace(value);
  ensureWorkspaceRegistered(workspace);
  state.activeSessionId = '';
  state.activeWorkspace = workspace;
  persistState();
  return snapshot();
});
ipcMain.handle('session:select', (_event, sessionId) => {
  const record = findSession(String(sessionId || ''));
  if (!record) throw new Error('This session is no longer in local history.');
  state.activeSessionId = record.id;
  state.activeWorkspace = record.workspace;
  ensureWorkspaceRegistered(record.workspace);
  persistState();
  return snapshot();
});
ipcMain.handle('session:list-native', async (_event, value) => {
  const workspace = normalizeWorkspace(value || state.activeWorkspace);
  const result = await listJunieSessions(workspace);
  return { ...result, sessions: result.sessions.filter((item) => !isNativeSessionHidden(item.nativeId, workspace)) };
});
ipcMain.handle('session:remove', async (_event, session) => removeSessionFromDesktop(session));
ipcMain.handle('session:rename', (_event, session) => renameSessionInDesktop(session));
ipcMain.handle('session:restore-hidden', async (_event, value) => {
  const workspace = normalizeWorkspace(value || state.activeWorkspace);
  const hidden = state.hiddenNativeSessions.filter((item) => samePath(item.workspace, workspace));
  for (const item of hidden) {
    if (item.sessionRecord && !findKnownSession(item.nativeId, workspace)) state.sessions.unshift(item.sessionRecord);
  }
  state.hiddenNativeSessions = state.hiddenNativeSessions.filter((item) => !samePath(item.workspace, workspace));
  persistState();
  const result = await listJunieSessions(workspace);
  return { ...result, sessions: result.sessions.filter((item) => !isNativeSessionHidden(item.nativeId, workspace)) };
});
ipcMain.handle('session:new', async (_event, payload = {}) => createSession(payload.workspace || state.activeWorkspace, payload.title || ''));
ipcMain.handle('session:open', async (_event, payload = {}) => openSession(payload));
ipcMain.handle('session:send', async (_event, payload = {}) => sendPrompt(payload.sessionId, payload));
ipcMain.handle('session:set-config-option', async (_event, payload = {}) => setSessionConfigOption(payload.sessionId, payload.configId, payload.value));
ipcMain.handle('session:configure-model', async (_event, payload = {}) => configureSessionModel(payload.sessionId, payload));
ipcMain.handle('model:list', async (_event, workspace) => listJunieModels(workspace));
ipcMain.handle('context:choose-files', async (_event, sessionId) => {
  if (!runtimeForSession(sessionId)) throw new Error('Open a session before adding files to context.');
  const record = findSession(sessionId);
  if (!record) throw new Error('This session is no longer in local history.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Add files to Junie context',
    defaultPath: record.workspace,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Documents and source files', extensions: ['pdf', 'txt', 'md', 'markdown', 'rst', 'docx', 'doc', 'odt', 'rtf', 'csv', 'tsv', 'xlsx', 'xls', 'json', 'yaml', 'yml', 'xml', 'html', 'log', 'py', 'js', 'ts', 'jsx', 'tsx', 'css', 'c', 'cpp', 'h', 'java', 'cs', 'go', 'rs', 'sh', 'ps1', 'sql'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return [];
  return attachContextFiles(record.workspace, result.filePaths, sessionId);
});
ipcMain.handle('session:cancel', (_event, sessionId) => {
  if (goalRuns.cancel(sessionId, terminateGoalProcess)) return true;
  return sessionRuntimes.cancel(sessionId);
});
ipcMain.handle('session:permission-response', (_event, payload = {}) => {
  const runtime = runtimeForSession(payload.sessionId);
  if (!runtime) throw new Error('This permission request is no longer active.');
  const id = payload.requestId;
  runtime.respond(id, { outcome: payload.optionId ? { outcome: 'selected', optionId: payload.optionId } : { outcome: 'cancelled' } });
  runtime.permissionRequests.delete(String(id));
  return true;
});
ipcMain.handle('session:elicitation-response', (_event, payload = {}) => {
  const runtime = runtimeForSession(payload.sessionId);
  if (!runtime || runtime.protocolVersion !== 2) throw new Error('This form request is no longer active.');
  runtime.respondElicitation(payload.requestId, payload.response || { action: 'cancel' });
  return true;
});
ipcMain.handle('image:open-preview', (_event, payload = {}) => {
  const src = String(payload.src || '');
  const alt = String(payload.alt || 'Screenshot').slice(0, 300);
  if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(src)) throw new Error('Image preview requires an embedded PNG, JPEG, GIF, or WebP image.');
  if (imagePreviewWindow && !imagePreviewWindow.isDestroyed()) {
    pendingImagePreview = { src, alt };
    if (!imagePreviewWindow.webContents.isLoading()) imagePreviewWindow.webContents.send('junie:image-preview', pendingImagePreview);
    imagePreviewWindow.setTitle(alt);
    imagePreviewWindow.show();
    imagePreviewWindow.focus();
    return { opened: true };
  }
  imagePreviewWindow = new BrowserWindow({
    width: 920,
    height: 680,
    minWidth: 460,
    minHeight: 340,
    title: alt,
    parent: mainWindow || undefined,
    backgroundColor: '#0c1017',
    webPreferences: {
      preload: path.join(__dirname, 'preview-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  pendingImagePreview = { src, alt };
  imagePreviewWindow.on('closed', () => { imagePreviewWindow = null; });
  imagePreviewWindow.loadFile(path.join(__dirname, 'renderer', 'image-preview.html'));
  imagePreviewWindow.webContents.once('did-finish-load', () => {
    if (imagePreviewWindow && !imagePreviewWindow.isDestroyed() && pendingImagePreview) imagePreviewWindow.webContents.send('junie:image-preview', pendingImagePreview);
  });
  return { opened: true };
});
ipcMain.handle('screenshot:open-tool', async () => {
  if (process.platform !== 'win32') return false;
  const uri = 'ms-screenclip://capture/image?rectangle&enabledModes=SnippingAllModes&user-agent=JunieDesktop&api-version=1.2';
  await shell.openExternal(uri);
  return true;
});
ipcMain.handle('preferences:save', (_event, payload = {}) => {
  const allowRemoteVoice = remoteVoiceServicesEnabled;
  const model = String(payload.model || '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
  const effort = String(payload.effort || '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80);
  if (effort && !model) throw new Error('Choose a model before setting a reasoning effort.');
  state.preferences = {
    ...state.preferences,
    theme: ['light', 'dark', 'system'].includes(payload.theme) ? payload.theme : 'system',
    model,
    effort,
    sttProvider: allowRemoteVoice && payload.sttProvider === 'whisper' ? 'whisper' : 'parakeet',
    sttUrl: allowRemoteVoice ? safeVoiceUrl(payload.sttUrl, '') : '',
    ttsUrl: allowRemoteVoice ? safeVoiceUrl(payload.ttsUrl, '') : '',
    ttsVoice: Object.hasOwn(KOKORO_SPEAKER_IDS, payload.ttsVoice) ? payload.ttsVoice : DEFAULT_PREFERENCES.ttsVoice,
    ttsSpeed: [1, 1.1, 1.15, 1.2].includes(Number(payload.ttsSpeed)) ? Number(payload.ttsSpeed) : DEFAULT_PREFERENCES.ttsSpeed,
    audioInputDeviceId: String(payload.audioInputDeviceId || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 512),
    audioOutputDeviceId: String(payload.audioOutputDeviceId || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 512),
    appLanguage: String(payload.appLanguage || 'en-GB').slice(0, 12),
  };
  persistState();
  return snapshot();
});
ipcMain.handle('voice:transcribe', (_event, payload) => transcribeAudio(payload || {}));
ipcMain.handle('voice:speak', (_event, payload) => speakText(payload || {}));
ipcMain.handle('app:open-path', (_event, value) => {
  const target = String(value || '');
  if (target && fs.existsSync(target)) return require('electron').shell.openPath(target);
  return Promise.resolve('Path does not exist.');
});
ipcMain.handle('app:open-external', async (_event, value) => {
  await openExternalUrl(value);
  return true;
});

app.whenReady().then(() => {
  app.setAppUserModelId('com.footprint.junie-desktop');
  stateFile = path.join(app.getPath('userData'), 'state.json');
  remoteVoiceServicesEnabled = loadApplicationConfig();
  state = loadState();
  if (stateNeedsPersistence) persistState();
  junieInstalled = checkJunie();
  if (junieInstalled) void readJunieVersion();
  installApplicationMenu();
  try { configureBritishEnglishSpellChecker(); }
  catch (error) { console.warn(`Could not configure British English spellchecking: ${error.message || error}`); }
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, _origin, details) => (
    permission === 'speaker-selection' || (permission === 'media' && details.mediaType === 'audio')
  ));
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(permission === 'speaker-selection' || (permission === 'media' && Array.isArray(details.mediaTypes) && details.mediaTypes.includes('audio')));
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', async (event) => {
  if (!appQuitting) {
    appQuitting = true;
    event.preventDefault();
    persistState();
    stopG2pProcess();
    parakeetDownloadController?.abort();
    stopParakeetServer();
    await closeAllSessionRuntimes();
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

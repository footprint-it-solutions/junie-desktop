'use strict';

const api = window.junieDesk;
const slashCommandTools = window.JunieSlashCommands;
const $ = (selector) => document.querySelector(selector);

let appState;
let activeSession = null;
let activeConfigOptions = [];
let modelCatalog = null;
let modelCatalogWorkspace = '';
let modelCatalogPromise = null;
let modelCatalogError = '';
let activeWorkspace = '';
let externalSessions = [];
let imageSupport = false;
let steeringSupport = false;
let isWorking = false;
let replayingHistory = false;
let sessionBeingRenamed = null;
let pendingImages = [];
let currentRecorder = null;
let currentStream = null;
let recordingParts = [];
let recordingStartedAt = 0;
let pttStarted = false;
let currentAudio = null;
let currentAudioButton = null;
let currentSpeechRequest = 0;
const speechAudioCache = new Map();
const speechAudioPending = new Map();
const plansBySession = new Map();
const permissionToolCalls = new Map();
let speechAudioCacheBytes = 0;
const SPEECH_AUDIO_CACHE_MAX_ENTRIES = 12;
const SPEECH_AUDIO_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let pendingInteractions = [];
let activeInteraction = null;
const subagentsBySession = new Map();
let sessionSelectionRequest = 0;
let chatRenderFrame = 0;
let chatFollowFrame = 0;
let toastTimer;
let audioDevicesRefreshing = false;
const APP_SLASH_COMMANDS = [
  { name: 'model', description: 'Choose a model for this session' },
  { name: 'reasoning', description: 'Choose reasoning effort for this session' },
  { name: 'effort', description: 'Alias for /reasoning' },
  { name: 'goal', description: 'Run a multi-step Goal task' },
];
let slashCommands = [...APP_SLASH_COMMANDS];
let slashSuggestions = [];
let slashSelection = 0;

function samePath(left, right) {
  if (!left || !right) return false;
  const a = String(left).replace(/[\\/]+$/, '');
  const b = String(right).replace(/[\\/]+$/, '');
  return navigator.userAgent.includes('Windows') ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function basename(value) {
  return String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value || '';
}

function setError(message) {
  const banner = $('#errorBanner');
  $('#errorText').textContent = String(message || 'Something went wrong.');
  banner.hidden = false;
}

function clearError() { $('#errorBanner').hidden = true; }

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = String(message || 'Done');
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
}

function currentProjectSessions() {
  const saved = (appState?.sessions || []).filter((session) => samePath(session.workspace, activeWorkspace));
  const savedIds = new Set(saved.map((session) => session.nativeId));
  const external = externalSessions.filter((session) => !savedIds.has(session.nativeId));
  const time = (value) => typeof value === 'number' ? value : (Date.parse(value || '') || 0);
  return [...saved, ...external].sort((a, b) => time(b.updatedAt || b.createdAt) - time(a.updatedAt || a.createdAt));
}

function updateSnapshot(snapshot) {
  const junieInstalled = typeof snapshot.junieInstalled === 'boolean' ? snapshot.junieInstalled : Boolean(appState?.junieInstalled);
  appState = { ...snapshot, junieInstalled, junieVersion: snapshot.junieVersion ?? appState?.junieVersion ?? '', juniePath: snapshot.juniePath ?? appState?.juniePath ?? '' };
  activeWorkspace = snapshot.activeWorkspace ?? activeWorkspace ?? snapshot.workspaces?.[0] ?? '';
  if (activeWorkspace && !(appState.workspaces || []).some((item) => samePath(item, activeWorkspace))) appState.workspaces.unshift(activeWorkspace);
  renderWorkspaceList();
  renderSessionList();
  updateTopbar();
  updateComposerState();
  if ($('#diagnosticsDialog').open) updateDiagnosticsView();
  applyTheme(snapshot.preferences?.theme || 'system');
}

function renderWorkspaceList() {
  const list = $('#workspaceList');
  list.replaceChildren();
  const workspaces = appState?.workspaces || [];
  for (const workspace of workspaces) {
    const row = document.createElement('div');
    const selected = samePath(workspace, activeWorkspace);
    row.className = `workspace-row${selected ? ' active' : ''}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'workspace-item';
    button.title = workspace;
    const icon = document.createElement('span'); icon.className = 'folder-icon'; icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span'); label.className = 'workspace-name'; label.textContent = basename(workspace);
    button.append(icon, label);
    if (selected) {
      const check = document.createElement('span'); check.className = 'workspace-check'; check.textContent = '●'; button.append(check);
    }
    button.addEventListener('click', () => activateWorkspace(workspace));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'workspace-remove';
    remove.textContent = '×';
    remove.title = `Remove ${basename(workspace)} from Junie Desktop`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', (event) => { event.stopPropagation(); void removeWorkspaceFromSidebar(workspace); });
    row.append(button, remove);
    list.append(row);
  }
  const hiddenForWorkspace = (appState?.hiddenNativeSessions || []).some((item) => samePath(item.workspace, activeWorkspace));
  $('#restoreHiddenSessions').hidden = !hiddenForWorkspace;
  $('#welcomeNewSession').disabled = !activeWorkspace || !appState?.junieInstalled;
  $('#newSession').disabled = !activeWorkspace || !appState?.junieInstalled;
}

function shortDate(value) {
  const timestamp = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(timestamp)) return 'saved session';
  const date = new Date(timestamp);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function renderSessionList() {
  const list = $('#sessionList');
  list.replaceChildren();
  const query = $('#sessionSearch').value.trim().toLowerCase();
  if (!activeWorkspace) {
    const empty = document.createElement('div'); empty.className = 'session-item-meta'; empty.textContent = 'Open a project to view history'; empty.style.padding = '10px 8px'; list.append(empty); return;
  }
  const sessions = currentProjectSessions().filter((item) => !query || `${item.title || ''} ${item.nativeId || ''}`.toLowerCase().includes(query));
  if (!sessions.length) {
    const empty = document.createElement('div'); empty.className = 'session-item-meta'; empty.textContent = query ? 'No matching sessions' : 'No sessions yet'; empty.style.padding = '10px 8px'; list.append(empty); return;
  }
  for (const session of sessions) {
    const isActive = activeSession && (activeSession.id === session.id || activeSession.nativeId === session.nativeId);
    const row = document.createElement('div');
    row.className = `session-row${isActive ? ' active' : ''}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-item';
    button.title = session.title || 'Junie session';
    const title = document.createElement('span'); title.className = 'session-item-title'; title.textContent = session.title || 'Junie session';
    const meta = document.createElement('span'); meta.className = 'session-item-meta';
    const when = document.createElement('span'); when.textContent = shortDate(session.updatedAt || session.createdAt);
    meta.append(when);
    const sessionStatus = appState?.sessionStatuses?.[session.id];
    if (sessionStatus === 'working' || sessionStatus === 'opening') {
      const activity = document.createElement('span'); activity.className = 'session-origin'; activity.textContent = 'Working'; meta.append(activity);
    } else if (sessionStatus === 'needs-action') {
      const activity = document.createElement('span'); activity.className = 'session-origin'; activity.textContent = 'Needs input'; meta.append(activity);
    } else if (sessionStatus === 'unknown') {
      const activity = document.createElement('span'); activity.className = 'session-origin'; activity.textContent = 'Activity unknown'; meta.append(activity);
    } else if (sessionStatus === 'error' || sessionStatus === 'disconnected') {
      const activity = document.createElement('span'); activity.className = 'session-origin'; activity.textContent = 'Needs attention'; meta.append(activity);
    }
    if (session.imported) { const origin = document.createElement('span'); origin.className = 'session-origin'; origin.textContent = 'Junie'; meta.append(origin); }
    button.append(title, meta);
    button.addEventListener('click', () => { void openSession(session); });
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'session-rename';
    rename.textContent = '✎';
    rename.title = `Rename ${session.title || 'session'}`;
    rename.setAttribute('aria-label', rename.title);
    rename.addEventListener('click', (event) => { event.stopPropagation(); openSessionRename(session); });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'session-remove';
    remove.textContent = '×';
    remove.title = `Delete ${session.title || 'session'}`;
    remove.setAttribute('aria-label', remove.title);
    remove.addEventListener('click', (event) => { event.stopPropagation(); void removeSessionFromHistory(session); });
    row.append(button, rename, remove);
    list.append(row);
  }
}

function updateTopbar() {
  const workspaceLabel = $('#workspaceTitle');
  const avatar = $('#workspaceAvatar');
  workspaceLabel.textContent = activeWorkspace || 'No project selected';
  workspaceLabel.title = activeWorkspace;
  avatar.textContent = activeWorkspace ? basename(activeWorkspace).slice(0, 1).toUpperCase() : 'J';
  $('#sessionTitle').textContent = activeSession?.title || (activeWorkspace ? 'New session' : 'Start a session');
  updateSessionSettingControls();
}

function activeModelCatalog() {
  return modelCatalog && samePath(modelCatalogWorkspace, activeSession?.workspace || activeWorkspace) ? modelCatalog : null;
}

function findListedModel(value, catalog = activeModelCatalog()) {
  if (!catalog) return null;
  const raw = String(value || '').trim().toLocaleLowerCase();
  if (!raw || raw === 'default' || raw === '__default__') return catalog.models.find((item) => item.id === catalog.default) || catalog.models.find((item) => item.default) || null;
  return catalog.models.find((item) => raw === item.id.toLocaleLowerCase() || raw.endsWith(`:${item.id.toLocaleLowerCase()}`)) || null;
}

function modelIdentifier(value, catalog = activeModelCatalog()) {
  const raw = String(value || '').trim();
  const listed = findListedModel(raw, catalog);
  if (listed) return listed.id;
  // ACP can expose Junie's model config key instead of the CLI model ID.
  return raw.replace(/^v\d+:\d+:jetbrains-ai:/i, '');
}

function selectedModelChoice(catalog = activeModelCatalog()) {
  if (!catalog) return '__default__';
  const preference = appState?.preferences?.model || '';
  if (preference) {
    const preferred = findListedModel(preference, catalog);
    if (preferred) return preferred.id;
  }
  const active = activeSession?.model || '';
  const model = findListedModel(active, catalog);
  return model && model.id !== catalog.default ? model.id : '__default__';
}

function selectedEffortChoice(model, catalog = activeModelCatalog()) {
  const effort = appState?.preferences?.effort || '';
  if (effort && model?.efforts.includes(effort)) return effort;
  const active = String(activeSession?.effort || '').toLowerCase();
  if (active && active !== String(model?.defaultEffort || catalog?.defaultEffort || '').toLowerCase() && model?.efforts.includes(active)) return active;
  return '__default__';
}

function effectiveModel(catalog = activeModelCatalog()) {
  const selected = selectedModelChoice(catalog);
  return selected === '__default__' ? (catalog?.models.find((item) => item.id === catalog.default) || catalog?.models.find((item) => item.default) || null) : catalog?.models.find((item) => item.id === selected) || findListedModel(selected, catalog);
}

function updateSessionSettingControls() {
  const controls = $('#sessionControls');
  if (!controls) return;
  controls.hidden = !activeSession;
  const modelButton = $('#modelControl');
  const effortButton = $('#effortControl');
  if (!activeSession) {
    modelButton.disabled = true;
    effortButton.disabled = true;
    return;
  }
  modelButton.disabled = isWorking;
  effortButton.disabled = isWorking;
  const catalog = activeModelCatalog();
  const model = effectiveModel(catalog);
  const currentName = model?.id || modelIdentifier(activeSession.model || appState?.preferences?.model, catalog) || (modelCatalogError ? 'Unavailable' : 'Loading…');
  const isDefault = selectedModelChoice(catalog) === '__default__';
  $('#modelValue').textContent = isDefault && model ? `Default · ${model.id}` : currentName;
  const effort = appState?.preferences?.effort || activeSession.effort || model?.defaultEffort || catalog?.defaultEffort || '';
  const isDefaultEffort = !appState?.preferences?.effort && (!activeSession.effort || activeSession.effort === model?.defaultEffort);
  $('#effortValue').textContent = effort ? `${effort.slice(0, 1).toLocaleUpperCase()}${effort.slice(1)}${isDefaultEffort ? ' · Default' : ''}` : 'Default';
  modelButton.title = model ? `Junie is using ${model.displayName} (${model.id})` : modelCatalogError || 'Load the model list from Junie CLI';
  effortButton.title = `Junie reasoning effort: ${effort || 'Default'}`;
}

async function loadModelCatalog(forceRefresh = false) {
  const workspace = activeSession?.workspace || activeWorkspace;
  if (!workspace) return null;
  if (!forceRefresh && modelCatalog && samePath(modelCatalogWorkspace, workspace)) return modelCatalog;
  if (modelCatalogPromise) return modelCatalogPromise;
  modelCatalogError = '';
  modelCatalogPromise = api.listModels(workspace).then((catalog) => {
    modelCatalog = catalog;
    modelCatalogWorkspace = workspace;
    modelCatalogError = '';
    updateSessionSettingControls();
    return catalog;
  }).catch((error) => {
    modelCatalogError = error.message || String(error);
    updateSessionSettingControls();
    throw error;
  }).finally(() => { modelCatalogPromise = null; });
  return modelCatalogPromise;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = ['light', 'dark'].includes(theme) ? theme : 'system';
  document.documentElement.style.colorScheme = theme === 'light' ? 'light' : theme === 'dark' ? 'dark' : 'light dark';
}

function updateDiagnosticsView() {
  $('#diagnosticsJunieStatus').textContent = appState?.junieInstalled ? 'Found at startup' : 'Not found at startup';
  $('#diagnosticsJunieVersion').textContent = appState?.junieInstalled ? (appState.junieVersion || 'Checking…') : 'Not available';
  $('#diagnosticsJuniePath').textContent = appState?.juniePath || 'Not available';
}

function openDiagnostics() {
  updateDiagnosticsView();
  const dialog = $('#diagnosticsDialog');
  if (!dialog.open) dialog.showModal();
}

function updateSttProviderControls() {
  const remoteVoiceEnabled = appState?.features?.remoteVoiceServices === true;
  const providerChoice = $('#sttProviderChoice');
  const whisperOption = providerChoice.querySelector('option[value="whisper"]');
  if (remoteVoiceEnabled && !whisperOption) providerChoice.add(new Option('Whisper · endpoint', 'whisper'));
  if (!remoteVoiceEnabled && whisperOption) whisperOption.remove();
  if (!remoteVoiceEnabled) providerChoice.value = 'parakeet';
  const parakeet = !remoteVoiceEnabled || providerChoice.value === 'parakeet';
  $('#sttProviderLabel').hidden = !remoteVoiceEnabled;
  providerChoice.hidden = !remoteVoiceEnabled;
  $('#whisperSettings').hidden = !remoteVoiceEnabled || parakeet;
  $('#parakeetHelp').hidden = !parakeet;
  $('#ttsEndpointSettings').hidden = !remoteVoiceEnabled;
}

function updateComposerState() {
  const enabled = Boolean(activeSession && appState?.junieInstalled);
  const hasPrompt = Boolean($('#promptInput').value.trim() || pendingImages.length);
  $('#promptInput').disabled = !enabled;
  $('#attachImage').disabled = !enabled;
  $('#attachImage').hidden = !appState?.screenshotToolAvailable;
  $('#attachFiles').disabled = !enabled;
  $('#voiceInput').disabled = !activeSession;
  $('#send').disabled = !enabled || !hasPrompt;
  $('#sendOptionsToggle').hidden = !isWorking;
  $('#sendOptionsToggle').disabled = !enabled || !hasPrompt;
  $('#sendControl')?.classList.toggle('is-working', isWorking);
  $('#sendLabel').textContent = isWorking ? 'Queue' : 'Send';
  $('#sendIcon').textContent = isWorking ? '＋' : '↑';
  $('#send').setAttribute('aria-label', isWorking ? 'Queue prompt for when Junie finishes' : 'Send message');
  $('#send').title = isWorking ? 'Queue this prompt for when Junie finishes' : 'Send message';
  $('#promptInput').placeholder = isWorking ? 'Add a prompt while Junie works…' : 'Message Junie…';
  $('#composerHint').innerHTML = isWorking
    ? '<kbd>Enter</kbd> to queue · <kbd>Shift</kbd><kbd>Enter</kbd> for new line'
    : '<kbd>Enter</kbd> to send · <kbd>Shift</kbd><kbd>Enter</kbd> for new line';
  $('#sendOptionsMenu').hidden = true;
  $('#sendOptionsToggle').setAttribute('aria-expanded', 'false');
  $('#steerPromptOption').disabled = !steeringSupport;
  $('#steerUnavailable').hidden = steeringSupport;
  $('#cancel').hidden = !isWorking;
  $('#welcomeNewSession').disabled = !activeWorkspace || !appState?.junieInstalled;
  $('#newSession').disabled = !activeWorkspace || !appState?.junieInstalled;
  updateSessionSettingControls();
}

function setStatus(status, label) {
  const element = $('#sessionStatus');
  element.className = `session-status${status === 'working' ? ' working' : status === 'needs-action' ? ' needs-action' : status === 'unknown' ? ' unknown' : status === 'error' ? ' error' : ''}`;
  element.querySelector('span').textContent = label || (status === 'working' ? 'Working' : status === 'needs-action' ? 'Needs input' : status === 'unknown' ? 'Activity unknown' : status === 'error' ? 'Error' : 'Idle');
  isWorking = ['working', 'needs-action', 'unknown'].includes(status);
  $('#activityLine').hidden = !isWorking;
  $('#activityLine').classList.toggle('unknown', status === 'unknown');
  $('#activityLine').classList.toggle('needs-action', status === 'needs-action');
  $('#activityText').textContent = status === 'unknown' ? 'Junie activity is unknown' : status === 'needs-action' ? 'Junie is waiting for your input' : 'Junie is working';
  updateComposerState();
}

function setActiveSession(session, supportsImages = false, configOptions = [], availableCommands = null, status = '', subagents = null, plans = null, supportsSteering = null) {
  const changedSession = activeSession?.id !== session?.id;
  activeSession = session ? { ...session, messages: Array.isArray(session.messages) ? session.messages : [] } : null;
  imageSupport = Boolean(supportsImages);
  if (supportsSteering !== null) steeringSupport = Boolean(supportsSteering);
  else if (changedSession) steeringSupport = false;
  activeConfigOptions = Array.isArray(configOptions) ? configOptions : [];
  if (Array.isArray(availableCommands)) {
    slashCommands = [...APP_SLASH_COMMANDS, ...slashCommandTools.normalizeAvailableCommands(availableCommands, APP_SLASH_COMMANDS.map((command) => command.name))];
  } else if (changedSession) slashCommands = [...APP_SLASH_COMMANDS];
  if (changedSession) slashSuggestions = [];
  if (activeSession) {
    if (Array.isArray(subagents)) subagentsBySession.set(activeSession.id, new Map(subagents.map((item) => [item.sessionId, item])));
    else if (changedSession) subagentsBySession.set(activeSession.id, new Map());
    if (Array.isArray(plans)) plansBySession.set(activeSession.id, new Map(plans.map((plan) => [String(plan.planId), plan])));
    else if (changedSession) plansBySession.set(activeSession.id, new Map());
    activeWorkspace = activeSession.workspace;
    appState.activeSessionId = activeSession.id;
    appState.activeWorkspace = activeSession.workspace;
    if (!appState.sessions.some((item) => item.id === activeSession.id)) appState.sessions.unshift(activeSession);
    else appState.sessions = appState.sessions.map((item) => item.id === activeSession.id ? activeSession : item);
  }
  replayingHistory = false;
  $('#welcome').hidden = Boolean(activeSession?.messages?.length);
  updateTopbar();
  renderWorkspaceList();
  renderSessionList();
  if (chatRenderFrame) { cancelAnimationFrame(chatRenderFrame); chatRenderFrame = 0; }
  renderMessages(true);
  renderPlanPanel();
  updateComposerState();
  const currentStatus = status || appState?.sessionStatuses?.[activeSession?.id] || 'ready';
  setStatus(currentStatus, currentStatus === 'working' || currentStatus === 'opening' ? 'Working' : currentStatus === 'needs-action' ? 'Needs input' : currentStatus === 'unknown' ? 'Activity unknown' : currentStatus === 'error' ? 'Needs attention' : currentStatus === 'disconnected' ? 'Disconnected' : 'Ready');
  if (activeSession && changedSession) void loadModelCatalog(false);
  if (activeSession && !activeSession.messages?.length) $('#promptInput').focus();
}

function syncActiveSession() {
  if (!activeSession || !appState) return;
  const index = appState.sessions.findIndex((item) => item.id === activeSession.id);
  if (index < 0) appState.sessions.unshift(activeSession);
  else appState.sessions[index] = activeSession;
}

function renderMarkdown(text) {
  const source = String(text || '');
  try {
    const html = window.marked?.parse ? window.marked.parse(source, { breaks: true, gfm: true }) : escapeHTML(source).replace(/\n/g, '<br>');
    return window.DOMPurify ? window.DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }) : html;
  } catch {
    return escapeHTML(source).replace(/\n/g, '<br>');
  }
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function formatMessageTime(value) {
  const date = new Date(value || Date.now());
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function updateMessageArticle(article, message) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const text = String(message.text || '');
  const displayText = message.role === 'user' && typeof message.displayText === 'string' ? message.displayText : text;
  const previous = article._junieRenderState;
  const attachmentsMatch = previous?.attachments.length === attachments.length
    && attachments.every((attachment, index) => previous.attachments[index] === attachment);
  if (previous && previous.role === message.role && previous.text === text && previous.displayText === displayText
      && previous.queued === Boolean(message.queued) && previous.sending === Boolean(message.sending)
      && previous.sendFailed === Boolean(message.sendFailed) && attachmentsMatch) return;

  article.className = `chat-message ${message.role === 'user' ? 'user' : 'assistant'}`;
  article.dataset.messageId = message.id;
  const partsByName = new Map(Array.from(article.children, (part) => [part.dataset.messagePart, part]));
  const parts = [];
  if (message.role === 'assistant') {
    let header = partsByName.get('header');
    if (!header) {
      header = document.createElement('div'); header.className = 'message-header'; header.dataset.messagePart = 'header';
      const avatar = document.createElement('span'); avatar.className = 'message-avatar'; avatar.textContent = 'J';
      const author = document.createElement('span'); author.textContent = 'Junie';
      const time = document.createElement('time'); time.className = 'message-time'; time.textContent = formatMessageTime(message.createdAt); time.dateTime = new Date(message.createdAt || Date.now()).toISOString();
      header.append(avatar, author, time);
    }
    parts.push(header);
  }
  if (message.queued || message.sending || message.sendFailed) {
    let state = partsByName.get('delivery');
    if (!state) { state = document.createElement('div'); state.dataset.messagePart = 'delivery'; }
    state.className = `message-delivery-state${message.sendFailed ? ' failed' : ''}`;
    state.textContent = message.sendFailed ? 'Not sent' : message.queued ? 'Queued' : 'Sending';
    parts.push(state);
  }
  if (displayText) {
    let body = partsByName.get('body');
    if (!body) { body = document.createElement('div'); body.className = 'message-body'; body.dataset.messagePart = 'body'; }
    if (!previous || previous.text !== text || previous.displayText !== displayText || previous.role !== message.role) {
      body.innerHTML = message.role === 'user' ? escapeHTML(displayText).replace(/\n/g, '<br>') : renderMarkdown(text);
    }
    parts.push(body);
  }
  if (attachments.length) {
    let gallery = partsByName.get('attachments');
    if (!gallery || !attachmentsMatch) {
      gallery = document.createElement('div'); gallery.className = 'message-attachments'; gallery.dataset.messagePart = 'attachments';
      for (const attachment of attachments) {
        if (attachment.previewData) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'message-image-button'; button.title = `Open ${attachment.name || 'screenshot'} preview`;
          const image = document.createElement('img'); image.src = attachment.previewData; image.alt = attachment.name || 'Attached screenshot';
          button.append(image);
          button.addEventListener('click', () => { void api.openImagePreview(attachment.previewData, attachment.name || 'Screenshot'); });
          gallery.append(button);
        } else {
          const placeholder = document.createElement('div'); placeholder.className = 'message-image-placeholder'; placeholder.textContent = attachment.name || 'Screenshot attached'; gallery.append(placeholder);
        }
      }
    } else if (!previous || previous.role !== message.role) gallery.className = 'message-attachments';
    parts.push(gallery);
  }
  if (message.role === 'assistant' && text.trim()) {
    let actions = partsByName.get('actions');
    let play = actions?.querySelector('button');
    if (!actions) {
      actions = document.createElement('div'); actions.className = 'message-actions'; actions.dataset.messagePart = 'actions';
      play = document.createElement('button'); play.type = 'button';
      actions.append(play);
    }
    play.textContent = '▶ Play voice'; play.title = 'Read this reply aloud';
    play.onclick = () => {
      if (currentAudioButton === play) stopCurrentSpeech();
      else void playSpeech(text, play);
    };
    parts.push(actions);
  }

  let index = 0;
  for (const part of parts) {
    const current = article.children[index] || null;
    if (current !== part) article.insertBefore(part, current);
    index += 1;
  }
  while (article.children.length > index) article.lastElementChild.remove();

  article._junieRenderState = {
    role: message.role,
    text,
    displayText,
    queued: Boolean(message.queued),
    sending: Boolean(message.sending),
    sendFailed: Boolean(message.sendFailed),
    attachments: [...attachments],
  };
}

function scheduleChatFollow() {
  if (chatFollowFrame) return;
  chatFollowFrame = requestAnimationFrame(() => {
    chatFollowFrame = 0;
    const scroll = $('#chatScroll');
    scroll.scrollTop = scroll.scrollHeight;
  });
}

function scheduleMessageRender() {
  if (chatRenderFrame) return;
  chatRenderFrame = requestAnimationFrame(() => {
    chatRenderFrame = 0;
    renderMessages();
  });
}

// Keep existing articles mounted while ACP chunks arrive so their entrance animation does not replay.
function renderMessages(forceFollow = false) {
  const host = $('#chatMessages');
  const scroll = $('#chatScroll');
  const messages = activeSession?.messages || [];
  const shouldFollow = forceFollow || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 96;
  $('#welcome').hidden = messages.length > 0;

  const existing = new Map(Array.from(host.children, (article) => [article.dataset.messageId, article]));
  let index = 0;
  for (const message of messages) {
    let article = existing.get(String(message.id));
    if (article) existing.delete(String(message.id));
    else article = document.createElement('article');
    updateMessageArticle(article, message);
    const current = host.children[index] || null;
    if (current !== article) host.insertBefore(article, current);
    index += 1;
  }
  for (const article of existing.values()) article.remove();

  if (shouldFollow && messages.length) scheduleChatFollow();
  else if (chatFollowFrame) {
    cancelAnimationFrame(chatFollowFrame);
    chatFollowFrame = 0;
  }
}

function renderPlanPanel() {
  const host = $('#planPanel');
  if (!host) return;
  const scroll = $('#chatScroll');
  const followPlan = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100;
  host.replaceChildren();
  const plans = [...(plansBySession.get(activeSession?.id)?.values() || [])];
  if (!plans.length) { host.hidden = true; return; }
  host.hidden = false;
  for (const plan of plans) {
    const card = document.createElement('section');
    card.className = 'plan-card';
    const heading = document.createElement('div');
    heading.className = 'plan-heading';
    const title = document.createElement('strong');
    title.textContent = 'Junie plan';
    heading.append(title);
    card.append(heading);
    if (plan.type === 'items' && Array.isArray(plan.entries)) {
      const list = document.createElement('ol'); list.className = 'plan-entries';
      for (const entry of plan.entries) {
        const item = document.createElement('li');
        item.className = `plan-entry ${String(entry.status || 'pending').replace(/[^a-z_-]/gi, '')}`;
        const marker = document.createElement('span'); marker.className = 'plan-entry-marker';
        marker.textContent = entry.status === 'completed' ? '✓' : entry.status === 'in_progress' ? '◉' : entry.status === 'cancelled' ? '×' : '○';
        const content = document.createElement('div'); content.className = 'plan-entry-content';
        content.innerHTML = renderMarkdown(entry.content || '');
        item.append(marker, content);
        list.append(item);
      }
      card.append(list);
    } else if (typeof plan.content === 'string') {
      const content = document.createElement('div'); content.className = 'plan-markdown message-body';
      content.innerHTML = renderMarkdown(plan.content);
      card.append(content);
    } else {
      const content = document.createElement('pre'); content.className = 'plan-unknown';
      content.textContent = JSON.stringify(plan, null, 2);
      card.append(content);
    }
    host.append(card);
  }
  if (followPlan) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
}

function appendChunk(update) {
  if (!activeSession) return;
  const role = ['user_message', 'user_message_chunk'].includes(update.sessionUpdate) ? 'user'
    : ['agent_message', 'agent_message_chunk'].includes(update.sessionUpdate) ? 'assistant' : '';
  if (!role) return;
  // The renderer already stores the user prompt at submission time; Junie echoes it over ACP.
  if (!replayingHistory && role === 'user') return;
  const content = Array.isArray(update.content) ? update.content : update.content ? [update.content] : [];
  const whole = update.sessionUpdate === 'user_message' || update.sessionUpdate === 'agent_message';
  const acpId = String(update.messageId || '');
  let message = acpId ? activeSession.messages.find((item) => item.acpId === acpId && item.role === role) : null;
  if (!message && !acpId && role === 'assistant') {
    const last = activeSession.messages[activeSession.messages.length - 1];
    if (last?.role === 'assistant' && !last.complete) message = last;
  }
  if (!message) {
    message = { id: crypto.randomUUID(), acpId, role, text: '', attachments: [], createdAt: Date.now() };
    activeSession.messages.push(message);
  }
  if (whole) { message.text = ''; message.attachments = []; }
  for (const block of content) {
    if (block.type === 'text') message.text += String(block.text || '');
    if (block.type === 'image') {
      const data = String(block.data || '');
      if (data.length < 180000) message.attachments.push({ name: 'Screenshot', mimeType: block.mimeType || 'image/png', previewData: `data:${block.mimeType || 'image/png'};base64,${data}` });
      else message.attachments.push({ name: 'Screenshot', mimeType: block.mimeType || 'image/png', previewData: '' });
    }
  }
  message.complete = whole;
  syncActiveSession();
  scheduleMessageRender();
}

function addPendingMessage(message) {
  if (!activeSession) return;
  const existingIndex = activeSession.messages.findIndex((item) => item.id === message.id);
  if (existingIndex < 0) activeSession.messages.push(message);
  else activeSession.messages[existingIndex] = { ...activeSession.messages[existingIndex], ...message };
  syncActiveSession();
  renderMessages();
}

function updateVoiceProgress(event) {
  const message = String(event.message || '');
  const total = Number(event.total) || 0;
  const current = Math.max(0, Number(event.current) || 0);
  const hasProgress = total > 0;
  const showProgress = Boolean(message) && (hasProgress || event.indeterminate);
  const container = $('#voiceProgress');
  const bar = $('#voiceProgressBar');
  container.hidden = !showProgress;
  $('#voiceStatus').textContent = showProgress ? '' : message;
  if (!showProgress) {
    $('#voiceProgressLabel').textContent = '';
    $('#voiceProgressValue').textContent = '';
    return;
  }
  $('#voiceProgressLabel').textContent = message;
  if (hasProgress) {
    const percent = Math.min(100, Math.floor(current * 100 / total));
    bar.max = total;
    bar.value = Math.min(current, total);
    $('#voiceProgressValue').textContent = `${percent}% · ${Math.floor(current / 1_000_000)} / ${Math.ceil(total / 1_000_000)} MB`;
  } else {
    bar.removeAttribute('value');
    $('#voiceProgressValue').textContent = '';
  }
}

function handleEvent(event) {
  if (!event || typeof event !== 'object') return;
  switch (event.type) {
    case 'open-preferences':
      openPreferences();
      break;
    case 'open-diagnostics':
      openDiagnostics();
      break;
    case 'cli-info-updated':
      if (appState) appState.junieVersion = String(event.version || 'Unavailable');
      if ($('#diagnosticsDialog').open) updateDiagnosticsView();
      break;
    case 'voice-progress':
      updateVoiceProgress(event);
      break;
    case 'session-opened':
      if (!activeSession || activeSession.id === event.session?.id) {
        setActiveSession(event.session, event.imageSupport, event.configOptions, event.availableCommands, event.status, event.subagents, event.plans, event.steeringSupport);
        clearError();
      }
      break;
    case 'session-config-updated':
      if (activeSession && activeSession.id === event.sessionId) {
        activeConfigOptions = Array.isArray(event.configOptions) ? event.configOptions : activeConfigOptions;
        activeSession.model = event.model || '';
        activeSession.effort = event.effort || '';
        syncActiveSession();
        updateTopbar();
      }
      break;
    case 'history-start':
      if (activeSession && activeSession.id === event.sessionId) {
        replayingHistory = true;
        activeSession.messages = [];
        renderMessages();
      }
      break;
    case 'history-end':
      if (activeSession && activeSession.id === event.sessionId) replayingHistory = false;
      break;
    case 'acp-update':
      if (!activeSession || activeSession.id !== event.sessionId) break;
      if (['tool_call', 'tool_call_update'].includes(event.update?.sessionUpdate) && event.update.toolCallId) {
        const key = permissionToolCallKey(event.sessionId, event.childSessionId, event.update.toolCallId);
        permissionToolCalls.set(key, { ...(permissionToolCalls.get(key) || {}), ...event.update });
      }
      if (event.update?.sessionUpdate === 'subagent_update' && event.subagent) {
        const subagents = subagentsBySession.get(activeSession.id) || new Map();
        subagents.set(event.subagent.sessionId, event.subagent);
        subagentsBySession.set(activeSession.id, subagents);
        const title = event.subagent.title || 'Goal subtask';
        const state = formatSubagentState(event.subagent.state);
        if (isWorking) $('#activityText').textContent = `Junie · ${title}${state ? ` · ${state}` : ''}`;
        break;
      }
      if (event.childSessionId) {
        const subagents = subagentsBySession.get(activeSession.id) || new Map();
        if (event.subagent) subagents.set(event.childSessionId, event.subagent);
        subagentsBySession.set(activeSession.id, subagents);
        const subagent = subagents.get(event.childSessionId);
        const title = subagent?.title || 'Goal subtask';
        const state = formatSubagentState(event.update?.sessionUpdate === 'state_update' ? event.update.state : subagent?.state);
        if (isWorking) $('#activityText').textContent = `Junie · ${title}${state ? ` · ${state}` : ''}`;
        break;
      }
      if (['plan_update', 'plan_removed'].includes(event.update?.sessionUpdate)) {
        if (Array.isArray(event.plans)) plansBySession.set(activeSession.id, new Map(event.plans.map((plan) => [String(plan.planId), plan])));
        renderPlanPanel();
        break;
      }
      if (event.update?.sessionUpdate === 'available_commands_update') {
        const advertised = slashCommandTools.normalizeAvailableCommands(event.update.availableCommands, APP_SLASH_COMMANDS.map((command) => command.name));
        slashCommands = [...APP_SLASH_COMMANDS, ...advertised];
        updateSlashSuggestions();
        break;
      }
      if (event.update?.sessionUpdate === 'config_option_update') {
        activeConfigOptions = Array.isArray(event.update.configOptions) ? event.update.configOptions : activeConfigOptions;
        const modelOption = activeConfigOptions.find((option) => option.category === 'model');
        const effortOption = activeConfigOptions.find((option) => option.category === 'thought_level');
        if (modelOption) activeSession.model = String(modelOption.currentValue || '');
        if (effortOption) activeSession.effort = String(effortOption.currentValue || '');
        syncActiveSession();
        updateTopbar();
        break;
      }
      if (event.update?.sessionUpdate === 'tool_call' || event.update?.sessionUpdate === 'tool_call_update') {
        const title = event.update.title || event.update.kind || 'Tool activity';
        $('#activityText').textContent = `Junie · ${title}`;
        const status = event.update.status;
        if (status && !['completed', 'failed'].includes(status)) $('#activityText').textContent = `Junie · ${status}`;
      }
      appendChunk(event.update || {});
      break;
    case 'local-message':
      if (!activeSession || activeSession.id !== event.sessionId) break;
      addPendingMessage(event.message);
      break;
    case 'message-updated':
      if (!activeSession || activeSession.id !== event.sessionId) break;
      addPendingMessage(event.message);
      break;
    case 'goal-progress':
      if (activeSession?.id === event.sessionId && isWorking) $('#activityText').textContent = String(event.message || 'Goal · working');
      break;
    case 'goal-result':
      if (activeSession?.id === event.sessionId && event.message) {
        if (!activeSession.messages.some((item) => item.id === event.message.id)) activeSession.messages.push(event.message);
        syncActiveSession();
        renderMessages();
      }
      break;
    case 'session-status':
      if (appState) {
        appState.sessionStatuses = { ...(appState.sessionStatuses || {}), [event.sessionId]: event.status };
        renderSessionList();
      }
      if (activeSession?.id === event.sessionId) {
        setStatus(event.status, event.status === 'working' ? 'Working' : event.status === 'opening' ? 'Opening' : event.status === 'needs-action' ? 'Needs input' : event.status === 'unknown' ? 'Activity unknown' : event.status === 'error' ? 'Needs attention' : event.status === 'disconnected' ? 'Disconnected' : 'Ready');
        if (event.message && ['error', 'disconnected'].includes(event.status)) setError(event.message);
        if (event.status === 'ready' || event.status === 'error') {
          for (const message of activeSession.messages || []) if (message.role === 'assistant') message.complete = true;
          syncActiveSession();
          renderMessages();
        }
      }
      if (event.status === 'ready' || event.status === 'error') void refreshSnapshot();
      break;
    case 'permission-request':
      enqueueInteraction({ ...event, interactionType: 'permission' });
      break;
    case 'permission-cancelled':
      dismissInteraction(event.sessionId, event.requestId, 'permission');
      break;
    case 'elicitation-request':
      enqueueInteraction({ ...event, interactionType: 'elicitation' });
      break;
    case 'elicitation-cancelled':
      dismissInteraction(event.sessionId, event.requestId, 'elicitation');
      break;
    case 'error':
      setError(event.message);
      break;
    case 'cli-log':
      if (!activeSession || activeSession.id !== event.sessionId) break;
      // CLI diagnostics are available on demand without dumping log text into chat.
      break;
  }
}

async function refreshSnapshot() {
  const requestId = sessionSelectionRequest;
  try {
    const snapshot = await api.getState();
    if (requestId !== sessionSelectionRequest) return;
    updateSnapshot(snapshot);
  } catch (error) {
    if (requestId === sessionSelectionRequest) setError(error.message || error);
  }
}

async function removeWorkspaceFromSidebar(workspace) {
  try {
    const result = await api.removeWorkspace(workspace);
    if (!result || result.cancelled) return;
    const removedActiveWorkspace = samePath(activeWorkspace, workspace);
    if (removedActiveWorkspace) {
      activeSession = null;
      activeConfigOptions = [];
      imageSupport = false;
      externalSessions = [];
      pendingImages = [];
      $('#promptInput').value = '';
    }
    updateSnapshot(result.snapshot);
    if (removedActiveWorkspace) {
      $('#welcome').hidden = false;
      renderMessages();
      renderPlanPanel();
      setStatus('ready', 'Idle');
    }
    showToast('Project removed from Junie Desktop. Its folder and sessions are unchanged.');
  } catch (error) { setError(error.message || error); }
}

async function removeSessionFromHistory(session) {
  try {
    const result = await api.removeSession(session);
    if (!result || result.cancelled) return;
    const removedActiveSession = activeSession && (
      activeSession.nativeId === session.nativeId || activeSession.id === session.id
    );
    externalSessions = externalSessions.filter((item) => !(item.nativeId === session.nativeId && samePath(item.workspace, session.workspace)));
    if (removedActiveSession) {
      activeSession = null;
      activeConfigOptions = [];
      imageSupport = false;
      pendingImages = [];
      $('#promptInput').value = '';
      $('#welcome').hidden = false;
    }
    updateSnapshot(result.snapshot);
    if (removedActiveSession) {
      renderMessages();
      renderPlanPanel();
      setStatus('ready', 'Idle');
    }
    if (result.nativeDeleted) showToast('Session deleted from Junie history.');
    else if (result.nativeDeleteError) showToast('Removed from this app; Junie CLI could not delete its history.');
    else showToast('Session removed from this app. Use ↶ to show it again if needed.');
  } catch (error) { setError(error.message || error); }
}

async function restoreRemovedSessions() {
  if (!activeWorkspace) return;
  try {
    const result = await api.restoreHiddenSessions(activeWorkspace);
    externalSessions = result.sessions || [];
    updateSnapshot(await api.getState());
    renderSessionList();
    showToast('Removed Junie sessions are visible again.');
  } catch (error) { setError(error.message || error); }
}

async function activateWorkspace(workspace) {
  const requestId = ++sessionSelectionRequest;
  try {
    const snapshot = await api.activateWorkspace(workspace);
    if (requestId !== sessionSelectionRequest) return;
    updateSnapshot(snapshot);
    activeSession = null;
    imageSupport = false;
    externalSessions = [];
    renderSessionList();
    renderMessages();
    renderPlanPanel();
    $('#welcome').hidden = false;
    setStatus('ready', 'Idle');
    await refreshNativeSessions();
  } catch (error) { setError(error.message || error); }
}

async function chooseWorkspace() {
  const requestId = ++sessionSelectionRequest;
  try {
    const snapshot = await api.chooseWorkspace();
    if (!snapshot) return;
    if (requestId !== sessionSelectionRequest) return;
    activeSession = null;
    activeConfigOptions = [];
    imageSupport = false;
    externalSessions = [];
    updateSnapshot(snapshot);
    renderMessages();
    renderPlanPanel();
    await refreshNativeSessions();
  } catch (error) { setError(error.message || error); }
}

async function refreshNativeSessions() {
  if (!activeWorkspace || !appState?.junieInstalled) return;
  const workspace = activeWorkspace;
  $('#refreshSessions').disabled = true;
  try {
    const result = await api.listNativeSessions(workspace);
    if (!samePath(activeWorkspace, workspace)) return;
    externalSessions = result.sessions || [];
    if (!result.supported) showToast('This Junie version does not expose session history over ACP.');
    renderSessionList();
  } catch (error) {
    if (!samePath(activeWorkspace, workspace)) return;
    externalSessions = [];
    renderSessionList();
    setError(error.message || error);
  } finally { if (samePath(activeWorkspace, workspace)) $('#refreshSessions').disabled = false; }
}

function openSessionRename(session) {
  sessionBeingRenamed = {
    nativeId: session.nativeId,
    workspace: session.workspace,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  $('#sessionRenameInput').value = session.title || '';
  $('#sessionRenameStatus').textContent = '';
  $('#sessionRenameSave').disabled = false;
  $('#sessionRenameDialog').showModal();
  $('#sessionRenameInput').focus();
  $('#sessionRenameInput').select();
}

async function saveSessionRename(event) {
  event.preventDefault();
  if (!sessionBeingRenamed) return;
  $('#sessionRenameStatus').textContent = 'Saving…';
  $('#sessionRenameSave').disabled = true;
  try {
    const result = await api.renameSession({ ...sessionBeingRenamed, title: $('#sessionRenameInput').value });
    const renamed = result.session;
    if (activeSession?.nativeId === renamed.nativeId && samePath(activeSession.workspace, renamed.workspace)) {
      activeSession = { ...activeSession, title: renamed.title, customTitle: true };
    }
    updateSnapshot(result.snapshot);
    $('#sessionRenameDialog').close();
    showToast('Session renamed.');
  } catch (error) {
    $('#sessionRenameStatus').textContent = error.message || 'Could not rename session';
    $('#sessionRenameStatus').style.color = 'var(--red)';
  } finally {
    $('#sessionRenameSave').disabled = false;
  }
}

async function startNewSession() {
  if (!activeWorkspace) { await chooseWorkspace(); if (!activeWorkspace) return; }
  if (!appState?.junieInstalled) { setError('Install the Junie CLI and make sure it is on PATH, then restart Junie Desktop.'); return; }
  const requestId = ++sessionSelectionRequest;
  const workspace = activeWorkspace;
  try {
    clearError();
    setStatus('working', 'Starting');
    const result = await api.newSession(workspace);
    if (requestId !== sessionSelectionRequest) return;
    await api.selectSession(result.session.id);
    if (requestId !== sessionSelectionRequest) return;
    externalSessions = externalSessions.filter((item) => item.nativeId !== result.session.nativeId);
    setActiveSession(result.session, result.imageSupport, result.configOptions, result.availableCommands, result.status, result.subagents, result.plans, result.steeringSupport);
    $('#promptInput').focus();
    renderSessionList();
  } catch (error) {
    if (requestId !== sessionSelectionRequest) return;
    setStatus('error', 'Could not start');
    setError(error.message || error);
  }
}

async function openSession(session) {
  const requestId = ++sessionSelectionRequest;
  try {
    clearError();
    const saved = appState.sessions.find((item) => item.nativeId === session.nativeId && samePath(item.workspace, session.workspace));
    if (saved) activeSession = saved;
    else activeSession = { id: `import-${crypto.randomUUID()}`, nativeId: session.nativeId, workspace: session.workspace, title: session.title || 'Junie session', imported: true, messages: [] };
    activeWorkspace = session.workspace;
    activeConfigOptions = [];
    imageSupport = false;
    updateTopbar();
    renderMessages();
    renderSessionList();
    setStatus('working', 'Reopening');
    const result = await api.openSession({ nativeId: session.nativeId, workspace: session.workspace, title: session.title });
    if (requestId !== sessionSelectionRequest) return;
    await api.selectSession(result.session.id);
    if (requestId !== sessionSelectionRequest) return;
    setActiveSession(result.session, result.imageSupport, result.configOptions, result.availableCommands, result.status, result.subagents, result.plans, result.steeringSupport);
  } catch (error) {
    if (requestId !== sessionSelectionRequest) return;
    setStatus('error', 'Could not reopen');
    setError(error.message || error);
  }
}

function imageDataUrl(file, maxSide = 420) {
  return new Promise((resolve, reject) => {
    const objectURL = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(objectURL);
      resolve(canvas.toDataURL('image/jpeg', .72));
    };
    image.onerror = () => { URL.revokeObjectURL(objectURL); reject(new Error('Could not read this image file.')); };
    image.src = objectURL;
  });
}

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  return btoa(binary);
}

async function addImageFiles(files) {
  if (!activeSession) { showToast('Open or start a session before attaching a screenshot.'); return; }
  const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  for (const file of Array.from(files || [])) {
    if (!file.type.startsWith('image/') || !rasterTypes.has(file.type.toLowerCase())) { showToast('Use a PNG, JPEG, WebP, or GIF screenshot.'); continue; }
    if (file.size > 10 * 1024 * 1024) { showToast(`${file.name || 'Screenshot'} is larger than 10 MiB.`); continue; }
    const queuedBytes = pendingImages.reduce((total, item) => total + item.size, 0);
    if (queuedBytes + file.size > 10 * 1024 * 1024) { showToast('Screenshots must total less than 10 MiB.'); break; }
    try {
      const [data, previewData] = await Promise.all([file.arrayBuffer(), imageDataUrl(file)]);
      pendingImages.push({ name: file.name || `screenshot-${pendingImages.length + 1}.png`, mimeType: file.type.toLowerCase(), data: bytesToBase64(data), previewData, size: file.size });
      renderPendingImages();
      updateComposerState();
    } catch (error) { showToast(error.message || error); }
  }
}

function renderPendingImages() {
  const host = $('#pendingImages');
  host.replaceChildren();
  host.hidden = pendingImages.length === 0;
  pendingImages.forEach((item, index) => {
    const wrapper = document.createElement('div'); wrapper.className = 'pending-image'; wrapper.title = item.name;
    const image = document.createElement('img'); image.src = item.previewData; image.alt = item.name;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Remove ${item.name}`);
    remove.addEventListener('click', () => { pendingImages.splice(index, 1); renderPendingImages(); updateComposerState(); });
    wrapper.append(image, remove); host.append(wrapper);
  });
}

function updateSlashSuggestions() {
  const text = $('#promptInput').value;
  const query = text.startsWith('/') && !text.includes('\n') && !text.slice(1).includes(' ')
    ? text.slice(1).toLocaleLowerCase() : null;
  slashSuggestions = query === null ? [] : slashCommands.filter((command) => command.name.toLocaleLowerCase().startsWith(query));
  slashSelection = Math.min(slashSelection, Math.max(0, slashSuggestions.length - 1));
  renderSlashSuggestions();
}

function renderSlashSuggestions() {
  const menu = $('#slashSuggestions');
  const input = $('#promptInput');
  menu.replaceChildren();
  if (!slashSuggestions.length || input.disabled) {
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    return;
  }
  slashSuggestions.forEach((command, index) => {
    const option = document.createElement('button');
    option.type = 'button'; option.className = 'slash-option'; option.id = `slash-option-${index}`;
    option.setAttribute('role', 'option'); option.setAttribute('aria-selected', String(index === slashSelection));
    const name = document.createElement('strong'); name.textContent = `/${command.name}`;
    const description = document.createElement('span'); description.textContent = command.description || '';
    option.append(name, description);
    option.addEventListener('mousedown', (event) => event.preventDefault());
    option.addEventListener('click', () => completeSlashCommand(command));
    menu.append(option);
  });
  menu.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', 'slashSuggestions');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-activedescendant', `slash-option-${slashSelection}`);
}

function completeSlashCommand(command) {
  const input = $('#promptInput');
  input.value = `/${command.name} `;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function selectedDialogModel(catalog = activeModelCatalog()) {
  if (!catalog) return null;
  const value = $('#sessionModelChoice').value;
  const id = value === '__default__' ? catalog.default : value;
  return catalog.models.find((item) => item.id === id) || catalog.models.find((item) => item.default) || catalog.models[0];
}

function updateDialogEffortOptions(preferredEffort) {
  const catalog = activeModelCatalog();
  const model = selectedDialogModel(catalog);
  const choice = $('#sessionEffortChoice');
  const previous = preferredEffort === undefined ? choice.value : preferredEffort;
  choice.replaceChildren();
  const defaultOption = document.createElement('option');
  defaultOption.value = '__default__';
  const defaultEffort = model?.defaultEffort || catalog?.defaultEffort || '';
  defaultOption.textContent = defaultEffort ? `Default — ${defaultEffort}` : 'Default';
  choice.append(defaultOption);
  for (const effort of model?.efforts || []) {
    const option = document.createElement('option');
    option.value = effort;
    option.textContent = effort;
    choice.append(option);
  }
  choice.value = Array.from(choice.options).some((option) => option.value === previous) ? previous : '__default__';
}

function populateSessionSettings(requestedCategory = '', requestedValue = '') {
  const catalog = activeModelCatalog();
  const modelChoice = $('#sessionModelChoice');
  const status = $('#sessionSettingsStatus');
  modelChoice.replaceChildren();
  const defaultModel = catalog.models.find((item) => item.id === catalog.default) || catalog.models.find((item) => item.default) || catalog.models[0];
  const defaultOption = document.createElement('option');
  defaultOption.value = '__default__';
  defaultOption.textContent = defaultModel ? `Default — ${defaultModel.displayName} (${defaultModel.id})` : 'Default';
  modelChoice.append(defaultOption);
  for (const model of catalog.models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = `${model.displayName} (${model.id})`;
    modelChoice.append(option);
  }
  modelChoice.value = selectedModelChoice(catalog);
  // Restore the saved effort for this model; an empty preference means Junie's default.
  updateDialogEffortOptions(selectedEffortChoice(selectedDialogModel(catalog), catalog));

  const raw = requestedValue.trim().toLocaleLowerCase();
  let matched = !raw;
  if (requestedCategory === 'model' && raw) {
    const model = catalog.models.find((item) => item.id.toLocaleLowerCase() === raw || item.displayName.toLocaleLowerCase() === raw);
    if (model) {
      const currentEffort = $('#sessionEffortChoice').value;
      modelChoice.value = model.id;
      matched = true;
      updateDialogEffortOptions(currentEffort);
    }
  } else if (requestedCategory === 'effort' && raw) {
    const effort = Array.from($('#sessionEffortChoice').options).find((item) => item.value.toLocaleLowerCase() === raw || item.textContent.toLocaleLowerCase() === raw);
    if (effort) { $('#sessionEffortChoice').value = effort.value; matched = true; }
  }
  status.textContent = raw && !matched ? `“${requestedValue.trim()}” is not available for this model.` : '';
}

async function openSessionSettings(focus = 'model', requestedValue = '') {
  if (!activeSession) return;
  const sessionId = activeSession.id;
  $('#sessionSettingsStatus').textContent = '';
  try {
    const catalog = await loadModelCatalog(true);
    if (activeSession?.id !== sessionId) return;
    if (!catalog) throw new Error('Open a Junie session to load its models.');
    populateSessionSettings(focus, requestedValue);
    $('#sessionSettingsDialog').showModal();
    (focus === 'effort' ? $('#sessionEffortChoice') : $('#sessionModelChoice')).focus();
  } catch (error) {
    setError(error.message || error);
  }
}

async function runAppSlashCommand(text) {
  const match = slashCommandTools.parseAppCommand(text);
  if (!match) return false;
  clearError();
  const command = match.command;
  await openSessionSettings(command === 'model' ? 'model' : 'effort', match.argument);
  return true;
}

async function applySessionSettings(event) {
  event.preventDefault();
  if (!activeSession) return;
  const sessionId = activeSession.id;
  const modelId = $('#sessionModelChoice').value;
  const effort = $('#sessionEffortChoice').value;
  $('#sessionSettingsApply').disabled = true;
  $('#sessionSettingsStatus').textContent = 'Applying settings…';
  setStatus('working', 'Changing model');
  try {
    const result = await api.configureSessionModel({ sessionId, modelId, effort });
    if (activeSession?.id !== sessionId) return;
    modelCatalog = result.catalog || modelCatalog;
    modelCatalogWorkspace = result.session.workspace;
    if (result.appliedLive) {
      activeConfigOptions = result.configOptions || activeConfigOptions;
      activeSession.model = result.model || '';
      activeSession.effort = result.effort || '';
      syncActiveSession();
      const snapshot = await api.getState();
      if (activeSession?.id !== sessionId) return;
      updateSnapshot(snapshot);
      setStatus('ready', 'Idle');
    } else {
      const snapshot = await api.getState();
      if (activeSession?.id !== sessionId) return;
      updateSnapshot(snapshot);
      setActiveSession(result.session, result.imageSupport, result.configOptions, result.availableCommands, result.status, result.subagents, result.plans, result.steeringSupport);
    }
    $('#sessionSettingsDialog').close();
    const model = effectiveModel(activeModelCatalog());
    showToast(result.appliedLive
      ? `Model and reasoning updated to ${model?.id || 'the selected settings'}.`
      : `Junie required a session reopen to apply ${model?.id || 'the selected model'}.`);
  } catch (error) {
    if (activeSession?.id !== sessionId) return;
    setStatus('error', 'Could not change model');
    setError(error.message || error);
    $('#sessionSettingsStatus').textContent = error.message || 'Junie could not apply these settings.';
  } finally {
    $('#sessionSettingsApply').disabled = false;
  }
}

async function addContextFiles() {
  if (!activeSession) { showToast('Open or start a session before adding files.'); return; }
  try {
    const references = await api.chooseContextFiles(activeSession.id);
    if (!references?.length) return;
    const input = $('#promptInput');
    const current = input.value.replace(/\s+$/, '');
    const fileReferences = references.map((reference) => `@${reference}`).join('\n');
    input.value = current ? `${current}\n${fileReferences}` : fileReferences;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    showToast(`Added ${references.length} file${references.length === 1 ? '' : 's'} to the draft.`);
  } catch (error) { setError(error.message || error); }
}

async function sendPrompt(mode = 'send') {
  if (!activeSession) return;
  if (isWorking && mode === 'send') mode = 'queue';
  const sessionId = activeSession.id;
  const text = $('#promptInput').value.trim();
  if (!text && !pendingImages.length) return;
  if (mode === 'send' && !pendingImages.length && await runAppSlashCommand(text)) {
    if (activeSession?.id === sessionId) {
      $('#promptInput').value = '';
      $('#promptInput').style.height = '';
      updateComposerState();
    }
    return;
  }
  if (isWorking && mode !== 'send' && slashCommandTools.parseAppCommand(text)) {
    showToast('Wait until Junie is idle to change its model or reasoning effort.');
    return;
  }
  const images = pendingImages.map(({ name, mimeType, data, previewData }) => ({ name, mimeType, data, previewData }));
  pendingImages = [];
  renderPendingImages();
  $('#promptInput').value = '';
  $('#promptInput').style.height = '';
  updateComposerState();
  clearError();
  try {
    const result = await api.sendPrompt({ sessionId, text, images, mode });
    if (result?.queued) showToast(mode === 'steer' ? 'Junie finished the current turn, so this prompt was queued.' : 'Prompt queued for when Junie finishes.');
    await refreshSnapshot();
    if (activeSession?.id !== sessionId) return;
    const latest = appState.sessions.find((item) => item.id === sessionId);
    if (latest) setActiveSession(latest, imageSupport, activeConfigOptions, null, appState.sessionStatuses?.[sessionId] || '', null, null, steeringSupport);
  } catch (error) {
    if (activeSession?.id !== sessionId) return;
    setError(error.message || error);
    if (activeSession && text) {
      $('#promptInput').value = text;
      updateComposerState();
    }
  }
}

function populateAudioDeviceSelect(select, devices, kind, selectedId) {
  const labelPrefix = kind === 'audioinput' ? 'Microphone' : 'Output device';
  const available = devices.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default');
  const options = [new Option('System default', '')];
  available.forEach((device, index) => {
    options.push(new Option(device.label || `${labelPrefix} ${index + 1}`, device.deviceId));
  });
  if (selectedId && !available.some((device) => device.deviceId === selectedId)) {
    options.push(new Option('Previously selected device (unavailable)', selectedId));
  }
  select.replaceChildren(...options);
  select.value = selectedId || '';
}

async function refreshAudioDevices({ requestMicrophonePermission = false, preserveSelections = false } = {}) {
  if (audioDevicesRefreshing) return;
  const help = $('#audioDeviceHelp');
  const refreshButton = $('#refreshAudioDevices');
  if (!navigator.mediaDevices?.enumerateDevices) {
    help.textContent = 'Audio device selection is not available on this computer.';
    return;
  }

  audioDevicesRefreshing = true;
  refreshButton.disabled = true;
  let temporaryStream = null;
  let permissionError = null;
  const inputId = preserveSelections ? $('#audioInputDevice').value : (appState?.preferences?.audioInputDeviceId || '');
  const outputId = preserveSelections ? $('#audioOutputDevice').value : (appState?.preferences?.audioOutputDeviceId || '');
  try {
    if (requestMicrophonePermission && !currentStream) {
      try { temporaryStream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (error) { permissionError = error; }
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((device) => device.kind === 'audioinput');
    const outputs = devices.filter((device) => device.kind === 'audiooutput');
    populateAudioDeviceSelect($('#audioInputDevice'), devices, 'audioinput', inputId);
    populateAudioDeviceSelect($('#audioOutputDevice'), devices, 'audiooutput', outputId);
    if (permissionError) {
      help.textContent = 'Microphone access was not granted. System default is still available; allow microphone access in Windows Settings to select a specific input.';
    } else if (devices.some((device) => (device.kind === 'audioinput' || device.kind === 'audiooutput') && !device.label)) {
      help.textContent = `Found ${inputs.length} input device${inputs.length === 1 ? '' : 's'} and ${outputs.length} output device${outputs.length === 1 ? '' : 's'}. Some names are hidden until microphone access is allowed.`;
    } else {
      help.textContent = `Found ${inputs.length} input device${inputs.length === 1 ? '' : 's'} and ${outputs.length} output device${outputs.length === 1 ? '' : 's'}. Refresh after connecting or disconnecting audio devices.`;
    }
  } catch (error) {
    help.textContent = error.message || 'Could not list audio devices.';
  } finally {
    if (temporaryStream) for (const track of temporaryStream.getTracks()) track.stop();
    audioDevicesRefreshing = false;
    refreshButton.disabled = false;
  }
}

async function startRecording() {
  if (currentRecorder || !activeSession) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { showToast('This computer does not support microphone recording in the app.'); return; }
  try {
    const selectedInput = appState?.preferences?.audioInputDeviceId || '';
    const audio = selectedInput ? { deviceId: { exact: selectedInput } } : true;
    currentStream = await navigator.mediaDevices.getUserMedia({ audio });
    recordingParts = [];
    const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type));
    currentRecorder = preferred ? new MediaRecorder(currentStream, { mimeType: preferred }) : new MediaRecorder(currentStream);
    currentRecorder.ondataavailable = (event) => { if (event.data?.size) recordingParts.push(event.data); };
    currentRecorder.onstop = () => { void finishRecording(); };
    currentRecorder.start();
    recordingStartedAt = Date.now();
    $('#voiceInput').classList.add('recording');
    $('#voiceInput').querySelector('span:last-child').textContent = 'Stop';
    $('#voiceStatus').textContent = 'Recording…';
  } catch (error) {
    stopMediaTracks();
    currentRecorder = null;
    if (appState?.preferences?.audioInputDeviceId && ['NotFoundError', 'OverconstrainedError'].includes(error.name)) {
      showToast('The selected microphone is unavailable. Choose another device in Preferences.');
    } else showToast(error.message || 'Microphone permission was not granted.');
  }
}

function stopRecording() {
  if (!currentRecorder || currentRecorder.state === 'inactive') return;
  const recorder = currentRecorder;
  currentRecorder = null;
  recorder.stop();
  $('#voiceInput').classList.remove('recording');
  $('#voiceInput').querySelector('span:last-child').textContent = 'Voice';
  $('#voiceStatus').textContent = 'Transcribing…';
}

function stopMediaTracks() {
  if (currentStream) for (const track of currentStream.getTracks()) track.stop();
  currentStream = null;
}

function encodePcmWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeTag = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}

async function convertRecordingToWav(blob) {
  const decodeContext = new AudioContext();
  let decoded;
  try { decoded = await decodeContext.decodeAudioData(await blob.arrayBuffer()); }
  finally { await decodeContext.close(); }
  const sampleRate = 16000;
  const frameCount = Math.max(1, Math.ceil(decoded.duration * sampleRate));
  const offlineContext = new OfflineAudioContext(1, frameCount, sampleRate);
  const source = offlineContext.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineContext.destination);
  source.start(0);
  const rendered = await offlineContext.startRendering();
  return new Blob([encodePcmWav(rendered.getChannelData(0), sampleRate)], { type: 'audio/wav' });
}

async function finishRecording() {
  const recorderMime = recordingParts[0]?.type || 'audio/webm';
  const blob = new Blob(recordingParts, { type: recorderMime });
  recordingParts = [];
  stopMediaTracks();
  if (Date.now() - recordingStartedAt < 350) { $('#voiceStatus').textContent = 'Recording was too short'; setTimeout(() => { $('#voiceStatus').textContent = ''; }, 2500); return; }
  try {
    const transcriptionBlob = appState?.preferences?.sttProvider === 'parakeet' ? await convertRecordingToWav(blob) : blob;
    const text = await api.transcribe({ data: bytesToBase64(await transcriptionBlob.arrayBuffer()), mimeType: transcriptionBlob.type || 'audio/webm' });
    if (text) {
      const input = $('#promptInput');
      input.value = `${input.value.trimEnd()}${input.value.trim() ? ' ' : ''}${text}`;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      $('#voiceStatus').textContent = 'Added to prompt';
    } else $('#voiceStatus').textContent = 'No speech detected';
  } catch (error) {
    $('#voiceStatus').textContent = 'Transcription failed';
    showToast(error.message || error);
  }
  setTimeout(() => { if ($('#voiceStatus').textContent !== 'Recording…') $('#voiceStatus').textContent = ''; }, 3400);
}

function stopCurrentSpeech() {
  currentSpeechRequest += 1;
  const audio = currentAudio;
  const button = currentAudioButton;
  currentAudio = null;
  currentAudioButton = null;
  if (audio) {
    audio.pause();
    audio.currentTime = 0;
  }
  if (button) {
    button.textContent = '▶ Play voice';
    button.disabled = false;
  }
}

function resetSpeechPlayback(audio, button) {
  if (currentAudio !== audio || currentAudioButton !== button) return;
  currentAudio = null;
  currentAudioButton = null;
  button.textContent = '▶ Play voice';
  button.disabled = false;
}

function getCachedSpeechAudio(key) {
  const cached = speechAudioCache.get(key);
  if (!cached) return null;
  speechAudioCache.delete(key);
  speechAudioCache.set(key, cached);
  return cached.data;
}

function cacheSpeechAudio(key, data) {
  const bytes = Math.ceil(data.length * 0.75);
  if (bytes > SPEECH_AUDIO_CACHE_MAX_BYTES) return;
  const previous = speechAudioCache.get(key);
  if (previous) {
    speechAudioCacheBytes -= previous.bytes;
    speechAudioCache.delete(key);
  }
  speechAudioCache.set(key, { data, bytes });
  speechAudioCacheBytes += bytes;
  while (speechAudioCache.size > SPEECH_AUDIO_CACHE_MAX_ENTRIES || speechAudioCacheBytes > SPEECH_AUDIO_CACHE_MAX_BYTES) {
    const oldestKey = speechAudioCache.keys().next().value;
    const oldest = speechAudioCache.get(oldestKey);
    speechAudioCache.delete(oldestKey);
    speechAudioCacheBytes -= oldest.bytes;
  }
}

function requestSpeechAudio(key, text) {
  const cached = getCachedSpeechAudio(key);
  if (cached) return Promise.resolve(cached);
  if (speechAudioPending.has(key)) return speechAudioPending.get(key);
  const pending = api.speak({ text }).then((data) => {
    cacheSpeechAudio(key, data);
    return data;
  }).finally(() => speechAudioPending.delete(key));
  speechAudioPending.set(key, pending);
  return pending;
}

async function playSpeech(text, button) {
  stopCurrentSpeech();
  const request = ++currentSpeechRequest;
  currentAudioButton = button;
  button.disabled = true;
  button.textContent = 'Preparing voice…';
  try {
    const voice = appState?.preferences?.ttsVoice || 'bf_lily';
    const cacheKey = JSON.stringify([voice, text]);
    const data = await requestSpeechAudio(cacheKey, text);
    if (request !== currentSpeechRequest) return;
    const audio = new Audio(`data:audio/wav;base64,${data}`);
    audio.playbackRate = Number(appState?.preferences?.ttsSpeed) || 1;
    if ('preservesPitch' in audio) audio.preservesPitch = true;
    currentAudio = audio;
    audio.addEventListener('ended', () => resetSpeechPlayback(audio, button), { once: true });
    audio.addEventListener('error', () => resetSpeechPlayback(audio, button), { once: true });
    const selectedOutput = appState?.preferences?.audioOutputDeviceId || '';
    if (selectedOutput) {
      if (typeof audio.setSinkId !== 'function') throw new Error('This version of the app cannot select a separate audio output device.');
      try { await audio.setSinkId(selectedOutput); }
      catch (error) {
        if (error.name === 'NotFoundError') throw new Error('The selected audio output is unavailable. Choose another device in Preferences.');
        throw new Error(`Could not use the selected audio output: ${error.message || error}`);
      }
    }
    if (request !== currentSpeechRequest) return;
    await audio.play();
    if (request !== currentSpeechRequest || currentAudio !== audio) return;
    button.textContent = '■ Stop voice';
    button.disabled = false;
  } catch (error) {
    if (request === currentSpeechRequest && currentAudioButton === button) {
      currentAudio = null;
      currentAudioButton = null;
      button.textContent = '▶ Play voice';
      button.disabled = false;
      showToast(error.message || error);
    }
  } finally {
    $('#voiceStatus').textContent = '';
  }
}

function enqueueInteraction(interaction) {
  if ([activeInteraction, ...pendingInteractions].some((item) => item
    && item.sessionId === interaction.sessionId
    && String(item.requestId) === String(interaction.requestId)
    && item.interactionType === interaction.interactionType)) return;
  pendingInteractions.push(interaction);
  showNextInteraction();
}

function interactionSessionLabel(interaction) {
  const session = appState?.sessions?.find((item) => item.id === interaction.sessionId);
  const title = session?.title || basename(session?.workspace || activeWorkspace) || 'Junie session';
  return interaction.sessionLabel ? `${title} · ${interaction.sessionLabel}` : title;
}

function permissionToolCall(params) {
  const subject = params.subject && typeof params.subject === 'object' ? params.subject : {};
  if (params.toolCall && typeof params.toolCall === 'object') return params.toolCall;
  return subject.type === 'tool_call' && subject.toolCall && typeof subject.toolCall === 'object'
    ? subject.toolCall
    : {};
}

function permissionToolCallKey(sessionId, childSessionId, toolCallId) {
  return JSON.stringify([sessionId, childSessionId || '', toolCallId]);
}

function permissionToolCallForInteraction(params, interaction) {
  const requested = permissionToolCall(params);
  const subject = params.subject && typeof params.subject === 'object' ? params.subject : {};
  const toolCallId = requested.toolCallId || subject.toolCallId;
  if (!toolCallId) return requested;
  const stored = permissionToolCalls.get(permissionToolCallKey(interaction.sessionId, interaction.childSessionId, toolCallId));
  return stored ? { ...stored, ...requested } : requested;
}

function formatPermissionValue(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? String(value); }
  catch { return String(value); }
}

function formatPermissionDetails(params, interaction) {
  const subject = params.subject && typeof params.subject === 'object' ? params.subject : {};
  const toolCall = permissionToolCallForInteraction(params, interaction);
  const command = subject.command || params.toolCall?.command;
  const cwd = subject.cwd || params.toolCall?.cwd;
  const url = subject.url || params.toolCall?.url;
  const lines = [];

  if (command) lines.push(`Command:\n${command}`);
  if (cwd) lines.push(`Working directory:\n${cwd}`);
  if (url) lines.push(`URL:\n${url}`);
  if (toolCall.name) lines.push(`Tool: ${toolCall.name}`);
  if (toolCall.kind) lines.push(`Operation type: ${toolCall.kind}`);
  if (Array.isArray(toolCall.locations) && toolCall.locations.length) {
    const locations = toolCall.locations
      .filter((location) => location && location.path)
      .map((location) => `${location.path}${location.line ? `:${location.line}` : ''}`);
    if (locations.length) lines.push(`Target files:\n${locations.join('\n')}`);
  }
  if (toolCall.rawInput !== undefined) lines.push(`Tool input:\n${formatPermissionValue(toolCall.rawInput)}`);

  const textContent = Array.isArray(toolCall.content)
    ? toolCall.content.map((item) => item?.type === 'content' && item.content?.type === 'text' ? item.content.text : '').filter(Boolean)
    : [];
  if (textContent.length) lines.push(`Additional context:\n${textContent.join('\n')}`);

  if (!lines.length && subject.type && subject.type !== 'tool_call') {
    lines.push(`Requested operation:\n${formatPermissionValue(subject)}`);
  }
  return lines.join('\n\n');
}

function formatSubagentState(state) {
  return ({ running: 'working', requires_action: 'needs input', idle: 'idle', unknown: 'activity unknown' })[state] || String(state || '');
}

function showNextInteraction() {
  if (activeInteraction || !pendingInteractions.length) return;
  activeInteraction = pendingInteractions.shift();
  const interaction = activeInteraction;
  const params = interaction.params || {};
  const sessionLabel = interactionSessionLabel(interaction);
  const host = $('#permissionOptions'); host.replaceChildren();
  const fields = $('#elicitationFields'); fields.replaceChildren();
  const detailsNode = $('#permissionDetails');
  const contextNode = $('#permissionContext');
  const subject = params.subject && typeof params.subject === 'object' ? params.subject : {};
  const toolCall = permissionToolCallForInteraction(params, interaction);
  const title = params.title || toolCall.title || (subject.command ? 'Run this command?' : toolCall.name ? `Use ${toolCall.name}?` : 'Approve this action?');
  $('#permissionTitle').textContent = `${sessionLabel} · ${interaction.interactionType === 'permission' ? title : (params.title || 'Junie needs input')}`;
  const fallbackDescription = interaction.interactionType !== 'permission'
    ? 'Provide the requested information to continue.'
    : subject.command
      ? 'Junie wants to run the command shown below. Check the command and working directory before allowing it.'
      : toolCall.title || toolCall.name
        ? 'Review the operation details below to see which tool Junie wants to use and what it will receive.'
        : 'Review the requested operation details before allowing Junie to continue.';
  $('#permissionDescription').textContent = params.description || params.message || fallbackDescription;
  const dismiss = $('#permissionDismiss');

  if (interaction.interactionType === 'permission') {
    const details = formatPermissionDetails(params, interaction);
    detailsNode.textContent = details;
    contextNode.hidden = !details;
    fields.hidden = true;
    dismiss.hidden = false;
    for (const option of Array.isArray(params.options) ? params.options : []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = option.name || option.optionId;
      button.className = String(option.kind || '').startsWith('allow') ? 'allow' : '';
      button.addEventListener('click', () => void answerInteraction({ optionId: option.optionId }));
      host.append(button);
    }
  } else {
    contextNode.hidden = true;
    fields.hidden = false;
    dismiss.hidden = true;
    renderElicitationFields(fields, params.requestedSchema || {});
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => void answerInteraction({ action: 'cancel' }));
    const decline = document.createElement('button');
    decline.type = 'button'; decline.textContent = 'Decline';
    decline.addEventListener('click', () => void answerInteraction({ action: 'decline' }));
    const accept = document.createElement('button');
    accept.type = 'button'; accept.textContent = 'Continue'; accept.className = 'allow';
    accept.addEventListener('click', () => void answerInteraction({ action: 'accept', content: readElicitationValues(fields) }));
    host.append(cancel, decline, accept);
  }
  if (!$('#permissionDialog').open) $('#permissionDialog').showModal();
}

function renderElicitationFields(host, schema) {
  const properties = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [name, property] of Object.entries(properties)) {
    const spec = property && typeof property === 'object' ? property : {};
    const wrapper = document.createElement('label');
    wrapper.className = 'elicitation-field';
    wrapper.textContent = spec.title || name;
    const choices = Array.isArray(spec.enum) ? spec.enum
      : Array.isArray(spec.oneOf) ? spec.oneOf.map((option) => option.const)
        : Array.isArray(spec.items?.enum) ? spec.items.enum
          : Array.isArray(spec.items?.anyOf) ? spec.items.anyOf.map((option) => option.const) : null;
    let input;
    if (choices) {
      input = document.createElement('select');
      if (spec.type === 'array') input.multiple = true;
      if (input.multiple) {
        input.dataset.minItems = String(Number(spec.minItems) || 0);
        if (spec.maxItems !== undefined) input.dataset.maxItems = String(Number(spec.maxItems));
      }
      if (!input.multiple) input.add(new Option('Choose…', ''));
      choices.forEach((value, index) => {
        const option = Array.isArray(spec.oneOf) ? spec.oneOf[index] : Array.isArray(spec.items?.anyOf) ? spec.items.anyOf[index] : null;
        input.add(new Option(option?.title || String(value), String(value)));
      });
      if (input.multiple && Array.isArray(spec.default)) {
        for (const option of input.options) option.selected = spec.default.includes(option.value);
      } else if (spec.default !== undefined) input.value = String(spec.default);
    } else {
      input = document.createElement('input');
      input.type = spec.type === 'boolean' ? 'checkbox' : spec.type === 'number' || spec.type === 'integer' ? 'number' : spec.format === 'email' || spec.format === 'url' || spec.format === 'date' ? spec.format : 'text';
      if (input.type === 'checkbox') input.checked = Boolean(spec.default);
      else if (spec.default !== undefined) input.value = String(spec.default);
      if (spec.minLength !== undefined) input.minLength = Number(spec.minLength);
      if (spec.maxLength !== undefined) input.maxLength = Number(spec.maxLength);
      if (spec.minimum !== undefined) input.min = String(spec.minimum);
      if (spec.maximum !== undefined) input.max = String(spec.maximum);
      if (spec.type === 'integer') input.step = '1';
    }
    input.dataset.property = name;
    input.required = required.has(name) || (input instanceof HTMLSelectElement && input.multiple && Number(spec.minItems) > 0);
    wrapper.append(input);
    if (spec.description) {
      const description = document.createElement('small');
      description.textContent = spec.description;
      wrapper.append(description);
    }
    host.append(wrapper);
  }
}

function readElicitationValues(host) {
  const content = {};
  for (const input of host.querySelectorAll('[data-property]')) {
    const name = input.dataset.property;
    if (input.type === 'checkbox') content[name] = input.checked;
    else if (input instanceof HTMLSelectElement && input.multiple) content[name] = Array.from(input.selectedOptions).map((option) => option.value);
    else if (input.type === 'number' && input.value !== '') content[name] = input.step === '1' ? Number.parseInt(input.value, 10) : Number(input.value);
    else if (input.value !== '') content[name] = input.value;
  }
  return content;
}

async function answerInteraction(response) {
  const interaction = activeInteraction;
  if (!interaction) return;
  if (interaction.interactionType === 'elicitation' && response.action === 'accept') {
    for (const input of $('#elicitationFields').querySelectorAll('[data-property]')) {
      input.setCustomValidity('');
      if (input instanceof HTMLSelectElement && input.multiple) {
        const count = input.selectedOptions.length;
        const minItems = Number(input.dataset.minItems || 0);
        const maxItems = input.dataset.maxItems === undefined ? Infinity : Number(input.dataset.maxItems);
        if (count < minItems) input.setCustomValidity(`Choose at least ${minItems} option${minItems === 1 ? '' : 's'}.`);
        else if (count > maxItems) input.setCustomValidity(`Choose no more than ${maxItems} options.`);
      }
      if (!input.reportValidity()) return;
    }
  }
  activeInteraction = null;
  if ($('#permissionDialog').open) $('#permissionDialog').close();
  try {
    if (interaction.interactionType === 'permission') {
      await api.respondPermission({ sessionId: interaction.sessionId, requestId: interaction.requestId, ...(response.optionId ? { optionId: response.optionId } : {}) });
    } else {
      await api.respondElicitation({ sessionId: interaction.sessionId, requestId: interaction.requestId, response });
    }
  } catch (error) { showToast(error.message || error); }
  showNextInteraction();
}

function dismissInteraction(sessionId, requestId, type) {
  const matches = (item) => item && item.sessionId === sessionId && String(item.requestId) === String(requestId) && item.interactionType === type;
  pendingInteractions = pendingInteractions.filter((item) => !matches(item));
  if (matches(activeInteraction)) {
    activeInteraction = null;
    if ($('#permissionDialog').open) $('#permissionDialog').close();
    showNextInteraction();
  }
}

function savePreferences() {
  const payload = {
    theme: $('#themeChoice').value,
    model: appState?.preferences?.model || '',
    effort: appState?.preferences?.effort || '',
    sttProvider: $('#sttProviderChoice').value,
    sttUrl: $('#sttUrl').value.trim(),
    ttsUrl: $('#ttsUrl').value.trim(),
    ttsVoice: $('#ttsVoice').value || 'bf_lily',
    ttsSpeed: Number($('#ttsSpeed').value) || 1,
    audioInputDeviceId: $('#audioInputDevice').value,
    audioOutputDeviceId: $('#audioOutputDevice').value,
    appLanguage: $('#appLanguage').value,
  };
  $('#preferencesStatus').textContent = 'Saving…';
  api.savePreferences(payload).then((snapshot) => {
    updateSnapshot(snapshot);
    $('#preferencesStatus').textContent = 'Saved';
    setTimeout(() => { $('#preferencesStatus').textContent = ''; }, 1800);
    $('#preferencesDialog').close();
    showToast('Preferences saved.');
  }).catch((error) => {
    $('#preferencesStatus').textContent = error.message || 'Could not save';
    $('#preferencesStatus').style.color = 'var(--red)';
  });
}

function openPreferences() {
  const prefs = appState?.preferences || {};
  const remoteVoiceEnabled = appState?.features?.remoteVoiceServices === true;
  $('#themeChoice').value = prefs.theme || 'system';
  $('#sttProviderChoice').value = 'parakeet';
  updateSttProviderControls();
  $('#sttProviderChoice').value = remoteVoiceEnabled && prefs.sttProvider === 'whisper' ? 'whisper' : 'parakeet';
  $('#sttUrl').value = remoteVoiceEnabled ? prefs.sttUrl || '' : '';
  $('#ttsUrl').value = remoteVoiceEnabled ? prefs.ttsUrl || '' : '';
  $('#ttsVoice').value = prefs.ttsVoice || 'bf_lily';
  $('#ttsSpeed').value = String(prefs.ttsSpeed ?? 1);
  $('#audioInputDevice').value = prefs.audioInputDeviceId || '';
  $('#audioOutputDevice').value = prefs.audioOutputDeviceId || '';
  $('#appLanguage').value = prefs.appLanguage || 'en-GB';
  void refreshAudioDevices();
  updateSttProviderControls();
  $('#preferencesStatus').textContent = '';
  $('#preferencesStatus').style.color = '';
  if (!$('#preferencesDialog').open) $('#preferencesDialog').showModal();
}

function setupListeners() {
  document.addEventListener('click', (event) => {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor?.closest('.message-body')) return;
    event.preventDefault();
    void api.openExternal(anchor.href).catch((error) => showToast(error.message || 'Could not open link.'));
  });
  $('#addWorkspace').addEventListener('click', () => { void chooseWorkspace(); });
  $('#welcomeOpenProject').addEventListener('click', () => { void chooseWorkspace(); });
  $('#newSession').addEventListener('click', () => { void startNewSession(); });
  $('#welcomeNewSession').addEventListener('click', () => { void startNewSession(); });
  $('#refreshSessions').addEventListener('click', () => { void refreshNativeSessions(); });
  $('#restoreHiddenSessions').addEventListener('click', () => { void restoreRemovedSessions(); });
  $('#sessionSearch').addEventListener('input', renderSessionList);
  $('#preferencesOpen').addEventListener('click', openPreferences);
  $('#sessionRenameForm').addEventListener('submit', (event) => { void saveSessionRename(event); });
  $('#sessionRenameClose').addEventListener('click', () => $('#sessionRenameDialog').close());
  $('#sessionRenameCancel').addEventListener('click', () => $('#sessionRenameDialog').close());
  $('#sessionRenameDialog').addEventListener('close', () => {
    sessionBeingRenamed = null;
    $('#sessionRenameStatus').textContent = '';
    $('#sessionRenameStatus').style.color = '';
  });
  $('#sessionRenameDialog').addEventListener('click', (event) => { if (event.target === $('#sessionRenameDialog')) $('#sessionRenameDialog').close(); });
  $('#sidebarToggle').addEventListener('click', () => {
    document.body.classList.toggle('sidebar-collapsed');
    const hidden = document.body.classList.contains('sidebar-collapsed');
    $('#sidebarToggle').title = hidden ? 'Show sidebar' : 'Hide sidebar';
    $('#sidebarToggle').setAttribute('aria-label', hidden ? 'Show sidebar' : 'Hide sidebar');
  });
  $('#refreshAudioDevices').addEventListener('click', () => { void refreshAudioDevices({ requestMicrophonePermission: true, preserveSelections: true }); });
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if ($('#preferencesDialog').open) void refreshAudioDevices({ preserveSelections: true });
  });
  $('#sttProviderChoice').addEventListener('change', updateSttProviderControls);
  $('#preferencesForm').addEventListener('submit', (event) => { event.preventDefault(); savePreferences(); });
  $('#sessionSettingsForm').addEventListener('submit', (event) => { void applySessionSettings(event); });
  $('#sessionSettingsClose').addEventListener('click', () => $('#sessionSettingsDialog').close());
  $('#sessionSettingsCancel').addEventListener('click', () => $('#sessionSettingsDialog').close());
  $('#sessionSettingsDialog').addEventListener('click', (event) => { if (event.target === $('#sessionSettingsDialog')) $('#sessionSettingsDialog').close(); });
  $('#sessionModelChoice').addEventListener('change', () => updateDialogEffortOptions($('#sessionEffortChoice').value));
  $('#modelControl').addEventListener('click', () => { void openSessionSettings('model'); });
  $('#effortControl').addEventListener('click', () => { void openSessionSettings('effort'); });
  $('#preferencesDialog').addEventListener('click', (event) => { if (event.target === $('#preferencesDialog')) $('#preferencesDialog').close(); });
  $('#diagnosticsDialog').addEventListener('click', (event) => { if (event.target === $('#diagnosticsDialog')) $('#diagnosticsDialog').close(); });
  $('#attachImage').addEventListener('click', async () => {
    try {
      const opened = await api.openScreenshotTool();
      if (!opened) $('#attachImage').hidden = true;
    } catch (error) {
      showToast(`Could not open Windows Snipping Tool: ${error.message || error}`);
    }
  });
  $('#attachFiles').addEventListener('click', () => { void addContextFiles(); });
  $('#promptInput').addEventListener('input', () => {
    const input = $('#promptInput');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 190)}px`;
    updateComposerState();
    updateSlashSuggestions();
  });
  $('#promptInput').addEventListener('keydown', (event) => {
    if (slashSuggestions.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      slashSelection = (slashSelection + (event.key === 'ArrowDown' ? 1 : -1) + slashSuggestions.length) % slashSuggestions.length;
      renderSlashSuggestions();
      return;
    }
    if (slashSuggestions.length && event.key === 'Escape') { event.preventDefault(); slashSuggestions = []; renderSlashSuggestions(); return; }
    if (slashSuggestions.length && ['Tab', 'Enter'].includes(event.key) && !event.shiftKey) {
      event.preventDefault(); completeSlashCommand(slashSuggestions[slashSelection]); return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void sendPrompt(isWorking ? 'queue' : 'send'); }
  });
  $('#send').addEventListener('click', () => { void sendPrompt(isWorking ? 'queue' : 'send'); });
  $('#sendOptionsToggle').addEventListener('click', () => {
    const menu = $('#sendOptionsMenu');
    menu.hidden = !menu.hidden;
    $('#sendOptionsToggle').setAttribute('aria-expanded', String(!menu.hidden));
    if (!menu.hidden) $('#queuePromptOption').focus();
  });
  $('#queuePromptOption').addEventListener('click', () => {
    $('#sendOptionsMenu').hidden = true;
    $('#sendOptionsToggle').setAttribute('aria-expanded', 'false');
    void sendPrompt('queue');
  });
  $('#steerPromptOption').addEventListener('click', () => {
    $('#sendOptionsMenu').hidden = true;
    $('#sendOptionsToggle').setAttribute('aria-expanded', 'false');
    void sendPrompt('steer');
  });
  document.addEventListener('click', (event) => {
    if ($('#sendControl').contains(event.target)) return;
    $('#sendOptionsMenu').hidden = true;
    $('#sendOptionsToggle').setAttribute('aria-expanded', 'false');
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('#sendOptionsMenu').hidden) return;
    $('#sendOptionsMenu').hidden = true;
    $('#sendOptionsToggle').setAttribute('aria-expanded', 'false');
  });
  $('#cancel').addEventListener('click', async () => {
    const sessionId = activeSession?.id;
    try {
      await api.cancelSession(sessionId);
      if (activeSession?.id === sessionId) setStatus('working', 'Stopping');
    }
    catch (error) { showToast(error.message || error); }
  });
  $('#voiceInput').addEventListener('click', () => currentRecorder ? stopRecording() : void startRecording());
  $('#pushToTalk').addEventListener('change', () => showToast($('#pushToTalk').checked ? 'Hold Space to record.' : 'Push-to-talk is off.'));
  $('#errorDismiss').addEventListener('click', clearError);

  document.addEventListener('paste', (event) => {
    const inComposer = event.target === $('#promptInput');
    const inChat = $('#chatScroll').contains(event.target);
    if (!inComposer && !inChat) return;
    const files = Array.from(event.clipboardData?.items || []).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((item) => item?.type?.startsWith('image/'));
    if (files.length) { event.preventDefault(); void addImageFiles(files); }
  });
  const dropTarget = $('.main-pane');
  let dragDepth = 0;
  dropTarget.addEventListener('dragenter', (event) => {
    const hasImage = Array.from(event.dataTransfer?.items || []).some((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (!hasImage) return;
    event.preventDefault(); dragDepth += 1; $('#dropHint').hidden = false; dropTarget.classList.add('drag-over');
  });
  dropTarget.addEventListener('dragover', (event) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
  dropTarget.addEventListener('dragleave', (event) => {
    if (!dropTarget.contains(event.relatedTarget)) { dragDepth = 0; $('#dropHint').hidden = true; dropTarget.classList.remove('drag-over'); }
    else dragDepth = Math.max(0, dragDepth - 1);
  });
  dropTarget.addEventListener('drop', (event) => {
    event.preventDefault(); dragDepth = 0; $('#dropHint').hidden = true; dropTarget.classList.remove('drag-over');
    const files = Array.from(event.dataTransfer?.files || []).filter((item) => item.type.startsWith('image/'));
    if (files.length) void addImageFiles(files);
  });

  document.addEventListener('keydown', (event) => {
    if (event.code === 'Space' && $('#pushToTalk').checked && !event.repeat && !isEditableTarget(event.target) && !$('#preferencesDialog').open && !$('#permissionDialog').open) {
      event.preventDefault(); pttStarted = true; void startRecording();
    }
    if (event.key === 'Escape' && currentRecorder) stopRecording();
  });
  document.addEventListener('keyup', (event) => {
    if (event.code === 'Space' && pttStarted) { pttStarted = false; stopRecording(); }
  });
  window.addEventListener('blur', () => { if (pttStarted) { pttStarted = false; stopRecording(); } });

  $('#permissionForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (activeInteraction?.interactionType === 'elicitation') void answerInteraction({ action: 'accept', content: readElicitationValues($('#elicitationFields')) });
    else if (activeInteraction?.interactionType === 'permission') void answerInteraction({});
  });
  $('#permissionDialog').addEventListener('cancel', (event) => {
    if (!activeInteraction) return;
    event.preventDefault();
    void answerInteraction(activeInteraction.interactionType === 'elicitation' ? { action: 'cancel' } : {});
  });

  api.onEvent(handleEvent);
}

function isEditableTarget(target) {
  return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
}

async function initialize() {
  setupListeners();
  try {
    updateSnapshot(await api.getState());
    if (!appState.junieInstalled) setError('Junie CLI was not found when Junie Desktop started. Install it, then restart Junie Desktop.');
    if (activeWorkspace) await refreshNativeSessions();
    const savedSession = appState.sessions.find((session) => session.id === appState.activeSessionId);
    if (savedSession) await openSession(savedSession);
  } catch (error) {
    setError(error.message || error);
  }
}

void initialize();

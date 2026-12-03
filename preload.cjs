'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('junieDesk', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  chooseWorkspace: () => ipcRenderer.invoke('workspace:choose'),
  activateWorkspace: (workspace) => ipcRenderer.invoke('workspace:activate', workspace),
  removeWorkspace: (workspace) => ipcRenderer.invoke('workspace:remove', workspace),
  listNativeSessions: (workspace) => ipcRenderer.invoke('session:list-native', workspace),
  removeSession: (session) => ipcRenderer.invoke('session:remove', session),
  renameSession: (session) => ipcRenderer.invoke('session:rename', session),
  restoreHiddenSessions: (workspace) => ipcRenderer.invoke('session:restore-hidden', workspace),
  newSession: (workspace, title) => ipcRenderer.invoke('session:new', { workspace, title }),
  openSession: (session) => ipcRenderer.invoke('session:open', session),
  selectSession: (sessionId) => ipcRenderer.invoke('session:select', sessionId),
  configureSessionModel: (payload) => ipcRenderer.invoke('session:configure-model', payload),
  listModels: (workspace) => ipcRenderer.invoke('model:list', workspace),
  sendPrompt: (payload) => ipcRenderer.invoke('session:send', payload),
  setSessionConfigOption: (payload) => ipcRenderer.invoke('session:set-config-option', payload),
  chooseContextFiles: (sessionId) => ipcRenderer.invoke('context:choose-files', sessionId),
  cancelSession: (sessionId) => ipcRenderer.invoke('session:cancel', sessionId),
  respondPermission: (payload) => ipcRenderer.invoke('session:permission-response', payload),
  respondElicitation: (payload) => ipcRenderer.invoke('session:elicitation-response', payload),
  savePreferences: (preferences) => ipcRenderer.invoke('preferences:save', preferences),
  transcribe: (recording) => ipcRenderer.invoke('voice:transcribe', recording),
  speak: (payload) => ipcRenderer.invoke('voice:speak', payload),
  openPath: (path) => ipcRenderer.invoke('app:open-path', path),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  openImagePreview: (src, alt) => ipcRenderer.invoke('image:open-preview', { src, alt }),
  openScreenshotTool: () => ipcRenderer.invoke('screenshot:open-tool'),
  onEvent: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('junie:event', handler);
    return () => ipcRenderer.removeListener('junie:event', handler);
  },
});

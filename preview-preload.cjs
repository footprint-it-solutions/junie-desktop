'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('imagePreview', {
  onImage: (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('junie:image-preview', handler);
    return () => ipcRenderer.removeListener('junie:image-preview', handler);
  },
});

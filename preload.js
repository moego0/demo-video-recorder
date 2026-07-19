const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSources: () => ipcRenderer.invoke('get-sources'),
  setCaptureSource: (sourceId) => ipcRenderer.invoke('set-capture-source', sourceId),
  startCursorCapture: () => ipcRenderer.invoke('start-cursor-capture'),
  stopCursorCapture: () => ipcRenderer.invoke('stop-cursor-capture'),
  saveRecording: (videoBuffer, cursorTrack, clickTrack) => ipcRenderer.invoke('save-recording', videoBuffer, cursorTrack, clickTrack),
  openEditor: (videoPath, cursorPath, clickPath) => ipcRenderer.invoke('open-editor', videoPath, cursorPath, clickPath),
  exportVideo: (buffer, format, options) => ipcRenderer.invoke('export-video', buffer, format, options),
  exportGif: (buffer, options) => ipcRenderer.invoke('export-gif', buffer, options),
});
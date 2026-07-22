const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  getSources: () => ipcRenderer.invoke('get-sources'),
  // ffmpeg-based recording engine (captures screen without the OS cursor while
  // the real cursor stays visible on screen; the editor draws the styled one).
  startRecording: (sourceId) => ipcRenderer.invoke('start-recording', sourceId),
  pauseRecording: () => ipcRenderer.invoke('pause-recording'),
  resumeRecording: () => ipcRenderer.invoke('resume-recording'),
  stopRecording: () => ipcRenderer.invoke('stop-recording'),
  openEditor: (videoPath, cursorPath, clickPath) => ipcRenderer.invoke('open-editor', videoPath, cursorPath, clickPath),
  exportVideo: (buffer, format, options) => ipcRenderer.invoke('export-video', buffer, format, options),
  exportGif: (buffer, options) => ipcRenderer.invoke('export-gif', buffer, options),
  getGpuEncoder: () => ipcRenderer.invoke('get-gpu-encoder'),
  startExportStream: (options) => ipcRenderer.invoke('export-stream-start', options),
  pushExportFrame: (arrayBuffer) => ipcRenderer.invoke('export-stream-frame', arrayBuffer),
  finishExportStream: () => ipcRenderer.invoke('export-stream-finish'),
  cancelExportStream: () => ipcRenderer.invoke('export-stream-cancel'),
});
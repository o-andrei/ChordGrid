const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('chordgrid', {
  // Where a dropped file lives on disk ('' if it has no path, e.g. dragged from a browser).
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  history: {
    list: () => ipcRenderer.invoke('history-list'),
    add: (entry) => ipcRenderer.invoke('history-add', entry),
    load: (id) => ipcRenderer.invoke('history-load', id),
    update: (id, analysis) => ipcRenderer.invoke('history-update', { id, analysis }),
    rename: (id, name) => ipcRenderer.invoke('history-rename', { id, name }),
    remove: (id) => ipcRenderer.invoke('history-delete', id),
  },
  analyzeAudio: (pcm, sampleRate) => ipcRenderer.invoke('analyze-audio', { pcm, sampleRate }),
  analyzeMidi: (bytes) => ipcRenderer.invoke('analyze-midi', { bytes }),
  youtubeAudio: (url) => ipcRenderer.invoke('youtube-audio', { url }),
  cancelAnalysis: () => ipcRenderer.invoke('cancel-analysis'),
  separateStems: (channels, sampleRate, grid) => ipcRenderer.invoke('separate-stems', { channels, sampleRate, grid }),
  reanalyzeAudio: (pcm, sampleRate, grid) => ipcRenderer.invoke('reanalyze-audio', { pcm, sampleRate, grid }),
  cancelBass: () => ipcRenderer.invoke('cancel-bass'),
  onBassProgress: (fn) => {
    const h = (_e, msg) => fn(msg);
    ipcRenderer.on('bass-progress', h);
    return () => ipcRenderer.removeListener('bass-progress', h);
  },
  startDrag: (bytes, name, icon) => ipcRenderer.send('start-drag', { bytes, name, icon }),
  openFile: () => ipcRenderer.invoke('open-file'),
  saveFile: (bytes, defaultName, filters) => ipcRenderer.invoke('save-file', { bytes, defaultName, filters }),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  openPrivacySettings: (pane) => ipcRenderer.invoke('open-privacy-settings', pane),
  micAccess: () => ipcRenderer.invoke('mic-access'),
  onProgress: (fn) => {
    const h = (_e, msg) => fn(msg);
    ipcRenderer.on('analysis-progress', h);
    return () => ipcRenderer.removeListener('analysis-progress', h);
  },
});

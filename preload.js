const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chordgrid', {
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

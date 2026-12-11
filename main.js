// ChordGrid main process: window, file dialogs, the Python analysis bridge and
// system-audio capture.
const { app, BrowserWindow, ipcMain, dialog, session, desktopCapturer, shell, systemPreferences, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// System audio ("computer audio output") capture on macOS goes through
// ScreenCaptureKit / CoreAudio taps, which Chromium keeps behind these flags.
app.commandLine.appendSwitch(
  'enable-features',
  'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride,MacCatapLoopbackAudioForScreenShare'
);

// In a packaged app the engine is unpacked next to app.asar: nothing inside the
// archive can be executed.
const ENGINE = path.join(__dirname.replace(/app\.asar$/, 'app.asar.unpacked'), 'engine');
const PYTHON = process.env.CHORDGRID_PYTHON || path.join(ENGINE, '.venv', 'bin', 'python');
let win;
let tmpDir;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0f1115',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chordgrid-'));

  const ses = session.defaultSession;
  const allowed = new Set(['media', 'display-capture', 'speaker-selection', 'midi']);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  // getDisplayMedia() from the renderer lands here: hand back the main screen
  // plus loopback (system) audio. The renderer throws the video track away.
  ses.setDisplayMediaRequestHandler(
    (_request, callback) => {
      desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => callback(sources.length ? { video: sources[0], audio: 'loopback' } : {}))
        .catch(() => callback({}));
    },
    { useSystemPicker: false }
  );

  createWindow();
  if (process.env.CHORDGRID_DEVSCRIPT) {
    // Test automation hook, e.g. scripts/smoke.js. Never set in normal use.
    win.webContents.once('did-finish-load', () =>
      require(path.resolve(process.env.CHORDGRID_DEVSCRIPT))(win, { app, fs, path }));
  }
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  app.quit();
});

// ---------------------------------------------------------------- Python bridge

const jobs = { analysis: null, bass: null, youtube: null };

// kind: 'analysis' (progress shown in the overlay) or 'bass' (background stem separation)
function runEngine(args, kind = 'analysis') {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(PYTHON)) {
      reject(new Error(`Analysis engine not set up. Run "npm run setup" in ${__dirname}`));
      return;
    }
    const proc = spawn(PYTHON, [path.join(ENGINE, 'analyze.py'), ...args], { cwd: ENGINE });
    jobs[kind] = proc;
    let out = '';
    let errTail = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => {
      for (const line of String(d).split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.progress !== undefined) {
            win?.webContents.send(kind === 'bass' ? 'bass-progress' : 'analysis-progress', msg);
            continue;
          }
        } catch {}
        errTail = (errTail + line + '\n').slice(-4000);
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (jobs[kind] === proc) jobs[kind] = null;
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch {}
      if (code === 0 && parsed && !parsed.error) resolve(parsed);
      else if (code === null) reject(new Error('cancelled'));
      else reject(new Error(parsed?.error || errTail.trim().split('\n').pop() || `engine exited with ${code}`));
    });
  });
}

// channels: array of Float32Array-backed ArrayBuffers (1 or 2)
function writeWav16(file, channels, sampleRate) {
  const ch = channels.map((c) => new Float32Array(c));
  const nc = ch.length;
  const n = ch[0].length;
  const bytes = n * nc * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + bytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(nc, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * nc * 2, 28);
  buf.writeUInt16LE(nc * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bytes, 40);
  const pcm = new Int16Array(n * nc);
  for (let c = 0; c < nc; c++) {
    const d = ch[c];
    for (let i = 0; i < n; i++) {
      const v = d[i] < -1 ? -1 : d[i] > 1 ? 1 : d[i];
      pcm[i * nc + c] = Math.round(v * 32767);
    }
  }
  Buffer.from(pcm.buffer).copy(buf, 44);
  fs.writeFileSync(file, buf);
}

const toArrayBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

ipcMain.handle('analyze-audio', async (_e, { pcm, sampleRate }) => {
  const file = path.join(tmpDir, `in-${Date.now()}.wav`);
  writeWav16(file, [pcm], sampleRate);
  try { return await runEngine(['audio', file]); }
  finally { fs.rm(file, () => {}); }
});

// Chords, bass and key again on a given beat grid (the drum-corrected one). Runs as a
// background job, like the stems.
ipcMain.handle('reanalyze-audio', async (_e, { pcm, sampleRate, grid }) => {
  const stamp = Date.now();
  const file = path.join(tmpDir, `re-${stamp}.wav`);
  const gridFile = path.join(tmpDir, `grid-${stamp}.json`);
  writeWav16(file, [pcm], sampleRate);
  fs.writeFileSync(gridFile, JSON.stringify(grid));
  try { return await runEngine(['audio', file, gridFile], 'bass'); }
  finally { fs.rm(file, () => {}); fs.rm(gridFile, () => {}); }
});

// Bass, drums and "chords" (the harmony instruments) stems, plus the bass line and
// drum hits transcribed from them. Runs in the background after the main analysis.
const STEMS = ['bass', 'drums', 'chords'];
// grid: the current beat grid ({beats, beatsPerBar, firstDownbeat}); the engine checks
// it against the transcribed drums and reports a fix in result.gridCheck.
ipcMain.handle('separate-stems', async (_e, { channels, sampleRate, grid }) => {
  jobs.bass?.kill();
  const dir = fs.mkdtempSync(path.join(tmpDir, 'stems-'));
  const file = path.join(dir, 'mix.wav');
  writeWav16(file, channels, sampleRate);
  const args = ['stems', file, dir];
  if (grid) {
    fs.writeFileSync(path.join(dir, 'grid.json'), JSON.stringify(grid));
    args.push(path.join(dir, 'grid.json'));
  }
  try {
    const result = await runEngine(args, 'bass');
    const stems = {};
    for (const name of STEMS) {
      const f = path.join(dir, `${name}.wav`);
      if (fs.existsSync(f)) stems[name] = toArrayBuffer(fs.readFileSync(f));
    }
    return { ...result, stems };
  } finally {
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }
});

ipcMain.handle('analyze-midi', async (_e, { bytes }) => {
  const stamp = Date.now();
  const mid = path.join(tmpDir, `in-${stamp}.mid`);
  const wav = path.join(tmpDir, `render-${stamp}.wav`);
  const stemFile = (name) => wav.replace('.wav', `-${name}.wav`);
  fs.writeFileSync(mid, Buffer.from(bytes));
  try {
    const analysis = await runEngine(['midi', mid, wav]);
    const stems = {};
    for (const name of STEMS) {
      if (fs.existsSync(stemFile(name))) stems[name] = toArrayBuffer(fs.readFileSync(stemFile(name)));
    }
    return { analysis, audio: toArrayBuffer(fs.readFileSync(wav)), stems };
  } finally {
    for (const f of [mid, wav, ...STEMS.map(stemFile)]) fs.rm(f, () => {});
  }
});

// Drag a MIDI file out of the window (into a DAW, Finder…). The renderer builds
// the bytes; the file has to exist on disk before the OS drag starts.
ipcMain.on('start-drag', (e, { bytes, name, icon }) => {
  const safe = String(name || 'ChordGrid.mid').replace(/[\/:\x00-\x1f]/g, '-').slice(0, 120);
  // Kept after quitting: some DAWs reference the dropped file instead of copying it.
  const dir = path.join(app.getPath('userData'), 'Dragged MIDI');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safe.endsWith('.mid') ? safe : `${safe}.mid`);
  fs.writeFileSync(file, Buffer.from(bytes));
  let img = icon ? nativeImage.createFromDataURL(icon) : nativeImage.createEmpty();
  if (img.isEmpty()) img = nativeImage.createFromBuffer(Buffer.alloc(4 * 16 * 16, 200), { width: 16, height: 16 });
  e.sender.startDrag({ file, icon: img });
});

ipcMain.handle('cancel-analysis', () => { jobs.analysis?.kill(); jobs.youtube?.kill(); });

// ------------------------------------------------------------ YouTube (yt-dlp)

// yt-dlp needs a JavaScript runtime for YouTube's player challenges. A packaged
// app gets a bare PATH, so look in the usual places.
function findNode() {
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node',
                   '/opt/homebrew/bin/deno', '/usr/local/bin/deno']) {
    if (fs.existsSync(p)) return `${path.basename(p)}:${p}`;
  }
  return null;
}

ipcMain.handle('youtube-audio', (_e, { url }) => new Promise((resolve, reject) => {
  let u;
  try { u = new URL(String(url).trim()); } catch { reject(new Error('That doesn’t look like a link.')); return; }
  if (!/^https?:$/.test(u.protocol)) { reject(new Error('Only http(s) links work.')); return; }
  if (!fs.existsSync(PYTHON)) { reject(new Error(`Analysis engine not set up. Run "npm run setup" in ${__dirname}`)); return; }
  jobs.youtube?.kill();
  const dir = fs.mkdtempSync(path.join(tmpDir, 'yt-'));
  const runtime = findNode();
  const args = ['-m', 'yt_dlp', '--no-playlist', '--no-warnings', '--newline',
    '-f', 'bestaudio/best', '--max-filesize', '300M',
    '-o', path.join(dir, 'audio.%(ext)s'),
    '--progress-template', 'download:PROG %(progress._percent_str)s',
    '--print', 'before_dl:TITLE %(title)s',
    ...(runtime ? ['--js-runtimes', runtime] : []),
    '--', u.href];
  const send = (progress, stage) => win?.webContents.send('analysis-progress', { progress, stage });
  send(0.02, 'Fetching link…');
  const proc = spawn(PYTHON, args, { cwd: dir });
  jobs.youtube = proc;
  let title = 'YouTube audio';
  let errTail = '';
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (line.startsWith('TITLE ')) title = line.slice(6).trim() || title;
      const m = line.match(/^PROG\s+([\d.]+)%/);
      if (m) send(Math.max(0.02, Number(m[1]) / 100), `Downloading “${title}” ${Math.round(Number(m[1]))}%`);
    }
  });
  proc.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000); });
  proc.on('error', reject);
  proc.on('close', (code) => {
    if (jobs.youtube === proc) jobs.youtube = null;
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
    if (code === null) { cleanup(); reject(new Error('cancelled')); return; }
    const file = fs.readdirSync(dir).find((f) => f.startsWith('audio.') && !f.endsWith('.part'));
    if (code !== 0 || !file) {
      cleanup();
      const msg = errTail.split('\n').filter((l) => l.includes('ERROR')).pop() || errTail.trim().split('\n').pop();
      reject(new Error((msg || `download failed (${code})`).replace(/^ERROR:\s*/, '')));
      return;
    }
    const bytes = fs.readFileSync(path.join(dir, file));
    cleanup();
    resolve({ title, ext: path.extname(file).slice(1), bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  });
}));
ipcMain.handle('cancel-bass', () => { jobs.bass?.kill(); });

// ------------------------------------------------------------ session history
//
// One folder per analysed song in <userData>/History/<id>/:
//   meta.json      name, kind, date, key, tempo, where the audio is
//   analysis.json  the full analysis, so reopening skips the engine
//   audio.<ext>    only for recordings and YouTube links, which exist nowhere
//                  else. Files opened from disk are referenced by path, not copied.

const historyRoot = () => path.join(app.getPath('userData'), 'History');
function sessionDir(id) {
  if (!/^[\w-]{1,64}$/.test(String(id))) throw new Error('Bad session id');
  return path.join(historyRoot(), id);
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v));

ipcMain.handle('history-list', () => {
  const root = historyRoot();
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const id of fs.readdirSync(root)) {
    try {
      const meta = readJson(path.join(root, id, 'meta.json'));
      if (meta.sourcePath) meta.missing = !fs.existsSync(meta.sourcePath);
      out.push(meta);
    } catch {}                         // half-written or foreign folder: skip it
  }
  return out.sort((a, b) => b.created - a.created);
});

ipcMain.handle('history-add', (_e, { meta, analysis, audio, audioExt }) => {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = sessionDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const full = { ...meta, id, created: Date.now() };
  if (audio) {
    full.audioFile = `audio.${String(audioExt || 'bin').replace(/[^\w]/g, '').slice(0, 8) || 'bin'}`;
    fs.writeFileSync(path.join(dir, full.audioFile), Buffer.from(audio));
  }
  writeJson(path.join(dir, 'analysis.json'), analysis);
  writeJson(path.join(dir, 'meta.json'), full);   // last: its presence marks the session complete
  return full;
});

ipcMain.handle('history-load', (_e, id) => {
  const dir = sessionDir(id);
  const meta = readJson(path.join(dir, 'meta.json'));
  const analysis = readJson(path.join(dir, 'analysis.json'));
  const file = meta.audioFile ? path.join(dir, meta.audioFile) : meta.sourcePath;
  if (!file || !fs.existsSync(file)) {
    throw new Error(`The original file isn’t at ${meta.sourcePath || 'its old place'} any more. It may have been moved or deleted.`);
  }
  const data = fs.readFileSync(file);
  return { meta, analysis, bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
});

ipcMain.handle('history-update', (_e, { id, analysis }) => {
  const dir = sessionDir(id);
  if (fs.existsSync(dir)) writeJson(path.join(dir, 'analysis.json'), analysis);
});

ipcMain.handle('history-rename', (_e, { id, name }) => {
  const f = path.join(sessionDir(id), 'meta.json');
  const meta = readJson(f);
  meta.name = String(name).trim().slice(0, 200) || meta.name;
  writeJson(f, meta);
  return meta;
});

ipcMain.handle('history-delete', (_e, id) => {
  fs.rmSync(sessionDir(id), { recursive: true, force: true });
});

ipcMain.handle('open-file', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Audio or MIDI', extensions: ['mp3', 'wav', 'aif', 'aiff', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'mid', 'midi'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const p = r.filePaths[0];
  const data = fs.readFileSync(p);
  return { name: path.basename(p), path: p, bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
});

ipcMain.handle('save-file', async (_e, { bytes, defaultName, filters }) => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), defaultName),
    filters,
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, Buffer.from(bytes));
  return r.filePath;
});

ipcMain.handle('reveal', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('open-privacy-settings', (_e, pane = 'ScreenCapture') =>
  shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${pane === 'Microphone' ? 'Microphone' : 'ScreenCapture'}`));

// macOS asks for microphone access per app; a packaged ChordGrid is a new app
// to macOS, so ask explicitly before the first recording.
ipcMain.handle('mic-access', async () => {
  if (process.platform !== 'darwin') return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (status === 'denied' || status === 'restricted') return false;
  return systemPreferences.askForMediaAccess('microphone');
});

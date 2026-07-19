const { app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

// ffmpeg-static exports the path to a bundled ffmpeg binary.
let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
} catch (e) {
  console.warn('ffmpeg-static not installed yet; MP4/GIF export will be unavailable until npm install runs.');
}

// Run ffmpeg with the given args, resolving on exit code 0.
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg not available (run npm install)'));
    const proc = spawn(ffmpegPath, args);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('ffmpeg exited ' + code + ': ' + stderr.slice(-500)));
    });
  });
}

let mainWindow = null;
let cursorInterval = null;
let cursorData = [];
let clickData = [];
let captureStart = 0;

// Native global input hook (uiohook-napi) for capturing real mouse clicks
// during a recording. Prebuilt binaries ship for win32-x64 / darwin / linux,
// so it loads under Electron without a rebuild. Guarded so the app still runs
// if the module is unavailable.
let uIOhook = null;
let hookRunning = false;
try {
  uIOhook = require('uiohook-napi').uIOhook;
} catch (e) {
  console.warn('uiohook-napi unavailable; click capture disabled:', e.message);
}

function onHookMouseDown(e) {
  // e.button: 1 = left, 2 = right, 3 = middle (uiohook convention)
  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const scaleFactor = display.scaleFactor || 1;
  clickData.push({
    t: Date.now() - captureStart,
    x: Math.round(point.x * scaleFactor),
    y: Math.round(point.y * scaleFactor),
    button: e.button === 2 ? 'right' : e.button === 3 ? 'middle' : 'left',
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 720,
    height: 520,
    minWidth: 560,
    minHeight: 480,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'recorder.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// The source id the renderer wants to capture next. Set via 'set-capture-source'
// right before the renderer calls getDisplayMedia, so the request handler can
// grant that exact screen/window instead of showing a system picker.
let pendingCaptureSourceId = null;

app.whenReady().then(() => {
  createWindow();

  // Route getDisplayMedia requests to the pre-selected source and, crucially,
  // omit the OS cursor from the captured video. We draw our own synthetic
  // cursor in the editor, so the real cursor (including its I-beam / resize
  // shape changes) must never be baked into the recording.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types: ['screen', 'window'] }).then((sources) => {
      const chosen = sources.find((s) => s.id === pendingCaptureSourceId) || sources[0];
      callback({ video: chosen });
    }).catch(() => callback({}));
  }, { useSystemPicker: false });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

ipcMain.handle('set-capture-source', (event, sourceId) => {
  pendingCaptureSourceId = sourceId || null;
  return true;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('get-sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
  });
  return sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }));
});

// Native cursor tracking via Electron's screen module. Samples the global
// cursor position every 16ms and records raw screen pixels plus display scale.
ipcMain.handle('start-cursor-capture', async () => {
  cursorData = [];
  clickData = [];
  captureStart = Date.now();
  if (cursorInterval) clearInterval(cursorInterval);
  cursorInterval = setInterval(() => {
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const scaleFactor = display.scaleFactor || 1;
    cursorData.push({
      t: Date.now() - captureStart,
      x: Math.round(point.x * scaleFactor),
      y: Math.round(point.y * scaleFactor),
    });
  }, 16);

  // start global click capture
  if (uIOhook && !hookRunning) {
    try {
      uIOhook.on('mousedown', onHookMouseDown);
      uIOhook.start();
      hookRunning = true;
    } catch (e) {
      console.warn('Failed to start input hook:', e.message);
    }
  }
  return true;
});

ipcMain.handle('stop-cursor-capture', async () => {
  if (cursorInterval) {
    clearInterval(cursorInterval);
    cursorInterval = null;
  }
  if (uIOhook && hookRunning) {
    try {
      uIOhook.stop();
      uIOhook.removeListener('mousedown', onHookMouseDown);
    } catch (e) {
      console.warn('Failed to stop input hook:', e.message);
    }
    hookRunning = false;
  }
  return { cursor: cursorData, clicks: clickData };
});

ipcMain.handle('save-recording', async (event, videoBuffer, cursorTrack, clickTrack) => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const recordingsDir = path.join(__dirname, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });

  const videoPath = path.join(recordingsDir, `recording-${timestamp}.webm`);
  const cursorPath = path.join(recordingsDir, `cursor-${timestamp}.json`);
  const clickPath = path.join(recordingsDir, `clicks-${timestamp}.json`);

  fs.writeFileSync(videoPath, Buffer.from(videoBuffer));
  fs.writeFileSync(cursorPath, JSON.stringify(cursorTrack || []));
  fs.writeFileSync(clickPath, JSON.stringify(clickTrack || []));

  return { videoPath, cursorPath, clickPath };
});

ipcMain.handle('open-editor', async (event, videoPath, cursorPath, clickPath) => {
  const editorPath = path.join(__dirname, 'src', 'editor.html');
  if (!fs.existsSync(editorPath)) {
    console.warn('Editor not found at', editorPath);
    return false;
  }
  const editorWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  editorWindow.loadFile(editorPath, {
    query: { video: videoPath, cursor: cursorPath, clicks: clickPath || '' },
  });
  return true;
});

// Export a composited WebM buffer to the chosen format.
// WebM: written straight to disk. MP4: transcoded via ffmpeg (H.264 + faststart).
ipcMain.handle('export-video', async (event, buffer, format, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ext = format === 'mp4' ? 'mp4' : 'webm';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export video',
    defaultPath: path.join(app.getPath('videos'), 'mouse-studio-export.' + ext),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (canceled || !filePath) throw new Error('Export cancelled');

  if (format === 'webm') {
    fs.writeFileSync(filePath, Buffer.from(buffer));
    return filePath;
  }

  // MP4: dump the webm to a temp file, transcode to H.264.
  const tmp = path.join(os.tmpdir(), 'mouse-studio-' + Date.now() + '.webm');
  fs.writeFileSync(tmp, Buffer.from(buffer));
  try {
    const crf = options && options.quality === 'medium' ? '23' : '18';
    await runFfmpeg([
      '-y', '-i', tmp,
      '-c:v', 'libx264', '-preset', 'slow', '-crf', crf,
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      filePath,
    ]);
    return filePath;
  } finally {
    fs.existsSync(tmp) && fs.unlinkSync(tmp);
  }
});

// Export a WebM buffer to a high-quality GIF using a two-pass palette.
ipcMain.handle('export-gif', async (event, buffer, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export GIF',
    defaultPath: path.join(app.getPath('videos'), 'mouse-studio-export.gif'),
    filters: [{ name: 'GIF', extensions: ['gif'] }],
  });
  if (canceled || !filePath) throw new Error('Export cancelled');

  const fps = (options && options.fps) || 12;
  const width = options && options.quality === 'medium' ? 640 : 960;
  const tmp = path.join(os.tmpdir(), 'mouse-studio-' + Date.now() + '.webm');
  const palette = path.join(os.tmpdir(), 'mouse-studio-pal-' + Date.now() + '.png');
  fs.writeFileSync(tmp, Buffer.from(buffer));
  try {
    const fltBase = 'fps=' + fps + ',scale=' + width + ':-1:flags=lanczos';
    // pass 1: generate an optimized palette
    await runFfmpeg(['-y', '-i', tmp, '-vf', fltBase + ',palettegen=stats_mode=diff', palette]);
    // pass 2: render the GIF using the palette
    await runFfmpeg([
      '-y', '-i', tmp, '-i', palette,
      '-lavfi', fltBase + ' [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3',
      filePath,
    ]);
    return filePath;
  } finally {
    fs.existsSync(tmp) && fs.unlinkSync(tmp);
    fs.existsSync(palette) && fs.unlinkSync(palette);
  }
});

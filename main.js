const { app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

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

// ---------------------------------------------------------------------------
// ffmpeg screen-recording engine.
//
// We capture the screen with ffmpeg's gdigrab using `-draw_mouse 0`, which
// records the screen WITHOUT painting the OS cursor into the frames while the
// user's real cursor stays fully visible on their monitor. The editor then
// draws its own styled cursor from the sampled positions below. This is what
// fixes the "two cursors" bug — the browser getDisplayMedia pipeline could not
// omit the cursor on Windows, but gdigrab can.
//
// Pause/Resume is implemented as separate ffmpeg segments: each active stretch
// writes one .mp4, and Stop concatenates them (concat demuxer, stream copy)
// into a single gap-free video. Cursor/click timestamps use accumulated ACTIVE
// time so they stay aligned with the concatenated result.
// ---------------------------------------------------------------------------
const rec = {
  dir: null,          // temp dir holding this recording's segments
  segments: [],       // finished segment file paths, in order
  proc: null,         // currently running ffmpeg child (null while paused/stopped)
  pendingSeg: null,   // path the current proc is writing
  inputArgs: [],      // ffmpeg -f gdigrab input args for the chosen source
  region: null,       // {x,y} physical-pixel origin to offset cursor coords (screen capture); null for window
  activeMs: 0,        // accumulated active recording time before the current segment
  segStart: 0,        // Date.now() when the current segment started
  active: false,      // true between start-recording and stop-recording
  paused: false,
};

// Active (unpaused) elapsed ms — the timeline the concatenated video uses.
function activeElapsed() {
  return rec.activeMs + (rec.proc && !rec.paused ? Date.now() - rec.segStart : 0);
}

// Map an absolute cursor point (DIP) to captured-video pixel space: scale to
// physical pixels, then subtract the capture region origin so the styled cursor
// lines up with the recorded frames (for screen capture; window capture keeps
// absolute coords, matching the prior behavior).
function mapPoint(point, scaleFactor) {
  let x = Math.round(point.x * scaleFactor);
  let y = Math.round(point.y * scaleFactor);
  if (rec.region) { x -= rec.region.x; y -= rec.region.y; }
  return { x, y };
}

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
  if (rec.paused || !rec.active) return;
  // e.button: 1 = left, 2 = right, 3 = middle (uiohook convention)
  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const scaleFactor = display.scaleFactor || 1;
  const p = mapPoint(point, scaleFactor);
  clickData.push({
    t: activeElapsed(),
    x: p.x,
    y: p.y,
    button: e.button === 2 ? 'right' : e.button === 3 ? 'middle' : 'left',
  });
}

// Build ffmpeg gdigrab input args + cursor-offset region for a capture source.
function buildCaptureTarget(src) {
  if (src.id.startsWith('window:')) {
    // Window capture: match by exact title. Fragile on Windows (overlaps show
    // through, breaks if minimized), but keeps the window option working.
    return { inputArgs: ['-i', 'title=' + src.name], region: null };
  }
  // Screen capture: map the chosen display to its physical-pixel rectangle and
  // grab that region of the desktop. Handles multi-monitor via offset.
  const displays = screen.getAllDisplays();
  const disp = displays.find((d) => String(d.id) === String(src.display_id)) || screen.getPrimaryDisplay();
  const sf = disp.scaleFactor || 1;
  const even = (n) => { n = Math.round(n); return n % 2 === 0 ? n : n - 1; };
  const x = Math.round(disp.bounds.x * sf);
  const y = Math.round(disp.bounds.y * sf);
  const w = even(disp.bounds.width * sf);   // even dims required by yuv420p/libx264
  const h = even(disp.bounds.height * sf);
  return {
    inputArgs: ['-offset_x', String(x), '-offset_y', String(y), '-video_size', `${w}x${h}`, '-i', 'desktop'],
    region: { x, y },
  };
}

// Spawn an ffmpeg segment that captures until it receives 'q' on stdin.
function startSegment() {
  if (!ffmpegPath) throw new Error('ffmpeg not available (run npm install)');
  const segPath = path.join(rec.dir, `seg-${rec.segments.length}.mp4`);
  const args = [
    '-f', 'gdigrab', '-draw_mouse', '0', '-framerate', '30',
    ...rec.inputArgs,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-y', segPath,
  ];
  rec.proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  rec.proc.stderr.on('data', () => {}); // drain so the pipe never blocks
  rec.proc.on('error', (err) => console.error('ffmpeg segment error:', err.message));
  rec.pendingSeg = segPath;
  rec.segStart = Date.now();
}

// Gracefully stop the current segment (valid MP4 moov atom via 'q'), record its
// duration and file path. Resolves once ffmpeg has exited.
function stopSegment() {
  return new Promise((resolve) => {
    const proc = rec.proc;
    const seg = rec.pendingSeg;
    if (!proc) return resolve();
    rec.proc = null;
    rec.pendingSeg = null;
    let done = false;
    const finalize = () => {
      if (done) return;
      done = true;
      rec.activeMs += Date.now() - rec.segStart;
      if (seg && fs.existsSync(seg)) rec.segments.push(seg);
      resolve();
    };
    proc.on('close', finalize);
    // Fallback if 'q' isn't consumed within a couple seconds.
    const killTimer = setTimeout(() => { try { proc.kill(); } catch (_) {} }, 2500);
    proc.on('close', () => clearTimeout(killTimer));
    try {
      proc.stdin.write('q');
      proc.stdin.end();
    } catch (_) {
      try { proc.kill(); } catch (__) {}
    }
  });
}

// Concatenate all recorded segments into one gap-free MP4 (stream copy — all
// segments share identical codec/params).
async function concatSegments(finalPath) {
  if (rec.segments.length === 0) throw new Error('no segments recorded');
  if (rec.segments.length === 1) {
    fs.copyFileSync(rec.segments[0], finalPath);
    return;
  }
  const listFile = path.join(rec.dir, 'list.txt');
  const lines = rec.segments.map((s) => `file '${s.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listFile, lines.join('\n'));
  await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-y', finalPath]);
}

// Kill any live segment without waiting (app teardown).
function killRecording() {
  if (rec.proc) {
    try { rec.proc.kill(); } catch (_) {}
    rec.proc = null;
  }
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

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Kill any live ffmpeg segment on the way out so we don't orphan a process.
app.on('before-quit', killRecording);

ipcMain.handle('get-sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
  });
  // display_id lets us map a screen source to its physical-pixel rectangle.
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    display_id: s.display_id,
    thumbnail: s.thumbnail.toDataURL(),
  }));
});

// Begin sampling the cursor position (16ms) and capturing clicks, in the same
// captured-video coordinate space as the ffmpeg frames.
function startTracking() {
  cursorData = [];
  clickData = [];
  if (cursorInterval) clearInterval(cursorInterval);
  cursorInterval = setInterval(() => {
    if (rec.paused || !rec.active) return;
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    const scaleFactor = display.scaleFactor || 1;
    const p = mapPoint(point, scaleFactor);
    cursorData.push({ t: activeElapsed(), x: p.x, y: p.y });
  }, 16);

  if (uIOhook && !hookRunning) {
    try {
      uIOhook.on('mousedown', onHookMouseDown);
      uIOhook.start();
      hookRunning = true;
    } catch (e) {
      console.warn('Failed to start input hook:', e.message);
    }
  }
}

function stopTracking() {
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
}

// Start a recording of the chosen source. Spawns the first ffmpeg segment and
// starts cursor/click tracking.
ipcMain.handle('start-recording', async (event, sourceId) => {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
  const src = sources.find((s) => s.id === sourceId) || sources[0];
  if (!src) throw new Error('capture source not found');

  const target = buildCaptureTarget(src);
  rec.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouse-studio-rec-'));
  rec.segments = [];
  rec.inputArgs = target.inputArgs;
  rec.region = target.region;
  rec.activeMs = 0;
  rec.active = true;
  rec.paused = false;

  startTracking();
  startSegment();
  return true;
});

ipcMain.handle('pause-recording', async () => {
  if (!rec.active || rec.paused) return true;
  rec.paused = true;         // freezes activeElapsed() and tracking
  await stopSegment();       // closes the current .mp4 cleanly
  return true;
});

ipcMain.handle('resume-recording', async () => {
  if (!rec.active || !rec.paused) return true;
  rec.paused = false;
  startSegment();            // begins a new .mp4; concatenated on stop
  return true;
});

// Stop recording: close the current segment, concat all segments into the final
// video, write cursor/click tracks, and return the paths.
ipcMain.handle('stop-recording', async () => {
  rec.active = false;
  if (!rec.paused) await stopSegment();
  rec.paused = false;
  stopTracking();

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const recordingsDir = path.join(__dirname, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const videoPath = path.join(recordingsDir, `recording-${timestamp}.mp4`);
  const cursorPath = path.join(recordingsDir, `cursor-${timestamp}.json`);
  const clickPath = path.join(recordingsDir, `clicks-${timestamp}.json`);

  await concatSegments(videoPath);
  fs.writeFileSync(cursorPath, JSON.stringify(cursorData || []));
  fs.writeFileSync(clickPath, JSON.stringify(clickData || []));

  // Clean up the temp segment dir.
  try {
    for (const f of fs.readdirSync(rec.dir)) fs.unlinkSync(path.join(rec.dir, f));
    fs.rmdirSync(rec.dir);
  } catch (_) { /* best effort */ }
  rec.dir = null;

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

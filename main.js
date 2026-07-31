const { app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog, session, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

// ffmpeg-static exports the path to a bundled ffmpeg binary.
let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
  // In a packaged build (asar: true) the binary is shipped unpacked, but the
  // path ffmpeg-static reports still points INSIDE app.asar — which can't run
  // an executable. Rewrite it to the unpacked copy. asarUnpack in package.json
  // guarantees the file exists at app.asar.unpacked/…. Harmless in dev (the
  // path contains no 'app.asar', so replace() is a no-op).
  if (ffmpegPath && ffmpegPath.includes('app.asar')) {
    ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
  }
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

// Where recordings and webcam media are written. In dev this is ./recordings
// next to the source; in a PACKAGED app __dirname is inside the read-only
// app.asar, so writing there throws (EROFS/EACCES). Use a writable user
// directory in that case: <userData>/recordings (e.g.
// %APPDATA%/Mouse Studio/recordings on Windows). Resolved lazily because
// app.getPath() is only valid after 'ready'.
function getRecordingsDir() {
  const base = app.isPackaged ? app.getPath('userData') : __dirname;
  const dir = path.join(base, 'recordings');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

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
  drainProc: null,    // ffmpeg child process currently draining after 'q' sent
  pendingSeg: null,   // path the current proc is writing
  format: null,       // ffmpeg input device: gdigrab (win) / x11grab (linux) / avfoundation (mac)
  cursorArgs: [],     // per-format flag(s) that omit the OS cursor from the frames
  inputArgs: [],      // ffmpeg input args for the chosen source (after the cursor flags)
  region: null,       // {x,y} physical-pixel origin to offset cursor coords (screen capture); null for window
  activeMs: 0,        // accumulated active recording time before the current segment
  segStart: 0,        // Date.now() when the current segment started
  active: false,      // true between start-recording and stop-recording
  paused: false,
  // True from a segment's ffmpeg spawn until its 'close'. This spans the drain
  // after 'q' is sent (ffmpeg keeps capturing frames until it exits), so it —
  // not rec.active or rec.proc — is what gates cursor/click sampling and the
  // activeElapsed clock. Using it keeps the final frames' cursor/clicks captured
  // and correctly timestamped instead of cutting off the moment stop is pressed.
  capturing: false,
};

// Active (unpaused) elapsed ms — the timeline the concatenated video uses.
// Anchored on rec.capturing (not rec.proc, which stopSegment nulls immediately)
// so timestamps stay correct through the ffmpeg drain window.
function activeElapsed() {
  return rec.activeMs + (rec.capturing && !rec.paused ? Date.now() - rec.segStart : 0);
}

// Map an absolute cursor point (DIP) to captured-video pixel space: scale to
// physical pixels, then subtract the capture region origin so the styled cursor
// lines up with the recorded frames. Both screen and window capture set a
// region (window capture uses the window's fixed visible rect), so the editor
// can normalize these coords against the captured video's dimensions.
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
  if (rec.paused || !rec.capturing) return;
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

// Resolve the display an Electron source id refers to (falls back to primary).
function displayForSource(src) {
  const displays = screen.getAllDisplays();
  return displays.find((d) => String(d.id) === String(src.display_id)) || screen.getPrimaryDisplay();
}

// macOS: avfoundation addresses screens by a numeric device index that includes
// cameras/mics first, so it can't be derived from Electron's display id — we
// have to ask ffmpeg to enumerate its devices and parse the "Capture screen N"
// lines. Returns an ordered list of avfoundation indices, one per screen.
function listMacScreenIndices() {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve([]);
    // -list_devices prints to stderr and exits non-zero (no real input); that's
    // expected, so we parse stderr regardless of exit code.
    const proc = spawn(ffmpegPath, ['-f', 'avfoundation', '-list_devices', 'true', '-i', '']);
    let out = '';
    proc.stderr.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => resolve([]));
    proc.on('close', () => {
      const idx = [];
      for (const line of out.split('\n')) {
        // e.g. "[AVFoundation indev @ 0x..] [1] Capture screen 0"
        const m = line.match(/\[(\d+)\]\s+Capture screen/i);
        if (m) idx.push(Number(m[1]));
      }
      resolve(idx);
    });
  });
}

// Windows: resolve a window source's VISIBLE screen rectangle in physical
// pixels. Electron window source ids are "window:<HWND>:0", so we parse the
// HWND and query DWM's extended-frame bounds (DwmGetWindowAttribute /
// DWMWA_EXTENDED_FRAME_BOUNDS). We use that rather than GetWindowRect because
// GetWindowRect includes the invisible ~8px drop-shadow border, which would
// misalign the capture. Returns {x,y,w,h} or null on failure.
function getWindowRect(sourceId) {
  return new Promise((resolve) => {
    const m = /^window:(\d+):/.exec(sourceId);
    if (!m) return resolve(null);
    const hwnd = m[1];
    const script = `
$sig = @'
using System;
using System.Runtime.InteropServices;
public class WinRect {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT r, int size);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
}
'@
Add-Type -TypeDefinition $sig
$h = [IntPtr]${hwnd}
$r = New-Object WinRect+RECT
# 9 = DWMWA_EXTENDED_FRAME_BOUNDS
$ok = [WinRect]::DwmGetWindowAttribute($h, 9, [ref]$r, [System.Runtime.InteropServices.Marshal]::SizeOf($r))
if ($ok -ne 0) { [WinRect]::GetWindowRect($h, [ref]$r) | Out-Null }
Write-Output ("{0} {1} {2} {3}" -f $r.L, $r.T, $r.R, $r.B)
`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ], { windowsHide: true });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const p = out.trim().split(/\s+/).map(Number);
      if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return resolve(null);
      const [l, t, r, b] = p;
      const w = r - l, h = b - t;
      if (w <= 0 || h <= 0) return resolve(null);
      resolve({ x: l, y: t, w, h });
    });
  });
}

// Build the ffmpeg capture spec for a source, per platform. Returns:
//   format     — the ffmpeg input device (-f)
//   cursorArgs — flag(s) that omit the OS cursor from the frames
//   inputArgs  — the rest of the input spec (region/size + -i)
//   region     — {x,y} physical-pixel origin to subtract from cursor coords, or null
// Windows (gdigrab) is the verified path; macOS (avfoundation) and Linux
// (x11grab) follow ffmpeg's documented conventions.
async function buildCaptureTarget(src) {
  const even = (n) => { n = Math.round(n); return n % 2 === 0 ? n : n - 1; };
  const isWindow = src.id.startsWith('window:');

  // Safety net: window capture is Windows-only (see get-sources). On other
  // platforms a window source would fall through to whole-display capture and
  // silently record the wrong surface, so refuse it explicitly instead. The UI
  // shouldn't offer window sources here, but a stale id must not slip through.
  if (isWindow && process.platform !== 'win32') {
    throw new Error('Window capture is not supported on this platform yet — please select a screen.');
  }

  // -------- Windows: gdigrab --------
  if (process.platform === 'win32') {
    if (isWindow) {
      // Window capture: grab the window's FIXED visible screen rectangle (via
      // DWM bounds) rather than `title=<name>`. This is essential for cursor
      // alignment — it gives us a region origin so cursor/click coords map into
      // the window-sized video's pixel space (title= capture has no origin, so
      // the editor would normalize absolute screen coords against the smaller
      // window video and misplace the cursor/zoom). Capturing a fixed rect also
      // avoids the title= quirks (following the window as it moves). Overlaps
      // still show through — that's inherent to desktop-region grabbing.
      const rect = await getWindowRect(src.id);
      if (rect) {
        const w = even(rect.w), h = even(rect.h);
        return {
          format: 'gdigrab',
          cursorArgs: ['-draw_mouse', '0'],
          inputArgs: ['-offset_x', String(rect.x), '-offset_y', String(rect.y), '-video_size', `${w}x${h}`, '-i', 'desktop'],
          region: { x: rect.x, y: rect.y },
        };
      }
      // Fallback: if the window rect couldn't be resolved, fall back to title=
      // capture. Cursor alignment will be off, but recording still works.
      console.warn('Could not resolve window rect; falling back to title= capture (cursor may be misaligned).');
      return { format: 'gdigrab', cursorArgs: ['-draw_mouse', '0'], inputArgs: ['-i', 'title=' + src.name], region: null };
    }
    const disp = displayForSource(src);
    const sf = disp.scaleFactor || 1;
    const x = Math.round(disp.bounds.x * sf);
    const y = Math.round(disp.bounds.y * sf);
    const w = even(disp.bounds.width * sf);   // even dims required by yuv420p/libx264
    const h = even(disp.bounds.height * sf);
    return {
      format: 'gdigrab',
      cursorArgs: ['-draw_mouse', '0'],
      inputArgs: ['-offset_x', String(x), '-offset_y', String(y), '-video_size', `${w}x${h}`, '-i', 'desktop'],
      region: { x, y },
    };
  }

  // -------- macOS: avfoundation --------
  // Screen capture only (window sources are refused above). avfoundation
  // captures a whole screen device; `-capture_cursor 0` omits the OS cursor so
  // the editor draws the styled one.
  if (process.platform === 'darwin') {
    const disp = displayForSource(src);
    const sf = disp.scaleFactor || 1;
    const x = Math.round(disp.bounds.x * sf);
    const y = Math.round(disp.bounds.y * sf);
    const screens = await listMacScreenIndices();
    // Map the chosen display to an avfoundation screen index by ordering
    // displays left-to-right/top-to-bottom (best-effort — avfoundation does not
    // expose which index maps to which display).
    const ordered = screen.getAllDisplays().slice().sort((a, b) => (a.bounds.x - b.bounds.x) || (a.bounds.y - b.bounds.y));
    const ord = Math.max(0, ordered.findIndex((d) => d.id === disp.id));
    const deviceIndex = screens.length ? (screens[ord] != null ? screens[ord] : screens[0]) : 0;
    return {
      format: 'avfoundation',
      cursorArgs: ['-capture_cursor', '0'],
      inputArgs: ['-i', `${deviceIndex}:none`],
      region: { x, y },
    };
  }

  // -------- Linux: x11grab --------
  // Symmetric to gdigrab: grab a region of the X display at an offset.
  const disp = displayForSource(src);
  const sf = disp.scaleFactor || 1;
  const x = Math.round(disp.bounds.x * sf);
  const y = Math.round(disp.bounds.y * sf);
  const w = even(disp.bounds.width * sf);
  const h = even(disp.bounds.height * sf);
  const xdisplay = process.env.DISPLAY || ':0.0';
  return {
    format: 'x11grab',
    cursorArgs: ['-draw_mouse', '0'],
    inputArgs: ['-video_size', `${w}x${h}`, '-i', `${xdisplay}+${x},${y}`],
    region: { x, y },
  };
}

// Spawn an ffmpeg segment that captures until it receives 'q' on stdin.
function startSegment() {
  if (!ffmpegPath) throw new Error('ffmpeg not available (run npm install)');
  const segPath = path.join(rec.dir, `seg-${rec.segments.length}.mp4`);
  // Cursor-omit flags must precede -i (they're input options). Format and flags
  // are resolved per-platform in buildCaptureTarget (gdigrab/x11grab/avfoundation).
  const args = [
    '-f', rec.format, ...rec.cursorArgs, '-framerate', '30',
    ...rec.inputArgs,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-y', segPath,
  ];
  rec.proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  rec.proc.stderr.on('data', () => {}); // drain so the pipe never blocks
  rec.proc.on('error', (err) => console.error('ffmpeg segment error:', err.message));
  rec.pendingSeg = segPath;
  rec.segStart = Date.now();
  // ffmpeg is now capturing frames; sampling stays on until this segment's
  // 'close' (set false in stopSegment's finalize), covering the drain window.
  rec.capturing = true;
}

// Gracefully stop the current segment (valid MP4 moov atom via 'q'), record its
// duration and file path. Resolves once ffmpeg has exited.
function stopSegment() {
  return new Promise((resolve) => {
    const proc = rec.proc;
    const seg = rec.pendingSeg;
    if (!proc) return resolve();
    rec.proc = null;
    rec.drainProc = proc;
    rec.pendingSeg = null;
    let done = false;
    const finalize = () => {
      if (done) return;
      done = true;
      if (rec.drainProc === proc) rec.drainProc = null;
      // Fold this segment's elapsed into activeMs, THEN stop counting it as
      // live. Order matters: activeElapsed() reads rec.capturing, so flipping it
      // before the add would drop the final segment's duration.
      rec.activeMs += Date.now() - rec.segStart;
      rec.capturing = false;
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

// Kill any live or draining segment without waiting (app teardown).
function killRecording() {
  if (rec.proc) {
    try { rec.proc.kill(); } catch (_) {}
    rec.proc = null;
  }
  if (rec.drainProc) {
    try { rec.drainProc.kill(); } catch (_) {}
    rec.drainProc = null;
  }
}

// Remove the temp segment dir and its contents (best effort).
function removeTempDir() {
  if (!rec.dir) return;
  try {
    for (const f of fs.readdirSync(rec.dir)) fs.unlinkSync(path.join(rec.dir, f));
    fs.rmdirSync(rec.dir);
  } catch (_) { /* best effort */ }
  rec.dir = null;
}

// Tear down ALL recording resources and reset to an inactive state: cursor
// interval, uiohook listener, any live ffmpeg segment, and the temp dir. Safe
// to call on a partially-started recording and safe to call more than once
// (every step is idempotent), so both the start-error path and the stop path
// can converge here without leaking background work.
function cleanupRecording() {
  stopTracking();
  killRecording();
  removeTempDir();
  rec.segments = [];
  rec.pendingSeg = null;
  rec.active = false;
  rec.paused = false;
  rec.capturing = false;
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
  // Grant camera/mic to the renderer's getUserMedia (webcam PiP + optional mic
  // narration). Scoped to 'media' only — every other permission is denied.
  // Registered before createWindow() so it's live before the recorder loads.
  // setPermissionRequestHandler drives getUserMedia; setPermissionCheckHandler
  // backs navigator.permissions.query and Chromium's internal checks.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'media');
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media');

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Tear down any in-progress recording on the way out (kills the ffmpeg segment,
// stops tracking, removes the temp dir) so we don't orphan a process or leak a
// temp directory when the app quits mid-recording.
app.on('before-quit', cleanupRecording);

ipcMain.handle('get-sources', async () => {
  // Window capture is only correctly supported on Windows (we grab the window's
  // fixed screen rect via DWM bounds). On macOS/Linux avfoundation/x11grab
  // capture whole displays, so a window source would silently record its whole
  // monitor (and possibly the wrong one). Rather than offer something we can't
  // honor, only expose screen sources on those platforms.
  const types = process.platform === 'win32' ? ['screen', 'window'] : ['screen'];
  const sources = await desktopCapturer.getSources({
    types,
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
    if (rec.paused || !rec.capturing) return;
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
// starts cursor/click tracking. If any startup step throws, all resources
// acquired so far are torn down so nothing keeps running in the background.
ipcMain.handle('start-recording', async (event, sourceId) => {
  const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
  const src = sources.find((s) => s.id === sourceId) || sources[0];
  if (!src) throw new Error('capture source not found');

  try {
    const target = await buildCaptureTarget(src);
    rec.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mouse-studio-rec-'));
    rec.segments = [];
    rec.format = target.format;
    rec.cursorArgs = target.cursorArgs;
    rec.inputArgs = target.inputArgs;
    rec.region = target.region;
    rec.activeMs = 0;
    rec.active = true;
    rec.paused = false;

    startTracking();
    startSegment();
    return true;
  } catch (err) {
    // Partial startup (temp dir, tracking, or a spawned segment) must not leak.
    cleanupRecording();
    throw err;
  }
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
// video, write cursor/click tracks, and return the paths. Whether this succeeds
// or throws, all background resources (tracking, ffmpeg, temp dir) are torn down
// in the finally via cleanupRecording() so nothing leaks on the error path.
ipcMain.handle('stop-recording', async () => {
  // Close the current segment FIRST, while tracking is still live. ffmpeg keeps
  // capturing frames until it processes 'q' and exits, so the cursor interval
  // and click hook must stay active across that drain — sampling is gated on
  // rec.capturing, which stopSegment() flips off only when ffmpeg emits 'close'.
  // This is why we do NOT clear rec.active or stopTracking() up front: doing so
  // would drop the cursor/clicks for the recording's final frames.
  if (!rec.paused) await stopSegment();
  rec.active = false;
  rec.paused = false;
  stopTracking();

  // Snapshot the tracks now — cleanupRecording() below leaves cursorData/
  // clickData intact, but capture them explicitly so intent is clear.
  const cursorTrack = cursorData || [];
  const clickTrack = clickData || [];

  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const recordingsDir = getRecordingsDir();
    const videoPath = path.join(recordingsDir, `recording-${timestamp}.mp4`);
    const cursorPath = path.join(recordingsDir, `cursor-${timestamp}.json`);
    const clickPath = path.join(recordingsDir, `clicks-${timestamp}.json`);

    await concatSegments(videoPath);
    fs.writeFileSync(cursorPath, JSON.stringify(cursorTrack));
    fs.writeFileSync(clickPath, JSON.stringify(clickTrack));

    return { videoPath, cursorPath, clickPath };
  } finally {
    // Always release resources and clear state, even if concat/write threw.
    cleanupRecording();
  }
});

// macOS: trigger the TCC camera/mic prompts before the renderer calls
// getUserMedia (the Electron permission handler alone won't). No-op elsewhere,
// where the OS prompt is driven by getUserMedia itself. Returns true if access
// is granted (or not required on this platform).
ipcMain.handle('request-media-access', async (event, kinds) => {
  if (process.platform !== 'darwin') return true;
  let ok = true;
  for (const kind of kinds || []) {
    // kind is 'camera' | 'microphone'
    try {
      const status = systemPreferences.getMediaAccessStatus(kind);
      if (status !== 'granted') {
        const granted = await systemPreferences.askForMediaAccess(kind);
        ok = ok && granted;
      }
    } catch (_) { /* older macOS / unknown kind — let getUserMedia decide */ }
  }
  return ok;
});

// Persist the webcam/mic MediaRecorder blob and prepare it for the editor.
// The raw MediaRecorder .webm (VP8/VP9 + Opus) has sparse keyframes and reports
// duration=Infinity until scanned, so per-frame seeking in the editor/export is
// unreliable. We transcode to a small-GOP H.264 MP4 (keyframe every 15 frames,
// +faststart) which seeks cleanly, and KEEP the .webm because its Opus audio
// track feeds the export audio mix (decodeAudioData). Returns both paths; the
// mp4 is null if ffmpeg is unavailable (editor falls back to the webm).
ipcMain.handle('save-webcam-media', async (event, arrayBuffer, hasVideo) => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const recordingsDir = getRecordingsDir();
  const webmPath = path.join(recordingsDir, `media-${timestamp}.webm`);
  fs.writeFileSync(webmPath, Buffer.from(arrayBuffer));

  // Only transcode a seekable PiP MP4 when the recording actually has a video
  // track (mic-only recordings would just fail the transcode).
  let mp4Path = null;
  if (ffmpegPath && hasVideo) {
    const candidate = path.join(recordingsDir, `media-${timestamp}.mp4`);
    try {
      await runFfmpeg([
        '-y', '-i', webmPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-g', '15', '-pix_fmt', 'yuv420p',
        '-an', '-movflags', '+faststart', candidate,
      ]);
      mp4Path = candidate;
    } catch (err) {
      console.warn('Webcam transcode failed; editor will use the webm directly:', err.message);
    }
  }
  return { mediaVideoPath: mp4Path || (hasVideo ? webmPath : ''), mediaWebmPath: webmPath };
});

ipcMain.handle('open-editor', async (event, videoPath, cursorPath, clickPath, mediaVideoPath, mediaWebmPath) => {
  const editorPath = path.join(__dirname, 'src', 'editor.html');
  if (!fs.existsSync(editorPath)) {
    console.warn('Editor not found at', editorPath);
    return false;
  }
  const editorWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  editorWindow.loadFile(editorPath, {
    query: {
      video: videoPath,
      cursor: cursorPath,
      clicks: clickPath || '',
      media: mediaVideoPath || '',
      mediaAudio: mediaWebmPath || '',
    },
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

let cachedHwEncoder = undefined;
function getBestH264Encoder() {
  if (cachedHwEncoder !== undefined) return cachedHwEncoder;
  if (!ffmpegPath) { cachedHwEncoder = null; return null; }
  try {
    const res = spawnSync(ffmpegPath, ['-hide_banner', '-encoders']);
    const str = (res.stdout || '').toString() + (res.stderr || '').toString();
    if (process.platform === 'win32') {
      if (str.includes('h264_nvenc')) cachedHwEncoder = 'h264_nvenc';
      else if (str.includes('h264_qsv')) cachedHwEncoder = 'h264_qsv';
      else if (str.includes('h264_amf')) cachedHwEncoder = 'h264_amf';
      else if (str.includes('h264_mf')) cachedHwEncoder = 'h264_mf';
      else cachedHwEncoder = null;
    } else if (process.platform === 'darwin') {
      if (str.includes('h264_videotoolbox')) cachedHwEncoder = 'h264_videotoolbox';
      else cachedHwEncoder = null;
    } else if (process.platform === 'linux') {
      if (str.includes('h264_nvenc')) cachedHwEncoder = 'h264_nvenc';
      else if (str.includes('h264_vaapi')) cachedHwEncoder = 'h264_vaapi';
      else cachedHwEncoder = null;
    }
  } catch (_) {
    cachedHwEncoder = null;
  }
  return cachedHwEncoder;
}

let activeExport = null;

ipcMain.handle('get-gpu-encoder', () => {
  return getBestH264Encoder();
});

ipcMain.handle('export-stream-start', async (event, options) => {
  if (!ffmpegPath) throw new Error('ffmpeg not available (run npm install)');
  const win = BrowserWindow.fromWebContents(event.sender);
  const format = options.format || 'mp4';
  const fps = options.fps || 60;
  const quality = options.quality || 'high';
  const useGpu = options.useGpu !== false;

  const ext = format === 'gif' ? 'gif' : format === 'webm' ? 'webm' : 'mp4';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export video',
    defaultPath: path.join(app.getPath('videos'), 'mouse-studio-export.' + ext),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (canceled || !filePath) return null;

  // Optional audio track (synthesized clicks and/or mic), rendered to a 16-bit
  // PCM WAV in the renderer and passed here as an ArrayBuffer. GIF has no audio,
  // so it's ignored there. The WAV must exist on disk BEFORE spawn because
  // ffmpeg opens all inputs at launch — write it first, track it on
  // activeExport, and unlink it in finish/cancel.
  let audioPath = null;
  if (format !== 'gif' && options.audioBuffer && options.audioBuffer.byteLength) {
    audioPath = path.join(os.tmpdir(), 'mouse-studio-audio-' + Date.now() + '.wav');
    fs.writeFileSync(audioPath, Buffer.from(options.audioBuffer));
  }

  const args = ['-y', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(fps), '-i', '-'];
  // Audio is input 1 (the JPEG pipe above is input 0).
  if (audioPath) args.push('-i', audioPath);

  let hwEncoder = null;
  if (format === 'mp4') {
    if (useGpu) hwEncoder = getBestH264Encoder();
    if (hwEncoder === 'h264_nvenc') {
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', quality === 'medium' ? '24' : '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    } else if (hwEncoder === 'h264_videotoolbox') {
      args.push('-c:v', 'h264_videotoolbox', '-b:v', quality === 'medium' ? '8M' : '16M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    } else if (hwEncoder === 'h264_qsv') {
      args.push('-c:v', 'h264_qsv', '-preset', 'fast', '-global_quality', quality === 'medium' ? '25' : '20', '-pix_fmt', 'nv12', '-movflags', '+faststart');
    } else if (hwEncoder === 'h264_amf') {
      args.push('-c:v', 'h264_amf', '-quality', 'quality', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    } else if (hwEncoder === 'h264_mf') {
      args.push('-c:v', 'h264_mf', '-rate_control', 'vbr', '-quality', '70', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', quality === 'medium' ? '23' : '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    }
  } else if (format === 'webm') {
    args.push('-c:v', 'libvpx-vp9', '-b:v', quality === 'medium' ? '6M' : '12M', '-pix_fmt', 'yuv420p');
  } else if (format === 'gif') {
    const w = options.width || 640;
    args.push('-vf', `fps=${fps},scale=${w}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`, '-f', 'gif');
  }

  // Map + encode the optional audio track. -map 0:v keeps the piped frames as
  // video; -map 1:a takes the WAV as audio; -shortest trims the sub-frame video
  // overhang (frameCount = ceil(totalOut*fps) is marginally longer than the
  // audio, which is exactly totalOut).
  if (audioPath) {
    args.push('-map', '0:v', '-map', '1:a', '-c:a', 'aac', '-b:a', '192k', '-shortest');
  }

  args.push(filePath);

  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  const exitPromise = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(filePath);
      else reject(new Error('FFmpeg export failed (code ' + code + '): ' + stderr.slice(-400)));
    });
  });

  activeExport = { proc, filePath, exitPromise, audioPath };
  return { filePath, hwEncoder: hwEncoder || 'CPU (libx264)' };
});

// Remove the temp audio WAV for the current/just-finished export, if any.
function cleanupExportAudio() {
  if (activeExport && activeExport.audioPath && fs.existsSync(activeExport.audioPath)) {
    try { fs.unlinkSync(activeExport.audioPath); } catch (_) {}
  }
}

ipcMain.handle('export-stream-frame', async (event, arrayBuffer) => {
  if (!activeExport || !activeExport.proc) throw new Error('No active export session');
  const buffer = Buffer.from(arrayBuffer);
  const ok = activeExport.proc.stdin.write(buffer);
  if (!ok) {
    await new Promise((resolve) => activeExport.proc.stdin.once('drain', resolve));
  }
  return true;
});

ipcMain.handle('export-stream-finish', async () => {
  if (!activeExport || !activeExport.proc) throw new Error('No active export session');
  const { proc, exitPromise } = activeExport;
  proc.stdin.end();
  try {
    const filePath = await exitPromise;
    return filePath;
  } finally {
    cleanupExportAudio();
    activeExport = null;
  }
});

ipcMain.handle('export-stream-cancel', async () => {
  if (activeExport && activeExport.proc) {
    try { activeExport.proc.kill(); } catch (_) {}
    if (activeExport.filePath && fs.existsSync(activeExport.filePath)) {
      try { fs.unlinkSync(activeExport.filePath); } catch (_) {}
    }
    cleanupExportAudio();
    activeExport = null;
  }
  return true;
});

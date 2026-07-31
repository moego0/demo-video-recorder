// Mouse Studio — editor compositor
// Renders the recorded screen video onto a canvas with a styled background,
// auto zoom-follow-cursor, a custom cursor overlay, click animations, and a
// segment-based timeline (split / delete / reorder / speed holders).
// window.drawFrame and window.editorState are reused by the export module.

// ---------------------------------------------------------------------------
// Inputs passed by the main process (absolute file paths).
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const videoPath = params.get('video') || '';
const cursorPath = params.get('cursor') || '';
const clickPath = params.get('clicks') || '';
// Webcam PiP: `media` is the seekable MP4 (compositor + export), `mediaAudio`
// is the original webm whose Opus track feeds the export audio mix. Either may
// be empty when no webcam/mic was recorded.
const mediaPath = params.get('media') || '';
const mediaAudioPath = params.get('mediaAudio') || '';

function toFileURL(p) {
  if (!p) return '';
  let n = p.replace(/\\/g, '/');
  if (!n.startsWith('/')) n = '/' + n;
  return 'file://' + encodeURI(n);
}

// Gradient presets [top-left color, bottom-right color]
const GRADIENTS = [
  ['#667eea', '#764ba2'],
  ['#f093fb', '#f5576c'],
  ['#4facfe', '#00f2fe'],
  ['#43e97b', '#38f9d7'],
  ['#fa709a', '#fee140'],
  ['#a8edea', '#fed6e3'],
];

// Real OS wallpapers shipped in ../backgrounds. Loaded lazily as Image objects.
const WALLPAPER_FILES = [
  { file: 'windows-light.jpg', label: 'Windows 11 Light' },
  { file: 'windows-dark.jpg', label: 'Windows 11 Dark' },
  { file: 'windows_50.jpg', label: 'Windows' },
  { file: 'macos2.jpg', label: 'macOS Sonoma' },
  { file: 'macos3.jpg', label: 'macOS Ventura' },
  { file: 'macos.jpg', label: 'macOS' },
];
const wallpaperImages = WALLPAPER_FILES.map(() => null);

// Cursor size multipliers
const CURSOR_SIZES = { small: 0.8, medium: 1.1, large: 1.6, maximum: 2.4 };
// Click force multipliers (none disables click animations)
const CLICK_FORCE = { none: 0, weak: 0.6, moderate: 1, strong: 1.5 };
const CLICK_ANIM_MS = 550;

// ---------------------------------------------------------------------------
// Shared editor state — read by both the preview loop and the exporter.
// ---------------------------------------------------------------------------
const editorState = {
  video: document.createElement('video'),
  duration: 0,
  cursorTrack: [],
  clickTrack: [],
  aspect: 'auto',
  bgMode: 'gradient',
  gradientIndex: 0,
  wallpaperIndex: 0,
  color: '#1a1a2e',
  customImage: null,
  padding: 40,
  radius: 16,
  shadow: true,
  shadowBlur: 20,
  autoZoom: true,
  zoomLevel: 1.2,
  smoothness: 0.04,
  // custom cursor
  cursorEnabled: true,
  cursorShape: 'arrow',
  cursorSize: 'medium',
  cursorSmooth: true,
  cursorShadow: true,
  // click animation
  clickStyle: 'orb',
  clickForce: 'moderate',
  // click SOUND (independent of the visual animation above) + microphone —
  // both optional, consumed by the export audio mix (src/audio.js).
  clickSoundEnabled: false,
  clickSoundStyle: 'soft',
  clickSoundVolume: 0.7,
  micEnabled: false,
  micVolume: 1,
  // webcam picture-in-picture overlay
  webcamVideo: null,        // second <video> (seekable MP4), null if none
  webcamDuration: 0,        // its resolved duration (for the rescale ratio)
  webcamAudioPath: '',      // path to the original webm (Opus) for the mic mix
  webcam: {
    enabled: false,
    shape: 'circle',        // 'circle' | 'rounded'
    size: 22,               // bubble height as % of canvas height
    // Normalized CENTER of the bubble in canvas space (0..1). Free-draggable in
    // the preview; the corner buttons are just presets that set these.
    x: 0.84,
    y: 0.84,
    mirror: true,
  },
  // segment timeline — each: { srcStart, srcEnd, speed }
  segments: [],
  // smoothing state (advanced each preview frame)
  _smoothScale: 1,
  _smoothX: 0.5,
  _smoothY: 0.5,
  _curX: 0.5,
  _curY: 0.5,
};
window.editorState = editorState;

const video = editorState.video;
video.muted = true;
video.playsInline = true;
video.preload = 'auto';
video.src = toFileURL(videoPath);

// Webcam PiP source (optional). Muted here — its audio is remixed from the
// original webm at export time (see src/audio.js), not played through here.
editorState.webcamAudioPath = mediaAudioPath;
if (mediaPath) {
  const wv = document.createElement('video');
  wv.muted = true;
  wv.playsInline = true;
  wv.preload = 'auto';
  wv.src = toFileURL(mediaPath);
  editorState.webcamVideo = wv;
  editorState.webcam.enabled = true; // default-on when a webcam was recorded
  wv.addEventListener('loadedmetadata', () => {
    editorState.webcamDuration = (isFinite(wv.duration) && wv.duration > 0) ? wv.duration : 0;
  });
}

// Map a screen-source time (sec) to the webcam video's time. The two capture
// pipelines have independent clocks; both drop paused time, so a single
// duration-ratio rescale first-order-corrects the start offset and slow drift.
// Falls back to identity until both durations are known.
function webcamTimeFor(srcT) {
  const wd = editorState.webcamDuration;
  const sd = editorState.duration;
  if (!wd || !sd) return srcT;
  return clamp(srcT * (wd / sd), 0, wd);
}
window.webcamTimeFor = webcamTimeFor;

// Microphone PREVIEW element. The narration lives in the original webm
// (mediaAudioPath) — the same file the exporter re-mixes. Here we play it back
// (unmuted) synced to the timeline so the user can actually HEAR the mic in the
// editor and confirm it's captured, instead of only finding out at export.
editorState.micAudioEl = null;
editorState.micDuration = 0;
if (mediaAudioPath) {
  const ma = document.createElement('audio');
  ma.preload = 'auto';
  ma.src = toFileURL(mediaAudioPath);
  editorState.micAudioEl = ma;
  ma.addEventListener('loadedmetadata', () => {
    editorState.micDuration = (isFinite(ma.duration) && ma.duration > 0) ? ma.duration : 0;
  });
}

// Same duration-ratio rescale as webcamTimeFor, but against the narration's own
// duration (the webm can differ slightly from the transcoded PiP mp4).
function micTimeFor(srcT) {
  const md = editorState.micDuration;
  const sd = editorState.duration;
  if (!md || !sd) return srcT;
  return clamp(srcT * (md / sd), 0, md);
}

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------
const canvas = document.getElementById('preview-canvas');
const ctx = canvas.getContext('2d');
const previewSection = document.querySelector('.preview-section');

const aspectSel = document.getElementById('aspect-ratio');
const bgModeBtns = document.querySelectorAll('.bg-mode-btn');
const bgPanels = {
  gradient: document.getElementById('bg-gradient'),
  wallpaper: document.getElementById('bg-wallpaper'),
  color: document.getElementById('bg-color'),
  custom: document.getElementById('bg-custom'),
};
const swatches = document.querySelectorAll('.swatch');
const wallpaperSwatchesEl = document.getElementById('wallpaper-swatches');
const colorInput = document.getElementById('bg-color-input');
const btnCustomImage = document.getElementById('btn-custom-image');
const customImageInput = document.getElementById('custom-image-input');
const customImageName = document.getElementById('custom-image-name');

const paddingSlider = document.getElementById('padding');
const paddingValue = document.getElementById('padding-value');
const radiusSlider = document.getElementById('corner-radius');
const radiusValue = document.getElementById('corner-radius-value');
const shadowToggle = document.getElementById('shadow-enabled');
const shadowBlurSlider = document.getElementById('shadow-blur');
const shadowBlurValue = document.getElementById('shadow-blur-value');
const autoZoomToggle = document.getElementById('auto-zoom');
const zoomLevelSlider = document.getElementById('zoom-level');
const zoomLevelValue = document.getElementById('zoom-level-value');
const smoothnessSlider = document.getElementById('smoothness');
const smoothnessValue = document.getElementById('smoothness-value');

const cursorEnabledToggle = document.getElementById('cursor-enabled');
const cursorShapeSel = document.getElementById('cursor-shape');
const cursorSizeSel = document.getElementById('cursor-size');
const cursorSmoothToggle = document.getElementById('cursor-smooth');
const cursorShadowToggle = document.getElementById('cursor-shadow');
const clickStyleSel = document.getElementById('click-style');
const clickForceSel = document.getElementById('click-force');

// audio (click sounds + mic)
const clickSoundEnabledToggle = document.getElementById('click-sound-enabled');
const clickSoundStyleSel = document.getElementById('click-sound-style');
const clickSoundVolumeSlider = document.getElementById('click-sound-volume');
const clickSoundVolumeValue = document.getElementById('click-sound-volume-value');
const micEnabledToggle = document.getElementById('mic-enabled');
const micVolumeSlider = document.getElementById('mic-volume');
const micVolumeValue = document.getElementById('mic-volume-value');
const micHint = document.getElementById('mic-hint');

// webcam PiP controls
const webcamSection = document.getElementById('webcam-section');
const webcamEnabledToggle = document.getElementById('webcam-enabled');
const webcamShapeSel = document.getElementById('webcam-shape');
const webcamPosBtns = document.querySelectorAll('.webcam-pos-btn');
const webcamSizeSlider = document.getElementById('webcam-size');
const webcamSizeValue = document.getElementById('webcam-size-value');
const webcamMirrorToggle = document.getElementById('webcam-mirror');

const btnPlay = document.getElementById('btn-play');
const btnPause = document.getElementById('btn-pause');
const timeCurrent = document.getElementById('time-current');
const timeTotal = document.getElementById('time-total');

const timeline = document.getElementById('timeline');
const segmentsEl = document.getElementById('segments');
const speedClipsEl = document.getElementById('speed-clips');
const playhead = document.getElementById('playhead');

const btnAddSpeed = document.getElementById('btn-add-speed');
const btnSplit = document.getElementById('btn-split');
const btnDelete = document.getElementById('btn-delete');
const btnUndo = document.getElementById('btn-undo');
const btnRedo = document.getElementById('btn-redo');
const btnResetTimeline = document.getElementById('btn-reset-timeline');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function lerp(a, b, t) { return a + (b - a) * t; }
window.lerp = lerp;
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function fmt(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// Segment timeline model
// Output timeline = segments played in order; each segment plays a source
// range [srcStart, srcEnd] at `speed`, so its output duration is span/speed.
// ---------------------------------------------------------------------------
function segOutDur(seg) { return (seg.srcEnd - seg.srcStart) / (seg.speed || 1); }
function totalOut() { return editorState.segments.reduce((a, s) => a + segOutDur(s), 0); }

// Map an output-timeline time to { index, srcTime }.
function outputToSource(outT) {
  const segs = editorState.segments;
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const d = segOutDur(segs[i]);
    if (outT < acc + d || i === segs.length - 1) {
      const local = clamp(outT - acc, 0, d);
      return { index: i, srcTime: segs[i].srcStart + local * (segs[i].speed || 1) };
    }
    acc += d;
  }
  return { index: 0, srcTime: segs.length ? segs[0].srcStart : 0 };
}

// Output-time offset at the start of a given segment.
function segOutStart(index) {
  let acc = 0;
  for (let i = 0; i < index; i++) acc += segOutDur(editorState.segments[i]);
  return acc;
}

// Map a SOURCE time (sec) to every OUTPUT time it appears at — the inverse of
// outputToSource. A source instant can map to zero outputs (trimmed away) or
// several (a segment duplicated/reordered). Used to place click sounds on the
// output timeline. Returns an array of output-time seconds.
function sourceToOutputs(srcT) {
  const segs = editorState.segments;
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (srcT >= s.srcStart - 1e-6 && srcT <= s.srcEnd + 1e-6) {
      out.push(segOutStart(i) + (srcT - s.srcStart) / (s.speed || 1));
    }
  }
  return out;
}

// Current output-timeline time based on the video's source position.
function currentOutputTime() {
  const seg = editorState.segments[playState.segIndex];
  if (!seg) return 0;
  const local = clamp(video.currentTime - seg.srcStart, 0, seg.srcEnd - seg.srcStart);
  return segOutStart(playState.segIndex) + local / (seg.speed || 1);
}

// ---------------------------------------------------------------------------
// Undo / redo — snapshots of the segments array.
// ---------------------------------------------------------------------------
const history = { past: [], future: [] };
function snapshot() { return JSON.parse(JSON.stringify(editorState.segments)); }
function pushHistory() {
  history.past.push(snapshot());
  if (history.past.length > 100) history.past.shift();
  history.future.length = 0;
  updateHistoryButtons();
}
function undo() {
  if (!history.past.length) return;
  history.future.push(snapshot());
  editorState.segments = history.past.pop();
  afterTimelineChange();
}
function redo() {
  if (!history.future.length) return;
  history.past.push(snapshot());
  editorState.segments = history.future.pop();
  afterTimelineChange();
}
function updateHistoryButtons() {
  btnUndo.disabled = history.past.length === 0;
  btnRedo.disabled = history.future.length === 0;
}

function afterTimelineChange() {
  playState.segIndex = clamp(playState.segIndex, 0, Math.max(0, editorState.segments.length - 1));
  if (selectedSeg >= editorState.segments.length) selectedSeg = -1;
  renderTimeline();
  updateHistoryButtons();
  // keep the video within the current segment
  const seg = editorState.segments[playState.segIndex];
  if (seg && (video.currentTime < seg.srcStart || video.currentTime > seg.srcEnd)) {
    video.currentTime = seg.srcStart;
  }
}

// ---------------------------------------------------------------------------
// Background painting
// ---------------------------------------------------------------------------
function drawRoundedPath(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function paintBackground(c, w, h) {
  const st = editorState;
  if (st.bgMode === 'color') {
    c.fillStyle = st.color;
    c.fillRect(0, 0, w, h);
    return;
  }
  const coverImage = (img) => {
    const scale = Math.max(w / img.width, h / img.height);
    const dw = img.width * scale, dh = img.height * scale;
    c.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  };
  if (st.bgMode === 'custom' && st.customImage) { coverImage(st.customImage); return; }
  if (st.bgMode === 'wallpaper') {
    const img = wallpaperImages[st.wallpaperIndex];
    if (img && img.complete && img.naturalWidth) { coverImage(img); return; }
    // fallback while the image loads
    c.fillStyle = '#1a1a2e';
    c.fillRect(0, 0, w, h);
    return;
  }
  const pair = GRADIENTS[st.gradientIndex] || GRADIENTS[0];
  const g = c.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, pair[0]);
  g.addColorStop(1, pair[1]);
  c.fillStyle = g;
  c.fillRect(0, 0, w, h);
}

// ---------------------------------------------------------------------------
// Cursor track lookup — nearest sample to a source time (ms), normalized 0..1.
// ---------------------------------------------------------------------------
function cursorAt(ms) {
  const track = editorState.cursorTrack;
  if (!track.length) return null;
  let lo = 0, hi = track.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid].t < ms) lo = mid + 1;
    else hi = mid;
  }
  // `lo` is the first sample at or after `ms`. Linearly interpolate between the
  // previous sample and `lo` so the position matches the exact video time
  // rather than snapping to the nearest 16ms sample (which lagged fast moves).
  const b = track[lo];
  const a = lo > 0 ? track[lo - 1] : b;
  let sx = b.x, sy = b.y;
  if (b.t !== a.t) {
    const f = clamp((ms - a.t) / (b.t - a.t), 0, 1);
    sx = a.x + (b.x - a.x) * f;
    sy = a.y + (b.y - a.y) * f;
  }
  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  return { x: clamp(sx / vw, 0, 1), y: clamp(sy / vh, 0, 1) };
}

// ---------------------------------------------------------------------------
// Cursor + click overlay drawing
// ---------------------------------------------------------------------------
function drawCursorShape(c, shape, s) {
  // Draw a cursor of pixel scale `s` with its hotspot at (0,0).
  c.lineJoin = 'round';
  if (shape === 'dot') {
    c.beginPath();
    c.arc(0, 0, s * 0.5, 0, Math.PI * 2);
    c.fillStyle = '#fff';
    c.fill();
    c.lineWidth = Math.max(1, s * 0.12);
    c.strokeStyle = 'rgba(0,0,0,0.55)';
    c.stroke();
    return;
  }
  if (shape === 'ring') {
    c.beginPath();
    c.arc(0, 0, s * 0.55, 0, Math.PI * 2);
    c.lineWidth = Math.max(2, s * 0.22);
    c.strokeStyle = '#fff';
    c.stroke();
    c.lineWidth = Math.max(1, s * 0.08);
    c.strokeStyle = 'rgba(0,0,0,0.5)';
    c.stroke();
    return;
  }
  if (shape === 'pointer') {
    // simplified pointing hand
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(0, s * 0.9);
    c.lineTo(s * 0.28, s * 0.62);
    c.lineTo(s * 0.46, s * 0.98);
    c.lineTo(s * 0.6, s * 0.9);
    c.lineTo(s * 0.42, s * 0.55);
    c.lineTo(s * 0.72, s * 0.55);
    c.closePath();
    c.fillStyle = '#fff';
    c.fill();
    c.lineWidth = Math.max(1, s * 0.06);
    c.strokeStyle = 'rgba(0,0,0,0.7)';
    c.stroke();
    return;
  }
  // arrow (classic pointer)
  c.beginPath();
  c.moveTo(0, 0);
  c.lineTo(0, s * 1.15);
  c.lineTo(s * 0.30, s * 0.86);
  c.lineTo(s * 0.50, s * 1.28);
  c.lineTo(s * 0.66, s * 1.20);
  c.lineTo(s * 0.46, s * 0.80);
  c.lineTo(s * 0.84, s * 0.80);
  c.closePath();
  c.fillStyle = '#fff';
  c.fill();
  c.lineWidth = Math.max(1, s * 0.06);
  c.strokeStyle = 'rgba(0,0,0,0.75)';
  c.stroke();
}

function drawClickAnimation(c, px, py, progress, res) {
  const st = editorState;
  const forceMul = CLICK_FORCE[st.clickForce] || 0;
  if (forceMul <= 0) return;
  const base = 34 * res * forceMul;
  const eased = 1 - Math.pow(1 - progress, 2);
  c.save();
  if (st.clickStyle === 'ripple') {
    for (let k = 0; k < 2; k++) {
      const p = clamp(eased - k * 0.25, 0, 1);
      if (p <= 0) continue;
      c.beginPath();
      c.arc(px, py, base * (0.4 + p * 1.3), 0, Math.PI * 2);
      c.lineWidth = Math.max(1, 3 * res * (1 - p));
      c.strokeStyle = 'rgba(120,180,255,' + (0.6 * (1 - p)) + ')';
      c.stroke();
    }
  } else if (st.clickStyle === 'pressure') {
    // ring converging inward then a soft flash
    const r = base * (1.4 - eased);
    c.beginPath();
    c.arc(px, py, Math.max(1, r), 0, Math.PI * 2);
    c.lineWidth = Math.max(2, 4 * res);
    c.strokeStyle = 'rgba(255,255,255,' + (0.8 * (1 - progress)) + ')';
    c.stroke();
    c.beginPath();
    c.arc(px, py, base * 0.5 * eased, 0, Math.PI * 2);
    c.fillStyle = 'rgba(120,180,255,' + (0.35 * (1 - progress)) + ')';
    c.fill();
  } else {
    // orb — growing translucent filled circle
    const grad = c.createRadialGradient(px, py, 0, px, py, base * (0.4 + eased));
    grad.addColorStop(0, 'rgba(140,190,255,' + (0.5 * (1 - progress)) + ')');
    grad.addColorStop(1, 'rgba(140,190,255,0)');
    c.beginPath();
    c.arc(px, py, base * (0.4 + eased), 0, Math.PI * 2);
    c.fillStyle = grad;
    c.fill();
  }
  c.restore();
}

// ---------------------------------------------------------------------------
// Core frame renderer — reused by preview and export. t: SOURCE time (sec).
// ---------------------------------------------------------------------------
function drawFrame(t, target, tctx, advance) {
  const st = editorState;
  const w = target.width;
  const h = target.height;
  const res = w / 1920; // resolution scale for overlay sizing

  paintBackground(tctx, w, h);
  if (!video.videoWidth) return;

  const pad = st.padding;
  const boxW = Math.max(1, w - pad * 2);
  const boxH = Math.max(1, h - pad * 2);
  const vAspect = video.videoWidth / video.videoHeight;
  let cw = boxW, ch = boxW / vAspect;
  if (ch > boxH) { ch = boxH; cw = boxH * vAspect; }

  // zoom + focus from cursor
  let targetScale = 1, focusX = 0.5, focusY = 0.5;
  const cur = cursorAt(t * 1000);
  if (st.autoZoom && cur) { targetScale = st.zoomLevel; focusX = cur.x; focusY = cur.y; }

  if (advance) {
    const s = st.smoothness;
    st._smoothScale = lerp(st._smoothScale, targetScale, s);
    st._smoothX = lerp(st._smoothX, focusX, s);
    st._smoothY = lerp(st._smoothY, focusY, s);
  } else {
    st._smoothScale = targetScale; st._smoothX = focusX; st._smoothY = focusY;
  }

  const scale = st._smoothScale;
  const dw = cw * scale, dh = ch * scale;
  const cardX = (w - cw) / 2, cardY = (h - ch) / 2;
  let dx = w / 2 - st._smoothX * dw;
  let dy = h / 2 - st._smoothY * dh;
  const minX = cardX + cw - dw, maxX = cardX;
  const minY = cardY + ch - dh, maxY = cardY;
  dx = clamp(dx, Math.min(minX, maxX), Math.max(minX, maxX));
  dy = clamp(dy, Math.min(minY, maxY), Math.max(minY, maxY));

  const r = Math.min(st.radius, cw / 2, ch / 2);

  // shadow-carrying rounded rect
  tctx.save();
  if (st.shadow) {
    tctx.shadowColor = 'rgba(0,0,0,0.45)';
    tctx.shadowBlur = st.shadowBlur * res * 2;
    tctx.shadowOffsetY = st.shadowBlur * res;
  }
  drawRoundedPath(tctx, cardX, cardY, cw, ch, r);
  tctx.fillStyle = '#000';
  tctx.fill();
  tctx.restore();

  // clip to card, draw zoomed video + overlays
  tctx.save();
  drawRoundedPath(tctx, cardX, cardY, cw, ch, r);
  tctx.clip();
  tctx.drawImage(video, dx, dy, dw, dh);

  // smoothed cursor position in normalized source space.
  let curX = st._curX, curY = st._curY;
  if (cur) {
    if (advance && st.cursorSmooth) {
      // Velocity-adaptive follow: gentle easing for small moves (keeps motion
      // smooth), but snap toward the target as distance grows so the synthetic
      // cursor stays on the recorded pointer position during fast flicks
      // instead of lagging behind and drifting off the intended target.
      const dist = Math.hypot(cur.x - st._curX, cur.y - st._curY);
      const k = clamp(0.4 + dist * 6, 0.4, 1);
      st._curX = lerp(st._curX, cur.x, k);
      st._curY = lerp(st._curY, cur.y, k);
    } else {
      st._curX = cur.x; st._curY = cur.y;
    }
    curX = st._curX; curY = st._curY;
  }

  // click animations (drawn under the cursor)
  const forceOn = (CLICK_FORCE[st.clickForce] || 0) > 0;
  if (forceOn && editorState.clickTrack.length) {
    const tms = t * 1000;
    const vw = video.videoWidth, vh = video.videoHeight;
    for (const clk of editorState.clickTrack) {
      const dtn = tms - clk.t;
      if (dtn >= 0 && dtn < CLICK_ANIM_MS) {
        const nx = clamp(clk.x / vw, 0, 1), ny = clamp(clk.y / vh, 0, 1);
        const px = dx + nx * dw, py = dy + ny * dh;
        drawClickAnimation(tctx, px, py, dtn / CLICK_ANIM_MS, res * scale);
      }
    }
  }

  // custom cursor overlay
  if (st.cursorEnabled && cur) {
    const px = dx + curX * dw, py = dy + curY * dh;
    // Base 28px sizes the synthetic cursor to read clearly at typical zoom
    // levels; the recording itself is cursor-free (see the WGC note in
    // main.js), so this is purely a visual-scale choice, not a cover-up.
    const cs = (CURSOR_SIZES[st.cursorSize] || 1.1) * 28 * res * Math.max(1, scale * 0.9);
    tctx.save();
    tctx.translate(px, py);
    if (st.cursorShadow) {
      tctx.shadowColor = 'rgba(0,0,0,0.4)';
      tctx.shadowBlur = cs * 0.4;
      tctx.shadowOffsetY = cs * 0.12;
    }
    drawCursorShape(tctx, st.cursorShape, cs);
    tctx.restore();
  }

  tctx.restore();

  // Webcam picture-in-picture — drawn LAST (outside the card clip) so the
  // bubble floats above the composition, cursor, and click effects.
  drawWebcamBubble(tctx, w, h);
}
window.drawFrame = drawFrame;

// Compute the webcam bubble's pixel rect + corner radius for a target of size
// w×h, from the normalized center (webcam.x/y) and size. Shared by the drawing
// code and the drag hit-test so they always agree. Returns null if no webcam.
function webcamRect(w, h) {
  const st = editorState;
  const wv = st.webcamVideo;
  if (!wv || !wv.videoWidth) return null;
  const res = w / 1920;
  const bh = clamp(st.webcam.size, 8, 60) / 100 * h;          // height as % of canvas height
  const bw = st.webcam.shape === 'circle' ? bh : bh * (4 / 3); // circle = square; rounded = 4:3
  // Clamp the center so the bubble stays fully on-canvas.
  const cx = clamp(st.webcam.x, (bw / 2) / w, 1 - (bw / 2) / w) * w;
  const cy = clamp(st.webcam.y, (bh / 2) / h, 1 - (bh / 2) / h) * h;
  const bx = cx - bw / 2, by = cy - bh / 2;
  const radius = st.webcam.shape === 'circle' ? Math.min(bw, bh) / 2 : 18 * res;
  return { bx, by, bw, bh, radius, res };
}

// Draw the webcam as a circular / rounded-rect bubble at its free position.
// Cover-fits the webcam frame into the bubble, optionally mirrored, with a
// soft ring + shadow matching the card aesthetic.
function drawWebcamBubble(c, w, h) {
  const st = editorState;
  const wv = st.webcamVideo;
  if (!st.webcam.enabled || !wv || !wv.videoWidth) return;
  const rect = webcamRect(w, h);
  if (!rect) return;
  const { bx, by, bw, bh, radius, res } = rect;

  // cover-fit source into the bubble rect
  const vAspect = wv.videoWidth / wv.videoHeight;
  const bAspect = bw / bh;
  let sw, sh, sx, sy;
  if (vAspect > bAspect) { sh = wv.videoHeight; sw = sh * bAspect; sx = (wv.videoWidth - sw) / 2; sy = 0; }
  else { sw = wv.videoWidth; sh = sw / bAspect; sx = 0; sy = (wv.videoHeight - sh) / 2; }

  c.save();
  // drop shadow behind the bubble
  c.shadowColor = 'rgba(0,0,0,0.45)';
  c.shadowBlur = 24 * res;
  c.shadowOffsetY = 10 * res;
  drawRoundedPath(c, bx, by, bw, bh, radius);
  c.fillStyle = '#000';
  c.fill();
  c.restore();

  c.save();
  drawRoundedPath(c, bx, by, bw, bh, radius);
  c.clip();
  if (st.webcam.mirror) {
    c.translate(bx + bw, by);
    c.scale(-1, 1);
    c.drawImage(wv, sx, sy, sw, sh, 0, 0, bw, bh);
  } else {
    c.drawImage(wv, sx, sy, sw, sh, bx, by, bw, bh);
  }
  c.restore();

  // subtle ring
  c.save();
  drawRoundedPath(c, bx, by, bw, bh, radius);
  c.lineWidth = Math.max(1.5, 3 * res);
  c.strokeStyle = 'rgba(255,255,255,0.85)';
  c.stroke();
  c.restore();
}
window.webcamRect = webcamRect;

// ---------------------------------------------------------------------------
// Canvas sizing
// ---------------------------------------------------------------------------
function targetAspect() {
  switch (editorState.aspect) {
    case '16:9': return 16 / 9;
    case '4:3': return 4 / 3;
    case '1:1': return 1;
    case '9:16': return 9 / 16;
    default: return video.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9;
  }
}
function resizeCanvas() {
  const a = targetAspect();
  let W, H;
  if (a >= 1) { W = 1920; H = Math.round(1920 / a); }
  else { H = 1920; W = Math.round(1920 * a); }
  canvas.width = W; canvas.height = H;
  const avail = previewSection.getBoundingClientRect();
  const scale = Math.min((avail.width - 40) / W, (avail.height - 40) / H);
  canvas.style.width = Math.max(1, W * scale) + 'px';
  canvas.style.height = Math.max(1, H * scale) + 'px';
  applyViewZoom();
}
window.addEventListener('resize', resizeCanvas);

// ---------------------------------------------------------------------------
// Preview view-zoom — a non-destructive inspect zoom/pan applied as a CSS
// transform on the fitted canvas. Does NOT affect the composition or export.
// ---------------------------------------------------------------------------
const view = { scale: 1, x: 0, y: 0 };
const VIEW_MIN = 1, VIEW_MAX = 6;
const previewStage = document.getElementById('preview-stage');
const zoomHud = document.getElementById('zoom-hud');
const zoomLabel = document.getElementById('zoom-label');

function applyViewZoom() {
  // Clamp pan so the scaled canvas can't be dragged fully off-screen.
  const baseW = parseFloat(canvas.style.width) || canvas.width;
  const baseH = parseFloat(canvas.style.height) || canvas.height;
  const scaledW = baseW * view.scale;
  const scaledH = baseH * view.scale;
  // allowed translate range keeps the canvas overlapping the stage center
  const maxX = Math.max(0, (scaledW - baseW) / 2);
  const maxY = Math.max(0, (scaledH - baseH) / 2);
  view.x = clamp(view.x, -maxX, maxX);
  view.y = clamp(view.y, -maxY, maxY);
  canvas.style.transform =
    'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.scale + ')';
  canvas.style.transformOrigin = 'center center';
  canvas.style.cursor = view.scale > 1 ? 'grab' : 'default';
  zoomLabel.textContent = Math.round(view.scale * 100) + '%';
  zoomHud.classList.toggle('hidden', false);
}

function setViewScale(next, anchorClientX, anchorClientY) {
  const prev = view.scale;
  next = clamp(next, VIEW_MIN, VIEW_MAX);
  if (next === prev) return;
  // Current (transformed) canvas center in client coords.
  const rect = canvas.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  // Cursor offset from the canvas center; keep that point fixed while scaling.
  const ax = (anchorClientX == null ? cx : anchorClientX) - cx;
  const ay = (anchorClientY == null ? cy : anchorClientY) - cy;
  const ratio = next / prev;
  view.x = view.x - ax * (ratio - 1);
  view.y = view.y - ay * (ratio - 1);
  view.scale = next;
  if (next === 1) { view.x = 0; view.y = 0; }
  applyViewZoom();
}

// Wheel to zoom (no modifier needed) centered on the pointer.
previewStage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = Math.exp(-e.deltaY * 0.0015);
  setViewScale(view.scale * factor, e.clientX, e.clientY);
}, { passive: false });

// Map a client (mouse) point to canvas PIXEL coordinates. getBoundingClientRect
// already reflects the CSS transform (view zoom/pan), so a straight ratio from
// the displayed rect to the intrinsic canvas size is correct at any zoom.
function clientToCanvas(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const x = (clientX - rect.left) / rect.width * canvas.width;
  const y = (clientY - rect.top) / rect.height * canvas.height;
  return { x, y };
}

// True if a canvas-space point is inside the webcam bubble (for drag hit-test).
function pointInWebcam(px, py) {
  const st = editorState;
  if (!st.webcam.enabled || !st.webcamVideo) return false;
  const r = webcamRect(canvas.width, canvas.height);
  if (!r) return false;
  if (st.webcam.shape === 'circle') {
    const cx = r.bx + r.bw / 2, cy = r.by + r.bh / 2;
    return Math.hypot(px - cx, py - cy) <= r.bw / 2;
  }
  return px >= r.bx && px <= r.bx + r.bw && py >= r.by && py <= r.by + r.bh;
}

// Drag to move the webcam bubble (takes priority over pan), else pan when zoomed.
let panning = null;
let webcamDrag = null;
previewStage.addEventListener('pointerdown', (e) => {
  const p = clientToCanvas(e.clientX, e.clientY);
  if (pointInWebcam(p.x, p.y)) {
    // Grab the bubble; remember the grab offset from its center so it doesn't jump.
    const r = webcamRect(canvas.width, canvas.height);
    webcamDrag = {
      dx: p.x - (r.bx + r.bw / 2),
      dy: p.y - (r.by + r.bh / 2),
    };
    canvas.style.cursor = 'grabbing';
    previewStage.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (view.scale <= 1) return;
  panning = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
  canvas.style.cursor = 'grabbing';
  previewStage.setPointerCapture(e.pointerId);
});
previewStage.addEventListener('pointermove', (e) => {
  if (webcamDrag) {
    const p = clientToCanvas(e.clientX, e.clientY);
    editorState.webcam.x = clamp((p.x - webcamDrag.dx) / canvas.width, 0, 1);
    editorState.webcam.y = clamp((p.y - webcamDrag.dy) / canvas.height, 0, 1);
    return;
  }
  if (panning) {
    view.x = panning.ox + (e.clientX - panning.sx);
    view.y = panning.oy + (e.clientY - panning.sy);
    applyViewZoom();
    return;
  }
  // Hover feedback: show a move cursor over the bubble.
  if (view.scale <= 1) {
    const p = clientToCanvas(e.clientX, e.clientY);
    canvas.style.cursor = pointInWebcam(p.x, p.y) ? 'grab' : 'default';
  }
});
previewStage.addEventListener('pointerup', (e) => {
  if (webcamDrag) {
    webcamDrag = null;
    const p = clientToCanvas(e.clientX, e.clientY);
    canvas.style.cursor = pointInWebcam(p.x, p.y) ? 'grab' : 'default';
    try { previewStage.releasePointerCapture(e.pointerId); } catch (_) {}
    return;
  }
  if (!panning) return;
  panning = null;
  canvas.style.cursor = view.scale > 1 ? 'grab' : 'default';
  try { previewStage.releasePointerCapture(e.pointerId); } catch (_) {}
});

document.getElementById('zoom-in').addEventListener('click', () => setViewScale(view.scale * 1.25));
document.getElementById('zoom-out').addEventListener('click', () => setViewScale(view.scale / 1.25));
document.getElementById('zoom-reset').addEventListener('click', () => { view.scale = 1; view.x = 0; view.y = 0; applyViewZoom(); });

// ---------------------------------------------------------------------------
// Load metadata + tracks
// ---------------------------------------------------------------------------
// MediaRecorder-produced WebM files usually report duration = Infinity until
// the browser has scanned to the end. Force it to resolve a real duration by
// seeking far past the end, then reading currentTime once it clamps.
function resolveDuration() {
  return new Promise((resolve) => {
    if (isFinite(video.duration) && video.duration > 0) {
      resolve(video.duration);
      return;
    }
    const onSeeked = () => {
      video.removeEventListener('seeked', onSeeked);
      const d = video.duration;
      // restore to start regardless
      video.currentTime = 0;
      resolve(isFinite(d) && d > 0 ? d : video.currentTime || 0);
    };
    video.addEventListener('seeked', onSeeked);
    try { video.currentTime = 1e6; } catch (_) { onSeeked(); }
  });
}

video.addEventListener('loadedmetadata', async () => {
  const dur = await resolveDuration();
  editorState.duration = dur;
  editorState.segments = [{ srcStart: 0, srcEnd: dur, speed: 1 }];
  playState.segIndex = 0;
  timeTotal.textContent = fmt(totalOut());
  resizeCanvas();
  renderTimeline();
  updateHistoryButtons();
});

async function loadTrack(pathStr, key) {
  try {
    if (!pathStr) return;
    const res = await fetch(toFileURL(pathStr));
    const data = await res.json();
    if (Array.isArray(data)) editorState[key] = data;
  } catch (err) {
    console.warn('Track load failed (' + key + '):', err.message);
  }
}
loadTrack(cursorPath, 'cursorTrack');
loadTrack(clickPath, 'clickTrack');

// Load wallpaper images
WALLPAPER_FILES.forEach((w, i) => {
  const img = new Image();
  img.onload = () => { wallpaperImages[i] = img; };
  img.onerror = () => console.warn('Wallpaper failed:', w.file);
  img.src = '../backgrounds/' + w.file;
  wallpaperImages[i] = img;
});

// ---------------------------------------------------------------------------
// Playback loop
// ---------------------------------------------------------------------------
const playState = { playing: false, segIndex: 0 };

function tick() {
  // Never let a single bad frame kill the render loop (which would freeze the
  // playhead). Always reschedule, even on error.
  try {
    const segs = editorState.segments;
    const seg = segs[playState.segIndex];

    if (playState.playing && seg) {
      video.playbackRate = seg.speed || 1;
      if (video.currentTime >= seg.srcEnd - 0.02 || video.ended) {
        if (playState.segIndex < segs.length - 1) {
          playState.segIndex++;
          video.currentTime = segs[playState.segIndex].srcStart;
        } else {
          video.pause();
          setPlaying(false);
        }
      }
    }

    if (playState.playing) playLiveClicks(seg);
    syncWebcamPreview();
    syncMicPreview();
    drawFrame(video.currentTime, canvas, ctx, playState.playing);
    const outT = currentOutputTime();
    timeCurrent.textContent = fmt(outT);
    updatePlayhead(outT);
  } catch (err) {
    console.error('Render tick error:', err);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// Keep the webcam bubble aligned with the screen video during preview WITHOUT
// hard-seeking every frame — seeking a compressed MP4 mid-playback stalls the
// decoder, which is what made the bubble freeze after a few frames. Instead:
//   • playing → let the webcam PLAY, and only nudge its playbackRate to gently
//     pull its clock toward the target (a soft phase-lock). Hard-seek ONLY on a
//     real discontinuity (segment jump, scrub, or a large gap it can't close).
//   • paused → snap to the exact mapped time (a single seek is fine when idle).
let _webcamSyncedSeg = -1;
function syncWebcamPreview() {
  const wv = editorState.webcamVideo;
  if (!wv || !editorState.webcam.enabled || !wv.duration || !wv.videoWidth) return;
  const target = clamp(webcamTimeFor(video.currentTime), 0, wv.duration);
  const seg = editorState.segments[playState.segIndex];
  const segSpeed = (seg && seg.speed) || 1;
  // Screen source advances at segSpeed; webcam time advances at segSpeed*ratio
  // (the duration rescale), so that's the base rate the webcam must run at.
  const ratio = (editorState.webcamDuration && editorState.duration)
    ? editorState.webcamDuration / editorState.duration : 1;
  const baseRate = segSpeed * ratio;

  if (playState.playing) {
    // Hard-seek only when the segment changed (a genuine jump) or drift is too
    // large for playbackRate to absorb in a reasonable time.
    const drift = wv.currentTime - target; // + = webcam ahead
    if (playState.segIndex !== _webcamSyncedSeg || Math.abs(drift) > 0.6) {
      try { wv.currentTime = target; } catch (_) {}
      _webcamSyncedSeg = playState.segIndex;
    }
    if (wv.paused) wv.play().catch(() => {});
    // Soft correction: run slightly slower/faster to erase small drift smoothly.
    const correction = clamp(-drift * 0.5, -0.25, 0.25);
    wv.playbackRate = clamp(baseRate + correction, 0.25, 4);
  } else {
    _webcamSyncedSeg = -1; // force a re-lock when playback resumes
    if (!wv.paused) wv.pause();
    if (Math.abs(wv.currentTime - target) > 0.03) {
      try { wv.currentTime = target; } catch (_) {}
    }
  }
}

// Play the recorded microphone narration in sync with the timeline so it's
// audible in the editor (mirrors the webcam sync). Gated on the same mic toggle
// + volume the export uses, so the preview matches the exported file. Speeds up
// on sped segments (Loom-style pitch shift), same as the export mix.
let _micSyncedSeg = -1;
function syncMicPreview() {
  const ma = editorState.micAudioEl;
  if (!ma || !ma.duration) return;
  // When the mic is disabled, keep it silent/paused.
  if (!editorState.micEnabled) {
    if (!ma.paused) ma.pause();
    _micSyncedSeg = -1;
    return;
  }
  ma.volume = clamp(typeof editorState.micVolume === 'number' ? editorState.micVolume : 1, 0, 1);
  const target = clamp(micTimeFor(video.currentTime), 0, ma.duration);
  const seg = editorState.segments[playState.segIndex];
  const segSpeed = (seg && seg.speed) || 1;
  const ratio = (editorState.micDuration && editorState.duration)
    ? editorState.micDuration / editorState.duration : 1;
  const baseRate = segSpeed * ratio;

  if (playState.playing) {
    const drift = ma.currentTime - target;
    if (playState.segIndex !== _micSyncedSeg || Math.abs(drift) > 0.6) {
      try { ma.currentTime = target; } catch (_) {}
      _micSyncedSeg = playState.segIndex;
    }
    if (ma.paused) ma.play().catch(() => {});
    const correction = clamp(-drift * 0.5, -0.25, 0.25);
    ma.playbackRate = clamp(baseRate + correction, 0.25, 4);
  } else {
    _micSyncedSeg = -1;
    if (!ma.paused) ma.pause();
    if (Math.abs(ma.currentTime - target) > 0.03) {
      try { ma.currentTime = target; } catch (_) {}
    }
  }
}
// so the user can hear what the export will contain without rendering it. We
// track the last source time seen per tick and play any click whose source
// time falls in the (prev, now] window of the CURRENT segment (so trimmed-away
// clicks stay silent, matching the export). Only active while playing.
let _lastClickScanT = -1;
function playLiveClicks(seg) {
  if (!editorState.clickSoundEnabled || !window.playClickSound) { _lastClickScanT = -1; return; }
  const clicks = editorState.clickTrack;
  if (!seg || !clicks || !clicks.length) return;
  const now = video.currentTime;
  const prev = _lastClickScanT;
  _lastClickScanT = now;
  // Reset on discontinuities (segment jump / scrub / rewind) — don't machine-gun.
  if (prev < 0 || now < prev || now - prev > 0.5) return;
  for (const clk of clicks) {
    const ct = (clk.t || 0) / 1000;
    if (ct > prev && ct <= now && ct >= seg.srcStart && ct <= seg.srcEnd) {
      window.playClickSound();
      break; // one blip per frame is plenty; avoids stacking on dense clicks
    }
  }
}

function setPlaying(p) {
  playState.playing = p;
  btnPlay.classList.toggle('hidden', p);
  btnPause.classList.toggle('hidden', !p);
  if (!p) _lastClickScanT = -1; // re-arm click scan on next play
}
function startPlayback() {
  const segs = editorState.segments;
  if (!segs.length) return;
  const seg = segs[playState.segIndex];
  if (!seg || video.currentTime < seg.srcStart || video.currentTime >= seg.srcEnd - 0.02) {
    // if at the very end, restart from the first segment
    if (playState.segIndex >= segs.length - 1 && video.currentTime >= seg.srcEnd - 0.02) {
      playState.segIndex = 0;
      video.currentTime = segs[0].srcStart;
    } else if (seg) {
      video.currentTime = clamp(video.currentTime, seg.srcStart, seg.srcEnd);
    }
  }
  video.play();
  setPlaying(true);
}
btnPlay.addEventListener('click', startPlayback);
btnPause.addEventListener('click', () => { video.pause(); setPlaying(false); });
window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.code === 'Space') { e.preventDefault(); playState.playing ? (video.pause(), setPlaying(false)) : startPlayback(); }
  else if (e.key === 's' || e.key === 'S') { splitAtPlayhead(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelected(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
  else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.shiftKey && e.key === 'z'))) { e.preventDefault(); redo(); }
  else if (e.key === '0') { view.scale = 1; view.x = 0; view.y = 0; applyViewZoom(); }
  else if (e.key === '+' || e.key === '=') { setViewScale(view.scale * 1.25); }
  else if (e.key === '-' || e.key === '_') { setViewScale(view.scale / 1.25); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepFrame(e.shiftKey ? -1 : -(1 / 30)); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepFrame(e.shiftKey ? 1 : (1 / 30)); }
  else if (e.key === 'Home') { e.preventDefault(); seekOutput(0); }
  else if (e.key === 'End') { e.preventDefault(); seekOutput(totalOut()); }
});

// Nudge the playhead along the OUTPUT timeline (seconds). Shift = 1s jumps.
function stepFrame(deltaOut) {
  if (playState.playing) { video.pause(); setPlaying(false); }
  const next = clamp(currentOutputTime() + deltaOut, 0, totalOut());
  seekOutput(next);
}

// ---------------------------------------------------------------------------
// Timeline rendering + interaction
// ---------------------------------------------------------------------------
let selectedSeg = -1;

function seekOutput(outT) {
  const { index, srcTime } = outputToSource(clamp(outT, 0, totalOut()));
  playState.segIndex = index;
  video.currentTime = srcTime;
}

function updatePlayhead(outT) {
  const total = totalOut() || 1;
  // Position over the segments area (which is inset 12px inside the timeline).
  const ratio = clamp(outT / total, 0, 1);
  const segW = segmentsEl.getBoundingClientRect().width;
  playhead.style.left = (ratio * segW) + 'px';
}

function renderTimeline() {
  const total = totalOut() || 1;
  segmentsEl.innerHTML = '';
  speedClipsEl.innerHTML = '';
  let acc = 0;
  editorState.segments.forEach((seg, i) => {
    const d = segOutDur(seg);
    const leftPct = (acc / total) * 100;
    const wPct = (d / total) * 100;

    const el = document.createElement('div');
    el.className = 'segment' + (i === selectedSeg ? ' selected' : '') + (seg.speed !== 1 ? ' sped' : '');
    el.style.left = leftPct + '%';
    el.style.width = wPct + '%';
    el.dataset.index = i;
    el.title = 'Segment ' + (i + 1) + ' · ' + fmt(seg.srcEnd - seg.srcStart) + ' source';

    const label = document.createElement('span');
    label.className = 'segment-label';
    label.textContent = (seg.speed !== 1 ? seg.speed + 'x · ' : '') + fmt(d);
    el.appendChild(label);

    // resize handles (adjust boundary shared with a contiguous neighbor)
    const lh = document.createElement('div');
    lh.className = 'seg-handle left';
    const rh = document.createElement('div');
    rh.className = 'seg-handle right';
    el.appendChild(lh);
    el.appendChild(rh);

    // speed control for sped segments
    if (seg.speed !== 1) {
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'speed-badge';
      badge.textContent = seg.speed + 'x';
      badge.title = 'Click to change speed';
      badge.addEventListener('click', (ev) => { ev.stopPropagation(); cycleSpeed(i); });
      el.appendChild(badge);
    }

    el.addEventListener('pointerdown', (ev) => onSegmentPointerDown(ev, i, lh, rh));
    segmentsEl.appendChild(el);
    acc += d;
  });
  timeTotal.textContent = fmt(total);
  btnDelete.disabled = selectedSeg < 0 || editorState.segments.length <= 1;
}

// Cycle a segment's speed through the presets.
function cycleSpeed(i) {
  const opts = [1, 1.5, 2, 4];
  const seg = editorState.segments[i];
  const idx = opts.indexOf(seg.speed);
  pushHistory();
  seg.speed = opts[(idx + 1) % opts.length];
  afterTimelineChange();
}

function segmentTimeFromEvent(e) {
  const rect = segmentsEl.getBoundingClientRect();
  const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
  return ratio * totalOut();
}

let dragMode = null; // 'move' | 'left' | 'right'
let dragInfo = null;

function onSegmentPointerDown(e, i, lh, rh) {
  selectedSeg = i;
  const seg = editorState.segments[i];
  const rectW = segmentsEl.getBoundingClientRect().width;
  const total = totalOut();

  if (e.target === lh) dragMode = 'left';
  else if (e.target === rh) dragMode = 'right';
  else dragMode = 'move';

  dragInfo = {
    index: i,
    startX: e.clientX,
    origSeg: { ...seg },
    prev: editorState.segments[i - 1] ? { ...editorState.segments[i - 1] } : null,
    next: editorState.segments[i + 1] ? { ...editorState.segments[i + 1] } : null,
    pxPerSec: rectW / (total || 1),
    moved: false,
  };
  segmentsEl.setPointerCapture(e.pointerId);
  renderTimeline();
  e.preventDefault();

  const move = (ev) => onSegmentDrag(ev);
  const up = (ev) => {
    segmentsEl.releasePointerCapture(e.pointerId);
    segmentsEl.removeEventListener('pointermove', move);
    segmentsEl.removeEventListener('pointerup', up);
    finishSegmentDrag(ev);
  };
  segmentsEl.addEventListener('pointermove', move);
  segmentsEl.addEventListener('pointerup', up);
}

function onSegmentDrag(e) {
  if (!dragInfo) return;
  const dxPx = e.clientX - dragInfo.startX;
  if (Math.abs(dxPx) > 3) dragInfo.moved = true;
  const segs = editorState.segments;
  const i = dragInfo.index;
  const seg = segs[i];

  if (dragMode === 'left' && dragInfo.prev &&
      Math.abs(dragInfo.prev.srcEnd - dragInfo.origSeg.srcStart) < 1e-6) {
    // move shared source boundary with the previous (contiguous) segment
    const dSrc = (dxPx / dragInfo.pxPerSec) * (seg.speed || 1);
    let b = dragInfo.origSeg.srcStart + dSrc;
    b = clamp(b, segs[i - 1].srcStart + 0.05, dragInfo.origSeg.srcEnd - 0.05);
    segs[i - 1].srcEnd = b;
    seg.srcStart = b;
    renderTimeline();
  } else if (dragMode === 'right' && dragInfo.next &&
      Math.abs(dragInfo.next.srcStart - dragInfo.origSeg.srcEnd) < 1e-6) {
    const dSrc = (dxPx / dragInfo.pxPerSec) * (seg.speed || 1);
    let b = dragInfo.origSeg.srcEnd + dSrc;
    b = clamp(b, dragInfo.origSeg.srcStart + 0.05, segs[i + 1].srcEnd - 0.05);
    seg.srcEnd = b;
    segs[i + 1].srcStart = b;
    renderTimeline();
  } else if (dragMode === 'right' && !dragInfo.next) {
    // last segment right edge — pure trim of source end
    const dSrc = (dxPx / dragInfo.pxPerSec) * (seg.speed || 1);
    seg.srcEnd = clamp(dragInfo.origSeg.srcEnd + dSrc, dragInfo.origSeg.srcStart + 0.05, editorState.duration);
    renderTimeline();
  } else if (dragMode === 'left' && !dragInfo.prev) {
    const dSrc = (dxPx / dragInfo.pxPerSec) * (seg.speed || 1);
    seg.srcStart = clamp(dragInfo.origSeg.srcStart + dSrc, 0, dragInfo.origSeg.srcEnd - 0.05);
    renderTimeline();
  }
}

function finishSegmentDrag(e) {
  const info = dragInfo;
  dragInfo = null;
  const mode = dragMode;
  dragMode = null;
  if (!info) return;

  if (mode === 'move' && !info.moved) {
    // treat as a click: scrub to this point
    seekOutput(segmentTimeFromEvent(e));
    return;
  }
  if (mode === 'move' && info.moved) {
    // reorder: drop onto whichever segment slot the pointer is over
    const target = segmentIndexAtX(e.clientX);
    if (target >= 0 && target !== info.index) {
      pushHistory();
      const [moved] = editorState.segments.splice(info.index, 1);
      editorState.segments.splice(target, 0, moved);
      selectedSeg = target;
    }
    afterTimelineChange();
    return;
  }
  // resize committed — record the pre-drag state for undo, then finalize.
  history.past.push(restorePreDrag(info, mode));
  if (history.past.length > 100) history.past.shift();
  history.future.length = 0;
  afterTimelineChange();
}

// Rebuild the pre-drag segments array for the undo snapshot.
function restorePreDrag(info, mode) {
  const snap = snapshot();
  snap[info.index] = { ...info.origSeg };
  if (mode === 'left' && info.prev) snap[info.index - 1] = { ...info.prev };
  if (mode === 'right' && info.next) snap[info.index + 1] = { ...info.next };
  return snap;
}

function segmentIndexAtX(clientX) {
  const rect = segmentsEl.getBoundingClientRect();
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
  const t = ratio * totalOut();
  return outputToSource(t).index;
}

// ---------------------------------------------------------------------------
// Timeline toolbar actions
// ---------------------------------------------------------------------------
function splitAtPlayhead() {
  const outT = currentOutputTime();
  const { index, srcTime } = outputToSource(outT);
  const seg = editorState.segments[index];
  if (!seg) return;
  if (srcTime <= seg.srcStart + 0.05 || srcTime >= seg.srcEnd - 0.05) return;
  pushHistory();
  const right = { srcStart: srcTime, srcEnd: seg.srcEnd, speed: seg.speed };
  seg.srcEnd = srcTime;
  editorState.segments.splice(index + 1, 0, right);
  selectedSeg = index + 1;
  afterTimelineChange();
}

function deleteSelected() {
  if (selectedSeg < 0 || editorState.segments.length <= 1) return;
  pushHistory();
  editorState.segments.splice(selectedSeg, 1);
  selectedSeg = -1;
  afterTimelineChange();
}

function addSpeedSegment() {
  // split at playhead and mark the piece starting there as 2x
  const outT = currentOutputTime();
  const { index, srcTime } = outputToSource(outT);
  const seg = editorState.segments[index];
  if (!seg) return;
  pushHistory();
  let target = index;
  if (srcTime > seg.srcStart + 0.05 && srcTime < seg.srcEnd - 0.05) {
    const right = { srcStart: srcTime, srcEnd: seg.srcEnd, speed: seg.speed };
    seg.srcEnd = srcTime;
    editorState.segments.splice(index + 1, 0, right);
    target = index + 1;
  }
  editorState.segments[target].speed = 2;
  selectedSeg = target;
  afterTimelineChange();
}

function resetTimeline() {
  pushHistory();
  editorState.segments = [{ srcStart: 0, srcEnd: editorState.duration || 0, speed: 1 }];
  playState.segIndex = 0;
  selectedSeg = -1;
  video.currentTime = 0;
  afterTimelineChange();
}

btnSplit.addEventListener('click', splitAtPlayhead);
btnDelete.addEventListener('click', deleteSelected);
btnAddSpeed.addEventListener('click', addSpeedSegment);
btnResetTimeline.addEventListener('click', resetTimeline);
btnUndo.addEventListener('click', undo);
btnRedo.addEventListener('click', redo);

// playhead drag (scrub)
playhead.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  playhead.setPointerCapture(e.pointerId);
  const move = (ev) => seekOutput(segmentTimeFromEvent(ev));
  const up = () => {
    playhead.releasePointerCapture(e.pointerId);
    playhead.removeEventListener('pointermove', move);
    playhead.removeEventListener('pointerup', up);
  };
  playhead.addEventListener('pointermove', move);
  playhead.addEventListener('pointerup', up);
});

// Click on empty timeline track to seek there (ignore clicks on segments,
// their handles, and the speed badge — those have their own behavior).
segmentsEl.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.segment') || e.target.closest('.seg-handle') ||
      e.target.closest('.speed-badge')) return;
  seekOutput(segmentTimeFromEvent(e));
});

// ---------------------------------------------------------------------------
// Right-panel control wiring
// ---------------------------------------------------------------------------
aspectSel.addEventListener('change', () => { editorState.aspect = aspectSel.value; resizeCanvas(); });

bgModeBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    editorState.bgMode = btn.dataset.mode;
    bgModeBtns.forEach((b) => b.classList.toggle('active', b === btn));
    Object.entries(bgPanels).forEach(([mode, panel]) => {
      if (panel) panel.classList.toggle('hidden', mode !== editorState.bgMode);
    });
  });
});

swatches.forEach((sw) => {
  sw.addEventListener('click', () => {
    editorState.gradientIndex = Number(sw.dataset.gradient);
    swatches.forEach((s) => s.classList.toggle('active', s === sw));
  });
});

// build real wallpaper swatches
WALLPAPER_FILES.forEach((w, i) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wallpaper-swatch' + (i === 0 ? ' active' : '');
  btn.dataset.wallpaper = i;
  btn.setAttribute('aria-label', w.label);
  btn.title = w.label;
  const thumb = document.createElement('img');
  thumb.className = 'wallpaper-thumb';
  thumb.loading = 'lazy';
  thumb.src = '../backgrounds/' + w.file;
  thumb.alt = w.label;
  btn.appendChild(thumb);
  btn.addEventListener('click', () => {
    editorState.wallpaperIndex = i;
    wallpaperSwatchesEl.querySelectorAll('.wallpaper-swatch').forEach((s) => s.classList.remove('active'));
    btn.classList.add('active');
  });
  wallpaperSwatchesEl.appendChild(btn);
});

colorInput.addEventListener('input', () => { editorState.color = colorInput.value; });

btnCustomImage.addEventListener('click', () => customImageInput.click());
customImageInput.addEventListener('change', () => {
  const file = customImageInput.files[0];
  if (!file) return;
  customImageName.textContent = file.name;
  const img = new Image();
  img.onload = () => { editorState.customImage = img; };
  img.src = URL.createObjectURL(file);
});

function bindSlider(slider, label, key, suffix, isFloat) {
  const apply = () => {
    const v = isFloat ? parseFloat(slider.value) : parseInt(slider.value, 10);
    editorState[key] = v;
    if (label) label.textContent = suffix === 'x' ? v + 'x' : (suffix ? v + suffix : v);
  };
  slider.addEventListener('input', apply);
  apply();
}
bindSlider(paddingSlider, paddingValue, 'padding', 'px');
bindSlider(radiusSlider, radiusValue, 'radius', 'px');
bindSlider(shadowBlurSlider, shadowBlurValue, 'shadowBlur', 'px');
bindSlider(zoomLevelSlider, zoomLevelValue, 'zoomLevel', 'x', true);
bindSlider(smoothnessSlider, smoothnessValue, 'smoothness', '', true);

shadowToggle.addEventListener('change', () => { editorState.shadow = shadowToggle.checked; });
autoZoomToggle.addEventListener('change', () => { editorState.autoZoom = autoZoomToggle.checked; });
editorState.shadow = shadowToggle.checked;
editorState.autoZoom = autoZoomToggle.checked;

// cursor + click controls
cursorEnabledToggle.addEventListener('change', () => { editorState.cursorEnabled = cursorEnabledToggle.checked; });
cursorShapeSel.addEventListener('change', () => { editorState.cursorShape = cursorShapeSel.value; });
cursorSizeSel.addEventListener('change', () => { editorState.cursorSize = cursorSizeSel.value; });
cursorSmoothToggle.addEventListener('change', () => { editorState.cursorSmooth = cursorSmoothToggle.checked; });
cursorShadowToggle.addEventListener('change', () => { editorState.cursorShadow = cursorShadowToggle.checked; });
clickStyleSel.addEventListener('change', () => { editorState.clickStyle = clickStyleSel.value; });
clickForceSel.addEventListener('change', () => { editorState.clickForce = clickForceSel.value; });

editorState.cursorEnabled = cursorEnabledToggle.checked;
editorState.cursorShape = cursorShapeSel.value;
editorState.cursorSize = cursorSizeSel.value;
editorState.cursorSmooth = cursorSmoothToggle.checked;
editorState.cursorShadow = cursorShadowToggle.checked;
editorState.clickStyle = clickStyleSel.value;
editorState.clickForce = clickForceSel.value;

// audio controls (click sounds + mic) — both optional and independent.
function pct(v) { return Math.round(v * 100) + '%'; }
clickSoundEnabledToggle.addEventListener('change', () => { editorState.clickSoundEnabled = clickSoundEnabledToggle.checked; });
clickSoundStyleSel.addEventListener('change', () => { editorState.clickSoundStyle = clickSoundStyleSel.value; });
clickSoundVolumeSlider.addEventListener('input', () => {
  editorState.clickSoundVolume = parseFloat(clickSoundVolumeSlider.value);
  clickSoundVolumeValue.textContent = pct(editorState.clickSoundVolume);
});
// Preview the click sound when the style changes or the Test button is clicked.
clickSoundStyleSel.addEventListener('change', () => {
  if (window.playClickSound) window.playClickSound(editorState.clickSoundStyle, editorState.clickSoundVolume);
});
const clickSoundTestBtn = document.getElementById('click-sound-test');
if (clickSoundTestBtn) {
  clickSoundTestBtn.addEventListener('click', () => {
    if (window.playClickSound) window.playClickSound(editorState.clickSoundStyle, editorState.clickSoundVolume);
  });
}
micEnabledToggle.addEventListener('change', () => { editorState.micEnabled = micEnabledToggle.checked; });
micVolumeSlider.addEventListener('input', () => {
  editorState.micVolume = parseFloat(micVolumeSlider.value);
  micVolumeValue.textContent = pct(editorState.micVolume);
});
editorState.clickSoundEnabled = clickSoundEnabledToggle.checked;
editorState.clickSoundStyle = clickSoundStyleSel.value;
editorState.clickSoundVolume = parseFloat(clickSoundVolumeSlider.value);
editorState.micEnabled = micEnabledToggle.checked;
editorState.micVolume = parseFloat(micVolumeSlider.value);
clickSoundVolumeValue.textContent = pct(editorState.clickSoundVolume);
micVolumeValue.textContent = pct(editorState.micVolume);

// The mic toggle is only meaningful when a mic/webcam recording exists. When
// one does, default it ON so recorded narration is included (and audible in
// preview) without the user having to discover the toggle.
if (!mediaAudioPath) {
  micEnabledToggle.disabled = true;
  micVolumeSlider.disabled = true;
  micEnabledToggle.checked = false;
  editorState.micEnabled = false;
  micHint.textContent = 'No microphone was recorded.';
} else {
  micEnabledToggle.checked = true;
  editorState.micEnabled = true;
  micHint.textContent = 'Plays during preview and is mixed into the export.';
}

// webcam PiP controls — only shown when a webcam recording exists.
if (editorState.webcamVideo) {
  webcamSection.hidden = false;
  webcamEnabledToggle.addEventListener('change', () => { editorState.webcam.enabled = webcamEnabledToggle.checked; });
  webcamShapeSel.addEventListener('change', () => { editorState.webcam.shape = webcamShapeSel.value; });
  // Corner presets set the free-drag center to a nudged-in corner (0.16 / 0.84).
  const CORNER_XY = { tl: [0.16, 0.16], tr: [0.84, 0.16], bl: [0.16, 0.84], br: [0.84, 0.84], c: [0.5, 0.5] };
  webcamPosBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const xy = CORNER_XY[btn.dataset.pos] || CORNER_XY.br;
      editorState.webcam.x = xy[0];
      editorState.webcam.y = xy[1];
    });
  });
  webcamSizeSlider.addEventListener('input', () => {
    editorState.webcam.size = parseInt(webcamSizeSlider.value, 10);
    webcamSizeValue.textContent = editorState.webcam.size + '%';
  });
  webcamMirrorToggle.addEventListener('change', () => { editorState.webcam.mirror = webcamMirrorToggle.checked; });
  // sync initial control state with editorState defaults
  webcamEnabledToggle.checked = editorState.webcam.enabled;
  webcamShapeSel.value = editorState.webcam.shape;
  webcamSizeSlider.value = editorState.webcam.size;
  webcamSizeValue.textContent = editorState.webcam.size + '%';
  webcamMirrorToggle.checked = editorState.webcam.mirror;
}

// Expose timeline helpers for the exporter + audio builder.
window.timeline = { totalOut, outputToSource, sourceToOutputs, segOutDur, segOutStart };

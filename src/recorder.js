// Recorder UI — drives the ffmpeg recording engine in the main process via IPC.
// Recording captures the screen WITHOUT the OS cursor (ffmpeg gdigrab
// -draw_mouse 0) while the real cursor stays visible on screen; the editor
// later draws a styled cursor from the sampled positions. This fixes the
// "two cursors in the recording" bug.

let selectedSourceId = null;
let recState = 'idle'; // 'idle' | 'recording' | 'paused'
let busy = false;      // guards against double-clicks during async IPC
let timerInterval = null;
let startTime = 0;     // Date.now() of the current active stretch
let activeMs = 0;      // accumulated active (unpaused) ms

// Webcam / mic capture (optional PiP + narration). Runs a MediaRecorder in
// lockstep with the main-process ffmpeg segments: start on record, pause/resume
// with the same buttons, stop on stop. Both pipelines drop paused time, so the
// recorded shapes line up (the editor first-order-corrects residual drift by
// rescaling on total duration).
const media = {
  stream: null,       // active getUserMedia MediaStream
  recorder: null,     // MediaRecorder writing to webm
  chunks: [],         // collected Blob parts
  stopPromise: null,  // resolves with the assembled Blob on recorder 'stop'
  hasVideo: false,    // a webcam track was captured (drives PiP)
  hasAudio: false,    // a mic track was captured (drives narration)
};

const sourceSelect = document.getElementById('source-select');
const webcamSelect = document.getElementById('webcam-select');
const micSelect = document.getElementById('mic-select');
const statusEl = document.getElementById('status');
const timerEl = document.getElementById('timer');
const btnRecord = document.getElementById('btn-record');
const btnPause = document.getElementById('btn-pause');
const btnResume = document.getElementById('btn-resume');
const btnStop = document.getElementById('btn-stop');

async function loadSources() {
  try {
    const sources = await api.getSources();
    // Window capture is only offered on Windows (main.js filters get-sources on
    // other platforms), so the placeholder reflects what's actually selectable.
    const placeholder = api.platform === 'win32'
      ? 'Select a screen or window...'
      : 'Select a screen...';
    sourceSelect.innerHTML = `<option value="">${placeholder}</option>`;
    sources.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name;
      sourceSelect.appendChild(opt);
    });
    sourceSelect.disabled = false;
  } catch (err) {
    console.error('Failed to get sources:', err);
    setStatus('Failed to load sources', 'idle');
  }
}

// Populate the webcam + mic device dropdowns. Device labels are only exposed
// after the user has granted media permission at least once; before that the
// options show generic names, which is fine — the deviceId still works.
async function loadMediaDevices() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, noneLabel, namePrefix) => {
      const current = sel.value;
      sel.innerHTML = `<option value="">${noneLabel}</option>`;
      devices.filter((d) => d.kind === kind).forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `${namePrefix} ${i + 1}`;
        sel.appendChild(opt);
      });
      // preserve the prior selection if the device is still present
      if (current && [...sel.options].some((o) => o.value === current)) sel.value = current;
    };
    fill(webcamSelect, 'videoinput', 'No webcam', 'Camera');
    fill(micSelect, 'audioinput', 'No microphone', 'Microphone');
  } catch (err) {
    console.warn('Failed to enumerate media devices:', err);
  }
}
// Re-enumerate when devices change (plug/unplug) so labels/options stay fresh.
if (navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', loadMediaDevices);
}

// Open the webcam/mic stream and start a MediaRecorder. Called at record start
// only when a webcam and/or mic is selected. Throws on permission denial so the
// record handler can surface the reason.
async function startMediaCapture() {
  const camId = webcamSelect.value;
  const micId = micSelect.value;
  if (!camId && !micId) return;

  // macOS: trigger the TCC prompts up front (no-op on Windows/Linux).
  const kinds = [];
  if (camId) kinds.push('camera');
  if (micId) kinds.push('microphone');
  try { await api.requestMediaAccess(kinds); } catch (_) {}

  const constraints = {
    video: camId ? { deviceId: { exact: camId } } : false,
    audio: micId ? { deviceId: { exact: micId } } : false,
  };
  media.stream = await navigator.mediaDevices.getUserMedia(constraints);
  media.hasVideo = media.stream.getVideoTracks().length > 0;
  media.hasAudio = media.stream.getAudioTracks().length > 0;
  media.chunks = [];
  // Prefer VP9/Opus, fall back to whatever the platform supports.
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  media.recorder = new MediaRecorder(media.stream, mime ? { mimeType: mime } : undefined);
  media.recorder.ondataavailable = (e) => { if (e.data && e.data.size) media.chunks.push(e.data); };
  media.stopPromise = new Promise((resolve) => {
    media.recorder.onstop = () => resolve(new Blob(media.chunks, { type: 'video/webm' }));
  });
  media.recorder.start();
  // Refresh the dropdown labels now that permission has been granted.
  loadMediaDevices();
}

// Stop the MediaRecorder, tear down the stream, persist the blob, and return
// the editor paths (or null when nothing was captured / it was empty).
async function finishMediaCapture() {
  if (!media.recorder) return null;
  // Snapshot which tracks were captured before stopMediaStream() clears them.
  const hasVideo = media.hasVideo;
  const hasAudio = media.hasAudio;
  let paths = null;
  try {
    if (media.recorder.state !== 'inactive') media.recorder.stop();
    const blob = await media.stopPromise;
    if (blob && blob.size) {
      const buf = await blob.arrayBuffer();
      // hasVideo tells main whether to transcode a seekable PiP MP4 (skip it for
      // mic-only recordings, which have no video track).
      paths = await api.saveWebcamMedia(buf, hasVideo);
    }
  } catch (err) {
    console.warn('Failed to save webcam media:', err);
  } finally {
    stopMediaStream();
  }
  if (paths) { paths.hasVideo = hasVideo; paths.hasAudio = hasAudio; }
  return paths;
}

// Release camera/mic hardware and clear recorder state.
function stopMediaStream() {
  if (media.stream) {
    media.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
  }
  media.stream = null;
  media.recorder = null;
  media.chunks = [];
  media.stopPromise = null;
  media.hasVideo = false;
  media.hasAudio = false;
}

sourceSelect.addEventListener('change', () => {
  selectedSourceId = sourceSelect.value;
  updateButtonStates();
});

btnRecord.addEventListener('click', async () => {
  if (!selectedSourceId || recState !== 'idle' || busy) return;
  busy = true;
  try {
    // Open the webcam/mic BEFORE the screen so a permission denial aborts
    // cleanly without a running ffmpeg segment to unwind.
    await startMediaCapture();
    await api.startRecording(selectedSourceId);
    recState = 'recording';
    activeMs = 0;
    startTime = Date.now();
    startTimer();
    setStatus('Recording', 'recording');
  } catch (err) {
    console.error('Recording failed:', err);
    stopMediaStream(); // release camera/mic if the screen start (or getUserMedia) failed
    // Surface the actual reason (e.g. unsupported window capture, denied
    // camera/mic) rather than a generic message, so the user knows what to do.
    setStatus(err && err.message ? err.message.replace(/^Error:\s*/, '') : 'Recording failed', 'idle');
  } finally {
    busy = false;
    updateButtonStates();
  }
});

btnPause.addEventListener('click', async () => {
  if (recState !== 'recording' || busy) return;
  busy = true;
  try {
    await api.pauseRecording();
    if (media.recorder && media.recorder.state === 'recording') media.recorder.pause();
    activeMs += Date.now() - startTime;
    recState = 'paused';
    stopTimer();
    setStatus('Paused', 'paused');
  } catch (err) {
    console.error('Pause failed:', err);
  } finally {
    busy = false;
    updateButtonStates();
  }
});

btnResume.addEventListener('click', async () => {
  if (recState !== 'paused' || busy) return;
  busy = true;
  try {
    await api.resumeRecording();
    if (media.recorder && media.recorder.state === 'paused') media.recorder.resume();
    recState = 'recording';
    startTime = Date.now();
    startTimer();
    setStatus('Recording', 'recording');
  } catch (err) {
    console.error('Resume failed:', err);
  } finally {
    busy = false;
    updateButtonStates();
  }
});

btnStop.addEventListener('click', async () => {
  if (recState === 'idle' || busy) return;
  busy = true;
  stopTimer();
  setStatus('Processing...', 'paused');
  updateButtonStates();
  try {
    // Stop the screen recording and the webcam/mic capture in parallel; both
    // return their persisted file paths (media may be null if none selected).
    const [{ videoPath, cursorPath, clickPath }, mediaPaths] = await Promise.all([
      api.stopRecording(),
      finishMediaCapture(),
    ]);
    await api.openEditor(
      videoPath, cursorPath, clickPath,
      // Only pass a PiP video path when a webcam track was actually captured,
      // and an audio path only when a mic track was captured.
      (mediaPaths && mediaPaths.hasVideo) ? mediaPaths.mediaVideoPath : '',
      (mediaPaths && mediaPaths.hasAudio) ? mediaPaths.mediaWebmPath : '',
    );
    recState = 'idle';
    resetUI();
  } catch (err) {
    console.error('Stop failed:', err);
    stopMediaStream();
    setStatus('Failed to save recording', 'idle');
    recState = 'idle';
  } finally {
    busy = false;
    updateButtonStates();
  }
});

function startTimer() {
  timerInterval = setInterval(updateTimer, 100);
  updateTimer();
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function updateTimer() {
  const elapsed = activeMs + (recState === 'recording' ? Date.now() - startTime : 0);
  const secs = Math.floor(elapsed / 1000);
  const mins = Math.floor(secs / 60);
  const remainingSecs = secs % 60;
  timerEl.textContent = `${mins.toString().padStart(2, '0')}:${remainingSecs.toString().padStart(2, '0')}`;
}

function setStatus(text, type) {
  statusEl.textContent = text;
  statusEl.className = `status ${type}`;
}

function updateButtonStates() {
  const hasSource = !!selectedSourceId;
  const isRecording = recState === 'recording';
  const isPausedState = recState === 'paused';
  const isActive = isRecording || isPausedState;

  btnRecord.disabled = !hasSource || isActive || busy;
  btnPause.disabled = !isRecording || busy;
  btnResume.disabled = !isPausedState || busy;
  btnStop.disabled = !isActive || busy;
  sourceSelect.disabled = isActive || busy;
  // Device choice is locked in once capture starts.
  webcamSelect.disabled = isActive || busy;
  micSelect.disabled = isActive || busy;
}

function resetUI() {
  selectedSourceId = null;
  sourceSelect.value = '';
  activeMs = 0;
  stopTimer();
  timerEl.textContent = '00:00';
  setStatus('Ready to record', 'idle');
  updateButtonStates();
}

loadSources();
loadMediaDevices();

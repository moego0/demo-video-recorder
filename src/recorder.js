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

const sourceSelect = document.getElementById('source-select');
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

sourceSelect.addEventListener('change', () => {
  selectedSourceId = sourceSelect.value;
  updateButtonStates();
});

btnRecord.addEventListener('click', async () => {
  if (!selectedSourceId || recState !== 'idle' || busy) return;
  busy = true;
  try {
    await api.startRecording(selectedSourceId);
    recState = 'recording';
    activeMs = 0;
    startTime = Date.now();
    startTimer();
    setStatus('Recording', 'recording');
  } catch (err) {
    console.error('Recording failed:', err);
    // Surface the actual reason (e.g. unsupported window capture) rather than a
    // generic message, so the user knows what to do.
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
    const { videoPath, cursorPath, clickPath } = await api.stopRecording();
    await api.openEditor(videoPath, cursorPath, clickPath);
    recState = 'idle';
    resetUI();
  } catch (err) {
    console.error('Stop failed:', err);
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

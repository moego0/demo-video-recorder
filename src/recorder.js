let mediaRecorder = null;
let recordedChunks = [];
let selectedSourceId = null;
let timerInterval = null;
let startTime = 0;
let pausedTime = 0;
let isPaused = false;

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
    sourceSelect.innerHTML = '<option value="">Select a screen or window...</option>';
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

// Acquire a screen-capture stream WITHOUT the OS cursor. getDisplayMedia with
// cursor:'never' asks Chromium to omit the real cursor from the frames; the
// main-process request handler grants the pre-selected source. Falls back to
// the legacy getUserMedia path (which always includes the cursor) if the
// newer API is unavailable so recording still works.
async function getCaptureStream(sourceId) {
  await api.setCaptureSource(sourceId);
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: { cursor: 'never', frameRate: 30 },
    });
    return stream;
  } catch (err) {
    console.warn('getDisplayMedia(cursor:never) failed, falling back:', err.message);
    return navigator.mediaDevices.getUserMedia({
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
        },
      },
    });
  }
}

btnRecord.addEventListener('click', async () => {
  if (!selectedSourceId) return;

  try {
    const stream = await getCaptureStream(selectedSourceId);

    mediaRecorder = new MediaRecorder(stream, {
      mimeType: 'video/webm;codecs=vp9',
      videoBitsPerSecond: 8000000,
    });

    recordedChunks = [];
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      const blob = new Blob(recordedChunks, { type: 'video/webm' });
      const arrayBuffer = await blob.arrayBuffer();
      const track = await api.stopCursorCapture();
      const cursorTrack = track && track.cursor ? track.cursor : (Array.isArray(track) ? track : []);
      const clickTrack = track && track.clicks ? track.clicks : [];
      const { videoPath, cursorPath, clickPath } = await api.saveRecording(arrayBuffer, cursorTrack, clickTrack);
      await api.openEditor(videoPath, cursorPath, clickPath);
      resetUI();
    };

    mediaRecorder.start(100);
    await api.startCursorCapture();

    startTime = Date.now();
    pausedTime = 0;
    isPaused = false;
    startTimer();

    setStatus('Recording', 'recording');
    updateButtonStates();
  } catch (err) {
    console.error('Recording failed:', err);
    setStatus('Recording failed', 'idle');
  }
});

btnPause.addEventListener('click', () => {
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.pause();
    isPaused = true;
    pausedTime = Date.now() - startTime;
    stopTimer();
    setStatus('Paused', 'paused');
    updateButtonStates();
  }
});

btnResume.addEventListener('click', () => {
  if (mediaRecorder && mediaRecorder.state === 'paused') {
    mediaRecorder.resume();
    isPaused = false;
    startTime = Date.now() - pausedTime;
    startTimer();
    setStatus('Recording', 'recording');
    updateButtonStates();
  }
});

btnStop.addEventListener('click', () => {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    stopTimer();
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
  const elapsed = isPaused ? pausedTime : Date.now() - startTime;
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
  const isRecording = mediaRecorder && mediaRecorder.state === 'recording';
  const isPausedState = mediaRecorder && mediaRecorder.state === 'paused';
  const isActive = isRecording || isPausedState;

  btnRecord.disabled = !hasSource || isActive;
  btnPause.disabled = !isRecording;
  btnResume.disabled = !isPausedState;
  btnStop.disabled = !isActive;
  sourceSelect.disabled = isActive;
}

function resetUI() {
  mediaRecorder = null;
  recordedChunks = [];
  selectedSourceId = null;
  sourceSelect.value = '';
  stopTimer();
  timerEl.textContent = '00:00';
  setStatus('Ready to record', 'idle');
  updateButtonStates();
}

loadSources();
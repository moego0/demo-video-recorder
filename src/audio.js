// Mouse Studio — export audio builder.
//
// Renders an optional audio track for the export by mixing two independent,
// user-toggleable sources onto the OUTPUT timeline (the trimmed / reordered /
// sped segment sequence, not the raw source):
//   1. Microphone narration — decoded from the recording's webm (Opus) and
//      re-assembled segment-by-segment so it stays aligned with the edited video.
//   2. Synthesized click sounds — a short Web Audio blip per captured click,
//      placed at each click's output time.
//
// window.buildExportAudio({ fps }) → Promise<ArrayBuffer|null>
//   Returns a 16-bit PCM WAV ArrayBuffer, or null when both sources are off /
//   there is nothing to render (the exporter then produces a video-only file).
(function () {
  const SAMPLE_RATE = 48000;

  // Recorded click sample (shipped in assets/). Selected via the 'real' style.
  // Fetched once as raw bytes, then decoded lazily per AudioContext (the offline
  // export context and the live preview context each need their own decode at
  // their own sample rate). decodeAudioData detaches the ArrayBuffer, so we
  // decode a fresh slice() copy each time and keep the raw bytes cached.
  const CLICK_SAMPLE_URL = '../assets/mouseclick.mp3';
  let _sampleBytes = null;                 // cached raw mp3 ArrayBuffer
  const _sampleByCtx = new WeakMap();      // ctx -> Promise<AudioBuffer>

  async function loadSampleBytes() {
    if (_sampleBytes) return _sampleBytes;
    const resp = await fetch(CLICK_SAMPLE_URL);
    if (!resp.ok) throw new Error('click sample HTTP ' + resp.status);
    _sampleBytes = await resp.arrayBuffer();
    return _sampleBytes;
  }

  // Decode (and cache) the click sample for a given context.
  function getSampleBuffer(ctx) {
    let p = _sampleByCtx.get(ctx);
    if (p) return p;
    p = loadSampleBytes().then((bytes) => ctx.decodeAudioData(bytes.slice(0)));
    _sampleByCtx.set(ctx, p);
    return p;
  }

  // Schedule the recorded sample as a one-shot at output time `at` (sec).
  function scheduleSampleAt(ctx, dest, at, buffer) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(dest);
    src.start(at);
  }

  // Main entry — builds the mixed track. Returns { buffer, warnings } where
  // buffer is a 16-bit PCM WAV ArrayBuffer (or null when there's nothing to
  // mix), and warnings is a list of human-readable problems (e.g. mic decode
  // failed) so the export UI can tell the user instead of failing silently.
  async function buildExportAudio() {
    const st = window.editorState;
    const tl = window.timeline;
    if (!st || !tl) return { buffer: null, warnings: [] };

    const totalOut = tl.totalOut ? tl.totalOut() : 0;
    if (!(totalOut > 0)) return { buffer: null, warnings: [] };

    const wantClicks = !!st.clickSoundEnabled && (st.clickTrack || []).length > 0;
    const wantMic = !!st.micEnabled && !!st.webcamAudioPath;
    if (!wantClicks && !wantMic) return { buffer: null, warnings: [] };

    const length = Math.ceil(totalOut * SAMPLE_RATE);
    const ctx = new OfflineAudioContext(2, length, SAMPLE_RATE);

    const warnings = [];
    let scheduledAnything = false;

    if (wantMic) {
      try {
        const n = await scheduleMic(ctx, st, tl);
        if (n > 0) scheduledAnything = true;
        else warnings.push('Microphone track was empty — narration not added.');
      } catch (err) {
        warnings.push('Microphone could not be decoded (' + (err && err.message || 'unknown') + ') — exported without narration.');
      }
    }
    if (wantClicks) {
      try {
        await scheduleClicks(ctx, st, tl);
        scheduledAnything = true;
      } catch (err) {
        warnings.push('Click sounds failed: ' + (err && err.message || 'unknown'));
      }
    }

    if (!scheduledAnything) return { buffer: null, warnings };

    const rendered = await ctx.startRendering();
    return { buffer: encodeWav(rendered), warnings };
  }

  // ---- Microphone: re-assemble the decoded buffer onto the output timeline ----
  // Returns the number of segments scheduled (0 if the track was empty/silent).
  async function scheduleMic(ctx, st, tl) {
    // Fetch + decode the original webm (Opus). Chromium decodes Opus-in-WebM.
    const url = fileURL(st.webcamAudioPath);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('narration file HTTP ' + resp.status);
    const encoded = await resp.arrayBuffer();
    if (!encoded || !encoded.byteLength) throw new Error('narration file is empty');
    const buffer = await ctx.decodeAudioData(encoded);
    if (!buffer || !buffer.duration) throw new Error('no audio in narration file');

    // Screen-source time → webcam-audio time uses the same duration-ratio
    // rescale as the PiP video (webcamTimeFor), so audio and picture stay
    // aligned with each other and with the cursor/click tracks.
    const ratio = (buffer.duration && st.duration) ? (buffer.duration / st.duration) : 1;
    const micGain = ctx.createGain();
    micGain.gain.value = (typeof st.micVolume === 'number') ? st.micVolume : 1;
    micGain.connect(ctx.destination);

    const segs = st.segments || [];
    let scheduled = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const outStart = tl.segOutStart(i);
      const outDur = tl.segOutDur(seg);
      if (!(outDur > 0)) continue;

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = seg.speed || 1; // Loom-style pitch shift on sped segments

      // Per-segment gain node for short fades that hide boundary clicks.
      const g = ctx.createGain();
      const audioOffset = clamp(seg.srcStart * ratio, 0, buffer.duration);
      const fade = Math.min(0.005, outDur / 2);
      g.gain.setValueAtTime(0, outStart);
      g.gain.linearRampToValueAtTime(1, outStart + fade);
      g.gain.setValueAtTime(1, outStart + outDur - fade);
      g.gain.linearRampToValueAtTime(0, outStart + outDur);

      src.connect(g);
      g.connect(micGain);
      // stop() is in OUTPUT/context time, so it's unambiguous regardless of
      // playbackRate (unlike start()'s duration arg).
      src.start(outStart, audioOffset);
      src.stop(outStart + outDur);
      scheduled++;
    }
    return scheduled;
  }

  // ---- Click sounds: one blip per click, at its output time -----------------
  async function scheduleClicks(ctx, st, tl) {
    const clicks = st.clickTrack || [];
    const style = st.clickSoundStyle || 'soft';
    const master = ctx.createGain();
    master.gain.value = (typeof st.clickSoundVolume === 'number') ? st.clickSoundVolume : 0.7;
    master.connect(ctx.destination);

    // The 'real' style plays the recorded sample; others are synthesized.
    let sampleBuf = null;
    if (style === 'real') {
      try {
        sampleBuf = await getSampleBuffer(ctx);
      } catch (err) {
        console.warn('Click sample unavailable, falling back to synth:', err && err.message);
      }
    }

    for (const clk of clicks) {
      const srcT = (clk.t || 0) / 1000; // click times are ms of screen-source time
      // A click can map to zero (trimmed) or several (reordered/duplicated)
      // output times — emit a blip at each.
      const outs = tl.sourceToOutputs ? tl.sourceToOutputs(srcT) : [];
      for (const outT of outs) {
        if (outT < 0) continue;
        if (sampleBuf) scheduleSampleAt(ctx, master, outT, sampleBuf);
        else scheduleClickAt(ctx, master, outT, style);
      }
    }
  }

  // Click presets. Retuned to sound like a real mouse rather than a harsh beep:
  // a real click is TWO fast transients (press "down", release "up"), mostly
  // band-limited noise with a little body tone — not a long descending pitch.
  const CLICK_PRESETS = {
    // soft: a gentle laptop-trackpad tap
    soft:       { freq: 420, decay: 0.028, tone: 0.28, noise: 0.6, band: 2600, q: 0.9, up: 0.9, gain: 0.5 },
    // mechanical: a crisp two-stage mouse switch (down + up)
    mechanical: { freq: 620, decay: 0.020, tone: 0.18, noise: 0.9, band: 3800, q: 1.1, up: 1.0, gain: 0.55 },
    // tactile: a fuller, rounded "thock"
    tactile:    { freq: 300, decay: 0.045, tone: 0.5,  noise: 0.4, band: 1900, q: 0.8, up: 0.7, gain: 0.5 },
    // pop: a soft rounded bubble pop, minimal noise
    pop:        { freq: 240, decay: 0.070, tone: 0.85, noise: 0.12, band: 1400, q: 1.2, up: 0.0, gain: 0.55 },
  };

  function scheduleClickAt(ctx, dest, at, style) {
    const p = CLICK_PRESETS[style] || CLICK_PRESETS.soft;
    // Press transient at `at`, and (for switch-like styles) a quieter release
    // transient a few ms later — that double-tick is what reads as a "click".
    clickTransient(ctx, dest, at, p, 1.0);
    if (p.up > 0) clickTransient(ctx, dest, at + 0.035, p, 0.55 * p.up);
  }

  // One short click transient: a band-passed noise burst + a small body tone,
  // shaped by a fast linear attack / short exponential decay (no zero-value
  // exponential ramp, which is what caused the harsh digital "tick").
  function clickTransient(ctx, dest, at, p, amp) {
    const decay = p.decay;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(p.gain * amp, at + 0.0015); // 1.5ms attack
    env.gain.exponentialRampToValueAtTime(0.0008, at + decay);
    env.gain.setValueAtTime(0, at + decay + 0.005);
    env.connect(dest);

    // band-limited noise burst (the body of the click)
    if (p.noise > 0) {
      const n = Math.max(1, Math.ceil((decay + 0.01) * SAMPLE_RATE));
      const nb = ctx.createBuffer(1, n, SAMPLE_RATE);
      const data = nb.getChannelData(0);
      for (let i = 0; i < n; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / n);
      const noise = ctx.createBufferSource();
      noise.buffer = nb;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = p.band;
      bp.Q.value = p.q;
      const ng = ctx.createGain();
      ng.gain.value = p.noise;
      noise.connect(bp); bp.connect(ng); ng.connect(env);
      noise.start(at); noise.stop(at + decay + 0.01);
    }

    // soft body tone (sine, slight downward glide) for warmth
    if (p.tone > 0) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(p.freq, at);
      osc.frequency.exponentialRampToValueAtTime(Math.max(80, p.freq * 0.6), at + decay);
      const og = ctx.createGain();
      og.gain.value = p.tone;
      osc.connect(og); og.connect(env);
      osc.start(at); osc.stop(at + decay + 0.01);
    }
  }

  // ---- helpers ----
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function fileURL(p) {
    if (!p) return '';
    let n = String(p).replace(/\\/g, '/');
    if (!n.startsWith('/')) n = '/' + n;
    return 'file://' + encodeURI(n);
  }

  // Interleave the rendered AudioBuffer to 16-bit PCM and wrap in a WAV header.
  function encodeWav(audioBuffer) {
    const numCh = audioBuffer.numberOfChannels;
    const numFrames = audioBuffer.length;
    const sampleRate = audioBuffer.sampleRate;
    const bytesPerSample = 2;
    const blockAlign = numCh * bytesPerSample;
    const dataSize = numFrames * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeStr = (offset, s) => { for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);           // PCM fmt chunk size
    view.setUint16(20, 1, true);            // audio format = PCM
    view.setUint16(22, numCh, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 8 * bytesPerSample, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    const channels = [];
    for (let c = 0; c < numCh; c++) channels.push(audioBuffer.getChannelData(c));
    let offset = 44;
    for (let f = 0; f < numFrames; f++) {
      for (let c = 0; c < numCh; c++) {
        let s = channels[c][f];
        s = s < -1 ? -1 : s > 1 ? 1 : s;    // clip to avoid wraparound
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
      }
    }
    return buffer;
  }

  // ---- Realtime click preview (live, during editor playback) ----------------
  // A single lazily-created AudioContext reused for all live clicks. Created on
  // first use so it starts in a user-gesture-friendly state, and resumed if the
  // browser auto-suspended it.
  let liveCtx = null;
  function ensureLiveCtx() {
    if (!liveCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      liveCtx = new AC();
    }
    if (liveCtx.state === 'suspended') liveCtx.resume().catch(() => {});
    return liveCtx;
  }

  // Play one click sound now (used by the editor when the playhead crosses a
  // click and for the "test sound" button). style/volume default to editorState.
  function playClickSound(style, volume) {
    const ctx = ensureLiveCtx();
    if (!ctx) return;
    const st = window.editorState || {};
    const useStyle = style || st.clickSoundStyle || 'soft';
    const master = ctx.createGain();
    master.gain.value = (typeof volume === 'number' ? volume
      : (typeof st.clickSoundVolume === 'number' ? st.clickSoundVolume : 0.7));
    master.connect(ctx.destination);
    if (useStyle === 'real') {
      // Play the recorded sample; fall back to synth if it can't be decoded.
      getSampleBuffer(ctx)
        .then((buf) => scheduleSampleAt(ctx, master, ctx.currentTime + 0.02, buf))
        .catch(() => scheduleClickAt(ctx, master, ctx.currentTime + 0.005, 'soft'));
      return;
    }
    scheduleClickAt(ctx, master, ctx.currentTime + 0.005, useStyle);
  }

  window.buildExportAudio = buildExportAudio;
  window.playClickSound = playClickSound;
})();

(function () {
  function init() {
    const btn = document.getElementById('btn-export');
    if (!btn) return;
    btn.addEventListener('click', openModal);
  }

  function openModal() {
    if (document.getElementById('export-modal')) return;

    const modal = document.createElement('div');
    modal.id = 'export-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:10000;font-family:system-ui,sans-serif;';

    const box = document.createElement('div');
    box.style.cssText = 'background:#222;color:#fff;padding:24px;border-radius:8px;width:360px;box-shadow:0 4px 24px rgba(0,0,0,0.4);';

    const title = document.createElement('h3');
    title.textContent = 'Export Video';
    title.style.cssText = 'margin:0 0 16px;font-size:18px;';
    box.appendChild(title);

    const formatGroup = document.createElement('div');
    formatGroup.style.cssText = 'margin-bottom:12px;';
    const formatLabel = document.createElement('label');
    formatLabel.textContent = 'Format ';
    formatLabel.style.cssText = 'display:block;margin-bottom:4px;font-size:13px;';
    const formatSelect = document.createElement('select');
    formatSelect.id = 'export-format';
    formatSelect.style.cssText = 'width:100%;padding:8px;border-radius:4px;border:1px solid #444;background:#333;color:#fff;';
    ['WebM', 'MP4', 'GIF'].forEach(f => {
      const opt = document.createElement('option');
      opt.value = f.toLowerCase();
      opt.textContent = f;
      formatSelect.appendChild(opt);
    });
    formatLabel.appendChild(formatSelect);
    formatGroup.appendChild(formatLabel);
    box.appendChild(formatGroup);

    const qualityGroup = document.createElement('div');
    qualityGroup.style.cssText = 'margin-bottom:12px;';
    const qualityLabel = document.createElement('label');
    qualityLabel.textContent = 'Quality ';
    qualityLabel.style.cssText = 'display:block;margin-bottom:4px;font-size:13px;';
    const qualitySelect = document.createElement('select');
    qualitySelect.id = 'export-quality';
    qualitySelect.style.cssText = 'width:100%;padding:8px;border-radius:4px;border:1px solid #444;background:#333;color:#fff;';
    ['High', 'Medium'].forEach(q => {
      const opt = document.createElement('option');
      opt.value = q.toLowerCase();
      opt.textContent = q;
      qualitySelect.appendChild(opt);
    });
    qualityLabel.appendChild(qualitySelect);
    qualityGroup.appendChild(qualityLabel);
    box.appendChild(qualityGroup);

    const gifGroup = document.createElement('div');
    gifGroup.id = 'export-gif-group';
    gifGroup.style.cssText = 'margin-bottom:12px;display:none;';
    const gifLabel = document.createElement('label');
    gifLabel.textContent = 'GIF FPS ';
    gifLabel.style.cssText = 'display:block;margin-bottom:4px;font-size:13px;';
    const gifInput = document.createElement('input');
    gifInput.type = 'number';
    gifInput.id = 'export-gif-fps';
    gifInput.min = '1';
    gifInput.max = '30';
    gifInput.value = '10';
    gifInput.style.cssText = 'width:100%;padding:8px;border-radius:4px;border:1px solid #444;background:#333;color:#fff;';
    gifLabel.appendChild(gifInput);
    gifGroup.appendChild(gifLabel);
    box.appendChild(gifGroup);

    formatSelect.addEventListener('change', function() {
      gifGroup.style.display = this.value === 'gif' ? 'block' : 'none';
    });

    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin-bottom:12px;display:none;';
    progressWrap.id = 'export-progress-wrap';
    const progressBar = document.createElement('div');
    progressBar.id = 'export-progress-bar';
    progressBar.style.cssText = 'height:6px;background:#333;border-radius:3px;overflow:hidden;';
    const progressFill = document.createElement('div');
    progressFill.id = 'export-progress-fill';
    progressFill.style.cssText = 'height:100%;width:0%;background:#4ade80;transition:width 0.1s;';
    progressBar.appendChild(progressFill);
    progressWrap.appendChild(progressBar);
    const progressText = document.createElement('div');
    progressText.id = 'export-progress-text';
    progressText.style.cssText = 'font-size:12px;margin-top:4px;color:#aaa;text-align:center;';
    progressWrap.appendChild(progressText);
    box.appendChild(progressWrap);

    const status = document.createElement('div');
    status.id = 'export-status';
    status.style.cssText = 'margin-bottom:12px;min-height:20px;font-size:13px;color:#aaa;text-align:center;';
    box.appendChild(status);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'padding:8px 16px;border-radius:4px;border:1px solid #444;background:#333;color:#fff;cursor:pointer;';
    cancelBtn.addEventListener('click', closeModal);
    const exportBtn = document.createElement('button');
    exportBtn.textContent = 'Export';
    exportBtn.style.cssText = 'padding:8px 16px;border-radius:4px;border:none;background:#4ade80;color:#000;font-weight:600;cursor:pointer;';
    exportBtn.addEventListener('click', startExport);
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(exportBtn);
    box.appendChild(btnRow);

    modal.appendChild(box);
    document.body.appendChild(modal);

    function closeModal() {
      modal.remove();
    }

    function setStatus(msg, isError) {
      status.textContent = msg || '';
      status.style.color = isError ? '#f87171' : '#aaa';
    }

    function setProgress(pct, msg) {
      progressWrap.style.display = 'block';
      progressFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
      progressText.textContent = msg || '';
    }

    async function startExport() {
      exportBtn.disabled = true;
      cancelBtn.disabled = true;
      setStatus('Preparing...');
      setProgress(0, 'Preparing...');

      const previewCanvas = document.getElementById('preview-canvas');
      if (!previewCanvas) {
        setStatus('Preview canvas not found', true);
        exportBtn.disabled = false;
        cancelBtn.disabled = false;
        return;
      }

      const state = window.editorState;
      if (!state || !state.video || !(state.video instanceof HTMLVideoElement)) {
        setStatus('Editor state or video not ready', true);
        exportBtn.disabled = false;
        cancelBtn.disabled = false;
        return;
      }

      const video = state.video;
      // The editor exposes the segment output timeline via window.timeline.
      const tl = window.timeline || null;
      const segments = Array.isArray(state.segments) ? state.segments : [];
      const totalOut = tl && typeof tl.totalOut === 'function'
        ? tl.totalOut()
        : (state.duration || video.duration || 0);
      const outputToSource = tl && typeof tl.outputToSource === 'function'
        ? tl.outputToSource
        : function(outT) { return { index: 0, srcTime: outT }; };

      if (!(totalOut > 0)) {
        setStatus('Nothing to export (empty timeline)', true);
        exportBtn.disabled = false;
        cancelBtn.disabled = false;
        return;
      }

      const format = formatSelect.value;
      const quality = qualitySelect.value;
      const gifFps = parseInt(gifInput.value, 10) || 10;

      const offCanvas = document.createElement('canvas');
      offCanvas.width = previewCanvas.width;
      offCanvas.height = previewCanvas.height;
      const offCtx = offCanvas.getContext('2d');

      let stream;
      let recorder;
      const chunks = [];

      const originalTime = video.currentTime;
      const wasPaused = video.paused;
      const RENDER_FPS = 60;
      let cancelled = false;

      // Seek the video to a source time and resolve once the frame is ready.
      function seekTo(srcTime) {
        return new Promise(function(resolve) {
          const done = function() {
            video.removeEventListener('seeked', done);
            resolve();
          };
          // If we are already essentially there, resolve on the next frame.
          if (Math.abs(video.currentTime - srcTime) < 0.001) {
            requestAnimationFrame(function() { resolve(); });
            return;
          }
          video.addEventListener('seeked', done);
          try { video.currentTime = srcTime; } catch (_) { done(); }
        });
      }

      try {
        video.pause();
        stream = offCanvas.captureStream(0); // manual frame pushing
        const track = stream.getVideoTracks()[0];
        const canRequestFrame = track && typeof track.requestFrame === 'function';
        const mimeType = 'video/webm;codecs=vp9';
        const bitrate = quality === 'high' ? 16000000 : 8000000;
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: bitrate });

        recorder.ondataavailable = function(e) {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        recorder.onstop = async function() {
          try {
            if (cancelled) { cleanupVideo(); return; }
            const blob = new Blob(chunks, { type: mimeType });
            const arrayBuffer = await blob.arrayBuffer();

            let resultPath;
            if (format === 'webm') {
              resultPath = await window.api.exportVideo(arrayBuffer, 'webm', { quality });
            } else if (format === 'mp4') {
              resultPath = await window.api.exportVideo(arrayBuffer, 'mp4', { quality });
            } else {
              resultPath = await window.api.exportGif(arrayBuffer, { fps: gifFps, quality });
            }

            setStatus('Exported to: ' + resultPath);
            setProgress(100, 'Done');
            exportBtn.textContent = 'Close';
            exportBtn.disabled = false;
            exportBtn.onclick = closeModal;
            cancelBtn.style.display = 'none';
          } catch (err) {
            setStatus('Export failed: ' + err.message, true);
            exportBtn.disabled = false;
            cancelBtn.disabled = false;
          } finally {
            cleanupVideo();
          }
        };

        recorder.start();

        // Walk the OUTPUT timeline frame by frame, seeking the source video
        // to the mapped time for each output frame. This honors trims, deleted
        // middle pieces, reordered segments, and per-segment speed.
        const frameCount = Math.max(1, Math.ceil(totalOut * RENDER_FPS));
        (async function renderFrames() {
          for (let f = 0; f < frameCount; f++) {
            if (cancelled) break;
            const outT = f / RENDER_FPS;
            const map = outputToSource(outT);
            await seekTo(map.srcTime);
            if (cancelled) break;
            // advance=false so smoothing tracks the exact seeked position
            window.drawFrame(map.srcTime, offCanvas, offCtx, false);
            if (canRequestFrame) track.requestFrame();
            const pct = (f / frameCount) * 100;
            setProgress(pct, 'Rendering: ' + Math.round(pct) + '%');
            // yield so captureStream can grab the frame
            await new Promise(function(r) { requestAnimationFrame(function() { r(); }); });
          }
          // flush the final frame, then stop
          await new Promise(function(r) { setTimeout(r, 120); });
          try { recorder.stop(); } catch (_) {}
        })();

      } catch (err) {
        setStatus('Export failed: ' + err.message, true);
        exportBtn.disabled = false;
        cancelBtn.disabled = false;
        cleanupVideo();
      }

      // Allow Cancel to abort an in-progress render.
      cancelBtn.onclick = function() {
        cancelled = true;
        try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (_) {}
        closeModal();
      };

      function cleanupVideo() {
        try { video.pause(); } catch (_) {}
        try { video.currentTime = originalTime; } catch (_) {}
        if (!wasPaused) {
          try { video.play().catch(function() {}); } catch (_) {}
        }
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
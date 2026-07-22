(function () {
  function init() {
    const btn = document.getElementById('btn-export');
    if (!btn) return;
    btn.addEventListener('click', openModal);
  }

  async function openModal() {
    if (document.getElementById('export-modal')) return;

    let detectedGpu = null;
    try {
      if (window.api && typeof window.api.getGpuEncoder === 'function') {
        detectedGpu = await window.api.getGpuEncoder();
      }
    } catch (_) {}

    const modal = document.createElement('div');
    modal.id = 'export-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;z-index:10000;font-family:system-ui,-apple-system,sans-serif;';

    const box = document.createElement('div');
    box.style.cssText = 'background:#1e1e24;color:#fff;padding:24px;border-radius:12px;width:380px;box-shadow:0 8px 32px rgba(0,0,0,0.5);border:1px solid #333;';

    const title = document.createElement('h3');
    title.textContent = 'Export Video';
    title.style.cssText = 'margin:0 0 18px;font-size:20px;font-weight:600;letter-spacing:-0.02em;';
    box.appendChild(title);

    // Format group
    const formatGroup = document.createElement('div');
    formatGroup.style.cssText = 'margin-bottom:12px;';
    const formatLabel = document.createElement('label');
    formatLabel.textContent = 'Format';
    formatLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#aaa;';
    const formatSelect = document.createElement('select');
    formatSelect.id = 'export-format';
    formatSelect.style.cssText = 'width:100%;padding:9px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;font-size:14px;outline:none;';
    ['MP4', 'WebM', 'GIF'].forEach(f => {
      const opt = document.createElement('option');
      opt.value = f.toLowerCase();
      opt.textContent = f;
      formatSelect.appendChild(opt);
    });
    formatLabel.appendChild(formatSelect);
    formatGroup.appendChild(formatLabel);
    box.appendChild(formatGroup);

    // Encoder / Acceleration group
    const encoderGroup = document.createElement('div');
    encoderGroup.style.cssText = 'margin-bottom:12px;';
    const encoderLabel = document.createElement('label');
    encoderLabel.textContent = 'Encoder Engine';
    encoderLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#aaa;';
    const encoderSelect = document.createElement('select');
    encoderSelect.id = 'export-encoder';
    encoderSelect.style.cssText = 'width:100%;padding:9px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;font-size:14px;outline:none;';

    const optGpu = document.createElement('option');
    optGpu.value = 'gpu';
    optGpu.textContent = detectedGpu
      ? `⚡ GPU Hardware Accelerated (${detectedGpu})`
      : '⚡ GPU Hardware Accelerated (Auto-Detect)';
    encoderSelect.appendChild(optGpu);

    const optCpu = document.createElement('option');
    optCpu.value = 'cpu';
    optCpu.textContent = '💻 CPU Standard (libx264)';
    encoderSelect.appendChild(optCpu);

    encoderLabel.appendChild(encoderSelect);
    encoderGroup.appendChild(encoderLabel);
    box.appendChild(encoderGroup);

    // FPS group
    const fpsGroup = document.createElement('div');
    fpsGroup.style.cssText = 'margin-bottom:12px;';
    const fpsLabel = document.createElement('label');
    fpsLabel.textContent = 'Framerate (FPS)';
    fpsLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#aaa;';
    const fpsSelect = document.createElement('select');
    fpsSelect.id = 'export-fps';
    fpsSelect.style.cssText = 'width:100%;padding:9px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;font-size:14px;outline:none;';
    [
      { label: '60 FPS (Silky Smooth)', val: 60 },
      { label: '30 FPS (Standard)', val: 30 }
    ].forEach(item => {
      const opt = document.createElement('option');
      opt.value = item.val;
      opt.textContent = item.label;
      fpsSelect.appendChild(opt);
    });
    fpsLabel.appendChild(fpsSelect);
    fpsGroup.appendChild(fpsLabel);
    box.appendChild(fpsGroup);

    // Resolution group
    const resGroup = document.createElement('div');
    resGroup.style.cssText = 'margin-bottom:12px;';
    const resLabel = document.createElement('label');
    resLabel.textContent = 'Resolution Scale';
    resLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#aaa;';
    const resSelect = document.createElement('select');
    resSelect.id = 'export-res';
    resSelect.style.cssText = 'width:100%;padding:9px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;font-size:14px;outline:none;';
    [
      { label: 'Original (100%)', val: 'original' },
      { label: '1080p (Full HD)', val: '1080p' },
      { label: '720p (HD)', val: '720p' }
    ].forEach(item => {
      const opt = document.createElement('option');
      opt.value = item.val;
      opt.textContent = item.label;
      resSelect.appendChild(opt);
    });
    resLabel.appendChild(resSelect);
    resGroup.appendChild(resLabel);
    box.appendChild(resGroup);

    // Quality group
    const qualityGroup = document.createElement('div');
    qualityGroup.style.cssText = 'margin-bottom:16px;';
    const qualityLabel = document.createElement('label');
    qualityLabel.textContent = 'Quality Preset';
    qualityLabel.style.cssText = 'display:block;margin-bottom:6px;font-size:13px;color:#aaa;';
    const qualitySelect = document.createElement('select');
    qualitySelect.id = 'export-quality';
    qualitySelect.style.cssText = 'width:100%;padding:9px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;font-size:14px;outline:none;';
    ['High', 'Medium'].forEach(q => {
      const opt = document.createElement('option');
      opt.value = q.toLowerCase();
      opt.textContent = q;
      qualitySelect.appendChild(opt);
    });
    qualityLabel.appendChild(qualitySelect);
    qualityGroup.appendChild(qualityLabel);
    box.appendChild(qualityGroup);

    formatSelect.addEventListener('change', function() {
      const isMp4 = this.value === 'mp4';
      encoderGroup.style.display = isMp4 ? 'block' : 'none';
    });

    const progressWrap = document.createElement('div');
    progressWrap.style.cssText = 'margin-bottom:14px;display:none;';
    progressWrap.id = 'export-progress-wrap';
    const progressBar = document.createElement('div');
    progressBar.id = 'export-progress-bar';
    progressBar.style.cssText = 'height:8px;background:#333;border-radius:4px;overflow:hidden;';
    const progressFill = document.createElement('div');
    progressFill.id = 'export-progress-fill';
    progressFill.style.cssText = 'height:100%;width:0%;background:linear-gradient(90deg, #4ade80, #3b82f6);transition:width 0.1s;';
    progressBar.appendChild(progressFill);
    progressWrap.appendChild(progressBar);
    const progressText = document.createElement('div');
    progressText.id = 'export-progress-text';
    progressText.style.cssText = 'font-size:12px;margin-top:6px;color:#aaa;text-align:center;';
    progressWrap.appendChild(progressText);
    box.appendChild(progressWrap);

    const status = document.createElement('div');
    status.id = 'export-status';
    status.style.cssText = 'margin-bottom:14px;min-height:20px;font-size:13px;color:#aaa;text-align:center;word-break:break-all;';
    box.appendChild(status);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;';
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'padding:9px 18px;border-radius:6px;border:1px solid #444;background:#2a2a32;color:#fff;cursor:pointer;font-size:14px;';
    cancelBtn.addEventListener('click', closeModal);
    const exportBtn = document.createElement('button');
    exportBtn.textContent = 'Export';
    exportBtn.style.cssText = 'padding:9px 20px;border-radius:6px;border:none;background:#4ade80;color:#000;font-weight:600;cursor:pointer;font-size:14px;';
    exportBtn.addEventListener('click', startExport);
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(exportBtn);
    box.appendChild(btnRow);

    modal.appendChild(box);
    document.body.appendChild(modal);

    let cancelled = false;

    function closeModal() {
      if (cancelled === false && exportBtn.disabled) {
        cancelled = true;
        try { window.api.cancelExportStream(); } catch (_) {}
      }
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
      setStatus('Preparing export stream...');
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
      const tl = window.timeline || null;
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
      const fps = parseInt(fpsSelect.value, 10) || 60;
      const resScale = resSelect.value;
      const useGpu = encoderSelect.value === 'gpu';

      let targetW = previewCanvas.width;
      let targetH = previewCanvas.height;

      if (resScale === '1080p' && targetH > 1080) {
        const scale = 1080 / targetH;
        targetW = Math.round(targetW * scale);
        targetH = 1080;
      } else if (resScale === '720p' && targetH > 720) {
        const scale = 720 / targetH;
        targetW = Math.round(targetW * scale);
        targetH = 720;
      }

      const even = (n) => { n = Math.round(n); return n % 2 === 0 ? n : n - 1; };
      targetW = even(targetW);
      targetH = even(targetH);

      const offCanvas = document.createElement('canvas');
      offCanvas.width = targetW;
      offCanvas.height = targetH;
      const offCtx = offCanvas.getContext('2d', { alpha: false, desynchronized: true });

      const originalTime = video.currentTime;
      const wasPaused = video.paused;
      cancelled = false;

      function seekTo(srcTime) {
        return new Promise(function(resolve) {
          const done = function() {
            video.removeEventListener('seeked', done);
            resolve();
          };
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

        const startRes = await window.api.startExportStream({
          format,
          fps,
          quality,
          useGpu,
          width: targetW,
          height: targetH,
        });

        if (!startRes) {
          // User cancelled save dialog
          exportBtn.disabled = false;
          cancelBtn.disabled = false;
          setStatus('');
          cleanupVideo();
          return;
        }

        setStatus(`Encoding via ${startRes.hwEncoder}...`);

        const frameCount = Math.max(1, Math.ceil(totalOut * fps));
        const startTime = Date.now();

        for (let f = 0; f < frameCount; f++) {
          if (cancelled) break;
          const outT = f / fps;
          const map = outputToSource(outT);
          await seekTo(map.srcTime);
          if (cancelled) break;

          window.drawFrame(map.srcTime, offCanvas, offCtx, false);

          const blob = await new Promise((r) => offCanvas.toBlob(r, 'image/jpeg', quality === 'high' ? 0.92 : 0.85));
          if (!blob) throw new Error('Failed to capture canvas frame');
          const arrayBuffer = await blob.arrayBuffer();

          await window.api.pushExportFrame(arrayBuffer);

          const pct = ((f + 1) / frameCount) * 100;
          const elapsedSec = (Date.now() - startTime) / 1000;
          const renderFps = elapsedSec > 0 ? (f + 1) / elapsedSec : 0;
          const remFrames = frameCount - (f + 1);
          const etaSec = renderFps > 0 ? Math.ceil(remFrames / renderFps) : 0;

          setProgress(pct, `Rendering: ${Math.round(pct)}% (${Math.round(renderFps)} FPS, ETA: ${etaSec}s)`);
        }

        if (cancelled) {
          await window.api.cancelExportStream();
          cleanupVideo();
          return;
        }

        setStatus('Finalizing video file...');
        const resultPath = await window.api.finishExportStream();

        setStatus('Exported to: ' + resultPath);
        setProgress(100, 'Done');
        exportBtn.textContent = 'Close';
        exportBtn.disabled = false;
        exportBtn.onclick = closeModal;
        cancelBtn.style.display = 'none';
      } catch (err) {
        setStatus('Export failed: ' + err.message, true);
        try { await window.api.cancelExportStream(); } catch (_) {}
        exportBtn.disabled = false;
        cancelBtn.disabled = false;
      } finally {
        cleanupVideo();
      }

      cancelBtn.onclick = function() {
        cancelled = true;
        try { window.api.cancelExportStream(); } catch (_) {}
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
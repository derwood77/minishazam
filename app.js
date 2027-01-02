(() => {
  const index = new SongIndex();
  const demoBuffers = new Map(); // songId -> Float32Array (at 11025 Hz)
  let audioCtx = null;
  let activeSource = null;
  let isRecording = false;
  let stopRecordingFn = null;

  const DB_NAME = 'mini-shazam-db';
  const DB_STORE = 'index';
  const DB_KEY = 'current';

  // DOM Elements
  const statsPill = document.getElementById('statsPill');
  const exportBtn = document.getElementById('exportBtn');
  const importBtn = document.getElementById('importBtn');
  const importFileInput = document.getElementById('importFileInput');

  const listenBtn = document.getElementById('listenBtn');
  const listenLabel = document.getElementById('listenLabel');
  const listenDuration = document.getElementById('listenDuration');
  const statusText = document.getElementById('statusText');

  const testClipBtn = document.getElementById('testClipBtn');
  const testClipInput = document.getElementById('testClipInput');

  const visCanvas = document.getElementById('visCanvas');
  const visCtx = visCanvas.getContext('2d');
  const visTitle = document.getElementById('visTitle');
  const visMeta = document.getElementById('visMeta');

  const resultCard = document.getElementById('resultCard');
  const loadDemosBtn = document.getElementById('loadDemosBtn');
  const clearLibBtn = document.getElementById('clearLibBtn');
  const dropzone = document.getElementById('dropzone');
  const addSongsInput = document.getElementById('addSongsInput');
  const songList = document.getElementById('songList');

  const picoAutoToggle = document.getElementById('picoAutoToggle');
  const picoUrlInput = document.getElementById('picoUrlInput');
  const picoTargetTune = document.getElementById('picoTargetTune');
  const picoOnBtn = document.getElementById('picoOnBtn');
  const picoOffBtn = document.getElementById('picoOffBtn');
  const picoStatus = document.getElementById('picoStatus');

  function getAudioContext() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    return audioCtx;
  }

  function formatTime(sec) {
    const s = Math.max(0, sec);
    const mins = Math.floor(s / 60);
    const rem = s - mins * 60;
    return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
  }

  function stripExtension(filename) {
    return filename.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function setStatus(msg) {
    statusText.textContent = msg;
  }

  // IndexedDB persistence
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveDB() {
    try {
      const db = await openDB();
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(index.exportJSON(), DB_KEY);
    } catch {
      // Ignore persistence failures (e.g. private browsing)
    }
  }

  async function loadDB() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).get(DB_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  // UI Rendering
  function updateStats() {
    const { songCount, uniqueHashes } = index.getStats();
    statsPill.textContent = `${songCount} ${songCount === 1 ? 'tune' : 'tunes'} · ${uniqueHashes.toLocaleString()} hashes`;
  }

  const PICO_SETTINGS_KEY = 'mini-shazam-pico';

  function savePicoSettings() {
    try {
      localStorage.setItem(PICO_SETTINGS_KEY, JSON.stringify({
        auto: picoAutoToggle.checked,
        url: picoUrlInput.value,
        targetId: picoTargetTune.value,
      }));
    } catch {
      // Ignore storage errors
    }
  }

  function loadPicoSettings() {
    try {
      const raw = localStorage.getItem(PICO_SETTINGS_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.auto === 'boolean') picoAutoToggle.checked = saved.auto;
      if (typeof saved.url === 'string' && saved.url.trim()) picoUrlInput.value = saved.url;
      if (typeof saved.targetId === 'string') picoTargetTune.dataset.savedTarget = saved.targetId;
    } catch {
      // Ignore invalid saved settings
    }
  }

  function updatePicoTargetOptions() {
    const prev = picoTargetTune.value || picoTargetTune.dataset.savedTarget || '';
    picoTargetTune.innerHTML = `<option value="">Any matched tune</option>`;
    for (const song of index.songs) {
      const opt = document.createElement('option');
      opt.value = song.id;
      opt.textContent = song.title;
      picoTargetTune.appendChild(opt);
    }
    if (prev && index.songs.some((s) => s.id === prev)) {
      picoTargetTune.value = prev;
      delete picoTargetTune.dataset.savedTarget;
    }
  }

  async function setPicoLed(state, reason = 'manual') {
    const rawUrl = (picoUrlInput.value || '').trim().replace(/\/+$/, '');
    if (!rawUrl) {
      picoStatus.textContent = 'Enter Pico W URL';
      return;
    }

    if (window.location.protocol === 'https:' && rawUrl.startsWith('http://')) {
      picoStatus.textContent = 'Blocked: HTTPS page cannot call HTTP Pico W';
      return;
    }

    const endpoint = `${rawUrl}/?led=${state === 'on' ? 'on' : 'off'}`;
    picoStatus.textContent = `Sending ${state.toUpperCase()}…`;

    try {
      // mode: 'no-cors' allows sending GET requests to the Pico W without editing its headers.
      await fetch(endpoint, { mode: 'no-cors', cache: 'no-store' });
      const label = state.toUpperCase();
      picoStatus.textContent = reason === 'match'
        ? `Sent LED ${label} (match)`
        : `Sent LED ${label}`;
    } catch (err) {
      console.error('Pico W request failed:', err);
      picoStatus.textContent = `Unreachable (${rawUrl})`;
    }
  }

  function renderSongList() {
    updateStats();
    updatePicoTargetOptions();
    if (index.songs.length === 0) {
      songList.innerHTML = `
        <div class="empty-list">
          No tunes indexed yet.<br />
          Click <strong>Load Demo Tunes</strong> to try 4 synthesized melodies immediately.
        </div>`;
      return;
    }

    songList.innerHTML = '';
    for (const song of index.songs) {
      const hasDemoBuffer = demoBuffers.has(song.id);
      const item = document.createElement('div');
      item.className = 'song-item';
      item.innerHTML = `
        <div class="song-main">
          <span class="song-dot" style="background: ${song.color}"></span>
          <div class="song-info">
            <div class="song-title" title="${escapeHtml(song.title)}">${escapeHtml(song.title)}</div>
            <div class="song-meta">${formatTime(song.durationSec)} · ${song.peakCount.toLocaleString()} peaks · ${song.hashCount.toLocaleString()} hashes</div>
          </div>
        </div>
        <div class="song-controls">
          ${hasDemoBuffer ? `<button class="btn btn-ghost btn-sm" data-play="${song.id}" title="Play this tune">▶</button>` : ''}
          ${hasDemoBuffer ? `<button class="btn btn-accent btn-sm" data-snippet="${song.id}" title="Slice a random noisy 4s clip and match it">Test Snippet</button>` : ''}
          <button class="btn-danger-text" data-remove="${song.id}" title="Remove tune">✕</button>
        </div>
      `;
      songList.appendChild(item);
    }

    songList.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-remove');
        index.removeSong(id);
        demoBuffers.delete(id);
        saveDB();
        renderSongList();
      });
    });

    songList.querySelectorAll('[data-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-play');
        playSampleBuffer(demoBuffers.get(id), AudioFingerprint.FP_CONFIG.targetSampleRate);
      });
    });

    songList.querySelectorAll('[data-snippet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-snippet');
        const song = index.songs.find((s) => s.id === id);
        if (song) testNoisyDemoSnippet(song);
      });
    });
  }

  function renderResult(matchResult, queryLabel = 'Audio query') {
    if (!matchResult || !matchResult.best) {
      resultCard.className = 'result-card empty';
      resultCard.innerHTML = `<div class="result-placeholder">No tunes in the library to match against.</div>`;
      return;
    }

    const { matched, best, results, queryHashCount } = matchResult;
    const topScore = Math.max(1, best.score);
    const topCandidates = results.slice(0, 5);

    resultCard.className = `result-card ${matched ? 'matched' : 'nomatch'}`;
    resultCard.innerHTML = `
      <div class="match-top">
        <div>
          <span class="match-badge ${matched ? 'hit' : 'miss'}">${matched ? 'Match Found' : 'Low Confidence'}</span>
          <div class="match-title">${escapeHtml(best.song.title)}</div>
        </div>
        <div class="match-confidence">
          <strong style="color: ${matched ? 'var(--success)' : 'var(--warning)'}">${best.confidence}%</strong>
          <span>confidence</span>
        </div>
      </div>

      <div class="match-meta">
        <span><strong>Offset:</strong> ${formatTime(best.bestOffsetSec)}</span>
        <span><strong>Aligned hits:</strong> ${best.score}</span>
        <span><strong>Raw matches:</strong> ${best.rawMatches}</span>
        <span><strong>Query hashes:</strong> ${queryHashCount.toLocaleString()}</span>
      </div>

      <div class="candidates">
        ${topCandidates.map((c) => {
          const pct = Math.max(2, Math.round((c.score / topScore) * 100));
          return `
            <div class="candidate-row">
              <div class="candidate-bar-wrap">
                <span class="candidate-name" title="${escapeHtml(c.song.title)}">${escapeHtml(c.song.title)}</span>
                <div class="candidate-bar">
                  <div class="candidate-fill" style="width: ${pct}%; background: ${c.song.color}"></div>
                </div>
              </div>
              <span class="candidate-score">${c.score} hits</span>
            </div>
          `;
        }).join('')}
      </div>
    `;

    setStatus(
      matched
        ? `${queryLabel} matched "${best.song.title}" (${best.confidence}% confidence).`
        : `${queryLabel} had no strong match (closest: "${best.song.title}" with ${best.score} aligned hits).`
    );

    if (matched) {
      if (!picoAutoToggle.checked) {
        picoStatus.textContent = 'Auto ON is off (skipped)';
      } else {
        const targetId = picoTargetTune.value;
        if (!targetId || best.song.id === targetId) {
          setPicoLed('on', 'match');
        } else {
          picoStatus.textContent = `Skipped: matched "${best.song.title}"`;
        }
      }
    } else if (picoAutoToggle.checked) {
      picoStatus.textContent = 'No strong match (LED not triggered)';
    }
  }

  // Visualization
  function drawEmptyCanvas() {
    const w = visCanvas.width;
    const h = visCanvas.height;
    visCtx.fillStyle = '#070b14';
    visCtx.fillRect(0, 0, w, h);
    visCtx.strokeStyle = 'rgba(142, 160, 190, 0.14)';
    visCtx.lineWidth = 1;
    visCtx.beginPath();
    visCtx.moveTo(0, h / 2);
    visCtx.lineTo(w, h / 2);
    visCtx.stroke();
  }

  function drawSpectrogram(spectrogram, peaks) {
    const w = visCanvas.width;
    const h = visCanvas.height;
    visCtx.fillStyle = '#070b14';
    visCtx.fillRect(0, 0, w, h);

    if (!spectrogram || spectrogram.length === 0) return;

    const numFrames = spectrogram.length;
    const numBins = spectrogram[0].length;
    const cellW = w / numFrames;
    const cellH = h / numBins;

    // Find max magnitude for pleasant contrast scaling
    let maxMag = 0.001;
    for (let f = 0; f < numFrames; f++) {
      const row = spectrogram[f];
      for (let b = 0; b < numBins; b++) {
        if (row[b] > maxMag) maxMag = row[b];
      }
    }

    for (let f = 0; f < numFrames; f++) {
      const row = spectrogram[f];
      const x = f * cellW;
      for (let b = 0; b < numBins; b += 2) {
        const val = Math.pow(Math.min(1, (row[b] / maxMag) * 1.4), 0.55);
        if (val < 0.06) continue;
        const y = h - (b + 2) * cellH;
        const hue = 220 - val * 185; // deep blue -> cyan -> amber
        const light = 16 + val * 50;
        visCtx.fillStyle = `hsl(${hue}, 90%, ${light}%)`;
        visCtx.fillRect(x, y, Math.ceil(cellW), Math.ceil(cellH * 2));
      }
    }

    // Overlay constellation peaks as bright dots
    visCtx.fillStyle = '#fef08a';
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      const x = (p.t + 0.5) * cellW;
      const y = h - (p.f / numBins) * h;
      visCtx.beginPath();
      visCtx.arc(x, y, 2.2, 0, Math.PI * 2);
      visCtx.fill();
    }

    visTitle.textContent = 'Spectrogram & Constellation Peaks';
    visMeta.textContent = `${numFrames} frames · ${peaks.length} peaks`;
  }

  function drawLiveWaveform(samples) {
    const w = visCanvas.width;
    const h = visCanvas.height;
    visCtx.fillStyle = '#070b14';
    visCtx.fillRect(0, 0, w, h);

    visCtx.strokeStyle = '#38bdf8';
    visCtx.lineWidth = 2;
    visCtx.beginPath();
    const step = Math.max(1, Math.floor(samples.length / w));
    for (let i = 0; i < w; i++) {
      const idx = i * step;
      const v = samples[idx] || 0;
      const y = h / 2 - v * (h * 0.44);
      if (i === 0) visCtx.moveTo(i, y);
      else visCtx.lineTo(i, y);
    }
    visCtx.stroke();
  }

  // Audio playback for demo tunes
  function playSampleBuffer(samples, sampleRate) {
    if (!samples) return;
    if (activeSource) {
      try { activeSource.stop(); } catch {}
      activeSource = null;
    }
    const ctx = getAudioContext();
    const buf = ctx.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.onended = () => {
      if (activeSource === src) activeSource = null;
    };
    activeSource = src;
    src.start();
    setStatus('Playing demo tune through speakers...');
  }

  // Demo tune synthesizer (creates 4 distinct musical melodies at 11025 Hz)
  function synthMelody(notes, tempoBpm, sampleRate, waveform = 'triangle') {
    const beatSec = 60 / tempoBpm;
    const totalBeats = notes.reduce((acc, n) => acc + n.dur, 0);
    const length = Math.floor(totalBeats * beatSec * sampleRate);
    const out = new Float32Array(length);

    let cursorSec = 0;
    for (const note of notes) {
      const durSec = note.dur * beatSec;
      const start = Math.floor(cursorSec * sampleRate);
      const end = Math.min(length, Math.floor((cursorSec + durSec) * sampleRate));

      if (note.freqs && note.freqs.length > 0) {
        for (let i = start; i < end; i++) {
          const tLocal = (i - start) / sampleRate;
          const env = Math.min(1, tLocal / 0.02) * Math.exp(-tLocal * 1.4);
          let val = 0;
          for (const f of note.freqs) {
            if (waveform === 'rich') {
              val += 0.55 * Math.sin(2 * Math.PI * f * tLocal)
                + 0.25 * Math.sin(2 * Math.PI * f * 2 * tLocal)
                + 0.12 * Math.sin(2 * Math.PI * f * 3 * tLocal);
            } else {
              val += 0.7 * Math.sin(2 * Math.PI * f * tLocal)
                + 0.3 * Math.sin(2 * Math.PI * f * 1.5 * tLocal);
            }
          }
          out[i] += (val / note.freqs.length) * env * 0.7;
        }
      }
      cursorSec += durSec;
    }

    return out;
  }

  function createDemoTunes() {
    const sr = AudioFingerprint.FP_CONFIG.targetSampleRate;
    return [
      {
        title: 'Demo 1 — Midnight Pulse',
        samples: synthMelody([
          { freqs: [220, 440], dur: 1 }, { freqs: [261.6, 523.3], dur: 1 },
          { freqs: [329.6, 659.3], dur: 1 }, { freqs: [392, 784], dur: 1 },
          { freqs: [349.2, 698.5], dur: 1 }, { freqs: [329.6, 659.3], dur: 0.5 },
          { freqs: [293.7, 587.3], dur: 0.5 }, { freqs: [261.6, 523.3], dur: 2 },
          { freqs: [246.9, 493.9], dur: 1 }, { freqs: [293.7, 587.3], dur: 1 },
          { freqs: [349.2, 698.5], dur: 1 }, { freqs: [440, 880], dur: 1 },
          { freqs: [392, 784], dur: 1 }, { freqs: [329.6, 659.3], dur: 1 },
          { freqs: [220, 440], dur: 2 },
          { freqs: [261.6, 523.3], dur: 1 }, { freqs: [329.6, 659.3], dur: 1 },
          { freqs: [440, 880], dur: 1 }, { freqs: [523.3, 1046.5], dur: 1 },
          { freqs: [493.9, 987.8], dur: 2 }, { freqs: [392, 784], dur: 2 },
        ], 122, sr, 'rich'),
      },
      {
        title: 'Demo 2 — Solar Drift',
        samples: synthMelody([
          { freqs: [329.6, 493.9], dur: 1.5 }, { freqs: [370, 554.4], dur: 0.5 },
          { freqs: [415.3, 622.3], dur: 1 }, { freqs: [493.9, 740], dur: 1 },
          { freqs: [554.4, 830.6], dur: 1.5 }, { freqs: [493.9, 740], dur: 0.5 },
          { freqs: [415.3, 622.3], dur: 2 },
          { freqs: [370, 554.4], dur: 1 }, { freqs: [440, 659.3], dur: 1 },
          { freqs: [523.3, 784], dur: 1 }, { freqs: [493.9, 740], dur: 1 },
          { freqs: [415.3, 622.3], dur: 1 }, { freqs: [370, 554.4], dur: 1 },
          { freqs: [329.6, 493.9], dur: 2 },
          { freqs: [659.3, 987.8], dur: 1 }, { freqs: [587.3, 880], dur: 1 },
          { freqs: [554.4, 830.6], dur: 1 }, { freqs: [493.9, 740], dur: 1 },
          { freqs: [440, 659.3], dur: 2 }, { freqs: [329.6, 493.9], dur: 2 },
        ], 112, sr, 'soft'),
      },
      {
        title: 'Demo 3 — Neon Horizon',
        samples: synthMelody([
          { freqs: [293.7, 587.3], dur: 0.5 }, { freqs: [349.2, 698.5], dur: 0.5 },
          { freqs: [440, 880], dur: 0.5 }, { freqs: [523.3, 1046.5], dur: 0.5 },
          { freqs: [587.3, 1174.7], dur: 1 }, { freqs: [523.3, 1046.5], dur: 1 },
          { freqs: [440, 880], dur: 1 }, { freqs: [392, 784], dur: 1 },
          { freqs: [349.2, 698.5], dur: 2 },
          { freqs: [392, 784], dur: 0.5 }, { freqs: [440, 880], dur: 0.5 },
          { freqs: [523.3, 1046.5], dur: 1 }, { freqs: [659.3, 1318.5], dur: 1 },
          { freqs: [587.3, 1174.7], dur: 1 }, { freqs: [523.3, 1046.5], dur: 1 },
          { freqs: [440, 880], dur: 2 },
          { freqs: [349.2, 698.5], dur: 1 }, { freqs: [440, 880], dur: 1 },
          { freqs: [523.3, 1046.5], dur: 1 }, { freqs: [587.3, 1174.7], dur: 2 },
        ], 130, sr, 'rich'),
      },
      {
        title: 'Demo 4 — Glass Harbor',
        samples: synthMelody([
          { freqs: [261.6, 392], dur: 1 }, { freqs: [311.1, 466.2], dur: 1 },
          { freqs: [392, 587.3], dur: 1 }, { freqs: [466.2, 698.5], dur: 1 },
          { freqs: [523.3, 784], dur: 1 }, { freqs: [466.2, 698.5], dur: 1 },
          { freqs: [392, 587.3], dur: 1 }, { freqs: [311.1, 466.2], dur: 1 },
          { freqs: [293.7, 440], dur: 1 }, { freqs: [349.2, 523.3], dur: 1 },
          { freqs: [440, 659.3], dur: 1 }, { freqs: [523.3, 784], dur: 1 },
          { freqs: [587.3, 880], dur: 2 }, { freqs: [392, 587.3], dur: 2 },
          { freqs: [311.1, 466.2], dur: 1 }, { freqs: [392, 587.3], dur: 1 },
          { freqs: [523.3, 784], dur: 1 }, { freqs: [622.3, 932.3], dur: 1 },
          { freqs: [587.3, 880], dur: 2 }, { freqs: [261.6, 392], dur: 2 },
        ], 106, sr, 'soft'),
      },
    ];
  }

  function loadDemoTunes() {
    const sr = AudioFingerprint.FP_CONFIG.targetSampleRate;
    const demos = createDemoTunes();
    let added = 0;

    for (const demo of demos) {
      if (index.songs.some((s) => s.title === demo.title)) continue;
      const fp = AudioFingerprint.fingerprintSamples(demo.samples, sr);
      const entry = index.addSong({
        title: demo.title,
        durationSec: fp.durationSec,
        hashes: fp.hashes,
        peakCount: fp.peakCount,
        isDemo: true,
      });
      demoBuffers.set(entry.id, demo.samples);
      added++;
    }

    renderSongList();
    saveDB();
    setStatus(
      added > 0
        ? `Loaded ${added} demo tunes! Click "Test Snippet" on any tune or tap Listen.`
        : 'Demo tunes are already loaded.'
    );
  }

  function testNoisyDemoSnippet(song) {
    const samples = demoBuffers.get(song.id);
    if (!samples) return;

    const sr = AudioFingerprint.FP_CONFIG.targetSampleRate;
    const clipLen = Math.min(samples.length, Math.floor(4.0 * sr));
    const maxStart = Math.max(0, samples.length - clipLen);
    const start = Math.floor(Math.random() * maxStart);
    const clip = new Float32Array(clipLen);

    // Add simulated ambient noise (~12% amplitude)
    for (let i = 0; i < clipLen; i++) {
      const noise = (Math.random() * 2 - 1) * 0.08;
      clip[i] = samples[start + i] + noise;
    }

    const fp = AudioFingerprint.fingerprintSamples(clip, sr, { includeSpectrogram: true });
    drawSpectrogram(fp.spectrogram, fp.peaks);
    const result = index.match(fp.hashes);
    renderResult(result, `Noisy 4s snippet (from ${formatTime(start / sr)})`);
  }

  // Indexing uploaded audio files
  async function indexFiles(files) {
    if (!files || files.length === 0) return;
    const ctx = getAudioContext();

    for (const file of files) {
      try {
        setStatus(`Decoding & fingerprinting "${file.name}"...`);
        const arrayBuf = await file.arrayBuffer();
        const audioBuf = await ctx.decodeAudioData(arrayBuf);
        const fp = AudioFingerprint.fingerprintAudioBuffer(audioBuf);

        index.addSong({
          title: stripExtension(file.name),
          durationSec: fp.durationSec,
          hashes: fp.hashes,
          peakCount: fp.peakCount,
        });

        renderSongList();
        await saveDB();
        setStatus(`Indexed "${stripExtension(file.name)}" (${fp.hashCount.toLocaleString()} hashes).`);
      } catch (err) {
        console.error(err);
        setStatus(`Could not decode "${file.name}". Try MP3, WAV, M4A, or OGG.`);
      }
    }
  }

  // Querying an uploaded audio clip
  async function queryAudioFile(file) {
    if (!file) return;
    if (index.songs.length === 0) {
      setStatus('Add tunes to your library first before matching.');
      return;
    }

    try {
      setStatus(`Analyzing "${file.name}"...`);
      const ctx = getAudioContext();
      const arrayBuf = await file.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(arrayBuf);
      const fp = AudioFingerprint.fingerprintAudioBuffer(audioBuf, { includeSpectrogram: true });

      drawSpectrogram(fp.spectrogram, fp.peaks);
      const result = index.match(fp.hashes);
      renderResult(result, `Clip "${stripExtension(file.name)}"`);
    } catch (err) {
      console.error(err);
      setStatus(`Could not analyze "${file.name}".`);
    }
  }

  // Microphone capture using Web Audio PCM stream
  async function startListening() {
    if (index.songs.length === 0) {
      setStatus('Add at least one tune (or click Load Demo Tunes) before listening.');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('Microphone access is unavailable in this browser. Try "Test with Audio Clip".');
      return;
    }

    const durationVal = Number(listenDuration.value);
    const maxDurationSec = Number.isFinite(durationVal) && durationVal > 0 ? durationVal : 0; // 0 = continuous
    const ctx = getAudioContext();
    let stream;

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
    } catch (err) {
      console.error(err);
      setStatus('Microphone permission denied. Allow mic access or use "Test with Audio Clip".');
      return;
    }

    const source = ctx.createMediaStreamSource(stream);
    const bufferSize = 4096;
    const processor = ctx.createScriptProcessor(bufferSize, 1, 1);
    const chunks = [];
    const maxWindowSamples = Math.floor(ctx.sampleRate * 12); // Rolling 12s window
    let totalSamples = 0;

    isRecording = true;
    listenBtn.classList.add('listening');
    listenLabel.textContent = maxDurationSec > 0 ? `Listening… ${maxDurationSec}s` : 'Listening…';
    visTitle.textContent = 'Live Microphone Waveform';
    visMeta.textContent = `${ctx.sampleRate} Hz · live check`;
    setStatus('Listening continuously… stops automatically on a strong match.');

    const startTime = Date.now();
    let lastCheckSec = 0;

    function mergeRollingChunks() {
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return merged;
    }

    const timer = setInterval(() => {
      const elapsed = (Date.now() - startTime) / 1000;
      if (maxDurationSec > 0) {
        const left = Math.max(0, Math.ceil(maxDurationSec - elapsed));
        listenLabel.textContent = `Listening… ${left}s`;
        if (elapsed >= maxDurationSec) {
          finishRecording();
          return;
        }
      } else {
        listenLabel.textContent = `Listening… ${Math.floor(elapsed)}s`;
      }

      // Progressive check every 1.5s once we have at least 2.0s of audio
      if (totalSamples >= ctx.sampleRate * 2.0 && elapsed - lastCheckSec >= 1.5) {
        lastCheckSec = elapsed;
        const merged = mergeRollingChunks();
        const fp = AudioFingerprint.fingerprintSamples(merged, ctx.sampleRate);
        const result = index.match(fp.hashes);

        if (result.matched && result.best.confidence >= 60) {
          finishRecording(merged, true);
        } else if (result.best && result.best.score > 0) {
          setStatus(
            `Listening… closest so far: "${result.best.song.title}" (${result.best.confidence}% · ${result.best.score} hits)`
          );
        } else {
          setStatus(`Listening… checking (${Math.floor(elapsed)}s elapsed, tap to stop).`);
        }
      }
    }, 200);

    function finishRecording(preMerged = null, autoMatched = false) {
      if (!isRecording) return;
      isRecording = false;
      clearInterval(timer);
      stopRecordingFn = null;

      listenBtn.classList.remove('listening');
      listenLabel.textContent = 'Tap to Listen';

      processor.disconnect();
      source.disconnect();
      stream.getTracks().forEach((t) => t.stop());

      if (totalSamples < ctx.sampleRate * 0.8) {
        setStatus('Recording was too short. Try listening for at least 2–4 seconds.');
        return;
      }

      const merged = preMerged || mergeRollingChunks();

      setStatus('Matching fingerprint against library...');
      const fp = AudioFingerprint.fingerprintSamples(merged, ctx.sampleRate, { includeSpectrogram: true });
      drawSpectrogram(fp.spectrogram, fp.peaks);
      const result = index.match(fp.hashes);
      renderResult(result, autoMatched ? 'Live match' : 'Microphone recording');
    }

    stopRecordingFn = () => finishRecording();

    processor.onaudioprocess = (event) => {
      if (!isRecording) return;
      const data = event.inputBuffer.getChannelData(0);
      const copy = new Float32Array(data.length);
      copy.set(data);
      chunks.push(copy);
      totalSamples += copy.length;

      // Trim oldest chunks so memory stays bounded in Continuous mode
      while (totalSamples > maxWindowSamples && chunks.length > 1) {
        const dropped = chunks.shift();
        totalSamples -= dropped.length;
      }

      drawLiveWaveform(copy);
    };

    source.connect(processor);
    processor.connect(ctx.destination);
  }

  // Event listeners
  picoOnBtn.addEventListener('click', () => setPicoLed('on', 'manual'));
  picoOffBtn.addEventListener('click', () => setPicoLed('off', 'manual'));
  picoAutoToggle.addEventListener('change', savePicoSettings);
  picoUrlInput.addEventListener('change', savePicoSettings);
  picoTargetTune.addEventListener('change', savePicoSettings);

  listenBtn.addEventListener('click', () => {
    if (isRecording && stopRecordingFn) {
      stopRecordingFn();
    } else {
      startListening();
    }
  });

  testClipBtn.addEventListener('click', () => testClipInput.click());
  testClipInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) queryAudioFile(file);
    testClipInput.value = '';
  });

  loadDemosBtn.addEventListener('click', loadDemoTunes);

  clearLibBtn.addEventListener('click', () => {
    index.clear();
    demoBuffers.clear();
    saveDB();
    renderSongList();
    resultCard.className = 'result-card empty';
    resultCard.innerHTML = `<div class="result-placeholder">Match results will appear here.</div>`;
    setStatus('Library cleared.');
  });

  dropzone.addEventListener('click', () => addSongsInput.click());
  addSongsInput.addEventListener('change', (e) => {
    indexFiles(Array.from(e.target.files || []));
    addSongsInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    });
  });
  dropzone.addEventListener('drop', (e) => {
    const audioExt = /\.(mp3|wav|m4a|mp4a|mp4|ogg|aac|flac|webm|caf)$/i;
    const files = Array.from(e.dataTransfer?.files || []).filter(
      (f) => f.type.startsWith('audio/') || f.type === 'video/mp4' || audioExt.test(f.name)
    );
    if (files.length > 0) indexFiles(files);
  });

  exportBtn.addEventListener('click', () => {
    if (index.songs.length === 0) {
      setStatus('Nothing to export yet.');
      return;
    }
    const blob = new Blob([JSON.stringify(index.exportJSON())], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mini-shazam-db.json';
    a.click();
    URL.revokeObjectURL(url);
    setStatus('Exported fingerprint database to mini-shazam-db.json.');
  });

  importBtn.addEventListener('click', () => importFileInput.click());
  importFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      index.importJSON(parsed);
      demoBuffers.clear();
      saveDB();
      renderSongList();
      setStatus(`Imported ${index.songs.length} tunes from "${file.name}".`);
    } catch (err) {
      console.error(err);
      setStatus('Failed to import database JSON.');
    }
    importFileInput.value = '';
  });

  function reattachDemoBuffers() {
    const demoList = createDemoTunes();
    for (const song of index.songs) {
      const found = demoList.find((d) => d.title === song.title);
      if (found) demoBuffers.set(song.id, found.samples);
    }
  }

  async function tryLoadBundledDB() {
    if (window.location.protocol === 'file:') return false;
    try {
      const res = await fetch('./mini-shazam-db.json', { cache: 'no-cache' });
      if (!res.ok) return false;
      const data = await res.json();
      index.importJSON(data);
      reattachDemoBuffers();
      if (index.songs.length > 0) {
        await saveDB();
        setStatus(`Loaded ${index.songs.length} pre-indexed tunes from mini-shazam-db.json.`);
        return true;
      }
    } catch {
      // No bundled DB present or invalid JSON — continue with an empty library.
    }
    return false;
  }

  // Init
  (async function init() {
    drawEmptyCanvas();
    loadPicoSettings();
    const saved = await loadDB();
    if (saved) {
      try {
        index.importJSON(saved);
        reattachDemoBuffers();
        if (index.songs.length > 0) {
          setStatus(`Restored ${index.songs.length} saved tunes from local browser storage.`);
        }
      } catch {
        index.clear();
        await tryLoadBundledDB();
      }
    } else {
      await tryLoadBundledDB();
    }
    renderSongList();
  })();
})();

/**
 * Simplified Shazam-style audio fingerprinting engine (pure JS, zero dependencies).
 * Works identically in both browser and Node.js.
 */

const FP_CONFIG = {
  targetSampleRate: 11025,
  fftSize: 1024,
  hopSize: 512,
  // 6 logarithmic frequency bands spanning ~300 Hz to ~4200 Hz (at 11025 Hz, 1024 FFT => 10.77 Hz/bin)
  bands: [
    [28, 48],   // ~301 - 517 Hz
    [48, 76],   // ~517 - 818 Hz
    [76, 118],  // ~818 - 1270 Hz
    [118, 180], // ~1270 - 1938 Hz
    [180, 268], // ~1938 - 2885 Hz
    [268, 390], // ~2885 - 4199 Hz
  ],
  fanOut: 5,
  minDt: 1,
  maxDt: 45, // ~2.09 seconds at 21.53 frames/sec
  minMagnitudeFloor: 0.015,
};

// Precompute Hann window
const HANN_WINDOW = new Float32Array(FP_CONFIG.fftSize);
for (let i = 0; i < FP_CONFIG.fftSize; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FP_CONFIG.fftSize - 1)));
}

// Precompute bit-reversal table and twiddle factors for radix-2 Cooley-Tukey FFT
const FFT_BITS = Math.log2(FP_CONFIG.fftSize);
const BIT_REV = new Uint16Array(FP_CONFIG.fftSize);
for (let i = 0; i < FP_CONFIG.fftSize; i++) {
  let x = i;
  let y = 0;
  for (let b = 0; b < FFT_BITS; b++) {
    y = (y << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = y;
}

/**
 * In-place radix-2 Cooley-Tukey FFT.
 * @param {Float32Array} re Real parts (length must equal FP_CONFIG.fftSize)
 * @param {Float32Array} im Imaginary parts (length must equal FP_CONFIG.fftSize)
 */
function fftInPlace(re, im) {
  const n = FP_CONFIG.fftSize;

  for (let i = 0; i < n; i++) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angleStep = (-2 * Math.PI) / size;
    const wStepRe = Math.cos(angleStep);
    const wStepIm = Math.sin(angleStep);

    for (let start = 0; start < n; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const even = start + k;
        const odd = even + half;
        const tRe = wRe * re[odd] - wIm * im[odd];
        const tIm = wRe * im[odd] + wIm * re[odd];

        re[odd] = re[even] - tRe;
        im[odd] = im[even] - tIm;
        re[even] += tRe;
        im[even] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Downsample mono Float32Array to targetRate using box-average anti-aliasing + linear interpolation.
 */
function resampleMono(samples, sourceRate, targetRate = FP_CONFIG.targetSampleRate) {
  if (sourceRate === targetRate) {
    return samples instanceof Float32Array ? samples : new Float32Array(samples);
  }

  const ratio = sourceRate / targetRate;
  const outLength = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLength);

  if (ratio > 1) {
    // Downsampling: average samples inside each window to reduce aliasing
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.ceil((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += samples[j];
        count++;
      }
      out[i] = count > 0 ? sum / count : 0;
    }
  } else {
    // Upsampling: linear interpolation
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = samples[idx] || 0;
      const s1 = samples[Math.min(idx + 1, samples.length - 1)] || 0;
      out[i] = s0 + frac * (s1 - s0);
    }
  }

  return out;
}

/**
 * Normalize peak amplitude to ~0.9 so quiet mic recordings behave consistently.
 */
function normalizeAmplitude(samples) {
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs < 1e-6) return samples;
  const scale = 0.9 / maxAbs;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] * scale;
  }
  return out;
}

/**
 * Mix an AudioBuffer (or array of Float32Arrays) down to a mono Float32Array.
 */
function audioBufferToMono(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  if (numChannels === 1) {
    return audioBuffer.getChannelData(0);
  }
  const mono = new Float32Array(length);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += data[i];
    }
  }
  const inv = 1 / numChannels;
  for (let i = 0; i < length; i++) {
    mono[i] *= inv;
  }
  return mono;
}

/**
 * Compute spectrogram magnitudes and extract constellation peaks.
 */
function extractSpectrogramAndPeaks(monoSamples, sampleRate) {
  const normalized = normalizeAmplitude(resampleMono(monoSamples, sampleRate, FP_CONFIG.targetSampleRate));
  const { fftSize, hopSize, bands, minMagnitudeFloor } = FP_CONFIG;
  const numBins = fftSize >> 1;
  const numFrames = Math.max(0, Math.floor((normalized.length - fftSize) / hopSize) + 1);

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);

  // Store only what we need for visualization (downsampled bins up to ~4.5 kHz) and band peaks
  const bandPeaksPerFrame = new Array(numFrames);
  const spectrogram = new Array(numFrames);
  const maxVisBin = 390;

  for (let frame = 0; frame < numFrames; frame++) {
    const offset = frame * hopSize;
    for (let i = 0; i < fftSize; i++) {
      re[i] = normalized[offset + i] * HANN_WINDOW[i];
      im[i] = 0;
    }

    fftInPlace(re, im);

    const mags = new Float32Array(maxVisBin);
    for (let b = 0; b < maxVisBin && b < numBins; b++) {
      mags[b] = Math.hypot(re[b], im[b]) / (fftSize * 0.5);
    }
    spectrogram[frame] = mags;

    const frameBandPeaks = new Array(bands.length);
    for (let bi = 0; bi < bands.length; bi++) {
      const [lo, hi] = bands[bi];
      let bestBin = lo;
      let bestMag = -1;
      for (let b = lo; b < hi; b++) {
        if (mags[b] > bestMag) {
          bestMag = mags[b];
          bestBin = b;
        }
      }
      frameBandPeaks[bi] = { bin: bestBin, mag: bestMag };
    }
    bandPeaksPerFrame[frame] = frameBandPeaks;
  }

  // Pick sparse constellation peaks: must exceed local frame average & be a local max in time
  const peaks = [];
  for (let frame = 0; frame < numFrames; frame++) {
    const cur = bandPeaksPerFrame[frame];
    let frameSum = 0;
    for (let bi = 0; bi < bands.length; bi++) {
      frameSum += cur[bi].mag;
    }
    const frameThreshold = Math.max(minMagnitudeFloor, (frameSum / bands.length) * 0.85);

    for (let bi = 0; bi < bands.length; bi++) {
      const p = cur[bi];
      if (p.mag < frameThreshold) continue;

      const prevMag = frame > 0 ? bandPeaksPerFrame[frame - 1][bi].mag : -1;
      const nextMag = frame < numFrames - 1 ? bandPeaksPerFrame[frame + 1][bi].mag : -1;

      if (p.mag >= prevMag && p.mag >= nextMag) {
        peaks.push({ t: frame, f: p.bin, mag: p.mag, band: bi });
      }
    }
  }

  return {
    peaks,
    spectrogram,
    numFrames,
    durationSec: normalized.length / FP_CONFIG.targetSampleRate,
    framesPerSecond: FP_CONFIG.targetSampleRate / hopSize,
  };
}

/**
 * Pack (f1, f2, dt) into a single integer hash.
 * f1: 0..511 (9 bits), f2: 0..511 (9 bits), dt: 0..63 (6 bits) => 24-bit integer.
 */
function packHash(f1, f2, dt) {
  return ((f1 & 0x1ff) << 15) | ((f2 & 0x1ff) << 6) | (dt & 0x3f);
}

/**
 * Pair anchor peaks with nearby future peaks to create combinatorial hashes.
 * Returns array of [hash, anchorTimeFrame].
 */
function buildHashesFromPeaks(peaks) {
  const { fanOut, minDt, maxDt } = FP_CONFIG;
  const hashes = [];

  for (let i = 0; i < peaks.length; i++) {
    const anchor = peaks[i];
    let paired = 0;

    for (let j = i + 1; j < peaks.length && paired < fanOut; j++) {
      const target = peaks[j];
      const dt = target.t - anchor.t;
      if (dt < minDt) continue;
      if (dt > maxDt) break;

      hashes.push([packHash(anchor.f, target.f, dt), anchor.t]);
      paired++;
    }
  }

  return hashes;
}

/**
 * Full fingerprinting pipeline from raw mono samples.
 */
function fingerprintSamples(monoSamples, sampleRate, options = {}) {
  const { peaks, spectrogram, numFrames, durationSec, framesPerSecond } = extractSpectrogramAndPeaks(
    monoSamples,
    sampleRate
  );
  const hashes = buildHashesFromPeaks(peaks);

  return {
    hashes,
    peaks,
    spectrogram: options.includeSpectrogram ? spectrogram : null,
    numFrames,
    durationSec,
    framesPerSecond,
    peakCount: peaks.length,
    hashCount: hashes.length,
  };
}

/**
 * Convenience wrapper for Web Audio AudioBuffer.
 */
function fingerprintAudioBuffer(audioBuffer, options = {}) {
  const mono = audioBufferToMono(audioBuffer);
  return fingerprintSamples(mono, audioBuffer.sampleRate, options);
}

// Export for browser global and CommonJS (Node testing)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    FP_CONFIG,
    fingerprintSamples,
    fingerprintAudioBuffer,
    resampleMono,
    packHash,
  };
} else {
  window.AudioFingerprint = {
    FP_CONFIG,
    fingerprintSamples,
    fingerprintAudioBuffer,
    resampleMono,
    packHash,
  };
}

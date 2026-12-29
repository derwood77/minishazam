/**
 * In-memory inverted hash index + time-offset histogram matcher.
 * Also supports JSON export/import and optional IndexedDB persistence in the browser.
 */

const SONG_COLORS = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#f472b6',
  '#fb7185', '#60a5fa', '#4ade80', '#f97316', '#2dd4bf',
];

class SongIndex {
  constructor() {
    this.songs = [];
    // Map<number, Array<[songIndex, songTimeFrame]>>
    this.hashTable = new Map();
    this.framesPerSecond = 11025 / 512;
  }

  addSong({ title, artist = '', durationSec = 0, hashes, peakCount = 0, isDemo = false, color = null }) {
    const id = `song_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const songIndex = this.songs.length;
    const entry = {
      id,
      title: title || `Untitled Tune ${songIndex + 1}`,
      artist,
      durationSec,
      peakCount,
      hashCount: hashes.length,
      isDemo,
      color: color || SONG_COLORS[songIndex % SONG_COLORS.length],
      addedAt: Date.now(),
    };
    this.songs.push(entry);

    for (let i = 0; i < hashes.length; i++) {
      const [hash, t1] = hashes[i];
      let bucket = this.hashTable.get(hash);
      if (!bucket) {
        bucket = [];
        this.hashTable.set(hash, bucket);
      }
      bucket.push([songIndex, t1]);
    }

    return entry;
  }

  removeSong(id) {
    const removeIdx = this.songs.findIndex((s) => s.id === id);
    if (removeIdx === -1) return false;

    this.songs.splice(removeIdx, 1);

    // Rebuild hash table with shifted indices
    const nextTable = new Map();
    for (const [hash, bucket] of this.hashTable.entries()) {
      const filtered = [];
      for (let i = 0; i < bucket.length; i++) {
        const [sIdx, t1] = bucket[i];
        if (sIdx === removeIdx) continue;
        filtered.push([sIdx > removeIdx ? sIdx - 1 : sIdx, t1]);
      }
      if (filtered.length > 0) {
        nextTable.set(hash, filtered);
      }
    }
    this.hashTable = nextTable;
    return true;
  }

  clear() {
    this.songs = [];
    this.hashTable.clear();
  }

  getStats() {
    return {
      songCount: this.songs.length,
      uniqueHashes: this.hashTable.size,
    };
  }

  /**
   * Match a list of query hashes [hash, queryTimeFrame] against the index.
   * Uses time-offset histogram alignment: offset = songTimeFrame - queryTimeFrame.
   */
  match(queryHashes, options = {}) {
    const minAlignedScore = options.minAlignedScore ?? 6;
    if (this.songs.length === 0 || !queryHashes || queryHashes.length === 0) {
      return {
        matched: false,
        best: null,
        results: [],
        queryHashCount: queryHashes ? queryHashes.length : 0,
      };
    }

    // Per-song offset histograms: Map<offset, count>
    const histograms = this.songs.map(() => new Map());
    const rawCounts = new Int32Array(this.songs.length);

    for (let i = 0; i < queryHashes.length; i++) {
      const [hash, qTime] = queryHashes[i];
      const bucket = this.hashTable.get(hash);
      if (!bucket) continue;

      for (let j = 0; j < bucket.length; j++) {
        const [songIdx, sTime] = bucket[j];
        const offset = sTime - qTime;
        const hist = histograms[songIdx];
        hist.set(offset, (hist.get(offset) || 0) + 1);
        rawCounts[songIdx]++;
      }
    }

    const results = this.songs.map((song, songIdx) => {
      const hist = histograms[songIdx];
      let bestOffset = 0;
      let peakExact = 0;

      for (const [offset, count] of hist.entries()) {
        if (count > peakExact) {
          peakExact = count;
          bestOffset = offset;
        }
      }

      // Include immediate ±1 frame neighbors with full/partial weight for mic jitter tolerance
      const alignedScore = peakExact
        + Math.round(((hist.get(bestOffset - 1) || 0) + (hist.get(bestOffset + 1) || 0)) * 0.75);

      return {
        song,
        score: alignedScore,
        peakExact,
        rawMatches: rawCounts[songIdx],
        bestOffsetFrames: bestOffset,
        bestOffsetSec: bestOffset / this.framesPerSecond,
        uniqueOffsets: hist.size,
      };
    });

    results.sort((a, b) => b.score - a.score || b.rawMatches - a.rawMatches);

    const best = results[0];
    const runnerUpScore = results.length > 1 ? results[1].score : 0;
    const dominance = runnerUpScore > 0 ? best.score / runnerUpScore : best.score;

    // Confidence score (0..100) based on absolute aligned votes + separation from #2
    let confidence = 0;
    if (best.score > 0) {
      const strengthTerm = Math.min(1, best.score / 28);
      const separationTerm = results.length === 1
        ? Math.min(1, best.score / 12)
        : Math.min(1, (best.score - runnerUpScore) / Math.max(4, best.score * 0.65));
      confidence = Math.round((strengthTerm * 0.55 + separationTerm * 0.45) * 100);
    }

    const matched = best.score >= minAlignedScore && (results.length === 1 || best.score > runnerUpScore * 1.15);

    return {
      matched,
      best: best ? { ...best, confidence, dominance: Number(dominance.toFixed(2)) } : null,
      results: results.map((r) => ({ ...r })),
      queryHashCount: queryHashes.length,
    };
  }

  exportJSON() {
    const entries = [];
    for (const [hash, bucket] of this.hashTable.entries()) {
      entries.push([hash, bucket]);
    }
    return {
      version: 1,
      framesPerSecond: this.framesPerSecond,
      songs: this.songs,
      entries,
    };
  }

  importJSON(data) {
    if (!data || !Array.isArray(data.songs) || !Array.isArray(data.entries)) {
      throw new Error('Invalid fingerprint database JSON format.');
    }
    this.songs = data.songs;
    this.framesPerSecond = data.framesPerSecond || 11025 / 512;
    this.hashTable = new Map();
    for (let i = 0; i < data.entries.length; i++) {
      const [hash, bucket] = data.entries[i];
      this.hashTable.set(hash, bucket);
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SongIndex };
} else {
  window.SongIndex = SongIndex;
}

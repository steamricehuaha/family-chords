// Family Chords: pitch detection, key finding, diatonic chords.
// Pure functions, so they can be tested in Node and reused by the page.
(function (root) {
  'use strict';

  var NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var SOLFEGE = ['do', 're', 'mi', 'fa', 'sol', 'la', 'ti'];

  // Krumhansl-Kessler key profiles (index 0 = tonic).
  var MAJ_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var MIN_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  var MAJ_SCALE = [0, 2, 4, 5, 7, 9, 11];
  var MIN_SCALE = [0, 2, 3, 5, 7, 8, 10];

  // Chord quality for each scale degree.
  var MAJ_DEGREES = [
    { roman: 'I', type: 'maj' }, { roman: 'ii', type: 'min' }, { roman: 'iii', type: 'min' },
    { roman: 'IV', type: 'maj' }, { roman: 'V', type: 'maj' }, { roman: 'vi', type: 'min' },
    { roman: 'vii°', type: 'dim' }
  ];
  var MIN_DEGREES = [
    { roman: 'i', type: 'min' }, { roman: 'ii°', type: 'dim' }, { roman: 'III', type: 'maj' },
    { roman: 'iv', type: 'min' }, { roman: 'v', type: 'min' }, { roman: 'VI', type: 'maj' },
    { roman: 'VII', type: 'maj' }
  ];

  var TRIAD = { maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6] };
  var CLOSE_CALL = 0.05; // scores this close count as a tie

  // ---------- Pitch detection (YIN) ----------
  // buf: Float32Array of samples, sr: sample rate.
  // Returns { freq, clarity } or null when no clear pitch is found.
  function detectPitch(buf, sr) {
    var n = buf.length;
    var rms = 0;
    for (var i = 0; i < n; i++) rms += buf[i] * buf[i];
    rms = Math.sqrt(rms / n);
    if (rms < 0.01) return null; // too quiet

    var minTau = Math.floor(sr / 1000); // 1000 Hz ceiling
    var maxTau = Math.min(Math.ceil(sr / 80), Math.floor(n / 2)); // 80 Hz floor
    var w = Math.floor(n / 2);
    if (maxTau + w > n) return null;

    var diff = new Float32Array(maxTau + 1);
    for (var tau = 1; tau <= maxTau; tau++) {
      var sum = 0;
      for (var j = 0; j < w; j++) {
        var d = buf[j] - buf[j + tau];
        sum += d * d;
      }
      diff[tau] = sum;
    }

    // Cumulative mean normalized difference.
    var cmnd = new Float32Array(maxTau + 1);
    cmnd[0] = 1;
    var running = 0;
    for (tau = 1; tau <= maxTau; tau++) {
      running += diff[tau];
      cmnd[tau] = running > 0 ? diff[tau] * tau / running : 1;
    }

    // First dip below threshold, then slide to its local minimum.
    var threshold = 0.15;
    var chosen = -1;
    for (tau = minTau; tau <= maxTau; tau++) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
        chosen = tau;
        break;
      }
    }
    if (chosen === -1) {
      // No clear dip: take the global minimum, but only if it is decent.
      var best = minTau;
      for (tau = minTau; tau <= maxTau; tau++) {
        if (cmnd[tau] < cmnd[best]) best = tau;
      }
      if (cmnd[best] > 0.5) return null;
      chosen = best;
    }

    // Parabolic interpolation for sub-sample accuracy.
    var t0 = chosen;
    var refined = t0;
    if (t0 > 0 && t0 < maxTau) {
      var s0 = cmnd[t0 - 1], s1 = cmnd[t0], s2 = cmnd[t0 + 1];
      var denom = s0 - 2 * s1 + s2;
      if (denom !== 0) refined = t0 + (s0 - s2) / (2 * denom);
    }
    return { freq: sr / refined, clarity: 1 - cmnd[t0] };
  }

  // Frequency -> note info. A pitch counts as the next note up once it is this many cents
  // above the lower note (50 would be plain nearest-note rounding).
  var SNAP_UP_CENTS = 40;

  function freqToNote(freq) {
    var midi = 69 + 12 * Math.log2(freq / 440);
    var lower = Math.floor(midi);
    var rounded = (midi - lower) * 100 >= SNAP_UP_CENTS - 1e-6 ? lower + 1 : lower;
    var cents = Math.round((midi - rounded) * 100);
    var pc = ((rounded % 12) + 12) % 12;
    var octave = Math.floor(rounded / 12) - 1;
    return { midi: rounded, pc: pc, name: NAMES[pc], octave: octave, cents: cents };
  }

  // ---------- Key finding ----------
  // tally: array of 12 numbers, how often each pitch class was heard.
  function pearson(a, b) {
    var n = a.length, ma = 0, mb = 0, i;
    for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    var num = 0, da = 0, db = 0;
    for (i = 0; i < n; i++) {
      var x = a[i] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  // Score all 24 keys. Returns sorted best first.
  function scoreKeys(tally) {
    var results = [];
    for (var tonic = 0; tonic < 12; tonic++) {
      var rotated = [];
      for (var i = 0; i < 12; i++) rotated.push(tally[(tonic + i) % 12]);
      results.push({ tonic: tonic, mode: 'major', score: pearson(MAJ_PROFILE, rotated) });
      results.push({ tonic: tonic, mode: 'minor', score: pearson(MIN_PROFILE, rotated) });
    }
    results.sort(function (a, b) { return b.score - a.score; });
    return results;
  }

  // Step 3: best-scoring key wins.
  // Step 4: on a close call, the most frequently heard note breaks the tie
  // (it is preferred as the tonic when it is among the close candidates).
  function pickKey(tally) {
    var total = 0, mostPc = -1, mostCount = 0, pc;
    for (pc = 0; pc < 12; pc++) {
      total += tally[pc];
      if (tally[pc] > mostCount) { mostCount = tally[pc]; mostPc = pc; }
    }
    if (total === 0) return null;

    var ranked = scoreKeys(tally);
    var top = ranked[0];
    var close = ranked.filter(function (k) { return k.score >= top.score - CLOSE_CALL; });
    var chosen = top;
    for (var i = 0; i < close.length; i++) {
      if (close[i].tonic === mostPc) { chosen = close[i]; break; }
    }
    return { tonic: chosen.tonic, mode: chosen.mode, score: chosen.score, mostFrequentPc: mostPc };
  }

  // ---------- Family (diatonic) chords ----------
  function diatonicChords(tonic, mode) {
    var scale = mode === 'major' ? MAJ_SCALE : MIN_SCALE;
    var degrees = mode === 'major' ? MAJ_DEGREES : MIN_DEGREES;
    var chords = [];
    for (var i = 0; i < 7; i++) {
      var rootPc = (tonic + scale[i]) % 12;
      var type = degrees[i].type;
      var suffix = type === 'min' ? 'm' : (type === 'dim' ? '°' : '');
      var pcs = TRIAD[type].map(function (iv) { return (rootPc + iv) % 12; });
      chords.push({
        solfege: SOLFEGE[i],
        roman: degrees[i].roman,
        rootPc: rootPc,
        type: type,
        name: NAMES[rootPc] + suffix,
        pcs: pcs
      });
    }
    return chords;
  }

  // Share of heard notes that belong to a chord (0..1).
  function chordFit(chord, tally) {
    var total = 0, inChord = 0;
    for (var pc = 0; pc < 12; pc++) total += tally[pc];
    if (total === 0) return 0;
    chord.pcs.forEach(function (p) { inChord += tally[p]; });
    return inChord / total;
  }

  // ---------- Decide from the notes sung (whole run, data only) ----------
  // notes: array of pitch classes (0..11) in the order they were sung, repeats included.
  // Key: the major key whose scale holds the most of the sung notes.
  // A note outside the scale costs as much as a note inside it gains.
  // Ties go to the key whose tonic was sung, then the lower tonic.
  function keyForNotes(notes) {
    if (!notes.length) return null;
    var best = null;
    for (var tonic = 0; tonic < 12; tonic++) {
      var score = 0;
      notes.forEach(function (pc) {
        score += MAJ_SCALE.indexOf(((pc - tonic) % 12 + 12) % 12) !== -1 ? 1 : -1;
      });
      if (notes.indexOf(tonic) !== -1) score += 0.01;
      if (!best || score > best.score) best = { tonic: tonic, mode: 'major', score: score };
    }
    return best;
  }

  // ---------- Decide from how often each note was sung (tally) ----------
  // tally: 12 counts, one per pitch class. Key: the major key whose profile fits the counts best.
  function keyForTally(tally) {
    var total = 0, tonic, i;
    for (i = 0; i < 12; i++) total += tally[i];
    if (total === 0) return null;
    var best = null;
    for (tonic = 0; tonic < 12; tonic++) {
      var rotated = [];
      for (i = 0; i < 12; i++) rotated.push(tally[(tonic + i) % 12]);
      var score = pearson(MAJ_PROFILE, rotated);
      if (!best || score > best.score) best = { tonic: tonic, mode: 'major', score: score };
    }
    return best;
  }

  // Chord: the diatonic chord holding the largest share of the counted notes.
  function chordIndexByTally(chords, tally) {
    var bestIdx = 0, bestFit = -1;
    chords.forEach(function (c, idx) {
      var f = chordFit(c, tally);
      if (f > bestFit) { bestFit = f; bestIdx = idx; }
    });
    return bestIdx;
  }

  // Chord: the diatonic chord whose notes appear most often in the sung notes.
  // Ties go to the earlier chord in the key (I first).
  function bestChordIndex(chords, key, notes) {
    var bestIdx = 0, bestHits = -1;
    chords.forEach(function (c, idx) {
      var hits = notes.filter(function (pc) { return c.pcs.indexOf(pc) !== -1; }).length;
      if (hits > bestHits) { bestHits = hits; bestIdx = idx; }
    });
    return bestIdx;
  }

  var api = {
    NAMES: NAMES,
    SOLFEGE: SOLFEGE,
    detectPitch: detectPitch,
    freqToNote: freqToNote,
    scoreKeys: scoreKeys,
    pickKey: pickKey,
    keyForNotes: keyForNotes,
    bestChordIndex: bestChordIndex,
    keyForTally: keyForTally,
    chordIndexByTally: chordIndexByTally,
    diatonicChords: diatonicChords,
    chordFit: chordFit
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FamilyChords = api;
})(typeof self !== 'undefined' ? self : this);

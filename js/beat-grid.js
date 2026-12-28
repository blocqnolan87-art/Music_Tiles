/**
 * Beat grid fitting for the eight-tap YouTube calibration flow.
 * Returns the median beat interval as BPM and the first tap as phase origin.
 */
export function fitBeatGrid(taps) {
  if (!Array.isArray(taps) || taps.length !== 8 || !taps.every(Number.isFinite)) return null;

  const gaps = taps.slice(1).map((time, index) => time - taps[index]);
  if (gaps.some((gap) => gap <= 0)) return null;

  const sorted = [...gaps].sort((a, b) => a - b);
  const median = (sorted[2] + sorted[3]) / 2;
  if (!Number.isFinite(median) || median <= 0) return null;

  // Reject a sequence with multiple missed/doubled beats, while tolerating
  // normal human tap jitter around the median interval.
  const inliers = gaps.filter((gap) => Math.abs(gap - median) <= median * 0.22);
  if (inliers.length < 6) return null;

  const mean = inliers.reduce((sum, gap) => sum + gap, 0) / inliers.length;
  const bpm = Math.round(60 / mean);
  if (!Number.isFinite(bpm) || bpm < 60 || bpm > 220) return null;

  return { bpm, start: taps[0] };
}

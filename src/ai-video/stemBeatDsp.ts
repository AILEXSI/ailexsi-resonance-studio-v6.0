/**
 * Pure DSP helpers for the StemBeatSlicer (Phase 1).
 *
 * No dependencies, no Web Audio, no randomness. Everything here works on plain
 * typed arrays so it runs identically in the browser, in Node and in vitest.
 */

/** Smallest power of two that is >= n (n >= 1). */
export function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** First index i with arr[i] >= x (arr sorted ascending). */
export function lowerBound(arr: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index i with arr[i] > x (arr sorted ascending). */
export function upperBound(arr: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the element of a sorted array nearest to x, or -1 when empty. */
export function nearestIndex(arr: ArrayLike<number>, x: number): number {
  if (arr.length === 0) return -1;
  const i = lowerBound(arr, x);
  if (i <= 0) return 0;
  if (i >= arr.length) return arr.length - 1;
  return x - arr[i - 1] <= arr[i] - x ? i - 1 : i;
}

/** Periodic Hann window of length n. */
export function hannWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

/** In-place iterative radix-2 complex FFT for a fixed power-of-two size. */
export type Fft = (re: Float64Array, im: Float64Array) => void;

export function createFft(n: number): Fft {
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT size must be a power of two, got ${n}`);
  const halfN = n >> 1;
  const cosT = new Float64Array(halfN);
  const sinT = new Float64Array(halfN);
  for (let i = 0; i < halfN; i++) {
    cosT[i] = Math.cos((2 * Math.PI * i) / n);
    sinT[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return (re: Float64Array, im: Float64Array) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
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
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const c = cosT[k];
          const s = sinT[k];
          const tre = re[l] * c + im[l] * s;
          const tim = im[l] * c - re[l] * s;
          re[l] = re[j] - tre;
          im[l] = im[j] - tim;
          re[j] += tre;
          im[j] += tim;
        }
      }
    }
  };
}

/** Centered moving average with window 2*halfWin+1 (edges use the available samples). */
export function movingAverage(values: ArrayLike<number>, halfWin: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + values[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - halfWin);
    const b = Math.min(n - 1, i + halfWin);
    out[i] = (prefix[b + 1] - prefix[a]) / (b - a + 1);
  }
  return out;
}

function medianOfSorted(buf: Float64Array, len: number): number {
  const mid = len >> 1;
  return len % 2 === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
}

/**
 * Centered moving median and median absolute deviation (MAD) with window
 * 2*halfWin+1. Used as the adaptive onset threshold: median + k * MAD.
 */
export function movingMedianMad(
  values: ArrayLike<number>,
  halfWin: number,
): { median: Float64Array; mad: Float64Array } {
  const n = values.length;
  const median = new Float64Array(n);
  const mad = new Float64Array(n);
  const win = 2 * halfWin + 1;
  const buf = new Float64Array(win);
  const dev = new Float64Array(win);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - halfWin);
    const b = Math.min(n - 1, i + halfWin);
    const len = b - a + 1;
    for (let j = 0; j < len; j++) buf[j] = values[a + j];
    const view = buf.subarray(0, len);
    view.sort();
    const m = medianOfSorted(buf, len);
    for (let j = 0; j < len; j++) dev[j] = Math.abs(buf[j] - m);
    const dview = dev.subarray(0, len);
    dview.sort();
    median[i] = m;
    mad[i] = medianOfSorted(dev, len);
  }
  return { median, mad };
}

/** q-quantile (0..1) of the values using a sorted copy (nearest rank). */
export function quantile(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const copy = Float64Array.from(values as ArrayLike<number>);
  copy.sort();
  const idx = Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))));
  return copy[idx];
}

/** Parabolic vertex offset in [-0.5, 0.5] for three neighbouring samples a, b (peak), c. */
export function parabolicOffset(a: number, b: number, c: number): number {
  const denom = a - 2 * b + c;
  if (!(denom < 0)) return 0;
  const d = (0.5 * (a - c)) / denom;
  return Math.max(-0.5, Math.min(0.5, d));
}

export function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

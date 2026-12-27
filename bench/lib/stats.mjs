/**
 * Small, dependency-free statistics helpers for the benchmark scripts.
 * All values are milliseconds unless stated otherwise.
 */

export function round(value, digits = 3) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Nearest-rank percentile (the N-th ordered observation, 1-based rank = ceil(p*n)). */
export function percentileNearestRank(sorted, p) {
  if (sorted.length === 0) return null
  const rank = Math.ceil(p * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]
}

/** Linear-interpolation percentile (same definition as numpy's default). */
export function percentileLinear(sorted, p) {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * p
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/**
 * Summarize raw samples. `p95` is the nearest-rank percentile (with n=20 it
 * is the 19th ordered observation); `p95Linear` is the interpolated variant.
 * Both are reported so the number can be compared with other tools.
 */
export function summarize(values, { digits = 3 } = {}) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value))
  if (clean.length === 0) {
    return {
      n: 0, mean: null, median: null, p95: null, p95Linear: null, p99: null,
      min: null, max: null, stdev: null,
    }
  }
  const sorted = [...clean].sort((a, b) => a - b)
  const sum = clean.reduce((total, value) => total + value, 0)
  const mean = sum / clean.length
  const variance = clean.length > 1
    ? clean.reduce((total, value) => total + (value - mean) ** 2, 0) / (clean.length - 1)
    : 0
  return {
    n: clean.length,
    mean: round(mean, digits),
    median: round(percentileLinear(sorted, 0.5), digits),
    p95: round(percentileNearestRank(sorted, 0.95), digits),
    p95Linear: round(percentileLinear(sorted, 0.95), digits),
    p99: round(percentileNearestRank(sorted, 0.99), digits),
    min: round(sorted[0], digits),
    max: round(sorted[sorted.length - 1], digits),
    stdev: round(Math.sqrt(variance), digits),
  }
}

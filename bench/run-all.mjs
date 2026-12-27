#!/usr/bin/env node
/**
 * Reproduce the complete baseline in one command.
 *
 * Order matters: latency-model reads plugin-e2e + live + local results, and
 * build-summary aggregates all four. The live steps use the real ACE Music
 * endpoint and require a valid grant; they never refresh the token and never
 * call any write/pay tool (only initialize, notifications/initialized,
 * tools/list, tools/call get_song).
 *
 * Usage:
 *   node bench/run-all.mjs
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const steps = [
  { name: 'live-network baseline', args: ['bench/live-bench.mjs', '--n=20', '--reused-n=20', '--warmup=1'] },
  { name: 'real-plugin end-to-end baseline', args: ['bench/plugin-e2e-bench.mjs'] },
  { name: 'local overhead baseline', args: ['bench/local-bench.mjs'] },
  { name: 'player latency model', args: ['bench/latency-model.mjs'] },
  { name: 'summary + file inventory', args: ['bench/build-summary.mjs'] },
]

for (const [index, step] of steps.entries()) {
  console.log(`\n=== [${index + 1}/${steps.length}] ${step.name}: node ${step.args.join(' ')} ===`)
  const result = spawnSync(process.execPath, step.args, { cwd: REPO_ROOT, stdio: 'inherit', env: process.env })
  if (result.error) {
    console.error(`[run-all] could not start ${step.args[0]}: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`[run-all] step "${step.name}" failed with exit code ${result.status}. Stopping.`)
    process.exit(result.status ?? 1)
  }
}
console.log('\n[run-all] baseline complete. See bench-results/baseline-summary.json')

#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAcceptanceMatrix } from '../src/matrix.js';
import { scheduleBatches } from '../src/window.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const scenarioCount = Number(process.env.SCENARIOS ?? 64);
const plan = JSON.parse(readFileSync(join(root, 'examples', 'plan.json'), 'utf8'));

const matrix = runAcceptanceMatrix({ scenarioCount });
const referenceSchedule = scheduleBatches(plan, {
  operationDurationMs: 1000,
  artifactInstallDurationMs: 2000,
});

const guarantees = {
  noUnbootableCommittedState: matrix.violations.length === 0,
  fullBatchSuccessRate: matrix.forwardSuccessRate,
  failureRollbackSuccessRate: matrix.rollbackSuccessRate,
  repeatedExecutionIdempotent: matrix.idempotencyChecks === matrix.forwardTotal,
  referenceNormalEnrollmentRequiredMs: referenceSchedule.requiredMs,
  referenceScheduleFitsDefaultWindow: referenceSchedule.requiredMs <= 30 * 60 * 1000,
};

const report = {
  node: process.version,
  scenarioCount,
  guarantees,
  matrix: {
    scenarioCount: matrix.scenarioCount,
    interruptionCases: matrix.interruptionCases,
    forwardTotal: matrix.forwardTotal,
    forwardSuccess: matrix.forwardSuccess,
    forwardSuccessRate: matrix.forwardSuccessRate,
    rollbackTotal: matrix.rollbackTotal,
    rollbackSuccess: matrix.rollbackSuccess,
    rollbackSuccessRate: matrix.rollbackSuccessRate,
    idempotencyChecks: matrix.idempotencyChecks,
    violations: matrix.violations,
    scenarios: matrix.scenarios,
  },
  referenceSchedule: {
    requiredMs: referenceSchedule.requiredMs,
    batches: referenceSchedule.schedule,
  },
};

mkdirSync(join(root, 'artifacts'), { recursive: true });
writeFileSync(join(root, 'artifacts', 'acceptance-report.json'), `${JSON.stringify(report, null, 2)}\n`);

console.log('Secure Boot staged enrollment acceptance');
console.log(`Scenarios: ${matrix.scenarioCount} (${matrix.interruptionCases} interruption points)`);
console.log(`Forward recovery: ${matrix.forwardSuccess}/${matrix.forwardTotal} (${(matrix.forwardSuccessRate * 100).toFixed(2)}%)`);
console.log(`Rollback recovery: ${matrix.rollbackSuccess}/${matrix.rollbackTotal} (${(matrix.rollbackSuccessRate * 100).toFixed(2)}%)`);
console.log(`Idempotent replays checked: ${matrix.idempotencyChecks}`);
console.log(`Reference enrollment estimated duration: ${referenceSchedule.requiredMs} ms`);
console.log(`Report: artifacts/acceptance-report.json`);

if (matrix.violations.length > 0) {
  console.error(`Acceptance failed with ${matrix.violations.length} violations:`);
  for (const violation of matrix.violations.slice(0, 50)) console.error(`- ${violation}`);
  process.exit(1);
}
if (matrix.forwardSuccessRate !== 1 || matrix.rollbackSuccessRate !== 1) {
  console.error('Acceptance failed: success rates are not 100%');
  process.exit(1);
}
console.log('ACCEPTANCE PASSED: 100% forward and rollback recovery');

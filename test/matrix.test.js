import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAcceptanceMatrix } from '../src/matrix.js';

test('randomized key bundles and signed images pass every interruption recovery and rollback', () => {
  const report = runAcceptanceMatrix({ scenarioCount: 18, startSeed: 101 });

  assert.equal(report.violations.length, 0, report.violations.join('\n'));
  assert.ok(report.scenarioCount >= 18);
  assert.ok(report.forwardTotal >= 150, `forward cases=${report.forwardTotal}`);
  assert.equal(report.forwardSuccess, report.forwardTotal);
  assert.equal(report.rollbackSuccess, report.rollbackTotal);
  assert.equal(report.idempotencyChecks, report.forwardTotal);
  assert.equal(report.forwardSuccessRate, 1);
  assert.equal(report.rollbackSuccessRate, 1);

  for (const scenario of report.scenarios) {
    assert.equal(scenario.forwardSuccess, scenario.interruptionPoints);
    assert.equal(scenario.rollbackSuccess, scenario.interruptionPoints);
    assert.ok(scenario.topology.keyCount > 7);
    assert.ok(scenario.topology.imageCount >= 1);
  }
});

test('a second deterministic matrix seed set also has zero invariant violations', () => {
  const report = runAcceptanceMatrix({ scenarioCount: 8, startSeed: 9001 });
  assert.equal(report.violations.length, 0, report.violations.join('\n'));
  assert.equal(report.forwardSuccess, report.forwardTotal);
  assert.equal(report.rollbackSuccess, report.rollbackTotal);
});

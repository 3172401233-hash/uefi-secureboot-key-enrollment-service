import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyBundle } from '../src/index.js';
import {
  EnrollmentCrash,
  hydrateNode,
  runFleetEnrollment,
  runNodeEnrollment,
  rollbackFleet,
  serializeNode,
} from '../src/orchestrator.js';
import { planHistoryRollback } from '../src/recovery.js';
import { scheduleBatches } from '../src/window.js';
import { loadDirectory, loadPlan, makeNode } from '../test-support/scenario.mjs';

const durationOptions = { operationDurationMs: 1000, artifactInstallDurationMs: 2000 };

test('reference enrollment fits its estimated maintenance window and completes', () => {
  const plan = loadPlan();
  const directory = loadDirectory(plan);
  const schedule = scheduleBatches(plan, durationOptions);
  assert.equal(schedule.requiredMs, 9000);

  const node = makeNode(plan, 'window-full');
  const report = runNodeEnrollment(node, plan, directory, {
    ...durationOptions,
    window: { durationMs: schedule.requiredMs },
  });

  assert.equal(report.status, 'completed');
  assert.equal(report.bootable, true);
  assert.equal(report.fullyEnrolled, true);
  assert.equal(report.clockMs, schedule.requiredMs);
  assert.deepEqual([...node.applied], plan.batches.flatMap((batch) => batch.operations.map((op) => op.id)));
});

test('a tight window stops at a batch boundary and replay does not enlarge the change set', () => {
  const plan = loadPlan();
  const directory = loadDirectory(plan);
  const node = makeNode(plan, 'window-defer');

  const first = runNodeEnrollment(node, plan, directory, {
    ...durationOptions,
    window: { durationMs: 4000 },
  });
  assert.equal(first.status, 'deferred-window');
  assert.equal(first.deferredBatchId, 'B3-artifact-install');
  assert.deepEqual(first.completedBatches, ['B1-kek-add', 'B2-db-add']);
  assert.equal(first.clockMs, 3000);
  assert.equal(node.artifacts.shim.id, 'shim-2024');
  assert.equal(new KeyBundle(node.bundle).db.has('DB-NEW'), true);

  const replaySameWindow = runNodeEnrollment(node, plan, directory, {
    ...durationOptions,
    window: { durationMs: 4000 },
    clockMs: first.clockMs,
  });
  assert.equal(replaySameWindow.status, 'deferred-window');
  assert.equal(replaySameWindow.committedSteps.length, 0);
  assert.equal(replaySameWindow.changed, false);

  const nextWindow = runNodeEnrollment(node, plan, directory, {
    ...durationOptions,
    window: { durationMs: 20000 },
  });
  assert.equal(nextWindow.status, 'completed');
  assert.equal(nextWindow.bootable, true);
  assert.equal(node.artifacts.shim.id, 'shim-2026');
});

test('fleet execution respects scope and repeated execution is idempotent', () => {
  const plan = loadPlan();
  const directory = loadDirectory(plan);
  const selected = makeNode(plan, 'node-selected');
  const untouchedOne = makeNode(plan, 'node-other-1');
  const untouchedTwo = makeNode(plan, 'node-other-2');
  const beforeOne = serializeNode(untouchedOne);
  const beforeTwo = serializeNode(untouchedTwo);

  const first = runFleetEnrollment(
    [selected, untouchedOne, untouchedTwo],
    plan,
    directory,
    { ...durationOptions, window: { durationMs: 20000 }, scopeIds: ['node-selected'] },
  );
  assert.equal(first.summary.total, 3);
  assert.equal(first.summary.selected, 1);
  assert.equal(first.summary.completed, 1);
  assert.equal(first.summary.succeeded, true);
  assert.equal(selected.applied.size, 7);
  assert.equal(serializeNode(untouchedOne), beforeOne);
  assert.equal(serializeNode(untouchedTwo), beforeTwo);

  const second = runFleetEnrollment(
    [selected, untouchedOne, untouchedTwo],
    plan,
    directory,
    { ...durationOptions, window: { durationMs: 20000 }, scopeIds: ['node-selected'] },
  );
  const selectedReport = second.reports.find((report) => report.nodeId === 'node-selected');
  assert.equal(selectedReport.status, 'completed');
  assert.equal(selectedReport.changed, false);
  assert.equal(selectedReport.committedSteps.length, 0);
  assert.equal(selected.history.length, 8);
  assert.equal(serializeNode(untouchedOne), beforeOne);
  assert.equal(serializeNode(untouchedTwo), beforeTwo);

  const rollback = rollbackFleet([selected, untouchedOne, untouchedTwo], directory, {
    scopeIds: ['node-selected'],
  });
  assert.equal(rollback.summary.succeeded, true);
  const selectedRollback = rollback.reports.find((report) => report.nodeId === 'node-selected');
  assert.equal(selectedRollback.safe, true);
  assert.ok(new KeyBundle(selectedRollback.resultingBundle).equals(plan.initialBundle));
  assert.equal(selectedRollback.resultingArtifacts.shim.id, 'shim-2024');
  assert.equal(serializeNode(untouchedOne), beforeOne);
  assert.equal(serializeNode(untouchedTwo), beforeTwo);
});

test('a crash after a committed step survives hydration and can be rolled back', () => {
  const plan = loadPlan();
  const directory = loadDirectory(plan);
  const node = makeNode(plan, 'node-crash');
  const snapshots = [];

  assert.throws(
    () => runNodeEnrollment(node, plan, directory, {
      ...durationOptions,
      window: { durationMs: 99999 },
      onCommit: (committedNode) => snapshots.push(serializeNode(committedNode)),
      faultPolicy: ({ report }) => (report.committedSteps.length === 3 ? 'crash' : null),
    }),
    EnrollmentCrash,
  );

  assert.equal(snapshots.length, 3);
  const crashed = hydrateNode(snapshots.at(-1));
  crashed.reboot();
  assert.equal(crashed.rebootCount, 1);
  assert.equal(crashed.applied.size, 3);

  const rollback = planHistoryRollback(crashed, directory);
  assert.equal(rollback.safe, true, JSON.stringify(rollback.failures));
  assert.ok(new KeyBundle(rollback.resultingBundle).equals(plan.initialBundle));
  assert.equal(rollback.resultingArtifacts.shim.id, 'shim-2024');
  assert.ok(rollback.steps.every((step) => step.bootable === true));
});

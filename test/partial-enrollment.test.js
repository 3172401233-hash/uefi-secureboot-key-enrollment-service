import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateNode } from '../src/index.js';
import { loadDirectory, loadPlan, makeNode, recoverNode } from '../test-support/scenario.mjs';

describe('partial enrollment planning', () => {
  let plan;
  let directory;

  beforeEach(() => {
    plan = loadPlan();
    directory = loadDirectory(plan);
  });

  test('a fresh node may start at batch 1 and every batch stays bootable', () => {
    const node = makeNode(plan, 'node-fresh');
    const report = evaluateNode(node, plan, directory);

    assert.equal(report.bootable, true);
    assert.deepEqual(report.safeBatches.map((batch) => batch.id), plan.batches.map((b) => b.id));
    assert.equal(report.blockedBatches.length, 0);
    assert.equal(report.fullyEnrolled, true);
  });

  test('a node stuck mid B2 resumes with only the missing operation', () => {
    const partial = recoverNode(
      plan,
      'node-mid-b2',
      ['op-1', 'op-2'],
      {
        pk: 'PK-OLD',
        kek: ['KEK-OLD', 'KEK-NEW'],
        db: ['DB-OLD', 'DB-BRIDGE'],
        dbx: [],
      },
      plan.initialArtifacts,
    );

    const report = evaluateNode(partial, plan, directory);
    assert.equal(report.partialBatches[0].id, 'B2-db-add');
    assert.equal(report.partialBatches[0].partial, true);

    const b2 = report.safeBatches.find((batch) => batch.id === 'B2-db-add');
    assert.deepEqual(b2.remainingOperations, ['op-3']);
    assert.deepEqual(report.safeBatches.map((b) => b.id), plan.batches.slice(1).map((b) => b.id));
  });

  test('applying only the first operation of a batch leaves a resumable partial state', () => {
    const node = makeNode(plan, 'node-batch-partial');
    node.applyOperation(plan.batches[0].operations[0], directory);
    node.applyOperation(plan.batches[1].operations[0], directory);

    assert.deepEqual([...node.applied], ['op-1', 'op-2']);
    const report = evaluateNode(node, plan, directory);
    assert.equal(report.partialBatches[0].id, 'B2-db-add');
    assert.deepEqual(report.safeBatches[0].remainingOperations, ['op-3']);
    assert.equal(report.safeBatches[0].blockedReasons.length, 0);
  });

  test('a dbx revocation while the old shim is still installed is blocked as unbootable', () => {
    const node = makeNode(plan, 'node-early-retire');
    node.applyOperation(plan.batches[0].operations[0], directory);
    node.applyOperation(plan.batches[1].operations[0], directory);
    node.applyOperation(plan.batches[1].operations[1], directory);

    const dangerousPlan = {
      batches: [{
        id: 'rogue-dbx',
        phase: 9,
        description: 'revoke the old db key without installing new artifacts',
        operations: [plan.batches[2].operations[0]],
      }],
    };
    const report = evaluateNode(node, plan, directory);
    const rogueReport = evaluateNode(node, dangerousPlan, directory);
    const blocked = rogueReport.blockedBatches.find((batch) => batch.id === 'rogue-dbx');
    assert.ok(blocked, 'rogue dbx batch should be blocked');
    assert.match(JSON.stringify(blocked.blockedReasons), /unbootable|not trusted/);
  });

  test('a KEK operation not signed by the PK is rejected', () => {
    const node = makeNode(plan, 'node-bad-signer');
    const forged = { ...plan.batches[0].operations[0], signedBy: 'KEK-OLD' };
    const result = node.applyOperation(forged, directory);
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(' '), /must be signed by the current PK/);
  });

  test('idempotent add/remove operations cannot be replayed onto a node', () => {
    const node = makeNode(plan, 'node-replay');
    node.applyOperation(plan.batches[0].operations[0], directory);
    const replay = node.applyOperation(plan.batches[0].operations[0], directory);
    assert.equal(replay.ok, false);
    assert.match(replay.reasons.join(' '), /already contains/);

    const removeMissing = { target: 'KEK', action: 'remove', key: 'KEK-GHOST', signedBy: 'PK-OLD' };
    const missing = node.applyOperation(removeMissing, directory);
    assert.equal(missing.ok, false);
    assert.match(missing.reasons.join(' '), /does not contain/);
  });
});

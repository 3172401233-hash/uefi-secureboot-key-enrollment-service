import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  KeyBundle,
  buildRollback,
  executeRollback,
  isBootable,
} from '../src/index.js';
import { advance, loadDirectory, loadPlan, makeNode } from '../test-support/scenario.mjs';

function applyInverseToProbe(bundle, inverse) {
  const next = bundle.clone();
  if (inverse.target === 'PK') {
    next.pk = inverse.key;
    return next;
  }
  const store = inverse.target === 'KEK' ? next.kek : inverse.target === 'DB' ? next.db : next.dbx;
  if (inverse.action === 'add') store.add(inverse.key);
  else store.delete(inverse.key);
  return next;
}

describe('rollback safety', () => {
  let plan;
  let directory;

  beforeEach(() => {
    plan = loadPlan();
    directory = loadDirectory(plan);
  });

  test('full rollback restores the original bundle, artifacts and boot chain', () => {
    const node = advance(
      makeNode(plan, 'node-rollback'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install', 'B4-db-retire'],
      { reboot: true },
    );

    const result = executeRollback(node, plan, directory);
    assert.equal(result.safe, true, JSON.stringify(result.failures));
    assert.equal(result.fullyRolledBack, true);
    assert.deepEqual(result.resultingBundle, plan.initialBundle);
    assert.equal(result.resultingArtifacts.shim.id, 'shim-2024');
    assert.equal(isBootable(
      new KeyBundle(result.resultingBundle),
      result.resultingArtifacts,
      directory,
    ).compatible, true);
    assert.equal(result.executedNode.applied.size, 0);
  });

  test('the dbx revocation is undone before the old shim is restored', () => {
    const node = advance(
      makeNode(plan, 'node-ordering'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install'],
    );

    const planned = buildRollback(node, plan, directory);
    assert.equal(planned.safe, true, JSON.stringify(planned.failures));
    const kinds = planned.steps.map((step) =>
      step.kind === 'inverse-operation' ? step.operation.target : step.kind);
    const restoreIndex = kinds.indexOf('restore-artifacts');
    assert.equal(kinds[0], 'DBX');
    assert.equal(restoreIndex, 1);
    assert.deepEqual(kinds, ['DBX', 'restore-artifacts', 'DB', 'DB', 'KEK']);
  });

  test('partial rollback returns the node to the state right before the target batch', () => {
    const node = advance(
      makeNode(plan, 'node-partial-rollback'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install'],
    );

    const result = executeRollback(node, plan, directory, { untilBatchId: 'B3-artifact-install' });
    assert.equal(result.safe, true, JSON.stringify(result.failures));
    assert.equal(result.fullyRolledBack, false);
    assert.equal(result.steps.length, 0);
    assert.deepEqual(result.resultingBundle, {
      pk: 'PK-OLD',
      kek: ['KEK-OLD', 'KEK-NEW'],
      db: ['DB-OLD', 'DB-BRIDGE', 'DB-NEW'],
      dbx: ['DB-OLD'],
    });
    assert.equal(result.resultingArtifacts.shim.id, 'shim-2026');
  });

  test('rolling back db keys while new shim stays installed is rejected', () => {
    const node = advance(
      makeNode(plan, 'node-unsafe-rollback'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install'],
    );
    node.history.forEach((entry) => { entry.artifactChange = null; });

    const result = buildRollback(node, plan, directory);
    assert.equal(result.safe, false);
    assert.match(JSON.stringify(result.failures), /unbootable/);
  });

  test('every intermediate rollback step keeps the node bootable', () => {
    const node = advance(
      makeNode(plan, 'node-stepwise'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install', 'B4-db-retire'],
    );

    const planned = buildRollback(node, plan, directory);
    assert.equal(planned.safe, true, JSON.stringify(planned.failures));
    const probe = node.clone();
    for (const step of planned.steps) {
      if (step.kind === 'restore-artifacts') {
        const record = probe.history.find((entry) => entry.batchId === step.batchId && entry.artifactChange);
        probe.artifacts = structuredClone(record.artifactChange.before);
      } else {
        probe.bundle = applyInverseToProbe(probe.bundle, step.operation);
        probe.applied.delete(step.operationId);
      }
      assert.equal(isBootable(probe.bundle, probe.artifacts, directory).compatible, true,
        `unbootable after ${step.kind} ${step.operationId ?? ''}`);
    }
  });

  test('a node with no history performs an empty, safe rollback', () => {
    const node = makeNode(plan, 'node-clean');
    const result = executeRollback(node, plan, directory);
    assert.equal(result.safe, true);
    assert.equal(result.steps.length, 0);
    assert.equal(result.fullyRolledBack, true);
  });
});

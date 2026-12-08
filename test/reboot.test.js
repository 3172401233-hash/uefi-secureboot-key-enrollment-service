import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  EnrollmentNode,
  KeyBundle,
  evaluateFleet,
  evaluateNode,
} from '../src/index.js';
import { advance, loadDirectory, loadPlan, makeNode, recoverNode } from '../test-support/scenario.mjs';

describe('cross-batch reboot persistence', () => {
  let plan;
  let directory;

  beforeEach(() => {
    plan = loadPlan();
    directory = loadDirectory(plan);
  });

  test('enrolled keys survive a reboot and the node resumes at the next batch', () => {
    const node = advance(
      makeNode(plan, 'node-reboot'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add'],
      { reboot: true },
    );

    assert.equal(node.rebootCount, 1);
    assert.deepEqual([...node.applied], ['op-1', 'op-2', 'op-3']);

    const report = evaluateNode(node, plan, directory);
    assert.deepEqual(report.safeBatches.map((b) => b.id), [
      'B3-artifact-install',
      'B4-db-retire',
      'B5-kek-retire',
      'B6-pk-rotate',
    ]);
    assert.equal(report.blockedBatches.length, 0);
  });

  test('a fleet with divergent progress gets per-node safe batches', () => {
    const slow = makeNode(plan, 'node-slow');
    const fast = advance(
      makeNode(plan, 'node-fast'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install', 'B4-db-retire'],
      { reboot: true },
    );

    const reports = evaluateFleet([slow, fast], plan, directory);
    assert.deepEqual(reports[0].safeBatches.map((b) => b.id), plan.batches.map((b) => b.id));
    assert.deepEqual(reports[1].safeBatches.map((b) => b.id), [
      'B5-kek-retire',
      'B6-pk-rotate',
    ]);
    assert.equal(reports[1].rebootCount, 1);
    assert.equal(reports[1].currentBundle.dbx.includes('DB-OLD'), true);
  });

  test('a node reconstructed from persisted variables keeps partial history', () => {
    const persisted = recoverNode(
      plan,
      'node-persisted',
      ['op-1', 'op-2', 'op-3'],
      {
        pk: 'PK-OLD',
        kek: ['KEK-OLD', 'KEK-NEW'],
        db: ['DB-OLD', 'DB-BRIDGE', 'DB-NEW'],
        dbx: [],
      },
      plan.initialArtifacts,
      2,
    );

    assert.equal(persisted.history.length, 3);
    const report = evaluateNode(persisted, plan, directory);
    assert.equal(report.partialBatches.length, 0);
    assert.equal(report.safeBatches[0].id, 'B3-artifact-install');
  });

  test('serializing and hydrating a node preserves the full enrollment state', () => {
    const node = advance(
      makeNode(plan, 'node-serialize'),
      plan,
      directory,
      ['B1-kek-add', 'B2-db-add', 'B3-artifact-install'],
      { reboot: true },
    );

    const hydrated = new EnrollmentNode(node.toJSON());
    assert.deepEqual(hydrated.bundle.toJSON(), node.bundle.toJSON());
    assert.deepEqual(hydrated.artifacts, node.artifacts);
    assert.equal(hydrated.rebootCount, 1);

    const report = evaluateNode(hydrated, plan, directory);
    assert.deepEqual(report.safeBatches.map((b) => b.id), [
      'B4-db-retire',
      'B5-kek-retire',
      'B6-pk-rotate',
    ]);
  });

  test('a node still booting old artifacts cannot skip to PK rotation', () => {
    const node = recoverNode(
      plan,
      'node-skipper',
      ['op-1', 'op-2', 'op-3'],
      new KeyBundle({
        pk: 'PK-OLD',
        kek: ['KEK-OLD', 'KEK-NEW'],
        db: ['DB-OLD', 'DB-BRIDGE', 'DB-NEW'],
        dbx: [],
      }).toJSON(),
      plan.initialArtifacts,
    );

    const roguePlan = {
      batches: [{
        id: 'rogue-dbx',
        phase: 9,
        description: 'revoke old db without switching artifacts',
        operations: [plan.batches[2].operations[0]],
      }],
    };
    const report = evaluateNode(node, roguePlan, directory);
    const blocked = report.blockedBatches.find((b) => b.id === 'rogue-dbx');
    assert.ok(blocked);
    assert.match(JSON.stringify(blocked.blockedReasons), /unbootable/);
  });
});

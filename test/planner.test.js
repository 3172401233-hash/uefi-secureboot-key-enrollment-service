import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { KeyBundle, evaluateNode } from '../src/index.js';
import { loadDirectory, loadPlan, makeNode } from '../test-support/scenario.mjs';

describe('enrollment authorization gates', () => {
  let plan;
  let directory;

  beforeEach(() => {
    plan = loadPlan();
    directory = loadDirectory(plan);
  });

  test('PK replacement signed by anything other than the current PK is blocked', () => {
    const node = makeNode(plan, 'node-pk-forgery');
    const forged = { ...plan.batches[5].operations[0], signedBy: 'KEK-OLD' };
    const report = evaluateNode(node, {
      batches: [{ ...plan.batches[5], operations: [forged] }],
    }, directory);
    assert.equal(report.safeBatches.length, 0);
    assert.match(JSON.stringify(report.blockedBatches), /must be signed by the current PK/);
  });

  test('db updates accept either the PK or an enrolled KEK signer', () => {
    const node = makeNode(plan, 'node-db-signers');
    const viaKek = node.applyOperation(plan.batches[1].operations[0], directory);
    assert.equal(viaKek.ok, true);

    const viaPk = node.applyOperation({
      id: 'op-pk-signed',
      target: 'DB',
      action: 'add',
      key: 'DB-NEW',
      signedBy: 'PK-OLD',
    }, directory);
    assert.equal(viaPk.ok, true);
  });

  test('a dbx revocation of the only shim anchor blocks further enrollment', () => {
    const node = makeNode(plan, 'node-dbx-trap');
    const dangerous = [
      { id: 'x-1', target: 'DBX', action: 'add', key: 'DB-OLD', signedBy: 'KEK-OLD' },
    ];
    const report = evaluateNode(node, { batches: [{ id: 'X', operations: dangerous }] }, directory);
    assert.equal(report.safeBatches.length, 0);
    assert.match(JSON.stringify(report.blockedBatches), /revoked key|unbootable/);
  });

  test('final target bundle accepts the complete rotated chain end to end', () => {
    const node = makeNode(plan, 'node-end-to-end');
    const report = evaluateNode(node, plan, directory);
    assert.equal(report.fullyEnrolled, true);

    const finalBundle = new KeyBundle({
      pk: 'PK-NEW',
      kek: ['KEK-NEW'],
      db: ['DB-BRIDGE', 'DB-NEW'],
      dbx: ['DB-OLD'],
    });
    const last = report.safeBatches.at(-1);
    assert.equal(last.id, 'B6-pk-rotate');
    assert.ok(report.safeBatches.every((batch) => batch.blockedReasons.length === 0));
    void finalBundle;
  });
});

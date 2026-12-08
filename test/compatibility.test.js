import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  KeyBundle,
  KeyDirectory,
  checkCompatibility,
  verifySignature,
} from '../src/index.js';
import { loadDirectory, loadPlan, makeNode } from '../test-support/scenario.mjs';

describe('artifact compatibility', () => {
  test('shim and images signed through a chained db key are accepted', () => {
    const plan = loadPlan();
    const directory = loadDirectory(plan);
    const bundle = new KeyBundle({
      pk: 'PK-OLD',
      kek: ['KEK-OLD', 'KEK-NEW'],
      db: ['DB-OLD', 'DB-NEW'],
      dbx: [],
    });
    const result = checkCompatibility(bundle, plan.batches[2].installArtifacts, directory);
    assert.equal(result.compatible, true, JSON.stringify(result.reasons));
    assert.deepEqual(result.shim.chain, ['DB-NEW', 'KEK-NEW', 'PK-NEW']);
    assert.equal(result.shim.trustedEntry, 'DB-NEW');
  });

  test('db anchor missing from the bundle breaks the shim chain', () => {
    const plan = loadPlan();
    const directory = loadDirectory(plan);
    const bundle = new KeyBundle(plan.initialBundle);
    const result = checkCompatibility(bundle, plan.batches[2].installArtifacts, directory);
    assert.equal(result.compatible, false);
    assert.match(result.reasons.join(' '), /no key in signature chain/);
  });

  test('a dbx entry anywhere in the signature chain revokes the artifact', () => {
    const plan = loadPlan();
    const directory = loadDirectory(plan);
    const bundle = new KeyBundle({ ...plan.initialBundle, dbx: ['KEK-OLD'] });
    const result = checkCompatibility(bundle, plan.initialArtifacts, directory);
    assert.equal(result.compatible, false);
    assert.match(result.reasons.join(' '), /revoked key/);
  });

  test('shim-embedded trust can authorize boot images without db coverage', () => {
    const plan = loadPlan();
    const directory = loadDirectory(plan);
    const bundle = new KeyBundle(plan.initialBundle);
    const artifacts = {
      shim: { id: 'shim-bridge', signer: 'DB-OLD', trusted: ['DB-BRIDGE'] },
      images: [{ id: 'kernel-bridge', signer: 'DB-BRIDGE' }],
    };
    const result = checkCompatibility(bundle, artifacts, directory);
    assert.equal(result.compatible, true, JSON.stringify(result.reasons));
  });

  test('unknown signer and cyclic chains are rejected', () => {
    const directory = new KeyDirectory([
      { id: 'A', issuer: 'B' },
      { id: 'B', issuer: 'A' },
    ]);
    const cyclic = verifySignature('A', ['A'], directory);
    assert.equal(cyclic.ok, false);
    assert.match(cyclic.reasons.join(' '), /cyclic/);

    const missing = verifySignature('GHOST', ['A'], directory);
    assert.equal(missing.ok, false);
    assert.match(missing.reasons.join(' '), /unknown signer/);
  });

  test('node state without a shim cannot be considered bootable', () => {
    const plan = loadPlan();
    const node = makeNode(plan, 'node-empty');
    node.artifacts = { shim: null, images: [] };
    const result = checkCompatibility(node.bundle, node.artifacts, loadDirectory(plan));
    assert.equal(result.compatible, false);
    assert.match(result.reasons.join(' '), /no shim/);
  });
});

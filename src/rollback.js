import { EnrollmentNode } from './node.js';
import { authorizeOperation } from './operations.js';
import { checkCompatibility, isBootable } from './trust.js';

function effectiveSigner(inverse, node) {
  if (inverse.target === 'PK' || inverse.target === 'KEK') {
    return node.bundle.pk;
  }
  const [kekSigner] = node.bundle.kek;
  return kekSigner ?? node.bundle.pk;
}

// Artifact installation is journaled as its own event by the orchestrator
// (kind: 'artifact-install'); the legacy batch path instead attaches the
// artifact change to the last operation record of the batch. Both shapes
// must drive the same restore step and never be probed as key inverses.
function isArtifactRestoreRecord(record) {
  return record?.kind === 'artifact-install'
    || (!record?.operationId && Boolean(record?.artifactChange));
}

function applyInverse(bundle, inverse) {
  const next = bundle.clone();
  const { target, action, key } = inverse;
  if (target === 'PK') {
    next.pk = key;
    return next;
  }
  const store = target === 'KEK' ? next.kek : target === 'DB' ? next.db : next.dbx;
  if (action === 'add') store.add(key);
  else store.delete(key);
  return next;
}

function probeInverse(node, record, directory) {
  if (!record?.inverse && !record?.operation) {
    return {
      ok: false,
      fatal: true,
      reasons: ['journal record has no inverse operation'],
    };
  }
  const inverse = structuredClone(
    record.inverse ?? inverseOperation(record.operation, record.bundleBefore ?? node.bundle.toJSON()),
  );
  inverse.signedBy = effectiveSigner(inverse, node);
  const authorization = authorizeOperation(inverse, node.bundle);
  if (!authorization.ok) {
    return {
      ok: false,
      fatal: true,
      reasons: authorization.reasons.map((reason) => `rollback: ${reason}`),
    };
  }

  const candidate = applyInverse(node.bundle, inverse);
  const boot = isBootable(candidate, node.artifacts, directory);
  if (!boot.compatible) {
    return {
      ok: false,
      fatal: false,
      reasons: boot.reasons.map((reason) => `rollback would make node unbootable: ${reason}`),
    };
  }
  return { ok: true, inverse, candidate };
}

function commitInverse(node, record, inverse, candidate) {
  node.bundle = candidate;
  node.applied.delete(record.operationId);
  return {
    kind: 'inverse-operation',
    operationId: record.operationId,
    batchId: record.batchId,
    operation: inverse,
  };
}

export function buildRollback(nodeInput, plan, directory, options = {}) {
  const node = nodeInput instanceof EnrollmentNode ? nodeInput.clone() : new EnrollmentNode(nodeInput);
  const targetBatchId = options.untilBatchId ?? null;

  const steps = [];
  const failures = [];
  const reversedHistory = [...node.history].reverse();
  const restoreByBatch = new Map();
  for (const entry of reversedHistory) {
    if (entry.artifactChange && !restoreByBatch.has(entry.batchId)) {
      restoreByBatch.set(entry.batchId, entry);
    }
  }

  const batchIds = [...new Set(reversedHistory.map((entry) => entry.batchId))];

  for (const batchId of batchIds) {
    if (targetBatchId && batchId === targetBatchId) break;

    const batchRecords = reversedHistory.filter((entry) => entry.batchId === batchId);
    const operationRecords = batchRecords.filter((record) => !isArtifactRestoreRecord(record));
    const restorePoint = restoreByBatch.get(batchId);

    if (!restorePoint) {
      for (const record of operationRecords) {
        const attempt = probeInverse(node, record, directory);
        if (!attempt.ok) {
          failures.push({ operationId: record.operationId, batchId, reasons: attempt.reasons });
          break;
        }
        steps.push(commitInverse(node, record, attempt.inverse, attempt.candidate));
      }
      if (failures.length) break;
      continue;
    }

    // Batch with an artifact switch: first reverse only the key operations
    // that keep the currently installed artifacts bootable (e.g. lifting a
    // dbx revocation), then restore the previous artifacts, then reverse the
    // remaining key operations against the restored artifacts.
    const deferred = [];
      for (const record of operationRecords) {
      const attempt = probeInverse(node, record, directory);
      if (attempt.ok) {
        steps.push(commitInverse(node, record, attempt.inverse, attempt.candidate));
      } else if (attempt.fatal) {
        failures.push({ operationId: record.operationId, batchId, reasons: attempt.reasons });
        break;
      } else {
        deferred.push(record);
      }
    }
    if (failures.length) break;

    const restore = checkCompatibility(node.bundle, restorePoint.artifactChange.before, directory);
    if (!restore.compatible) {
      failures.push({
        operationId: 'artifact-restore',
        batchId,
        reasons: restore.reasons.map((reason) => `artifact restore: ${reason}`),
      });
      break;
    }
    node.artifacts = structuredClone(restorePoint.artifactChange.before);
    steps.push({
      kind: 'restore-artifacts',
      batchId,
      from: restorePoint.artifactChange.after.shim.id,
      to: restorePoint.artifactChange.before.shim.id,
    });

    for (const record of deferred) {
      const attempt = probeInverse(node, record, directory);
      if (!attempt.ok) {
        failures.push({ operationId: record.operationId, batchId, reasons: attempt.reasons });
        break;
      }
      steps.push(commitInverse(node, record, attempt.inverse, attempt.candidate));
    }
    if (failures.length) break;
  }

  node.history = node.history.filter((entry) => node.applied.has(entry.operationId));

  if (targetBatchId && !plan.batches.some((batch) => batch.id === targetBatchId)) {
    failures.push({ operationId: null, batchId: targetBatchId, reasons: ['unknown target batch'] });
  }

  return {
    nodeId: node.id,
    safe: failures.length === 0,
    fullyRolledBack: node.applied.size === 0 && !targetBatchId,
    targetBatchId,
    steps,
    failures,
    resultingBundle: node.bundle.toJSON(),
    resultingArtifacts: structuredClone(node.artifacts),
  };
}

export function executeRollback(nodeInput, plan, directory, options = {}) {
  const planResult = buildRollback(nodeInput, plan, directory, options);
  if (!planResult.safe) return planResult;

  const node = nodeInput instanceof EnrollmentNode ? nodeInput.clone() : new EnrollmentNode(nodeInput);
  for (const step of planResult.steps) {
    if (step.kind === 'restore-artifacts') {
      const record = node.history.find((entry) => entry.batchId === step.batchId && entry.artifactChange);
      if (!record) {
        planResult.safe = false;
        planResult.failures.push({
          operationId: 'artifact-restore',
          batchId: step.batchId,
          reasons: ['no recorded artifact change available to restore'],
        });
        break;
      }
      node.artifacts = structuredClone(record.artifactChange.before);
    } else {
      const record = node.history.find((entry) => entry.operationId === step.operationId);
      const attempt = probeInverse(node, record, directory);
      if (!attempt.ok) {
        planResult.safe = false;
        planResult.failures.push({ operationId: step.operationId, batchId: step.batchId, reasons: attempt.reasons });
        break;
      }
      node.bundle = attempt.candidate;
      node.applied.delete(step.operationId);
      const boot = isBootable(node.bundle, node.artifacts, directory);
      if (!boot.compatible) {
        planResult.safe = false;
        planResult.failures.push({
          operationId: step.operationId,
          batchId: step.batchId,
          reasons: boot.reasons.map((reason) => `rollback would make node unbootable: ${reason}`),
        });
        break;
      }
    }
  }

  if (planResult.safe) {
    node.history = node.history.filter((entry) => node.applied.has(entry.operationId));
    planResult.resultingBundle = node.bundle.toJSON();
    planResult.resultingArtifacts = structuredClone(node.artifacts);
  }
  planResult.executedNode = node;
  return planResult;
}

import { EnrollmentNode } from './node.js';
import { authorizeOperation, inverseOperation } from './operations.js';
import { isBootable } from './trust.js';

function cloneJson(value) {
  return structuredClone(value);
}

function applyInverseToBundle(bundle, inverse) {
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

function signerForInverse(inverse, node) {
  if (inverse.target === 'PK' || inverse.target === 'KEK') return node.bundle.pk;
  return node.bundle.pk ?? [...node.bundle.kek][0] ?? null;
}

function eventKey(event) {
  return event.seq ?? event.operationId ?? `${event.kind ?? 'event'}:${event.batchId ?? ''}:${event.operationId ?? ''}`;
}

function targetRange(events, options) {
  if (options.beforeBatchId != null) {
    const index = events.findIndex((event) => event.batchId === options.beforeBatchId);
    if (index === -1) return { error: `unknown batch "${options.beforeBatchId}"` };
    return { firstIndex: index };
  }
  const batchId = options.afterBatchId ?? options.untilBatchId;
  if (batchId != null) {
    let lastIndex = -1;
    events.forEach((event, index) => {
      if (event.batchId === batchId) lastIndex = index;
    });
    if (lastIndex === -1) return { error: `unknown batch "${batchId}"` };
    return { firstIndex: lastIndex + 1 };
  }
  return { firstIndex: 0 };
}

export function planHistoryRollback(nodeInput, directory, options = {}) {
  const node = nodeInput instanceof EnrollmentNode ? nodeInput.clone() : new EnrollmentNode(nodeInput);
  const events = node.history;
  const range = targetRange(events, options);
  if (range.error) {
    return {
      safe: false,
      steps: [],
      failures: [{ operationId: null, batchId: options.beforeBatchId ?? options.afterBatchId ?? options.untilBatchId ?? null, reasons: [range.error] }],
      resultNode: node,
      resultingBundle: node.bundle.toJSON(),
      resultingArtifacts: cloneJson(node.artifacts),
    };
  }

  const steps = [];
  const failures = [];
  const removedKeys = new Set();
  const undoEvents = events.slice(range.firstIndex).reverse();

  for (const event of undoEvents) {
    if (event.kind === 'artifact-install') {
      const change = event.artifactChange;
      const previousArtifacts = cloneJson(change.before);
      const boot = isBootable(node.bundle, previousArtifacts, directory);
      if (!boot.compatible) {
        failures.push({
          operationId: 'artifact-restore',
          batchId: event.batchId,
          reasons: boot.reasons.map((reason) => `rollback artifact restore: ${reason}`),
        });
        break;
      }
      node.artifacts = previousArtifacts;
      removedKeys.add(eventKey(event));
      steps.push({
        kind: 'restore-artifacts',
        seq: event.seq ?? null,
        batchId: event.batchId,
        operationId: null,
        fromShimId: change.after?.shim?.id ?? null,
        toShimId: change.before?.shim?.id ?? null,
        bootable: true,
      });
      continue;
    }

    const inverse = cloneJson(event.inverse ?? inverseOperation(event.operation, event.bundleBefore ?? node.bundle.toJSON()));
    inverse.signedBy = signerForInverse(inverse, node);
    const authorization = authorizeOperation(inverse, node.bundle);
    if (!authorization.ok) {
      failures.push({
        operationId: event.operationId,
        batchId: event.batchId,
        reasons: authorization.reasons.map((reason) => `rollback authorization: ${reason}`),
      });
      break;
    }

    const candidateBundle = applyInverseToBundle(node.bundle, inverse);
    const boot = isBootable(candidateBundle, node.artifacts, directory);
    if (!boot.compatible) {
      failures.push({
        operationId: event.operationId,
        batchId: event.batchId,
        reasons: boot.reasons.map((reason) => `rollback would make node unbootable: ${reason}`),
      });
      break;
    }

    node.bundle = candidateBundle;
    node.applied.delete(event.operationId);
    removedKeys.add(eventKey(event));
    steps.push({
      kind: 'inverse-operation',
      seq: event.seq ?? null,
      batchId: event.batchId,
      operationId: event.operationId,
      operation: inverse,
      bootable: true,
    });
  }

  const safe = failures.length === 0;
  if (safe) {
    node.history = node.history.filter((event) => !removedKeys.has(eventKey(event)));
  }

  return {
    safe,
    steps,
    failures,
    resultNode: node,
    executedNode: node,
    resultingBundle: node.bundle.toJSON(),
    resultingArtifacts: cloneJson(node.artifacts),
    rolledBackEventCount: steps.length,
  };
}

export function executeHistoryRollback(nodeInput, directory, options = {}) {
  return planHistoryRollback(nodeInput, directory, options);
}

export function rollbackToBaseline(nodeInput, directory, options = {}) {
  return planHistoryRollback(nodeInput, directory, { ...options, mode: 'all' });
}

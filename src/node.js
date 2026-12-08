import { applyOperation, authorizeOperation, inverseOperation } from './operations.js';
import { checkCompatibility } from './trust.js';
import { KeyBundle } from './keys.js';

export class EnrollmentNode {
  constructor({
    id,
    bundle,
    artifacts,
    appliedOperationIds = [],
    history = [],
    rebootCount = 0,
  }) {
    this.id = id;
    this.bundle = bundle instanceof KeyBundle ? bundle.clone() : new KeyBundle(bundle);
    this.artifacts = structuredClone(artifacts);
    this.applied = new Set(appliedOperationIds);
    this.history = structuredClone(history);
    this.rebootCount = rebootCount;
  }

  clone() {
    return new EnrollmentNode(this.toJSON());
  }

  reboot() {
    this.rebootCount += 1;
    return this;
  }

  installArtifacts(artifacts, directory) {
    const result = checkCompatibility(this.bundle, artifacts, directory);
    if (!result.compatible) {
      return { ok: false, reasons: result.reasons, artifactChange: null };
    }
    const previous = structuredClone(this.artifacts);
    this.artifacts = structuredClone(artifacts);
    return { ok: true, reasons: [], artifactChange: { before: previous, after: this.artifacts } };
  }

  recordArtifactInstallation(artifacts, directory, batchId = null) {
    const install = this.installArtifacts(artifacts, directory);
    if (!install.ok) return install;
    const record = {
      kind: 'artifact-install',
      seq: this.history.length + 1,
      operationId: null,
      batchId,
      artifactChange: install.artifactChange,
      bundleBefore: this.bundle.toJSON(),
      rebootAfter: this.rebootCount,
    };
    this.history.push(record);
    return { ok: true, reasons: [], record, artifactChange: install.artifactChange };
  }

  applyOperation(operation, directory) {
    const authorization = authorizeOperation(operation, this.bundle);
    if (!authorization.ok) return { ok: false, reasons: authorization.reasons };

    const candidateBundle = applyOperation(this.bundle, operation);
    const boot = checkCompatibility(candidateBundle, this.artifacts, directory);
    if (!boot.compatible) {
      return {
        ok: false,
        committed: false,
        reasons: boot.reasons.map((reason) => `${operation.id}: node unbootable after op (${reason})`),
        boot,
      };
    }

    const before = this.bundle.clone();
    this.bundle = candidateBundle;
    const record = {
      kind: 'operation',
      seq: this.history.length + 1,
      operationId: operation.id,
      batchId: operation.batchId,
      operation: structuredClone(operation),
      bundleBefore: before.toJSON(),
      inverse: inverseOperation(operation, before),
      rebootAfter: this.rebootCount,
      artifactChange: null,
    };
    this.applied.add(operation.id);
    this.history.push(record);
    return { ok: true, reasons: [], record, boot, committed: true };
  }

  applyBatch(batch, directory) {
    const node = this.clone();
    const result = {
      node,
      batchId: batch.id,
      completed: true,
      applied: [],
      artifactChange: null,
      failures: [],
    };

    if (batch.installArtifacts
      && node.artifacts.shim?.id !== batch.installArtifacts.shim?.id) {
      const install = node.installArtifacts(batch.installArtifacts, directory);
      if (!install.ok) {
        result.completed = false;
        result.failures.push({ operationId: null, reasons: install.reasons });
        return result;
      }
      result.artifactChange = install.artifactChange;
    }

    for (const operation of batch.operations ?? []) {
      if (node.applied.has(operation.id)) continue;
      const step = node.applyOperation({ ...operation, batchId: batch.id }, directory);
      if (!step.ok) {
        result.completed = false;
        result.failures.push({ operationId: operation.id, reasons: step.reasons });
        return result;
      }
      result.applied.push(operation.id);
    }

    if (result.artifactChange) {
      const batchRecord = node.history.findLast((entry) => entry.batchId === batch.id);
      if (batchRecord) batchRecord.artifactChange = result.artifactChange;
    }

    return result;
  }

  toJSON() {
    return {
      id: this.id,
      bundle: this.bundle.toJSON(),
      artifacts: structuredClone(this.artifacts),
      appliedOperationIds: [...this.applied],
      history: structuredClone(this.history),
      rebootCount: this.rebootCount,
    };
  }
}

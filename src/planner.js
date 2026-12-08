import { EnrollmentNode } from './node.js';
import { authorizeOperation } from './operations.js';
import { checkCompatibility, isBootable } from './trust.js';

function describeBatch(batch) {
  return {
    id: batch.id,
    phase: batch.phase,
    description: batch.description,
    completed: false,
    partial: false,
    blockedReasons: [],
    remainingOperations: (batch.operations ?? []).map((op) => op.id),
  };
}

function summarize(batch, pending) {
  const summary = describeBatch(batch);
  summary.remainingOperations = pending.map((op) => op.id);
  return summary;
}

export function evaluateNode(nodeInput, plan, directory) {
  const node = nodeInput instanceof EnrollmentNode ? nodeInput : new EnrollmentNode(nodeInput);
  const report = {
    nodeId: node.id,
    rebootCount: node.rebootCount,
    currentBundle: node.bundle.toJSON(),
    safeBatches: [],
    blockedBatches: [],
    partialBatches: [],
    enrolledOperations: [...node.applied],
  };

  let simulation = node.clone();

  for (const batch of plan.batches) {
    const operations = batch.operations ?? [];
    const pending = operations.filter((op) => !simulation.applied.has(op.id));
    const appliedCount = operations.length - pending.length;

    if (pending.length === 0) {
      if (batch.installArtifacts
        && simulation.artifacts.shim?.id !== batch.installArtifacts.shim?.id) {
        const install = checkCompatibility(simulation.bundle, batch.installArtifacts, directory);
        const summary = {
          ...describeBatch(batch),
          remainingOperations: ['<artifact-install>'],
        };
        if (install.compatible) report.safeBatches.push(summary);
        else {
          summary.blockedReasons = install.reasons;
          report.blockedBatches.push(summary);
        }
      }
      continue;
    }

    const summary = summarize(batch, pending);
    if (appliedCount > 0) {
      summary.partial = true;
      report.partialBatches.push(summary);
    }

    const reasons = [];
    for (const operation of pending) {
      const authorization = authorizeOperation(operation, simulation.bundle);
      if (!authorization.ok) {
        reasons.push(...authorization.reasons.map((reason) => `${operation.id}: ${reason}`));
      }
    }

    if (!reasons.length) {
      let probe = simulation.clone();

      if (batch.installArtifacts
        && probe.artifacts.shim?.id !== batch.installArtifacts.shim?.id) {
        const install = checkCompatibility(probe.bundle, batch.installArtifacts, directory);
        if (!install.compatible) {
          reasons.push(...install.reasons.map((reason) => `artifact install: ${reason}`));
        } else {
          probe.installArtifacts(batch.installArtifacts, directory);
        }
      }

      for (const operation of pending) {
        const step = probe.applyOperation({ ...operation, batchId: batch.id }, directory);
        if (!step.ok) {
          reasons.push(...step.reasons);
          continue;
        }
        const boot = isBootable(probe.bundle, probe.artifacts, directory);
        if (!boot.compatible) {
          reasons.push(...boot.reasons.map((reason) => `${operation.id}: node unbootable after op (${reason})`));
        }
      }
      if (reasons.length === 0) simulation = probe;
    }

    summary.blockedReasons = reasons;
    if (reasons.length) report.blockedBatches.push(summary);
    else report.safeBatches.push(summary);

    if (reasons.length) break;
  }

  report.fullyEnrolled = plan.batches.every((batch) => {
    const operationsDone = (batch.operations ?? []).every((op) => simulation.applied.has(op.id));
    const artifactsInstalled = !batch.installArtifacts
      || simulation.artifacts.shim?.id === batch.installArtifacts.shim?.id;
    return operationsDone && artifactsInstalled;
  });
  report.bootable = isBootable(node.bundle, node.artifacts, directory).compatible;
  return report;
}

export function evaluateFleet(nodeInputs, plan, directory) {
  return nodeInputs.map((node) => evaluateNode(node, plan, directory));
}

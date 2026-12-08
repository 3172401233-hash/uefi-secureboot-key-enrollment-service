import { isDeepStrictEqual } from 'node:util';
import { EnrollmentNode } from './node.js';
import { isBootable } from './trust.js';
import { createWindow, microstepDuration } from './window.js';
import { planHistoryRollback } from './recovery.js';

export class EnrollmentCrash extends Error {
  constructor(details) {
    super(`simulated enrollment crash after ${details.batchId ?? 'unknown'}:${details.stepKind ?? 'step'}`);
    this.name = 'EnrollmentCrash';
    this.details = details;
  }
}

export function serializeNode(node) {
  return JSON.stringify(node instanceof EnrollmentNode ? node.toJSON() : node);
}

export function hydrateNode(serialized) {
  return new EnrollmentNode(typeof serialized === 'string' ? JSON.parse(serialized) : serialized);
}

export function artifactsMatch(current, expected) {
  if (!expected) return true;
  return isDeepStrictEqual(current, expected);
}

export function planMicrosteps(batch, node, options = {}) {
  const steps = [];
  if (batch.installArtifacts && !artifactsMatch(node.artifacts, batch.installArtifacts)) {
    steps.push({
      kind: 'artifact-install',
      batchId: batch.id,
      artifact: batch.installArtifacts,
      durationMs: microstepDuration({ kind: 'artifact-install' }, options),
    });
  }
  for (const operation of batch.operations ?? []) {
    if (node.applied.has(operation.id)) continue;
    steps.push({
      kind: 'operation',
      batchId: batch.id,
      operation,
      durationMs: microstepDuration({}, options),
    });
  }
  return steps;
}

export function applyMicrostep(node, step, batch, directory) {
  if (step.kind === 'artifact-install') {
    return node.recordArtifactInstallation(step.artifact, directory, batch.id);
  }
  return node.applyOperation({ ...step.operation, batchId: batch.id }, directory);
}

function normalizeWindow(options) {
  if (options.window) return createWindow(options.window);
  if (options.windowMs != null) {
    return createWindow({ startMs: options.windowStartMs ?? 0, durationMs: options.windowMs });
  }
  return null;
}

function summarizeFleet(reports) {
  const selected = reports.filter((report) => report.status !== 'out-of-scope');
  const count = (status) => selected.filter((report) => report.status === status).length;
  return {
    total: reports.length,
    selected: selected.length,
    completed: count('completed'),
    blocked: count('blocked'),
    deferredWindow: count('deferred-window'),
    crashed: count('crashed'),
    succeeded: selected.length > 0 && selected.every((report) => report.status === 'completed'),
  };
}

export function runNodeEnrollment(nodeInput, plan, directory, options = {}) {
  const node = nodeInput instanceof EnrollmentNode ? nodeInput : new EnrollmentNode(nodeInput);
  const windowSpec = normalizeWindow(options);
  let clockMs = options.clockMs ?? windowSpec?.startMs ?? 0;

  const report = {
    nodeId: node.id,
    status: 'running',
    changed: false,
    committedSteps: [],
    completedBatches: [],
    executedOperationIds: [],
    installedArtifactBatches: [],
    failures: [],
    clockMs,
    windowEndMs: windowSpec?.endMs ?? null,
    deferredBatchId: null,
    crash: null,
    bootable: false,
    bootReasons: [],
    fullyEnrolled: false,
    node,
  };

  for (const batch of plan.batches ?? []) {
    const microsteps = planMicrosteps(batch, node, options);
    if (microsteps.length === 0) {
      report.completedBatches.push(batch.id);
      continue;
    }

    const remainingMs = microsteps.reduce((total, step) => total + step.durationMs, 0);
    if (windowSpec && clockMs + remainingMs > windowSpec.endMs) {
      report.status = 'deferred-window';
      report.deferredBatchId = batch.id;
      report.clockMs = clockMs;
      return report;
    }

    for (const step of microsteps) {
      const result = applyMicrostep(node, step, batch, directory);
      if (!result.ok) {
        report.status = 'blocked';
        report.failures.push({
          batchId: batch.id,
          operationId: step.operation?.id ?? null,
          reasons: result.reasons,
        });
        report.clockMs = clockMs;
        return report;
      }

      clockMs += step.durationMs;
      report.changed = true;
      const committed = {
        kind: step.kind,
        batchId: batch.id,
        operationId: step.operation?.id ?? null,
        durationMs: step.durationMs,
        clockMs,
      };
      report.committedSteps.push(committed);
      if (step.kind === 'operation') report.executedOperationIds.push(step.operation.id);
      if (step.kind === 'artifact-install') report.installedArtifactBatches.push(batch.id);

      options.onCommit?.(node, { ...committed, step });
      const fault = options.faultPolicy?.({ node, batch, step, clockMs, report });
      if (fault === 'crash') {
        report.status = 'crashed';
        report.crash = { batchId: batch.id, stepKind: step.kind, operationId: step.operation?.id ?? null, clockMs };
        report.clockMs = clockMs;
        throw new EnrollmentCrash(report.crash);
      }
    }
    report.completedBatches.push(batch.id);
  }

  const boot = isBootable(node.bundle, node.artifacts, directory);
  report.bootable = boot.compatible;
  report.bootReasons = boot.reasons;
  report.fullyEnrolled = (plan.batches ?? []).every((batch) => {
    const operationsDone = (batch.operations ?? []).every((operation) => node.applied.has(operation.id));
    const artifactsDone = !batch.installArtifacts || artifactsMatch(node.artifacts, batch.installArtifacts);
    return operationsDone && artifactsDone;
  });
  report.status = report.fullyEnrolled && boot.compatible ? 'completed' : 'incomplete';
  report.clockMs = clockMs;
  return report;
}

export function runFleetEnrollment(nodes, plan, directory, options = {}) {
  const scope = options.scopeIds ? new Set(options.scopeIds) : null;
  const reports = [];
  for (const nodeInput of nodes) {
    const nodeId = nodeInput instanceof EnrollmentNode ? nodeInput.id : nodeInput?.id;
    if (scope && !scope.has(nodeId)) {
      reports.push({ nodeId, status: 'out-of-scope', changed: false });
      continue;
    }
    try {
      reports.push(runNodeEnrollment(nodeInput, plan, directory, options));
    } catch (error) {
      if (error instanceof EnrollmentCrash) {
        reports.push({ nodeId, status: 'crashed', changed: true, crash: error.details, failures: [] });
      } else {
        throw error;
      }
    }
  }
  return { reports, summary: summarizeFleet(reports) };
}

export function rollbackFleet(nodes, directory, options = {}) {
  const scope = options.scopeIds ? new Set(options.scopeIds) : null;
  const reports = [];
  for (const nodeInput of nodes) {
    const nodeId = nodeInput instanceof EnrollmentNode ? nodeInput.id : nodeInput?.id;
    if (scope && !scope.has(nodeId)) {
      reports.push({ nodeId, safe: true, status: 'out-of-scope', steps: [], failures: [] });
      continue;
    }
    const result = planHistoryRollback(nodeInput, directory, options);
    reports.push({ nodeId, ...result, status: result.safe ? 'rolled-back' : 'rollback-failed' });
  }
  const selected = reports.filter((report) => report.status !== 'out-of-scope');
  return {
    reports,
    summary: {
      total: reports.length,
      selected: selected.length,
      succeeded: selected.every((report) => report.safe),
      failed: selected.filter((report) => !report.safe).length,
      outOfScope: reports.filter((report) => report.status === 'out-of-scope').length,
    },
  };
}

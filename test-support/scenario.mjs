import { EnrollmentNode, KeyBundle, KeyDirectory } from '../src/index.js';
import planJson from '../examples/plan.json' with { type: 'json' };

export function loadPlan() {
  return structuredClone(planJson);
}

export function loadDirectory(plan = loadPlan()) {
  return new KeyDirectory(plan.keys);
}

export function makeNode(plan, id, overrides = {}) {
  return new EnrollmentNode({
    id,
    bundle: new KeyBundle(plan.initialBundle),
    artifacts: structuredClone(plan.initialArtifacts),
    ...overrides,
  });
}

export function advance(node, plan, directory, batchIds, { reboot = false } = {}) {
  let current = node;
  for (const batchId of batchIds) {
    const batch = plan.batches.find((entry) => entry.id === batchId);
    const result = current.applyBatch(batch, directory);
    if (!result.completed) throw new Error(`batch ${batchId} failed: ${JSON.stringify(result.failures)}`);
    current = result.node;
  }
  return reboot ? current.reboot() : current;
}

export function recoverNode(plan, id, appliedOperationIds, bundle, artifacts, rebootCount = 1) {
  const base = makeNode(plan, id, {
    bundle: new KeyBundle(bundle),
    artifacts: structuredClone(artifacts),
    rebootCount,
  });

  let simulation = makeNode(plan, `${id}-seed`);
  for (const batch of plan.batches) {
    for (const operation of batch.operations ?? []) {
      if (!appliedOperationIds.includes(operation.id)) continue;
      const step = simulation.applyOperation(operation, loadDirectory());
      if (!step.ok) throw new Error(`cannot reconstruct history for ${operation.id}: ${step.reasons}`);
      base.applied.add(operation.id);
      base.history.push(step.record);
    }
  }
  return base;
}

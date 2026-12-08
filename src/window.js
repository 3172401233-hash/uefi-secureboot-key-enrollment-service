export function finiteNonNegative(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function createWindow(options = {}) {
  const startMs = finiteNonNegative(options.startMs ?? options.start ?? 0);
  let endMs;
  if (options.endMs != null) {
    endMs = finiteNonNegative(options.endMs);
  } else {
    const durationMs = finiteNonNegative(options.durationMs ?? options.windowMs ?? 0);
    if (durationMs <= 0) throw new Error('maintenance window requires a positive durationMs or endMs');
    endMs = startMs + durationMs;
  }
  if (endMs < startMs) throw new Error('maintenance window end must not precede start');
  return { startMs, endMs, durationMs: endMs - startMs };
}

export function microstepDuration(step, options = {}) {
  if (step?.estimatedDurationMs != null) return finiteNonNegative(step.estimatedDurationMs);
  if (step?.kind === 'artifact-install') {
    return finiteNonNegative(options.artifactInstallDurationMs ?? 2000);
  }
  return finiteNonNegative(options.operationDurationMs ?? 1000);
}

export function batchDurationMs(batch, options = {}) {
  if (batch?.estimatedDurationMs != null) return finiteNonNegative(batch.estimatedDurationMs);
  const operationCount = (batch?.operations ?? []).length;
  const artifactDuration = batch?.installArtifacts
    ? finiteNonNegative(options.artifactInstallDurationMs ?? 2000)
    : 0;
  const operationDuration = operationCount * finiteNonNegative(options.operationDurationMs ?? 1000);
  const overhead = finiteNonNegative(options.batchOverheadMs ?? 0);
  return artifactDuration + operationDuration + overhead;
}

export function scheduleBatches(plan, options = {}) {
  const window = options.window
    ? createWindow(options.window)
    : options.windowMs != null
      ? createWindow({ startMs: options.windowStartMs ?? 0, durationMs: options.windowMs })
      : { startMs: 0, endMs: Number.POSITIVE_INFINITY, durationMs: Number.POSITIVE_INFINITY };
  const gapMs = finiteNonNegative(options.gapMs ?? 0);
  const safetyMarginMs = finiteNonNegative(options.safetyMarginMs ?? 0);
  let cursor = window.startMs + finiteNonNegative(options.nowOffsetMs ?? 0);
  const schedule = [];

  for (const [index, batch] of (plan?.batches ?? []).entries()) {
    const durationMs = batchDurationMs(batch, options);
    const startMs = cursor;
    const endMs = startMs + durationMs;
    const fits = startMs >= window.startMs && endMs + safetyMarginMs <= window.endMs;
    schedule.push({
      batchId: batch.id,
      index,
      startMs,
      endMs,
      durationMs,
      gapMs,
      fits,
      withinWindow: fits,
    });
    cursor = endMs + gapMs;
  }

  const lastEnd = schedule.at(-1)?.endMs ?? window.startMs;
  const requiredMs = Math.max(0, lastEnd - window.startMs);
  return {
    window,
    schedule,
    requiredMs,
    safetyMarginMs,
    allWithinWindow: schedule.every((entry) => entry.withinWindow),
    firstOverflowBatchId: schedule.find((entry) => !entry.withinWindow)?.batchId ?? null,
  };
}

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { KeyBundle, KeyDirectory } from '../src/index.js';
import {
  generateScenario,
  executeScenarioPrefix,
  runAcceptanceMatrix,
} from '../src/matrix.js';
import { hydrateNode, serializeNode } from '../src/orchestrator.js';
import { planHistoryRollback } from '../src/recovery.js';
import { executeRollback } from '../src/rollback.js';
import { isBootable } from '../src/trust.js';

const durationOptions = { operationDurationMs: 750, artifactInstallDurationMs: 1500 };

function microstepCount(scenario) {
  const probe = hydrateNode({
    id: 'count',
    bundle: scenario.initialBundle,
    artifacts: scenario.initialArtifacts,
  });
  let count = 0;
  for (const batch of scenario.plan.batches) {
    if (batch.installArtifacts && !isDeepStrictEqual(probe.artifacts, batch.installArtifacts)) {
      count += 1;
    }
    count += (batch.operations ?? []).length;
  }
  return count;
}

describe('rollback entry points agree on orchestrator journals', () => {
  for (const seed of [1, 3, 17, 42, 101]) {
    test(`seed ${seed}: every sampled interruption rolls back through both APIs`, () => {
      const scenario = generateScenario(seed);
      const directory = new KeyDirectory(scenario.keys);
      const totalSteps = microstepCount(scenario);
      const interruptionPoints = new Set([0, Math.floor(totalSteps / 2), totalSteps]);

      for (const interruption of interruptionPoints) {
        const prefix = executeScenarioPrefix(scenario, interruption, directory, durationOptions);
        const persisted = hydrateNode(serializeNode(prefix));
        persisted.reboot();

        assert.equal(
          isBootable(persisted.bundle, persisted.artifacts, directory).compatible,
          true,
          `seed ${seed} point ${interruption}: persisted prefix must stay bootable`,
        );

        const recovery = planHistoryRollback(hydrateNode(serializeNode(persisted)), directory);
        assert.equal(recovery.safe, true, JSON.stringify(recovery.failures));
        assert.ok(
          new KeyBundle(recovery.resultingBundle).equals(scenario.initialBundle),
          `seed ${seed} point ${interruption}: recovery bundle`,
        );
        assert.ok(
          isDeepStrictEqual(recovery.resultingArtifacts, scenario.initialArtifacts),
          `seed ${seed} point ${interruption}: recovery artifacts`,
        );

        const legacy = executeRollback(
          hydrateNode(serializeNode(persisted)),
          scenario.plan,
          directory,
        );
        assert.equal(legacy.safe, true, JSON.stringify(legacy.failures));
        assert.ok(
          new KeyBundle(legacy.resultingBundle).equals(scenario.initialBundle),
          `seed ${seed} point ${interruption}: executeRollback bundle`,
        );
        assert.ok(
          isDeepStrictEqual(legacy.resultingArtifacts, scenario.initialArtifacts),
          `seed ${seed} point ${interruption}: executeRollback artifacts`,
        );
        assert.equal(
          isBootable(
            new KeyBundle(legacy.resultingBundle),
            legacy.resultingArtifacts,
            directory,
          ).compatible,
          true,
        );
      }
    });
  }

  test('a disjoint deterministic seed matrix keeps every guarantee at 100%', () => {
    const report = runAcceptanceMatrix({ scenarioCount: 32, startSeed: 2026 });
    assert.equal(report.violations.length, 0, report.violations.join('\n'));
    assert.equal(report.forwardSuccess, report.forwardTotal);
    assert.equal(report.rollbackSuccess, report.rollbackTotal);
    assert.equal(report.idempotencyChecks, report.forwardTotal);
    assert.equal(report.forwardSuccessRate, 1);
    assert.equal(report.rollbackSuccessRate, 1);
  });
});

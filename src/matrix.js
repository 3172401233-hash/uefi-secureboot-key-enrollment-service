import { isDeepStrictEqual } from 'node:util';
import { KeyBundle, KeyDirectory } from './keys.js';
import { EnrollmentNode } from './node.js';
import { isBootable } from './trust.js';
import { scheduleBatches } from './window.js';
import {
  applyMicrostep,
  hydrateNode,
  planMicrosteps,
  runNodeEnrollment,
  serializeNode,
} from './orchestrator.js';
import { planHistoryRollback } from './recovery.js';

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function integer(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, values) {
  return values[Math.floor(rng() * values.length)];
}

function addKey(keys, id, issuer = null) {
  if (!keys.some((key) => key.id === id)) keys.push({ id, issuer });
}

function buildChain(keys, leafId, anchorId, depth, prefix) {
  let issuer = anchorId;
  for (let level = 0; level < depth; level += 1) {
    const caId = `${prefix}-CHAIN-CA-${level + 1}`;
    addKey(keys, caId, issuer);
    issuer = caId;
  }
  addKey(keys, leafId, issuer);
  return leafId;
}

function buildArtifactSet(prefix, dbIds, keys, rng, embeddedTrust) {
  const shimDb = pick(rng, dbIds);
  const shimSigner = buildChain(
    keys,
    `${prefix}-SHIM-SIGNER`,
    shimDb,
    integer(rng, 0, 2),
    `${prefix}-shim`,
  );
  const shim = { id: `shim-${prefix}`, signer: shimSigner, trusted: [] };
  if (embeddedTrust) {
    const embeddedRoot = `${prefix}-EMBEDDED-ROOT`;
    addKey(keys, embeddedRoot, null);
    shim.trusted = [embeddedRoot];
  }

  const imageCount = integer(rng, 1, 3);
  const images = [];
  for (let index = 0; index < imageCount; index += 1) {
    const useEmbedded = embeddedTrust && index === 0;
    const anchor = useEmbedded ? shim.trusted[0] : pick(rng, dbIds);
    const signer = buildChain(
      keys,
      `${prefix}-IMAGE-${index + 1}-SIGNER`,
      anchor,
      integer(rng, 0, 2),
      `${prefix}-image-${index + 1}`,
    );
    images.push({ id: `image-${prefix}-${index + 1}`, signer });
  }
  return { shim, images };
}

export function generateScenario(seed) {
  const scenarioId = `matrix-${String(seed).padStart(3, '0')}`;
  const rng = mulberry32((seed + 1) * 2654435761);
  const keys = [];
  const oldPk = `${scenarioId}-PK-OLD`;
  const newPk = `${scenarioId}-PK-NEW`;
  addKey(keys, oldPk, null);
  addKey(keys, newPk, null);

  const oldKekCount = integer(rng, 1, 3);
  const newKekCount = integer(rng, 1, 2);
  const oldDbCount = integer(rng, 1, 3);
  const newDbCount = integer(rng, 1, 3);
  const bridgeCount = integer(rng, 0, 2);
  const embeddedTrust = rng() < 0.5;

  const oldKeks = Array.from({ length: oldKekCount }, (_, index) => {
    const id = `${scenarioId}-KEK-OLD-${index + 1}`;
    addKey(keys, id, oldPk);
    return id;
  });
  const newKeks = Array.from({ length: newKekCount }, (_, index) => {
    const id = `${scenarioId}-KEK-NEW-${index + 1}`;
    addKey(keys, id, newPk);
    return id;
  });
  const oldDbs = Array.from({ length: oldDbCount }, (_, index) => {
    const id = `${scenarioId}-DB-OLD-${index + 1}`;
    addKey(keys, id, oldKeks[index % oldKeks.length]);
    return id;
  });
  const newDbs = Array.from({ length: newDbCount }, (_, index) => {
    const id = `${scenarioId}-DB-NEW-${index + 1}`;
    addKey(keys, id, newKeks[index % newKeks.length]);
    return id;
  });
  const bridges = Array.from({ length: bridgeCount }, (_, index) => {
    const id = `${scenarioId}-DB-BRIDGE-${index + 1}`;
    addKey(keys, id, pick(rng, oldKeks));
    return id;
  });

  const initialArtifacts = buildArtifactSet(`${scenarioId}-old`, oldDbs, keys, rng, false);
  const targetArtifacts = buildArtifactSet(`${scenarioId}-new`, newDbs, keys, rng, embeddedTrust);
  const dbSigner = () => (rng() < 0.5 ? oldPk : pick(rng, [...oldKeks, ...newKeks]));

  const batches = [
    {
      id: `${scenarioId}-B1-kek-add`,
      phase: 1,
      operations: newKeks.map((key, index) => ({
        id: `${scenarioId}-op-b1-${index + 1}`,
        target: 'KEK',
        action: 'add',
        key,
        signedBy: oldPk,
      })),
    },
    {
      id: `${scenarioId}-B2-db-add`,
      phase: 2,
      operations: [
        ...bridges.map((key, index) => ({
          id: `${scenarioId}-op-b2-bridge-${index + 1}`,
          target: 'DB',
          action: 'add',
          key,
          signedBy: dbSigner(),
        })),
        ...newDbs.map((key, index) => ({
          id: `${scenarioId}-op-b2-db-${index + 1}`,
          target: 'DB',
          action: 'add',
          key,
          signedBy: dbSigner(),
        })),
      ],
    },
    {
      id: `${scenarioId}-B3-artifact-dbx`,
      phase: 3,
      installArtifacts: targetArtifacts,
      operations: oldDbs.map((key, index) => ({
        id: `${scenarioId}-op-b3-dbx-${index + 1}`,
        target: 'DBX',
        action: 'add',
        key,
        signedBy: dbSigner(),
      })),
    },
    {
      id: `${scenarioId}-B4-db-retire`,
      phase: 4,
      operations: oldDbs.map((key, index) => ({
        id: `${scenarioId}-op-b4-db-${index + 1}`,
        target: 'DB',
        action: 'remove',
        key,
        signedBy: dbSigner(),
      })),
    },
    {
      id: `${scenarioId}-B5-kek-retire`,
      phase: 5,
      operations: oldKeks.map((key, index) => ({
        id: `${scenarioId}-op-b5-kek-${index + 1}`,
        target: 'KEK',
        action: 'remove',
        key,
        signedBy: oldPk,
      })),
    },
    {
      id: `${scenarioId}-B6-pk-rotate`,
      phase: 6,
      operations: [
        {
          id: `${scenarioId}-op-b6-pk`,
          target: 'PK',
          action: 'replace',
          key: newPk,
          signedBy: oldPk,
        },
      ],
    },
  ];

  const initialBundle = { pk: oldPk, kek: oldKeks, db: oldDbs, dbx: [] };
  const targetBundle = { pk: newPk, kek: newKeks, db: [...bridges, ...newDbs], dbx: [...oldDbs] };

  return {
    id: scenarioId,
    seed,
    topology: {
      oldKekCount,
      newKekCount,
      oldDbCount,
      newDbCount,
      bridgeCount,
      embeddedTrust,
      keyCount: keys.length,
      imageCount: targetArtifacts.images.length,
    },
    keys,
    plan: { name: `${scenarioId}-rotation`, keys, batches },
    initialBundle,
    initialArtifacts,
    targetBundle,
    targetArtifacts,
  };
}

function createInitialNode(scenario) {
  return new EnrollmentNode({
    id: `${scenario.id}-node`,
    bundle: scenario.initialBundle,
    artifacts: structuredClone(scenario.initialArtifacts),
  });
}

function bundlesEqual(actual, expected) {
  return new KeyBundle(actual).equals(new KeyBundle(expected));
}

export function countScenarioSteps(scenario, options = {}) {
  const node = createInitialNode(scenario);
  return scenario.plan.batches.reduce(
    (total, batch) => total + planMicrosteps(batch, node, options).length,
    0,
  );
}

export function executeScenarioPrefix(scenario, untilStep, directory, options = {}) {
  const node = createInitialNode(scenario);
  let executed = 0;
  for (const batch of scenario.plan.batches) {
    const steps = planMicrosteps(batch, node, options);
    for (const step of steps) {
      if (executed >= untilStep) return node;
      const result = applyMicrostep(node, step, batch, directory);
      if (!result.ok) {
        throw new Error(`${scenario.id} prefix step ${executed} failed: ${result.reasons.join('; ')}`);
      }
      executed += 1;
    }
  }
  return node;
}

export function runAcceptanceMatrix(options = {}) {
  const scenarioCount = options.scenarioCount ?? 24;
  const startSeed = options.startSeed ?? 1;
  const durationOptions = {
    operationDurationMs: options.operationDurationMs ?? 750,
    artifactInstallDurationMs: options.artifactInstallDurationMs ?? 1500,
  };
  const violations = [];
  const scenarioReports = [];
  let forwardTotal = 0;
  let forwardSuccess = 0;
  let rollbackTotal = 0;
  let rollbackSuccess = 0;
  let idempotencyChecks = 0;

  for (let scenarioIndex = 0; scenarioIndex < scenarioCount; scenarioIndex += 1) {
    const seed = startSeed + scenarioIndex;
    const scenario = generateScenario(seed);
    const directory = new KeyDirectory(scenario.keys);
    const totalSteps = countScenarioSteps(scenario, durationOptions);
    const schedule = scheduleBatches(scenario.plan, durationOptions);
    const window = { durationMs: schedule.requiredMs + 5000 };
    let scenarioForwardSuccess = 0;
    let scenarioRollbackSuccess = 0;

    for (let interruption = 0; interruption <= totalSteps; interruption += 1) {
      const prefix = executeScenarioPrefix(scenario, interruption, directory, durationOptions);
      const interrupted = hydrateNode(serializeNode(prefix));
      interrupted.reboot();
      const interruptedBoot = isBootable(interrupted.bundle, interrupted.artifacts, directory);
      if (!interruptedBoot.compatible) {
        violations.push(`${scenario.id} interruption=${interruption}: persisted node is not bootable (${interruptedBoot.reasons.join('; ')})`);
      }

      let resumed;
      try {
        resumed = runNodeEnrollment(interrupted, scenario.plan, directory, { ...durationOptions, window });
      } catch (error) {
        violations.push(`${scenario.id} interruption=${interruption}: resume threw ${error.message}`);
        resumed = null;
      }
      forwardTotal += 1;
      if (
        resumed?.status === 'completed'
        && resumed.bootable
        && bundlesEqual(resumed.node.bundle, scenario.targetBundle)
        && isDeepStrictEqual(resumed.node.artifacts, scenario.targetArtifacts)
      ) {
        forwardSuccess += 1;
        scenarioForwardSuccess += 1;
      } else if (resumed) {
        violations.push(`${scenario.id} interruption=${interruption}: resume status=${resumed.status}, bootable=${resumed.bootable}, failures=${JSON.stringify(resumed.failures)}`);
      }

      if (resumed) {
        const repeated = runNodeEnrollment(resumed.node, scenario.plan, directory, { ...durationOptions, window });
        idempotencyChecks += 1;
        if (repeated.status !== 'completed' || repeated.changed || repeated.committedSteps.length !== 0) {
          violations.push(`${scenario.id} interruption=${interruption}: repeated enrollment changed state (steps=${repeated.committedSteps.length})`);
        }
      }

      const rollbackPrefix = executeScenarioPrefix(scenario, interruption, directory, durationOptions);
      const rollbackNode = hydrateNode(serializeNode(rollbackPrefix));
      rollbackNode.reboot();
      const rollback = planHistoryRollback(rollbackNode, directory);
      rollbackTotal += 1;
      if (
        rollback.safe
        && bundlesEqual(rollback.resultingBundle, scenario.initialBundle)
        && isDeepStrictEqual(rollback.resultingArtifacts, scenario.initialArtifacts)
      ) {
        rollbackSuccess += 1;
        scenarioRollbackSuccess += 1;
      } else {
        violations.push(`${scenario.id} interruption=${interruption}: rollback failed safe=${rollback.safe} failures=${JSON.stringify(rollback.failures)}`);
      }
    }

    scenarioReports.push({
      seed,
      scenarioId: scenario.id,
      topology: scenario.topology,
      steps: totalSteps,
      interruptionPoints: totalSteps + 1,
      forwardSuccess: scenarioForwardSuccess,
      rollbackSuccess: scenarioRollbackSuccess,
      requiredWindowMs: schedule.requiredMs,
    });
  }

  return {
    scenarioCount,
    interruptionCases: forwardTotal,
    forwardTotal,
    forwardSuccess,
    forwardSuccessRate: forwardTotal ? forwardSuccess / forwardTotal : 1,
    rollbackTotal,
    rollbackSuccess,
    rollbackSuccessRate: rollbackTotal ? rollbackSuccess / rollbackTotal : 1,
    idempotencyChecks,
    violations,
    scenarios: scenarioReports,
  };
}

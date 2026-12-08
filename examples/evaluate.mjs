import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  EnrollmentNode,
  KeyBundle,
  KeyDirectory,
  evaluateFleet,
  executeRollback,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(readFileSync(join(here, 'plan.json'), 'utf8'));
const directory = new KeyDirectory(plan.keys);

const freshNode = new EnrollmentNode({
  id: 'node-fresh',
  bundle: new KeyBundle(plan.initialBundle),
  artifacts: plan.initialArtifacts,
});

const partialNode = new EnrollmentNode({
  id: 'node-partial',
  bundle: new KeyBundle({
    pk: 'PK-OLD',
    kek: ['KEK-OLD', 'KEK-NEW'],
    db: ['DB-OLD', 'DB-BRIDGE'],
    dbx: [],
  }),
  artifacts: plan.initialArtifacts,
  appliedOperationIds: ['op-1', 'op-2'],
});

for (const report of evaluateFleet([freshNode, partialNode], plan, directory)) {
  console.log(`\n${report.nodeId}: bootable=${report.bootable} fullyEnrolled=${report.fullyEnrolled}`);
  console.log('  safe   :', report.safeBatches.map((b) => b.id).join(', ') || '-');
  console.log('  blocked:', report.blockedBatches.map((b) => `${b.id} [${b.blockedReasons.join('; ')}]`).join(', ') || '-');
}

const advanced = freshNode.applyBatch(plan.batches[0], directory).node
  .applyBatch(plan.batches[1], directory).node
  .applyBatch(plan.batches[2], directory).node
  .reboot();

const rollback = executeRollback(advanced, plan, directory);
console.log(`\nrollback of node-fresh after B3: safe=${rollback.safe} steps=${rollback.steps.length}`);
console.log('resulting bundle:', JSON.stringify(rollback.resultingBundle));

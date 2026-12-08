# uefi-secureboot-key-enrollment-service

Plan and validate staged UEFI Secure Boot key enrollment and rollback. The
service runs entirely in memory and never touches real UEFI variables: every
key, signature and artifact is represented by an identifier, and all UEFI
semantics are simulated so they can be unit tested with `node:test`.

Requires Node.js 24.16.0 or newer. All modules are ESM and dependency-free.

## Trust model

Secure Boot is a hierarchy of authenticated variables:

- `PK` — Platform Key, a single key. Only the current PK may replace the PK or
  update `KEK`.
- `KEK` — Key Exchange Key set. The PK or any enrolled KEK may update `db` and
  `dbx`.
- `db` — authorized signers. A shim or boot image boots when a key anywhere in
  its signature chain is present in `db` (or in the shim's embedded trust
  store).
- `dbx` — revoked signers. A key anywhere in a signature chain that appears in
  `dbx` makes the artifact unbootable, even if it is also present in `db`.

`KeyDirectory` models certificate issuer chains (`issuer`). Signature
verification walks from the leaf signer toward the root, rejecting unknown
keys, cyclic chains, any `dbx` hit along the chain, and chains with no entry
trusted by `db`/shim trust.

## Data model

- `KeyBundle` — the node's current `{ pk, kek[], db[], dbx[] }`. Clonable and
  JSON serializable.
- `EnrollmentNode` — a node's persisted state: current bundle, installed
  artifacts (`shim` + `images`), the set of applied operation ids, an ordered
  history (with pre-operation bundle snapshots and artifact changes) and a
  reboot counter.
- Operation — `{ id, target, action, key, signedBy }` where `target` is one of
  `PK | KEK | DB | DBX` and `action` is `add | remove | replace`.
- Batch — an ordered phase containing zero or more operations and an optional
  `installArtifacts` payload.

## Enrollment phase preconditions

Each batch is only reported as safe for a node when every precondition holds
against that node's current bundle, and every intermediate state after each
operation stays bootable. The reference rotation in `examples/plan.json`
encodes these phases:

| Phase | Batch | Preconditions |
| --- | --- | --- |
| 1 | `B1-kek-add` | Add `KEK-NEW` to `KEK`. Must be signed by the current `PK-OLD`; `KEK-NEW` not already enrolled. |
| 2 | `B2-db-add` | Add `DB-BRIDGE` then `DB-NEW` to `db`. Each must be signed by `PK-OLD` or an enrolled KEK; old keys stay trusted so current artifacts still boot. |
| 3 | `B3-artifact-install` | Install the new `DB-NEW`-signed shim/images first (validated against current `db`), then add `DB-OLD` to `dbx`. The new shim must already be trusted before the old key is revoked. |
| 4 | `B4-db-retire` | Remove `DB-OLD` from `db`. Signed by an enrolled KEK; valid only after the new artifacts run and `DB-OLD` is in `dbx`. |
| 5 | `B5-kek-retire` | Remove `KEK-OLD` from `KEK`. Signed by `PK-OLD`; valid only after no `db` entry still depends on it. |
| 6 | `B6-pk-rotate` | Replace `PK-OLD` with `PK-NEW`. Must be signed by the current PK and is always the final phase. |

General authorization rules enforced for every operation:

- `PK` replacement is signed by the current PK; `KEK` updates are signed by
  the current PK.
- `db`/`dbx` updates are signed by the PK or an enrolled KEK.
- `add`/`remove` are idempotency-checked against the current set so an
  operation cannot be replayed onto a node.
- Each operation is first applied to a candidate bundle. The candidate must pass
  authorization and verify every installed shim/image before it is committed to
  the node history; a rejected microstep leaves the persisted node unchanged.
  Artifact installation uses the same compatibility gate before replacing the
  current artifact set.

## Per-node evaluation

Because a node may have applied only part of a batch (a failed op, or a reboot
mid-enrollment), `evaluateNode` works from each node's persisted state:

- Batches whose operations are all applied are marked complete.
- A batch with some applied operations is reported as `partial`, listing only
  the remaining operations that are safe to resume.
- Each subsequent batch is simulated on a clone; the first batch that fails
  authorization or produces an unbootable state blocks every later batch.

`evaluateFleet` produces one such report per node. A node reboot
(`node.reboot()`) increments the counter but the bundle and history persist,
so cross-batch resumes compute the same safe set.

## Rollback guarantees

`buildRollback` plans a reverse walk of the node's history and
`executeRollback` applies it. Two invariants are enforced at every step:

1. Each inverse operation must be authorized against the current bundle.
   `PK`/`KEK` inverses are PK-signed; `db`/`dbx` inverses use an enrolled KEK
   and fall back to the PK.
2. After each inverse operation and each artifact restore the node must remain
   bootable against the artifacts it currently has installed. A plan that
   would remove the only trusted signer for the running shim is rejected
   rather than emitting an unenterable signature chain.

For a batch that switched artifacts, the rollback first lifts the `dbx`
revocation (safe against the new shim), restores the previous artifacts, and
only then removes the new `db`/`KEK` keys against the restored artifacts.
`untilBatchId` rolls back to the state immediately before a named batch.

## Fleet execution and maintenance windows

`src/orchestrator.js` provides the executable recovery path used by the
acceptance matrix:

- `runNodeEnrollment` executes artifact installation and each operation as a
  durable microstep, emits a commit callback, and supports an injected crash
  policy. `serializeNode` / `hydrateNode` simulate restart persistence.
- `runFleetEnrollment` accepts `scopeIds`; nodes outside the scope are marked
  `out-of-scope` and are never read as targets or mutated. Re-running a
  completed node executes zero microsteps and adds no history records.
- `src/window.js` estimates artifact/operation duration and schedules batch
  end times. A batch that cannot finish before the window end is deferred at
  the batch boundary; completed prefixes remain bootable and can resume in a
  later window.
- `src/recovery.js` replays the committed journal in reverse. Every inverse is
  authorized against the current bundle and every candidate state passes the
  boot check before the rollback step is committed. It supports full
  rollback, `beforeBatchId`, and `afterBatchId` / legacy `untilBatchId`.

## Matrix acceptance

`src/matrix.js` deterministically generates varied key bundles and signed
images: 1–3 old/new KEKs and DB keys, optional bridge keys, certificate-chain
depths, chained image signers, shim-embedded trust, and one or more images.
For every interruption point it hydrates and reboots the node, checks the
persisted prefix is bootable, resumes enrollment to the target bundle, repeats
execution for idempotency, and rolls back a separate restarted prefix to the
original bundle/artifacts.

The default `npm run acceptance` run uses 64 scenarios and 885 interruption
points; the observed result was `885/885` forward recovery and `885/885`
rollback recovery. `SCENARIOS=300 npm run acceptance` expands the matrix to
larger seed ranges with the same 100% result. The invariants are also covered by
`test/matrix.test.js` (deterministic matrix), `test/crash-recovery.test.js`
(window deferral, fleet scope, crash hydration and rollback) and
`test/rollback-interop.test.js` (both rollback entry points over
orchestrator journals plus a disjoint seed sweep).

## Layout

- `src/keys.js` — `KeyDirectory`, `KeyBundle`.
- `src/trust.js` — signature chain verification and artifact compatibility.
- `src/operations.js` — authorization, forward application and inverse ops.
- `src/node.js` — `EnrollmentNode`, batch application, reboot, serialization.
- `src/planner.js` — `evaluateNode` / `evaluateFleet`.
- `src/rollback.js` — `buildRollback` / `executeRollback`.
- `src/window.js` — maintenance-window duration and schedule calculations.
- `src/orchestrator.js` — transactional microstep execution, fleet scope,
  crash/restart simulation and idempotent replay.
- `src/recovery.js` — journal-based reverse rollback with per-step boot gates.
- `src/matrix.js` — deterministic multi-bundle/image/interruption matrix.
- `scripts/acceptance.mjs` — machine-readable matrix acceptance CLI.
- `examples/plan.json` — the six-phase reference rotation and fixtures.
- `test/` — `node:test` suites for compatibility, partial enrollment,
  cross-batch reboot, authorization gates, rollback, window/fleet behavior
  and randomized matrix guarantees.

## Usage

```bash
# End-to-end demo: per-node safe batches plus a rollback plan
node examples/evaluate.mjs

# Run the full test suite
node --test
# or
npm test

# Run the expanded deterministic acceptance matrix
npm run acceptance
# Larger matrix:
SCENARIOS=300 npm run acceptance
```

Programmatic entry points are exported from `src/index.js`.

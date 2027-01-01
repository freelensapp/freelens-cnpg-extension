# SPEC-0002: Test environment and E2E infrastructure

- **Status:** Verified
- **Milestone:** `M1` (see [ROADMAP.md](../development/ROADMAP.md))
- **CloudNativePG version reviewed:** `v1.30.0` (operator), Barman Cloud
  plugin `v0.15.0`
- **Author / date:** freelensapp core team, 2026-09-18

## Goal

One command brings up a disposable kind cluster with the real CloudNativePG
operator, the Barman Cloud plugin, an in-cluster object store and a set of
PostgreSQL clusters, backups, a scheduled backup and a pooler in every state
the M1 and M2 views distinguish, so that every view can be developed,
verified live and covered by E2E tests against real statuses. The same
cluster answers spike S1 of SPEC-0001.

## Upstream reference

- CloudNativePG installation (`releases/cnpg-1.30.0.yaml`), quickstart and
  `docs/src/supported_releases.md` (Kubernetes 1.34 to 1.36 for 1.30.x).
- Barman Cloud plugin installation and usage (`web/docs/installation.mdx`,
  `web/docs/usage.md`): same namespace as the operator, cert-manager
  required, `ObjectStore` plus `spec.plugins[]`.
- freelens-kubeswift-extension `e2e/` (MIT): the script layout, the
  dedicated kubeconfig, the Freelens integration harness reuse, the CI
  workflow. Copied and adapted, as intended.

## Scope

Included: the cluster lifecycle scripts, the fixtures, the E2E suite
skeleton with the spike S1 case and the extension-activation case, the CI
workflow, the developer documentation in TESTING.md. Excluded: the demo
cluster and the pre-review pass (SPEC-0008), any view assertion (each view
spec adds its own cases to the suite).

## Design

### Pins (single place: `e2e/scripts/lib.sh`, Renovate-annotated)

| Component                                                      | Version                                                                      | Source                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| kind                                                           | 0.33.0                                                                       | `kubernetes-sigs/kind`                                                   |
| Kubernetes node image                                          | `kindest/node:v1.36.4` (digest pinned)                                       | kind 0.33.0 release                                                      |
| CloudNativePG operator                                         | 1.30.0                                                                       | `releases/cnpg-1.30.0.yaml` at the tag                                   |
| cert-manager                                                   | v1.21.2                                                                      | `cert-manager/cert-manager` release manifest                             |
| Barman Cloud plugin                                            | v0.15.0                                                                      | release asset `manifest.yaml`                                            |
| S3 object store                                                | SeaweedFS 4.47 (one process with its S3 gateway, amd64 and arm64)            | `chrislusf/seaweedfs`                                                    |
| CSI hostpath driver                                            | v1.18.0 (the version the CloudNativePG testing tools pin)                    | `kubernetes-csi/csi-driver-host-path`, `deploy/kubernetes-1.34/hostpath` |
| External snapshotter (CRDs, snapshot controller, sidecar RBAC) | v8.6.0                                                                       | `kubernetes-csi/external-snapshotter`                                    |
| CSI sidecar RBAC                                               | provisioner v6.3.0, attacher v4.13.0, resizer v2.2.1, health monitor v0.18.0 | each sidecar's own release                                               |
| PostgreSQL image                                               | the operator's default for 1.30.0 (18.x)                                     | operator                                                                 |

Local prerequisites: Docker with at least 8 GB for its VM, `kind`,
`kubectl`, `curl`. On macOS `brew install kind` provides the pinned major.

### Cluster shape

- Name `cnpg-e2e`, context `kind-cnpg-e2e`, kubeconfig `.e2e/kubeconfig`
  (the developer's `~/.kube/config` is never read or written).
- One control-plane and two worker nodes, so that the three-instance
  cluster spreads and `status.topology` shows more than one node.
- The CSI hostpath driver (`hostpath.csi.k8s.io`) with the snapshot
  controller, the storage class `csi-hostpath-sc` (annotated with its
  default snapshot class) and the snapshot class `csi-hostpath-snapclass`,
  installed before the operator so that it reads the snapshot CRDs at start
  (SPEC-0029). The volumes of that driver live on the node the driver runs
  on: a cluster on that storage class has one instance. The fixture cluster
  `e2e-snapshots` of the write namespace lives there, with a tablespace and
  cold volume snapshot backups; its backup `e2e-snapshot-ok` completes
  during the bring-up, which is the proof the snapshot path works.
- Namespace `cnpg-e2e` for every namespaced fixture; `cnpg-system` for
  the operator and the plugin; `cert-manager` for cert-manager.

### Bring-up order (`cluster-up.sh`, idempotent)

1. Create the cluster (reuse if present), export the kubeconfig.
2. cert-manager: apply the release manifest, wait for the three
   deployments and for the webhook to answer (a `cmctl`-free check: create
   and delete a dry-run Certificate).
3. Operator: apply the release manifest, wait for
   `deployment/cnpg-controller-manager` available.
4. Barman Cloud plugin: apply `manifest.yaml` in `cnpg-system`, wait for
   `deployment/barman-cloud` available and for the `Cluster` webhook to
   accept a plugin reference (retry on the "unknown plugin" admission
   error).
5. The S3 store: one SeaweedFS Deployment plus Service `s3` on 9000, one
   static identity from a ConfigMap, the credentials the object stores
   reference in a Secret; wait for the rollout, then create the `backups`
   bucket through the shell of the server (`weed shell`), once.
6. Fixtures (numbered files, `kubectl apply`), then waits:
   - `ObjectStore` `e2e-store` (the S3 store, bucket `backups`) and
     `e2e-store-broken` (wrong credentials, for the failed backup);
   - `Cluster` `e2e-main`: 3 instances, plugin WAL archiving on
     `e2e-store`, monitoring enabled with plaintext metrics, small
     resources, storage 1Gi;
   - `Cluster` `e2e-single`: 1 instance, metrics with TLS enabled
     (`.spec.monitoring.tls.enabled: true`), plugin on `e2e-store-broken`;
   - `Cluster` `e2e-hibernated`: 1 instance created healthy, then
     annotated `cnpg.io/hibernation: "on"`; the script waits for the pods
     to go away;
   - `Cluster` `e2e-fenced`: 1 instance, then annotated
     `cnpg.io/fencedInstances: '["e2e-fenced-1"]'`;
   - `Backup` `e2e-backup-ok` on `e2e-main` (`method: plugin`), waited to
     `completed`; `Backup` `e2e-backup-failed` on `e2e-single`, waited to
     `failed`;
   - `ScheduledBackup` `e2e-nightly` on `e2e-main` (`0 0 3 * * *`,
     `immediate: false`, plugin);
   - `Pooler` `e2e-main-pooler` (rw, one PgBouncer instance).
7. Readback assertions (`verify_fixtures`): phases, `readyInstances`,
   backup phases, the hibernated cluster with zero pods, the fenced
   instance in `status.instancesStatus`, the pooler deployment ready.

Expected wall time: 6 to 10 minutes on first run (image pulls), 2 to 4
minutes on reuse.

### Why no injected statuses

The operator reconciles `Cluster.status` continuously, so a status patch
would be overwritten within seconds; the states the operator cannot
produce on demand (an unrecoverable cluster, a WAL archiving failure, an
expired certificate) are covered by unit tests of the health model over
hand-written fixtures, and by no E2E case. The one exception is the
"phase string never seen" case, which needs no cluster.

### E2E suite skeleton (`e2e/__tests__/cnpg-e2e.tests.ts`)

Runs inside the Freelens integration harness like the kubeswift suite:
`run-suite.sh` packs the extension, copies the suite and
`integration/helpers/*` into the Freelens checkout and runs
`pnpm test:integration cnpg-e2e`. Helpers: `cnpg-cluster.ts` (kubectl
against the E2E kubeconfig, kubeconfig copy into the sandboxed user data),
`cnpg-extension.ts` (install from `EXTENSION_PATH`, activation without
errors), `cnpg-views.ts` (sidebar and table helpers, grows with the
views).

Cases in this spec:

1. The extension installs and activates without errors (the scaffold's
   integration case, kept).
2. The cluster connects and the namespace filter is set to `cnpg-e2e`.
3. **Spike S1**: through the extension's pod proxy client, `GET
   /pg/status` of the primary of `e2e-main` (https scheme) and of
   `e2e-single` (https) returns JSON whose `isPrimary` is true and whose
   `currentLsn` matches `kubectl cnpg status` within the run; and `GET
   /metrics` of `e2e-main-1` contains `cnpg_collector_up`. The client is
   a minimal module exposed for the test (`window` hook behind a test-only
   flag), replaced by the real live view client in SPEC-0006.
4. An http-scheme instance is not available on 1.30 (every new pod is
   TLS); the http branch of the scheme detector is covered by a unit test.

### Where the suite runs

On a workstation: `pnpm e2e:cluster:up`, Freelens dev at the release that
`.github/workflows/integration-tests.yaml` names, `pnpm test:integration` with
`CI` and `FREELENS_MAIN_LOG` set, so that a missing app or cluster and an error
of the main process fail it (TESTING.md, "The E2E suite on a workstation"). No
workflow runs it: a push and a pull request start the short
`integration-tests.yaml` only, on a cluster without the operator (see the
notes, 2026-12-23 and 2027-01-01).

### Safety

The scripts only ever touch the `cnpg-e2e` kind cluster and the
`.e2e/` directory. `require_docker` refuses to run without a daemon;
`cluster-down.sh` deletes only the named cluster.

## Tests (non-regression list)

- Unit: `e2e/scripts` has none (bash); the health-model fixtures of
  SPEC-0003 reuse the objects this cluster produces, exported once with
  `kubectl get -o yaml` and trimmed.
- Unit: `src/common/workflows.test.ts` reads the workflow files and holds
  that none brings a cluster with the operator up or runs a session that needs
  it, and that no job that runs a test has a limit over 30 minutes or runs on
  a schedule (see the notes, 2027-01-01).
- Integration: the scaffold's activation case, unchanged.
- E2E: cases 1 to 3 above; every later spec appends its cases to the same
  file.
- Manual verification: first bring-up on macOS (Docker Desktop) and on the
  CI runner, recorded here with the wall time observed. macOS: done on
  2026-09-18, see the notes; the suite ran green (5 cases, 20 seconds)
  against the reused Freelens 1.10.3 build.

## Notes and deviations

- First bring-up on macOS (Docker Desktop, 12 CPUs and 7.8 GB for the VM,
  2026-09-18): about 10 minutes end to end across the fixes below (the
  kind node image pull, cert-manager, the operator, the plugin, the S3 store,
  four clusters healthy, two backups, the pooler, hibernation and
  fencing); a re-run against the existing cluster takes 12 seconds.
- The store was MinIO until 2026-09-24, when its images disappeared from
  quay.io and Docker Hub (every tag, `latest` included) and every bring-up
  from scratch failed on the pull: SeaweedFS took its place, pinned to a
  release tag, with the same S3 credentials shape for the plugin.
- The cert-manager webhook probe targets the `default` namespace, because
  the fixture namespace does not exist yet at that point.
- `Cluster.status.readyInstances` is omitted when zero, so the fencing wait
  reads the instance pod's Ready condition instead. A fenced or hibernated
  cluster keeps `status.phase` at "Cluster in healthy state": the
  annotations, not the phase, are what the health model reads (SPEC-0003,
  notes).
- On a headless macOS session Docker Desktop rewrites `credsStore:
  desktop` into the Docker config and every image pull hangs on the
  Keychain; the developer removes that key before running the scripts
  (documented in TRY-IT.md when it lands).
- **When the suite runs, changed on 2026-12-23.** Until then the suite ran on
  every pull request and on every push to main: 27 to 33 minutes a run in
  December 2026, about ten of them to bring up seven PostgreSQL clusters, on
  hosted runners that every repository of the organization shares.
  - Decided by the lead maintainer on 2026-12-23: on a pull request and on a
    push to main only short tests run, the unit tests and a short test in
    Freelens on a kind cluster with the definitions and fixtures, about ten
    minutes at most; the suite that needs the real operator runs at night on
    main and when someone starts it by hand, before a release and on the
    branch of an update of the operator before it is merged.
  - Decided while implementing on 2026-12-23: the suite is back in
    `e2e-tests.yaml`, which SPEC-0030 had merged into
    `integration-tests.yaml`, and its schedule has two entries at 06:17 UTC,
    one for Monday and one for the other days; GitHub starts a scheduled run
    later than its entry, by hours on some days, so that hour is when a run is
    due and not when it starts, and a first job decides by the commit and
    reads no clock: a run that the entry of Monday started always runs the
    suite, a run that the other entry started skips it only when the run
    of the schedule just before it on the same commit, the one with the
    highest id below its own, has ended in success, which the job asks the
    Actions API of GitHub, and when the request to the API fails the suite
    runs; so a commit of main is tried by the first run of the schedule that
    sees it, after a run of the schedule that did not succeed the next one
    runs the suite again, after a run of the entry of Monday too, a run
    that is still going or waiting has not succeeded, and a run started by
    hand is not counted either way; a run reads only the run just before
    it, so the run to start again is the last run of the schedule, not an
    older one; no path filter starts the suite, because the updates of the
    actions edit the workflow files; `integration-tests.yaml` keeps its name
    and the names of its jobs and runs `extensions.tests.ts` and
    `cnpg-bare.tests.ts` with nothing of the operator, on the bare cluster of
    SPEC-0036, with a limit of 30 minutes; the suite is also run by hand
    before the merge of a change to what only it proves and on the branch of
    an update of a component of the test environment (TESTING.md, "When each
    suite runs").
  - Not done yet: the repository has no fixtures of the CloudNativePG kinds,
    so the short test on the definitions and fixtures is still to write. Until
    it is, a pull request opens in Freelens only the pages of a cluster without
    the operator: the views with their data are covered there by the unit
    tests, and in Freelens by the suite with the operator, at night.
  - No case was removed or changed, and the suite runs locally as before.
- **Where the suite runs, changed on 2027-01-01.** On a workstation only, when
  TESTING.md says that it is due: a run held a hosted runner, which the
  repositories of the organization share, for about half an hour.
  `e2e-tests.yaml` is gone, with its schedule and the job that decided its
  runs; no case is. A run counts when it is as strict as the workflow was, with
  `CI` and `FREELENS_MAIN_LOG` set, and the pull request names it. The limit of
  the unit tests went from 60 minutes to the 30 of the integration tests.

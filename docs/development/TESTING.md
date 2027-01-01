# Testing strategy

Every feature ships with tests at every layer that applies. A feature
without its non-regression tests is not done (see
[PROCESS.md](PROCESS.md)).

## Layers

### 1. Unit tests (vitest, `pnpm test:unit`)

- Every CRD model: construction from a realistic fixture object, helpers
  (phase, refs, derived values), edge cases (empty refs, missing status).
- Every pure module: status classifiers, the health model (cluster health
  from phase, conditions, instances and backups), the parsers the
  CloudNativePG contracts need (the Go `time.String()` layout of
  `status.certificates.expirations`, PostgreSQL LSN comparison, the
  interval strings of replication lag), the Prometheus text-format reader,
  the psql command composer and its quoting.
- Every component with logic worth isolating.
- Fixtures are hand-written from the CRD schemas and from objects observed
  on the test cluster, never copied from other projects' code or docs
  verbatim.
- Vitest 5, Node environment by default; a test that renders React opts
  into jsdom with `// @vitest-environment jsdom`. Tests import `describe`,
  `it`, `expect` and `vi` from `vitest`. `@freelensapp/extensions` is
  aliased to `test/freelens-extensions.ts`, a runtime stub of the surface
  the tests use; the tests are type-checked against the real declaration
  (`pnpm type:check:tests`).

### 2. Integration tests (Vitest over CDP, `integration/`, `pnpm test:integration`)

The harness of the extension template: Vitest attaches over the Chrome
DevTools Protocol (port 9223) to Freelens dev, `pnpm dev` of a checkout of
`freelensapp/freelens` started by `pnpm e2e:freelens`, installs this checkout
in place from the Extensions page and drives the renderer with Playwright.
`integration/__tests__/extensions.tests.ts` reinstalls the extension and
checks that it activates without errors; the scenarios of layer 3 run in the
same sessions. The files live in this repository and are type-checked with
it (`pnpm type:check:integration`); `vitest.integration.config.ts` runs them
one file at a time.

A session collects the errors of the renderer console and of the main log
(`FREELENS_MAIN_LOG`, the output of `pnpm dev`) and fails on any of them,
except the `409` of a cluster that rule W6 retries.

On a pull request two files run, on a kind cluster with nothing of
CloudNativePG: `extensions.tests.ts` and `cnpg-bare.tests.ts` (the
installation guide, SPEC-0036). The other sessions need the operator: they
are the E2E suite (layer 3) and the pre-review pass (layer 4). See "When each
suite runs".

### 3. E2E tests (Playwright, against a kind cluster with the real operator)

Unlike extensions for CRDs whose controllers cannot run in a laptop
cluster, CloudNativePG runs fine in `kind`: the E2E cluster carries the
**real operator at the pinned version**, real PostgreSQL instances, the
Barman Cloud plugin with an in-cluster object store, and real backups. The
suite therefore asserts against statuses the operator wrote, not against
injected ones. Static status fixtures (`kubectl patch --subresource=status`)
are used only for states the operator cannot produce on demand in a test
run (an unrecoverable cluster, a WAL archiving failure, an expired
certificate), and every such fixture says so in a comment.

#### Prerequisites

- A running Docker daemon, plus `kind` and `kubectl` on `PATH`.
- A checkout of `freelensapp/freelens` next to this one (`../freelens`), with
  its dependencies installed and `pnpm build:resources` run once. Point
  `FREELENS_DIR` elsewhere to use another checkout.
- `psql`, `pg_isready` and `python3` on `PATH`, for the cases of M9 that
  connect through a forwarded port (SPEC-0031) and read the diagnostic report
  back (SPEC-0038).

#### Commands

| Command                 | What it does                                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm e2e:cluster:up`   | Creates the cluster, installs the CSI hostpath driver with the snapshot controller, cert-manager, the operator, the Barman Cloud plugin and the object store, applies the fixture clusters (one of them on the CSI storage class, with a cold volume snapshot backup) and waits for them to be ready |
| `pnpm e2e:cluster:down` | Deletes the cluster and its kubeconfig                                                                                                                                                                                                                                                               |
| `pnpm e2e:freelens`     | Writes a fresh profile under `/tmp` that syncs the cluster's kubeconfig alone and starts Freelens dev on it (`--profile-only` writes the profile only, for CI)                                                                                                                                       |
| `pnpm test:integration` | Runs the scenarios against the running Freelens dev and the cluster; a session skips with a warning when either is missing, and fails when `CI` is set                                                                                                                                               |
| `pnpm e2e:bare:up`      | Creates `cnpg-bare`, a one-node kind cluster without CloudNativePG, for `cnpg-bare.tests.ts` (the installation guide, SPEC-0036), locally and on every pull request; `pnpm e2e:bare:down` deletes it                                                                                                 |

`pnpm e2e:cluster:up` is idempotent, so it doubles as "re-apply the fixtures".

#### Layout

- `e2e/scripts/` - cluster lifecycle. `lib.sh` is the single place where
  the CloudNativePG, plugin, cert-manager, kind and Kubernetes versions,
  the cluster name and the kubeconfig path are pinned.
- `e2e/fixtures/` - hand-written resources in numbered files applied
  together: the object store, a three-instance cluster, a single-instance
  cluster, a hibernated cluster, a cluster with a fenced instance, backups
  (one completed, one failed), three scheduled backups (nightly, immediate
  with the backup it generates, suspended), a pooler, a namespaced and a
  cluster scoped image catalog (the hibernated cluster follows the first),
  and, applied after the hibernation, the declarative databases, roles,
  publications and subscriptions with one object per state (applied,
  failed with each kind of reason, waiting for a primary, without its
  cluster), including a logical replication that really runs from the
  three-instance cluster to the single-instance one.
  `35-actions.yaml` is apart from all of that: a namespace of its own with a
  two-instance cluster, its object store and a weekly schedule, which
  receives every write of the suite (SPEC-0020), so no write case can change
  what a read-only case asserts, whatever order the files run in. The write
  cases read every result back with `kubectl`, and the pre-review pass opens
  every dialog and closes it without confirming.
  `80-replica-cluster.yaml` is a replica cluster in a namespace of its own
  (`cnpg-e2e-replica`), which restores the completed backup of the
  three-instance cluster and follows its WAL through the object store
  (SPEC-0034).
  `fixtures/status/` holds the few status patches for states the operator
  cannot produce on demand. Each fixture is chosen to cover a state its
  views distinguish, so the suite can assert both branches.
- `integration/__tests__/` - the scenarios: `cnpg-views.tests.ts` (the
  cluster connects, the pod proxy answers, then every page, drawer and
  chart against the fixtures and what the instances say),
  `cnpg-terminal-logs.tests.ts` (psql, the Logs page), `cnpg-writes.tests.ts`
  (every write and form, read back), `cnpg-m9.tests.ts` (the read-only
  features of M9, SPEC-0031 to SPEC-0039, among them a forward that `psql`
  reaches and the diagnostic report read back), `cnpg-m9-writes.tests.ts` (the
  writes of M9, in `cnpg-e2e-actions`), `cnpg-bare.tests.ts` (on the cluster of
  `pnpm e2e:bare:up`, without CloudNativePG) and `pre-review.tests.ts`
  (layer 4). `cnpg-session.ts` attaches, installs and opens the cluster, and
  `forgetErrors` drops only the errors a case causes on purpose;
  `cnpg-main.ts` reaches the main process of Freelens dev through its
  inspector, to answer the save dialog; `cnpg-cluster.ts`, `cnpg-steps.ts`
  and `cnpg-design-checks.ts` hold the shared steps. The versions the cases
  expect come from `lib.sh`.

The details of this layer are specified in SPEC-0002 and evolve with it.

#### What the suite never touches

- The developer's `~/.kube/config`: `kind` writes to a dedicated kubeconfig
  under `.e2e/`, the profile of `pnpm e2e:freelens` syncs that file alone,
  and the cases read the cluster back with `kubectl --kubeconfig` on it.
- Any cluster other than the disposable one it created: a kubeconfig that
  names a server other than a local one is refused, by the script and by
  the sessions.

No workflow runs it: it runs on a workstation when it is due, see "When each
suite runs".

### 4. Agent-driven testing during development, and the pre-review pass

While developing, coding agents must verify their UI changes live, not just
by compiling: launch Freelens with the extension and the kind cluster, then
drive it with Playwright to inspect the rendered pages (assert the list
shows the fixture clusters, open the detail panel, read the live view,
screenshot for the PR). Findings go into the PR description.

Before every human milestone review session, the same machinery runs as the
**pre-review agent pass** (`pnpm pre-review`, SPEC-0008): every view and
every drawer, both themes, screenshots plus DOM asserts of the statically
checkable [DESIGN.md](DESIGN.md) rules, with a report handed to the
reviewer. The human session covers only judgment calls and what cannot be
automated. It runs on the demo cluster of `pnpm demo:up`, with Freelens dev on
its kubeconfig (`E2E_CLUSTER_NAME=cnpg-demo E2E_STATE_DIR=.demo pnpm
e2e:freelens`), and is left out of `pnpm test:integration`.

Nothing is verified only once: every check of the pass that can be
codified graduates into the E2E suite (layer 3) as a permanent
non-regression test. Exploratory verification is allowed to stay
exploratory only until it stabilizes.

## When each suite runs

The hosted runners are shared by the repositories of the organization, and a
run of the suite with the real operator holds one for about half an hour. So
the short tests run on GitHub, and that suite runs on a workstation
(SPEC-0002, notes).

| Tests                                                                                | Where                            | When                                                |
| ------------------------------------------------------------------------------------ | -------------------------------- | --------------------------------------------------- |
| Unit tests (layer 1)                                                                 | GitHub, `unit-tests.yaml`        | on every pull request and push to main, and by hand |
| `extensions.tests.ts` and `cnpg-bare.tests.ts`, on the bare cluster (layer 2)        | GitHub, `integration-tests.yaml` | on every pull request and push to main, and by hand |
| Every session except the pre-review, on the cluster with the real operator (layer 3) | a workstation                    | when it is due, as below                            |
| The pre-review pass (layer 4)                                                        | a workstation                    | before every milestone review session               |

`src/common/workflows.test.ts` reads the workflows and holds this: none brings
a cluster with the operator up or runs a session that needs it, and no job
that runs a test has a limit over 30 minutes or runs on a schedule.

### The E2E suite on a workstation

The checks of a pull request say nothing about the views, the writes and the
live data against a real operator. A run of the E2E suite is due:

- before the merge of a change to what only this suite proves: a view, a
  write action, a creation form, the live data, the terminal, the logs, the
  port forward, the fixtures, the scripts of the cluster or the sessions
  themselves;
- before the merge of an update of the operator, or of another component of
  the test environment (the pins of `e2e/scripts/lib.sh`, the Freelens
  release of `integration-tests.yaml`), on the branch of the update;
- before a release, on main.

The pull request says that the suite ran, on which commit and how it ended:
how many cases passed, failed and were skipped.

With the prerequisites of layer 3, and the checkout of Freelens at the release
that the matrix of `integration-tests.yaml` names:

```sh
pnpm build
pnpm e2e:cluster:up
# In another terminal, where it stays up:
TURBO_LOG_ORDER=stream pnpm e2e:freelens 2>&1 | tee /tmp/freelens-dev.log
# Once Freelens is up:
CI=1 FREELENS_MAIN_LOG=/tmp/freelens-dev.log pnpm test:integration
pnpm e2e:cluster:down
```

The whole run, from the bring-up of the cluster to the last session, takes
about 30 minutes. When the bring-up gives up on a slow pull of an image, run it
again. On Linux with no display, `pnpm e2e:freelens` runs under `xvfb-run -a`.

The run is as strict as it must be only with these variables:

- `CI`: a session that does not find Freelens dev or the cluster fails,
  instead of skipping with a warning. Only the cases of `cnpg-bare.tests.ts`
  still skip: they need the bare cluster, where a pull request runs them.
- `FREELENS_MAIN_LOG`: an error in the log of the main process fails the
  session. It names the file that the output of `pnpm e2e:freelens` goes to;
  when there is no such file, the errors of the main process go unseen and
  nothing says so.
- `TURBO_LOG_ORDER=stream`: each line is in that file as soon as it is
  written. Left to choose, turbo can hold the output of a task back until the
  task ends, and Freelens dev does not end.

While the suite runs, create and delete no other kind cluster on that machine:
Chromium sees the network change and its requests fail with
`net::ERR_NETWORK_CHANGED`, which the sessions count as errors.

The short tests of a pull request run locally in the same way, on the bare
cluster. The path of the kubeconfig is absolute, because Freelens dev reads it
and runs in its own checkout:

```sh
pnpm build
pnpm e2e:bare:up
export E2E_CLUSTER_NAME=cnpg-bare E2E_KUBECONFIG="$PWD/.e2e-bare/kubeconfig"
pnpm e2e:freelens        # in another terminal, with the same variables
pnpm test:integration \
  integration/__tests__/extensions.tests.ts integration/__tests__/cnpg-bare.tests.ts
pnpm e2e:bare:down
```

## Domain correctness checks

The audience of this extension knows CloudNativePG well, so the suite also
compares what the extension shows with what the official tooling reports on
the same cluster:

- `kubectl cnpg status <cluster>` output versus the cluster drawer and the
  overview tile (phase, primary, instances, WAL archiving, certificates,
  streaming replication status).
- The `/pg/status` JSON and the `/metrics` text of an instance versus the
  live view panels (same numbers, same units).

These comparisons are E2E cases, not manual steps, from SPEC-0006 on. The
first ones (the primary the live view draws, the LSN of the primary between
two answers of the instance manager, the last successful backup of the drawer
against the `Backup` objects) came with SPEC-0006 and SPEC-0008; the
comparison with the output of `kubectl cnpg status` follows when the plugin
is one of the prerequisites.

## Non-regression policy

- Each spec lists its regression tests by name (test file + case).
- CI runs the unit tests and the short integration tests on every PR; a red
  one blocks merge. A PR that changes what only the E2E suite proves also
  needs a green run of that suite before the merge, and names it ("The E2E
  suite on a workstation").
- When a bug is found (by CI, manual testing, or in the field), the fix PR
  must add a test that fails without the fix. No silent fixes.
- A test weakened to tolerate an unexplained difference (a platform, a
  timing, a runner) carries that tolerance only until the difference is
  explained. Once the cause is found and fixed, the tolerance is removed in
  the follow-up, or the weakened assert silently becomes the contract.

## Manual testing

What cannot be automated is escalated to the lead maintainer following the
protocol in [PROCESS.md](PROCESS.md) ("Manual testing escalation"), and its
outcome is recorded in the spec. Current known manual-only areas: the psql
terminal on every desktop platform, a desktop database client (pgAdmin,
DBeaver) through a forwarded port on Windows and macOS (SPEC-0031), the
system's own save dialog of the diagnostic report (SPEC-0038), the live view
against a busy production-like database, a real switchover or failover, and
the overall
look and feel inside a real Freelens on Windows, Linux and macOS (agents
verify rendering via Playwright screenshots, not the lived experience).

In addition to ad-hoc escalations, every milestone ends with a structured
manual review session in a real Freelens: see "Milestone manual review
gate" in [PROCESS.md](PROCESS.md).

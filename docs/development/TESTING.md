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
| `pnpm test:integration` | Runs the scenarios against the running Freelens dev and the cluster; a session skips with a warning when either is missing, and fails in CI                                                                                                                                                          |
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

It runs in CI at night and when started by hand, through
`.github/workflows/e2e-tests.yaml`, and never on a pull request: see "When
each suite runs".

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

The hosted runners are shared by every repository of the organization, and
the suite with the real operator takes about half an hour. So a push and a
pull request start the short tests only (SPEC-0002, notes).

| Tests                                                                                | Workflow                 | On a pull request and on a push to main | At night on main | By hand |
| ------------------------------------------------------------------------------------ | ------------------------ | --------------------------------------- | ---------------- | ------- |
| Unit tests (layer 1)                                                                 | `unit-tests.yaml`        | yes                                     | no               | yes     |
| `extensions.tests.ts` and `cnpg-bare.tests.ts`, on the bare cluster (layer 2)        | `integration-tests.yaml` | yes                                     | no               | yes     |
| Every session except the pre-review, on the cluster with the real operator (layer 3) | `e2e-tests.yaml`         | no                                      | yes, 06:17 UTC   | yes     |
| The pre-review pass (layer 4)                                                        | none                     | no                                      | no               | locally |

The schedule of `e2e-tests.yaml` has two entries at 06:17 UTC, one for Monday
and one for the other days. GitHub starts a scheduled run later than its
entry, by hours on some days, so the hour of an entry is when a run is due and
not when it starts. For that reason the first job of a run of the schedule
reads no clock and decides by the commit:

- a run that the entry of Monday started always runs the suite, for what
  changes outside the repository;
- a run that the other entry started asks the Actions API of GitHub for the
  run of the schedule of this workflow just before it on the same commit, the
  one with the highest id below its own. When that run has ended in success,
  the suite is skipped and the run is short and green. In every other case the
  suite runs: with no earlier run, or when the one before it failed, was
  cancelled, timed out, ended in any other way, or is still going or waiting;
- when the request to the API fails, the suite runs, whatever came before. A
  request that does not return is stopped with the first job at its limit, 5
  minutes: the suite does not run in that run, which does not end in success,
  so the next run of the schedule tries again.

So a commit of main is tried by the first run of the schedule that sees it,
whenever that run starts. After a run of the schedule that did not succeed,
the next one runs the suite again, and so on until one succeeds or main moves.
This holds after a run of the entry of Monday too: when it fails on a commit
that had passed, the run of the next day tries again. After a success the runs
of the other entry skip the suite until main moves, and the entry of Monday
still runs it. A run that skipped the suite ends in success: it skipped
because the run just before it had ended in success. So, as long as nobody
starts an old run again, a row of successes starts with a run that ran the
suite.

A run that is still going, or waiting for a runner, has not succeeded: when
the next run of the schedule on the same commit starts in the meantime, it
runs the suite. The list of runs that GitHub gives can lack a run created in
the last few seconds, so two runs created within seconds of each other may not
see each other. Only runs of the schedule are read, so a run started by hand,
which always runs the suite, is not counted either way: a commit that passed
only by hand is still tried by the next run of the schedule, and after a
failed run of the schedule a run by hand that passes does not stop the next
run of the schedule from trying again.

The first job reads only the runs before its own, the ones with a lower id, so
a run of the schedule that is started again does not read the runs that came
after it. It reads them as they are when it asks: a run that was started again
counts as still going while its new try is going, and then with the result of
that try. Start again the last run of the schedule, not an older one: a run
reads only the run just before it. A run that skipped the suite decides again
when it is started again, and skips again as long as the run before it still
shows success: to run the suite, start the workflow by hand.

`src/common/workflows.test.ts` holds this rule: it takes the script of the
first job from the workflow file and runs it with a `gh` of its own.

### When to run the E2E suite by hand

The checks of a pull request say nothing about the views, the writes and the
live data against a real operator. The E2E suite runs by hand, on the runners
or locally:

- before the merge of a change to what only this suite proves: a view, a
  write action, a creation form, the live data, the terminal, the logs, the
  port forward, the fixtures, the scripts of the cluster, the sessions
  themselves or `e2e-tests.yaml`;
- before the merge of an update of the operator, or of another component of
  the test environment (the pins of `e2e/scripts/lib.sh`, the Freelens
  release of the workflow), on the branch of the update;
- before a release, on main.

On the runners, from any checkout:

```sh
gh workflow run e2e-tests.yaml --ref <branch>
gh run list --workflow e2e-tests.yaml --branch <branch>
```

The run tests the head of the branch, not its merge with main, and the branch
must hold `e2e-tests.yaml`: bring it up to date with main first.

Locally, with the prerequisites of layer 3:

```sh
pnpm build
pnpm e2e:cluster:up
pnpm e2e:freelens        # in another terminal
pnpm test:integration
pnpm e2e:cluster:down
```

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
is part of the runner.

## Non-regression policy

- Each spec lists its regression tests by name (test file + case).
- CI runs the unit tests and the short integration tests on every PR; a red
  one blocks merge. A PR that changes what only the E2E suite proves also
  needs a green run of that suite before the merge ("When to run the E2E
  suite by hand").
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

/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// What the hosted runners may run, read from the workflow files ("When each suite runs" in
// docs/development/TESTING.md). The repositories of the organization share those runners, and the suite with the real
// CloudNativePG operator takes about half an hour, so it runs on a workstation and no workflow starts it. This file is
// here because the unit tests are the `*.test.ts` files under src/ (vitest.config.ts).

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

interface Step {
  run?: string;
}

interface Job {
  "timeout-minutes"?: number | string;
  steps?: Step[];
}

interface Workflow {
  on: { schedule?: unknown };
  jobs: Record<string, Job>;
}

const WORKFLOWS = path.resolve(import.meta.dirname, "../../.github/workflows");

/** The most minutes that a job that runs a test may have: the limit of the integration tests. */
const MOST_MINUTES = 30;

/**
 * The commands that test, or that reach a cluster, and that a workflow may run: none of them needs the operator. Any
 * other is refused, `e2e:cluster:up`, `demo:up` and `pre-review` among them.
 */
const ALLOWED = [
  "test:unit",
  "test:integration",
  "e2e:bare:up",
  "e2e:bare:down",
  "e2e/scripts/lib.sh",
  "e2e/scripts/freelens-dev.sh",
];

/** The sessions that need no operator. `test:integration` must name its files, since without them it runs them all. */
const SHORT_SESSIONS = ["integration/__tests__/extensions.tests.ts", "integration/__tests__/cnpg-bare.tests.ts"];

/** A script of package.json that tests or reaches a cluster, and the same run without package.json. */
const PACKAGE_SCRIPT = /^(?:test|e2e|demo|pre-review)(?::|$)/;
const PROGRAM = /(?:^|\/)(?:vitest|e2e\/scripts\/\S+)$/;

function workflow(file: string): Workflow {
  return load(readFileSync(path.join(WORKFLOWS, file), "utf8")) as Workflow;
}

/** The commands of a step that test or reach a cluster, each with the arguments that are not options. */
function commandsOf({ run = "" }: Step) {
  return run
    .replaceAll(/\\\n|["']/g, " ")
    .split(/\n|;|&&|\|/)
    .flatMap((line) => {
      const words = line.trim().split(/\s+/);
      // After `pnpm` only, because `test` is a command of the shell too.
      const at = words.findIndex(
        (word, index) => PROGRAM.test(word) || (PACKAGE_SCRIPT.test(word) && words.slice(0, index).includes("pnpm")),
      );

      if (at === -1 || words[0].startsWith("#")) return [];
      return [{ name: words[at], args: words.slice(at + 1).filter((word) => !word.startsWith("-")) }];
    });
}

/** The jobs of a workflow that run such a command, by their ids. */
function testJobsOf({ jobs }: Workflow) {
  return Object.entries(jobs)
    .map(([id, job]) => ({ id, minutes: job["timeout-minutes"], commands: (job.steps ?? []).flatMap(commandsOf) }))
    .filter(({ commands }) => commands.length > 0);
}

/** What a workflow does that the hosted runners may not do. */
function problemsOf(workflow: Workflow): string[] {
  return testJobsOf(workflow).flatMap(({ id, minutes, commands }) => [
    ...(workflow.on.schedule ? [`${id} runs on a schedule`] : []),
    ...(typeof minutes !== "number" || minutes > MOST_MINUTES ? [`${id} has the limit ${minutes}`] : []),
    ...commands.flatMap(({ name, args }) => {
      if (!ALLOWED.includes(name)) return [`${id} runs ${name}`];
      if (name !== "test:integration") return [];
      if (args.length === 0) return [`${id} runs every session`];
      return args.filter((file) => !SHORT_SESSIONS.includes(file)).map((file) => `${id} runs ${file}`);
    }),
  ]);
}

describe("the workflows (SPEC-0002)", () => {
  const files = readdirSync(WORKFLOWS)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort();

  // Without this case a workflow whose commands `commandsOf` does not see would pass the next one.
  it("run tests in two files, the unit tests and the short integration tests", () => {
    expect(files.filter((file) => testJobsOf(workflow(file)).length > 0)).toEqual([
      "integration-tests.yaml",
      "unit-tests.yaml",
    ]);
  });

  it.each(files)("run no test with the operator, past 30 minutes or on a schedule: %s", (file) => {
    expect(problemsOf(workflow(file))).toEqual([]);
  });

  // Each case changes the workflow of the integration tests, and the rules see that change alone.
  const withStep = (run: string) => (workflow: Workflow) => workflow.jobs["test-integration"].steps?.push({ run });
  const withLimit = (minutes?: number | string) => (workflow: Workflow) => {
    workflow.jobs["test-integration"]["timeout-minutes"] = minutes;
  };

  it.each<[string, (workflow: Workflow) => void, string]>([
    ["the cluster with the operator", withStep("pnpm --color=always e2e:cluster:up"), "runs e2e:cluster:up"],
    ["the demo cluster", withStep("timeout 900 corepack pnpm run demo:up"), "runs demo:up"],
    ["the script of a cluster", withStep("bash e2e/scripts/cluster-up.sh"), "runs e2e/scripts/cluster-up.sh"],
    ["the pre-review pass", withStep("pnpm build && pnpm pre-review"), "runs pre-review"],
    ["every session", withStep("timeout 2400 pnpm test:integration --reporter=verbose"), "runs every session"],
    [
      "a session that needs the operator",
      withStep("pnpm test:integration \\\n  integration/__tests__/cnpg-views.tests.ts"),
      "runs integration/__tests__/cnpg-views.tests.ts",
    ],
    ["Vitest on its own", withStep("pnpm exec vitest run --config vitest.integration.config.ts"), "runs vitest"],
    ["a limit of 31 minutes", withLimit(31), "has the limit 31"],
    ["a limit that an expression gives", withLimit("${{ inputs.minutes }}"), "has the limit ${{ inputs.minutes }}"],
    ["no limit", withLimit(), "has the limit undefined"],
    [
      "a schedule",
      (workflow) => {
        workflow.on.schedule = [{ cron: "17 6 * * *" }];
      },
      "runs on a schedule",
    ],
  ])("are refused with %s", (_case, change, problem) => {
    const changed = workflow("integration-tests.yaml");

    change(changed);
    expect(problemsOf(changed)).toEqual([`test-integration ${problem}`]);
  });
});

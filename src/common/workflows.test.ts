/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

interface Step {
  id?: string;
  name?: string;
  if?: string;
  "continue-on-error"?: boolean;
  shell?: string;
  run?: string;
  env?: Record<string, string>;
}

interface Job {
  needs?: string | string[];
  if?: string;
  "continue-on-error"?: boolean;
  defaults?: unknown;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Step[];
}

interface Workflow {
  on: { schedule?: Array<{ cron: string }> };
  defaults?: unknown;
  jobs: Record<string, Job>;
}

// The workflows of the repository, held as they are in .github/workflows. The file is here because the unit tests
// are the `*.test.ts` files under src/ (vitest.config.ts).
const WORKFLOWS = path.resolve(import.meta.dirname, "../../.github/workflows");
const E2E = "e2e-tests.yaml";

function workflow(file: string): Workflow {
  return load(readFileSync(path.join(WORKFLOWS, file), "utf8")) as Workflow;
}

/** Every step that decides whether a run of the schedule runs its suite (`id: decide`), with its job and its file. */
const DECIDERS = readdirSync(WORKFLOWS)
  .filter((file) => /\.ya?ml$/.test(file))
  .sort()
  .flatMap((file) =>
    Object.values(workflow(file).jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.id === "decide").map((step) => ({ file, job, step })),
    ),
  );

/** The one of the E2E suite, and its script as it is in the workflow file. */
const DECIDER = DECIDERS.find(({ file }) => file === E2E);
const SCRIPT = DECIDER?.step.run ?? "";

/** The entries of the schedule: the one for every day but Monday, then the one for Monday. */
const [OTHER_DAYS, MONDAY] = (workflow(E2E).on.schedule ?? []).map((entry) => entry.cron);

/** The step of the last job, which makes the run green or red, and its script as it is in the workflow file. */
const LAST = workflow(E2E).jobs["e2e-tests"]?.steps?.[0];
const VERDICT = LAST?.run ?? "";

describe("the schedule of the E2E suite (SPEC-0002)", () => {
  it("has two entries at 06:17 UTC, one for Monday and one for the other days", () => {
    expect(workflow(E2E).on.schedule).toHaveLength(2);
    // The hour is held because the documents name it: "When each suite runs" of docs/development/TESTING.md and the
    // notes of SPEC-0002. The step that decides reads no clock.
    expect(OTHER_DAYS).toBe("17 6 * * 0,2-6");
    expect(MONDAY).toBe(OTHER_DAYS.replace("0,2-6", "1"));
  });

  it("lets the job that decides read the runs, and gives its step the token and the entry that started the run", () => {
    expect(DECIDER?.job.permissions).toEqual({ actions: "read" });
    expect(DECIDER?.step.env).toEqual({ GH_TOKEN: "${{ github.token }}", SCHEDULE: "${{ github.event.schedule }}" });
  });

  it("runs the suite on the answer of the step, and gives the last job that answer and the result of the suite", () => {
    const jobs = workflow(E2E).jobs;
    expect(jobs.night).toEqual(DECIDER?.job);
    expect(jobs.night?.outputs).toEqual({ run: "${{ steps.decide.outputs.run }}" });
    // Both jobs read `needs.night`, which is empty in a job that does not name `night` in its `needs`.
    expect(jobs["test-e2e"]?.needs).toBe("night");
    expect(jobs["test-e2e"]?.if).toBe("${{ needs.night.outputs.run == 'true' }}");
    expect(jobs["e2e-tests"]?.needs).toEqual(["night", "test-e2e"]);
    expect(LAST?.env).toEqual({
      NIGHT: "${{ needs.night.result }}",
      RUN: "${{ needs.night.outputs.run }}",
      RESULT: "${{ needs.test-e2e.result }}",
    });
    // The last job runs whatever the two before it did, and its step has no condition, like the step that runs the
    // suite. None of the three jobs has `continue-on-error`, nor the step that decides, the step that runs the suite
    // or the step of the last job: a failure of one of them cannot count as a pass. Other steps of the suite job have
    // it, the first tries of the steps that are tried again.
    expect(jobs["e2e-tests"]?.if).toBe("always()");
    expect(LAST?.if).toBeUndefined();
    const suite = (jobs["test-e2e"]?.steps ?? []).filter((step) => step.name === "Run integration tests");
    expect(suite).toHaveLength(1);
    expect(suite[0]?.if).toBeUndefined();
    for (const part of [jobs.night, jobs["test-e2e"], jobs["e2e-tests"], DECIDER?.step, suite[0], LAST]) {
      expect(part?.["continue-on-error"]).toBeUndefined();
    }
  });

  it("keeps one script, the same in every workflow that decides, which the runner runs as it is written", () => {
    expect(DECIDERS.map(({ file }) => file)).toEqual([E2E]);
    for (const { file, job, step } of DECIDERS) {
      expect(step.run).toBe(SCRIPT);
      // Without a `shell`, on the step or as a default of its job or of its workflow, the runner runs the script
      // with `bash -e`, as the cases below do, and with no expression in it the runner fills nothing in first.
      expect(step.shell).toBeUndefined();
      expect(job.defaults).toBeUndefined();
      expect(workflow(file).defaults).toBeUndefined();
      expect(step.run).not.toContain("${{");
    }
  });

  it("reads no clock and no git: the script names no `date`, no `git` and no clock of the shell", () => {
    // The text is held because the cases that run the script cannot hold this alone, as `decide()` says below. The
    // clocks of the shell are its variables of seconds and the `%(...)T` of its `printf`.
    for (const { step } of DECIDERS) {
      expect(step.run).not.toMatch(/\b(date|git|SECONDS|EPOCHSECONDS|EPOCHREALTIME)\b|%\(/);
    }
  });

  it("decides on every run: neither the step nor its job has a condition", () => {
    for (const { job, step } of DECIDERS) {
      expect(step.if).toBeUndefined();
      expect(job.if).toBeUndefined();
    }
  });
});

/** What GitHub gives a run of the schedule that the entry of the other days started. */
const SCHEDULED = {
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_REPOSITORY: "freelensapp/freelens-cnpg-extension",
  GITHUB_WORKFLOW_REF: `freelensapp/freelens-cnpg-extension/.github/workflows/${E2E}@refs/heads/main`,
  GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
  GITHUB_RUN_ID: "5002",
  SCHEDULE: OTHER_DAYS,
};

/**
 * The one request the step makes: the runs of the schedule of this workflow on the commit, whatever their status,
 * and from them the run just before this one, the one with the highest id below its id. The filter gives how that
 * run ended, or its status when it has not ended, or `none` when there is no such run.
 */
const REQUEST = [
  "api",
  `repos/freelensapp/freelens-cnpg-extension/actions/workflows/${E2E}/runs?event=schedule&head_sha=${SCHEDULED.GITHUB_SHA}&per_page=100`,
  "--jq",
  '[.workflow_runs[] | select(.id < 5002)] | max_by(.id) | .conclusion // .status // "none"',
];

/**
 * The `gh` of the test, a function of the shell: it writes its arguments down, then prints what a case gives it,
 * which is the word the filter gives for the run just before this one, and ends as the case says.
 */
const GH = `gh() {
  printf '%s\\n' "$@" >> "$GH_CALLS"
  printf '%s' "$GH_PRINTS"
  return "$GH_STATUS"
}
`;

/**
 * Runs the script as the runner does, with `bash -e`, after the `gh` of the test. PATH leads to no program, so
 * nothing but that function can answer. A command that is not found ends the script in an error when it stands
 * alone, and not when it is the test of an `if` or comes before `||`: so these cases do not hold "no clock and no
 * git" alone, and a case above reads the text of the script for it.
 */
function decide(variables: Record<string, string>, gh: { prints?: string; status?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "decide-"));
  const file = (name: string) => path.join(dir, name);
  const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
  try {
    writeFileSync(file("decide.sh"), GH + SCRIPT);
    const { status, stdout } = spawnSync("/bin/bash", ["-e", file("decide.sh")], {
      encoding: "utf8",
      env: {
        ...variables,
        PATH: dir,
        GITHUB_OUTPUT: file("output"),
        GH_CALLS: file("calls"),
        GH_PRINTS: gh.prints ?? "",
        GH_STATUS: String(gh.status ?? 0),
      },
    });
    return { status, said: stdout, output: read("output"), asked: read("calls").split("\n").slice(0, -1) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The script is bash, as on the runner, and Windows has none at this path.
describe.skipIf(process.platform === "win32")("the step that decides a run of the schedule (SPEC-0002)", () => {
  const sha = SCHEDULED.GITHUB_SHA;

  it("runs the suite when the commit has no earlier run of the schedule", () => {
    expect(decide(SCHEDULED, { prints: "none" })).toEqual({
      status: 0,
      said: `The last earlier run of the schedule on ${sha}: none: run=true\n`,
      output: "run=true\n",
      asked: REQUEST,
    });
  });

  it("skips the suite when the run of the schedule just before this one on the commit ended in success", () => {
    expect(decide(SCHEDULED, { prints: "success" })).toEqual({
      status: 0,
      said: `The last earlier run of the schedule on ${sha}: success: run=false\n`,
      output: "run=false\n",
      asked: REQUEST,
    });
  });

  it("runs the suite when the run just before failed, was cancelled, timed out or ended in any other way", () => {
    // The last five are other conclusions that GitHub gives a run.
    for (const prints of [
      "failure",
      "cancelled",
      "timed_out",
      "startup_failure",
      "action_required",
      "neutral",
      "skipped",
      "stale",
    ]) {
      expect(decide(SCHEDULED, { prints })).toEqual({
        status: 0,
        said: `The last earlier run of the schedule on ${sha}: ${prints}: run=true\n`,
        output: "run=true\n",
        asked: REQUEST,
      });
    }
  });

  it("runs the suite when the run just before is still going or waiting, which is not a success", () => {
    // The statuses that GitHub gives a run that has not ended. Such a run has no conclusion, so the filter gives its
    // status.
    for (const prints of ["in_progress", "queued", "waiting", "requested", "pending"]) {
      expect(decide(SCHEDULED, { prints })).toEqual({
        status: 0,
        said: `The last earlier run of the schedule on ${sha}: ${prints}: run=true\n`,
        output: "run=true\n",
        asked: REQUEST,
      });
    }
  });

  it("runs the suite when the answer is empty or is not how a run ends", () => {
    // `completed` is the status of a run that has ended, which the filter would give for one with no conclusion.
    for (const prints of ["", "null", "Success", "successful", "completed", "Not Found"]) {
      expect(decide(SCHEDULED, { prints })).toEqual({
        status: 0,
        said: `The last earlier run of the schedule on ${sha}: ${prints}: run=true\n`,
        output: "run=true\n",
        asked: REQUEST,
      });
    }
  });

  it("names in its request the file of the workflow, the commit and the id of the run that GitHub gives it", () => {
    const other = {
      ...SCHEDULED,
      GITHUB_REPOSITORY: "example/extension",
      GITHUB_WORKFLOW_REF: "example/extension/.github/workflows/suite.yaml@refs/heads/main",
      GITHUB_SHA: "fedcba9876543210fedcba9876543210fedcba98",
      GITHUB_RUN_ID: "77",
    };
    expect(decide(other, { prints: "none" }).asked).toEqual([
      "api",
      "repos/example/extension/actions/workflows/suite.yaml/runs?event=schedule&head_sha=fedcba9876543210fedcba9876543210fedcba98&per_page=100",
      "--jq",
      '[.workflow_runs[] | select(.id < 77)] | max_by(.id) | .conclusion // .status // "none"',
    ]);
  });

  it("asks for the runs whatever their status, so that a run that is still going is in the answer", () => {
    const [, url] = decide(SCHEDULED, { prints: "none" }).asked;
    expect(url).toContain("/runs?event=schedule&");
    expect(url).not.toContain("status");
  });

  it("runs the suite on the entry of Monday whatever GitHub would answer, and asks nothing", () => {
    for (const gh of [{ prints: "success" }, { prints: "failure" }, { prints: "success", status: 1 }]) {
      expect(decide({ ...SCHEDULED, SCHEDULE: MONDAY }, gh)).toEqual({
        status: 0,
        said: "The entry of Monday started the run: run=true\n",
        output: "run=true\n",
        asked: [],
      });
    }
  });

  it("runs the suite when started by hand, and asks nothing", () => {
    const byHand = { ...SCHEDULED, GITHUB_EVENT_NAME: "workflow_dispatch", SCHEDULE: "" };
    expect(decide(byHand, { prints: "success" })).toEqual({
      status: 0,
      said: "",
      output: "run=true\n",
      asked: [],
    });
  });

  it("decides by the run just before when a run of the schedule has no entry, and does not take it for Monday", () => {
    const unset = Object.fromEntries(Object.entries(SCHEDULED).filter(([name]) => name !== "SCHEDULE"));
    for (const variables of [{ ...SCHEDULED, SCHEDULE: "" }, unset]) {
      expect(decide(variables, { prints: "success" })).toEqual({
        status: 0,
        said: `The last earlier run of the schedule on ${sha}: success: run=false\n`,
        output: "run=false\n",
        asked: REQUEST,
      });
      expect(decide(variables, { prints: "failure" })).toEqual({
        status: 0,
        said: `The last earlier run of the schedule on ${sha}: failure: run=true\n`,
        output: "run=true\n",
        asked: REQUEST,
      });
    }
  });

  it("runs the suite when GitHub cannot be read, whatever the failed request printed", () => {
    for (const prints of ["", '{"message":"Not Found","status":"404"}', "success"]) {
      expect(decide(SCHEDULED, { prints, status: 1 })).toEqual({
        status: 0,
        said: "The earlier runs of the schedule could not be read: run=true\n",
        output: "run=true\n",
        asked: REQUEST,
      });
    }
  });
});

/**
 * Runs the script of the last job with `bash -e`, as on the runner, on what the two jobs before it gave: the result
 * of the job that decides, its answer, and the result of the suite.
 */
function verdict(night: string, run: string, result: string) {
  const { status, stdout } = spawnSync("/bin/bash", ["-e", "-c", VERDICT], {
    encoding: "utf8",
    env: { NIGHT: night, RUN: run, RESULT: result },
  });
  return { status, said: stdout };
}

// The script is bash, as on the runner, and Windows has none at this path.
describe.skipIf(process.platform === "win32")("the last job, which makes the run green or red (SPEC-0002)", () => {
  it("passes when the suite passed, and when the step skipped it", () => {
    expect(verdict("success", "true", "success")).toEqual({ status: 0, said: "The suite passed\n" });
    expect(verdict("success", "false", "skipped")).toEqual({
      status: 0,
      said: "The run of the schedule just before this one on this commit ended in success, the suite was skipped\n",
    });
  });

  it("fails on everything else", () => {
    for (const [night, run, result] of [
      // The suite ran and did not pass.
      ["success", "true", "failure"],
      ["success", "true", "cancelled"],
      // The suite did not run, and the step had not said to skip it.
      ["success", "true", "skipped"],
      ["success", "", "skipped"],
      // The suite ran, and the step had said to skip it.
      ["success", "false", "success"],
      // The job that decides did not end well, so it gave no answer.
      ["failure", "", "skipped"],
      ["cancelled", "", "skipped"],
    ]) {
      expect(verdict(night, run, result)).toEqual({
        status: 1,
        said: `::error::reason to run: ${night}, run=${run}, suite: ${result}\n`,
      });
    }
  });
});

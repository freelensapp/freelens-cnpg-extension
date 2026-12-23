import { defineConfig } from "vitest/config";

// The integration tests attach to Freelens dev over CDP and drive one app
// against the kind cluster of `pnpm e2e:cluster:up`, so they are not part of
// vitest.config.ts and run only via `pnpm test:integration`. In CI the whole
// set runs in e2e-tests.yaml, at night and by hand; a pull request runs only
// extensions.tests.ts and cnpg-bare.tests.ts, on the cluster of
// `pnpm e2e:bare:up` (integration-tests.yaml).
export default defineConfig({
  test: {
    name: "integration",
    environment: "node",
    include: ["integration/__tests__/**/*.tests.ts"],
    // The pre-review pass (SPEC-0008) runs on its own, through `pnpm pre-review`.
    exclude: process.env.CNPG_PRE_REVIEW === "1" ? [] : ["integration/__tests__/pre-review.tests.ts"],
    // One app, one session at a time: the sessions install the extension and
    // write to one cluster.
    fileParallelism: false,
    // A write case waits for the operator: a switchover, a restart in order,
    // a cluster brought up from its form (SPEC-0020 to SPEC-0029).
    testTimeout: 10 * 60 * 1000,
    hookTimeout: 5 * 60 * 1000,
  },
});

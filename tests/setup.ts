// The Vitest setup file. What does not need the Vitest runner is in helpers/test-env.ts.
import { inject } from "vitest";
import { isolateTestEnv } from "./helpers/test-env.js";

isolateTestEnv(inject("testRunRoot") || undefined);
// src refuses the real Keychain tool in a test run and records the call here; tests/global-setup.ts then fails the run.
const refusals = inject("keychainRefusals");
if (refusals) process.env.SCF_TEST_KEYCHAIN_REFUSALS = refusals;

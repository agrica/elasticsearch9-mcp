import { installProcessSafetyNet } from "../../src/processSafetyNet.js";

/**
 * The suite runs with the same safety net as `index.ts`.
 *
 * Not a convenience: the net decides what a stray asynchronous error does to a
 * run, and the suite must observe the behaviour the server actually has rather
 * than a stricter one no deployment runs under. Under the 7.x client this was
 * load-bearing - a cancelled request emitted a stray `RequestAbortedError` that
 * vitest reported as an unhandled error, failing runs whose assertions all
 * passed. The 9.x client does not, so today this installs a net that never
 * fires; it stays because the production path is what the tests should exercise.
 *
 * The fatal path is overridden: exiting would kill the vitest worker, and a
 * genuine unhandled error then reads as a crash rather than as a failing run.
 * Marking the exit code lets the runner finish and report it.
 */
installProcessSafetyNet((kind, message) => {
  console.error(`Unhandled ${kind} during the test run: ${message}`);
  process.exitCode = 1;
});

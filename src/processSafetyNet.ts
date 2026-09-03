/**
 * Keep one class of stray asynchronous error from killing the session.
 *
 * The artifact it was built for was a 7.x one. Cancelling a request made that
 * client emit a second `RequestAbortedError` outside any promise chain: the
 * queued request was resumed from an EventEmitter callback in the product-check
 * listener, noticed `meta.aborted`, and handed the error to a callback whose
 * promise had already settled. The tool call itself rejected correctly - this
 * was an extra, unowned copy.
 *
 * Unowned means unhandled, and an unhandled exception ends the process. For a
 * stdio server that is the whole MCP session, killed by a client doing
 * something it is entitled to do. So it is tolerated here.
 *
 * **Under the 9.x client this no longer reproduces.** The product check is a
 * response-header check, so the EventEmitter path that emitted the second copy
 * is gone, and cancellation goes through `AbortSignal` rather than an
 * `.abort()` on a settled promise. Running the whole suite logs the net's
 * message zero times. It is kept because it costs nothing and the failure it
 * prevents is losing an entire session - not because a case is known to remain.
 * If it is ever removed, remove it deliberately rather than because it looked
 * unused.
 *
 * The net is deliberately narrow. Only this one error name passes; anything else
 * is logged and exits non-zero, which is what an unexpected exception should do.
 * A blanket handler here would turn every future bug into silence.
 */
export function isLateAbortArtifact(error: unknown): boolean {
  return error instanceof Error && error.name === "RequestAbortedError";
}

/**
 * `onFatal` decides what an *unexpected* stray error does. The default ends the
 * process, which is what a server should do. The test suite overrides it so a
 * genuine unhandled error is reported by the runner instead of killing the
 * worker, where it would read as a crash rather than as a failing test.
 */
export function installProcessSafetyNet(
  onFatal: (kind: string, message: string) => void = (kind, message) => {
    console.error(`Fatal (${kind}): ${message}`);
    process.exit(1);
  }
): void {
  const handle = (kind: string) => (reason: unknown) => {
    if (isLateAbortArtifact(reason)) {
      console.error(
        `Ignored a late ${(reason as Error).name} from the Elasticsearch client: ` +
          `a cancelled request reported itself twice. The call it belongs to already failed.`
      );
      return;
    }

    const message =
      reason instanceof Error ? reason.stack || reason.message : String(reason);
    onFatal(kind, message);
  };

  process.on("uncaughtException", handle("uncaughtException"));
  process.on("unhandledRejection", handle("unhandledRejection"));
}

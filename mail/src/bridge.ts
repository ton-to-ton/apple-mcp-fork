import { execFile, type ExecFileOptions } from "node:child_process";
import { JXA_PROGRAM } from "./jxa.js";
import { MailError, type MailPolicy } from "./policy.js";

export interface CallContext { signal?: AbortSignal; deadline?: number }
export interface MailBridge {
  call(operation: string, args?: Record<string, unknown>, context?: CallContext): Promise<unknown>;
}

type ExecCallback = (error: (Error & { killed?: boolean; code?: string | number; signal?: string }) | null, stdout: string, stderr: string) => void;
export interface ChildHandle {
  stdin: { end(input: string): unknown; once?(event: "error", listener: () => void): unknown } | null;
  kill(signal?: string): unknown;
}
export type Exec = (file: string, args: readonly string[], options: ExecFileOptions, callback: ExecCallback) => ChildHandle;

/** One queue per process, shared even when several MCP server instances are created. */
let tail: Promise<unknown> = Promise.resolve();

export function createBridge(policy: MailPolicy, execute: Exec = execFile as unknown as Exec): MailBridge {
  return {
    call(operation, args = {}, context = {}) {
      // The deadline starts at MCP request admission, not after queueing.
      const deadline = context.deadline ?? Date.now() + 30_000;
      const task = () => new Promise<unknown>((resolve, reject) => {
        if (context.signal?.aborted) {
          reject(new MailError("REQUEST_CANCELLED_BEFORE_START", "The request was cancelled before Mail was called."));
          return;
        }
        const remaining = Math.min(30_000, deadline - Date.now());
        if (remaining <= 0) {
          reject(new MailError("REQUEST_EXPIRED", "The request expired in the queue. Mail was not called."));
          return;
        }
        const input = JSON.stringify({ operation, args, allowWrites: policy.allowWrites, confirmDestructive: policy.confirmDestructive });
        let child: ChildHandle | undefined;
        let cancelled = false;
        const abort = () => {
          cancelled = true;
          child?.kill("SIGKILL");
        };
        context.signal?.addEventListener("abort", abort, { once: true });
        // Mail contents are not command-line arguments and do not appear in ps.
        child = execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA_PROGRAM], {
          encoding: "utf8",
          timeout: remaining,
          killSignal: "SIGKILL",
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        }, (error, stdout) => {
          context.signal?.removeEventListener("abort", abort);
          if (cancelled) {
            reject(new MailError("REQUEST_CANCELLED", "The request was cancelled while Mail was running. A write may already have happened; inspect Mail before retrying."));
            return;
          }
          if (error) {
            const timedOut = error.killed || error.signal === "SIGKILL" || error.code === "ETIMEDOUT";
            reject(new MailError(timedOut ? "MAIL_TIMEOUT" : "MAIL_BRIDGE_ERROR",
              timedOut
                ? "Mail did not answer before the request deadline. A write may already have happened; inspect Mail before retrying."
                : "The macOS Mail bridge failed. Check Mail availability and Automation permission. A write may already have happened; do not automatically retry."));
            return;
          }
          let envelope: unknown;
          try { envelope = JSON.parse(stdout); } catch {
            reject(new MailError("INVALID_BRIDGE_OUTPUT", "Mail returned an invalid response. A write outcome is unknown; inspect Mail before retrying."));
            return;
          }
          if (!envelope || typeof envelope !== "object" || !("ok" in envelope)) {
            reject(new MailError("INVALID_BRIDGE_OUTPUT", "Mail returned an invalid response envelope."));
            return;
          }
          const reply = envelope as { ok: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
          if (reply.ok === true && Object.hasOwn(reply, "result")) {
            resolve(reply.result);
          } else if (reply.ok === false && typeof reply.error?.code === "string" && typeof reply.error.message === "string") {
            reject(new MailError(reply.error.code, reply.error.message));
          } else {
            reject(new MailError("INVALID_BRIDGE_OUTPUT", "Mail returned an invalid response envelope."));
          }
        });
        if (cancelled) child.kill("SIGKILL");
        if (!child.stdin) {
          child.kill("SIGKILL");
          reject(new MailError("MAIL_BRIDGE_ERROR", "The Mail bridge input pipe could not be opened."));
          return;
        }
        child.stdin.once?.("error", () => { child?.kill("SIGKILL"); });
        child.stdin.end(input);
      });
      const next = tail.then(task, task);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

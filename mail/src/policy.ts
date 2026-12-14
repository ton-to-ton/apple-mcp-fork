export interface MailPolicy {
  allowWrites: boolean;
  confirmDestructive: boolean;
}

export class MailError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "MailError";
  }
}

/** Flags are capabilities, not evidence that a person approved an operation. */
export function parsePolicy(args: readonly string[] = []): MailPolicy {
  const known = new Set(["--read-only", "--allow-writes", "--confirm-destructive"]);
  for (const arg of args) {
    if (!known.has(arg)) throw new MailError("INVALID_FLAGS", `Unknown option: ${arg}`);
  }
  const allowWrites = args.includes("--allow-writes");
  const confirmDestructive = args.includes("--confirm-destructive");
  if (allowWrites && args.includes("--read-only")) {
    throw new MailError("INVALID_FLAGS", "--read-only and --allow-writes cannot be combined.");
  }
  if (confirmDestructive && !allowWrites) {
    throw new MailError("INVALID_FLAGS", "--confirm-destructive requires --allow-writes.");
  }
  return { allowWrites, confirmDestructive };
}

export function requireWrite(policy: MailPolicy, confirm?: boolean, alwaysConfirm = false, destructive = true): void {
  if (!policy.allowWrites) throw new MailError("READ_ONLY", "This server is read-only. Restart with --allow-writes to expose write tools.");
  if ((alwaysConfirm || (destructive && policy.confirmDestructive)) && confirm !== true) {
    throw new MailError("CONFIRMATION_REQUIRED", "This operation requires confirm: true after reviewing its exact target. Client-side approval is still required by your chosen workflow.");
  }
}

export interface CalendarPolicy {
  readonly allowWrites: boolean;
  readonly confirmDestructive: boolean;
}

/** Startup policy is never taken from a tool argument. */
export function parsePolicy(args: readonly string[]): CalendarPolicy {
  const allowed = new Set(["--read-only", "--allow-writes", "--confirm-destructive"]);
  for (const arg of args) {
    if (!allowed.has(arg)) throw new Error(`Unknown argument: ${arg}`);
  }
  const allowWrites = args.includes("--allow-writes");
  if (allowWrites && args.includes("--read-only")) {
    throw new Error("--read-only and --allow-writes cannot be used together.");
  }
  const confirmDestructive = args.includes("--confirm-destructive");
  if (confirmDestructive && !allowWrites) {
    throw new Error("--confirm-destructive requires --allow-writes; the default is read-only.");
  }
  return Object.freeze({ allowWrites, confirmDestructive });
}

export const DEFAULT_POLICY: CalendarPolicy = Object.freeze({
  allowWrites: false,
  confirmDestructive: false,
});

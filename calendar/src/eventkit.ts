import { runNativeRequest } from "./native-host.js";
import { CalendarInputError } from "./dates.js";
import { DEFAULT_POLICY, type CalendarPolicy } from "./policy.js";
import { toolSchemas, type CalendarTool } from "./schemas.js";

export interface NativeRequest {
  operation: string;
  params: Record<string, unknown>;
  allowWrites: boolean;
}

export type NativeExecutor = (request: NativeRequest, options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<unknown>;
export const WRITE_TOOLS = new Set<CalendarTool>(["create_event", "update_event", "delete_event"]);

/** The same policy is enforced at registration, service dispatch, and in the native helper. */
export class CalendarService {
  readonly policy: CalendarPolicy;

  constructor(policy: CalendarPolicy = DEFAULT_POLICY, private readonly execute: NativeExecutor = runNativeRequest) {
    this.policy = Object.freeze({ ...policy });
  }

  async invoke(tool: CalendarTool, input: unknown, signal?: AbortSignal): Promise<unknown> {
    if (WRITE_TOOLS.has(tool) && !this.policy.allowWrites) {
      throw new CalendarInputError("READ_ONLY", "Writes are disabled. Restart with --allow-writes only when intended.");
    }
    const params: Record<string, unknown> = { ...toolSchemas[tool].parse(input) };
    if (tool === "update_event" && this.policy.confirmDestructive && params.confirm !== true) {
      throw new CalendarInputError("CONFIRMATION_REQUIRED", "This startup policy requires confirm: true for updates. The host must separately establish user authorization.");
    }
    // Delete confirmation is also enforced by its literal-true input schema.
    if (tool !== "delete_event") delete params.confirm;
    let operation: string = tool;
    if (tool === "list_all_events" || tool === "search_events" || tool === "list_events") {
      operation = "list_events";
      if (typeof params.calendar_id === "string") {
        params.calendar_ids = [params.calendar_id];
        delete params.calendar_id;
      }
    }
    if (typeof params.alert_minutes === "number") params.alert_minutes = [params.alert_minutes];
    return this.execute({ operation, params, allowWrites: this.policy.allowWrites }, { signal });
  }
}

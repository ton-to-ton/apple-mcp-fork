import { z } from "zod";
import { CalendarInputError, parseDateTime, validateRange, validateTiming } from "./dates.js";

const identifier = z.string().min(1).max(4096).describe("Exact local identifier returned by this server; display names are not identifiers.");
const dateTime = z.string().max(40).describe("ISO 8601 with seconds and timezone, e.g. 2026-12-15T14:30:00+09:00. Natural-language dates are not accepted.");
const timeZone = z.string().max(128).describe("IANA timezone such as Asia/Tokyo or UTC. Required for all-day events.");
const timingFields = {
  start_date: z.string().max(40).describe("Timed event: timezone-bearing ISO 8601. All-day event: YYYY-MM-DD."),
  end_date: z.string().max(40).describe("Exclusive end. Use the same date representation as start_date."),
  all_day: z.boolean().describe("True uses local YYYY-MM-DD dates; false uses timezone-bearing ISO datetimes."),
  time_zone: timeZone.optional(),
};
const alertMinutes = z.union([
  z.number().int().min(0).max(525600),
  z.array(z.number().int().min(0).max(525600)).max(20),
]).describe("Minutes before the start. Replaces alarms; [] clears them. Omit to leave existing alarms unchanged.");
const eventFields = {
  location: z.string().max(4096).optional().describe("An empty string clears the existing location."),
  description: z.string().max(32768).optional().describe("An empty string clears the existing notes."),
  alert_minutes: alertMinutes.optional(),
};
const rangeFields = {
  from_date: dateTime,
  to_date: dateTime.describe("Exclusive end of the query, no more than 366 days after from_date."),
  max_results: z.number().int().min(1).max(1000).default(200),
  include_details: z.boolean().default(false).describe("Include notes and alarms. Useful for details of a recurring occurrence returned in this range."),
};

function reportValidation(context: z.RefinementCtx, validate: () => void): void {
  try { validate(); } catch (error) {
    context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid calendar input." });
  }
}

const listAllEvents = z.object({
  ...rangeFields,
  calendar_ids: z.array(identifier).min(1).max(100).optional(),
}).strict().superRefine((input, context) => reportValidation(context, () => validateRange(input.from_date, input.to_date)));

const listEvents = z.object({ ...rangeFields, calendar_id: identifier }).strict()
  .superRefine((input, context) => reportValidation(context, () => validateRange(input.from_date, input.to_date)));

const searchEvents = z.object({
  ...rangeFields,
  query: z.string().trim().min(1).max(1024).describe("Case-insensitive title search. Results are candidates, never mutation targets selected by name."),
  calendar_ids: z.array(identifier).min(1).max(100).optional(),
}).strict().superRefine((input, context) => reportValidation(context, () => validateRange(input.from_date, input.to_date)));

const createEvent = z.object({
  calendar_id: identifier,
  summary: z.string().trim().min(1).max(1024),
  ...timingFields,
  ...eventFields,
}).strict().superRefine((input, context) => reportValidation(context, () => validateTiming(input)));

const updateEvent = z.object({
  calendar_id: identifier,
  event_id: identifier,
  new_summary: z.string().trim().min(1).max(1024).optional(),
  start_date: timingFields.start_date.optional(),
  end_date: timingFields.end_date.optional(),
  all_day: timingFields.all_day.optional(),
  time_zone: timeZone.optional(),
  ...eventFields,
  expected_last_modified: dateTime.optional().describe("Optional optimistic precondition from get_event; changed or unavailable timestamps cause a conflict."),
  confirm: z.boolean().optional().describe("Tool intent flag required in --confirm-destructive mode; it is not proof of human authorization."),
}).strict().superRefine((input, context) => reportValidation(context, () => {
  const temporal = [input.start_date, input.end_date, input.all_day, input.time_zone].some(value => value !== undefined);
  if (temporal) {
    if (input.start_date === undefined || input.end_date === undefined || input.all_day === undefined) {
      throw new CalendarInputError("INVALID_ARGUMENT", "Changing event timing requires start_date, end_date, and all_day together.");
    }
    validateTiming({ start_date: input.start_date, end_date: input.end_date, all_day: input.all_day, time_zone: input.time_zone });
  }
  if (input.expected_last_modified !== undefined) parseDateTime(input.expected_last_modified);
  if (!temporal && [input.new_summary, input.location, input.description, input.alert_minutes].every(value => value === undefined)) {
    throw new CalendarInputError("INVALID_ARGUMENT", "Supply at least one field to change.");
  }
}));

const deleteEvent = z.object({
  calendar_id: identifier,
  event_id: identifier,
  expected_last_modified: dateTime.optional(),
  confirm: z.literal(true).describe("Required deletion intent flag. The MCP host must separately establish user authorization."),
}).strict().superRefine((input, context) => reportValidation(context, () => {
  if (input.expected_last_modified !== undefined) parseDateTime(input.expected_last_modified);
}));

export const toolSchemas = {
  list_calendars: z.object({}).strict(),
  list_all_events: listAllEvents,
  list_events: listEvents,
  get_event: z.object({ calendar_id: identifier, event_id: identifier }).strict(),
  search_events: searchEvents,
  create_event: createEvent,
  update_event: updateEvent,
  delete_event: deleteEvent,
} as const;

export type CalendarTool = keyof typeof toolSchemas;

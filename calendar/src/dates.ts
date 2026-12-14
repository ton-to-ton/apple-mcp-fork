export class CalendarInputError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CalendarInputError";
  }
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

function validDate(year: number, month: number, day: number): boolean {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

export function parseLocalDate(value: string): string {
  const match = DATE.exec(value);
  if (!match || !validDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    throw new CalendarInputError("INVALID_DATE", "All-day dates must be real YYYY-MM-DD dates.");
  }
  return value;
}

/** Return the instant without discarding its offset or silently normalizing a bad date. */
export function parseDateTime(value: string): number {
  const match = DATETIME.exec(value);
  if (!match || !validDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    throw new CalendarInputError("INVALID_DATE_TIME", "Use a real ISO 8601 datetime with seconds and Z or an explicit offset, for example 2026-12-15T14:30:00+09:00.");
  }
  if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) {
    throw new CalendarInputError("INVALID_DATE_TIME", "Hours, minutes, and seconds are out of range.");
  }
  const offset = match[8];
  if (offset !== "Z") {
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0) || offset === "-00:00") {
      throw new CalendarInputError("INVALID_DATE_TIME", "Use a known UTC offset between -14:00 and +14:00; -00:00 is not an explicit timezone.");
    }
  }
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) throw new CalendarInputError("INVALID_DATE_TIME", "Invalid ISO 8601 datetime.");
  return instant;
}

export function validateTimeZone(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) {
    throw new CalendarInputError("INVALID_TIME_ZONE", "Use an IANA timezone such as Asia/Tokyo, America/New_York, or UTC.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch {
    throw new CalendarInputError("INVALID_TIME_ZONE", "Unknown IANA timezone.");
  }
  return value;
}

export interface EventTiming {
  start_date: string;
  end_date: string;
  all_day: boolean;
  time_zone?: string;
}

export function validateTiming(timing: EventTiming): void {
  if (timing.time_zone !== undefined) validateTimeZone(timing.time_zone);
  if (timing.all_day) {
    parseLocalDate(timing.start_date);
    parseLocalDate(timing.end_date);
    if (!timing.time_zone) {
      throw new CalendarInputError("INVALID_TIME_ZONE", "All-day events require an explicit IANA time_zone.");
    }
    if (timing.start_date >= timing.end_date) {
      throw new CalendarInputError("INVALID_RANGE", "The exclusive all-day end_date must be after start_date.");
    }
  } else if (parseDateTime(timing.start_date) >= parseDateTime(timing.end_date)) {
    throw new CalendarInputError("INVALID_RANGE", "end_date must be after start_date.");
  }
}

export function validateRange(from: string, to: string): void {
  const duration = parseDateTime(to) - parseDateTime(from);
  if (duration <= 0 || duration > 366 * 24 * 60 * 60 * 1000) {
    throw new CalendarInputError("INVALID_RANGE", "Query ranges must be positive and no longer than 366 days; to_date is exclusive.");
  }
}

import AppKit
import CoreFoundation
import EventKit
import Foundation

// One ordinary, user-approved app invocation handles one bounded request.
// There is no AppleScript, arbitrary command execution, or TCC-responsibility bypass.

struct ToolError: Error {
    let code: String
    let message: String
    var outcomeUnknown = false
}

func failure(_ code: String, _ message: String, outcomeUnknown: Bool = false) -> ToolError {
    ToolError(code: code, message: message, outcomeUnknown: outcomeUnknown)
}

func errorEnvelope(_ error: Error) -> [String: Any] {
    let known = error as? ToolError ?? failure("CALENDAR_ERROR", error.localizedDescription)
    return ["ok": false, "error": ["code": known.code, "message": known.message, "outcomeUnknown": known.outcomeUnknown]]
}

func nullable(_ value: String?) -> Any {
    if let value = value { return value }
    return NSNull()
}

func requireKeys(_ object: [String: Any], allowed: Set<String>) throws {
    if !Set(object.keys).isSubset(of: allowed) {
        throw failure("INVALID_ARGUMENT", "Unexpected input fields. Use exact IDs and the documented v2 schema.")
    }
}

func string(_ object: [String: Any], _ key: String, max: Int = 4096, allowEmpty: Bool = false) throws -> String {
    guard let result = object[key] as? String, result.count <= max,
          !result.contains("\0"), allowEmpty || !result.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw failure("INVALID_ARGUMENT", "Missing or invalid string field: \(key).")
    }
    return result
}

func optionalString(_ object: [String: Any], _ key: String, max: Int = 4096, allowEmpty: Bool = false) throws -> String? {
    if object[key] == nil { return nil }
    return try string(object, key, max: max, allowEmpty: allowEmpty)
}

func boolean(_ object: [String: Any], _ key: String, default defaultValue: Bool? = nil) throws -> Bool {
    guard let value = object[key] else {
        if let fallback = defaultValue { return fallback }
        throw failure("INVALID_ARGUMENT", "Missing Boolean field: \(key).")
    }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
        throw failure("INVALID_ARGUMENT", "Invalid Boolean field: \(key).")
    }
    return number.boolValue
}

func integer(_ object: [String: Any], _ key: String, default defaultValue: Int, min: Int, max: Int) throws -> Int {
    guard let value = object[key] else { return defaultValue }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue.rounded() == number.doubleValue,
          number.doubleValue >= Double(min), number.doubleValue <= Double(max) else {
        throw failure("INVALID_ARGUMENT", "Out-of-range integer field: \(key).")
    }
    return number.intValue
}

func matchingGroups(_ pattern: String, _ value: String) -> [String]? {
    guard let regex = try? NSRegularExpression(pattern: pattern),
          let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)),
          match.range.length == value.utf16.count else { return nil }
    return (0..<match.numberOfRanges).map { index in
        guard let range = Range(match.range(at: index), in: value) else { return "" }
        return String(value[range])
    }
}

func validCivilDate(_ year: Int, _ month: Int, _ day: Int) -> Bool {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
    let days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    return (1...9999).contains(year) && (1...12).contains(month) && day >= 1 && day <= days[month - 1]
}

struct Instant {
    let date: Date
    let offset: Int
}

func parseInstant(_ value: String) throws -> Instant {
    let pattern = #"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$"#
    guard let parts = matchingGroups(pattern, value),
          let year = Int(parts[1]), let month = Int(parts[2]), let day = Int(parts[3]),
          let hour = Int(parts[4]), let minute = Int(parts[5]), let second = Int(parts[6]),
          validCivilDate(year, month, day), hour <= 23, minute <= 59, second <= 59 else {
        throw failure("INVALID_DATE_TIME", "Use a real ISO 8601 datetime with seconds and an explicit UTC offset or Z.")
    }
    var offset = 0
    if parts[8] != "Z" {
        guard let hours = Int(parts[10]), let minutes = Int(parts[11]),
              hours <= 14, minutes <= 59, hours != 14 || minutes == 0,
              parts[8] != "-00:00" else {
            throw failure("INVALID_DATE_TIME", "Invalid or unknown UTC offset.")
        }
        offset = (hours * 3600 + minutes * 60) * (parts[9] == "-" ? -1 : 1)
    }
    var calendar = Calendar(identifier: .gregorian)
    calendar.locale = Locale(identifier: "en_US_POSIX")
    calendar.timeZone = TimeZone(secondsFromGMT: offset)!
    var components = DateComponents()
    components.year = year; components.month = month; components.day = day
    components.hour = hour; components.minute = minute; components.second = second
    if !parts[7].isEmpty {
        components.nanosecond = Int(parts[7].padding(toLength: 3, withPad: "0", startingAt: 0))! * 1_000_000
    }
    guard let date = calendar.date(from: components) else { throw failure("INVALID_DATE_TIME", "Invalid datetime.") }
    return Instant(date: date, offset: offset)
}

func parseTimeZone(_ value: String) throws -> TimeZone {
    guard matchingGroups(#"^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*$"#, value) != nil,
          let zone = TimeZone(identifier: value) else {
        throw failure("INVALID_TIME_ZONE", "Use a known IANA timezone, such as Asia/Tokyo or UTC.")
    }
    return zone
}

func parseDay(_ value: String, zone: TimeZone) throws -> Date {
    guard let parts = matchingGroups(#"^(\d{4})-(\d{2})-(\d{2})$"#, value),
          let year = Int(parts[1]), let month = Int(parts[2]), let day = Int(parts[3]),
          validCivilDate(year, month, day) else {
        throw failure("INVALID_DATE", "All-day dates must be real YYYY-MM-DD dates.")
    }
    var calendar = Calendar(identifier: .gregorian)
    calendar.locale = Locale(identifier: "en_US_POSIX")
    calendar.timeZone = zone
    let components = DateComponents(year: year, month: month, day: day, hour: 0, minute: 0, second: 0)
    guard let date = calendar.date(from: components) else { throw failure("INVALID_DATE", "Date is not representable in this timezone.") }
    let actual = calendar.dateComponents([.year, .month, .day, .hour], from: date)
    guard actual.year == year, actual.month == month, actual.day == day, actual.hour == 0 else {
        throw failure("INVALID_DATE", "This date has no local midnight in the requested timezone; select a representable all-day range.")
    }
    return date
}

func iso(_ date: Date, zone: TimeZone = TimeZone(secondsFromGMT: 0)!) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = zone
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
}

func dayString(_ date: Date, zone: TimeZone) -> String {
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = zone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
}

struct Timing {
    let start: Date
    let end: Date
    let allDay: Bool
    let zone: TimeZone
}

func parseTiming(_ params: [String: Any]) throws -> Timing {
    let startValue = try string(params, "start_date", max: 40)
    let endValue = try string(params, "end_date", max: 40)
    let allDay = try boolean(params, "all_day")
    let zoneValue = try optionalString(params, "time_zone", max: 128)
    let start: Date
    let end: Date
    let zone: TimeZone
    if allDay {
        guard let value = zoneValue else { throw failure("INVALID_TIME_ZONE", "All-day events require an explicit IANA time_zone.") }
        zone = try parseTimeZone(value)
        start = try parseDay(startValue, zone: zone)
        end = try parseDay(endValue, zone: zone)
    } else {
        let parsedStart = try parseInstant(startValue)
        start = parsedStart.date
        end = try parseInstant(endValue).date
        zone = try zoneValue.map(parseTimeZone) ?? TimeZone(secondsFromGMT: parsedStart.offset)!
    }
    guard start < end else { throw failure("INVALID_RANGE", "The exclusive end_date must be after start_date.") }
    return Timing(start: start, end: end, allDay: allDay, zone: zone)
}

struct RequestContext {
    let requestURL: URL
    let deadline: Date

    func checkActive() throws {
        guard FileManager.default.fileExists(atPath: requestURL.path) else {
            throw failure("REQUEST_CANCELLED", "The MCP caller cancelled this request; no new operation will start.")
        }
        guard Date() < deadline else { throw failure("REQUEST_EXPIRED", "The request deadline elapsed; no new operation will start.") }
    }
}

struct NativeRequest {
    let operation: String
    let params: [String: Any]
    let allowWrites: Bool
    let context: RequestContext
}

let writeOperations: Set<String> = ["create_event", "update_event", "delete_event"]
let allowedOperations: Set<String> = ["list_calendars", "list_events", "get_event", "create_event", "update_event", "delete_event"]

func readRequest(_ url: URL) throws -> NativeRequest {
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard attributes[.type] as? FileAttributeType == .typeRegular,
          let size = attributes[.size] as? NSNumber, size.intValue > 0, size.intValue <= 256 * 1024 else {
        throw failure("INVALID_REQUEST", "Request must be a small regular JSON file.")
    }
    let data = try Data(contentsOf: url)
    guard data.count <= 256 * 1024,
          let body = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw failure("INVALID_REQUEST", "Invalid request JSON.")
    }
    try requireKeys(body, allowed: ["operation", "params", "allowWrites", "expiresAt"])
    let operation = try string(body, "operation", max: 64)
    guard allowedOperations.contains(operation), let params = body["params"] as? [String: Any] else {
        throw failure("INVALID_REQUEST", "Unsupported operation or invalid parameters.")
    }
    let allowWrites = try boolean(body, "allowWrites")
    if writeOperations.contains(operation) && !allowWrites {
        throw failure("READ_ONLY", "Native writes are disabled for this server invocation.")
    }
    let deadline = try parseInstant(string(body, "expiresAt", max: 40)).date
    guard deadline.timeIntervalSinceNow <= 121 else { throw failure("INVALID_REQUEST", "Request deadline exceeds the supported timeout.") }
    let context = RequestContext(requestURL: url, deadline: deadline)
    try context.checkActive()
    return NativeRequest(operation: operation, params: params, allowWrites: allowWrites, context: context)
}

final class PermissionReply: @unchecked Sendable {
    private let lock = NSLock()
    private var value: (Bool, String?)?
    func complete(_ granted: Bool, _ error: Error?) {
        lock.lock(); defer { lock.unlock() }
        value = (granted, error?.localizedDescription)
    }
    func result() -> (Bool, String?)? {
        lock.lock(); defer { lock.unlock() }
        return value
    }
}

func ensurePermission(_ store: EKEventStore, context: RequestContext) throws {
    try context.checkActive()
    let status = EKEventStore.authorizationStatus(for: .event)
    if #available(macOS 14.0, *) {
        if status == .fullAccess { return }
    } else if status == .authorized { return }
    if status == .denied || status == .restricted {
        throw failure("PERMISSION_DENIED", "Allow Apple MCP Calendar Helper in System Settings > Privacy & Security > Calendars. No Calendar data was accessed.")
    }
    let reply = PermissionReply()
    if #available(macOS 14.0, *) {
        store.requestFullAccessToEvents { granted, error in reply.complete(granted, error) }
    } else {
        store.requestAccess(to: .event) { granted, error in reply.complete(granted, error) }
    }
    while reply.result() == nil {
        try context.checkActive()
        // Keep the app's main runloop alive while the ordinary macOS consent UI is open.
        if !RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05)) {
            Thread.sleep(forTimeInterval: 0.01)
        }
    }
    try context.checkActive()
    guard reply.result()?.0 == true else {
        throw failure("PERMISSION_DENIED", "Calendar access was not granted. Check Apple MCP Calendar Helper under System Settings > Privacy & Security > Calendars.")
    }
    store.reset()
}

func calendarSnapshot(_ calendar: EKCalendar) -> [String: Any] {
    [
        "calendar_id": calendar.calendarIdentifier,
        "name": calendar.title,
        "source_id": nullable(calendar.source?.sourceIdentifier),
        "source_name": nullable(calendar.source?.title),
        "allows_content_modifications": calendar.allowsContentModifications,
        "is_subscribed": calendar.isSubscribed,
        "type": calendar.type.rawValue,
    ]
}

func isRecurring(_ event: EKEvent) -> Bool { event.hasRecurrenceRules || event.isDetached }

func eventSnapshot(_ event: EKEvent, details: Bool = true) throws -> [String: Any] {
    guard let identifier = event.eventIdentifier, !identifier.isEmpty,
          let calendar = event.calendar, let start = event.startDate, let end = event.endDate else {
        throw failure("INVALID_EVENT", "EventKit returned an incomplete event; refresh the calendar and try a fresh read.")
    }
    let zone = event.timeZone ?? TimeZone.current
    var result: [String: Any] = [
        "event_id": identifier,
        "calendar_id": calendar.calendarIdentifier,
        "calendar_name": calendar.title,
        "source_id": nullable(calendar.source?.sourceIdentifier),
        "source_name": nullable(calendar.source?.title),
        "summary": event.title ?? "",
        "start_date": event.isAllDay ? dayString(start, zone: zone) : iso(start, zone: zone),
        "end_date": event.isAllDay ? dayString(end, zone: zone) : iso(end, zone: zone),
        "start_instant": iso(start),
        "end_instant": iso(end),
        "all_day": event.isAllDay,
        "time_zone": zone.identifier,
        "is_recurring": isRecurring(event),
        "is_detached": event.isDetached,
        "occurrence_date": nullable(event.occurrenceDate.map { iso($0) }),
        "last_modified": nullable(event.lastModifiedDate.map { iso($0) }),
        "allows_content_modifications": calendar.allowsContentModifications,
    ]
    if details {
        let notes = event.notes
        result["description"] = nullable(notes.map { String($0.prefix(32768)) })
        result["description_truncated"] = (notes?.count ?? 0) > 32768
        result["location"] = nullable(event.location)
        result["url"] = nullable(event.url?.absoluteString)
        result["alerts"] = (event.alarms ?? []).map { alarm -> [String: Any] in
            if let absolute = alarm.absoluteDate { return ["absolute_date": iso(absolute)] }
            return ["minutes_before": -alarm.relativeOffset / 60]
        }
    }
    return result
}

func exactCalendar(_ store: EKEventStore, identifier: String, writable: Bool) throws -> EKCalendar {
    guard let calendar = store.calendars(for: .event).first(where: { $0.calendarIdentifier == identifier }) else {
        throw failure("CALENDAR_NOT_FOUND", "Calendar ID no longer resolves. List calendars again; names are not used as a fallback.")
    }
    if writable && !calendar.allowsContentModifications {
        throw failure("CALENDAR_READ_ONLY", "This calendar does not allow modifications.")
    }
    return calendar
}

func exactEvent(_ store: EKEventStore, params: [String: Any], writable: Bool) throws -> EKEvent {
    let calendarID = try string(params, "calendar_id")
    _ = try exactCalendar(store, identifier: calendarID, writable: writable)
    let eventID = try string(params, "event_id")
    guard let event = store.event(withIdentifier: eventID) else {
        throw failure("EVENT_NOT_FOUND", "Event ID no longer resolves. Read the calendar again; titles are not used as a fallback.")
    }
    guard event.calendar?.calendarIdentifier == calendarID else {
        throw failure("EVENT_CALENDAR_MISMATCH", "The event is not in the specified calendar. Refresh its IDs before continuing.")
    }
    if isRecurring(event) {
        if writable {
            throw failure("RECURRING_WRITE_UNSUPPORTED", "Recurring and detached-event writes are disabled in v2. Use Calendar.app to choose this occurrence or the series; no change was made.")
        }
        throw failure("RECURRING_ID_LOOKUP_UNSUPPORTED", "An ID alone can identify a different recurrence. Use list_events with a bounded date range and include_details: true.")
    }
    if let expected = try optionalString(params, "expected_last_modified", max: 40) {
        let instant = try parseInstant(expected).date
        guard let actual = event.lastModifiedDate, abs(actual.timeIntervalSince(instant)) < 0.001 else {
            throw failure("CONFLICT", "The event changed or its modification timestamp is unavailable. Read it again before changing it.")
        }
    }
    return event
}

func alarms(_ params: [String: Any]) throws -> [EKAlarm]? {
    guard let value = params["alert_minutes"] else { return nil }
    guard let values = value as? [Any], values.count <= 20 else {
        throw failure("INVALID_ARGUMENT", "alert_minutes must contain at most 20 whole-minute values.")
    }
    return try values.map { value in
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue.rounded() == number.doubleValue,
              number.doubleValue >= 0, number.doubleValue <= 525600 else {
            throw failure("INVALID_ARGUMENT", "Alarm minutes must be whole numbers from 0 to 525600.")
        }
        return EKAlarm(relativeOffset: -number.doubleValue * 60)
    }
}

func applyTiming(_ timing: Timing, to event: EKEvent) {
    event.timeZone = timing.zone
    event.isAllDay = timing.allDay
    event.startDate = timing.start
    event.endDate = timing.end
}

func saveAndReadBack(_ event: EKEvent, store: EKEventStore, context: RequestContext, operation: String) throws -> [String: Any] {
    try context.checkActive()
    do { try store.save(event, span: .thisEvent, commit: true) }
    catch {
        throw failure("SAVE_FAILED", "EventKit reported an error during save. Read the calendar before any retry. \(error.localizedDescription)", outcomeUnknown: true)
    }
    do {
        try context.checkActive()
        guard let identifier = event.eventIdentifier else { throw failure("READBACK_FAILED", "No saved event identifier was returned.") }
        store.reset()
        guard let saved = store.event(withIdentifier: identifier) else { throw failure("READBACK_FAILED", "The saved event could not be read back.") }
        let result = try eventSnapshot(saved)
        try context.checkActive()
        return ["operation": operation, "event": result]
    } catch {
        throw failure("OUTCOME_UNKNOWN", "A save completed but its final snapshot could not be confirmed. Read existing events before any retry. \(error.localizedDescription)", outcomeUnknown: true)
    }
}

func runOperation(_ request: NativeRequest, store: EKEventStore) throws -> [String: Any] {
    let params = request.params
    let context = request.context
    try context.checkActive()
    if writeOperations.contains(request.operation) && !request.allowWrites { throw failure("READ_ONLY", "Native writes are disabled.") }
    switch request.operation {
    case "list_calendars":
        try requireKeys(params, allowed: [])
        let values = store.calendars(for: .event).sorted { $0.calendarIdentifier < $1.calendarIdentifier }.map(calendarSnapshot)
        try context.checkActive()
        return ["calendars": values]

    case "list_events":
        try requireKeys(params, allowed: ["from_date", "to_date", "calendar_ids", "query", "max_results", "include_details"])
        let from = try parseInstant(string(params, "from_date", max: 40)).date
        let to = try parseInstant(string(params, "to_date", max: 40)).date
        guard from < to, to.timeIntervalSince(from) <= 366 * 86400 else {
            throw failure("INVALID_RANGE", "Queries must cover a positive range no longer than 366 days; to_date is exclusive.")
        }
        let limit = try integer(params, "max_results", default: 200, min: 1, max: 1000)
        let details = try boolean(params, "include_details", default: false)
        let query = try optionalString(params, "query", max: 1024)
        var calendars: [EKCalendar]? = nil
        if let value = params["calendar_ids"] {
            guard let identifiers = value as? [String], !identifiers.isEmpty, identifiers.count <= 100 else {
                throw failure("INVALID_ARGUMENT", "calendar_ids must contain between 1 and 100 exact calendar IDs.")
            }
            calendars = try identifiers.map { try exactCalendar(store, identifier: $0, writable: false) }
        }
        let predicate = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
        let found = try store.events(matching: predicate).filter { event in
            guard let start = event.startDate, let end = event.endDate else {
                throw failure("INVALID_EVENT", "EventKit returned an event without complete dates; refresh the calendar before using these results.")
            }
            // Enforce the advertised half-open range regardless of provider predicate behavior.
            let overlaps = start == end ? (start >= from && start < to) : (start < to && end > from)
            guard overlaps else { return false }
            guard let query = query else { return true }
            return (event.title ?? "").localizedCaseInsensitiveContains(query)
        }.sorted { left, right in
            let leftStart = left.startDate ?? Date.distantPast
            let rightStart = right.startDate ?? Date.distantPast
            if leftStart != rightStart { return leftStart < rightStart }
            let leftCalendar = left.calendar?.calendarIdentifier ?? ""
            let rightCalendar = right.calendar?.calendarIdentifier ?? ""
            if leftCalendar != rightCalendar {
                return leftCalendar < rightCalendar
            }
            return (left.eventIdentifier ?? "") < (right.eventIdentifier ?? "")
        }
        try context.checkActive()
        // No name/time-based deduplication: distinct records and occurrences remain visible.
        let snapshots = try found.prefix(limit).map { try eventSnapshot($0, details: details) }
        try context.checkActive()
        return ["events": snapshots, "total_matching": found.count, "returned_count": snapshots.count,
                "truncated": found.count > limit, "from_date": iso(from), "to_date": iso(to)]

    case "get_event":
        try requireKeys(params, allowed: ["calendar_id", "event_id"])
        let event = try exactEvent(store, params: params, writable: false)
        let snapshot = try eventSnapshot(event)
        try context.checkActive()
        return ["event": snapshot]

    case "create_event":
        try requireKeys(params, allowed: ["calendar_id", "summary", "start_date", "end_date", "all_day", "time_zone", "location", "description", "alert_minutes"])
        let calendar = try exactCalendar(store, identifier: string(params, "calendar_id"), writable: true)
        let title = try string(params, "summary", max: 1024)
        let timing = try parseTiming(params)
        let location = try optionalString(params, "location", max: 4096, allowEmpty: true)
        let notes = try optionalString(params, "description", max: 32768, allowEmpty: true)
        let newAlarms = try alarms(params)
        let event = EKEvent(eventStore: store)
        event.calendar = calendar; event.title = title
        event.location = location; event.notes = notes
        applyTiming(timing, to: event)
        if let newAlarms = newAlarms { event.alarms = newAlarms }
        return try saveAndReadBack(event, store: store, context: context, operation: "created")

    case "update_event":
        try requireKeys(params, allowed: ["calendar_id", "event_id", "new_summary", "start_date", "end_date", "all_day", "time_zone", "location", "description", "alert_minutes", "expected_last_modified"])
        let event = try exactEvent(store, params: params, writable: true)
        let title = try optionalString(params, "new_summary", max: 1024)
        let location = try optionalString(params, "location", max: 4096, allowEmpty: true)
        let notes = try optionalString(params, "description", max: 32768, allowEmpty: true)
        let newAlarms = try alarms(params)
        let hasTiming = ["start_date", "end_date", "all_day", "time_zone"].contains { params[$0] != nil }
        let timing = try hasTiming ? parseTiming(params) : nil
        guard title != nil || location != nil || notes != nil || newAlarms != nil || timing != nil else {
            throw failure("INVALID_ARGUMENT", "Supply at least one field to change.")
        }
        // Parse and validate every change before changing the in-memory EventKit object.
        if let title = title { event.title = title }
        if let location = location { event.location = location.isEmpty ? nil : location }
        if let notes = notes { event.notes = notes.isEmpty ? nil : notes }
        if let newAlarms = newAlarms { event.alarms = newAlarms }
        if let timing = timing { applyTiming(timing, to: event) }
        return try saveAndReadBack(event, store: store, context: context, operation: "updated")

    case "delete_event":
        try requireKeys(params, allowed: ["calendar_id", "event_id", "expected_last_modified", "confirm"])
        guard try boolean(params, "confirm") else { throw failure("CONFIRMATION_REQUIRED", "Deletion requires confirm: true; user authorization must come from the MCP host.") }
        let event = try exactEvent(store, params: params, writable: true)
        let before = try eventSnapshot(event)
        let identifier = try string(params, "event_id")
        try context.checkActive()
        do { try store.remove(event, span: .thisEvent, commit: true) }
        catch {
            throw failure("DELETE_FAILED", "EventKit reported an error during deletion. Read the calendar before any retry. \(error.localizedDescription)", outcomeUnknown: true)
        }
        do {
            try context.checkActive()
            store.reset()
            guard store.event(withIdentifier: identifier) == nil else { throw failure("DELETE_NOT_CONFIRMED", "The event is still visible after deletion.") }
            try context.checkActive()
            return ["deleted": true, "event": before]
        } catch {
            throw failure("OUTCOME_UNKNOWN", "Deletion completed but could not be confirmed. Read the calendar before any retry.", outcomeUnknown: true)
        }

    default:
        throw failure("INVALID_REQUEST", "Unsupported operation.")
    }
}

func writeResponse(_ response: [String: Any], url: URL, mayHaveWritten: Bool) throws {
    var data: Data
    do { data = try JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]) }
    catch { data = try JSONSerialization.data(withJSONObject: errorEnvelope(failure("INVALID_RESULT", "Calendar result could not be encoded.", outcomeUnknown: mayHaveWritten))) }
    if data.count > 16 * 1024 * 1024 {
        data = try JSONSerialization.data(withJSONObject: errorEnvelope(failure("RESULT_TOO_LARGE", "Reduce max_results or omit include_details, then read again.", outcomeUnknown: mayHaveWritten)))
    }
    try data.write(to: url, options: .atomic)
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

func transportPaths(_ args: [String]) throws -> (URL, URL) {
    guard args.count == 5, args[1] == "--request", args[3] == "--response",
          args[2].hasPrefix("/"), args[4].hasPrefix("/") else {
        throw failure("INVALID_REQUEST", "Use --request <absolute request.json> --response <absolute response.json>.")
    }
    let request = URL(fileURLWithPath: args[2]).standardizedFileURL
    let response = URL(fileURLWithPath: args[4]).standardizedFileURL
    guard request.lastPathComponent == "request.json", response.lastPathComponent == "response.json",
          request.deletingLastPathComponent() == response.deletingLastPathComponent() else {
        throw failure("INVALID_REQUEST", "Request and response must be sibling private transport files.")
    }
    return (request, response)
}

func nativeValidationChecks() throws -> [String: Bool] {
    let japan = try parseInstant("2026-12-15T14:30:00+09:00")
    let utc = try parseInstant("2026-12-15T05:30:00Z")
    guard japan.date == utc.date, japan.offset == 9 * 3600 else {
        throw failure("SELF_CHECK_FAILED", "Native ISO offset validation failed.")
    }
    for invalid in ["2026-02-30T12:00:00Z", "2026-12-15T14:30:00", "2026-12-15T24:00:00Z", "2026-12-15T14:30:00-00:00"] {
        if (try? parseInstant(invalid)) != nil { throw failure("SELF_CHECK_FAILED", "Native invalid-date rejection failed.") }
    }
    let allDay = try parseTiming(["start_date": "2026-12-15", "end_date": "2026-12-16", "all_day": true, "time_zone": "Asia/Tokyo"])
    guard dayString(allDay.start, zone: allDay.zone) == "2026-12-15",
          dayString(allDay.end, zone: allDay.zone) == "2026-12-16",
          allDay.end.timeIntervalSince(allDay.start) == 86400 else {
        throw failure("SELF_CHECK_FAILED", "Native all-day date validation failed.")
    }
    if (try? parseTiming(["start_date": "2026-12-15", "end_date": "2026-12-15", "all_day": true, "time_zone": "Asia/Tokyo"])) != nil {
        throw failure("SELF_CHECK_FAILED", "Native exclusive-end validation failed.")
    }
    if (try? parseTiming(["start_date": "2026-12-15", "end_date": "2026-12-16", "all_day": true])) != nil {
        throw failure("SELF_CHECK_FAILED", "Native all-day timezone requirement failed.")
    }
    return ["offsetInstant": true, "invalidDates": true, "allDayDates": true, "exclusiveEnd": true, "allDayTimeZone": true]
}

// Diagnostics deliberately initialize no EKEventStore and request no protected data.
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--diagnose" {
    #if arch(arm64)
    let architecture = "arm64"
    #elseif arch(x86_64)
    let architecture = "x86_64"
    #else
    let architecture = "unknown"
    #endif
    let bundle = Bundle.main
    var diagnostic: [String: Any] = [
        "bundleIdentifier": nullable(bundle.bundleIdentifier),
        "version": nullable(bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String),
        "usageDescriptions": [
            "NSCalendarsUsageDescription": nullable(bundle.object(forInfoDictionaryKey: "NSCalendarsUsageDescription") as? String),
            "NSCalendarsFullAccessUsageDescription": nullable(bundle.object(forInfoDictionaryKey: "NSCalendarsFullAccessUsageDescription") as? String),
        ],
        "runtime": ProcessInfo.processInfo.operatingSystemVersionString,
        "architecture": architecture,
        "calendarDataAccessed": false,
    ]
    do { diagnostic["validationChecks"] = try nativeValidationChecks() }
    catch {
        diagnostic["validationError"] = errorEnvelope(error)["error"]
        if let data = try? JSONSerialization.data(withJSONObject: diagnostic, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data([10]))
        }
        exit(1)
    }
    if let data = try? JSONSerialization.data(withJSONObject: diagnostic, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
        exit(0)
    }
    exit(2)
}

var transportResponse: URL?
do {
    let (requestURL, responseURL) = try transportPaths(CommandLine.arguments)
    transportResponse = responseURL
    let request = try readRequest(requestURL)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    DispatchQueue.main.async {
        let response: [String: Any]
        do {
            try request.context.checkActive()
            let store = EKEventStore()
            try ensurePermission(store, context: request.context)
            response = ["ok": true, "data": try runOperation(request, store: store)]
        } catch { response = errorEnvelope(error) }
        do {
            try writeResponse(response, url: responseURL, mayHaveWritten: writeOperations.contains(request.operation))
            exit(0)
        } catch {
            // A cancelled caller removed the private directory. Never log record data.
            exit(2)
        }
    }
    app.run()
} catch {
    if let url = transportResponse {
        try? writeResponse(errorEnvelope(error), url: url, mayHaveWritten: false)
    }
    exit(2)
}

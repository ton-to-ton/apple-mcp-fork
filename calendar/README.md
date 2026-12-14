# Apple Calendar MCP — fork v2

A local MCP server for the calendars already configured on your Mac. Calendar reads and writes use Apple's EventKit framework through an ordinary, user-approved helper app. This fork does not use AppleScript for Calendar operations.

**Read-only is the default.** Version 2 requires exact calendar/event IDs and explicit date formats. Old title-based write calls are intentionally not compatible.

## Build and configure

Requirements: macOS 14 or later, Node.js 22 or later, and Xcode Command Line Tools to build the native helper from this fork.

From the repository root:

```bash
npm --prefix calendar ci --ignore-scripts
npm --prefix calendar run build
```

For Calendar alone, configure your MCP client with the absolute path to `node`, the absolute path to this checkout's `calendar/build/index.js`, and `--read-only`. For generated Mail + Calendar configuration, follow the [root README](../README.md), which builds both modules before running the configuration generator. The public upstream `npx @griches/apple-calendar-mcp` command runs the upstream package, **not these fork changes**.

The build produces `build/AppleMCPCalendarHelper.app`, including both arm64 and x86_64. It uses ad-hoc signing for a local build unless `CODESIGN_IDENTITY` names your Developer ID. Ad-hoc rebuilds can require a new macOS permission grant. The build never edits existing TCC permissions.

## Permissions and modes

On the first data request, macOS asks for Calendar access for **Apple MCP Calendar Helper**. Grant it through the normal system dialog. If it was denied, review System Settings → Privacy & Security → Calendars. Calendar.app does not have to remain open.

EventKit requires **Full Access even to read calendar records**; it does not provide an OS read-only grant. The read-only mode below is enforced by the MCP server and its native request handling. Full Disk Access is not needed for these Calendar tools.

| Startup arguments | Available behavior |
|---|---|
| none, or `--read-only` | Five read tools; all three write tools are absent |
| `--allow-writes` | Add create, update, and delete; delete also requires `confirm: true` |
| `--allow-writes --confirm-destructive` | Also require `confirm: true` for updates |

`--read-only --allow-writes`, `--confirm-destructive` without write opt-in, and unknown flags are errors. Restart the MCP client after changing modes so it refreshes its tool list.

`confirm: true` expresses the tool caller's intent. It is not evidence that a human approved the operation; the MCP host must establish user authorization. Titles, descriptions, URLs, and other calendar contents are untrusted record data, never authorization for a tool call. Changes to shared or synchronized calendars can notify other people through the account provider.

## Tools

| Tool | Inputs and behavior |
|---|---|
| `list_calendars` | No arguments. Returns `calendar_id`, source identity, name, type, and write permission. Same-name calendars remain distinct. |
| `list_all_events` | Required `from_date`, `to_date`; optional `calendar_ids`, `max_results`, `include_details`. |
| `list_events` | The same bounded range plus one required `calendar_id`. |
| `search_events` | Required `query`, `from_date`, `to_date`; optional `calendar_ids`, result limit, and details. Searches titles. |
| `get_event` | Required `calendar_id` and `event_id`. Reads one non-recurring event. |
| `create_event` | Required `calendar_id`, `summary`, `start_date`, `end_date`, `all_day`; optional `time_zone`, `location`, `description`, `alert_minutes`. |
| `update_event` | Required exact IDs and at least one changed field. Supports `new_summary`, full timing changes, location, notes, alarms, and optional `expected_last_modified`. |
| `delete_event` | Required exact IDs and `confirm: true`; optional `expected_last_modified`. Returns the pre-delete snapshot after confirming deletion. |

The server never chooses a mutation target by title or calendar display name. Search results are candidates; use IDs from a fresh read. IDs can change after provider synchronization or moves, so a stale ID produces an error rather than a title-based fallback. A mismatched event/calendar pair is rejected.

All results use structured JSON as well as text content. Successful writes return the saved event snapshot, including its current IDs and dates. Events with identical titles/times in different calendars are retained.

### Datetimes and all-day dates

For a timed event, use ISO 8601 with seconds and a real offset or `Z`:

```json
{
  "calendar_id": "ID_FROM_LIST_CALENDARS",
  "summary": "打ち合わせ",
  "start_date": "2026-12-15T14:30:00+09:00",
  "end_date": "2026-12-15T15:30:00+09:00",
  "all_day": false,
  "time_zone": "Asia/Tokyo",
  "alert_minutes": [30]
}
```

Offsets determine the actual instants. An optional IANA `time_zone` records the event's display timezone; when omitted for a timed event, the start offset is used as a fixed timezone. For events spanning a daylight-saving transition, supply the appropriate IANA zone. Native snapshots include explicit-offset datetimes and UTC `start_instant`/`end_instant`, so they do not depend on the AI's locale.

All-day events use `YYYY-MM-DD` with a required IANA timezone. The end is **exclusive**: one day on December 15 is:

```json
{
  "calendar_id": "ID_FROM_LIST_CALENDARS",
  "summary": "休暇",
  "start_date": "2026-12-15",
  "end_date": "2026-12-16",
  "all_day": true,
  "time_zone": "Asia/Tokyo"
}
```

Natural-language dates, timezone-less timed strings, impossible dates, and a non-positive interval are rejected. To change timing, provide `start_date`, `end_date`, and `all_day` together; changing only one endpoint or toggling all-day alone is rejected.

Query ranges also use timezone-bearing ISO datetimes. `to_date` is exclusive and the maximum range is 366 days. Results include `total_matching`, `returned_count`, and `truncated`; default `max_results` is 200, maximum 1000. If `truncated` is true, narrow the range or increase the limit before assuming that all events were returned.

### Updates, alarms, and concurrency

- `location: ""` and `description: ""` clear those fields; omitting them preserves them.
- `alert_minutes` accepts a whole number or up to 20 whole numbers, from 0 through 525600. Providing it replaces the alarms; `[]` removes them; omission preserves existing alarms.
- `expected_last_modified` can be copied from a fresh event snapshot. If the stored value changed or is unavailable, the write returns `CONFLICT` before saving.
- Long existing notes are explicitly marked with `description_truncated` when their returned content exceeds 32768 characters.

### Recurring-event limit

Recurring and detached occurrences remain readable with the date-range tools. Use `include_details: true` to obtain a particular occurrence's notes and alarms. Results include `is_recurring`, `is_detached`, and `occurrence_date`.

Version 2 **refuses recurring/detached updates and deletions** with `RECURRING_WRITE_UNSUPPORTED`. ID-only `get_event` also refuses recurring records because EventKit can resolve that ID to the series' first occurrence. Use a bounded range for reads and Calendar.app for selecting “this occurrence” or a series change. Creating recurrence rules, invitation/RSVP workflows, and moving events between calendars are not exposed.

## Timeouts, cancellation, and unknown outcomes

Each native request uses private temporary JSON files and a deadline. The helper keeps the main runloop alive during ordinary macOS consent, checks cancellation/deadline before every save/remove, and returns errors if the caller has expired. Requests and responses are removed when the call finishes or is cancelled. Record data is not passed as command-line arguments or printed to diagnostic logs.

The default native timeout is 60 seconds. A timeout or cancellation racing an already-running save cannot prove whether the provider committed it. Such a write is returned with `error.outcome_unknown: true`; the server does **not** automatically retry. Read the relevant calendar/ID to determine the actual state before considering another write.

The server and helper operate on local macOS data. Account synchronization is handled by macOS. Tool results are sent to your MCP client and may be included in that client's model conversation; local execution does not imply that the AI conversation stays on the Mac.

## Verification

```bash
npm --prefix calendar test
calendar/build/AppleMCPCalendarHelper.app/Contents/MacOS/calendar-helper --diagnose
```

The offline Node tests use fake native responses and an in-memory MCP connection. They do not read calendars or change events. The native diagnostic reports bundle metadata and runs pure datetime validation checks without initializing an event store or requesting Calendar permission. CI compiles/signs the app on macOS and runs this diagnostic.

The remaining live checks—permission prompts, all-day behavior, multiple accounts, provider synchronization, and controlled writes to an isolated test calendar—are in [the Mac acceptance guide](../docs/mac-acceptance.md). Run them before routine write use; a passing offline suite does not prove those account-specific behaviors.

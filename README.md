# Apple Mail and Calendar MCP — ton-to-ton fork

This fork of [griches/apple-mcp](https://github.com/griches/apple-mcp) focuses on Apple Mail and Calendar. Both servers are **read-only by default**. Writes require an explicit startup option and the checks described below.

This is a source-built fork. The `@griches/...` packages on npm run upstream code, not these changes. The two fork packages are private to prevent accidental publication under upstream names.

## Requirements

- macOS 14 or later, Node.js 22 or later, and Xcode Command Line Tools.
- Apple Mail accounts and Calendar calendars configured on the Mac.
- Normal macOS Automation permission for Mail and Calendar permission for the bundled native helper.

The other five upstream modules remain in this repository for reference. They are outside this fork's current repair scope and are not enabled by the generated configuration.

## Build and configure

```sh
git clone https://github.com/ton-to-ton/apple-mcp-fork.git
cd apple-mcp-fork
npm --prefix mail ci --ignore-scripts
npm --prefix mail run build
npm --prefix calendar ci --ignore-scripts
npm --prefix calendar run build
node scripts/mcp-config.mjs
```

The last command prints an MCP configuration with the actual absolute checkout and Node paths. Copy its `mcpServers` entries into your MCP client's settings, preserving unrelated settings. The checked-in `.mcp.json` intentionally enables no server automatically.

To enable writes for a specific server, generate its configuration explicitly:

```sh
node scripts/mcp-config.mjs --allow-mail-writes
node scripts/mcp-config.mjs --allow-calendar-writes
```

Both options may be combined. Keep the client's own approval controls enabled for writes. A tool argument such as `confirm: true` records intent; it does **not** prove that a person approved the action.

| Server startup options | Behavior |
| --- | --- |
| No option, or `--read-only` | Expose read tools only |
| `--allow-writes` | Expose write tools with operation-specific validation |
| `--allow-writes --confirm-destructive` | Also require explicit confirmation for supported additional destructive operations |
| Conflicting or unknown options | Refuse startup |

Restart the MCP client after changing modes so that it refreshes the tool list. Version 2 changes tool schemas; old calls using title-based Calendar selectors or implicit Mail senders must be updated.

Read-only mode is enforced by these servers. macOS still grants broad Mail Automation access and Calendar full access to the respective host/helper; these OS permissions are not read-only grants.

## What changed

### Mail

- Fixed JavaScript for Automation program with JSON arguments/results, preserving multiline and Unicode data.
- Explicit account identifiers, enabled-account checks, unambiguous mailbox selection, and account-scoped searches/counts.
- Bounded pagination, date filters, body truncation, serialized application access, and subprocess deadlines.
- Explicit senders and a draft-first review flow. Sending requires checking the current draft and confirming the reviewed contents. An unreadable or changed draft fails closed.

See [Mail setup and tools](mail/README.md).

### Calendar

- EventKit reads and writes using calendar/event identifiers instead of the first matching title.
- Zoned ISO 8601 timed events and explicit all-day dates; no silent conversion to midnight.
- Calendar identity is retained even when different calendars contain otherwise identical events.
- Recurring and detached occurrence mutations are explicitly rejected in this release.
- A standalone native app bundle uses the ordinary macOS permission prompt. No private permission-bypass API is used.

See [Calendar setup and tools](calendar/README.md).

## Validation

```sh
npm --prefix mail test
npm --prefix calendar test
node --test scripts/tests/*.test.mjs
npm --prefix mail audit --omit=dev
npm --prefix calendar audit --omit=dev
```

CI runs the offline tests on Linux and macOS, and compiles/verifies the Calendar helper on macOS. These tests do not read personal mail/calendars or send mail. Permission prompts, Mail composer behavior, and provider synchronization still need the [Mac acceptance checks](docs/mac-acceptance.md) before routine write use.

The servers use local stdio. Data returned to an MCP client can be included in that client's model requests; local app access does not imply that the complete AI workflow stays on the Mac.

## Review scope and attribution

[Review fixes and remaining limits (Japanese)](docs/review-fixes.ja.md) maps this work to upstream issues. The original project lists MIT in package metadata, but the reviewed baseline does not include a license file; [upstream issue #8](https://github.com/griches/apple-mcp/issues/8) remains unresolved. This fork does not invent an upstream license grant.

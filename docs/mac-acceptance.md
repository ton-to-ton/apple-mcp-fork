# Mac acceptance checks

Offline tests and CI do not prove that macOS consent, Mail's composer scripting, or an account provider's synchronization behave correctly on a particular Mac. Complete these checks before enabling routine writes. Use a dedicated test calendar and messages addressed to yourself.

## Build and read access

1. Build the two modules using the root README and generate the default read-only configuration. Restart the MCP client to refresh its tools.
2. List Mail accounts and calendars. Grant only the normal macOS permissions requested by the host and the `Apple MCP Calendar Helper` app. Verify that no write tools are offered in read-only mode.
3. If permission is denied, verify that the tool returns an actionable error. Change the permission through System Settings when desired; do not edit the TCC database or bypass the permission system.
4. Read a small set of known test messages/events. Check account and calendar IDs, Unicode/multiline contents, date filters, paging, and duplicate titles in different calendars. Account-only searches must stay in the selected account.

## Controlled Mail writes

1. Opt into Mail writes and retain the MCP client's human approval controls. Select an explicit enabled account and sender address.
2. Create a draft addressed to yourself. Review sender, recipients, subject, and body in both Mail and the tool's draft result.
3. Read/review the draft, then change it manually in Mail. The old review token must not authorize sending the changed contents.
4. If Mail does not expose the composer contents reliably, send manually in Mail. Do not bypass the verification failure.
5. For an unchanged, verified test draft, approve a single send. Inspect Sent Mail and the recipient inbox. If a timeout or uncertain result occurs, inspect Mail before deciding what to do; do not retry the send automatically.

## Controlled Calendar writes

1. Opt into Calendar writes and use a separate writable test calendar selected by ID.
2. Create a single event with an explicit timezone offset. Read it by its returned ID, update it by that same ID, read it again, and delete it only after reviewing the target.
3. Confirm that another calendar's same-title event remains unchanged. Confirm that ambiguous display names are not used as write selectors.
4. Create/read an all-day event across a month boundary with an explicit IANA timezone. Confirm the displayed dates and exclusive end date.
5. Confirm that writes to recurring/detached occurrences fail with the documented unsupported-operation error.
6. If a permission prompt remains open past a request deadline, granting permission later must not execute the expired write. Start a fresh request after inspecting the result.

Record the macOS version, Node version, MCP client, commit, account provider, and outcomes. Do not post private message/event contents in a public issue or PR.

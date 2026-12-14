# Apple Mail MCP — maintained fork

A local stdio MCP server for macOS Mail.app. This fork defaults to **read-only** and uses structured JSON through a fixed JavaScript for Automation (JXA) bridge. Mail contents travel over standard input, not command-line arguments.

Requires macOS and Node.js 22+. Give the host application Automation permission to control Mail when macOS asks. This module does not request Full Disk Access or read Mail's private database.

## Use this fork

Build from the cloned fork:

    cd mail
    npm ci --ignore-scripts
    npm run build:ts

Point your MCP client at this checkout's absolute path:

    {
      "mcpServers": {
        "apple-mail": {
          "command": "node",
          "args": ["/absolute/path/to/apple-mcp-fork/mail/build/index.js"]
        }
      }
    }

The root configuration generator can produce the absolute paths for both Mail and Calendar. The old **npx @griches/apple-mail-mcp** command runs the upstream npm package, **not this fork**.

## Modes

| Arguments | Behavior |
| --- | --- |
| none, or --read-only | Only seven read tools are registered. Native writes are rejected independently. |
| --allow-writes | Adds seven write tools. Sending, moving to Trash, opening a reply, and cross-account moves require confirm: true. |
| --allow-writes --confirm-destructive | Also requires confirm: true for same-account moves, read-status changes and flags. New unsent drafts do not require it. |

Unknown flags, combining --read-only with --allow-writes, and --confirm-destructive without --allow-writes fail at startup.

**confirm: true is an operation argument, not proof of human approval.** Keep the MCP client's approval workflow appropriate for outgoing mail and account changes.

## Read tools

| Tool | Scope and result |
| --- | --- |
| list_accounts | Enabled accounts with stable IDs, names and configured email addresses. |
| list_mailboxes | Account IDs and complete mailbox path arrays, including nested mailboxes. |
| list_messages | A bounded metadata page from one account/mailbox. |
| search_messages | Subject or sender search; optional account, mailbox and received-date bounds. |
| get_message | Exactly one account/mailbox/message ID; body truncation is explicit. |
| get_unread_count | Counts within the requested account/mailbox scope. |
| get_draft | Reviews a new compose session created by this running server; does not enumerate existing personal drafts. |

Prefer the account **ID** returned by list_accounts. Names work only when unique among enabled accounts. An account-only filter scopes search and unread counts to that account; a mailbox without an account is rejected. Unknown input keys are rejected rather than silently ignored.

Mailbox identifiers are path arrays, for example ["Projects", "Client A"]. A legacy string such as "INBOX" works only when that name is unique in the selected account. Message reads and mutations always require account, mailbox path and numeric message ID together.

### Pagination and dates

The result limit is 1–100 (default 25). The max_scan budget is 1–1,000 (default 200). The bridge uses indexed Mail collections and reads metadata only for the selected window; it does not fetch all message objects or read bodies to search.

Results include scanned, nextOffset, truncated and complete. A page may contain no matches and still have a non-null nextOffset. Continue using that offset with **unchanged filters** until complete is true. Results follow Mail's collection order, not a globally sorted date order. These are live offsets, not a stable snapshot: incoming mail or concurrent moves between pages can change positions. Restart a scan if the mailbox changes significantly.

The since bound is inclusive and until is exclusive, both based on **received time**. They require ISO 8601 timestamps with a UTC offset, for example 2026-12-14T09:00:00+09:00. Date filters limit returned results; the scan budget still counts inspected messages. The body defaults to 20,000 characters and is capped at 50,000, with contentTruncated and contentCharacters returned.

Provider labels can expose the same message in several mailboxes. All-mailbox counts and searches are not deduplicated. Local “On My Mac” mailboxes and Smart Mailboxes are outside this account-scoped implementation.

## Write tools and sending

| Tool | Behavior |
| --- | --- |
| create_draft | Creates a visible unsent new composer with required account, from address, recipients, subject and body. |
| send_draft | Sends an unchanged verified new composer using a current review token and confirm: true. |
| create_reply_draft | Opens Mail's native reply for manual completion; preserves native quoted history. |
| move_message | Moves an exactly scoped message to an explicit destination. |
| mark_read | Sets and verifies read status. |
| flag_message | Sets and verifies the flag. |
| delete_message | Moves to an explicit trash_mailbox in the same account, with confirm: true; never invokes permanent deletion. |

The immediate **send_email** tool was removed. Use this draft-first sequence:

1. Get an enabled account ID from list_accounts.
2. Call create_draft with that account and an explicit configured sender address. To/CC/BCC are arrays of email addresses.
3. Review the returned sender, all recipients, subject and body, or review the visible composer in Mail. The get_draft tool refreshes a review after editing.
4. Only a fully verified plain-text draft receives sendable: true and a reviewToken.
5. Call send_draft with draft_id, review_token and confirm: true.

The native bridge re-reads the sender, recipients, subject, body and attachment state immediately before sending. A changed or unreadable draft is not sent. Tokens expire after ten minutes, are bound to one draft snapshot and are consumed once. Two concurrent sends cannot use the same draft.

**Sender ambiguity:** Mail routes outgoing composers by sender address. If the same address appears on more than one enabled account, this server refuses automated draft creation/sending for that address. Select the account and send manually in Mail. It never silently falls back to Mail's default sender.

**Native verification limit:** Some Mail/macOS versions cannot expose a compose session's body or attachment state reliably. Such drafts return sendable: false, with no token, and remain available for manual review and sending in Mail. Empty bodies are also refused for automatic sending because they cannot be distinguished from a broken empty-body readback. Automatic sending is limited to new, attachment-free, nonempty plain-text compose sessions created by this server. It does not send stored Drafts messages, native reply composers, or drafts from an earlier server session. A compose session ID is not a stored message ID. If Mail quits or restarts, restart this MCP server too: compose IDs are not durable identifiers across Mail sessions.

The create_reply_draft tool uses Mail's native reply command and explicitly selects the sender. It deliberately does not inject or overwrite the reply body. Finish and send the reply in Mail. Mail may reuse an existing reply composer for the same original, which is why confirmation is required.

Mail accepting a send command produces status: submitted and deliveryVerified: false. This does not prove receipt or delivery. A timeout, cancellation or uncertain result after dispatch disables automatic retry for that draft; inspect Outbox and Sent first.

The delete_message tool requires an explicit destination path from list_mailboxes, such as the account's actual Trash folder. It performs a scoped move instead of relying on Mail's account-dependent delete behavior. If a move reports submitted_unverified, refresh the destination before trying again; cross-account moves may change the numeric ID.

## Execution and validation

Mail operations are serialized inside each server process. Run one instance per Mac to retain that ordering. Requests have a 30-second deadline that includes queue time. Cancelled or expired queued requests do not start; cancellation during execution stops the child, but cannot undo an action Mail already accepted.

Tests use a fake Mail scripting dictionary, injected child-process runners and an in-memory MCP connection. They exercise account scope, JSON round trips, bounded indexing, policy, draft review, sender ambiguity, cancellation and no-repeat sending without reading or changing real mail:

    npm test

Native macOS behavior still needs a [manual test with a disposable account/mailbox](../docs/mac-acceptance.md) before enabling write tools for everyday mail. Automation/TCC prompts, actual Mail dictionary support, compose body/attachment readback and provider synchronization are not established by Linux fixture tests. The implementation fails closed when it cannot verify a sender or draft.

Mail may sync data with its configured providers, and the MCP client receives returned email content. Local execution alone does not make the complete AI workflow offline.

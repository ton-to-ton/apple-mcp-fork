/* JXA's dynamic scripting objects have no TypeScript definitions. Keep all of
 * that boundary inside this function; the Node side validates its JSON result. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare function Application(name: string): any;

/** Compiled to an ordinary JS function, then supplied unchanged to osascript. */
export function runRequest(input: string): string {
  function fail(code: string, message: string): never {
    throw { code: code, message: message };
  }
  function text(value: unknown): string {
    return value === null || value === undefined ? "" : String(value);
  }
  function address(value: unknown): string {
    const raw = text(value).trim();
    const match = raw.match(/<([^<>]+)>$/);
    return (match ? match[1] : raw).trim().toLowerCase();
  }
  function dateValue(value: unknown): string | null {
    if (!value) return null;
    const date = new Date(value as string);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  function positiveId(value: unknown): number {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) fail("INVALID_ID", "Mail did not return a valid message identifier.");
    return id;
  }
  function safeList(value: unknown): unknown[] {
    if (!Array.isArray(value)) fail("INVALID_MAIL_DATA", "Mail did not return a list.");
    return value;
  }

  try {
    const request = JSON.parse(input || "{}");
    const args = request.args || {};
    const operation = request.operation;
    const writes = ["create_draft", "create_reply_draft", "send_draft", "move_message", "mark_read", "flag_message", "delete_message"];
    if (writes.indexOf(operation) !== -1) {
      if (request.allowWrites !== true) fail("READ_ONLY", "The native bridge is read-only.");
      const mandatory = operation === "send_draft" || operation === "delete_message" || operation === "create_reply_draft";
      const changesExisting = operation === "move_message" || operation === "mark_read" || operation === "flag_message";
      if ((mandatory || (changesExisting && request.confirmDestructive === true)) && args.confirm !== true) {
        fail("CONFIRMATION_REQUIRED", "This operation requires confirm: true.");
      }
    }
    const Mail = Application("com.apple.mail");

    function accounts(): any[] {
      const found = safeList(Mail.accounts()) as any[];
      return found.filter(function (account) { return account.enabled() === true; });
    }
    function accountInfo(account: any) {
      const id = text(account.id());
      if (!id) fail("ACCOUNT_ID_UNAVAILABLE", "An enabled account has no stable identifier.");
      return {
        id: id,
        name: text(account.name()),
        emailAddresses: safeList(account.emailAddresses()).map(text),
        enabled: true,
      };
    }
    function selectAccount(selector: string): any {
      const enabled = accounts();
      let found = enabled.filter(function (account) { return text(account.id()) === selector; });
      if (found.length === 0) found = enabled.filter(function (account) { return text(account.name()) === selector; });
      if (found.length !== 1) {
        fail(found.length ? "AMBIGUOUS_ACCOUNT" : "ACCOUNT_NOT_FOUND",
          "Use the ID of exactly one enabled account returned by list_accounts.");
      }
      return found[0];
    }
    function senderFor(account: any, requested: string): string {
      const wanted = address(requested);
      const choices = safeList(account.emailAddresses()).map(text);
      const match = choices.filter(function (candidate) { return address(candidate) === wanted; });
      if (!wanted || match.length !== 1) fail("SENDER_NOT_ALLOWED", "The explicit from address must belong to the selected enabled account.");
      const owners = accounts().filter(function (candidate) {
        return safeList(candidate.emailAddresses()).some(function (candidateAddress) { return address(candidateAddress) === wanted; });
      });
      if (owners.length !== 1) fail("AMBIGUOUS_SENDER", "The sender address belongs to more than one enabled account. Choose the sending account manually in Mail.");
      return match[0];
    }
    function mailboxes(account: any): { box: any; path: string[]; accountId: string }[] {
      const output: { box: any; path: string[]; accountId: string }[] = [];
      const seen: Record<string, boolean> = {};
      const accountId = text(account.id());
      function visit(parent: any, path: string[], depth: number): void {
        if (depth > 20) fail("MAILBOX_DEPTH_LIMIT", "Mailbox nesting exceeds the supported depth.");
        const children = safeList(parent.mailboxes()) as any[];
        for (const box of children) {
          const childPath = path.concat([text(box.name())]);
          const key = JSON.stringify(childPath);
          if (seen[key]) fail("AMBIGUOUS_MAILBOX", "Duplicate mailbox paths were returned by Mail.");
          seen[key] = true;
          output.push({ box: box, path: childPath, accountId: accountId });
          if (output.length > 5_000) fail("MAILBOX_LIMIT", "Too many mailboxes. Narrow the account scope.");
          visit(box, childPath, depth + 1);
        }
      }
      visit(account, [], 0);
      return output;
    }
    function selectMailbox(account: any, selector: string | string[]) {
      const all = mailboxes(account);
      const found = all.filter(function (entry) {
        return Array.isArray(selector)
          ? JSON.stringify(entry.path) === JSON.stringify(selector)
          : entry.path[entry.path.length - 1] === selector;
      });
      if (found.length !== 1) {
        fail(found.length ? "AMBIGUOUS_MAILBOX" : "MAILBOX_NOT_FOUND",
          "Use the exact mailbox path array returned by list_mailboxes.");
      }
      return found[0];
    }
    function messageAt(accountSelector: string, mailboxSelector: string | string[], id: number) {
      const account = selectAccount(accountSelector);
      const mailbox = selectMailbox(account, mailboxSelector);
      let message;
      try {
        message = mailbox.box.messages.byId(id);
        if (positiveId(message.id()) !== id) fail("MESSAGE_NOT_FOUND", "The message is no longer in this mailbox.");
      } catch {
        fail("MESSAGE_NOT_FOUND", "The message is no longer in the selected account and mailbox. Refresh its locator.");
      }
      return { account: account, mailbox: mailbox, message: message };
    }
    function recipients(message: any, kind: "toRecipients" | "ccRecipients" | "bccRecipients"): string[] {
      return (safeList(message[kind]()) as any[]).map(function (recipient) {
        return text(recipient.address());
      });
    }
    function metadata(message: any, context: { path: string[]; accountId: string }) {
      return {
        id: positiveId(message.id()),
        accountId: context.accountId,
        mailboxPath: context.path,
        subject: text(message.subject()),
        sender: text(message.sender()),
        dateSent: dateValue(message.dateSent()),
        dateReceived: dateValue(message.dateReceived()),
        isRead: message.readStatus() === true,
        isFlagged: message.flaggedStatus() === true,
      };
    }
    function contexts() {
      if (args.mailbox && !args.account) fail("ACCOUNT_REQUIRED", "mailbox requires an account.");
      const selected = args.account ? [selectAccount(args.account)] : accounts();
      const result: { box: any; path: string[]; accountId: string }[] = [];
      for (const account of selected) {
        if (args.mailbox) result.push(selectMailbox(account, args.mailbox));
        else result.push.apply(result, mailboxes(account));
      }
      return result;
    }
    function scanMessages() {
      const allContexts = contexts();
      const offset = args.offset || 0;
      const limit = args.limit;
      const scanLimit = args.max_scan;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000
          || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
          || !Number.isSafeInteger(scanLimit) || scanLimit < 1 || scanLimit > 1000) {
        fail("INVALID_PAGE", "Use bounded integer pagination values.");
      }
      const since = args.since ? new Date(args.since).getTime() : null;
      const until = args.until ? new Date(args.until).getTime() : null;
      const query = text(args.query).toLowerCase();
      const items: ReturnType<typeof metadata>[] = [];
      let position = 0;
      let scanned = 0;
      let hasMore = false;
      outer: for (const context of allContexts) {
        // Use JXA's indexed collection to avoid enumerating the entire mailbox.
        // Do not fall back to messages(), which can hang on a large archive.
        const messages = context.box.messages;
        const count = Number(messages.length);
        if (!Number.isSafeInteger(count) || count < 0) {
          fail("MAIL_COLLECTION_UNSUPPORTED", "Mail could not expose a bounded indexed message collection.");
        }
        const skip = Math.min(Math.max(offset - position, 0), count);
        position += skip;
        for (let index = skip; index < count; index++) {
          if (scanned >= scanLimit || items.length >= limit) {
            hasMore = true;
            break outer;
          }
          const message = messages[index];
          position++;
          scanned++;
          const received = dateValue(message.dateReceived());
          const timestamp = received ? new Date(received).getTime() : null;
          if ((since !== null || until !== null) && timestamp === null) continue;
          if (since !== null && (timestamp as number) < since) continue;
          if (until !== null && (timestamp as number) >= until) continue;
          if (args.unread_only === true && message.readStatus() !== false) continue;
          if (query) {
            const candidate = args.search_field === "sender" ? message.sender() : message.subject();
            if (text(candidate).toLowerCase().indexOf(query) === -1) continue;
          }
          items.push(metadata(message, context));
        }
      }
      return {
        items: items,
        scanned: scanned,
        offset: offset,
        nextOffset: hasMore ? position : null,
        truncated: hasMore,
        complete: !hasMore,
        order: "mail-app",
        scope: { account: args.account || null, mailbox: args.mailbox || null },
      };
    }
    function draftAt(id: number): any {
      try {
        const draft = Mail.outgoingMessages.byId(id);
        if (positiveId(draft.id()) !== id) fail("DRAFT_NOT_FOUND", "The compose session is no longer open.");
        return draft;
      } catch {
        fail("DRAFT_NOT_FOUND", "The compose session is no longer open. Stored Drafts messages cannot be sent through this tool.");
      }
    }
    function snapshot(draft: any, account: any) {
      let body: string;
      try {
        const value = draft.content();
        if (typeof value !== "string") fail("DRAFT_UNVERIFIED", "Mail cannot expose this draft's plain-text body.");
        body = value;
      } catch {
        fail("DRAFT_UNVERIFIED", "Mail cannot expose this draft's body for verification. Review and send it manually in Mail.");
      }
      if (body.length > 50_000) fail("DRAFT_UNVERIFIED", "The draft body exceeds the verification limit. Review it in Mail.");
      const sender = text(draft.sender());
      senderFor(account, sender);
      let attachmentNames: string[] = [];
      let attachmentsVerified = false;
      try {
        attachmentNames = (safeList(draft.mailAttachments()) as any[]).map(function (attachment) {
          return text(attachment.name());
        });
        attachmentsVerified = true;
      } catch {
        // Do not equate an unreadable attachment collection with zero attachments.
      }
      return {
        draftId: positiveId(draft.id()),
        accountId: text(account.id()),
        from: sender,
        to: recipients(draft, "toRecipients"),
        cc: recipients(draft, "ccRecipients"),
        bcc: recipients(draft, "bccRecipients"),
        subject: text(draft.subject()),
        body: body,
        attachmentsVerified: attachmentsVerified,
        attachmentNames: attachmentNames,
      };
    }
    function comparable(value: any): string {
      return JSON.stringify({
        draftId: value.draftId,
        accountId: value.accountId,
        from: address(value.from),
        to: value.to.map(address).sort(),
        cc: value.cc.map(address).sort(),
        bcc: value.bcc.map(address).sort(),
        subject: value.subject,
        body: value.body,
        attachmentsVerified: value.attachmentsVerified,
        attachmentNames: value.attachmentNames.slice().sort(),
      });
    }
    function addRecipients(draft: any, values: any): void {
      for (const recipient of values.to) draft.toRecipients.push(Mail.ToRecipient({ address: recipient }));
      for (const recipient of values.cc || []) draft.ccRecipients.push(Mail.CcRecipient({ address: recipient }));
      for (const recipient of values.bcc || []) draft.bccRecipients.push(Mail.BccRecipient({ address: recipient }));
    }
    function move(args: any, deleting: boolean) {
      const source = messageAt(args.account, args.mailbox, args.message_id);
      const destinationAccount = deleting ? source.account : selectAccount(args.to_account || text(source.account.id()));
      if (text(source.account.id()) !== text(destinationAccount.id()) && args.confirm !== true) {
        fail("CONFIRMATION_REQUIRED", "Moving a message between accounts requires confirm: true.");
      }
      const destination = selectMailbox(destinationAccount, deleting ? args.trash_mailbox : args.to_mailbox);
      if (source.mailbox.accountId === destination.accountId && JSON.stringify(source.mailbox.path) === JSON.stringify(destination.path)) {
        fail("SAME_MAILBOX", "Source and destination mailboxes are identical.");
      }
      const id = positiveId(source.message.id());
      const rfcId = text(source.message.messageId());
      source.message.move({ to: destination.box });
      let verified = false;
      let destinationId: number | null = null;
      try {
        const moved = destination.box.messages.byId(id);
        if (positiveId(moved.id()) === id && text(moved.messageId()) === rfcId) {
          verified = true;
          destinationId = id;
        }
      } catch {
        // Mail may allocate a new ID during a cross-account move.
      }
      return {
        operation: deleting ? "move_to_trash_mailbox" : "move_message",
        status: verified ? "verified_in_destination" : "submitted_unverified",
        destination: { accountId: destination.accountId, mailboxPath: destination.path, messageId: destinationId },
        message: verified ? "The message is present in the selected destination." : "Mail accepted the move command. Refresh the destination before retrying; IDs may change.",
      };
    }

    let result: unknown;
    switch (operation) {
      case "list_accounts":
        result = { accounts: accounts().map(accountInfo) };
        break;
      case "list_mailboxes": {
        const selected = args.account ? [selectAccount(args.account)] : accounts();
        const output = [];
        for (const account of selected) {
          for (const entry of mailboxes(account)) {
            output.push({
              accountId: entry.accountId,
              accountName: text(account.name()),
              path: entry.path,
              name: entry.path[entry.path.length - 1],
              unreadCount: Number(entry.box.unreadCount()),
            });
          }
        }
        result = { mailboxes: output };
        break;
      }
      case "list_messages":
      case "search_messages":
        result = scanMessages();
        break;
      case "get_message": {
        const found = messageAt(args.account, args.mailbox, args.message_id);
        const content = text(found.message.content());
        result = {
          ...metadata(found.message, found.mailbox),
          content: content.slice(0, args.max_body_chars),
          contentTruncated: content.length > args.max_body_chars,
          contentCharacters: content.length,
          to: recipients(found.message, "toRecipients"),
          cc: recipients(found.message, "ccRecipients"),
        };
        break;
      }
      case "get_unread_count": {
        const boxes = contexts();
        const counts = boxes.map(function (entry) {
          return { accountId: entry.accountId, mailboxPath: entry.path, unreadCount: Number(entry.box.unreadCount()) };
        });
        result = {
          unreadCount: counts.reduce(function (sum, entry) { return sum + entry.unreadCount; }, 0),
          mailboxes: counts,
          note: "Counts are per mailbox. The same message may appear under several provider labels; this is not a deduplicated message count.",
        };
        break;
      }
      case "create_draft": {
        const account = selectAccount(args.account);
        const from = senderFor(account, args.from);
        const draft = Mail.OutgoingMessage({
          subject: args.subject, content: args.body, sender: from, visible: true,
        });
        Mail.outgoingMessages.push(draft);
        addRecipients(draft, args);
        draft.save();
        let review = null;
        let verificationError = null;
        try { review = snapshot(draft, account); } catch (error) {
          verificationError = text((error as { message?: string }).message);
        }
        result = {
          draftId: positiveId(draft.id()), accountId: text(account.id()),
          status: "draft_created", review: review, verificationError: verificationError,
          message: "A visible compose session was created and save was requested. Nothing was sent.",
        };
        break;
      }
      case "get_draft": {
        const account = selectAccount(args.account);
        result = snapshot(draftAt(args.draft_id), account);
        break;
      }
      case "send_draft": {
        if (!Number.isFinite(args.review_expires_at) || Date.now() >= args.review_expires_at) {
          fail("REVIEW_EXPIRED", "The draft review expired before sending. Get and review it again.");
        }
        const account = selectAccount(args.account);
        const draft = draftAt(args.draft_id);
        const current = snapshot(draft, account);
        if (current.body.length === 0 || !current.attachmentsVerified || current.attachmentNames.length !== 0) {
          fail("DRAFT_UNVERIFIED", "Automatic sending is limited to verified nonempty plain-text drafts without attachments. Send this draft manually in Mail.");
        }
        if (!current.to.length || !args.expected || comparable(current) !== comparable(args.expected)) {
          fail("DRAFT_CHANGED", "The draft differs from the reviewed sender, recipients or content. Get and review the draft again.");
        }
        const accepted = draft.send();
        result = {
          draftId: args.draft_id,
          status: accepted === true ? "submitted" : accepted === false ? "not_accepted" : "unknown",
          deliveryVerified: false,
          message: accepted === true
            ? "Mail accepted the send command. Delivery has not been verified."
            : "Mail did not confirm that it accepted the send. Inspect Outbox and Sent before retrying.",
        };
        break;
      }
      case "create_reply_draft": {
        const found = messageAt(args.account, args.mailbox, args.message_id);
        const from = senderFor(found.account, args.from);
        const draft = found.message.reply({ openingWindow: true, replyToAll: args.reply_all === true });
        draft.sender = from;
        draft.visible = true;
        draft.save();
        result = {
          draftId: positiveId(draft.id()), accountId: text(found.account.id()),
          status: "native_reply_opened", manualSendOnly: true,
          message: "Mail's native reply composer is open. Its quoted history was left untouched. Finish, review and send it in Mail; this server cannot automatically send native reply drafts.",
        };
        break;
      }
      case "mark_read":
      case "flag_message": {
        const found = messageAt(args.account, args.mailbox, args.message_id);
        const property = operation === "mark_read" ? "readStatus" : "flaggedStatus";
        const wanted = operation === "mark_read" ? args.read : args.flagged;
        found.message[property] = wanted;
        const actual = found.message[property]();
        if (actual !== wanted) fail("WRITE_NOT_VERIFIED", "Mail did not confirm the requested change. Refresh before retrying.");
        result = { messageId: args.message_id, accountId: text(found.account.id()), mailboxPath: found.mailbox.path, status: "verified", value: actual };
        break;
      }
      case "move_message":
        result = move(args, false);
        break;
      case "delete_message":
        // Never invoke Mail's delete verb: its permanent-vs-trash behavior
        // depends on account settings. Use an explicit scoped destination.
        result = move(args, true);
        break;
      default:
        fail("UNKNOWN_OPERATION", "Unsupported Mail operation.");
    }
    return JSON.stringify({ ok: true, result: result });
  } catch (error) {
    const known = error as { code?: unknown; message?: unknown };
    return JSON.stringify({ ok: false, error: {
      code: typeof known.code === "string" ? known.code : "MAIL_OPERATION_FAILED",
      message: typeof known.message === "string" ? known.message : "Mail did not complete the operation. Check the app and its Automation permission.",
    } });
  }
}

// Production input is JSON on stdin. The exported pure entry point above is
// exercised with fixture data in tests; it does not need Foundation there.
export const JXA_PROGRAM = runRequest.toString() + "\nfunction run() {\n"
  + "  ObjC.import('Foundation');\n"
  + "  var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;\n"
  + "  var input = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));\n"
  + "  return runRequest(input);\n"
  + "}\n";

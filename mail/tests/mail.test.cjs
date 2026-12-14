const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, parsePolicy } = require("../build/index.js");
const { MailService, schemas } = require("../build/service.js");
const { MailError } = require("../build/policy.js");
const { account, mailbox, message, fixture } = require("./fixtures.cjs");

const readonly = { allowWrites: false, confirmDestructive: false };
const writable = { allowWrites: true, confirmDestructive: false };
const sample = {
  account: "work", from: "work@example.test", to: ["customer@example.test"],
  cc: [], bcc: [], subject: "日程のご相談", body: "来週の予定を確認してください。",
};
function snapshot(overrides = {}) {
  return {
    draftId: 100, accountId: "work", from: sample.from, to: sample.to, cc: [], bcc: [],
    subject: sample.subject, body: sample.body, attachmentsVerified: true, attachmentNames: [],
    ...overrides,
  };
}
function created(review = snapshot()) {
  return { draftId: 100, accountId: "work", status: "draft_created", review, verificationError: null, message: "Nothing was sent." };
}

test("policy defaults, opt-in and invalid flag combinations", () => {
  assert.deepEqual(parsePolicy(), readonly);
  assert.deepEqual(parsePolicy(["--read-only"]), readonly);
  assert.deepEqual(parsePolicy(["--allow-writes"]), writable);
  assert.throws(() => parsePolicy(["--allow-writes", "--read-only"]), /cannot be combined/);
  assert.throws(() => parsePolicy(["--confirm-destructive"]), /requires --allow-writes/);
  assert.throws(() => parsePolicy(["--allow-write"]), /Unknown option/);
});

test("MCP discovery exposes no write tools by default and does not access Mail", async () => {
  for (const policy of [readonly, writable]) {
    let nativeCalls = 0;
    const server = createServer(policy, { call: async () => { nativeCalls++; throw new Error("No native calls expected"); } });
    const client = new Client({ name: "mail-fixture-test", version: "1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = (await client.listTools()).tools;
      const names = tools.map((tool) => tool.name);
      assert.equal(names.length, policy.allowWrites ? 14 : 7);
      assert.equal(names.includes("send_email"), false);
      assert.equal(names.includes("send_draft"), policy.allowWrites);
      assert.equal(names.includes("delete_message"), policy.allowWrites);
      for (const tool of tools.filter((tool) => !policy.allowWrites || ["get_message", "list_accounts"].includes(tool.name))) {
        assert.equal(tool.annotations.readOnlyHint, true);
      }
      assert.equal(nativeCalls, 0);
    } finally {
      await client.close();
      await server.close();
    }
  }
});

test("invalid scopes, page bounds and date ranges fail before native access", async () => {
  let calls = 0;
  const mail = new MailService(writable, { call: async () => { calls++; return {}; } });
  for (const input of [
    { query: "quote", mailbox: "INBOX" },
    { query: "quote", limit: -1 },
    { query: "quote", limit: 1.5 },
    { query: "quote", max_scan: 1001 },
    { query: "quote", since: "2026-12-15T00:00:00Z", until: "2026-12-14T00:00:00Z" },
    { query: "quote", since: "2026-12-14T09:00:00" },
    { query: "quote", acount: "work" },
  ]) await assert.rejects(async () => mail.searchMessages(input));
  assert.equal(calls, 0);
  assert.equal(schemas.search_messages.parse({ query: "quote" }).limit, 25);
});

test("service-level write policy holds even without MCP registration", async () => {
  let calls = 0;
  const mail = new MailService(readonly, { call: async () => { calls++; return {}; } });
  await assert.rejects(() => mail.createDraft(sample), { code: "READ_ONLY" });
  const scope = { account: "work", mailbox: ["INBOX"], message_id: 1 };
  assert.throws(() => mail.markRead({ ...scope, read: true }), { code: "READ_ONLY" });
  const guarded = new MailService({ allowWrites: true, confirmDestructive: true }, { call: async () => { calls++; return {}; } });
  assert.throws(() => guarded.flagMessage({ ...scope, flagged: true }), { code: "CONFIRMATION_REQUIRED" });
  assert.throws(() => guarded.deleteMessage({ ...scope, trash_mailbox: ["Trash"] }));
  assert.equal(calls, 0);
});

test("account IDs disambiguate names and disabled accounts stay out", () => {
  const native = fixture({ accounts: [
    account("work", "Shared", [mailbox("INBOX", [message()])]),
    account("personal", "Shared", [mailbox("INBOX", [message({ id: 2 })])]),
    account("disabled", "Old", [], [], false),
  ] });
  const listed = native.call("list_accounts");
  assert.deepEqual(listed.result.accounts.map((entry) => entry.id), ["work", "personal"]);
  assert.equal(native.call("list_mailboxes", { account: "Shared" }).error.code, "AMBIGUOUS_ACCOUNT");
  assert.equal(native.call("list_mailboxes", { account: "disabled" }).error.code, "ACCOUNT_NOT_FOUND");
  assert.equal(native.call("list_mailboxes", { account: "work" }).result.mailboxes[0].accountId, "work");
});

test("account-only search and unread count never widen to other accounts", () => {
  const native = fixture({ accounts: [
    account("work", "Work", [mailbox("INBOX", [message({ subject: "quote" })])]),
    account("personal", "Personal", [mailbox("INBOX", [message({ id: 2, subject: "quote" })])]),
  ] });
  const input = schemas.search_messages.parse({ account: "work", query: "quote" });
  const result = native.call("search_messages", input).result;
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].accountId, "work");
  assert.equal(native.call("get_unread_count", { account: "work" }).result.unreadCount, 1);
});

test("bounded indexed scan returns a continuation even for an empty filtered page", () => {
  let touched = 0;
  const box = mailbox("INBOX", [
    message({ id: 1, subject: "first" }), message({ id: 2, subject: "second" }), message({ id: 3, subject: "target" }),
  ], [], { forbidEnumeration: true, onIndex: () => touched++ });
  const native = fixture({ accounts: [account("work", "Work", [box])] });
  const input = schemas.search_messages.parse({ account: "work", query: "target", max_scan: 2 });
  const first = native.call("search_messages", input).result;
  assert.deepEqual(first.items, []);
  assert.equal(first.scanned, 2);
  assert.equal(first.nextOffset, 2);
  assert.equal(first.truncated, true);
  assert.equal(touched, 2);
  const next = native.call("search_messages", { ...input, offset: first.nextOffset }).result;
  assert.equal(next.items[0].id, 3);
  assert.equal(next.complete, true);
  assert.equal(next.nextOffset, null);
});

test("received-time bounds are inclusive/exclusive and JSON preserves ordinary punctuation", () => {
  const subject = '資料 ||| "確認" と比較';
  const body = "最初の段落\n<<<>>> は資料上の区切りです。\t末尾";
  const native = fixture({ accounts: [account("work", "Work", [mailbox("INBOX", [
    message({ id: 1, subject, content: body, received: "2026-12-14T00:00:00Z" }),
    message({ id: 2, subject, received: "2026-12-15T00:00:00Z" }),
  ])])] });
  const page = native.call("list_messages", schemas.list_messages.parse({
    account: "work", mailbox: ["INBOX"], since: "2026-12-14T09:00:00+09:00", until: "2026-12-15T09:00:00+09:00",
  })).result;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].subject, subject);
  const read = native.call("get_message", schemas.get_message.parse({ account: "work", mailbox: ["INBOX"], message_id: 1 })).result;
  assert.equal(read.content, body);
  assert.deepEqual(read.to, ["to@example.test"]);
});

test("ambiguous mailbox names require exact paths; wrong message scope never falls back", () => {
  const native = fixture({ accounts: [account("work", "Work", [
    mailbox("A", [], [mailbox("Saved", [message()])]),
    mailbox("B", [], [mailbox("Saved", [message({ id: 2 })])]),
  ])] });
  assert.equal(native.call("get_message", { account: "work", mailbox: "Saved", message_id: 1, max_body_chars: 100 }).error.code, "AMBIGUOUS_MAILBOX");
  assert.equal(native.call("get_message", { account: "work", mailbox: ["B", "Saved"], message_id: 1, max_body_chars: 100 }).error.code, "MESSAGE_NOT_FOUND");
  assert.equal(native.call("get_message", { account: "work", mailbox: ["A", "Saved"], message_id: 1, max_body_chars: 100 }).result.id, 1);
});

test("native bridge independently rejects writes and requires exact sender membership", () => {
  const native = fixture({ accounts: [account("work", "Work", [], [sample.from])] });
  assert.equal(native.call("create_draft", sample).error.code, "READ_ONLY");
  assert.equal(native.stats.appCalls, 0);
  assert.equal(native.call("create_draft", { ...sample, from: "personal@example.test" }, writable).error.code, "SENDER_NOT_ALLOWED");
  assert.equal(native.stats.makes, 0);
  const result = native.call("create_draft", sample, writable);
  assert.equal(result.result.review.from, sample.from);
  assert.equal(native.stats.sends, 0);
  const ambiguous = fixture({ accounts: [
    account("work", "Work", [], [sample.from]), account("second", "Second", [], [sample.from]),
  ] });
  assert.equal(ambiguous.call("create_draft", sample, writable).error.code, "AMBIGUOUS_SENDER");
  assert.equal(ambiguous.stats.makes, 0);
});

test("new draft creation returns no token if body or attachment state cannot be verified", async () => {
  for (const review of [
    snapshot({ body: "" }),
    snapshot({ attachmentsVerified: false }),
    snapshot({ attachmentNames: ["proposal.pdf"] }),
    snapshot({ from: "other@example.test" }),
  ]) {
    const mail = new MailService(writable, { call: async () => created(review) });
    const result = await mail.createDraft(sample);
    assert.equal(result.sendable, false);
    assert.equal(result.reviewToken, null);
  }
  const empty = new MailService(writable, { call: async () => created(snapshot({ body: "" })) });
  const emptyResult = await empty.createDraft({ ...sample, body: "" });
  assert.equal(emptyResult.sendable, false);
  assert.equal(emptyResult.reviewToken, null);
});

test("single-use review token binds the draft and prevents concurrent and repeated sends", async () => {
  let sendCalls = 0;
  let finish;
  const mail = new MailService(writable, {
    call: async (operation, args) => {
      if (operation === "create_draft") return created();
      if (operation === "send_draft") {
        sendCalls++;
        assert.deepEqual(args.expected, snapshot());
        return new Promise((resolve) => { finish = resolve; });
      }
      throw new Error("Unexpected operation");
    },
  });
  const draft = await mail.createDraft(sample);
  const input = { draft_id: 100, review_token: draft.reviewToken, confirm: true };
  const first = mail.sendDraft(input);
  await assert.rejects(() => mail.sendDraft(input), { code: "SEND_ALREADY_ATTEMPTED" });
  assert.equal(sendCalls, 1);
  finish({ draftId: 100, status: "submitted", deliveryVerified: false, message: "Mail accepted the send; delivery unverified." });
  const result = await first;
  assert.equal(result.deliveryVerified, false);
  await assert.rejects(() => mail.sendDraft(input), { code: "SEND_ALREADY_ATTEMPTED" });
});

test("review tokens expire and uncertain sends cannot be silently retried", async () => {
  let now = 1000;
  const mail = new MailService(writable, {
    call: async (operation) => {
      if (operation === "create_draft") return created();
      if (operation === "get_draft") return snapshot();
      throw new MailError("MAIL_TIMEOUT", "Outcome unknown");
    },
  }, () => now);
  const draft = await mail.createDraft(sample);
  now += 600_001;
  await assert.rejects(() => mail.sendDraft({ draft_id: 100, review_token: draft.reviewToken, confirm: true }), { code: "REVIEW_REQUIRED" });
  const review = await mail.getDraft({ draft_id: 100 });
  await assert.rejects(() => mail.sendDraft({ draft_id: 100, review_token: review.reviewToken, confirm: true }), { code: "MAIL_TIMEOUT" });
  await assert.rejects(() => mail.getDraft({ draft_id: 100 }), { code: "SEND_ALREADY_ATTEMPTED" });
});

test("native send rechecks exact current recipients and text in the same operation", () => {
  const native = fixture({ accounts: [account("work", "Work", [], [sample.from])] });
  const draft = native.call("create_draft", sample, writable).result;
  native.outgoing[0].subject = "User edited this";
  const changed = native.call("send_draft", { account: "work", draft_id: draft.draftId, expected: draft.review, review_expires_at: Date.now() + 60_000, confirm: true }, writable);
  assert.equal(changed.error.code, "DRAFT_CHANGED");
  assert.equal(native.stats.sends, 0);
  assert.equal(native.call("send_draft", { account: "work", draft_id: draft.draftId, expected: draft.review }, writable).error.code, "CONFIRMATION_REQUIRED");
  assert.equal(native.stats.sends, 0);
});

test("delete requires explicit confirmation and uses only a scoped move", () => {
  const sourceMessage = message();
  const trash = mailbox("ごみ箱");
  const native = fixture({ accounts: [account("work", "Work", [mailbox("INBOX", [sourceMessage]), trash])] });
  const input = { account: "work", mailbox: ["INBOX"], message_id: 1, trash_mailbox: ["ごみ箱"] };
  assert.equal(native.call("delete_message", input, writable).error.code, "CONFIRMATION_REQUIRED");
  assert.equal(sourceMessage.movedTo, undefined);
  const result = native.call("delete_message", { ...input, confirm: true }, writable).result;
  assert.equal(sourceMessage.movedTo, trash);
  assert.equal(result.operation, "move_to_trash_mailbox");
  assert.equal(result.status, "submitted_unverified");
});

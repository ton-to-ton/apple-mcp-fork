import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createBridge, type MailBridge, type CallContext } from "./bridge.js";
import { MailError, requireWrite, type MailPolicy } from "./policy.js";

const account = z.string().trim().min(1).max(512).describe("Account ID from list_accounts; a name is accepted only if it uniquely identifies an enabled account.");
const mailbox = z.union([
  z.string().min(1).max(1024),
  z.array(z.string().min(1).max(1024)).min(1).max(20),
]).describe("Exact path array from list_mailboxes. A string is accepted only when the mailbox name is unique in the account.");
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const email = z.string().trim().email().max(320);
const page = {
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).max(10_000_000).default(0).describe("Resume at nextOffset with the same scope and filters."),
  max_scan: z.number().int().min(1).max(1000).default(200).describe("Maximum message metadata records inspected in this call."),
  unread_only: z.boolean().default(false),
  since: z.string().datetime({ offset: true }).optional().describe("Inclusive received-time bound, ISO 8601 with UTC offset."),
  until: z.string().datetime({ offset: true }).optional().describe("Exclusive received-time bound, ISO 8601 with UTC offset."),
};
function dateRange(input: { since?: string; until?: string }, ctx: z.RefinementCtx) {
  if (input.since && input.until && Date.parse(input.since) >= Date.parse(input.until)) {
    ctx.addIssue({ code: "custom", path: ["until"], message: "until must be later than since." });
  }
}
function scope(input: { account?: string; mailbox?: string | string[] }, ctx: z.RefinementCtx) {
  if (input.mailbox && !input.account) ctx.addIssue({ code: "custom", path: ["account"], message: "account is required when mailbox is specified." });
}
const messageRef = { account, mailbox, message_id: id };
const optionalConfirm = { confirm: z.boolean().default(false).describe("Intent flag only; it does not replace the MCP client's human-approval policy.") };

export const schemas = {
  list_accounts: z.object({}).strict(),
  list_mailboxes: z.object({ account: account.optional() }).strict(),
  list_messages: z.object({ account, mailbox, ...page }).strict().superRefine(dateRange),
  get_message: z.object({ ...messageRef, max_body_chars: z.number().int().min(1).max(50_000).default(20_000) }).strict(),
  search_messages: z.object({
    query: z.string().min(1).max(512),
    account: account.optional(),
    mailbox: mailbox.optional(),
    search_field: z.enum(["subject", "sender"]).default("subject"),
    ...page,
  }).strict().superRefine(scope).superRefine(dateRange),
  get_unread_count: z.object({ account: account.optional(), mailbox: mailbox.optional() }).strict().superRefine(scope),
  create_draft: z.object({
    account,
    from: email.describe("Required sender address configured on the selected account. Mail's default is never selected implicitly."),
    to: z.array(email).min(1).max(50),
    cc: z.array(email).max(50).default([]),
    bcc: z.array(email).max(50).default([]),
    subject: z.string().min(1).max(998).refine((value) => !/[\r\n]/.test(value), "Subject must be a single line."),
    body: z.string().max(50_000),
  }).strict().superRefine((value, ctx) => {
    if (value.to.length + value.cc.length + value.bcc.length > 100) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "At most 100 total recipients are supported." });
    }
  }),
  get_draft: z.object({ draft_id: id }).strict(),
  send_draft: z.object({
    draft_id: id,
    review_token: z.string().uuid().describe("Single-use, ten-minute token from a successfully verified draft."),
    confirm: z.literal(true).describe("Required after reviewing the exact sender, recipients, subject and body. Client approval remains separate."),
  }).strict(),
  create_reply_draft: z.object({
    ...messageRef, from: email, reply_all: z.boolean().default(false),
    confirm: z.literal(true).describe("Mail may reuse an existing reply composer for this source. Review and finish it in Mail."),
  }).strict(),
  move_message: z.object({ ...messageRef, to_account: account.optional(), to_mailbox: mailbox, ...optionalConfirm }).strict(),
  mark_read: z.object({ ...messageRef, read: z.boolean(), ...optionalConfirm }).strict(),
  flag_message: z.object({ ...messageRef, flagged: z.boolean(), ...optionalConfirm }).strict(),
  delete_message: z.object({
    ...messageRef,
    trash_mailbox: mailbox.describe("Explicit Trash destination in the same account. This tool moves and never permanently deletes."),
    confirm: z.literal(true),
  }).strict(),
};

const accountResult = z.object({
  accounts: z.array(z.object({ id: z.string().min(1), name: z.string(), emailAddresses: z.array(z.string()), enabled: z.literal(true) })),
});
const mailboxResult = z.object({
  mailboxes: z.array(z.object({ accountId: z.string(), accountName: z.string(), path: z.array(z.string()).min(1), name: z.string(), unreadCount: z.number().int().nonnegative() })),
});
const messageMetadata = z.object({
  id, accountId: z.string(), mailboxPath: z.array(z.string()).min(1),
  subject: z.string(), sender: z.string(), dateSent: z.string().nullable(), dateReceived: z.string().nullable(),
  isRead: z.boolean(), isFlagged: z.boolean(),
});
const pageResult = z.object({
  items: z.array(messageMetadata).max(100), scanned: z.number().int().min(0).max(1000),
  offset: z.number().int().nonnegative(), nextOffset: z.number().int().nonnegative().nullable(),
  truncated: z.boolean(), complete: z.boolean(), order: z.literal("mail-app"),
  scope: z.object({ account: z.string().nullable(), mailbox: z.union([mailbox, z.null()]) }),
});
const messageResult = messageMetadata.extend({
  content: z.string().max(50_000), contentTruncated: z.boolean(), contentCharacters: z.number().int().nonnegative(),
  to: z.array(z.string()), cc: z.array(z.string()),
});
const unreadResult = z.object({
  unreadCount: z.number().int().nonnegative(),
  mailboxes: z.array(z.object({ accountId: z.string(), mailboxPath: z.array(z.string()), unreadCount: z.number().int().nonnegative() })),
  note: z.string(),
});
const draftSnapshot = z.object({
  draftId: id, accountId: z.string().min(1), from: z.string().min(1),
  to: z.array(z.string()), cc: z.array(z.string()), bcc: z.array(z.string()),
  subject: z.string(), body: z.string().max(50_000),
  attachmentsVerified: z.boolean(), attachmentNames: z.array(z.string()),
});
type DraftSnapshot = z.infer<typeof draftSnapshot>;
const createdDraft = z.object({
  draftId: id, accountId: z.string(), status: z.literal("draft_created"),
  review: draftSnapshot.nullable(), verificationError: z.string().nullable(), message: z.string(),
});
const sendResult = z.object({
  draftId: id, status: z.enum(["submitted", "not_accepted", "unknown"]),
  deliveryVerified: z.literal(false), message: z.string(),
});
const replyResult = z.object({
  draftId: id, accountId: z.string(), status: z.literal("native_reply_opened"),
  manualSendOnly: z.literal(true), message: z.string(),
});
const propertyResult = z.object({
  messageId: id, accountId: z.string(), mailboxPath: z.array(z.string()), status: z.literal("verified"), value: z.boolean(),
});
const moveResult = z.object({
  operation: z.enum(["move_to_trash_mailbox", "move_message"]),
  status: z.enum(["verified_in_destination", "submitted_unverified"]),
  destination: z.object({ accountId: z.string(), mailboxPath: z.array(z.string()), messageId: id.nullable() }),
  message: z.string(),
});

type OwnedDraft = { accountId: string; initialBody: string; state: "draft" | "sending" | "submitted" | "unknown" };
type ReviewTicket = { draftId: number; snapshot: DraftSnapshot; expires: number };
function emailAddress(value: string) {
  const match = value.trim().match(/<([^<>]+)>$/);
  return (match ? match[1] : value).trim().toLowerCase();
}
function sameAddresses(left: string[], right: string[]) {
  return JSON.stringify(left.map(emailAddress).sort()) === JSON.stringify(right.map(emailAddress).sort());
}

/** Construction and MCP tool discovery never access Mail. */
export class MailService {
  private readonly bridge: MailBridge;
  private readonly drafts = new Map<number, OwnedDraft>();
  private readonly tickets = new Map<string, ReviewTicket>();
  private readonly context = new AsyncLocalStorage<CallContext>();

  constructor(public readonly policy: MailPolicy, bridge?: MailBridge, private readonly now: () => number = Date.now) {
    this.bridge = bridge ?? createBridge(policy);
  }
  withContext<T>(context: CallContext, handler: () => Promise<T>): Promise<T> {
    return this.context.run(context, handler);
  }
  private async call<T>(operation: string, args: Record<string, unknown>, output: z.ZodType<T>): Promise<T> {
    const result = await this.bridge.call(operation, args, this.context.getStore());
    const parsed = output.safeParse(result);
    if (!parsed.success) throw new MailError("INVALID_MAIL_DATA", "The Mail response did not match the expected structure. A write outcome may be unknown; inspect Mail before retrying.");
    return parsed.data;
  }
  listAccounts(input: unknown = {}) { return this.call("list_accounts", schemas.list_accounts.parse(input), accountResult); }
  listMailboxes(input: unknown = {}) { return this.call("list_mailboxes", schemas.list_mailboxes.parse(input), mailboxResult); }
  listMessages(input: unknown) { return this.call("list_messages", schemas.list_messages.parse(input), pageResult); }
  getMessage(input: unknown) { return this.call("get_message", schemas.get_message.parse(input), messageResult); }
  searchMessages(input: unknown) { return this.call("search_messages", schemas.search_messages.parse(input), pageResult); }
  getUnreadCount(input: unknown = {}) { return this.call("get_unread_count", schemas.get_unread_count.parse(input), unreadResult); }

  private ownedDraft(draftId: number): OwnedDraft {
    const draft = this.drafts.get(draftId);
    if (!draft) throw new MailError("DRAFT_NOT_OWNED", "Only new plain-text compose sessions created by this running server can be sent. Stored drafts and native reply drafts must be sent in Mail.");
    if (draft.state !== "draft") throw new MailError("SEND_ALREADY_ATTEMPTED", "A send was already attempted for this draft. Inspect Outbox and Sent; automatic retries are disabled.");
    return draft;
  }
  private invalidateTickets(draftId: number): void {
    for (const [token, ticket] of this.tickets) {
      if (ticket.draftId === draftId || ticket.expires <= this.now()) this.tickets.delete(token);
    }
  }
  private review(snapshot: DraftSnapshot, owned: OwnedDraft, creationProblem: string | null = null) {
    this.invalidateTickets(snapshot.draftId);
    let reason: string | null = creationProblem;
    if (snapshot.accountId !== owned.accountId) reason = "The draft account differs from its creation account.";
    else if (snapshot.body.length === 0) reason = "An empty body cannot be distinguished from Mail's unreadable compose-body response.";
    else if (!snapshot.to.length) reason = "The draft has no To recipients.";
    else if (!snapshot.attachmentsVerified) reason = "Mail cannot expose attachment state for this composer.";
    else if (snapshot.attachmentNames.length > 0) reason = "Automatic sending supports plain-text drafts without attachments only.";
    if (reason) return { review: snapshot, sendable: false as const, reviewToken: null, verificationError: reason + " Review and send manually in Mail." };
    const reviewToken = randomUUID();
    const expires = this.now() + 10 * 60_000;
    this.tickets.set(reviewToken, { draftId: snapshot.draftId, snapshot, expires });
    return { review: snapshot, sendable: true as const, reviewToken, reviewExpiresAt: new Date(expires).toISOString(), verificationError: null };
  }
  async createDraft(input: unknown) {
    requireWrite(this.policy, undefined, false, false);
    const args = schemas.create_draft.parse(input);
    const created = await this.call("create_draft", args, createdDraft);
    const owned: OwnedDraft = { accountId: created.accountId, initialBody: args.body, state: "draft" };
    this.drafts.set(created.draftId, owned);
    if (!created.review) return { ...created, sendable: false, reviewToken: null };
    const review = created.review;
    if (review.draftId !== created.draftId) throw new MailError("INVALID_MAIL_DATA", "Mail returned a different compose session for review.");
    const matches = emailAddress(review.from) === emailAddress(args.from)
      && sameAddresses(review.to, args.to) && sameAddresses(review.cc, args.cc) && sameAddresses(review.bcc, args.bcc)
      && review.subject === args.subject && review.body.replace(/\r\n/g, "\n").startsWith(args.body.replace(/\r\n/g, "\n"));
    return { ...created, ...this.review(review, owned, matches ? null : "Mail's draft does not match the requested sender, recipients or text.") };
  }
  async getDraft(input: unknown) {
    const { draft_id } = schemas.get_draft.parse(input);
    const owned = this.ownedDraft(draft_id);
    const snapshot = await this.call("get_draft", { account: owned.accountId, draft_id }, draftSnapshot);
    if (snapshot.draftId !== draft_id) throw new MailError("DRAFT_CHANGED", "Mail returned a different compose session.");
    return this.review(snapshot, owned);
  }
  async sendDraft(input: unknown) {
    const args = schemas.send_draft.parse(input);
    requireWrite(this.policy, args.confirm, true);
    const owned = this.ownedDraft(args.draft_id);
    const ticket = this.tickets.get(args.review_token);
    if (!ticket || ticket.draftId !== args.draft_id || ticket.expires <= this.now()) {
      throw new MailError("REVIEW_REQUIRED", "Get and review this exact draft again. The token is missing, expired or was already used.");
    }
    this.invalidateTickets(args.draft_id);
    owned.state = "sending"; // Synchronous reservation prevents two concurrent sends.
    try {
      const result = await this.call("send_draft", {
        account: owned.accountId, draft_id: args.draft_id, confirm: true, expected: ticket.snapshot, review_expires_at: ticket.expires,
      }, sendResult);
      owned.state = result.status === "submitted" ? "submitted" : "unknown";
      return result;
    } catch (error) {
      const definitelyNotSent = error instanceof MailError && [
        "DRAFT_CHANGED", "DRAFT_UNVERIFIED", "DRAFT_NOT_FOUND", "ACCOUNT_NOT_FOUND", "SENDER_NOT_ALLOWED", "AMBIGUOUS_SENDER", "REVIEW_EXPIRED", "REQUEST_EXPIRED", "REQUEST_CANCELLED_BEFORE_START",
      ].includes(error.code);
      owned.state = definitelyNotSent ? "draft" : "unknown";
      throw error;
    }
  }
  createReplyDraft(input: unknown) {
    const args = schemas.create_reply_draft.parse(input);
    requireWrite(this.policy, args.confirm, true);
    return this.call("create_reply_draft", args, replyResult);
  }
  moveMessage(input: unknown) {
    const args = schemas.move_message.parse(input);
    requireWrite(this.policy, args.confirm);
    return this.call("move_message", args, moveResult);
  }
  markRead(input: unknown) {
    const args = schemas.mark_read.parse(input);
    requireWrite(this.policy, args.confirm);
    return this.call("mark_read", args, propertyResult);
  }
  flagMessage(input: unknown) {
    const args = schemas.flag_message.parse(input);
    requireWrite(this.policy, args.confirm);
    return this.call("flag_message", args, propertyResult);
  }
  deleteMessage(input: unknown) {
    const args = schemas.delete_message.parse(input);
    requireWrite(this.policy, args.confirm, true);
    return this.call("delete_message", args, moveResult);
  }
}

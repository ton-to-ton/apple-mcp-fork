const vm = require("node:vm");
const { runRequest } = require("../build/jxa.js");

function collection(values, { forbidEnumeration = false, onIndex = () => {} } = {}) {
  const result = function () {
    if (forbidEnumeration) throw new Error("Full message enumeration is forbidden in this fixture");
    return values;
  };
  Object.defineProperty(result, "length", { get: () => values.length });
  values.forEach((value, index) => Object.defineProperty(result, index, {
    get: () => { onIndex(index); return value; },
  }));
  result.byId = (id) => {
    const value = values.find((item) => item.id() === id);
    if (!value) throw new Error("Not found");
    return value;
  };
  result.push = (value) => values.push(value);
  return result;
}

function property(object, name, initial) {
  let value = initial;
  Object.defineProperty(object, name, { get: () => () => value, set: (next) => { value = next; } });
}
function recipient(address) { return { address: () => address }; }
function message(options = {}) {
  const settings = {
    id: 1, subject: "見積の確認", sender: "sender@example.test",
    received: "2026-12-14T03:00:00Z", content: "確認をお願いします。",
    read: false, flagged: false, ...options,
  };
  const result = {
    id: () => settings.id,
    subject: () => settings.subject,
    sender: () => settings.sender,
    dateSent: () => new Date(settings.received),
    dateReceived: () => new Date(settings.received),
    content: () => settings.content,
    messageId: () => "message-" + settings.id + "@example.test",
    toRecipients: () => [recipient("to@example.test")],
    ccRecipients: () => [],
    move: ({ to }) => { result.movedTo = to; },
  };
  property(result, "readStatus", settings.read);
  property(result, "flaggedStatus", settings.flagged);
  return result;
}
function mailbox(name, messages = [], children = [], options = {}) {
  return {
    name: () => name,
    mailboxes: collection(children),
    messages: collection(messages, options),
    unreadCount: () => messages.filter((entry) => !entry.readStatus()).length,
  };
}
function account(id, name, boxes, addresses = [id + "@example.test"], enabled = true) {
  return {
    id: () => id, name: () => name, enabled: () => enabled,
    emailAddresses: () => addresses, mailboxes: collection(boxes),
  };
}
function fixture({ accounts = [], attachmentsReadable = true, bodyReadable = true } = {}) {
  const outgoing = [];
  const stats = { appCalls: 0, makes: 0, sends: 0 };
  const app = {
    accounts: collection(accounts),
    outgoingMessages: collection(outgoing),
    ToRecipient: ({ address }) => recipient(address),
    CcRecipient: ({ address }) => recipient(address),
    BccRecipient: ({ address }) => recipient(address),
    OutgoingMessage: (props) => {
      stats.makes++;
      const draftId = 100 + outgoing.length;
      const to = [], cc = [], bcc = [];
      const draft = {
        id: () => draftId,
        toRecipients: collection(to), ccRecipients: collection(cc), bccRecipients: collection(bcc),
        mailAttachments: () => {
          if (!attachmentsReadable) throw new Error("Unsupported property");
          return [];
        },
        save: () => {},
        send: () => { stats.sends++; return true; },
      };
      property(draft, "subject", props.subject);
      property(draft, "content", bodyReadable ? props.content : "");
      property(draft, "sender", props.sender);
      property(draft, "visible", props.visible);
      return draft;
    },
  };
  const execute = vm.runInNewContext("(" + runRequest.toString() + ")", {
    Application: (name) => {
      if (name !== "com.apple.mail") throw new Error("Unexpected app");
      stats.appCalls++;
      return app;
    },
  });
  return {
    stats, app, outgoing,
    call: (operation, args = {}, policy = {}) => JSON.parse(execute(JSON.stringify({
      operation, args, allowWrites: false, confirmDestructive: false, ...policy,
    }))),
  };
}

module.exports = { collection, property, recipient, message, mailbox, account, fixture };

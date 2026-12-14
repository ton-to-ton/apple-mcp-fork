const test = require("node:test");
const assert = require("node:assert/strict");
const { createBridge } = require("../build/bridge.js");
const { MailService } = require("../build/service.js");
const { JXA_PROGRAM } = require("../build/jxa.js");

const policy = { allowWrites: true, confirmDestructive: false };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function runner() {
  const calls = [];
  const execute = (file, args, options, callback) => {
    const call = { file, args, options, callback, payload: null, killed: 0 };
    calls.push(call);
    return {
      stdin: {
        once: () => {},
        end: (input) => { call.payload = JSON.parse(input); },
      },
      kill: () => {
        call.killed++;
        const error = Object.assign(new Error("stopped"), { killed: true, signal: "SIGKILL" });
        setImmediate(() => callback(error, "", ""));
      },
    };
  };
  return { calls, execute };
}
function finish(call, value = {}) { call.callback(null, JSON.stringify({ ok: true, result: value }), ""); }

test("bridge sends private data through stdin, uses a fixed program and bounds execution", async () => {
  const mock = runner();
  const bridge = createBridge(policy, mock.execute);
  const pending = bridge.call("create_draft", { body: "private-fixture-body-49387", account: "work" });
  await tick();
  const call = mock.calls[0];
  assert.equal(call.file, "/usr/bin/osascript");
  assert.deepEqual(call.args, ["-l", "JavaScript", "-e", JXA_PROGRAM]);
  assert.equal(call.args.join(" ").includes("private-fixture-body-49387"), false);
  assert.equal(call.payload.args.body, "private-fixture-body-49387");
  assert.equal(call.payload.allowWrites, true);
  assert.ok(call.options.timeout > 0 && call.options.timeout <= 30_000);
  assert.equal(call.options.killSignal, "SIGKILL");
  assert.equal(call.options.shell, undefined);
  finish(call, { fixture: true });
  assert.deepEqual(await pending, { fixture: true });
});

test("app operations are serialized even across bridge instances", async () => {
  const mock = runner();
  const one = createBridge(policy, mock.execute);
  const two = createBridge(policy, mock.execute);
  const first = one.call("list_accounts");
  const second = two.call("list_mailboxes");
  await tick();
  assert.equal(mock.calls.length, 1);
  finish(mock.calls[0], { first: true });
  await first;
  await tick();
  assert.equal(mock.calls.length, 2);
  finish(mock.calls[1], { second: true });
  await second;
});

test("cancelled queued writes never reach the child process", async () => {
  const mock = runner();
  const bridge = createBridge(policy, mock.execute);
  const blocker = bridge.call("list_accounts");
  const controller = new AbortController();
  const queued = bridge.call("create_draft", { body: "fixture" }, { signal: controller.signal });
  const rejected = assert.rejects(queued, { code: "REQUEST_CANCELLED_BEFORE_START" });
  await tick();
  controller.abort();
  finish(mock.calls[0]);
  await blocker;
  await rejected;
  assert.equal(mock.calls.length, 1);
});

test("expired requests never spawn a native process", async () => {
  const mock = runner();
  const bridge = createBridge(policy, mock.execute);
  await assert.rejects(() => bridge.call("create_draft", {}, { deadline: Date.now() - 1 }), { code: "REQUEST_EXPIRED" });
  assert.equal(mock.calls.length, 0);
});

test("in-flight cancellation kills the child and reports an uncertain write outcome", async () => {
  const mock = runner();
  const bridge = createBridge(policy, mock.execute);
  const controller = new AbortController();
  const pending = bridge.call("send_draft", {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, { code: "REQUEST_CANCELLED" });
  await tick();
  controller.abort();
  await rejected;
  assert.equal(mock.calls[0].killed, 1);
});

test("invalid JSON and malformed envelopes are not treated as successful tool results", async () => {
  const mock = runner();
  const bridge = createBridge(policy, mock.execute);
  for (const output of ["not JSON", JSON.stringify({ ok: "yes", result: {} })]) {
    const pending = bridge.call("list_accounts");
    const rejected = assert.rejects(pending, { code: "INVALID_BRIDGE_OUTPUT" });
    await tick();
    mock.calls[mock.calls.length - 1].callback(null, output, "");
    await rejected;
  }
});

test("MCP request cancellation and admission deadline propagate through the service", async () => {
  const controller = new AbortController();
  const context = { signal: controller.signal, deadline: Date.now() + 3000 };
  let seen;
  const mail = new MailService(policy, {
    call: async (_operation, _args, passed) => { seen = passed; return { accounts: [] }; },
  });
  await mail.withContext(context, () => mail.listAccounts());
  assert.equal(seen, context);
});

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createNativeHost, NativeHostError } = require("../build/native-host.js");

const READ_REQUEST = { operation: "list_calendars", params: {}, allowWrites: false };
const WRITE_REQUEST = { operation: "create_event", params: {}, allowWrites: true };

async function fixture(run) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "calendar-native-test-"));
  const bundlePath = path.join(root, "Helper app.app");
  await fsp.mkdir(path.join(bundlePath, "Contents", "MacOS"), { recursive: true });
  await fsp.writeFile(path.join(bundlePath, "Contents", "MacOS", "calendar-helper"), "test fixture", { mode: 0o700 });
  await fsp.writeFile(path.join(bundlePath, "Contents", "Info.plist"), "test fixture", { mode: 0o600 });
  const create = (executeFile, extra = {}) => createNativeHost({
    platform: "darwin", bundlePath, tempRoot: root, executeFile, ...extra,
  });
  try {
    await run({ root, bundlePath, create });
    assert.deepEqual(await fsp.readdir(root), ["Helper app.app"], "temporary request files must be removed");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

function requestPaths(args) {
  return {
    requestPath: args[args.indexOf("--request") + 1],
    responsePath: args[args.indexOf("--response") + 1],
  };
}

function writeResponse(args, response) {
  fs.writeFileSync(requestPaths(args).responsePath, JSON.stringify(response), { mode: 0o600 });
}

test("LaunchServices uses a signed app identity and private JSON files, not request data in argv", async () => {
  await fixture(async ({ bundlePath, create }) => {
    let observed;
    const params = { summary: 'Team meeting "日本語"', description: "Private meeting details" };
    const host = create((command, args, options, callback) => {
      const paths = requestPaths(args);
      observed = { command, args, options, paths, request: JSON.parse(fs.readFileSync(paths.requestPath, "utf8")) };
      assert.equal(fs.statSync(path.dirname(paths.requestPath)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(paths.requestPath).mode & 0o777, 0o600);
      assert.equal(path.dirname(paths.requestPath), path.dirname(paths.responsePath));
      writeResponse(args, { ok: true, data: { calendarId: "calendar-fixture", created: true } });
      callback(null, "ignored stdout", "ignored stderr");
    });
    const before = Date.now();
    const result = await host({ ...WRITE_REQUEST, params, expiresAt: "2000-01-01T00:00:00Z" });
    assert.deepEqual(result, { calendarId: "calendar-fixture", created: true });
    assert.equal(observed.command, "/usr/bin/open");
    assert.deepEqual(observed.args.slice(0, 4), ["-n", "-W", bundlePath, "--args"]);
    assert.deepEqual(observed.request.params, params);
    assert.equal(observed.request.allowWrites, true);
    assert.ok(Date.parse(observed.request.expiresAt) >= before + 59_000, "transport must own the deadline");
    assert.equal(observed.args.join(" ").includes(params.description), false);
    assert.equal(observed.options.signal.aborted, false);
    assert.equal(fs.existsSync(path.dirname(observed.paths.requestPath)), false);
  });
});

test("ordinary consent denial is returned as a known helper error", async () => {
  await fixture(async ({ create }) => {
    const host = create((_command, args, _options, callback) => {
      writeResponse(args, { ok: false, error: { code: "ACCESS_DENIED", message: "Calendar access was not granted." } });
      callback(null, "", "");
    });
    await assert.rejects(host(READ_REQUEST), (error) => {
      assert.ok(error instanceof NativeHostError);
      assert.equal(error.code, "ACCESS_DENIED");
      assert.equal(error.outcomeUnknown, false);
      return true;
    });
  });
});

test("write transport failures never advertise safe retries or echo subprocess output", async () => {
  await fixture(async ({ create }) => {
    let calls = 0;
    const host = create((_command, _args, _options, callback) => {
      calls++;
      callback(Object.assign(new Error("private subprocess detail"), { code: 1 }), "private stdout", "private stderr");
    });
    await assert.rejects(host(WRITE_REQUEST), (error) => {
      assert.equal(error.code, "HELPER_LAUNCH_FAILED");
      assert.equal(error.outcomeUnknown, true);
      assert.match(error.message, /check the calendar before trying again/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(calls, 1, "writes must not be retried automatically");
  });
});

test("normal launch without a response is a transport failure", async () => {
  await fixture(async ({ create }) => {
    const host = create((_command, _args, _options, callback) => callback(null, "", ""));
    await assert.rejects(host(WRITE_REQUEST), (error) => error.code === "HELPER_NO_RESPONSE" && error.outcomeUnknown);
  });
});

test("invalid and incomplete native response envelopes are rejected", async () => {
  await fixture(async ({ create }) => {
    for (const response of ["not JSON", JSON.stringify({ ok: true }), JSON.stringify({ ok: false, error: "bad" })]) {
      const host = create((_command, args, _options, callback) => {
        fs.writeFileSync(requestPaths(args).responsePath, response, { mode: 0o600 });
        callback(null, "", "");
      });
      await assert.rejects(host(READ_REQUEST), (error) => error.code === "INVALID_RESPONSE" && !error.outcomeUnknown);
    }
  });
});

test("response reads do not follow symbolic links", async () => {
  await fixture(async ({ create, bundlePath }) => {
    const host = create((_command, args, _options, callback) => {
      fs.symlinkSync(path.join(bundlePath, "Contents", "Info.plist"), requestPaths(args).responsePath);
      callback(null, "", "");
    });
    await assert.rejects(host(READ_REQUEST), (error) => error.code === "INVALID_RESPONSE");
    assert.equal(await fsp.readFile(path.join(bundlePath, "Contents", "Info.plist"), "utf8"), "test fixture");
  });
});

test("timeouts abort the open waiter and remove the request watched by the helper", async () => {
  await fixture(async ({ create }) => {
    let seen;
    const host = create((_command, args, options, _callback) => {
      seen = { ...requestPaths(args), signal: options.signal };
      // Simulates waiting for normal user consent. No real process is started.
    });
    await assert.rejects(host(WRITE_REQUEST, { timeoutMs: 40 }), (error) => {
      assert.equal(error.code, "REQUEST_TIMEOUT");
      assert.equal(error.outcomeUnknown, true);
      return true;
    });
    assert.equal(seen.signal.aborted, true);
    assert.equal(fs.existsSync(seen.requestPath), false);
  });
});

test("caller cancellation removes pending request files and reports write outcome uncertainty", async () => {
  await fixture(async ({ create }) => {
    const controller = new AbortController();
    let seen;
    const host = create((_command, args, options, _callback) => {
      seen = { ...requestPaths(args), signal: options.signal };
      queueMicrotask(() => controller.abort());
    });
    await assert.rejects(host(WRITE_REQUEST, { signal: controller.signal }), (error) => error.code === "REQUEST_CANCELLED" && error.outcomeUnknown);
    assert.equal(seen.signal.aborted, true);
    assert.equal(fs.existsSync(seen.requestPath), false);
  });
});

test("pre-launch validation and cancellation make no app calls", async () => {
  await fixture(async ({ create, root }) => {
    let calls = 0;
    const execute = () => { calls++; };
    const host = create(execute);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(host(WRITE_REQUEST, { signal: controller.signal }), (error) => error.code === "REQUEST_CANCELLED" && !error.outcomeUnknown);
    await assert.rejects(host({ ...WRITE_REQUEST, allowWrites: false }), (error) => error.code === "WRITE_DISABLED" && !error.outcomeUnknown);
    await assert.rejects(host(READ_REQUEST, { timeoutMs: 120_001 }), (error) => error.code === "INVALID_CONFIGURATION");
    await assert.rejects(host({ ...READ_REQUEST, params: { text: "x".repeat(256 * 1024) } }), (error) => error.code === "REQUEST_TOO_LARGE");
    await assert.rejects(create(execute, { platform: "linux" })(READ_REQUEST), (error) => error.code === "UNSUPPORTED_PLATFORM");
    await assert.rejects(create(execute, { bundlePath: path.join(root, "missing.app") })(READ_REQUEST), (error) => error.code === "HELPER_NOT_BUILT");
    assert.equal(calls, 0);
  });
});

test("the helper can explicitly report an uncertain native write outcome", async () => {
  await fixture(async ({ create }) => {
    const host = create((_command, args, _options, callback) => {
      writeResponse(args, { ok: false, error: { code: "SAVE_FAILED", message: "Verify the result before retrying.", outcomeUnknown: true } });
      callback(null, "", "");
    });
    await assert.rejects(host(WRITE_REQUEST), (error) => error.code === "SAVE_FAILED" && error.outcomeUnknown);
  });
});

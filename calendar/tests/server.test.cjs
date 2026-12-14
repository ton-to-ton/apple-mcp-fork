const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createServer } = require('../build/server.js');
const { CalendarService } = require('../build/eventkit.js');
const { parsePolicy, DEFAULT_POLICY } = require('../build/policy.js');
const { NativeHostError } = require('../build/native-host.js');

const CREATE = { calendar_id: 'cal-work', summary: '会議', all_day: false, start_date: '2026-12-15T14:30:00+09:00', end_date: '2026-12-15T15:30:00+09:00' };
const RANGE = { from_date: '2026-12-15T00:00:00+09:00', to_date: '2026-12-16T00:00:00+09:00' };

async function clientFor(t, policy, runNative) {
  const server = createServer(policy, { runNative });
  const client = new Client({ name: 'calendar-offline-tests', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await Promise.allSettled([client.close(), server.close()]); });
  return client;
}

test('startup defaults to read-only and rejects ineffective or conflicting flags', () => {
  assert.deepEqual(parsePolicy([]), { allowWrites: false, confirmDestructive: false });
  assert.deepEqual(parsePolicy(['--read-only']), { allowWrites: false, confirmDestructive: false });
  assert.deepEqual(parsePolicy(['--allow-writes', '--confirm-destructive']), { allowWrites: true, confirmDestructive: true });
  for (const args of [['--read-only', '--allow-writes'], ['--confirm-destructive'], ['--allow-write']]) {
    assert.throws(() => parsePolicy(args));
  }
});

test('default MCP registration exposes only read tools and performs no native call', async t => {
  let calls = 0;
  const client = await clientFor(t, DEFAULT_POLICY, async () => { calls++; return {}; });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_event', 'list_all_events', 'list_calendars', 'list_events', 'search_events']);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.equal(calls, 0);
});

test('service-level policy also rejects every write before dispatch', async () => {
  let calls = 0;
  const service = new CalendarService(DEFAULT_POLICY, async () => { calls++; return {}; });
  for (const tool of ['create_event', 'update_event', 'delete_event']) {
    await assert.rejects(service.invoke(tool, {}), { code: 'READ_ONLY' });
  }
  assert.equal(calls, 0);
});

test('explicit opt-in registers all write tools with mutation annotations', async t => {
  const client = await clientFor(t, parsePolicy(['--allow-writes']), async () => ({}));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  for (const name of ['create_event', 'update_event', 'delete_event']) {
    const tool = tools.find(item => item.name === name);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.openWorldHint, true);
  }
});

test('read results preserve distinct accounts with identical titles and times', async t => {
  let received;
  const records = [
    { event_id: 'event-a', calendar_id: 'cal-a', summary: '定例', start_date: CREATE.start_date, end_date: CREATE.end_date },
    { event_id: 'event-b', calendar_id: 'cal-b', summary: '定例', start_date: CREATE.start_date, end_date: CREATE.end_date },
  ];
  const client = await clientFor(t, DEFAULT_POLICY, async request => { received = request; return { events: records, truncated: false }; });
  const result = await client.callTool({ name: 'list_all_events', arguments: RANGE });
  assert.deepEqual(result.structuredContent.data.events, records);
  assert.equal(received.operation, 'list_events');
  assert.equal(received.allowWrites, false);
  assert.equal(received.params.from_date, RANGE.from_date);
  assert.equal(received.params.to_date, RANGE.to_date);
});

test('exact calendar identity and cancellation signal reach the native transport', async () => {
  let received, options;
  const service = new CalendarService(DEFAULT_POLICY, async (request, nativeOptions) => { received = request; options = nativeOptions; return {}; });
  const controller = new AbortController();
  await service.invoke('list_events', { ...RANGE, calendar_id: 'cal-google-work' }, controller.signal);
  assert.deepEqual(received.params.calendar_ids, ['cal-google-work']);
  assert.equal(received.params.calendar_id, undefined);
  assert.equal(options.signal, controller.signal);
});

test('invalid datetimes are rejected before the fake native helper receives a request', async () => {
  let calls = 0;
  const service = new CalendarService(parsePolicy(['--allow-writes']), async () => { calls++; return {}; });
  await assert.rejects(service.invoke('create_event', { ...CREATE, start_date: '2026-12-15 14:30' }));
  await assert.rejects(service.invoke('create_event', { ...CREATE, start_date: '2026-02-30T14:30:00+09:00' }));
  assert.equal(calls, 0);
});

test('create sends the original offset strings and returns the native saved snapshot', async t => {
  let received;
  const snapshot = { event_id: 'saved-event', calendar_id: CREATE.calendar_id, summary: CREATE.summary, start_date: CREATE.start_date };
  const client = await clientFor(t, parsePolicy(['--allow-writes']), async request => { received = request; return { operation: 'created', event: snapshot }; });
  const result = await client.callTool({ name: 'create_event', arguments: { ...CREATE, alert_minutes: 30 } });
  assert.equal(received.allowWrites, true);
  assert.equal(received.params.start_date, CREATE.start_date);
  assert.equal(received.params.end_date, CREATE.end_date);
  assert.deepEqual(received.params.alert_minutes, [30]);
  assert.deepEqual(result.structuredContent.data.event, snapshot);
});

test('delete requires literal confirmation and exact IDs, then preserves the deleted snapshot', async () => {
  let calls = 0;
  const saved = { deleted: true, event: { event_id: 'event-1', calendar_id: 'cal-work' } };
  const service = new CalendarService(parsePolicy(['--allow-writes']), async request => { calls++; assert.equal(request.params.confirm, true); return saved; });
  await assert.rejects(service.invoke('delete_event', { event_id: 'event-1', calendar_id: 'cal-work' }));
  await assert.rejects(service.invoke('delete_event', { summary: '定例', confirm: true }));
  assert.equal(calls, 0);
  assert.deepEqual(await service.invoke('delete_event', { event_id: 'event-1', calendar_id: 'cal-work', confirm: true }), saved);
  assert.equal(calls, 1);
});

test('optional destructive-confirmation mode also gates updates', async () => {
  let calls = 0;
  const service = new CalendarService(parsePolicy(['--allow-writes', '--confirm-destructive']), async request => { calls++; assert.equal(request.params.confirm, undefined); return {}; });
  const update = { event_id: 'event-1', calendar_id: 'cal-work', description: '' };
  await assert.rejects(service.invoke('update_event', update), { code: 'CONFIRMATION_REQUIRED' });
  assert.equal(calls, 0);
  await service.invoke('update_event', { ...update, confirm: true });
  assert.equal(calls, 1);
});

test('native recurring-write rejection remains an actionable error and is never retried', async t => {
  let calls = 0;
  const client = await clientFor(t, parsePolicy(['--allow-writes']), async () => {
    calls++;
    throw new NativeHostError('RECURRING_WRITE_UNSUPPORTED', 'Use Calendar.app to choose the occurrence or series.');
  });
  const result = await client.callTool({ name: 'update_event', arguments: { event_id: 'series-1', calendar_id: 'cal-work', description: '' } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, 'RECURRING_WRITE_UNSUPPORTED');
  assert.equal(result.structuredContent.error.outcome_unknown, false);
  assert.equal(calls, 1);
});

test('write timeout is reported as unknown outcome without automatic retry', async t => {
  let calls = 0;
  const client = await clientFor(t, parsePolicy(['--allow-writes']), async () => {
    calls++;
    throw new NativeHostError('NATIVE_TIMEOUT', 'Read existing records before retrying.', true);
  });
  const result = await client.callTool({ name: 'create_event', arguments: CREATE });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.outcome_unknown, true);
  assert.equal(calls, 1);
});

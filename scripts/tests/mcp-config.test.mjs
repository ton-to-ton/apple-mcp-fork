import assert from 'node:assert/strict';
import test from 'node:test';
import { createConfig } from '../mcp-config.mjs';

test('default config enables only Mail and Calendar in read-only mode', () => {
  const config = createConfig([], '/tmp/checkout with spaces', '/opt/node/bin/node');
  assert.deepEqual(Object.keys(config.mcpServers), ['apple-mail', 'apple-calendar']);
  for (const module of ['mail', 'calendar']) {
    assert.deepEqual(config.mcpServers[`apple-${module}`], {
      command: '/opt/node/bin/node',
      args: [`/tmp/checkout with spaces/${module}/build/index.js`, '--read-only'],
    });
  }
});

test('Mail write opt-in does not enable Calendar writes', () => {
  const config = createConfig(['--allow-mail-writes']);
  assert.equal(config.mcpServers['apple-mail'].args[1], '--allow-writes');
  assert.equal(config.mcpServers['apple-calendar'].args[1], '--read-only');
});

test('Calendar write opt-in does not enable Mail writes', () => {
  const config = createConfig(['--allow-calendar-writes']);
  assert.equal(config.mcpServers['apple-mail'].args[1], '--read-only');
  assert.equal(config.mcpServers['apple-calendar'].args[1], '--allow-writes');
});

test('unknown options fail rather than silently enabling a different mode', () => {
  assert.throws(() => createConfig(['--allow-write']), /Unknown option/);
});

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkoutRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allowedOptions = new Set(['--allow-mail-writes', '--allow-calendar-writes']);

export function createConfig(args = [], root = checkoutRoot, node = process.execPath) {
  for (const arg of args) {
    if (!allowedOptions.has(arg)) throw new Error(`Unknown option: ${arg}`);
  }
  const mcpServers = {};
  for (const module of ['mail', 'calendar']) {
    mcpServers[`apple-${module}`] = {
      command: node,
      args: [
        resolve(root, module, 'build/index.js'),
        args.includes(`--allow-${module}-writes`) ? '--allow-writes' : '--read-only',
      ],
    };
  }
  return { mcpServers };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const config = createConfig(process.argv.slice(2));
    for (const [name, server] of Object.entries(config.mcpServers)) {
      if (!existsSync(server.args[0])) throw new Error(`Build ${name} before generating configuration.`);
    }
    if (process.platform === 'darwin' && !existsSync(resolve(checkoutRoot, 'calendar/build/AppleMCPCalendarHelper.app'))) {
      throw new Error('Build the Calendar native helper before generating configuration.');
    }
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

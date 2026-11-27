import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { startReplay } from './server.ts';

const { values, positionals } = parseArgs({
  options: {
    port: { type: 'string', default: '4100' },
    variant: { type: 'string' },
  },
  allowPositionals: true,
});
if (positionals.length !== 1 || !/^\d+$/.test(values.port)) {
  throw new Error('Usage: pnpm replay <manifest.json> [--port 4100] [--variant updated]');
}

const replay = await startReplay(pathToFileURL(resolve(positionals[0])), {
  port: Number(values.port),
  variant: values.variant,
});
console.log(new URL(replay.entryPath, replay.origin).href);

async function stop() {
  await replay.close();
  console.log(`Replay handled ${replay.requestCount()} HTTP requests.`);
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCli } from './cli.ts';

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    write: (text) => { process.stdout.write(text); },
    async launchWorker(job) {
      const args = [
        fileURLToPath(import.meta.url), '_scan', job.subscriptionId, job.scanRunId, '--db', job.dbPath,
      ];
      if (job.replayOrigin) args.push('--replay', job.replayOrigin);
      if (job.mock429) args.push('--mock-429');
      if (job.liveModel) args.push('--live-model');
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.once('error', reject);
        child.once('spawn', () => {
          child.unref();
          resolve();
        });
      });
    },
  });
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'Unknown CLI error.') + '\n');
  process.exitCode = 1;
}

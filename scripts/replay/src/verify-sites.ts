import { developmentSitesUrl } from './paths.ts';
import { verifyRecordedSites } from './site-acceptance.ts';

try {
  const [mode, ...extraArgs] = process.argv.slice(2);
  if (extraArgs.length || (mode !== undefined && mode !== '--dev-set')) {
    throw new Error('Usage: verify-sites [--dev-set]');
  }
  await verifyRecordedSites(developmentSitesUrl, mode === '--dev-set' ? 8 : 4);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

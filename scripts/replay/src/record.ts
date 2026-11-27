import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { developmentSitesUrl } from './paths.ts';
import { recordSite, type CapturePlan } from './recorder.ts';

const [planPath, ...rest] = process.argv.slice(2);
if (!planPath || rest.length > 0) throw new Error('Usage: pnpm record <capture-plan.json>');

const plan: CapturePlan = JSON.parse(await readFile(planPath, 'utf8'));
const root = fileURLToPath(developmentSitesUrl);
console.log(await recordSite(plan, root));

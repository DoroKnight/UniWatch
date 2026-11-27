import { existsSync } from 'node:fs';

const fixtureRoot = new URL('../../../fixtures/dev-replay/', import.meta.url);

export const developmentSitesUrl = new URL('sites/', fixtureRoot);
export const syntheticManifestUrl = new URL('synthetic/manifest.json', fixtureRoot);

export function hasRecordedBodies(siteDirectory: URL): boolean {
  return existsSync(new URL('bodies/', siteDirectory));
}

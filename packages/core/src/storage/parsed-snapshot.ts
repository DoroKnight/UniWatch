import type { ParsedAcquisitionResult } from '../parse/parsed-acquisition.ts';
import { commitAcquisition, type TrackerDatabase } from './sqlite-store.ts';

export function commitParsedAcquisition(
  db: TrackerDatabase,
  scanRunId: string,
  result: ParsedAcquisitionResult,
  finishedAt: string,
  materials?: Parameters<typeof commitAcquisition>[1]['materials'],
  supplementalCoverage?: Parameters<typeof commitAcquisition>[1]['coverage'],
): void {
  const { status, coverage, window } = result;
  if (status !== 'acquired' && status !== 'partial_acquired') {
    throw new Error('A completed parsed acquisition is required.');
  }
  commitAcquisition(db, {
    scanRunId, status, finishedAt, window,
    coverage: {
      ...coverage,
      failedChannels: coverage.failedChannels.map((task) => ({ ...task })),
      failedTasks: coverage.failedTasks.map((task) => ({ ...task })),
      skippedTasks: coverage.skippedTasks.map((task) => ({ ...task })),
      ...supplementalCoverage,
    },
    materials: materials ?? result.notices.map(({ originalUrl, ...payload }) => ({
      key: originalUrl, originalUrl, payload,
    })),
  });
}

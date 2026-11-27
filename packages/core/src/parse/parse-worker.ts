import { parentPort } from 'node:worker_threads';
import { parseDetailPage, type ParsedDetailPage } from './detail-parser.ts';
import { parseListPage, type ParsedListPage, type ParseListPageInput } from './list-parser.ts';

export type ParseTask =
  | { readonly kind: 'list'; readonly input: ParseListPageInput }
  | { readonly kind: 'detail'; readonly input: Parameters<typeof parseDetailPage>[0] };

export type ParseResult = ParsedListPage | ParsedDetailPage;
export type ParseRequest = ParseTask & { readonly id: number };
export type ParseResponse =
  | { readonly id: number; readonly value: ParseResult }
  | { readonly id: number; readonly error: string };

const port = parentPort;
if (!port) throw new Error('The parse worker requires a parent thread.');

port.on('message', (request: ParseRequest) => {
  const { id } = request;
  let result: ParseResponse;
  try {
    const value = request.kind === 'list' ? parseListPage(request.input) : parseDetailPage(request.input);
    result = { id, value };
  } catch (error) {
    result = { id, error: error instanceof Error ? error.message : 'Parsing failed.' };
  }
  port.postMessage(result);
});

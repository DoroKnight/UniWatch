import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createDeterministicDigestModel,
  createModelFromEnv,
  type DigestModel,
} from '@uni-watch/core';

export interface CliModelOptions {
  readonly replayOrigin?: string;
  readonly mock429?: boolean;
  readonly liveModel?: boolean;
}

export function loadDotEnvIfPresent(): void {
  const envPath = resolve('.env');
  if (!existsSync(envPath)) return;
  let content: string;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function mockModel(failWith429 = false): DigestModel {
  return {
    id: 'mock',
    async generate({ items }) {
      if (failWith429) throw Object.assign(new Error('Simulated rate limit'), { status: 429 });
      return {
        items: items.map(({ id, contentScope }) => ({
          id,
          decision: 'included',
          summary: contentScope === 'title_only'
            ? '本轮已记录标题，具体内容请核对原文。'
            : '本轮已收录此公告，办理条件请核对原文。',
        })),
      };
    },
  };
}

export function selectModel(options: CliModelOptions): DigestModel {
  if (options.mock429) return mockModel(true);
  if (options.replayOrigin && !options.liveModel) return mockModel(false);
  loadDotEnvIfPresent();
  const realModel = createModelFromEnv();
  if (realModel) return realModel;
  if (options.liveModel) {
    throw new Error('No LLM API key configured. Fill UNIWATCH_LLM_API_KEY (or GEMINI_API_KEY) in .env.');
  }
  return createDeterministicDigestModel();
}

import { expect, test } from 'vitest';
import {
  createGeminiModel,
  createModelFromEnv,
  createOpenAiCompatibleModel,
} from '../src/digest/llm-model.ts';
import type { DigestPrompt } from '../src/digest/prompt-pack.ts';

const samplePrompt: DigestPrompt = {
  instructions: 'Return JSON items.',
  preference: '奖学金',
  window: { start: '2026-11-20', end: '2026-11-22' },
  items: [
    { id: 'M1', title: '本科生奖学金申请', publishedAt: '2026-11-22', bodyText: '截止 2026-11-28。', contentScope: 'full_body' },
  ],
};

test('OpenAI-compatible adapter calls chat/completions, strips JSON fences, extracts fact cards, and propagates 429', async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let mode: 'digest' | 'fact' | '429' = 'digest';

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, headers, body });

    if (mode === '429') {
      return new Response('rate limit exceeded', { status: 429 });
    }
    const content = mode === 'digest'
      ? '```json\n{"items":[{"id":"M1","decision":"included","summary":"奖学金申请截止 2026-11-28。","focus":true}]}\n```'
      : '{"facts":{"deadline":"2026-11-28"},"keyPoints":["本科生奖学金 11 月 28 日截止"]}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const model = createOpenAiCompatibleModel({
    apiKey: 'sk-test-key',
    baseUrl: 'https://api.example.com/v1/',
    model: 'deepseek-chat',
    fetchImpl: fakeFetch,
  });

  expect(model.id).toBe('openai-compat:deepseek-chat');
  const draft = await model.generate(samplePrompt);
  expect(draft).toEqual({
    items: [{ id: 'M1', decision: 'included', summary: '奖学金申请截止 2026-11-28。', focus: true }],
  });
  expect(calls[0].url).toBe('https://api.example.com/v1/chat/completions');
  expect(calls[0].headers.authorization).toBe('Bearer sk-test-key');
  expect(calls[0].body.model).toBe('deepseek-chat');

  mode = 'fact';
  const card = await model.extractFactCard!({
    title: '本科生奖学金申请',
    publishedAt: '2026-11-22',
    chunkIndex: 0,
    totalChunks: 2,
    chunkText: '申请截止日期：2026-11-28。',
  });
  expect(card).toEqual({
    facts: { deadline: '2026-11-28' },
    keyPoints: ['本科生奖学金 11 月 28 日截止'],
  });

  mode = '429';
  await expect(model.generate(samplePrompt)).rejects.toMatchObject({ status: 429 });
});

test('Gemini native adapter calls generateContent and createModelFromEnv selects provider cleanly', async () => {
  let capturedUrl = '';
  let capturedKey = '';
  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedKey = new Headers(init?.headers).get('x-goog-api-key') ?? '';
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"items":[{"id":"M1","decision":"included","summary":"已核对。"}]}' }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const gemini = createGeminiModel({ apiKey: 'AIza-test', model: 'gemini-2.5-flash', fetchImpl: fakeFetch });
  expect(gemini.id).toBe('gemini:gemini-2.5-flash');
  await expect(gemini.generate(samplePrompt)).resolves.toEqual({
    items: [{ id: 'M1', decision: 'included', summary: '已核对。' }],
  });
  expect(capturedUrl).toContain('/models/gemini-2.5-flash:generateContent');
  expect(capturedKey).toBe('AIza-test');

  expect(createModelFromEnv({})).toBeUndefined();
  expect(createModelFromEnv({ UNIWATCH_LLM_API_KEY: 'sk-1', UNIWATCH_LLM_MODEL: 'qwen-plus' })?.id)
    .toBe('openai-compat:qwen-plus');
  expect(createModelFromEnv({ GEMINI_API_KEY: 'AIza-1', GEMINI_MODEL: 'gemini-2.5-pro' })?.id)
    .toBe('gemini:gemini-2.5-pro');
});

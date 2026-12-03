import { expect, test } from 'vitest';
import {
  createDeterministicDigestModel,
  createGeminiModel,
  createModelFromEnv,
  createOpenAiCompatibleModel,
  createTextCompletionDigestModel,
  isLoopbackBaseUrl,
} from '../src/digest/llm-model.ts';
import type { DigestMaterial, DigestPrompt } from '../src/digest/prompt-pack.ts';
import { validateDigestDraftWithGroups } from '../src/digest/validator.ts';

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

test('createDeterministicDigestModel sanitizes HTML/URLs, handles title_only, and passes validator', async () => {
  const model = createDeterministicDigestModel();
  expect(model.id).toBe('deterministic');
  expect(model.isExternalCloud).toBe(false);
  expect(model.extractFactCard).toBeUndefined();

  const materials: DigestMaterial[] = [
    {
      id: 'M1',
      title: '纯标题通知',
      publishedAt: '2026-11-22',
      effectiveAt: '2026-11-22',
      bodyText: '',
      contentScope: 'title_only',
      originalUrl: 'https://campus.example/1.htm',
      attachmentUrls: [],
      isNew: true,
      changes: [],
      archiveOnly: false,
      accessLevel: 'public',
    },
    {
      id: 'M2',
      title: '含链接与HTML正文通知',
      publishedAt: '2026-11-22',
      effectiveAt: '2026-11-22',
      bodyText: '<p>请于2026年11月28日前通过 [报名系统](https://portal.example.edu.cn/apply) 或 https://campus.example/form 提交材料。第二句说明。</p>',
      contentScope: 'full_body',
      originalUrl: 'https://campus.example/2.htm',
      attachmentUrls: [],
      isNew: true,
      changes: [],
      archiveOnly: false,
      accessLevel: 'authenticated',
    },
    {
      id: 'M3',
      title: '仅含裸链接正文通知',
      publishedAt: '2026-11-22',
      effectiveAt: '2026-11-22',
      bodyText: 'https://campus.example/only-link',
      contentScope: 'partial_body',
      originalUrl: 'https://campus.example/3.htm',
      attachmentUrls: [],
      isNew: true,
      changes: [],
      archiveOnly: false,
      accessLevel: 'public',
    },
  ];

  const draft = await model.generate({
    instructions: 'ignored',
    preference: '奖学金',
    window: { start: '2026-11-20', end: '2026-11-22' },
    items: materials.map(({ id, title, publishedAt, bodyText, contentScope }) => ({
      id,
      title,
      publishedAt,
      bodyText,
      contentScope,
    })),
  });

  const validated = validateDigestDraftWithGroups(draft, materials);
  expect(validated.decisions.get('M1')).toMatchObject({ decision: 'included', summary: '', focus: false });
  expect(validated.decisions.get('M2')?.summary).toBe('请于2026年11月28日前通过 报名系统 或 提交材料。');
  expect(validated.decisions.get('M3')?.summary).toBe('详见官方原文。');
});

test('createTextCompletionDigestModel resolves dynamic metadata, strips fences, extracts fact cards, and rejects non-JSON', async () => {
  let providerId = 'ollama';
  let external = false;
  let callIndex = 0;

  const model = createTextCompletionDigestModel({
    id: () => `${providerId}:qwen2.5`,
    isExternalCloud: () => external,
    complete: async ({ jsonMode }) => {
      expect(jsonMode).toBe(true);
      callIndex += 1;
      if (callIndex === 1) {
        return '```json\n{"items":[{"id":"M1","decision":"included","summary":"已整理。","focus":false}]}\n```';
      }
      if (callIndex === 2) {
        return '前缀说明 {"facts":{"deadline":"2026-11-30","ignored":123},"keyPoints":[" 按时提交 ", ""]} 尾注';
      }
      return 'plain text without json';
    },
  });

  expect(model.id).toBe('ollama:qwen2.5');
  expect(model.isExternalCloud).toBe(false);

  providerId = 'deepseek';
  external = true;
  expect(model.id).toBe('deepseek:qwen2.5');
  expect(model.isExternalCloud).toBe(true);

  await expect(model.generate(samplePrompt)).resolves.toEqual({
    items: [{ id: 'M1', decision: 'included', summary: '已整理。', focus: false }],
  });
  await expect(model.extractFactCard!({
    title: '通知',
    publishedAt: '2026-11-22',
    chunkIndex: 0,
    totalChunks: 1,
    chunkText: '截止 2026-11-30',
  })).resolves.toEqual({
    facts: { deadline: '2026-11-30' },
    keyPoints: ['按时提交'],
  });
  await expect(model.generate(samplePrompt)).rejects.toThrow('Model response did not contain valid JSON.');
});

test('isLoopbackBaseUrl, OpenAI/Gemini edge cases, env precedence, and deterministic formatting', async () => {
  expect(isLoopbackBaseUrl('http://localhost:11434/v1')).toBe(true);
  expect(isLoopbackBaseUrl('http://127.0.0.1:8080/v1')).toBe(true);
  expect(isLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
  expect(isLoopbackBaseUrl('https://api.deepseek.com/v1')).toBe(false);
  expect(isLoopbackBaseUrl('not-a-url')).toBe(false);

  let requestedUrl = '';
  const openAiLocal = createOpenAiCompatibleModel({
    apiKey: 'local',
    baseUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen2.5:7b',
    fetchImpl: async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  expect(openAiLocal.isExternalCloud).toBe(false);
  await expect(openAiLocal.generate(samplePrompt)).rejects.toThrow(/empty completion/i);
  expect(requestedUrl).toBe('http://127.0.0.1:11434/v1/chat/completions');

  const openAiServerErr = createOpenAiCompatibleModel({
    apiKey: 'sk-1',
    model: 'gpt-4o-mini',
    fetchImpl: async () => new Response('upstream error detail', { status: 500 }),
  });
  expect(openAiServerErr.isExternalCloud).toBe(true);
  await expect(openAiServerErr.generate(samplePrompt)).rejects.toMatchObject({
    status: 500,
    message: expect.stringContaining('upstream error detail'),
  });

  let geminiMode: 'fact' | 'empty' | '429' = 'fact';
  const geminiLocal = createGeminiModel({
    apiKey: 'AIza-local',
    baseUrl: 'http://localhost:9000/v1beta',
    fetchImpl: async () => {
      if (geminiMode === '429') return new Response('quota', { status: 429 });
      if (geminiMode === 'empty') {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [] } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"facts":{"location":"东上院100"},"keyPoints":["凭学生证入场"]}' }] } }],
      }), { status: 200 });
    },
  });
  expect(geminiLocal.isExternalCloud).toBe(false);
  await expect(geminiLocal.extractFactCard!({
    title: '讲座',
    publishedAt: '2026-11-22',
    chunkIndex: 0,
    totalChunks: 1,
    chunkText: '地点：东上院100',
  })).resolves.toEqual({
    facts: { location: '东上院100' },
    keyPoints: ['凭学生证入场'],
  });

  geminiMode = 'empty';
  await expect(geminiLocal.generate(samplePrompt)).rejects.toThrow(/empty completion/i);
  geminiMode = '429';
  await expect(geminiLocal.generate(samplePrompt)).rejects.toMatchObject({ status: 429 });

  expect(createModelFromEnv({
    OPENAI_API_KEY: 'sk-openai',
    OPENAI_BASE_URL: 'http://localhost:8000/v1',
    OPENAI_MODEL: 'gpt-custom',
  })).toMatchObject({ id: 'openai-compat:gpt-custom', isExternalCloud: false });

  expect(createModelFromEnv({
    UNIWATCH_LLM_API_KEY: 'sk-uniwatch',
    UNIWATCH_LLM_MODEL: 'deepseek-chat',
    OPENAI_API_KEY: 'sk-openai',
    OPENAI_MODEL: 'gpt-custom',
  })?.id).toBe('openai-compat:deepseek-chat');

  const deterministic = createDeterministicDigestModel({
    id: 'custom-det',
    maxSummaryChars: 20,
    fallbackSummary: 'https://evil.example/link',
  });
  expect(deterministic.id).toBe('custom-det');
  const draft = await deterministic.generate({
    instructions: '',
    preference: '',
    window: { start: '2026-11-20', end: '2026-11-22' },
    items: [
      { id: 'M1', title: 'English', publishedAt: '2026-11-22', bodyText: 'Apply before Friday. Second sentence.', contentScope: 'full_body' },
      { id: 'M2', title: 'Long', publishedAt: '2026-11-22', bodyText: '这是一个没有标点符号但超过二十个字符限制的长通知正文示例', contentScope: 'full_body' },
      { id: 'M3', title: 'Empty', publishedAt: '2026-11-22', bodyText: '   ', contentScope: 'partial_body' },
    ],
  }) as { items: Array<{ id: string; summary: string }> };
  expect(draft.items.find((i) => i.id === 'M1')?.summary).toBe('Apply before Friday.');
  expect(draft.items.find((i) => i.id === 'M2')?.summary).toMatch(/…$/);
  expect(draft.items.find((i) => i.id === 'M3')?.summary).toBe('详见官方原文。');
});

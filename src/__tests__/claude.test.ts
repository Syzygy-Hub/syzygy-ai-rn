import { AIError, ClaudeProvider, ContentPart, LLMMessage } from '..';
import type { ClaudeConfig, LLMRequest, LLMStreamEvent } from '..';
import { FakeTransport } from './support/fakeTransport';
import type { Reply } from './support/fakeTransport';

const KEY = 'test-key-123456';

const request = (extra: Partial<LLMRequest> = {}): LLMRequest => ({
  model: 'claude-test',
  messages: [new LLMMessage('user', 'hi')],
  ...extra,
});

function setup(reply: Reply, config: Partial<ClaudeConfig> = {}) {
  const transport = new FakeTransport(reply);
  const provider = new ClaudeProvider({ apiKey: async () => KEY, transport, ...config });
  return { transport, provider };
}

const message = (extra: object = {}): Reply => ({
  body: [
    JSON.stringify({
      id: 'msg_1',
      model: 'claude-real',
      content: [{ type: 'text', text: 'Hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 2 },
      ...extra,
    }),
  ],
});

async function collect(stream: AsyncIterable<LLMStreamEvent>): Promise<LLMStreamEvent[]> {
  const events: LLMStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const sse = (...events: { type: string }[]): string =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

describe('request', () => {
  it('sends the address, headers and default max_tokens, without sampling settings', async () => {
    const { transport, provider } = setup(message(), {
      headers: { 'X-App': 'demo', 'Anthropic-Version': 'old' },
    });
    await provider.complete(request({ temperature: 0.2, topP: 0.5 }));
    expect(transport.requests[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(transport.requests[0].headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'anthropic-version': '2026-10-21',
      'x-api-key': KEY,
      'x-app': 'demo',
    });
    expect(transport.sent).toEqual({
      model: 'claude-test',
      max_tokens: 16000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
  });

  it.each([KEY, null])('ignores an x-api-key among the app headers (key %s)', async (key) => {
    const { transport, provider } = setup(message(), {
      apiKey: async () => key,
      headers: { 'X-API-Key': 'from-headers' },
    });
    await provider.complete(request());
    expect(transport.requests[0].headers['x-api-key']).toBe(key ?? undefined);
    expect(Object.values(transport.requests[0].headers)).not.toContain('from-headers');
  });

  it('maps system, tools, results, images and settings', async () => {
    const { transport, provider } = setup(message());
    await provider.complete(
      request({
        maxTokens: 50,
        stopSequences: ['END'],
        tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
        toolChoice: 'required',
        responseFormat: { type: 'jsonSchema', name: 'n', schema: { type: 'object' }, strict: true },
        messages: [
          new LLMMessage('system', 'One'),
          new LLMMessage('system', 'Two'),
          new LLMMessage('user', [
            ContentPart.imageUrl('https://a.test/i.png'),
            ContentPart.imageData('QUJD', 'image/png'),
          ]),
          new LLMMessage('assistant', [ContentPart.thinking('hmm'), ContentPart.text('ok')], {
            toolCalls: [{ id: 'a', name: 't', arguments: { x: 1 } }],
          }),
          LLMMessage.toolResult({ toolCallId: 'a', content: 'r1' }),
          LLMMessage.toolResult({ toolCallId: 'b', content: 'r2', isError: true }),
        ],
      }),
    );
    expect(transport.sent).toEqual({
      model: 'claude-test',
      max_tokens: 50,
      system: 'One\n\nTwo',
      stop_sequences: ['END'],
      tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'url', url: 'https://a.test/i.png' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'tool_use', id: 'a', name: 't', input: { x: 1 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'a', content: 'r1' },
            { type: 'tool_result', tool_use_id: 'b', content: 'r2', is_error: true },
          ],
        },
      ],
    });
  });

  it.each([
    ['auto', { type: 'auto' }],
    ['none', { type: 'none' }],
    [
      { type: 'tool', name: 't' },
      { type: 'tool', name: 't' },
    ],
  ] as const)('maps tool choice %j', async (toolChoice, expected) => {
    const { transport, provider } = setup(message());
    await provider.complete(request({ toolChoice }));
    expect(transport.sent.tool_choice).toEqual(expected);
  });

  it('refuses JSON-object format and plain http, sending nothing', async () => {
    const json = setup(message());
    await expect(
      json.provider.complete(request({ responseFormat: { type: 'jsonObject' } })),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const http = setup(message(), { baseUrl: 'http://other.test' });
    await expect(http.provider.complete(request())).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect([...json.transport.requests, ...http.transport.requests]).toEqual([]);
    const local = setup(message(), { baseUrl: 'http://localhost:8080/' });
    await local.provider.complete(request());
    expect(local.transport.requests[0].url).toBe('http://localhost:8080/v1/messages');
  });
});

describe('response', () => {
  it('reads text, thinking, tool use and usage, ignoring unknown blocks', async () => {
    const { provider } = setup(
      message({
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'something_new', value: 1 },
          { type: 'text', text: 'Hello' },
          { type: 'tool_use', id: 'a', name: 't', input: { x: 1 } },
        ],
        stop_reason: 'tool_use',
        usage: {
          input_tokens: 3,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 5,
          output_tokens: 2,
        },
      }),
    );
    expect(await provider.complete(request())).toEqual({
      content: 'Hello',
      parts: [
        { type: 'thinking', text: 'hmm', signature: 'sig' },
        { type: 'text', text: 'Hello' },
      ],
      toolCalls: [{ id: 'a', name: 't', arguments: { x: 1 } }],
      finishReason: 'toolCall',
      rawFinishReason: 'tool_use',
      tokenUsage: {
        promptTokens: 12,
        completionTokens: 2,
        totalTokens: 14,
        cachedPromptTokens: 4,
      },
      providerName: 'claude',
      modelName: 'claude-real',
      id: 'msg_1',
    });
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'contentFilter'],
    ['pause_turn', 'unknown'],
  ])('maps stop reason %s', async (stop_reason, expected) => {
    const { provider } = setup(message({ stop_reason }));
    expect(await provider.complete(request())).toMatchObject({
      finishReason: expected,
      rawFinishReason: stop_reason,
    });
  });

  it('fails on a body that is not a message', async () => {
    const { provider } = setup({ body: ['<html>'] });
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('stream', () => {
  const events = [
    {
      type: 'message_start',
      message: { id: 'msg_1', model: 'm', usage: { input_tokens: 3, output_tokens: 1 } },
    },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'new_delta' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'something_new' },
    {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'a', name: 't', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"x":' },
    },
    {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '1}' },
    },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];

  it('maps the events, even when split anywhere', async () => {
    const whole = sse(...events);
    const body = whole.match(/[\s\S]{1,7}/g) ?? [];
    const { transport, provider } = setup({ body });
    const received = await collect(provider.stream(request()));
    expect(transport.sent.stream).toBe(true);
    const toolCall = { id: 'a', name: 't', arguments: { x: 1 } };
    const tokenUsage = { promptTokens: 3, completionTokens: 7, totalTokens: 10 };
    expect(received).toEqual([
      { type: 'thinkingDelta', text: 'hm' },
      { type: 'textDelta', text: 'Hi' },
      { type: 'toolCallStart', index: 0, id: 'a', name: 't' },
      { type: 'toolCallDelta', index: 0, argumentsDelta: '{"x":' },
      { type: 'toolCallDelta', index: 0, argumentsDelta: '1}' },
      { type: 'toolCallEnd', index: 0, toolCall },
      { type: 'usage', tokenUsage },
      {
        type: 'done',
        response: {
          content: 'Hi',
          parts: [
            { type: 'thinking', text: 'hm', signature: 's' },
            { type: 'text', text: 'Hi' },
          ],
          toolCalls: [toolCall],
          finishReason: 'toolCall',
          rawFinishReason: 'tool_use',
          tokenUsage,
          providerName: 'claude',
          modelName: 'm',
          id: 'msg_1',
        },
      },
    ]);
  });

  it.each([false, true])('is interrupted without message_stop (drop %s)', async (drop) => {
    const { provider } = setup({ body: [sse(...events.slice(0, -1))], drop });
    await expect(collect(provider.stream(request()))).rejects.toMatchObject({
      code: 'stream_interrupted',
    });
  });

  it.each([
    ['overloaded_error', 'provider'],
    ['api_error', 'provider'],
    ['rate_limit_error', 'rate_limited'],
    ['new_error', 'provider'],
    ['toString', 'provider'],
  ])('fails on an %s event', async (type, code) => {
    const body = [sse({ type: 'error', error: { type, message: `bad ${KEY}` } } as never)];
    const { provider } = setup({ body });
    await expect(collect(provider.stream(request()))).rejects.toMatchObject({
      code,
      message: 'bad [redacted]',
    });
  });

  it('times out when the server goes quiet', async () => {
    const { transport, provider } = setup({ body: [sse(events[0])], hang: true });
    await expect(collect(provider.stream(request({ timeoutMs: 10 })))).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(transport.aborted).toBe(true);
  });
});

describe('errors', () => {
  it.each([
    [401, 'authentication'],
    [402, 'permission_denied'],
    [403, 'permission_denied'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [400, 'invalid_request'],
    [409, 'invalid_request'],
    [413, 'invalid_request'],
    [504, 'timeout'],
    [500, 'provider'],
    [529, 'provider'],
    [503, 'provider'],
    [302, 'provider'],
  ])('maps HTTP %d to %s without the key', async (status, code) => {
    const { provider } = setup({
      status,
      headers: { 'retry-after': '2' },
      body: [JSON.stringify({ type: 'error', error: { message: `no ${KEY}` } })],
    });
    const error = await provider.complete(request()).catch((e: unknown) => e);
    expect(error).toMatchObject({ code, status, message: `HTTP ${status}: no [redacted]` });
    expect(error).toMatchObject({ retryAfterMs: 2000 });
  });

  it('knows a prompt that is too long', async () => {
    const { provider } = setup({
      status: 400,
      body: [JSON.stringify({ error: { message: 'prompt is too long: 9 tokens' } })],
    });
    await expect(provider.complete(request())).rejects.toMatchObject({
      code: 'context_length_exceeded',
    });
  });

  it('reports a key that cannot be read, sending nothing', async () => {
    const { transport, provider } = setup(message(), {
      apiKey: async () => {
        throw new Error('locked');
      },
    });
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'authentication' });
    expect(transport.requests).toEqual([]);
  });
});

describe('errors and names', () => {
  it.each(['complete', 'stream'] as const)(
    'treats "prompt is too long" inside a 2xx %s as context_length_exceeded',
    async (call) => {
      const error = { type: 'invalid_request_error', message: 'Prompt is too long: 9 > 8' };
      const body =
        call === 'complete'
          ? JSON.stringify({ type: 'error', error })
          : sse({ type: 'error', error } as { type: string });
      const { provider } = setup({ body: [body] });
      const run =
        call === 'complete' ? provider.complete(request()) : collect(provider.stream(request()));
      await expect(run).rejects.toMatchObject({ code: 'context_length_exceeded' });
    },
  );

  it('rejects a streamed tool_use without a name before any event', async () => {
    const body = sse({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 't' },
    } as { type: string });
    const { provider } = setup({ body: [body] });
    const iterator = provider.stream(request())[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('calls a 200 reply to stream that is not an event stream stream_interrupted', async () => {
    const { provider } = setup(message());
    await expect(collect(provider.stream(request()))).rejects.toMatchObject({
      code: 'stream_interrupted',
    });
  });

  it('passes an AIError from the key function through', async () => {
    const thrown = new AIError('rate_limited', 'slow down');
    const { provider } = setup(message(), {
      apiKey: async () => {
        throw thrown;
      },
    });
    await expect(provider.complete(request())).rejects.toBe(thrown);
  });
});

it('says why a URL with a user name is refused', async () => {
  const { provider, transport } = setup(message(), { baseUrl: 'https://user@api.example.com' });
  await expect(provider.complete(request())).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'The URL must not contain a user name or password',
  });
  expect(transport.requests).toHaveLength(0);
});

import { FakeTransport } from './support/fakeTransport';
import { AIError, LLMMessage, OpenAICompatibleProvider, Agent } from '../index';
import type { LLMRequest, LLMStreamEvent, OpenAICompatibleConfig } from '../index';
import { completion, delta, event, FakeServer, json, raw, toolCall } from './support/fakeServer';
import { XhrShim } from './support/xhrShim';

const server = new FakeServer();
let baseUrl = '';
const globals = globalThis as { XMLHttpRequest?: unknown };

beforeAll(async () => {
  globals.XMLHttpRequest = XhrShim;
  baseUrl = await server.start();
});
afterAll(async () => {
  delete globals.XMLHttpRequest;
  await server.stop();
});
beforeEach(() => {
  XhrShim.followRedirects = false;
  XhrShim.aborted = 0;
});

// No transport given: these use the default one.
const provider = (config: Partial<OpenAICompatibleConfig> = {}): OpenAICompatibleProvider =>
  new OpenAICompatibleProvider({ baseUrl, ...config });

const request = (extra: Partial<LLMRequest> = {}): LLMRequest => ({
  model: 'm1',
  messages: [new LLMMessage('user', 'hi')],
  ...extra,
});

const codeOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'resolved',
    (error: AIError) => error.code,
  );

async function drain(events: AsyncIterable<LLMStreamEvent>): Promise<LLMStreamEvent[]> {
  const all: LLMStreamEvent[] = [];
  for await (const item of events) all.push(item);
  return all;
}

const hang = (): void => undefined;

describe('default transport', () => {
  it('posts to chat/completions and reads the whole response', async () => {
    server.reply(json(200, completion({ content: 'hello', reasoning_content: 'hmm' })));
    let key = 'key-one';
    const subject = provider({
      baseUrl: `${baseUrl}/`,
      apiKey: async () => key,
      headers: { 'X-App': 'demo' },
      maxTokensField: 'max_completion_tokens',
    });
    const response = await subject.complete(
      request({
        temperature: 0.5,
        topP: 0.9,
        maxTokens: 7,
        stopSequences: [],
        tools: [{ name: 'add', description: 'Adds', inputSchema: { type: 'object' } }],
        responseFormat: { type: 'jsonSchema', name: 's', schema: {}, strict: true },
      }),
    );
    expect(response).toMatchObject({
      content: 'hello',
      parts: [
        { type: 'thinking', text: 'hmm' },
        { type: 'text', text: 'hello' },
      ],
      toolCalls: [],
      id: 'r1',
      modelName: 'm1',
      providerName: 'openai-compatible',
      tokenUsage: { totalTokens: 5 },
    });
    const [sent] = server.requests;
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer key-one');
    expect(sent.headers['x-app']).toBe('demo');
    expect(sent.body).toEqual({
      model: 'm1',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.5,
      top_p: 0.9,
      max_completion_tokens: 7,
      tools: [
        {
          type: 'function',
          function: { name: 'add', description: 'Adds', parameters: { type: 'object' } },
        },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 's', schema: {}, strict: true },
      },
    });
    key = 'key-two';
    await subject.complete(request());
    expect(server.requests[1].headers.authorization).toBe('Bearer key-two');
  });

  it('keeps the caller Authorization header when there is no key', async () => {
    server.reply(json(200, completion({ content: 'ok' })));
    await provider({ headers: { Authorization: 'Bearer app-user' } }).complete(request());
    expect(server.requests[0].headers.authorization).toBe('Bearer app-user');
  });

  it('sends a tool conversation in the wire format', async () => {
    server.reply(json(200, completion({ content: 'ok' })));
    await provider().complete(
      request({
        messages: [
          new LLMMessage('assistant', '', {
            toolCalls: [{ id: 't1', name: 'add', arguments: { a: 1 } }],
          }),
          LLMMessage.toolResult({ toolCallId: 't1', content: '1' }),
          new LLMMessage('user', [{ type: 'file', data: 'AA', mimeType: 'application/pdf' }]),
        ],
      }),
    );
    expect(server.requests[0].body.messages).toEqual([
      { role: 'assistant', content: null, tool_calls: [toolCall('t1', 'add', '{"a":1}')] },
      { role: 'tool', tool_call_id: 't1', content: '1' },
      {
        role: 'user',
        content: [
          {
            type: 'file',
            file: { file_data: 'data:application/pdf;base64,AA' },
          },
        ],
      },
    ]);
  });

  it.each([
    [403, 'permission_denied'],
    [404, 'not_found'],
    [408, 'timeout'],
    [422, 'invalid_request'],
    [500, 'provider'],
  ])('maps HTTP %i', async (status, code) => {
    server.reply(json(status, {}));
    expect(await codeOf(provider().complete(request()))).toBe(code);
  });

  it('reads Retry-After as a date', async () => {
    server.reply(json(429, {}, { 'retry-after': new Date(Date.now() + 60000).toUTCString() }));
    const error = (await provider()
      .complete(request())
      .catch((e: unknown) => e)) as AIError;
    expect(error.retryAfterMs).toBeGreaterThan(50000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(60000);
  });

  it('removes the key and header values from error messages', async () => {
    server.reply(json(401, { error: { message: 'bad key sk-test-123 for user-token-9' } }));
    const error = (await provider({
      apiKey: async () => 'sk-test-123',
      headers: { 'X-Session': 'user-token-9' },
    })
      .complete(request())
      .catch((e: unknown) => e)) as AIError;
    expect(error.message).toBe('HTTP 401: bad key [redacted] for [redacted]');
  });

  it('cancels complete() through the signal', async () => {
    const controller = new AbortController();
    server.reply(() => controller.abort());
    expect(await codeOf(provider().complete(request({ signal: controller.signal })))).toBe(
      'cancelled',
    );
    expect(XhrShim.aborted).toBe(1);
  });

  it('sends nothing when already cancelled', async () => {
    server.reply(hang);
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    expect(await codeOf(provider().complete(request({ signal })))).toBe('cancelled');
    expect(await codeOf(drain(provider().stream(request({ signal }))))).toBe('cancelled');
    expect(server.requests).toHaveLength(0);
  });

  it('aborts the request when the consumer leaves the loop', async () => {
    server.reply(raw([delta({ content: 'a' })], 'hang'));
    for await (const item of provider().stream(request())) {
      expect(item.type).toBe('textDelta');
      break;
    }
    expect(XhrShim.aborted).toBe(1);
  });

  it('aborts when return() is called while waiting', async () => {
    server.reply(raw([], 'hang'));
    const iterator = provider().stream(request())[Symbol.asyncIterator]();
    const next = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await iterator.return?.();
    expect(await next).toMatchObject({ done: true });
    expect(XhrShim.aborted).toBe(1);
  });

  it('cancels a stream through the signal', async () => {
    server.reply(raw([delta({ content: 'a' })], 'hang'));
    const controller = new AbortController();
    const work = (async (): Promise<void> => {
      for await (const item of provider().stream(request({ signal: controller.signal }))) {
        expect(item.type).toBe('textDelta');
        controller.abort();
      }
    })();
    expect(await codeOf(work)).toBe('cancelled');
    expect(XhrShim.aborted).toBe(1);
  });

  it('times out when the server is silent', async () => {
    server.reply(hang);
    expect(await codeOf(provider({ timeoutMs: 30 }).complete(request()))).toBe('timeout');
    expect(await codeOf(drain(provider().stream(request({ timeoutMs: 30 }))))).toBe('timeout');
    expect(XhrShim.aborted).toBe(2);
  });

  it('finishes a stream that stays open after finish_reason', async () => {
    server.reply(raw([delta({ content: 'a' }, 'stop')], 'hang'));
    const events = await drain(provider({ timeoutMs: 50 }).stream(request()));
    expect(events.map((e) => e.type)).toEqual(['textDelta', 'done']);
  });

  it('accepts a dropped connection after finish_reason', async () => {
    server.reply(raw([delta({ content: 'a' }, 'length')], 'drop'));
    const events = await drain(provider().stream(request()));
    expect(events[events.length - 1]).toMatchObject({ response: { finishReason: 'length' } });
  });

  it('treats [DONE] without finish_reason as interrupted', async () => {
    server.reply(raw([delta({ content: 'a' }), 'data: [DONE]\n\n'], 'hang'));
    expect(await codeOf(drain(provider().stream(request())))).toBe('stream_interrupted');
  });

  it('throws provider for an error object in a stream', async () => {
    server.reply(raw([': ping\n\n', event({ error: { message: 'overloaded' } })]));
    expect(await codeOf(drain(provider().stream(request())))).toBe('provider');
  });

  it('streams reasoning, CRLF lines and calls without an index', async () => {
    server.reply(
      raw([
        delta({ reasoning: 'think' }).replace(/\n/g, '\r\n'),
        delta({ tool_calls: [toolCall('x', 'one', '{}')] }),
        delta({ tool_calls: [toolCall('y', 'two', '')] }, 'function_call'),
      ]),
    );
    const events = await drain(provider().stream(request()));
    expect(events[0]).toEqual({ type: 'thinkingDelta', text: 'think' });
    expect(events[events.length - 1]).toMatchObject({
      response: { finishReason: 'toolCall', toolCalls: [{ id: 'x' }, { id: 'y' }] },
    });
  });

  it('reports an unreachable server as network', async () => {
    const closed = new FakeServer();
    const url = await closed.start();
    await closed.stop();
    expect(await codeOf(provider({ baseUrl: url }).complete(request()))).toBe('network');
  });

  it.each(['http://localhost@example.com/v1', 'ftp://localhost/v1', 'example.com/v1'])(
    'rejects %s',
    async (url) => {
      expect(await codeOf(provider({ baseUrl: url }).complete(request()))).toBe('invalid_request');
    },
  );

  it('does a tool round trip through the agent', async () => {
    server.reply(
      json(200, completion({ tool_calls: [toolCall('t', 'echo', '{"v":"z"}')] }, 'tool_calls')),
      json(200, completion({ content: 'done' })),
    );
    const agent = new Agent({ provider: provider(), model: 'm1', systemPrompt: 'Be brief' });
    const result = await agent.run({
      input: 'go',
      history: [new LLMMessage('user', 'earlier')],
      tools: [
        {
          name: 'echo',
          description: 'Echoes',
          inputSchema: {},
          execute: async (args) => ({ output: String(args.v) }),
        },
      ],
    });
    expect(result.finalAnswer).toBe('done');
    expect((server.requests[0].body.messages as { role: string }[]).map((m) => m.role)).toEqual([
      'system',
      'user',
      'user',
    ]);
    expect(result.messages.map((m) => m.role)).not.toContain('system');
  });

  it('limits the whole complete() call but only the idle time of a stream', async () => {
    const pieces = Array.from({ length: 12 }, () => delta({ content: 'a' }));
    server.reply(raw([...pieces, delta({}, 'stop')]));
    const subject = provider({ timeoutMs: 40 });
    expect(await codeOf(subject.complete(request()))).toBe('timeout');
    const events = await drain(subject.stream(request()));
    expect(events[events.length - 1].type).toBe('done');
  });

  it('counts the API key lookup against the complete() limit', async () => {
    server.reply(hang);
    const subject = provider({ timeoutMs: 20, apiKey: () => new Promise(() => undefined) });
    expect(await codeOf(subject.complete(request()))).toBe('timeout');
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ['a JSON body', [JSON.stringify(completion({ content: 'x' }))], 'invalid_response'],
    ['an empty body', [], 'invalid_response'],
    ['only a comment', [': ping\n\n'], 'stream_interrupted'],
  ])('rejects a stream response with %s', async (_name, pieces, code) => {
    server.reply(raw(pieces));
    expect(await codeOf(drain(provider().stream(request())))).toBe(code);
  });

  it('ignores context_length_exceeded on a 5xx', async () => {
    server.reply(json(500, { error: { code: 'context_length_exceeded' } }));
    expect(await codeOf(provider().complete(request()))).toBe('provider');
  });
});

it('removes the key from an error sent with a 2xx status', async () => {
  const error = { message: 'bad sk-test-123 and abcd' };
  for (const [body, call] of [
    [JSON.stringify({ error }), 'complete'],
    [`data: ${JSON.stringify({ error })}\n\n`, 'stream'],
  ] as const) {
    const subject = new OpenAICompatibleProvider({
      baseUrl: 'https://llm.test/v1',
      apiKey: async () => 'sk-test-123',
      headers: { 'X-App': 'Token abcd' },
      transport: new FakeTransport({ body: [body] }),
    });
    const ask = { model: 'm', messages: [new LLMMessage('user', 'hi')] };
    const run = async (): Promise<void> => {
      if (call === 'complete') await subject.complete(ask);
      else await subject.stream(ask)[Symbol.asyncIterator]().next();
    };
    await expect(run()).rejects.toMatchObject({ message: 'bad [redacted] and [redacted]' });
  }
});

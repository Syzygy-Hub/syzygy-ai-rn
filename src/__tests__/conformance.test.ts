/** The shared AI cases (Syzygy-Hub/.github engineering/conformance/ai.json). */
import {
  Agent,
  AIError,
  ContentPart,
  LLMMessage,
  OpenAICompatibleProvider,
  XhrTransport,
} from '../index';
import type { AgentTool, LLMRequest, LLMStreamEvent, OpenAICompatibleConfig } from '../index';
import { completion, delta, event, FakeServer, json, raw, toolCall } from './support/fakeServer';
import { XhrShim } from './support/xhrShim';

const server = new FakeServer();
let baseUrl = '';

beforeAll(async () => {
  baseUrl = await server.start();
});
afterAll(() => server.stop());
beforeEach(() => {
  XhrShim.followRedirects = false;
});

const provider = (config: Partial<OpenAICompatibleConfig> = {}): OpenAICompatibleProvider =>
  new OpenAICompatibleProvider({
    baseUrl,
    transport: new XhrTransport(() => new XhrShim()),
    ...config,
  });

const request = (extra: Partial<LLMRequest> = {}): LLMRequest => ({
  model: 'm1',
  messages: [new LLMMessage('user', 'hi')],
  ...extra,
});

async function collect(
  events: AsyncIterable<LLMStreamEvent>,
  into: LLMStreamEvent[] = [],
): Promise<LLMStreamEvent[]> {
  for await (const item of events) into.push(item);
  return into;
}

async function failure(work: Promise<unknown>): Promise<AIError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(AIError);
    return error as AIError;
  }
  throw new Error('Expected a failure');
}

const sentMessage = (): Record<string, unknown> =>
  (server.requests[0].body.messages as Record<string, unknown>[])[0];

describe('request', () => {
  beforeEach(() => server.reply(json(200, completion({ content: 'ok' }))));

  it('[key-absent] sends no Authorization header without a key', async () => {
    await provider({ apiKey: async () => null }).complete(request());
    expect(server.requests[0].headers.authorization).toBeUndefined();
  });

  it('[insecure-http] rejects plain http to another host without sending', async () => {
    let sent = 0;
    const transport = {
      send: (): (() => void) => {
        sent += 1;
        return () => undefined;
      },
    };
    const insecure = provider({ baseUrl: 'http://example.com/v1', transport });
    expect((await failure(insecure.complete(request()))).code).toBe('invalid_request');
    expect((await failure(collect(insecure.stream(request())))).code).toBe('invalid_request');
    expect(sent).toBe(0);
  });

  it('[loopback-http] allows plain http to 127.0.0.1', async () => {
    await expect(provider().complete(request())).resolves.toMatchObject({ content: 'ok' });
  });

  it('[multi-part] sends several parts as an array', async () => {
    const message = new LLMMessage('user', [
      ContentPart.text('look'),
      ContentPart.imageData('AAAA', 'image/png'),
    ]);
    await provider().complete(request({ messages: [message] }));
    expect(sentMessage().content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });

  it('[tool-choice-named] names the chosen tool', async () => {
    await provider().complete(request({ toolChoice: { type: 'tool', name: 'add' } }));
    expect(server.requests[0].body.tool_choice).toEqual({
      type: 'function',
      function: { name: 'add' },
    });
  });

  it('[thinking-not-sent] leaves thinking parts out', async () => {
    const message = new LLMMessage('assistant', [
      ContentPart.thinking('private'),
      ContentPart.text('answer'),
    ]);
    await provider().complete(request({ messages: [message] }));
    expect(sentMessage().content).toBe('answer');
  });
});

describe('response', () => {
  it('[unknown-finish] keeps the raw finish reason', async () => {
    server.reply(json(200, completion({ content: 'x' }, 'weird')));
    const response = await provider().complete(request());
    expect(response.finishReason).toBe('unknown');
    expect(response.rawFinishReason).toBe('weird');
  });

  it('[bad-arguments] reports arguments that are not JSON', async () => {
    server.reply(json(200, completion({ tool_calls: [toolCall('a', 'add', '{oops')] })));
    const [call] = (await provider().complete(request())).toolCalls;
    expect(call.arguments).toEqual({});
    expect(call.invalidArguments).toBe('{oops');
  });

  it('[empty-arguments] reads an empty string as an empty object', async () => {
    server.reply(json(200, completion({ tool_calls: [toolCall('a', 'add', '')] })));
    const [call] = (await provider().complete(request())).toolCalls;
    expect(call.arguments).toEqual({});
    expect(call.invalidArguments).toBeUndefined();
  });
});

describe('stream', () => {
  it('[done-once-last] emits one done, last', async () => {
    server.reply(
      raw([
        delta({ content: 'Hel' }),
        delta({ content: 'lo' }),
        delta({}, 'stop'),
        'data: [DONE]\n\n',
      ]),
    );
    const events = await collect(provider().stream(request()));
    expect(events.map((e) => e.type)).toEqual(['textDelta', 'textDelta', 'done']);
    expect(events[2]).toMatchObject({ response: { content: 'Hello', finishReason: 'stop' } });
  });

  it('[parallel-tools] keeps interleaved calls apart and ends them in index order', async () => {
    const part = (index: number, args: string, name?: string): string =>
      delta({
        tool_calls: [
          { index, id: name ? `c${index}` : undefined, function: { name, arguments: args } },
        ],
      });
    server.reply(
      raw([
        part(1, '{"b":', 'second'),
        part(0, '{"a":', 'first'),
        part(1, '2}'),
        part(0, '1}'),
        delta({}, 'tool_calls'),
      ]),
    );
    const events = await collect(provider().stream(request()));
    const ends = events.flatMap((e) => (e.type === 'toolCallEnd' ? [e] : []));
    expect(ends.map((e) => e.index)).toEqual([0, 1]);
    expect(ends.map((e) => e.toolCall)).toEqual([
      { id: 'c0', name: 'first', arguments: { a: 1 } },
      { id: 'c1', name: 'second', arguments: { b: 2 } },
    ]);
    expect(events.filter((e) => e.type === 'toolCallStart')).toHaveLength(2);
    expect(events[events.length - 1]).toMatchObject({
      type: 'done',
      response: { finishReason: 'toolCall', toolCalls: ends.map((e) => e.toolCall) },
    });
  });

  it('[split-chunks] joins lines and characters split across chunks', async () => {
    const bytes = Buffer.from(delta({ content: 'héllo 🌍' }) + delta({}, 'stop'), 'utf8');
    const emoji = bytes.indexOf(Buffer.from('🌍')) + 2;
    server.reply(raw([bytes.subarray(0, 9), bytes.subarray(9, emoji), bytes.subarray(emoji)]));
    const events = await collect(provider().stream(request()));
    expect(events[events.length - 1]).toMatchObject({ response: { content: 'héllo 🌍' } });
  });

  it.each(['end', 'drop'] as const)(
    '[interrupted] throws when the connection closes early (%s)',
    async (ending) => {
      server.reply(raw([delta({ content: 'partial' }), 'data: {"cho'], ending));
      const events: LLMStreamEvent[] = [];
      const error = await failure(collect(provider().stream(request()), events));
      expect(error.code).toBe('stream_interrupted');
      expect(events).toEqual([{ type: 'textDelta', text: 'partial' }]);
    },
  );

  it('[usage] emits usage and puts it on the response', async () => {
    const usage = {
      prompt_tokens: 4,
      completion_tokens: 6,
      total_tokens: 10,
      prompt_tokens_details: { cached_tokens: 1 },
      completion_tokens_details: { reasoning_tokens: 2 },
    };
    server.reply(
      raw([delta({ content: 'x' }, 'stop'), event({ choices: [], usage }), 'data: [DONE]\n\n']),
    );
    const events = await collect(provider().stream(request()));
    const expected = {
      promptTokens: 4,
      completionTokens: 6,
      totalTokens: 10,
      cachedPromptTokens: 1,
      reasoningTokens: 2,
    };
    expect(events).toContainEqual({ type: 'usage', tokenUsage: expected });
    expect(events[events.length - 1]).toMatchObject({ response: { tokenUsage: expected } });
    expect(server.requests[0].body.stream_options).toEqual({ include_usage: true });
  });
});

describe('error', () => {
  const errorFor = (): Promise<AIError> => failure(provider().complete(request()));

  it('[unauthorized] maps 401', async () => {
    server.reply(json(401, {}));
    expect((await errorFor()).code).toBe('authentication');
  });

  it('[rate-limited] maps 429 with Retry-After', async () => {
    server.reply(json(429, {}, { 'retry-after': '2' }));
    expect(await errorFor()).toMatchObject({ code: 'rate_limited', retryAfterMs: 2000 });
  });

  it('[context-length] maps the body error code', async () => {
    server.reply(json(400, { error: { code: 'context_length_exceeded' } }));
    expect((await errorFor()).code).toBe('context_length_exceeded');
  });

  it('[server] maps 503', async () => {
    server.reply(json(503, 'down'));
    expect(await errorFor()).toMatchObject({ code: 'provider', status: 503 });
    expect((await failure(collect(provider().stream(request())))).status).toBe(503);
  });

  it('[redirect] does not use a redirected response', async () => {
    server.reply(json(302, '', { location: '/v1/elsewhere' }));
    expect(await errorFor()).toMatchObject({ code: 'provider', status: 302 });
    expect(server.requests).toHaveLength(1);

    // XMLHttpRequest in React Native follows redirects: the result is rejected.
    XhrShim.followRedirects = true;
    server.reply(
      json(302, '', { location: '/v1/elsewhere' }),
      json(200, completion({ content: 'from elsewhere' })),
    );
    expect((await errorFor()).code).toBe('provider');
  });

  it('[bad-body] rejects a 2xx body that is not JSON', async () => {
    server.reply(json(200, 'nope'));
    expect((await errorFor()).code).toBe('invalid_response');
  });
});

describe('agent', () => {
  let runs = 0;
  const tool = (extra: Partial<AgentTool> = {}): AgentTool => ({
    name: 'add',
    description: 'Adds two numbers',
    inputSchema: { type: 'object' },
    execute: async (args) => {
      runs += 1;
      return { output: String(Number(args.a) + Number(args.b)) };
    },
    ...extra,
  });
  const calls = (name = 'add'): ReturnType<typeof json> =>
    json(200, completion({ tool_calls: [toolCall('t1', name, '{"a":1,"b":2}')] }, 'tool_calls'));
  const answers = json(200, completion({ content: '3' }));
  const agent = (approve?: () => Promise<boolean>): Agent =>
    new Agent({ provider: provider(), model: 'm1', approve });
  const toolMessage = (): unknown => (server.requests[1].body.messages as unknown[]).slice(-1)[0];

  beforeEach(() => {
    runs = 0;
  });

  it('[round-trip] runs a tool and returns the answer', async () => {
    server.reply(calls(), answers);
    const result = await agent().run({ input: '1+2?', tools: [tool()] });
    expect(result).toMatchObject({ stopReason: 'completed', finalAnswer: '3' });
    expect(result.steps.map((s) => s.status)).toEqual(['ok']);
    expect(result.tokenUsage?.totalTokens).toBe(10);
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(toolMessage()).toEqual({ role: 'tool', tool_call_id: 't1', content: '3' });
  });

  it.each([
    ['[max-steps]', { maxSteps: 1 }, 'maxSteps'],
    ['[token-limit]', { maxTotalTokens: 1 }, 'tokenLimit'],
  ])('%s stops without running the tool', async (_id, limit, stopReason) => {
    server.reply(calls());
    const result = await agent().run({ input: 'go', tools: [tool()], ...limit });
    expect(result.stopReason).toBe(stopReason);
    expect(runs).toBe(0);
    expect(result.steps.map((s) => s.status)).toEqual(['skipped']);
    expect(result.messages.slice(-1)[0].toolCallResult).toMatchObject({ isError: true });
    expect(server.requests).toHaveLength(1);
  });

  const continued = async (
    subject: Agent,
    tools: AgentTool[],
  ): Promise<{ statuses: string[]; stopReason: string }> => {
    const result = await subject.run({ input: 'go', tools });
    return { statuses: result.steps.map((s) => s.status), stopReason: result.stopReason };
  };

  it('[denied] does not run a tool the approver refuses', async () => {
    server.reply(calls(), answers);
    const outcome = await continued(
      agent(async () => false),
      [tool({ requiresApproval: true })],
    );
    expect(outcome).toEqual({ statuses: ['denied'], stopReason: 'completed' });
    expect(runs).toBe(0);
  });

  it('[unknown-tool] reports a missing tool and continues', async () => {
    server.reply(calls('missing'), answers);
    expect(await continued(agent(), [tool()])).toEqual({
      statuses: ['notFound'],
      stopReason: 'completed',
    });
  });

  it('[tool-throws] keeps the exception text from the model', async () => {
    server.reply(calls(), answers);
    const throwing = tool({
      execute: () => {
        throw new Error('secret detail');
      },
    });
    expect((await continued(agent(), [throwing])).statuses).toEqual(['error']);
    expect(toolMessage()).toMatchObject({ content: 'Tool execution failed' });
    expect(JSON.stringify(server.requests[1].body)).not.toContain('secret detail');
  });

  it('[tool-timeout] gives up on a slow tool and continues', async () => {
    server.reply(calls(), answers);
    let pending: ReturnType<typeof setTimeout> | undefined;
    const slow = tool({
      timeoutMs: 10,
      execute: () =>
        new Promise((resolve) => {
          pending = setTimeout(() => resolve({ output: 'late' }), 500);
        }),
    });
    expect(await continued(agent(), [slow])).toEqual({
      statuses: ['timeout'],
      stopReason: 'completed',
    });
    clearTimeout(pending);
  });

  it('[cancel] throws cancelled when the run is cancelled', async () => {
    server.reply(calls(), answers);
    const controller = new AbortController();
    const cancelling = tool({
      execute: () => {
        controller.abort();
        return new Promise(() => undefined);
      },
    });
    const run = agent().run({ input: 'go', tools: [cancelling], signal: controller.signal });
    expect((await failure(run)).code).toBe('cancelled');
  });
});

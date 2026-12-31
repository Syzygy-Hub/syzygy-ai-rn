import { isRetryable, SyzygyErrorSeverity } from 'syzygy-foundation-rn';
import { AIError, FakeLLMProvider, LLMMessage } from '..';
import type { AIErrorCode, LLMRequest, LLMStreamEvent } from '..';

const ask = (text: string, extra: Partial<LLMRequest> = {}): LLMRequest => ({
  model: 'any',
  messages: [new LLMMessage('user', text)],
  ...extra,
});

async function collect(stream: AsyncIterable<LLMStreamEvent>): Promise<LLMStreamEvent[]> {
  const events: LLMStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const fake = new FakeLLMProvider({ delayMs: 0 });

it.each([
  ['Turn on DARK mode', 'Switching to dark mode.', 'dark'],
  ['light Mode please', 'Switching to light mode.', 'light'],
])('asks for set_theme on %s', async (said, reply, theme) => {
  const response = await fake.complete(ask(said));
  expect(response).toMatchObject({
    content: reply,
    finishReason: 'toolCall',
    toolCalls: [{ id: 'fake-call-1', name: 'set_theme', arguments: { theme } }],
    id: 'fake-1',
    modelName: 'fake',
    providerName: 'fake',
  });
});

it('gives the demo reply and counts words', async () => {
  const response = await fake.complete(ask('hello there'));
  expect(response.content).toBe('This is a demo reply. No AI service is connected.');
  expect(response.finishReason).toBe('stop');
  expect(response.toolCalls).toEqual([]);
  expect(response.tokenUsage).toEqual({ promptTokens: 2, completionTokens: 10, totalTokens: 12 });
  expect(await fake.complete(ask('hello there'))).toEqual(response);
});

it('answers Done. to a tool result', async () => {
  const request = ask('dark mode');
  request.messages.push(LLMMessage.toolResult({ toolCallId: 'fake-call-1', content: 'ok' }));
  expect((await fake.complete(request)).content).toBe('Done.');
});

it('streams words, then the tool call, usage and done', async () => {
  const events = await collect(fake.stream(ask('dark mode')));
  expect(events.map((e) => (e.type === 'textDelta' ? e.text : e.type))).toEqual([
    'Switching ',
    'to ',
    'dark ',
    'mode.',
    'toolCallStart',
    'toolCallDelta',
    'toolCallEnd',
    'usage',
    'done',
  ]);
  expect(events[5]).toMatchObject({ argumentsDelta: '{"theme":"dark"}' });
});

it('waits before each piece and stops when cancelled', async () => {
  jest.useFakeTimers();
  try {
    const controller = new AbortController();
    const stream = new FakeLLMProvider().stream(ask('hi', { signal: controller.signal }));
    const iterator = stream[Symbol.asyncIterator]();
    let first: IteratorResult<LLMStreamEvent> | undefined;
    const pending = iterator.next().then((result) => (first = result));
    await jest.advanceTimersByTimeAsync(29);
    expect(first).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(first?.value).toEqual({ type: 'textDelta', text: 'This ' });
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: 'cancelled' });
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

it('rejects complete when cancelled, and clears the timer when a loop is left', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(fake.complete(ask('hi', { signal: controller.signal }))).rejects.toMatchObject({
    code: 'cancelled',
  });
  for await (const event of fake.stream(ask('hi'))) {
    expect(event.type).toBe('textDelta');
    break;
  }
});

it('fails both calls with the chosen code', async () => {
  const failing = new FakeLLMProvider({ delayMs: 0, failWith: 'rate_limited' });
  await expect(failing.complete(ask('hi'))).rejects.toMatchObject({ code: 'rate_limited' });
  await expect(collect(failing.stream(ask('hi')))).rejects.toMatchObject({ code: 'rate_limited' });
});

it.each<[AIErrorCode, string]>([
  ['authentication', 'unauthenticated'],
  ['permission_denied', 'forbidden'],
  ['rate_limited', 'server_error'],
  ['provider', 'server_error'],
  ['network', 'network_unavailable'],
  ['stream_interrupted', 'network_unavailable'],
  ['timeout', 'timeout'],
  ['not_found', 'not_found'],
  ['invalid_response', 'decoding_failed'],
  ['cancelled', 'cancelled'],
  ['invalid_request', 'invalid_request'],
  ['context_length_exceeded', 'context_length_exceeded'],
])('maps %s to the Foundation code %s', (code, foundation) => {
  const error = new AIError(code, 'message');
  const mapped = error.toSyzygyError();
  expect(error.code).toBe(code);
  expect(mapped.code.rawValue).toBe(foundation);
  expect(mapped.message).toBe('message');
  expect(mapped.underlyingError).toBe(error);
  expect(mapped.severity).toBe(
    code === 'cancelled' ? SyzygyErrorSeverity.Info : SyzygyErrorSeverity.Error,
  );
  expect(isRetryable(mapped)).toBe(
    ['server_error', 'network_unavailable', 'timeout'].includes(foundation),
  );
});

it('counts a tool result once and says it was told to fail', async () => {
  const result = { toolCallId: 'c', content: 'two words' };
  const message = new LLMMessage('tool', 'two words', { toolCallResult: result });
  const fake = new FakeLLMProvider({ delayMs: 0 });
  const response = await fake.complete({ model: 'fake', messages: [message] });
  expect(response.tokenUsage?.promptTokens).toBe(2);
  const failing = new FakeLLMProvider({ delayMs: 0, failWith: 'provider' });
  await expect(failing.complete({ model: 'fake', messages: [message] })).rejects.toThrow(
    new AIError('provider', 'The fake provider was told to fail'),
  );
});

it('waits delayMs before a stream fails', async () => {
  jest.useFakeTimers();
  const failing = new FakeLLMProvider({ delayMs: 100, failWith: 'provider' });
  let failed = false;
  const run = collect(failing.stream(ask('hi'))).catch(() => (failed = true));
  await jest.advanceTimersByTimeAsync(99);
  expect(failed).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  await run;
  expect(failed).toBe(true);
  jest.useRealTimers();
});

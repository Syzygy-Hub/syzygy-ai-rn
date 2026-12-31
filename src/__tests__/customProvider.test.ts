import { AIError, CustomLLMProvider, LLMMessage } from '..';
import type { CustomProviderSpec, LLMResponse, LLMStreamEvent } from '..';
import { FakeTransport } from './support/fakeTransport';
import type { Reply } from './support/fakeTransport';

const reply = (content: string): LLMResponse => ({ content, parts: [], toolCalls: [] });

// A made-up server: one word per line, then "END".
const spec: CustomProviderSpec = {
  buildRequest: (request, { stream }) => ({
    url: 'https://llm.test/generate',
    headers: { 'X-Token': 'secret-token' },
    body: JSON.stringify({ prompt: request.messages[0].text, stream }),
  }),
  parseResponse: (body) => reply(body),
  streamReader: () => {
    let text = '';
    return (line): LLMStreamEvent[] => {
      if (line === '') return [];
      if (line === 'END') return [{ type: 'done', response: reply(text) }];
      if (line === 'BAD') throw new Error('unreadable');
      text += line;
      return [{ type: 'textDelta', text: line }];
    };
  },
};

const request = { model: 'm', messages: [new LLMMessage('user', 'hi')] };

function setup(answer: Reply, custom: CustomProviderSpec = spec) {
  const transport = new FakeTransport(answer);
  return { transport, provider: new CustomLLMProvider(custom, { transport }) };
}

async function collect(stream: AsyncIterable<LLMStreamEvent>): Promise<LLMStreamEvent[]> {
  const events: LLMStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

it('sends what the app built and reads the reply', async () => {
  const { transport, provider } = setup({ body: ['Hel', 'lo'] });
  expect(await provider.complete(request)).toEqual(reply('Hello'));
  expect(transport.requests[0]).toEqual({
    url: 'https://llm.test/generate',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-token': 'secret-token' },
    body: '{"prompt":"hi","stream":false}',
  });
});

it('reads a stream line by line, with a last line that has no break', async () => {
  const { provider } = setup({ body: ['Hel\r\nl', 'o\n\nEND'] });
  expect(await collect(provider.stream(request))).toEqual([
    { type: 'textDelta', text: 'Hel' },
    { type: 'textDelta', text: 'lo' },
    { type: 'done', response: reply('Hello') },
  ]);
});

it('fails a stream that ends early', async () => {
  const { provider } = setup({ body: ['Hel\n'] });
  await expect(collect(provider.stream(request))).rejects.toMatchObject({
    code: 'stream_interrupted',
  });
});

it('wraps what the reader throws', async () => {
  const { provider } = setup({ body: ['BAD\n'] });
  await expect(collect(provider.stream(request))).rejects.toMatchObject({
    code: 'invalid_response',
  });
});

it('maps HTTP errors and hides header values', async () => {
  const { provider } = setup({ status: 401, body: ['{"error":{"message":"bad secret-token"}}'] });
  await expect(provider.complete(request)).rejects.toMatchObject({
    code: 'authentication',
    message: 'HTTP 401: bad [redacted]',
  });
});

it('keeps the https rule and cancellation', async () => {
  const insecure = setup(
    {},
    { ...spec, buildRequest: () => ({ url: 'http://llm.test', body: '' }) },
  );
  await expect(insecure.provider.complete(request)).rejects.toMatchObject({
    code: 'invalid_request',
  });
  expect(insecure.transport.requests).toEqual([]);

  const controller = new AbortController();
  const { provider } = setup({ hang: true });
  const pending = provider.complete({ ...request, signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toBeInstanceOf(AIError);
});

it('fills an empty done from the earlier events and passes blank lines on', async () => {
  const seen: string[] = [];
  const toolCall = { id: 'c', name: 't', arguments: {} };
  const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
  const { provider } = setup(
    { body: ['a\n\nEND\n'] },
    {
      ...spec,
      streamReader: () => (line) => {
        seen.push(line);
        if (line === 'END') return [{ type: 'done', response: reply('') }];
        if (line === '') return [];
        return [
          { type: 'textDelta', text: line },
          { type: 'toolCallEnd', index: 0, toolCall },
          { type: 'usage', tokenUsage: usage },
        ];
      },
    },
  );
  const events = await collect(provider.stream(request));
  expect(seen).toEqual(['a', '', 'END']);
  expect(events[events.length - 1]).toEqual({
    type: 'done',
    response: {
      content: 'a',
      parts: [{ type: 'text', text: 'a' }],
      toolCalls: [toolCall],
      tokenUsage: usage,
    },
  });
});

it('removes header values from an AIError the app code throws', async () => {
  const { provider } = setup(
    { body: ['x'] },
    {
      ...spec,
      parseResponse: () => {
        throw new AIError('provider', 'echo secret-token');
      },
    },
  );
  await expect(provider.complete(request)).rejects.toMatchObject({
    code: 'provider',
    message: 'echo [redacted]',
  });
});

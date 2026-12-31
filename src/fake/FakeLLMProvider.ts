import { AIError } from '../contracts/AIError';
import type { AIErrorCode } from '../contracts/AIError';
import type { CancellationSignal } from '../contracts/CancellationSignal';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMRequest } from '../contracts/llm/LLMRequest';
import type { LLMResponse } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import type { ToolCall } from '../contracts/llm/ToolCall';
import { EventQueue } from '../providers/EventQueue';

export interface FakeLLMProviderOptions {
  /** Waited before each piece. Default 30. */
  delayMs?: number;
  /** Makes `complete` and `stream` fail with this code. */
  failWith?: AIErrorCode;
}

const DEMO_REPLY = 'This is a demo reply. No AI service is connected.';

function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== '').length;
}

function answer(request: LLMRequest): { text: string; theme?: 'dark' | 'light' } {
  const last = request.messages[request.messages.length - 1];
  if (last?.role === 'tool') return { text: 'Done.' };
  if (last?.role === 'user') {
    const said = last.text.toLowerCase();
    for (const theme of ['dark', 'light'] as const) {
      if (said.includes(`${theme} mode`)) return { text: `Switching to ${theme} mode.`, theme };
    }
  }
  return { text: DEMO_REPLY };
}

function respond(request: LLMRequest): LLMResponse {
  const { text, theme } = answer(request);
  const toolCalls: ToolCall[] = theme
    ? [{ id: 'fake-call-1', name: 'set_theme', arguments: { theme } }]
    : [];
  const promptTokens = request.messages.reduce(
    // A tool message is counted by its result, so that it is not counted twice.
    (sum, m) => sum + countWords(m.toolCallResult?.content ?? m.text),
    0,
  );
  const completionTokens = countWords(text);
  return {
    content: text,
    parts: [{ type: 'text', text }],
    toolCalls,
    finishReason: theme ? 'toolCall' : 'stop',
    tokenUsage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
    providerName: 'fake',
    modelName: 'fake',
    id: 'fake-1',
  };
}

function events(response: LLMResponse): LLMStreamEvent[] {
  const list: LLMStreamEvent[] = (response.content.match(/\S+\s*/g) ?? []).map((text) => ({
    type: 'textDelta',
    text,
  }));
  response.toolCalls.forEach((toolCall, index) => {
    list.push(
      { type: 'toolCallStart', index, id: toolCall.id, name: toolCall.name },
      { type: 'toolCallDelta', index, argumentsDelta: JSON.stringify(toolCall.arguments) },
      { type: 'toolCallEnd', index, toolCall },
    );
  });
  if (response.tokenUsage) list.push({ type: 'usage', tokenUsage: response.tokenUsage });
  list.push({ type: 'done', response });
  return list;
}

/**
 * Calls `step` after `delayMs`, again while it returns true. Cancelling `signal` calls
 * `cancelled` instead. Returns a function that stops silently.
 */
function paced(
  delayMs: number,
  signal: CancellationSignal | undefined,
  step: () => boolean,
  cancelled: (error: AIError) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  function onAbort(): void {
    stop();
    cancelled(new AIError('cancelled', 'The request was cancelled'));
  }
  const next = (): void => {
    timer = setTimeout(() => {
      if (step()) next();
      else stop();
    }, delayMs);
  };
  if (signal?.aborted) void Promise.resolve().then(onAbort);
  else {
    signal?.addEventListener('abort', onAbort);
    next();
  }
  return stop;
}

/**
 * An `LLMProvider` that needs no key or network, for demos and tests. The same input always
 * gives the same reply. It asks for the `set_theme` tool on "dark mode" and "light mode".
 */
export class FakeLLMProvider implements LLMProvider {
  private readonly delayMs: number;
  private readonly failWith?: AIErrorCode;

  constructor(options: FakeLLMProviderOptions = {}) {
    this.delayMs = options.delayMs ?? 30;
    this.failWith = options.failWith;
  }

  complete(request: LLMRequest): Promise<LLMResponse> {
    return new Promise((resolve, reject) => {
      paced(
        this.delayMs,
        request.signal,
        () => {
          if (this.failWith) reject(this.failure(this.failWith));
          else resolve(respond(request));
          return false;
        },
        reject,
      );
    });
  }

  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<LLMStreamEvent> =>
        new EventQueue<LLMStreamEvent>((queue) => {
          const pending = events(respond(request));
          return paced(
            this.delayMs,
            request.signal,
            () => {
              if (this.failWith) {
                queue.fail(this.failure(this.failWith));
                return false;
              }
              queue.push(pending.shift() as LLMStreamEvent);
              if (pending.length > 0) return true;
              queue.end();
              return false;
            },
            (error) => queue.fail(error, true),
          );
        }),
    };
  }

  private failure(code: AIErrorCode): AIError {
    return new AIError(code, 'The fake provider was told to fail');
  }
}

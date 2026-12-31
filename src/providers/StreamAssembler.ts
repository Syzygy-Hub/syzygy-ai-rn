import { AIError } from '../contracts/AIError';
import type { TokenUsage } from '../contracts/llm/LLMResponse';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import type { ToolCall } from '../contracts/llm/ToolCall';
import { JSONValue } from '../types/JSONValue';
import type { JSONObject } from '../types/JSONValue';
import {
  buildParts,
  contentText,
  makeToolCall,
  mapFinishReason,
  mapUsage,
  reasoningText,
} from './openAIMapping';
import { scrub } from './httpErrors';

interface PendingCall {
  id?: string;
  name?: string;
  args: string;
  started: boolean;
}

/** Turns server-sent event text into stream events and the final response. */
export class StreamAssembler {
  private buffer = '';
  private text = '';
  private thinking = '';
  private readonly calls = new Map<number, PendingCall>();
  private toolCalls: ToolCall[] = [];
  private usage?: TokenUsage;
  private rawFinishReason?: string;
  private id?: string;
  private model?: string;
  private lastIndex = 0;
  private sawSse = false;
  /** True once the server has sent `[DONE]`. */
  sawDone = false;

  constructor(
    private readonly emit: (event: LLMStreamEvent) => void,
    private readonly providerName: string,
    private readonly requestedModel: string,
    /** Removed from error messages the server sends. */
    private readonly secrets: string[] = [],
  ) {}

  /** True once a finish_reason has arrived, so the response is complete. */
  get finished(): boolean {
    return this.rawFinishReason !== undefined;
  }

  push(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0 && !this.sawDone) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.line(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  /**
   * Emits `done`. If the response is incomplete, throws `stream_interrupted`, or
   * `invalid_response` when nothing received was a server-sent event.
   */
  close(cause?: unknown): void {
    if (!this.sawDone && this.buffer !== '') {
      try {
        this.line(this.buffer);
      } catch (error) {
        // A cut-off last line is expected when the connection drops.
        if (!(error instanceof AIError) || error.code !== 'invalid_response') throw error;
      }
    }
    if (this.rawFinishReason === undefined) {
      if (!this.sawSse) {
        throw new AIError('invalid_response', 'The response is not an event stream', { cause });
      }
      throw new AIError('stream_interrupted', 'The stream ended before the response was complete', {
        cause,
      });
    }
    this.emit({
      type: 'done',
      response: {
        content: this.text,
        parts: buildParts(this.thinking, this.text),
        toolCalls: this.toolCalls,
        finishReason: mapFinishReason(this.rawFinishReason),
        rawFinishReason: this.rawFinishReason,
        tokenUsage: this.usage,
        providerName: this.providerName,
        modelName: this.model ?? this.requestedModel,
        id: this.id,
      },
    });
  }

  private line(line: string): void {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (/^(data|event|id|retry)?:/.test(trimmed)) this.sawSse = true;
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (data === '') return;
    if (data === '[DONE]') {
      this.sawDone = true;
      return;
    }
    const root = JSONValue.object(JSONValue.parse(data));
    if (!root) throw new AIError('invalid_response', 'A stream event is not an object');
    this.chunk(root);
  }

  private chunk(root: JSONObject): void {
    if (root.error !== undefined && root.error !== null) {
      const message = JSONValue.string(JSONValue.object(root.error)?.message);
      const text = message ?? 'The provider reported an error in the stream';
      throw new AIError('provider', scrub(text, this.secrets));
    }
    this.id = JSONValue.string(root.id) ?? this.id;
    this.model = JSONValue.string(root.model) ?? this.model;

    const choice = JSONValue.object(JSONValue.array(root.choices)?.[0]);
    const delta = JSONValue.object(choice?.delta);
    if (delta && !this.finished) this.delta(delta);

    const reason = JSONValue.string(choice?.finish_reason);
    if (reason !== undefined && !this.finished) {
      this.rawFinishReason = reason;
      this.endToolCalls();
    }

    const usage = mapUsage(root.usage);
    if (usage) {
      this.usage = usage;
      this.emit({ type: 'usage', tokenUsage: usage });
    }
  }

  private delta(delta: JSONObject): void {
    const thinking = reasoningText(delta);
    if (thinking !== '') {
      this.thinking += thinking;
      this.emit({ type: 'thinkingDelta', text: thinking });
    }
    const text = contentText(delta.content);
    if (text !== '') {
      this.text += text;
      this.emit({ type: 'textDelta', text });
    }
    for (const item of JSONValue.array(delta.tool_calls) ?? []) {
      const call = JSONValue.object(item);
      if (call) this.toolDelta(call);
    }
  }

  private toolDelta(delta: JSONObject): void {
    const id = JSONValue.string(delta.id) || undefined;
    let index = JSONValue.int(delta.index);
    if (index === undefined) {
      // Some servers omit the index; a new id then marks a new call.
      const last = this.calls.get(this.lastIndex);
      index = last && id && last.id !== id ? this.lastIndex + 1 : this.lastIndex;
    }
    this.lastIndex = index;

    let call = this.calls.get(index);
    if (!call) {
      call = { args: '', started: false };
      this.calls.set(index, call);
    }
    const fn = JSONValue.object(delta.function);
    call.id = call.id ?? id;
    call.name = call.name ?? (JSONValue.string(fn?.name) || undefined);
    const fragment = JSONValue.string(fn?.arguments) ?? '';
    call.args += fragment;

    if (call.started) {
      if (fragment !== '') {
        this.emit({ type: 'toolCallDelta', index, argumentsDelta: fragment });
      }
    } else if (call.name !== undefined) {
      this.start(index, call);
    }
  }

  private start(index: number, call: PendingCall): void {
    call.started = true;
    call.id = call.id ?? `call_${index}`;
    this.emit({ type: 'toolCallStart', index, id: call.id, name: call.name ?? '' });
    if (call.args !== '') {
      this.emit({ type: 'toolCallDelta', index, argumentsDelta: call.args });
    }
  }

  private endToolCalls(): void {
    const ordered = [...this.calls.entries()].sort((a, b) => a[0] - b[0]);
    this.toolCalls = ordered.map(([index, call]) => {
      if (call.name === undefined) {
        throw new AIError('invalid_response', 'A tool call has no name');
      }
      if (!call.started) this.start(index, call);
      const toolCall = makeToolCall(call.id as string, call.name, call.args);
      this.emit({ type: 'toolCallEnd', index, toolCall });
      return toolCall;
    });
  }
}

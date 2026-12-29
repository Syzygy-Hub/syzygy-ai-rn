import { AIError } from '../contracts/AIError';
import type { ContentPart } from '../contracts/llm/ContentPart';
import type { LLMStreamEvent } from '../contracts/llm/LLMStreamEvent';
import type { ToolCall } from '../contracts/llm/ToolCall';
import { JSONValue } from '../types/JSONValue';
import type { JSONObject } from '../types/JSONValue';
import { claudeStreamError, mapClaudeUsage, mapStopReason, toolCallFrom } from './claudeMapping';
import { LineBuffer } from './exchange';
import type { StreamReader } from './exchange';

interface Block {
  start: JSONObject;
  text: string;
  signature: string;
  /** Position among the tool calls. */
  toolIndex: number;
  toolCall?: ToolCall;
}

/** Turns Claude's server-sent events into stream events and the final response. */
export class ClaudeStreamReader implements StreamReader {
  private readonly lines = new LineBuffer((line) => this.line(line));
  private readonly blocks = new Map<number, Block>();
  private usage: JSONObject = {};
  private rawStopReason?: string;
  private id?: string;
  private model?: string;
  private toolCount = 0;
  done = false;

  constructor(
    private readonly emit: (event: LLMStreamEvent) => void,
    private readonly providerName: string,
    private readonly requestedModel: string,
    private readonly secrets: string[],
  ) {}

  push(chunk: string): void {
    this.lines.push(chunk);
  }

  close(failure?: AIError): void {
    try {
      this.lines.flush();
    } catch (error) {
      // A cut-off last line is expected when the connection drops.
      if (!(error instanceof AIError) || error.code !== 'invalid_response') throw error;
    }
    if (this.done) return;
    if (failure?.code === 'timeout') throw failure;
    throw new AIError('stream_interrupted', 'The stream ended before the response was complete', {
      cause: failure,
    });
  }

  private line(line: string): void {
    // The event type is also inside the data, so `event:` lines are not needed.
    if (this.done || !line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '') return;
    const event = JSONValue.object(JSONValue.parse(data));
    if (!event) throw new AIError('invalid_response', 'A stream event is not an object');
    this.event(event);
  }

  private event(event: JSONObject): void {
    const index = JSONValue.int(event.index) ?? 0;
    switch (event.type) {
      case 'message_start': {
        const message = JSONValue.object(event.message);
        this.id = JSONValue.string(message?.id);
        this.model = JSONValue.string(message?.model);
        this.usage = { ...JSONValue.object(message?.usage) };
        break;
      }
      case 'content_block_start':
        this.startBlock(index, JSONValue.object(event.content_block) ?? {});
        break;
      case 'content_block_delta':
        this.delta(this.blocks.get(index), JSONValue.object(event.delta) ?? {});
        break;
      case 'content_block_stop':
        this.stopBlock(this.blocks.get(index));
        break;
      case 'message_delta': {
        const reason = JSONValue.string(JSONValue.object(event.delta)?.stop_reason);
        this.rawStopReason = reason ?? this.rawStopReason;
        const usage = JSONValue.object(event.usage);
        if (usage) {
          this.usage = { ...this.usage, ...usage };
          const tokenUsage = mapClaudeUsage(this.usage);
          if (tokenUsage) this.emit({ type: 'usage', tokenUsage });
        }
        break;
      }
      case 'message_stop':
        this.finish();
        break;
      case 'error':
        throw claudeStreamError(event.error, this.secrets);
      // `ping` and types added later are ignored.
    }
  }

  private startBlock(index: number, start: JSONObject): void {
    const block: Block = { start, text: '', signature: '', toolIndex: this.toolCount };
    this.blocks.set(index, block);
    if (start.type === 'tool_use') {
      const name = JSONValue.string(start.name);
      if (!name) throw new AIError('invalid_response', 'A tool call has no name');
      this.toolCount += 1;
      this.emit({
        type: 'toolCallStart',
        index: block.toolIndex,
        id: JSONValue.string(start.id) ?? '',
        name,
      });
    } else if (start.type === 'text') {
      this.text(block, JSONValue.string(start.text) ?? '');
    } else if (start.type === 'thinking') {
      this.thinking(block, JSONValue.string(start.thinking) ?? '');
    }
  }

  private delta(block: Block | undefined, delta: JSONObject): void {
    if (!block) return;
    const type = block.start.type;
    if (delta.type === 'text_delta' && type === 'text') {
      this.text(block, JSONValue.string(delta.text) ?? '');
    } else if (delta.type === 'thinking_delta' && type === 'thinking') {
      this.thinking(block, JSONValue.string(delta.thinking) ?? '');
    } else if (delta.type === 'signature_delta' && type === 'thinking') {
      block.signature += JSONValue.string(delta.signature) ?? '';
    } else if (delta.type === 'input_json_delta' && type === 'tool_use') {
      const fragment = JSONValue.string(delta.partial_json) ?? '';
      if (fragment === '') return;
      block.text += fragment;
      this.emit({ type: 'toolCallDelta', index: block.toolIndex, argumentsDelta: fragment });
    }
  }

  private text(block: Block, text: string): void {
    if (text === '') return;
    block.text += text;
    this.emit({ type: 'textDelta', text });
  }

  private thinking(block: Block, text: string): void {
    if (text === '') return;
    block.text += text;
    this.emit({ type: 'thinkingDelta', text });
  }

  private stopBlock(block: Block | undefined): void {
    if (!block || block.start.type !== 'tool_use' || block.toolCall) return;
    block.toolCall = toolCallFrom(block.start, block.text || block.start.input);
    this.emit({ type: 'toolCallEnd', index: block.toolIndex, toolCall: block.toolCall });
  }

  private finish(): void {
    const parts: ContentPart[] = [];
    const toolCalls: ToolCall[] = [];
    let content = '';
    for (const [, block] of [...this.blocks].sort((a, b) => a[0] - b[0])) {
      if (block.start.type === 'text') {
        content += block.text;
        parts.push({ type: 'text', text: block.text });
      } else if (block.start.type === 'thinking') {
        const signature = block.signature || undefined;
        parts.push({ type: 'thinking', text: block.text, signature });
      } else if (block.start.type === 'tool_use') {
        this.stopBlock(block);
        toolCalls.push(block.toolCall as ToolCall);
      }
    }
    this.done = true;
    this.emit({
      type: 'done',
      response: {
        content,
        parts,
        toolCalls,
        finishReason:
          this.rawStopReason === undefined ? 'unknown' : mapStopReason(this.rawStopReason),
        rawFinishReason: this.rawStopReason,
        tokenUsage: mapClaudeUsage(this.usage),
        providerName: this.providerName,
        modelName: this.model ?? this.requestedModel,
        id: this.id,
      },
    });
  }
}

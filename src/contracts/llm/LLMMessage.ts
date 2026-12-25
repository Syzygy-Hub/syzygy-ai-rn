import type { ContentPart } from './ContentPart';
import type { ToolCall } from './ToolCall';
import type { ToolCallResult } from './ToolCallResult';

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

export interface LLMMessageOptions {
  toolCalls?: ToolCall[];
  toolCallResult?: ToolCallResult;
}

export class LLMMessage {
  readonly role: MessageRole;
  readonly parts: ContentPart[];
  readonly toolCalls: ToolCall[];
  readonly toolCallResult?: ToolCallResult;

  /** A string becomes a single text part; an empty string becomes no parts. */
  constructor(role: MessageRole, content: string | ContentPart[], options: LLMMessageOptions = {}) {
    this.role = role;
    if (typeof content === 'string') {
      this.parts = content === '' ? [] : [{ type: 'text', text: content }];
    } else {
      this.parts = content;
    }
    this.toolCalls = options.toolCalls ?? [];
    this.toolCallResult = options.toolCallResult;
  }

  /** A `tool` message carrying the result of a tool call. */
  static toolResult(result: ToolCallResult): LLMMessage {
    return new LLMMessage('tool', [], { toolCallResult: result });
  }

  /** The text parts joined together. Other parts are ignored. */
  get text(): string {
    return this.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
  }
}

import type { LLMResponse, TokenUsage } from './LLMResponse';
import type { ToolCall } from './ToolCall';

export type LLMStreamEvent =
  | { type: 'textDelta'; text: string }
  | { type: 'thinkingDelta'; text: string }
  | { type: 'toolCallStart'; index: number; id: string; name: string }
  | { type: 'toolCallDelta'; index: number; argumentsDelta: string }
  | { type: 'toolCallEnd'; index: number; toolCall: ToolCall }
  | { type: 'usage'; tokenUsage: TokenUsage }
  | { type: 'done'; response: LLMResponse };

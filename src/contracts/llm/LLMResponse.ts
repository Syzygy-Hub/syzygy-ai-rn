import type { ContentPart } from './ContentPart';
import type { ToolCall } from './ToolCall';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

export type FinishReason = 'stop' | 'length' | 'toolCall' | 'contentFilter' | 'error' | 'unknown';

export interface LLMResponse {
  /** The text parts joined together. */
  content: string;
  parts: ContentPart[];
  /** Tool calls requested by the model; empty when there are none. */
  toolCalls: ToolCall[];
  finishReason?: FinishReason;
  /** The provider's own finish reason string. */
  rawFinishReason?: string;
  tokenUsage?: TokenUsage;
  providerName?: string;
  modelName?: string;
  id?: string;
}

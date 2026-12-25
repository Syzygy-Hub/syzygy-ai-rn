import type { JSONObject } from '../../types/JSONValue';
import type { CancellationSignal } from '../CancellationSignal';
import type { LLMMessage } from './LLMMessage';
import type { ToolDefinition } from './ToolDefinition';

export type ToolChoice = 'auto' | 'none' | 'required' | { type: 'tool'; name: string };

export type ResponseFormat =
  | { type: 'text' }
  | { type: 'jsonObject' }
  | { type: 'jsonSchema'; name: string; schema: JSONObject; strict: boolean };

export interface LLMRequest {
  messages: LLMMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stopSequences?: string[];
  /** Tools the model may call. When omitted, no tools are offered. */
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  responseFormat?: ResponseFormat;
  /**
   * In milliseconds. For `complete`, the limit for the whole call; for `stream`, the longest
   * wait without receiving anything.
   */
  timeoutMs?: number;
  requestId?: string;
  correlationId?: string;
  /** Cancels the request. */
  signal?: CancellationSignal;
}

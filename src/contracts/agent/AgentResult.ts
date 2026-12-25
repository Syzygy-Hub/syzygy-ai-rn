import type { LLMMessage } from '../llm/LLMMessage';
import type { TokenUsage } from '../llm/LLMResponse';
import type { AgentStep } from './AgentStep';

export type AgentStopReason = 'completed' | 'maxSteps' | 'tokenLimit' | 'length' | 'contentFilter';

export interface AgentResult {
  /** The text of the last model response. */
  finalAnswer: string;
  steps: AgentStep[];
  /** Summed over all model calls; absent when the provider reported none. */
  tokenUsage?: TokenUsage;
  stopReason: AgentStopReason;
  /** The full transcript, without the system prompt. Pass it as `history` to continue. */
  messages: LLMMessage[];
}

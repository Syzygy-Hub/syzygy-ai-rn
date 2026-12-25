import type { ToolCall } from '../llm/ToolCall';
import type { ToolResult } from './AgentTool';

export type AgentStepStatus =
  'ok' | 'error' | 'denied' | 'timeout' | 'notFound' | 'invalidArguments' | 'skipped';

/** One tool call requested by the model, and what came of it. */
export interface AgentStep {
  toolCall: ToolCall;
  result: ToolResult;
  status: AgentStepStatus;
}

import type { JSONObject } from '../../types/JSONValue';
import type { ToolDefinition } from '../llm/ToolDefinition';

/** Default time limit for one tool execution. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30000;

export interface ToolResult {
  output: string;
  isError?: boolean;
  metadata?: Record<string, string>;
}

export interface AgentTool extends ToolDefinition {
  execute(args: JSONObject): Promise<ToolResult>;
  /** When true the tool runs only if the agent's approver allows it. Default false. */
  requiresApproval?: boolean;
  /** Default {@link DEFAULT_TOOL_TIMEOUT_MS}. */
  timeoutMs?: number;
}

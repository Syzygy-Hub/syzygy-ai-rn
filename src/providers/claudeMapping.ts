import { AIError } from '../contracts/AIError';
import type { AIErrorCode } from '../contracts/AIError';
import type { ContentPart } from '../contracts/llm/ContentPart';
import type { LLMMessage } from '../contracts/llm/LLMMessage';
import type { LLMRequest, ToolChoice } from '../contracts/llm/LLMRequest';
import type { FinishReason, LLMResponse, TokenUsage } from '../contracts/llm/LLMResponse';
import type { ToolCall } from '../contracts/llm/ToolCall';
import { JSONValue } from '../types/JSONValue';
import type { JSONObject } from '../types/JSONValue';
import { errorBody, httpMessage, retryAfterMs, scrub } from './httpErrors';
import { makeToolCall } from './openAIMapping';

const DEFAULT_MAX_TOKENS = 16000;
const PROMPT_TOO_LONG = /prompt is too long/i;

// ── Request ────────────────────────────────────────────────────────────────

function mapPart(part: ContentPart): JSONObject | undefined {
  switch (part.type) {
    case 'text':
      return part.text === '' ? undefined : { type: 'text', text: part.text };
    case 'image':
      return {
        type: 'image',
        source:
          part.url !== undefined
            ? { type: 'url', url: part.url }
            : { type: 'base64', media_type: part.mimeType, data: part.data },
      };
    case 'thinking':
      return undefined;
    case 'file':
      throw new AIError('invalid_request', 'The Claude connector does not send file parts');
  }
}

function mapContent(message: LLMMessage): JSONObject[] {
  const blocks = message.parts
    .map(mapPart)
    .filter((block): block is JSONObject => block !== undefined);
  if (message.role === 'assistant') {
    for (const call of message.toolCalls) {
      blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
    }
  }
  return blocks;
}

function mapMessages(messages: LLMMessage[]): JSONObject[] {
  const mapped: JSONObject[] = [];
  // The content of the user message that collects tool results in a row.
  let results: JSONObject[] | undefined;
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const result = message.toolCallResult;
      if (!result) throw new AIError('invalid_request', 'A tool message needs a toolCallResult');
      if (!results) {
        results = [];
        mapped.push({ role: 'user', content: results });
      }
      results.push({
        type: 'tool_result',
        tool_use_id: result.toolCallId,
        content: result.content,
        ...(result.isError ? { is_error: true } : {}),
      });
      continue;
    }
    results = undefined;
    const content = mapContent(message);
    // The API rejects a message with no content.
    if (content.length > 0) mapped.push({ role: message.role, content });
  }
  return mapped;
}

function mapToolChoice(choice: ToolChoice): JSONObject {
  if (typeof choice !== 'string') return { type: 'tool', name: choice.name };
  return { type: choice === 'required' ? 'any' : choice };
}

/** `temperature` and `topP` are left out: API version 2026-10-21 rejects them. */
export function buildClaudeBody(request: LLMRequest, stream: boolean): JSONObject {
  const body: JSONObject = {
    model: request.model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: mapMessages(request.messages),
  };
  const system = request.messages
    .filter((message) => message.role === 'system' && message.text !== '')
    .map((message) => message.text);
  if (system.length > 0) body.system = system.join('\n\n');
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
  }
  if (request.toolChoice !== undefined) body.tool_choice = mapToolChoice(request.toolChoice);
  if (request.stopSequences?.length) body.stop_sequences = request.stopSequences;
  const format = request.responseFormat;
  if (format?.type === 'jsonObject') {
    throw new AIError(
      'invalid_request',
      'Claude needs a JSON schema, not plain JSON-object format',
    );
  }
  if (format?.type === 'jsonSchema') {
    body.output_config = { format: { type: 'json_schema', schema: format.schema } };
  }
  if (stream) body.stream = true;
  return body;
}

// ── Response ───────────────────────────────────────────────────────────────

export function mapStopReason(raw: string): FinishReason {
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'toolCall';
    case 'refusal':
      return 'contentFilter';
    default:
      return 'unknown';
  }
}

export function mapClaudeUsage(value: JSONValue | undefined): TokenUsage | undefined {
  const usage = JSONValue.object(value);
  if (!usage) return undefined;
  const read = JSONValue.number(usage.cache_read_input_tokens);
  const promptTokens =
    (JSONValue.number(usage.input_tokens) ?? 0) +
    (read ?? 0) +
    (JSONValue.number(usage.cache_creation_input_tokens) ?? 0);
  const completionTokens = JSONValue.number(usage.output_tokens) ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(read !== undefined ? { cachedPromptTokens: read } : {}),
  };
}

/** The error for an `error` object sent with a 2xx status. */
export function claudeStreamError(value: JSONValue | undefined, secrets: string[]): AIError {
  const error = JSONValue.object(value);
  const codes: Record<string, AIErrorCode> = {
    rate_limit_error: 'rate_limited',
    overloaded_error: 'provider',
    api_error: 'provider',
    authentication_error: 'authentication',
    permission_error: 'permission_denied',
    billing_error: 'permission_denied',
    not_found_error: 'not_found',
    invalid_request_error: 'invalid_request',
    request_too_large: 'invalid_request',
    timeout_error: 'timeout',
  };
  const type = JSONValue.string(error?.type) ?? '';
  const named = Object.prototype.hasOwnProperty.call(codes, type) ? codes[type] : 'provider';
  const message = JSONValue.string(error?.message) ?? 'The provider reported an error';
  const tooLong = named === 'invalid_request' && PROMPT_TOO_LONG.test(message);
  return new AIError(tooLong ? 'context_length_exceeded' : named, scrub(message, secrets));
}

function claudeCode(status: number, message: string): AIErrorCode {
  if (status === 401) return 'authentication';
  if (status === 402 || status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status === 400 && PROMPT_TOO_LONG.test(message)) return 'context_length_exceeded';
  return status >= 400 && status < 500 ? 'invalid_request' : 'provider';
}

/** The error for a non-2xx response. */
export function claudeHttpError(
  status: number,
  headers: Record<string, string>,
  body: string,
  secrets: string[],
): AIError {
  const detail = JSONValue.string(errorBody(body)?.message);
  return new AIError(claudeCode(status, detail ?? ''), httpMessage(status, detail, secrets), {
    status,
    retryAfterMs: retryAfterMs(headers['retry-after']),
  });
}

export function toolCallFrom(block: JSONObject, raw: JSONValue | undefined): ToolCall {
  const name = JSONValue.string(block.name);
  if (!name) throw new AIError('invalid_response', 'A tool call has no name');
  return makeToolCall(JSONValue.string(block.id) ?? '', name, raw);
}

export function parseClaudeResponse(
  body: string,
  providerName: string,
  requestedModel: string,
  secrets: string[],
): LLMResponse {
  const root = JSONValue.object(JSONValue.parse(body));
  if (root?.type === 'error') throw claudeStreamError(root.error, secrets);
  const blocks = JSONValue.array(root?.content);
  if (!root || !blocks) throw new AIError('invalid_response', 'The response has no content');

  const parts: ContentPart[] = [];
  const toolCalls: ToolCall[] = [];
  let content = '';
  for (const item of blocks) {
    const block = JSONValue.object(item);
    if (block?.type === 'text') {
      const text = JSONValue.string(block.text) ?? '';
      content += text;
      parts.push({ type: 'text', text });
    } else if (block?.type === 'thinking') {
      parts.push({
        type: 'thinking',
        text: JSONValue.string(block.thinking) ?? '',
        signature: JSONValue.string(block.signature),
      });
    } else if (block?.type === 'tool_use') {
      toolCalls.push(toolCallFrom(block, block.input));
    }
  }
  const raw = JSONValue.string(root.stop_reason);
  return {
    content,
    parts,
    toolCalls,
    finishReason: raw === undefined ? undefined : mapStopReason(raw),
    rawFinishReason: raw,
    tokenUsage: mapClaudeUsage(root.usage),
    providerName,
    modelName: JSONValue.string(root.model) ?? requestedModel,
    id: JSONValue.string(root.id),
  };
}

import { AIError } from '../contracts/AIError';
import type { ContentPart } from '../contracts/llm/ContentPart';
import type { LLMMessage } from '../contracts/llm/LLMMessage';
import type { LLMRequest, ResponseFormat, ToolChoice } from '../contracts/llm/LLMRequest';
import type { FinishReason, LLMResponse, TokenUsage } from '../contracts/llm/LLMResponse';
import type { ToolCall } from '../contracts/llm/ToolCall';
import { JSONValue } from '../types/JSONValue';
import type { JSONObject } from '../types/JSONValue';

// ── Request ────────────────────────────────────────────────────────────────

function mapPart(part: Exclude<ContentPart, { type: 'thinking' }>): JSONObject {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text };
    case 'image': {
      const url = part.url ?? `data:${part.mimeType};base64,${part.data}`;
      return { type: 'image_url', image_url: { url } };
    }
    case 'file':
      return {
        type: 'file',
        file: {
          ...(part.filename ? { filename: part.filename } : {}),
          file_data: `data:${part.mimeType};base64,${part.data}`,
        },
      };
  }
}

function mapMessage(message: LLMMessage): JSONObject {
  if (message.role === 'tool') {
    const result = message.toolCallResult;
    if (!result) throw new AIError('invalid_request', 'A tool message needs a toolCallResult');
    return { role: 'tool', tool_call_id: result.toolCallId, content: result.content };
  }

  const parts = message.parts.filter(
    (part): part is Exclude<ContentPart, { type: 'thinking' }> => part.type !== 'thinking',
  );
  let content: JSONValue;
  if (parts.length === 0) content = '';
  else if (parts.length === 1 && parts[0].type === 'text') content = parts[0].text;
  else content = parts.map(mapPart);

  const mapped: JSONObject = { role: message.role, content };
  if (message.role === 'assistant' && message.toolCalls.length > 0) {
    if (content === '') mapped.content = null;
    mapped.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSONValue.stringify(call.arguments) },
    }));
  }
  return mapped;
}

function mapToolChoice(choice: ToolChoice): JSONValue {
  return typeof choice === 'string'
    ? choice
    : { type: 'function', function: { name: choice.name } };
}

function mapResponseFormat(format: ResponseFormat): JSONObject | undefined {
  switch (format.type) {
    case 'text':
      return undefined;
    case 'jsonObject':
      return { type: 'json_object' };
    case 'jsonSchema':
      return {
        type: 'json_schema',
        json_schema: { name: format.name, schema: format.schema, strict: format.strict },
      };
  }
}

export interface BodyOptions {
  stream: boolean;
  maxTokensField: string;
  includeUsageInStream: boolean;
}

export function buildBody(request: LLMRequest, options: BodyOptions): JSONObject {
  const body: JSONObject = { model: request.model, messages: request.messages.map(mapMessage) };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.stopSequences?.length) body.stop = request.stopSequences;
  if (request.maxTokens !== undefined) body[options.maxTokensField] = request.maxTokens;
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }));
  }
  if (request.toolChoice !== undefined) body.tool_choice = mapToolChoice(request.toolChoice);
  const format = request.responseFormat && mapResponseFormat(request.responseFormat);
  if (format) body.response_format = format;
  if (options.stream) {
    body.stream = true;
    if (options.includeUsageInStream) body.stream_options = { include_usage: true };
  }
  return body;
}

// ── Response ───────────────────────────────────────────────────────────────

export function mapFinishReason(raw: string): FinishReason {
  switch (raw) {
    case 'stop':
    case 'length':
      return raw;
    case 'tool_calls':
    case 'function_call':
      return 'toolCall';
    case 'content_filter':
      return 'contentFilter';
    default:
      return 'unknown';
  }
}

export function mapUsage(value: JSONValue | undefined): TokenUsage | undefined {
  const usage = JSONValue.object(value);
  if (!usage) return undefined;
  const promptTokens = JSONValue.number(usage.prompt_tokens) ?? 0;
  const completionTokens = JSONValue.number(usage.completion_tokens) ?? 0;
  const result: TokenUsage = {
    promptTokens,
    completionTokens,
    totalTokens: JSONValue.number(usage.total_tokens) ?? promptTokens + completionTokens,
  };
  const cached = JSONValue.number(
    JSONValue.object(usage.prompt_tokens_details)?.cached_tokens ?? null,
  );
  const reasoning = JSONValue.number(
    JSONValue.object(usage.completion_tokens_details)?.reasoning_tokens ?? null,
  );
  if (cached !== undefined) result.cachedPromptTokens = cached;
  if (reasoning !== undefined) result.reasoningTokens = reasoning;
  return result;
}

export function makeToolCall(id: string, name: string, raw: JSONValue | undefined): ToolCall {
  const direct = JSONValue.object(raw);
  if (direct) return { id, name, arguments: direct };
  const text = raw === undefined || raw === null ? '' : String(raw);
  if (text.trim() === '') return { id, name, arguments: {} };
  try {
    const parsed = JSONValue.object(JSONValue.parse(text));
    if (parsed) return { id, name, arguments: parsed };
  } catch {
    // Reported through invalidArguments.
  }
  return { id, name, arguments: {}, invalidArguments: text };
}

/** Text of a `content` field, which may be a string or a list of text parts. */
export function contentText(value: JSONValue | undefined): string {
  if (typeof value === 'string') return value;
  return (JSONValue.array(value) ?? [])
    .map((part) => JSONValue.string(JSONValue.object(part)?.text) ?? '')
    .join('');
}

export function reasoningText(message: JSONObject): string {
  return JSONValue.string(message.reasoning_content) ?? JSONValue.string(message.reasoning) ?? '';
}

export function buildParts(thinking: string, text: string): ContentPart[] {
  const parts: ContentPart[] = [];
  if (thinking !== '') parts.push({ type: 'thinking', text: thinking });
  if (text !== '') parts.push({ type: 'text', text });
  return parts;
}

export function parseResponse(
  body: JSONValue,
  providerName: string,
  requestedModel: string,
): LLMResponse {
  const root = JSONValue.object(body);
  const choice = JSONValue.object(JSONValue.array(root?.choices)?.[0]);
  const message = JSONValue.object(choice?.message);
  if (!root || !choice || !message) {
    throw new AIError('invalid_response', 'The response has no message');
  }
  const text = contentText(message.content);
  const raw = JSONValue.string(choice.finish_reason);
  const toolCalls = (JSONValue.array(message.tool_calls) ?? []).map((item, index) => {
    const call = JSONValue.object(item);
    const fn = JSONValue.object(call?.function);
    const name = JSONValue.string(fn?.name);
    if (!name) throw new AIError('invalid_response', 'A tool call has no name');
    return makeToolCall(JSONValue.string(call?.id) ?? `call_${index}`, name, fn?.arguments);
  });
  return {
    content: text,
    parts: buildParts(reasoningText(message), text),
    toolCalls,
    finishReason: raw === undefined ? undefined : mapFinishReason(raw),
    rawFinishReason: raw,
    tokenUsage: mapUsage(root.usage),
    providerName,
    modelName: JSONValue.string(root.model) ?? requestedModel,
    id: JSONValue.string(root.id),
  };
}

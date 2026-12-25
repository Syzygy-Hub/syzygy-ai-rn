import { AIError } from '../contracts/AIError';
import type { AgentProtocol } from '../contracts/agent/AgentProtocol';
import { resolveMaxSteps } from '../contracts/agent/AgentRequest';
import type { AgentRequest } from '../contracts/agent/AgentRequest';
import type { AgentResult, AgentStopReason } from '../contracts/agent/AgentResult';
import type { AgentStep, AgentStepStatus } from '../contracts/agent/AgentStep';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../contracts/agent/AgentTool';
import type { AgentTool, ToolResult } from '../contracts/agent/AgentTool';
import type { CancellationSignal } from '../contracts/CancellationSignal';
import { LLMMessage } from '../contracts/llm/LLMMessage';
import type { LLMProvider } from '../contracts/llm/LLMProvider';
import type { LLMResponse, TokenUsage } from '../contracts/llm/LLMResponse';
import type { ToolCall } from '../contracts/llm/ToolCall';

export interface AgentOptions {
  provider: LLMProvider;
  model: string;
  systemPrompt?: string;
  /** Asked before running a tool that has `requiresApproval`. Without it such tools are denied. */
  approve?: (call: ToolCall) => Promise<boolean>;
}

interface Run {
  signal: CancellationSignal;
  /** Settles with the work, or rejects as soon as the run is cancelled or times out. */
  guard<T>(work: Promise<T>): Promise<T>;
  check(): void;
  dispose(): void;
}

interface AbortControllerLike {
  signal: CancellationSignal;
  abort(): void;
}

function startRun(request: AgentRequest): Run {
  const Controller = (globalThis as unknown as { AbortController: new () => AbortControllerLike })
    .AbortController;
  const controller = new Controller();
  let failure: AIError | undefined;
  let interrupt: (error: AIError) => void = () => undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    interrupt = (error): void => {
      if (failure) return;
      failure = error;
      reject(error);
      controller.abort();
    };
  });
  interrupted.catch(() => undefined);

  const onAbort = (): void => interrupt(new AIError('cancelled', 'The run was cancelled'));
  if (request.signal?.aborted) onAbort();
  else request.signal?.addEventListener('abort', onAbort);

  const { timeoutMs } = request;
  const timer =
    timeoutMs !== undefined && Number.isFinite(timeoutMs)
      ? setTimeout(
          () => interrupt(new AIError('timeout', `The run exceeded ${timeoutMs} ms`)),
          Math.max(0, timeoutMs),
        )
      : undefined;

  return {
    signal: controller.signal,
    guard: <T>(work: Promise<T>): Promise<T> => Promise.race([interrupted, work]),
    check: (): void => {
      if (failure) throw failure;
    },
    dispose: (): void => {
      if (timer !== undefined) clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    },
  };
}

function addUsage(total: TokenUsage | undefined, next: TokenUsage | undefined): typeof total {
  if (!next) return total;
  if (!total) return { ...next };
  const sum = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  return {
    promptTokens: total.promptTokens + next.promptTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    cachedPromptTokens: sum(total.cachedPromptTokens, next.cachedPromptTokens),
    reasoningTokens: sum(total.reasoningTokens, next.reasoningTokens),
  };
}

function failed(output: string): ToolResult {
  return { output, isError: true };
}

/**
 * Runs a model with tools until it answers. Tools run one at a time, in the order requested.
 * A tool that times out cannot be stopped; its late result is ignored.
 */
export class Agent implements AgentProtocol {
  constructor(private readonly options: AgentOptions) {}

  async run(request: AgentRequest): Promise<AgentResult> {
    const run = startRun(request);
    try {
      return await this.loop(request, run);
    } finally {
      run.dispose();
    }
  }

  private async loop(request: AgentRequest, run: Run): Promise<AgentResult> {
    const { provider, model, systemPrompt } = this.options;
    const tools = request.tools ?? [];
    const definitions = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    const system = systemPrompt ? [new LLMMessage('system', systemPrompt)] : [];
    const messages = [...(request.history ?? []), new LLMMessage('user', request.input)];
    const steps: AgentStep[] = [];
    const maxSteps = resolveMaxSteps(request.maxSteps);
    let usage: TokenUsage | undefined;

    const record = (call: ToolCall, status: AgentStepStatus, result: ToolResult): void => {
      steps.push({ toolCall: call, status, result });
      messages.push(
        LLMMessage.toolResult({
          toolCallId: call.id,
          content: result.output,
          isError: result.isError ?? false,
        }),
      );
    };

    for (let step = 1; ; step += 1) {
      run.check();
      let response: LLMResponse;
      try {
        response = await run.guard(
          provider.complete({
            model,
            messages: [...system, ...messages],
            tools: definitions.length > 0 ? definitions : undefined,
            signal: run.signal,
          }),
        );
      } catch (error) {
        run.check();
        if (error instanceof AIError) throw error;
        throw new AIError('provider', 'The provider failed', { cause: error });
      }
      usage = addUsage(usage, response.tokenUsage);
      const calls = response.toolCalls ?? [];
      messages.push(
        new LLMMessage('assistant', response.parts?.length ? response.parts : response.content, {
          toolCalls: calls,
        }),
      );

      const truncated =
        response.finishReason === 'length' || response.finishReason === 'contentFilter'
          ? response.finishReason
          : undefined;
      let stopReason: AgentStopReason | undefined;
      if (calls.length === 0) stopReason = truncated ?? 'completed';
      else if (truncated) stopReason = truncated;
      else if (step >= maxSteps) stopReason = 'maxSteps';
      else if (
        request.maxTotalTokens !== undefined &&
        (usage?.totalTokens ?? 0) >= request.maxTotalTokens
      ) {
        stopReason = 'tokenLimit';
      }

      if (stopReason) {
        for (const call of calls) {
          record(call, 'skipped', failed('Tool was not run'));
        }
        return {
          finalAnswer: response.content,
          steps,
          tokenUsage: usage,
          stopReason,
          messages,
        };
      }

      for (const call of calls) {
        run.check();
        const [status, result] = await this.runTool(call, tools, run);
        record(call, status, result);
      }
    }
  }

  private async runTool(
    call: ToolCall,
    tools: AgentTool[],
    run: Run,
  ): Promise<[AgentStepStatus, ToolResult]> {
    const tool = tools.find((candidate) => candidate.name === call.name);
    if (!tool) return ['notFound', failed(`Unknown tool: ${call.name}`)];
    if (call.invalidArguments !== undefined) {
      return ['invalidArguments', failed('Invalid tool arguments')];
    }
    if (tool.requiresApproval) {
      const { approve } = this.options;
      // An approver that throws denies the call.
      const approved = approve
        ? await run.guard((async (): Promise<boolean> => approve(call))().catch(() => false))
        : false;
      run.check();
      if (approved !== true) return ['denied', failed('Tool call was denied')];
    }

    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const execution = (async (): Promise<[AgentStepStatus, ToolResult]> => {
      try {
        const result = await tool.execute(call.arguments);
        return [result.isError ? 'error' : 'ok', result];
      } catch {
        // The exception text stays on the device.
        return ['error', failed('Tool execution failed')];
      }
    })();
    const timeout = new Promise<[AgentStepStatus, ToolResult]>((resolve) => {
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(
          () => resolve(['timeout', failed('Tool execution timed out')]),
          timeoutMs,
        );
      }
    });
    try {
      return await run.guard(Promise.race([execution, timeout]));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

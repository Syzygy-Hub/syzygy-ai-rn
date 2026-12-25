import { Agent, AIError, LLMMessage } from '../index';
import type { AgentTool, LLMProvider, LLMResponse } from '../index';

const response = (extra: Partial<LLMResponse> = {}): LLMResponse => ({
  content: '',
  parts: [],
  toolCalls: [],
  finishReason: 'stop',
  ...extra,
});

function scripted(...responses: LLMResponse[]): LLMProvider {
  return {
    complete: async () => responses.shift() ?? response(),
    stream: () => {
      throw new Error('unused');
    },
  };
}

const call = { id: 'c', name: 't', arguments: {} };
const tool = (extra: Partial<AgentTool> = {}): AgentTool => ({
  name: 't',
  description: 'd',
  inputSchema: {},
  execute: async () => ({ output: 'ok' }),
  ...extra,
});

const run = (provider: LLMProvider, tools: AgentTool[] = [tool()]) =>
  new Agent({ provider, model: 'm' }).run({ input: 'go', tools });

describe('Agent', () => {
  it.each(['length', 'contentFilter'] as const)('stops on %s', async (reason) => {
    const plain = await run(scripted(response({ finishReason: reason })));
    expect(plain.stopReason).toBe(reason);
    const withCall = await run(scripted(response({ finishReason: reason, toolCalls: [call] })));
    expect(withCall.stopReason).toBe(reason);
    expect(withCall.steps[0].status).toBe('skipped');
  });

  it('denies a tool that needs approval when there is no approver', async () => {
    const result = await run(scripted(response({ toolCalls: [call] })), [
      tool({ requiresApproval: true }),
    ]);
    expect(result.steps[0].status).toBe('denied');
  });

  it('reports invalid arguments and tool errors', async () => {
    const result = await run(
      scripted(
        response({ toolCalls: [{ ...call, invalidArguments: '[' }, call] }),
        response({ content: 'x' }),
      ),
      [tool({ execute: async () => ({ output: 'no', isError: true }) })],
    );
    expect(result.steps.map((s) => s.status)).toEqual(['invalidArguments', 'error']);
  });

  it('sends the fixed tool result texts', async () => {
    const texts = async (extra: Partial<LLMResponse>, tools: AgentTool[]): Promise<string[]> => {
      const result = await run(scripted(response({ toolCalls: [call], ...extra })), tools);
      return result.steps.map((s) => s.result.output);
    };
    expect(await texts({ finishReason: 'length' }, [tool()])).toEqual(['Tool was not run']);
    expect(await texts({}, [tool({ requiresApproval: true })])).toEqual(['Tool call was denied']);
    expect(await texts({}, [])).toEqual(['Unknown tool: t']);
    expect(await texts({ toolCalls: [{ ...call, invalidArguments: '[' }] }, [tool()])).toEqual([
      'Invalid tool arguments',
    ]);
    const slow = tool({ timeoutMs: 1, execute: () => new Promise(() => undefined) });
    expect(await texts({}, [slow])).toEqual(['Tool execution timed out']);
  });

  it('passes provider errors through and wraps others', async () => {
    const failing = (error: unknown): LLMProvider => ({
      ...scripted(),
      complete: async () => {
        throw error;
      },
    });
    await expect(run(failing(new AIError('rate_limited', 'slow')))).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await expect(run(failing(new Error('x')))).rejects.toMatchObject({ code: 'provider' });
  });

  it('times out the whole run and cancels the model call', async () => {
    let aborted = false;
    const stuck: LLMProvider = {
      ...scripted(),
      complete: (request) => {
        request.signal?.addEventListener('abort', () => (aborted = true));
        return new Promise(() => undefined);
      },
    };
    const agent = new Agent({ provider: stuck, model: 'm' });
    await expect(agent.run({ input: 'go', timeoutMs: 20 })).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(aborted).toBe(true);
  });

  it('LLMMessage.text joins text parts only', () => {
    const message = new LLMMessage('assistant', [
      { type: 'text', text: 'a' },
      { type: 'thinking', text: 'no' },
      { type: 'text', text: 'b' },
    ]);
    expect(message.text).toBe('ab');
  });
});

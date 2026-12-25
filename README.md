[![React Native](https://img.shields.io/badge/React%20Native-TypeScript-7F77DD?style=flat)](https://reactnative.dev/) [![TypeScript](https://img.shields.io/badge/TypeScript-5.0-1D9E75?logo=typescript&logoColor=white&style=flat)](https://typescriptlang.org) [![CI](https://img.shields.io/github/actions/workflow/status/Syzygy-Hub/syzygy-ai-rn/ci.yml?label=ci&style=flat)](https://github.com/Syzygy-Hub/syzygy-ai-rn/actions/workflows/ci.yml) [![Version](https://img.shields.io/badge/version-3.5.0-D85A30?style=flat)](https://github.com/Syzygy-Hub/syzygy-ai-rn/releases) [![License](https://img.shields.io/badge/License-MIT-green?style=flat)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Syzygy-Hub/.github/main/brand/assets/banners/syzygy-banner-dark-1200.png">
  <img src="https://raw.githubusercontent.com/Syzygy-Hub/.github/main/brand/assets/banners/syzygy-banner-light-1200.png" alt="Syzygy" width="600">
</picture>

# syzygy-ai-rn

The AI layer of the Syzygy React Native ecosystem: an LLM provider for OpenAI-compatible servers, a tool-calling agent, and contracts for embeddings, retrieval and memory.

## About

syzygy-ai-rn sits on top of the Syzygy Foundation layer. It ships `OpenAICompatibleProvider` (complete and streaming) and `Agent` (tool calling), and defines contracts for retrieval-augmented generation, text embeddings and conversation memory. It has no third-party dependencies.

## Role in the Syzygy Ecosystem

`syzygy-ai-rn` is the AI peer layer — it depends only on `syzygy-foundation-rn` and defines the contracts that AI-powered features consume.

Full ecosystem architecture: [ecosystem-fragment.md](https://github.com/Syzygy-Hub/.github/blob/main/docs/ecosystem-fragment.md)

### Contracts

| Contract | Description |
|---|---|
| `LLMProvider` | LLM backend: `complete` and `stream` (implemented by `OpenAICompatibleProvider`) |
| `AgentProtocol` | Tool-calling loop (implemented by `Agent`) |
| `HttpTransport` | How the provider sends HTTP (default `XhrTransport`) |
| `RAGProvider` | Retrieval-augmented generation interface |
| `MemoryManager` | Conversation context management contract |
| `EmbeddingProvider` | Abstract interface for generating text embeddings |

## What's New in v3.5.0

`OpenAICompatibleProvider`, `Agent`, typed stream events, multi-part messages and a new error model. This release has breaking changes; see [CHANGELOG.md](CHANGELOG.md) for each one and how to migrate.

## Quick start

```typescript
import { LLMMessage, OpenAICompatibleProvider } from 'syzygy-ai-rn'

export async function ask(sessionToken: string, question: string): Promise<string> {
  const provider = new OpenAICompatibleProvider({
    baseUrl: 'https://api.your-app.example/v1', // your server, which holds the provider key
    headers: { Authorization: `Bearer ${sessionToken}` },
  })
  const response = await provider.complete({
    model: 'your-model',
    messages: [new LLMMessage('user', question)],
  })
  return response.content
}
```

## API keys

**Never put a provider API key inside an app.** Anyone can extract it from the app and spend your money.

- **Production:** point `baseUrl` at your own server. It holds the provider key and checks the app user's login. Send the login token in `headers` and give no `apiKey`.
- **A key in the app** is only for local testing, or when each user enters their own.

```typescript
import { OpenAICompatibleProvider } from 'syzygy-ai-rn'

// Production: your server adds the provider key.
export const viaYourServer = (sessionToken: string): OpenAICompatibleProvider =>
  new OpenAICompatibleProvider({
    baseUrl: 'https://api.your-app.example/v1',
    headers: { Authorization: `Bearer ${sessionToken}` },
  })

// Each user brings their own key, kept in the device's secure storage.
export const withUsersKey = (readKey: () => Promise<string | null>): OpenAICompatibleProvider =>
  new OpenAICompatibleProvider({ baseUrl: 'https://llm.example/v1', apiKey: readKey })
```

Plain `http` is rejected except for `localhost`, `127.0.0.1` and `[::1]`, unless `allowInsecureHttp` is set.

## Streaming

```typescript
import { LLMMessage } from 'syzygy-ai-rn'
import type { LLMProvider, LLMResponse } from 'syzygy-ai-rn'

export async function streamAnswer(
  provider: LLMProvider,
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<LLMResponse | undefined> {
  const request = { model: 'your-model', messages: [new LLMMessage('user', 'Hello')], signal }
  for await (const event of provider.stream(request)) {
    if (event.type === 'textDelta') onText(event.text)
    if (event.type === 'done') return event.response
  }
  return undefined
}
```

Events are `textDelta`, `thinkingDelta`, `toolCallStart`, `toolCallDelta`, `toolCallEnd`, `usage` and `done`. There is exactly one `done` and it is last. A failure makes the loop throw, with no `done`. Leaving the loop, or aborting the signal, cancels the HTTP request.

## Tools and agent

```typescript
import { Agent, JSONValue } from 'syzygy-ai-rn'
import type { AgentTool, LLMProvider } from 'syzygy-ai-rn'

const add: AgentTool = {
  name: 'add',
  description: 'Adds two numbers',
  inputSchema: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  },
  execute: async (args) => {
    const sum = (JSONValue.number(args.a) ?? 0) + (JSONValue.number(args.b) ?? 0)
    return { output: String(sum) }
  },
}

export async function calculate(provider: LLMProvider): Promise<string> {
  const agent = new Agent({
    provider,
    model: 'your-model',
    systemPrompt: 'Answer briefly.',
    approve: async (call) => call.name === 'add', // asked for tools with requiresApproval
  })
  const result = await agent.run({ input: 'What is 2 + 3?', tools: [add], maxSteps: 5 })
  return result.stopReason === 'completed' ? result.finalAnswer : `Stopped: ${result.stopReason}`
}
```

- `maxSteps` is the maximum number of model calls (default 10). Tool calls from the last allowed call are not run; `stopReason` is `maxSteps`.
- `maxTotalTokens` and `timeoutMs` limit the whole run. Pass `history: result.messages` to continue a conversation.
- Unknown tools, bad arguments, denied approvals, timeouts and thrown errors are reported to the model as error results. Exception text is never sent.
- A tool that times out cannot be stopped from outside; its late result is ignored.

## Errors

Every failure is an `AIError` with a `code`, and where relevant `status`, `retryAfterMs` and `cause`. Nothing is retried automatically.

```typescript
import { AIError } from 'syzygy-ai-rn'

export function describe(error: unknown): string {
  if (!(error instanceof AIError)) return 'Unexpected error'
  switch (error.code) {
    case 'authentication':
      return 'Please sign in again'
    case 'rate_limited':
      return `Try again in ${Math.ceil((error.retryAfterMs ?? 1000) / 1000)} s`
    default:
      return error.message
  }
}
```

Codes: `authentication`, `permission_denied`, `rate_limited`, `network`, `timeout`, `invalid_request`, `not_found`, `context_length_exceeded`, `provider`, `invalid_response`, `stream_interrupted`, `cancelled`.

## Transport

The default `XhrTransport` uses `XMLHttpRequest`, because React Native's `fetch` cannot stream. Pass `transport` to use your own `HttpTransport`.

- `XMLHttpRequest` follows redirects and cannot be told not to. A redirected response is rejected with a `provider` error, but the redirected request has already been made, and whether `Authorization` went with it is up to the platform. Point `baseUrl` at an address that does not redirect.
- `timeoutMs` (default 60000) limits the whole call for `complete`; for `stream` it is the longest wait without receiving anything.
- Bodies and keys are never logged.

## RAG

```typescript
import type { RAGChunk, RAGProvider } from 'syzygy-ai-rn'

export const search = (rag: RAGProvider): Promise<RAGChunk[]> =>
  rag.retrieve('how do I reset my password?', { maxResults: 5, scoreThreshold: 0.7 })
```

## Timestamps

```typescript
import { SyzygyTimestamp, createSyzygyTimestamp } from 'syzygy-foundation-rn'
import type { MemoryEntry } from 'syzygy-ai-rn'

export const entry: MemoryEntry = {
  id: '1',
  content: 'fact',
  type: 'fact',
  timestamp: SyzygyTimestamp.now(),
}
export const fixed = createSyzygyTimestamp(1_700_000_000_000)
```

## Release Process

Releases follow the Syzygy tag-push release flow:

1. Create a `release/X.X.X` branch
2. Bump the version in `syzygy.yml`, `package.json`, the README badge, and `CHANGELOG.md`
3. Open a PR to `main` and wait for CI to pass
4. Merge the PR
5. Push the tag: `git tag X.X.X` and `git push origin X.X.X`

For the full release standard see the [Syzygy-Hub/.github release standard](https://github.com/Syzygy-Hub/.github/blob/main/engineering/standards/release-standard.md).

## Platforms

| Platform | Min Version | Package Manager | Status |
|---|---|---|---|
| React Native | 0.71+ | npm | ✅ Supported |

## Requirements

- React Native 0.71+
- TypeScript 5+
- Node.js 20+
- syzygy-foundation-rn 3.5.0+

## Installation

```bash
npm install syzygy-ai-rn
```

```typescript
import type { LLMProvider, AgentProtocol } from 'syzygy-ai-rn'
```

## Architecture

**Depends on:** syzygy-foundation-rn

**Used by:** AI-powered features in the Syzygy React Native ecosystem

For the full ecosystem architecture see [syzygy-ecosystem.md](https://github.com/Syzygy-Hub/.github/blob/main/engineering/architecture/syzygy-ecosystem.md).

## Development Setup

After cloning the repo, install the pre-push hook to run typecheck and lint before every push:

```bash
bash scripts/install-hooks.sh
```

The hook blocks pushes if `tsc --noEmit` or `eslint src/` fails. To bypass in an emergency: `git push --no-verify`.

## Contributing

Contributions are welcome. Please follow the [Syzygy engineering standards](https://github.com/Syzygy-Hub/.github/tree/main/engineering/standards) when submitting pull requests.

### Local Development

| Script | Description |
|--------|-------------|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run clean` | Remove compiled output |
| `npm run lint` | Run ESLint |
| `npm run test` | Run Jest tests |

> `prepare` and `prebuild` are lifecycle hooks that run automatically — no need to call them directly.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 [Ayush Kumar Sethi](https://github.com/aks5686).

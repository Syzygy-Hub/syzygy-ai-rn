[![React Native](https://img.shields.io/badge/React%20Native-TypeScript-7F77DD?style=flat)](https://reactnative.dev/) [![TypeScript](https://img.shields.io/badge/TypeScript-5.0-1D9E75?logo=typescript&logoColor=white&style=flat)](https://typescriptlang.org) [![CI](https://img.shields.io/github/actions/workflow/status/Syzygy-Hub/syzygy-ai-rn/ci.yml?label=ci&style=flat)](https://github.com/Syzygy-Hub/syzygy-ai-rn/actions/workflows/ci.yml) [![Version](https://img.shields.io/badge/version-3.5.7-D85A30?style=flat)](https://github.com/Syzygy-Hub/syzygy-ai-rn/releases) [![License](https://img.shields.io/badge/License-MIT-green?style=flat)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Syzygy-Hub/.github/main/brand/assets/banners/syzygy-banner-dark-1200.png">
  <img src="https://raw.githubusercontent.com/Syzygy-Hub/.github/main/brand/assets/banners/syzygy-banner-light-1200.png" alt="Syzygy" width="600">
</picture>

# syzygy-ai-rn

The AI layer of the Syzygy ecosystem for React Native: LLM providers, a tool-calling agent, in-memory memory and search, and the AI contracts.

## About

syzygy-ai-rn connects a React Native app to a language model through one `LLMProvider` interface, with OpenAI-compatible, Claude, custom and fake providers, and builds tool calling, memory and search on top. It depends on Foundation only and has no third-party dependencies or provider SDKs.

### Ecosystem

Part of the Syzygy cross-platform mobile ecosystem. See the [ecosystem architecture](https://github.com/Syzygy-Hub/.github/blob/main/engineering/architecture/syzygy-ecosystem.md).

## Platforms

| Platform | Min Version | Package Manager | Status |
|---|---|---|---|
| React Native | 0.71+ | npm | ✅ Supported |

## Requirements

- React Native 0.71+
- TypeScript 5+
- Node.js 22.13+

### Dependencies

`syzygy-foundation-rn` 3.5.7 or later.

## Installation

```bash
npm install syzygy-ai-rn
```

```typescript
import type { LLMProvider, AgentProtocol } from 'syzygy-ai-rn'
```

## Architecture

**Module structure:**

- `src/index.ts` — the single entry point: contracts, providers, agent, memory and RAG
- `android/` — the redirect guard, added by autolinking

**Depends on:** syzygy-foundation-rn

**Used by:** apps, such as syzygy-base-rn

## Modules

| Type | Description |
|---|---|
| `LLMProvider` | `complete` and `stream` over an LLM backend |
| `OpenAICompatibleProvider` | `LLMProvider` for any OpenAI chat completions server |
| `ClaudeProvider` | `LLMProvider` for the Claude Messages API |
| `CustomLLMProvider` | `LLMProvider` for any other server, from your own request and response mapping |
| `FakeLLMProvider` | Deterministic replies with no key or network, for demos and tests |
| `Agent` / `AgentProtocol` | Tool-calling loop |
| `InMemoryMemoryManager` | `NamespacedMemoryManager` kept in memory |
| `InMemoryRAGProvider` | `RAGProvider` that searches documents kept in memory |
| `MemoryManager` / `NamespacedMemoryManager` | Conversation memory (contract) |
| `RAGProvider` | Retrieval (contract); cap results with `RAGOptions.maxResults` (default 10) |
| `EmbeddingProvider` | Text embeddings (contract only; no implementation here) |

### Connection rules

- Plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]` unless `allowInsecureHttp` (default off) is set on the OpenAI-style, Claude or custom connector.
- The OpenAI-style base URL includes `/v1`. A base URL with `user@host` is refused, and its trailing slashes are ignored.
- Requests are never retried and nothing is logged. Redirects are not followed, so the key cannot leak to another host (see Platform Notes where the platform differs).
- The timeout (default 60 s) limits a whole `complete` call, including the key function and building the request; for `stream` it limits each wait for data.

### Errors

Providers and agents throw `AIError`, with a `code`, and where known `status`, `retryAfterMs` (from `retry-after` on any error status) and `cause`. The codes are the same strings on every Syzygy platform: `authentication`, `permission_denied`, `rate_limited`, `network`, `timeout`, `invalid_request`, `not_found`, `context_length_exceeded`, `provider`, `invalid_response`, `stream_interrupted`, `cancelled`.

Error messages never contain the key, or a header value of yours of 4 characters or more, with or without its scheme (`Bearer`): it reads `[redacted]`. An `AIError` thrown by your key function passes through unchanged. `toSyzygyError()` gives the Foundation `SyzygyError` view, so error screens can take it and `isRetryable` works.

## Usage

### API keys

**Never put a provider key inside an app.** Anyone can extract it and spend your money. In production, point the base URL at your own server, which holds the key and checks the app user's login: send that login token in `headers` and give no `apiKey`. A key in the app is acceptable only for local testing, or when each user enters their own (keep it in secure storage).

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

### Quick start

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

### Streaming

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

A successful stream ends with exactly one done event carrying the full response. A failure throws, with no done event. Cancelling aborts the request.

### Tools and agent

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

- `maxSteps` (default 10) is the maximum number of model calls. Tools requested by the last allowed response are not run, and the stop reason is max steps. `maxTotalTokens` works the same way, and `timeoutMs` limits a whole run.
- A tool that requires approval runs only if the `approve` callback returns true; no callback means denied.
- An unknown tool, bad arguments, a denial, a tool timeout (`timeoutMs`, default 30 s) or a thrown error is reported to the model and the loop goes on. Exception text is never sent to the model.
- `result.messages` is the transcript without the system prompt; pass it as `history` to continue.

### Handling errors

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

### Claude

```typescript
import { ClaudeProvider } from 'syzygy-ai-rn'

// Each user brings their own key. It is read on every request and never logged.
export const claude = (readKey: () => Promise<string | null>): ClaudeProvider =>
  new ClaudeProvider({ apiKey: readKey })
```

It posts to `{baseUrl}/v1/messages` (default `https://api.anthropic.com`) with `anthropic-version: 2026-10-21`. The model comes from the request; without a `maxTokens`, 16000 is sent.

- `temperature` and `topP` are never sent: this API version rejects them.
- The JSON schema response format works. The plain JSON-object format and file parts are `invalid_request` errors.
- Thinking parts are returned but never sent back.
- The library's `anthropic-version` and `content-type` win over your headers, an `x-api-key` among them is ignored, and an empty system message is not sent. A reply that names no model reports the requested one.
- Errors inside a 2xx reply or the stream map by type as the HTTP statuses do; "prompt is too long" is `context_length_exceeded`. A reply to `stream` that is not an event stream is `stream_interrupted`, and a tool call without a name is `invalid_response`.

### Any other server

You say how to build the request and read the reply; the library does transport, the HTTPS rule, timeouts, cancellation, HTTP errors (mapped as for the OpenAI-style connector) and the "stream ended early" error. `Content-Type: application/json` is added when your request has none. The stream reader gets blank lines too. Only a final `done` with no parts and no tool calls is filled from the earlier events (with thinking, text and tool calls, plus usage if it had none); otherwise it is kept as is.

```typescript
import { CustomLLMProvider } from 'syzygy-ai-rn'
import type { LLMResponse } from 'syzygy-ai-rn'

const reply = (content: string): LLMResponse => ({ content, parts: [], toolCalls: [] })

// A made-up server: the body is the reply; a stream is one word per line, then END.
export const custom = new CustomLLMProvider({
  buildRequest: (request, { stream }) => ({
    url: 'https://llm.your-app.example/generate',
    body: JSON.stringify({ prompt: request.messages.map((m) => m.text).join('\n'), stream }),
  }),
  parseResponse: (body) => reply(body),
  streamReader: () => {
    let text = ''
    return (line) => {
      if (line === 'END') return [{ type: 'done', response: reply(text) }]
      text += line
      return [{ type: 'textDelta', text: line }]
    }
  },
})
```

### Fake provider

`FakeLLMProvider` needs no key or network. It looks at the last message: "dark mode" or "light mode" from the user returns a `set_theme` tool call, a tool result returns "Done.", and anything else returns "This is a demo reply. No AI service is connected." `delayMs` (default 30) paces it (use 0 in tests), and `failWith` makes it fail with a chosen `AIError` code.

```typescript
import { FakeLLMProvider } from 'syzygy-ai-rn'

export const demo = new FakeLLMProvider()
```

### Memory and search

Both keep everything in memory only and are safe to call from several threads. Words are runs of letters, combining marks and digits. `InMemoryMemoryManager` ranks entries by how many different query words they have, then by newest; `retrieveFromNamespace` without a limit returns all. Adding a RAG document again moves it to the end. The namespaced operations are `addToNamespace`, `retrieveFromNamespace`, `deleteEntry` and `clearNamespace` on all four platforms.

```typescript
import { InMemoryMemoryManager, InMemoryRAGProvider } from 'syzygy-ai-rn'
import { SyzygyTimestamp } from 'syzygy-foundation-rn'

export async function remember(): Promise<void> {
  const memory = new InMemoryMemoryManager()
  await memory.add({ id: '1', content: 'likes tea', type: 'fact', timestamp: SyzygyTimestamp.now() })
  await memory.retrieve('tea', 5)

  const rag = new InMemoryRAGProvider()
  await rag.add({ id: 'help', text: 'Reset your password in Settings', metadata: { area: 'auth' } })
  await rag.retrieve('reset password', { metadata: { area: 'auth' }, scoreThreshold: 0.5 })
}
```

```typescript
import type { RAGChunk, RAGProvider } from 'syzygy-ai-rn'

export const search = (rag: RAGProvider): Promise<RAGChunk[]> =>
  rag.retrieve('how do I reset my password?', { maxResults: 5, scoreThreshold: 0.7 })
```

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

## Platform Notes

- `AIError.code` stays a string, so the Foundation code is `error.foundationCode`
- A `timeoutMs` of 0 means no limit
- Leaving a `for await` loop over a stream, or aborting the request's `signal`, cancels the HTTP request
- A tool that times out cannot be stopped from outside; its late result is ignored
- The default transport follows redirects (see Transport below), so give a base URL that does not redirect

### Transport

The default `XhrTransport` uses `XMLHttpRequest`, because React Native's `fetch` cannot stream. Pass `transport` to use your own `HttpTransport`.

- `XMLHttpRequest` follows redirects and cannot be told not to. A redirected response is rejected with a `provider` error, but the redirected request has already been made, and which headers go with it is up to the platform. Point `baseUrl` at an address that does not redirect.

- **iOS:** React Native drops all headers when it follows a redirect, so the key is not sent on.
- **Android:** React Native removes `Authorization` for a different server but keeps custom headers such as `x-api-key`. This package includes a small Android guard that, on a request redirected to another server, removes every header whose name contains `token`, `secret`, `key`, `auth` or `cookie`. The body is not removed: a 307 or 308 redirect still resends it. It is added by autolinking and switches itself on; rebuild the Android app after installing. Because the package now has Android code, it does not work in Expo Go.

React Native has one slot for a custom network client. If your app calls `NetworkingModule.setCustomClientBuilder` itself, that replaces the guard. To keep both, add it in your builder:

```kotlin
import com.syzygy.ai.reactnative.KeepApiKeyOnItsServer

NetworkingModule.setCustomClientBuilder { builder ->
  builder.addNetworkInterceptor(KeepApiKeyOnItsServer)
  // your own settings
}
```

To switch the guard off, call `NetworkingModule.setCustomClientBuilder(null)` in `onCreate()` after `loadReactNative`.

## Contributing

Contributions are welcome. Please follow the [Syzygy engineering standards](https://github.com/Syzygy-Hub/.github/tree/main/engineering/standards) when submitting pull requests.

### Development Setup

After cloning the repo, install the pre-push hook to run typecheck and lint before every push:

```bash
bash scripts/install-hooks.sh
```

The hook blocks pushes if `tsc --noEmit` or `eslint src/` fails. To bypass in an emergency: `git push --no-verify`.

### Scripts

| Script | Description |
|--------|-------------|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run clean` | Remove compiled output |
| `npm run lint` | Run ESLint |
| `npm run test` | Run Jest tests |

> `prepare` and `prebuild` are lifecycle hooks that run automatically — no need to call them directly.

## Releases

Releases follow a tag-based flow:

1. Create a `release/X.X.X` branch
2. Bump the version in `syzygy.yml`, `package.json`, `package-lock.json` and the README badge, and update `CHANGELOG.md`
3. Open a PR to `main` and wait for CI to pass
4. Merge the PR
5. Push the tag: `git tag X.X.X` and `git push origin X.X.X`
6. CI validates the tag, publishes to npm and creates the GitHub Release.

See the [Syzygy Release Standard](https://github.com/Syzygy-Hub/.github/blob/main/engineering/standards/release-standard.md).

### Upgrading

3.5.0 has breaking changes; see the [CHANGELOG](CHANGELOG.md).

## License

MIT, [Ayush Kumar Sethi](https://github.com/aks5686). See [LICENSE](LICENSE).

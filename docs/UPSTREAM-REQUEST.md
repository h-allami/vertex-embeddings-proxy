# Draft: feature request for openclaw/openclaw

Not submitted. Per CONTRIBUTING.md, new features should start as a GitHub issue (feature request template) or in Discord, and "most features are not accepted and should be third party plugins using the plugin SDK". Two earlier pull requests for the same thing were closed unmerged (see Prior art), so the first question to the maintainers is: which route is wanted, a plugin (and through which extension point) or a branch in the bundled Google plugin?

## Title

Memory search: embeddings through Vertex AI (service account or ADC). Plugin or core?

## Problem

Enterprise users who run Gemini through Vertex AI (IAM, service accounts, regional endpoints, their own cloud agreement) can use `google-vertex` for chat, but cannot use Gemini embeddings for memory search:

- The built-in `gemini` embedding adapter targets the Gemini Developer API (`generativelanguage.googleapis.com`, API key). With only Vertex credentials, memory search fails with: `No API key found for provider "google"`.
- The adapter appends AI Studio method names to the configured base URL. Pointing `memory.search.remote.baseUrl` at a Vertex project path does not help: on Vertex, `gemini-embedding-001` is served through `:predict`.

Evidence (service account, project path `projects/<project>/locations/global/publishers/google/models/gemini-embedding-001`):

| Call | Result |
| --- | --- |
| `:embedContent` with an AI Studio style body | 404, publisher model not found |
| `:batchEmbedContents` | 404 in every variant (omitted model, full resource name) |
| `:predict` with `instances[].content` | works: 3072 dimensions, `parameters.outputDimensionality` 768 works, `task_type` accepted |
| `text-embedding-005` `:predict` | works: 768 dimensions, at most 250 instances per request (251 returns a 400 stating the limit) |

Both models also worked in `me-central1`.

## Prior art

- #12624, "add google-vertex embedding provider for Vertex AI ADC auth": closed 2026-03-14 by the stale bot for inactivity, not merged. A reviewer noted that automatic provider selection hard-fails when the Google Cloud settings are missing.
- #65073, "add google-vertex embedding support for builtin memory": closed 2026-04-26 without merging. The closing note says the work is better suited to a community plugin, because memory embedding providers are now resolved through plugin-owned adapters declared in manifests. Review comments flagged the same auto-selection problem and token refresh.

Both used the same Vertex `:predict` approach as below. The proxy in this repository is a working, tested version of it that sits in front of the existing `openai-compatible` provider. If a plugin is the wanted route, which extension point should it implement, and is there a reference plugin for a memory embedding adapter?

## Proposed solution

(One option; the question above matters more than the details.)

Add a Vertex embedding branch to the bundled Google plugin (or a separate plugin), selectable as `memory.search.provider: google-vertex`:

- Reuse the credentials and `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` handling of the existing `google-vertex` provider.
- Endpoint: `https://{location-}aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:predict`.
- Request: `{ "instances": [{ "content": text, "task_type": "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT" }], "parameters": { "outputDimensionality": n } }`.
- Response: `predictions[].embeddings.values` (token counts in `statistics.token_count`).
- Keep the existing normalisation, dimension checks and retry handling. Split batches to the model's instance limit and shrink when Vertex states a lower limit.

## Alternatives considered

- AI Studio API key: works with the current adapter but sits outside the enterprise project's governance.
- Local embeddings (llama.cpp, EmbeddingGemma): fine for small stores, but the data then lives on the Gateway host and the embedding model differs from the chat provider.
- An OpenAI-compatible proxy in front of Vertex (LiteLLM, or a small purpose-built service): works today. A reference implementation (MIT, no dependencies, 35 tests) is at https://github.com/h-allami/vertex-embeddings-proxy. Native support would remove an extra always-on service.

## Working today with the proxy

With `memory.search.provider: openai-compatible`, `model: gemini-embedding-001`, `queryInputType: query` and `documentInputType: document`, a full reindex and memory searches succeed. The proxy's per-request log (counts only, never the text) shows the input types arriving and Vertex answering HTTP 200:

```
{"at":"2026-12-04T07:32:51.090Z","method":"POST","path":"/v1/embeddings","status":200,"ms":2699,"inputs":2,"inputType":"document","model":"gemini-embedding-001","tokens":778}
{"at":"2026-12-04T07:32:52.857Z","method":"POST","path":"/v1/embeddings","status":200,"ms":1704,"inputs":1,"inputType":"document","model":"gemini-embedding-001","tokens":131}
{"at":"2026-12-04T07:33:41.332Z","method":"POST","path":"/v1/embeddings","status":200,"ms":1975,"inputs":1,"inputType":"document","model":"gemini-embedding-001","tokens":304}
```

## Impact

Enterprise and regulated users keep embeddings inside their own cloud tenant and region without running a translator.

## Environment

First reproduced on OpenClaw 2026.11.6; the proxy workaround has run on 2026.11.10 and 2026.12.2 (macOS, Node 26), Vertex AI project in the global location, service account with the Vertex AI user role. The 2026.11.11 to 2026.12.2 changelogs contain no native Vertex embedding support; the only related change is that an OpenAI-compatible endpoint that refuses embedding requests now degrades to keyword search.

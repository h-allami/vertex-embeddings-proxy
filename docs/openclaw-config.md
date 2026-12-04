# Using vertex-embeddings-proxy with OpenClaw memory search

OpenClaw's built-in `gemini` embedding adapter only speaks the Gemini Developer API (AI Studio). For Vertex, use the generic `openai-compatible` provider and point it at this proxy.

Replace `<id>` with the agent id. Use the agent-level settings so other agents keep their own provider.

```bash
openclaw config set agents.entries.<id>.memory.search.provider openai-compatible
openclaw config set agents.entries.<id>.memory.search.model gemini-embedding-001
openclaw config set agents.entries.<id>.memory.search.remote.baseUrl http://127.0.0.1:4010/v1
openclaw config set agents.entries.<id>.memory.search.remote.apiKey '<PROXY_API_KEY>'
openclaw config set agents.entries.<id>.memory.search.queryInputType query
openclaw config set agents.entries.<id>.memory.search.documentInputType document
openclaw config set agents.entries.<id>.memory.search.fallback none
openclaw config set agents.entries.<id>.memory.search.enabled true --strict-json
```

Notes, checked against OpenClaw 2026.11.6 docs and source, and used with 2026.11.10 and 2026.12.2:

- `remote.baseUrl` and `remote.apiKey` are the documented fields for a custom OpenAI-compatible endpoint. Configured custom and local origins are trusted by default for openai-compatible embeddings; a `models.providers.<id>.request.allowPrivateNetwork: false` on that provider would block them.
- `fallback none` means a failure stays a failure instead of silently using another embedding provider.
- Not yet verified: that `queryInputType` / `documentInputType` arrive as the `input_type` field this proxy reads, and whether `memory.search.outputDimensionality` is sent as `dimensions`. Check with a request log before relying on them.
- `openclaw memory index` needs the Gateway to be stopped; otherwise the index builds on the next search.

## Running the proxy at login (macOS example, not installed by this repo)

Create `~/Library/LaunchAgents/local.vertex-embeddings-proxy.plist` (mode 600) that runs `node /path/to/src/server.js` with the environment variables from the README in `EnvironmentVariables`, `KeepAlive` true and `RunAtLoad` true, then `launchctl bootstrap gui/$(id -u) <plist>`.

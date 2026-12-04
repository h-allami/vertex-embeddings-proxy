# vertex-embeddings-proxy

A tiny, zero-dependency local server that exposes an **OpenAI-compatible** `/v1/embeddings` endpoint and answers it with **Google Vertex AI** embedding models, authenticating with a **service account** (no API key, no extra libraries).

## Why

Some tools can only talk to the public Gemini Developer API (AI Studio, API key) or to OpenAI-style embedding servers. Enterprise Vertex AI projects are different:

- Vertex serves embeddings through the `:predict` method on a project and region path, not through `:embedContent` / `:batchEmbedContents` (we tested: those return 404 for `gemini-embedding-001` on Vertex).
- Vertex uses OAuth tokens from a service account, which expire and must be refreshed.

This proxy translates between the two worlds, so any OpenAI-style client can use Vertex embeddings while data stays inside your own Google Cloud tenant (and region, if you choose one).

## Quick start

```bash
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json   # needs the Vertex AI user role
export GOOGLE_CLOUD_PROJECT=my-project
export GOOGLE_CLOUD_LOCATION=global        # or a region such as me-central1
export PROXY_API_KEY=$(openssl rand -hex 16)   # optional but recommended
node src/server.js
```

```bash
curl -s http://127.0.0.1:4010/v1/embeddings \
  -H "authorization: Bearer $PROXY_API_KEY" -H 'content-type: application/json' \
  -d '{"input":["hello world"],"input_type":"document","dimensions":768}'
```

Requires Node 20 or newer. No `npm install` needed.

## API

| Endpoint | Notes |
| --- | --- |
| `POST /v1/embeddings` | `input` (string or array of up to 2048 non-empty strings), optional `model`, `dimensions` (1 to 3072), `encoding_format` (`float` or `base64`), and the extension `input_type` (`query`, `document`, `passage`) which becomes the Vertex `task_type` `RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT` |
| `GET /v1/models` | lists the default model |
| `GET /health` | no token needed |

Only embedding models are accepted (the model name must contain `embedding`), so the proxy cannot be used as a general Vertex relay.

## Configuration (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `GOOGLE_APPLICATION_CREDENTIALS` | required | path to a service account key file |
| `GOOGLE_CLOUD_PROJECT` | key's project | project id |
| `GOOGLE_CLOUD_LOCATION` | `global` | `global` or a region |
| `VERTEX_EMBED_MODEL` | `gemini-embedding-001` | model used when a request names none |
| `VERTEX_EMBED_MAX_BATCH` | `32` | texts per Vertex request; shrinks automatically if Vertex states a lower limit |
| `HOST` / `PORT` | `127.0.0.1` / `4010` | listen address; non-loopback needs `ALLOW_NON_LOOPBACK=1` |
| `PROXY_API_KEY` | none | if set, every call except `/health` must send it as a bearer token |
| `MAX_BODY_BYTES` | `2000000` | request size limit |

## Security notes

- Listens on loopback by default and refuses other addresses unless you opt in.
- Input text is never logged. Logs only show start-up information and internal errors.
- The service account should hold only the Vertex AI user role. Keep the key file readable only by the user running the proxy (mode 600).
- The proxy forwards your text to Vertex AI in your project; it does not store anything.

## Limits seen in testing

- `text-embedding-005`: at most 250 instances per request (the proxy shrinks its batch if told).
- `gemini-embedding-001`: 3072 dimensions by default, `outputDimensionality` works (tested 768); batches of 32 worked.
- Both worked on `global` and `me-central1` in the project we tested. Availability varies by project and region.

## Tested with

- OpenClaw 2026.11.10 and 2026.12.2 (memory search through an `openai-compatible` embedding provider), macOS, Node 26.
- Google Cloud project in the `global` location, service account with the Vertex AI user role, models `gemini-embedding-001` and `text-embedding-005`.

## Using it with OpenClaw

See [docs/openclaw-config.md](docs/openclaw-config.md).

## Development

```bash
npm test                    # unit and handler tests, no network
node scripts/live-test.mjs  # manual test against real Vertex (needs the environment above)
```

## Alternatives

LiteLLM can also expose Vertex embeddings behind an OpenAI-style API. It is broader and heavier. This project is intentionally small enough to read in one sitting.

## Workload identity federation (no key file)

Instead of a service account key you can point `GOOGLE_APPLICATION_CREDENTIALS` at a WIF credential file (`"type": "external_account"`, the kind `gcloud iam workload-identity-pools create-cred-config` produces). There is no private key: the proxy reads a token issued by your identity provider (for example Microsoft Entra ID) from a file, swaps it at Google's Security Token Service for a short-lived token, and, if the file names a service account, impersonates it.

- Only file-based sources (`credential_source.file`, text or JSON) are supported, not URL or executable sources.
- The token file is re-read on every refresh, so whatever renews it keeps the proxy working. If the token in it has expired, the proxy logs `STS token exchange returned HTTP 400 (invalid_grant)` (status and error code only, never a token).
- `token_url` and `service_account_impersonation_url` must be https addresses on `googleapis.com`.
- `GOOGLE_CLOUD_PROJECT` must be set, because a WIF file has no project id.

## License

MIT

// vertex.js: talks to Google Vertex AI.
//
// Job: take a list of texts, send them to the Vertex 'predict' method in groups, and give
// back one vector (list of numbers) per text, in the same order.
// Complications handled here:
//   - Vertex limits how many texts one request may hold, so we split into batches, and if
//     Vertex tells us its own limit we shrink the batch and retry.
//   - Temporary failures (rate limits, server errors) are retried after a short pause.
//   - An expired login token is refreshed once and the request is repeated.
const TASK_TYPES = { query: 'RETRIEVAL_QUERY', document: 'RETRIEVAL_DOCUMENT', passage: 'RETRIEVAL_DOCUMENT' };
const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_ATTEMPTS = 4;

export class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Accepts only embedding model names, so the proxy cannot be used as a general Vertex relay. */
export function resolveModel(cfg, requested) {
  const name = String(requested || cfg.defaultModel).replace(/^(models\/|google\/)/, '');
  if (!MODEL_RE.test(name) || !name.includes('embedding')) {
    throw new UpstreamError(400, 'unsupported model: ' + name.slice(0, 64));
  }
  return name;
}

export function endpointUrl(cfg, model) {
  const host = cfg.location === 'global' ? 'aiplatform.googleapis.com' : cfg.location + '-aiplatform.googleapis.com';
  return 'https://' + host + '/v1/projects/' + encodeURIComponent(cfg.project) +
    '/locations/' + encodeURIComponent(cfg.location) + '/publishers/google/models/' + model + ':predict';
}

export function buildBody(texts, options = {}) {
  const task = TASK_TYPES[options.inputType];
  const body = { instances: texts.map((text) => (task ? { content: text, task_type: task } : { content: text })) };
  if (options.dimensions) body.parameters = { outputDimensionality: options.dimensions };
  return body;
}

function allowedInstances(message) {
  const match = /(\d+) instance\(s\) is allowed/.exec(message || '');
  return match ? Number(match[1]) : 0;
}

async function errorMessage(response) {
  try {
    const json = await response.json();
    return String((json.error && json.error.message) || 'HTTP ' + response.status).slice(0, 300);
  } catch {
    return 'HTTP ' + response.status;
  }
}

// Sends ONE request to Vertex, retrying when that makes sense. Returns either
//   { json }      the successful reply, or
//   { shrinkTo }  "too many texts in one request, Vertex allows only N"
// and throws UpstreamError for failures that retrying cannot fix (for example 403).
async function callOnce(url, body, tokens, fetchImpl, sleep, batchSize) {
  let refreshed = false;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (await tokens.get()), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.ok) return { json: await response.json() };
    // 401 = our token was rejected (probably expired). Throw it away, get a new one and
    // try again, but only once so a real problem cannot loop forever.
    if (response.status === 401 && !refreshed) {
      refreshed = true;
      tokens.invalidate();
      continue;
    }
    // 429 = slow down, 5xx = Google had a problem. Wait and retry. If Google says how long
    // to wait (Retry-After) we obey it; otherwise we wait 0.5 s, 1 s, 2 s, 4 s.
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = Number(response.headers && response.headers.get && response.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt);
      continue;
    }
    const message = await errorMessage(response);
    const allowed = allowedInstances(message);
    // Vertex answers 400 with text like "250 instance(s) is allowed per prediction".
    // We read that number and hand it back so the caller can resend in smaller groups.
    if (response.status === 400 && allowed > 0 && allowed < batchSize) return { shrinkTo: allowed };
    throw new UpstreamError(response.status, message);
  }
  throw new UpstreamError(429, 'upstream kept failing after ' + MAX_ATTEMPTS + ' attempts');
}

function readVectors(json, expected) {
  const predictions = json && json.predictions;
  if (!Array.isArray(predictions) || predictions.length !== expected) {
    throw new UpstreamError(502, 'unexpected number of predictions');
  }
  let tokenCount = 0;
  const vectors = predictions.map((prediction) => {
    const embeddings = prediction && prediction.embeddings;
    const values = embeddings && embeddings.values;
    if (!Array.isArray(values) || values.length === 0 || !values.every((v) => Number.isFinite(v))) {
      throw new UpstreamError(502, 'malformed embedding in response');
    }
    tokenCount += (embeddings.statistics && embeddings.statistics.token_count) || 0;
    return values;
  });
  return { vectors, tokenCount };
}

/**
 * Embeds all the texts, a batch at a time. The loop walks through the list ('index'),
 * sends the next 'batch' texts, and moves on. If callOnce reports a smaller limit, we set
 * a smaller batch size and repeat the same position without advancing.
 */
export async function embedTexts(cfg, tokens, texts, options = {}, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const model = resolveModel(cfg, options.model);
  const url = endpointUrl(cfg, model);
  let batch = Math.max(1, cfg.maxBatch);
  const vectors = [];
  let tokenCount = 0;
  let index = 0;
  while (index < texts.length) {
    const slice = texts.slice(index, index + batch);
    const result = await callOnce(url, buildBody(slice, options), tokens, fetchImpl, sleep, slice.length);
    if (result.shrinkTo) {
      batch = Math.max(1, result.shrinkTo);
      continue;
    }
    const read = readVectors(result.json, slice.length);
    vectors.push(...read.vectors);
    tokenCount += read.tokenCount;
    index += slice.length;
  }
  return { model, vectors, tokenCount };
}

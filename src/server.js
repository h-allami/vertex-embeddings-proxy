// server.js: the front door of the proxy.
//
// What happens to one request:
//   1. A client (OpenClaw) sends  POST /v1/embeddings  with some text.
//   2. We check the bearer token (if one is configured).
//   3. openai.js checks the request is well formed and cleans it up.
//   4. vertex.js sends the text to Google Vertex AI and collects the vectors.
//   5. openai.js wraps the vectors in the reply shape OpenAI clients expect.
//   6. We send that reply back as JSON.
// If anything goes wrong we answer with a JSON error and a suitable status code.
//
// Node basics used in this file:
//   import ... from   loads code from another file or from Node itself ('node:...').
//   async / await     lets us wait for slow things (network) without freezing the server.
//   (req, res)        Node gives every request handler two objects: the incoming request
//                     (what the client sent) and the response (what we send back).
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { loadConfig } from './config.js';
import { createCredentialSource } from './auth.js';
import { embedTexts, UpstreamError } from './vertex.js';
import { parseEmbeddingsRequest, buildResponse, errorBody, RequestError } from './openai.js';

// Returns true only if the request carries the right bearer token.
// We compare with timingSafeEqual instead of ===: a normal comparison stops at the first
// wrong character, so how long it takes could hint at how much of a guess was right.
// timingSafeEqual always takes the same time. (It needs two buffers of equal length,
// hence the length check first.)
function authorized(req, token) {
  const header = req.headers.authorization || '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

// Collects the request body, which arrives in small pieces ('data' events), into one string.
// If the pieces add up to more than 'limit' bytes we stop and reject the request, so a
// huge upload cannot use up the machine's memory.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new RequestError(413, 'request body too large', 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Builds the function Node calls once for every incoming request.
 * It is a function that returns a function so the settings (cfg), the token source
 * (tokens) and any test doubles (deps) are captured once, here. The tests use deps to
 * replace the real network. Request text is never logged.
 */
export function createHandler(cfg, tokens, deps = {}) {
  return async (req, res) => {
    // 'meta' collects facts about this request for the log line (how many texts, which model...).
    const started = Date.now();
    const meta = {};
    // Small helper: turns a JavaScript object into JSON and sends it with a status code.
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
      // The log line is how you can tell the proxy is really being used and is healthy.
      // It holds only counts and timing; the embedded text is never written anywhere.
      if (cfg.logRequests) {
        console.log(JSON.stringify({ at: new Date().toISOString(), method: req.method,
          path: String(req.url).split('?')[0], status, ms: Date.now() - started, ...meta }));
      }
    };
    try {
      // The routes, checked in order. /health is open so a monitor can ping it without a
      // token; everything else needs the token when one is configured.
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { status: 'ok' });
      if (cfg.proxyToken && !authorized(req, cfg.proxyToken)) {
        return send(401, errorBody('invalid or missing bearer token', 'invalid_request_error', 'unauthorized'));
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return send(200, { object: 'list', data: [{ id: cfg.defaultModel, object: 'model', owned_by: 'google-vertex' }] });
      }
      if (req.method === 'POST' && url.pathname === '/v1/embeddings') {
        // The main path: read the body -> validate it -> ask Vertex -> build the reply.
        // 'await' pauses here until each step finishes. A failure in any step jumps to the
        // catch block below.
        const parsed = parseEmbeddingsRequest(await readBody(req, cfg.maxBodyBytes));
        meta.inputs = parsed.input.length;
        // Which kind of text this is (query, document, passage or none). Only the label is logged, never the text.
        meta.inputType = parsed.inputType || 'none';
        const out = await embedTexts(cfg, tokens, parsed.input,
          { model: parsed.model, inputType: parsed.inputType, dimensions: parsed.dimensions }, deps);
        meta.model = out.model;
        meta.tokens = out.tokenCount;
        return send(200, buildResponse(out.model, out.vectors, out.tokenCount, parsed.encodingFormat));
      }
      return send(404, errorBody('not found', 'invalid_request_error', 'not_found'));
    } catch (error) {
      // Turn each kind of failure into a clean JSON error:
      //   RequestError  = the client sent something wrong     -> its own status (400, 413)
      //   UpstreamError = Google refused or failed             -> 429 if rate limited, else 502
      //   anything else = our own bug                          -> 500, with no details leaked
      if (error instanceof RequestError) return send(error.status, errorBody(error.message, 'invalid_request_error', error.code));
      if (error instanceof UpstreamError) {
        const status = error.status === 429 ? 429 : 502;
        return send(status, errorBody('upstream: ' + error.message, 'upstream_error', 'upstream_' + error.status));
      }
      console.error('internal error: ' + error.message);
      return send(500, errorBody('internal error', 'server_error', 'internal'));
    }
  };
}

// Reads the settings, makes the HTTP server and starts listening.
// 'env' defaults to the real environment variables; tests can pass their own.
export function start(env = process.env) {
  const cfg = loadConfig(env);
  // Safety: by default we only accept connections from this same machine (127.0.0.1).
  // Listening on any other address needs an explicit ALLOW_NON_LOOPBACK=1.
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(cfg.host);
  if (!loopback && !cfg.allowNonLoopback) {
    throw new Error('refusing to listen on ' + cfg.host + ' (set ALLOW_NON_LOOPBACK=1 to override)');
  }
  const tokens = createCredentialSource(cfg.key);
  const server = http.createServer(createHandler(cfg, tokens));
  server.listen(cfg.port, cfg.host, () => {
    console.log('vertex-embeddings-proxy listening on http://' + cfg.host + ':' + cfg.port +
      ' (location=' + cfg.location + ', default model=' + cfg.defaultModel + ', auth ' + (cfg.proxyToken ? 'on' : 'OFF') + ')');
  });
  // On Ctrl+C (SIGINT) or a stop request (SIGTERM), finish open requests and then exit.
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
  return server;
}

// Start the server only when this file is run directly (node src/server.js),
// not when the tests import it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start();

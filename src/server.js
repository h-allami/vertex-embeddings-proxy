import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { loadConfig } from './config.js';
import { createTokenSource } from './auth.js';
import { embedTexts, UpstreamError } from './vertex.js';
import { parseEmbeddingsRequest, buildResponse, errorBody, RequestError } from './openai.js';

function authorized(req, token) {
  const header = req.headers.authorization || '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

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

/** Request handler. Inputs are never logged. */
export function createHandler(cfg, tokens, deps = {}) {
  return async (req, res) => {
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { status: 'ok' });
      if (cfg.proxyToken && !authorized(req, cfg.proxyToken)) {
        return send(401, errorBody('invalid or missing bearer token', 'invalid_request_error', 'unauthorized'));
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return send(200, { object: 'list', data: [{ id: cfg.defaultModel, object: 'model', owned_by: 'google-vertex' }] });
      }
      if (req.method === 'POST' && url.pathname === '/v1/embeddings') {
        const parsed = parseEmbeddingsRequest(await readBody(req, cfg.maxBodyBytes));
        const out = await embedTexts(cfg, tokens, parsed.input,
          { model: parsed.model, inputType: parsed.inputType, dimensions: parsed.dimensions }, deps);
        return send(200, buildResponse(out.model, out.vectors, out.tokenCount, parsed.encodingFormat));
      }
      return send(404, errorBody('not found', 'invalid_request_error', 'not_found'));
    } catch (error) {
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

export function start(env = process.env) {
  const cfg = loadConfig(env);
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(cfg.host);
  if (!loopback && !cfg.allowNonLoopback) {
    throw new Error('refusing to listen on ' + cfg.host + ' (set ALLOW_NON_LOOPBACK=1 to override)');
  }
  const tokens = createTokenSource(cfg.key);
  const server = http.createServer(createHandler(cfg, tokens));
  server.listen(cfg.port, cfg.host, () => {
    console.log('vertex-embeddings-proxy listening on http://' + cfg.host + ':' + cfg.port +
      ' (location=' + cfg.location + ', default model=' + cfg.defaultModel + ', auth ' + (cfg.proxyToken ? 'on' : 'OFF') + ')');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start();

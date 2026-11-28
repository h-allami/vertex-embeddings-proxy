// openai.js: the OpenAI-compatible side of the proxy.
// It does two jobs: check that an incoming request is well formed (and turn it into a clean
// object), and build the reply in the exact shape OpenAI clients expect.
export class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const INPUT_TYPES = ['query', 'document', 'passage'];

/** Validates an OpenAI-style embeddings request. input_type is an optional extension. */
export function parseEmbeddingsRequest(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new RequestError(400, 'request body must be JSON', 'invalid_json');
  }
  const input = typeof body.input === 'string' ? [body.input] : body.input;
  if (!Array.isArray(input) || input.length === 0 || input.length > 2048 ||
      !input.every((item) => typeof item === 'string' && item.length > 0)) {
    throw new RequestError(400, 'input must be a non-empty string or an array of up to 2048 non-empty strings', 'invalid_input');
  }
  const dimensions = body.dimensions == null ? undefined : body.dimensions;
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 3072)) {
    throw new RequestError(400, 'dimensions must be an integer between 1 and 3072', 'invalid_dimensions');
  }
  const encodingFormat = body.encoding_format || 'float';
  if (encodingFormat !== 'float' && encodingFormat !== 'base64') {
    throw new RequestError(400, 'encoding_format must be float or base64', 'invalid_encoding_format');
  }
  if (body.input_type !== undefined && !INPUT_TYPES.includes(body.input_type)) {
    throw new RequestError(400, 'input_type must be query, document or passage', 'invalid_input_type');
  }
  return { model: body.model, input, dimensions, encodingFormat, inputType: body.input_type };
}

// Some clients ask for encoding_format "base64". We store each number as a 4-byte float
// (Float32Array), take its raw bytes, and write those bytes as base64 text. The client
// reverses this to get the numbers back; the test does the same round trip.
export function toBase64(vector) {
  return Buffer.from(new Float32Array(vector).buffer).toString('base64');
}

export function buildResponse(model, vectors, tokenCount, encodingFormat) {
  return {
    object: 'list',
    data: vectors.map((vector, index) => ({
      object: 'embedding',
      index,
      embedding: encodingFormat === 'base64' ? toBase64(vector) : vector,
    })),
    model,
    usage: { prompt_tokens: tokenCount, total_tokens: tokenCount },
  };
}

export function errorBody(message, type, code) {
  return { error: { message, type, code } };
}

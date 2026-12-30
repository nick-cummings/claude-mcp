export type ProviderErrorCode =
  | 'CLAUDE_KEY_INVALID'
  | 'CLAUDE_WORKSPACE_REQUIRED'
  | 'CLAUDE_WORKSPACE_INVALID'
  | 'CLAUDE_PERMISSION_DENIED'
  | 'CLAUDE_BILLING_ERROR'
  | 'CLAUDE_RATE_LIMITED'
  | 'CLAUDE_MODEL_UNAVAILABLE'
  | 'CLAUDE_REQUEST_INVALID'
  | 'CLAUDE_REQUEST_TOO_LARGE'
  | 'CLAUDE_UNAVAILABLE'
  | 'CLAUDE_TIMEOUT'
  | 'CLAUDE_NETWORK_ERROR'
  | 'CLAUDE_RESPONSE_INVALID'
  | 'MAX_TOKENS_REQUIRED';

const messages: Record<ProviderErrorCode, string> = {
  CLAUDE_KEY_INVALID: 'Anthropic rejected the API key. Check whether it was revoked or expired, then replace it in connection settings.',
  CLAUDE_WORKSPACE_REQUIRED: 'This key requires a workspace. Add the Anthropic workspace ID in connection settings.',
  CLAUDE_WORKSPACE_INVALID: 'Anthropic could not use the selected workspace. Check its ID and the key owner’s access.',
  CLAUDE_PERMISSION_DENIED: 'Anthropic denied this operation. Check the key owner’s organization, workspace, and model permissions.',
  CLAUDE_BILLING_ERROR: 'Anthropic reports a billing or spending-limit issue. Check your Claude Console billing settings.',
  CLAUDE_RATE_LIMITED: 'Anthropic temporarily rate-limited this request. Retry after your provider allowance is available.',
  CLAUDE_MODEL_UNAVAILABLE: 'Anthropic could not find or allow the requested model. Use list_claude_models to check available models.',
  CLAUDE_REQUEST_INVALID: 'Anthropic rejected the request. Check the model, input, and generation settings.',
  CLAUDE_REQUEST_TOO_LARGE: 'The serialized Claude Messages request exceeds the documented 128 MB allowance (counted conservatively as 128,000,000 bytes). Send less source/history or smaller images; content and output budgets are never reduced automatically.',
  CLAUDE_UNAVAILABLE: 'Anthropic is temporarily unavailable.',
  CLAUDE_TIMEOUT: 'The provider request timed out. Check the execution receipt before deciding whether to make a new request.',
  CLAUDE_NETWORK_ERROR: 'The service could not complete the connection to Anthropic.',
  CLAUDE_RESPONSE_INVALID: 'Anthropic returned an unexpected response.',
  MAX_TOKENS_REQUIRED: 'Anthropic did not publish this model’s output-token maximum. Specify max_output_tokens for this request.',
};

/** No raw provider exception, headers, response body, or cause is retained. */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number;
  readonly invalidCredential: boolean;

  constructor(code: ProviderErrorCode) {
    super(messages[code]);
    this.name = 'ProviderError';
    this.code = code;
    this.invalidCredential = code === 'CLAUDE_KEY_INVALID';
    this.status = code === 'CLAUDE_REQUEST_TOO_LARGE' ? 413 : code === 'CLAUDE_RATE_LIMITED' ? 429
      : code === 'CLAUDE_TIMEOUT' ? 504
      : code === 'CLAUDE_UNAVAILABLE' || code === 'CLAUDE_NETWORK_ERROR' || code === 'CLAUDE_RESPONSE_INVALID' ? 502
      : code === 'CLAUDE_BILLING_ERROR' ? 402 : 400;
  }
}

export function isProviderCode(value: unknown): value is ProviderErrorCode {
  return typeof value === 'string' && Object.hasOwn(messages, value);
}

export type CredentialErrorCode =
  | 'CLAUDE_KEY_REQUIRED'
  | 'CLAUDE_KEY_NEEDS_ATTENTION'
  | 'CLAUDE_KEY_FORMAT_INVALID'
  | 'CLAUDE_WORKSPACE_FORMAT_INVALID'
  | 'CREDENTIAL_STORAGE_UNAVAILABLE'
  | 'CREDENTIAL_CHANGED';

const messages: Record<CredentialErrorCode, string> = {
  CLAUDE_KEY_REQUIRED: 'Add your Claude API key in connection settings before using Claude.',
  CLAUDE_KEY_NEEDS_ATTENTION: 'Anthropic rejected your saved key. Replace it in connection settings.',
  CLAUDE_KEY_FORMAT_INVALID: 'Enter a non-empty API key without spaces or control characters.',
  CLAUDE_WORKSPACE_FORMAT_INVALID: 'Enter a workspace ID without spaces or control characters, or leave it blank.',
  CREDENTIAL_STORAGE_UNAVAILABLE: 'Saved credentials are temporarily unavailable. Please retry or contact the service operator.',
  CREDENTIAL_CHANGED: 'The saved key changed while this request was running. Check the current status and submit again if needed.',
};

/** Static messages deliberately do not retain the original exception or its cause. */
export class CredentialError extends Error {
  readonly code: CredentialErrorCode;
  readonly status: number;

  constructor(code: CredentialErrorCode) {
    super(messages[code]);
    this.name = 'CredentialError';
    this.code = code;
    this.status = code === 'CREDENTIAL_STORAGE_UNAVAILABLE' ? 503
      : ['CLAUDE_KEY_FORMAT_INVALID', 'CLAUDE_WORKSPACE_FORMAT_INVALID'].includes(code) ? 400 : 409;
  }
}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import pkg from '../../package.json' with { type: 'json' };
import type { GrantStatus } from '../auth/store.js';
import { CLAUDE_SCOPE } from '../auth/index.js';
import { CredentialError, type CredentialVault } from '../credentials/index.js';
import { ClaudeProvider, ProviderError } from './provider.js';

export const RELAY_VERSION = pkg.version;

function result(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function failure(error: unknown, connectionUrl: string): CallToolResult {
  const safe = error instanceof CredentialError || error instanceof ProviderError;
  return {
    isError: true,
    ...result({
      error: safe ? error.code : 'CLAUDE_REQUEST_FAILED',
      message: safe ? error.message : 'Claude could not complete this request. Please try again.',
      connection_url: connectionUrl,
    }),
  };
}

export function createClaudeServer(options: {
  ownerId: string;
  origin: string;
  grantStatus: () => Promise<GrantStatus>;
  vault: CredentialVault;
  provider: ClaudeProvider;
}): McpServer {
  const connectionUrl = `${options.origin}/connection`;
  const server = new McpServer({ name: 'claude-mcp', version: RELAY_VERSION }, {
    instructions: 'Use Claude for user-requested independent reviews and discussions. Each request uses the connection’s encrypted Anthropic key. Never ask for or pass an API key in this chat or in a tool. Manage keys only through the connection settings page. List available models before choosing an unfamiliar model ID. ask_claude supports text and explicit conversation history; CAD execution and file review are separate future capabilities. Tell users about truncation when stop_reason is max_tokens. Return only visible answers, never hidden model reasoning.',
  });
  const security = [{ type: 'oauth2', scopes: [CLAUDE_SCOPE] }];
  const readonly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool('get_connection_status', {
    title: 'Check Claude connection',
    description: 'Read masked connection status, OAuth refresh, key revalidation and relay capabilities. No provider call or validation timestamp change.',
    inputSchema: z.object({}).strict(),
    annotations: readonly,
    _meta: { securitySchemes: security },
  }, async () => {
    try {
      const [credential, oauth] = await Promise.all([options.vault.status(options.ownerId), options.grantStatus()]);
      const windowOpen = Boolean(oauth.managementExpiresAt && Date.parse(oauth.managementExpiresAt) > Date.now());
      return result({
        connected: true, credential, connection_url: connectionUrl, oauth,
        relay: {
          version: RELAY_VERSION,
          capabilities: ['model_listing', 'text', 'explicit_history', 'system', 'max_output_tokens'],
        },
        management: {
          actions: windowOpen ? ['replace_key', 'delete_connection'] : [],
          windowOpen, requiresSetupBrowser: true,
          needsAttention: credential.status !== 'ready',
        },
      });
    } catch (error) { return failure(error, connectionUrl); }
  });
  server.registerTool('list_claude_models', {
    title: 'List available Claude models',
    description: 'Get model IDs and limits available through the connection’s saved key. This metadata call does not generate a billed answer.',
    inputSchema: z.object({}).strict(),
    annotations: { ...readonly, openWorldHint: true },
    _meta: { securitySchemes: security },
  }, async () => {
    try { return result({ models: await options.provider.listModels(options.ownerId) }); }
    catch (error) { return failure(error, connectionUrl); }
  });
  server.registerTool('ask_claude', {
    title: 'Ask Claude for feedback or discussion',
    description: 'Send text to Claude with the connection’s key. Include earlier user/assistant messages for a continuing discussion. This generates a billed Claude response. Select the model explicitly; max_output_tokens is optional and defaults to that model’s published maximum. No files or CAD execution in this tool version.',
    inputSchema: z.object({
      model: z.string().min(1).describe('An available Anthropic model ID or alias.'),
      messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1) }).strict()).min(1),
      system: z.string().optional().describe('Optional instructions for the requested review or discussion.'),
      max_output_tokens: z.number().int().nonnegative().optional().describe('Optional caller-selected output budget; do not impose a smaller limit than the user requested.'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: { securitySchemes: security },
  }, async ({ model, messages, system, max_output_tokens }) => {
    try {
      const response = await options.provider.message(options.ownerId, {
        model, messages,
        ...(system !== undefined ? { system } : {}),
        ...(max_output_tokens !== undefined ? { maxTokens: max_output_tokens } : {}),
      });
      return result({ id: response.id, model: response.model, text: response.text, stop_reason: response.stopReason, usage: response.usage });
    } catch (error) { return failure(error, connectionUrl); }
  });
  return server;
}

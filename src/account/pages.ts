import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { CredentialStatus } from '../credentials/index.js';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

function json(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const styles = `
:root{font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#17322c;background:#f3f5f0;font-synthesis:none;line-height:1.55}
*{box-sizing:border-box}body{margin:0}a{color:#146a56;text-underline-offset:3px}header{max-width:1080px;margin:auto;padding:28px 26px;display:flex;justify-content:space-between;align-items:center;gap:20px}header a{text-decoration:none;font-weight:750;letter-spacing:-.035em;font-size:22px}header span{font-size:13px;color:#5d6c64}main{max-width:640px;margin:44px auto 64px;padding:0 24px}.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-size:11px;font-weight:750;color:#547366}h1{font-size:36px;line-height:1.15;letter-spacing:-.045em;margin:14px 0 18px}h2{font-size:18px;margin:0 0 10px}.intro{font-size:17px;color:#53655c;margin:0 0 28px}.card{background:#fff;border:1px solid #dfe5db;border-radius:18px;padding:28px;box-shadow:0 8px 24px #17322c05;margin:20px 0}.field{margin:18px 0}label{display:block;font-size:14px;font-weight:650;margin-bottom:7px}input{width:100%;font:inherit;padding:12px 14px;color:#17322c;background:#fafbf8;border:1px solid #cbd5c8;border-radius:9px}input:focus{outline:3px solid #bde1d1;outline-offset:1px;border-color:#34856b}button,.button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:44px;font:inherit;font-weight:650;border:0;border-radius:9px;padding:11px 18px;cursor:pointer;background:#18634e;color:#fff;text-decoration:none}button:hover,.button:hover{background:#104d3c}button:disabled{opacity:.55;cursor:wait}.wide{width:100%}.secondary{background:#eaf0e7;color:#244a3c}.secondary:hover{background:#dde7d8}.danger{background:transparent;color:#a1392a;border:1px solid #e0c4bd}.danger:hover{background:#fbefec}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}.small{font-size:13px;color:#66736b}.hint{font-size:13px;color:#66736b;margin:7px 0}.divider{border:0;border-top:1px solid #e5e9e1;margin:24px 0}.notice{font-size:14px;border-left:3px solid #75a48b;padding:9px 14px;background:#f5f8f0;margin:18px 0}.status{padding:14px 16px;background:#f0f5ee;border-radius:10px;font-size:14px;overflow-wrap:anywhere}.error{color:#9b3024;background:#fff0ec;border-radius:8px;padding:12px 14px;font-size:14px}.success{color:#245b42;font-size:14px}#message:empty{display:none}code{background:#eaf0e7;padding:3px 6px;border-radius:4px;overflow-wrap:anywhere;font-size:13px}.account{display:flex;gap:12px;justify-content:space-between;align-items:center;flex-wrap:wrap}footer{font-size:12px;color:#748076;margin:26px 0}.steps{padding-left:22px}.steps li{margin:12px 0}.scope{list-style:none;padding:0}.scope li{padding:8px 0}.scope li::before{content:'✓';color:#368367;margin-right:9px}@media(max-width:540px){header{padding:20px}header span{display:none}main{margin-top:28px;padding:0 18px}h1{font-size:31px}.card{padding:22px}.actions button{flex:1}}
`;

const clientHelpers = `
const message = document.querySelector('#message');
function say(text, success=false){message.textContent=text;message.className=success?'success':'error';}
async function send(path,body,method='POST'){
  const response=await fetch(path,{method,credentials:'same-origin',headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error'});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.message||data.error_description||'The request could not be completed. Please try again.');
  return data;
}
function follow(data,fallback='/account/claude-key'){
  if(data&&data.redirect&&typeof data.url==='string'){window.location.assign(data.url);return;}
  window.location.assign(fallback);
}
async function busy(button,work){button.disabled=true;message.textContent='';try{await work();}catch(error){say(error instanceof Error?error.message:'The request could not be completed.');}finally{button.disabled=false;if(typeof showStatus==='function')showStatus();}}
`;

export function renderPage(res: Response, title: string, body: string, script = ''): void {
  const nonce = randomBytes(18).toString('base64');
  res.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Claude MCP</title><style nonce="${nonce}">${styles}</style></head><body><header><a href="/account/claude-key">Claude MCP</a><span>Your Claude account, connected to ChatGPT</span></header><main>${body}<footer>Independent integration. Claude API usage is billed by Anthropic to the account associated with your saved key.</footer></main>${script ? `<script nonce="${nonce}">${clientHelpers}\n${script}</script>` : ''}</body></html>`);
}

export function signInPage(res: Response, oauthQuery: string | null): void {
  renderPage(res, 'Sign in', `<div class="eyebrow">Connect your account</div><h1>A direct line to Claude.</h1><p class="intro">Sign in to Claude MCP, then securely add your Anthropic API key. Returning users can reuse their saved key.</p><section class="card"><form id="signin"><div class="field"><label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required></div><div class="field"><label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" minlength="8" required></div><p id="message" role="status" aria-live="polite"></p><div class="actions"><button id="login" type="submit">Sign in</button><button id="signup" class="secondary" type="button">Create account</button></div><p class="hint">This is your Claude MCP account. Use a new password when creating it.</p></form></section><p class="small">Your API key is entered on the next page and sent directly to this service over HTTPS. It is never entered in the ChatGPT conversation.</p>`, `
const oauthQuery=${json(oauthQuery)};
async function authenticate(button,signup){await busy(button,async()=>{
  const email=document.querySelector('#email').value.trim();
  const password=document.querySelector('#password');
  if(!document.querySelector('#signin').reportValidity())return;
  const body={email,password:password.value,...(signup?{name:email.split('@')[0]}:{}),...(oauthQuery?{oauth_query:oauthQuery}:{callbackURL:'/account/claude-key'})};
  try{follow(await send(signup?'/api/auth/sign-up/email':'/api/auth/sign-in/email',body));}finally{password.value='';}
});}
document.querySelector('#signin').addEventListener('submit',event=>{event.preventDefault();void authenticate(document.querySelector('#login'),false);});
document.querySelector('#signup').addEventListener('click',event=>{void authenticate(event.currentTarget,true);});
`);
}

export function keyPage(res: Response, data: { name: string; status: CredentialStatus; oauthQuery: string | null }): void {
  renderPage(res, 'Your Claude API key', `<div class="eyebrow">${data.oauthQuery ? 'Finish connecting' : 'Account settings'}</div><h1>Your key. Your Claude usage.</h1><p class="intro">Save an Anthropic Developer API key to use Claude from ChatGPT. The service encrypts your key and reuses it for your requests.</p><section class="card"><div class="account"><h2>${escapeHtml(data.name)}</h2><button id="signout" type="button" class="secondary">Sign out</button></div><div id="key-status" class="status" role="status"></div><form id="key-form"><div class="field"><label for="api-key">Claude API key</label><input id="api-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" required><p class="hint">Use a Developer API key from <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">Claude Console</a>.</p></div><div class="field"><label for="workspace">Anthropic workspace ID <span class="small">(when required)</span></label><input id="workspace" name="workspaceId" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(data.status.workspaceId ?? '')}"><p class="hint">Organization-scoped keys need a workspace ID. A key scoped to one workspace can leave this blank.</p></div><p id="message" role="status" aria-live="polite"></p><button id="save-key" class="wide" type="submit">Validate and save key</button></form>${data.oauthQuery ? '<div class="actions"><button id="continue" class="secondary wide" type="button">Continue connection with saved key</button></div>' : ''}<hr class="divider"><button id="delete-key" class="danger" type="button">Delete saved key</button><p class="hint">Deleting removes the active stored key and stops new Claude requests. It does not revoke the key at Anthropic or undo requests already in progress.</p></section><div class="notice">Validation checks access through Anthropic’s Models API. It does not generate a billed answer or guarantee available credits for later requests.</div><p class="small">The backend decrypts the key only when it needs to use it. ChatGPT receives a separate connection token. Keys remain saved until you replace or delete them, or Anthropic stops accepting them.</p>`, `
const oauthQuery=${json(data.oauthQuery)};
let credential=${json(data.status)};
function showStatus(){
  const state=credential.status;
  document.querySelector('#key-status').textContent=state==='ready'?'Saved key'+(credential.displaySuffix?' ending in '+credential.displaySuffix:'')+' · ready to use':state==='needs_attention'?'Your saved key needs attention. Save a working key to resume Claude requests.':'No Claude API key saved.';
  document.querySelector('#delete-key').disabled=!credential.configured;
  const next=document.querySelector('#continue');if(next)next.disabled=state!=='ready';
}
async function continueConnection(){follow(await send('/api/auth/oauth2/continue',{postLogin:true,oauth_query:oauthQuery}));}
document.querySelector('#key-form').addEventListener('submit',event=>{event.preventDefault();void busy(document.querySelector('#save-key'),async()=>{
  const input=document.querySelector('#api-key');
  try{const result=await send('/api/account/claude-key',{apiKey:input.value,workspaceId:document.querySelector('#workspace').value},'PUT');credential=result.credential;showStatus();say('Key validated and saved.',true);if(oauthQuery)await continueConnection();}finally{input.value='';}
});});
document.querySelector('#continue')?.addEventListener('click',event=>{void busy(event.currentTarget,continueConnection);});
document.querySelector('#delete-key').addEventListener('click',event=>{if(!window.confirm('Delete your saved Claude API key? New Claude requests will stop until you save another key.'))return;void busy(event.currentTarget,async()=>{const result=await send('/api/account/claude-key',{},'DELETE');credential=result.credential;showStatus();say('Saved key deleted.',true);});});
document.querySelector('#signout').addEventListener('click',event=>{void busy(event.currentTarget,async()=>{await send('/api/auth/sign-out',{});window.location.assign('/sign-in');});});
showStatus();
`);
}

export function consentPage(res: Response, data: { clientName: string; callback: string; scope: string; oauthQuery: string }): void {
  renderPage(res, 'Approve connection', `<div class="eyebrow">Connection permissions</div><h1>Connect Claude to your chat.</h1><p class="intro">Approve this connection to let the application send your requested Claude interactions using your saved API key.</p><section class="card"><h2>Application: ${escapeHtml(data.clientName)}</h2><p class="small">The application supplied this name. The authorization response will go to:</p><p><code>${escapeHtml(data.callback)}</code></p><ul class="scope"><li>Check your connection and saved-key status</li><li>List models available to your Claude account</li><li>Send prompts and receive Claude’s responses</li><li>Keep the connection working through token refresh</li></ul><p class="small">Requested permissions: <code>${escapeHtml(data.scope)}</code></p><p id="message" role="status" aria-live="polite"></p><div class="actions"><button id="approve" type="button">Approve connection</button><button id="deny" type="button" class="secondary">Cancel</button></div></section><p class="small">Your API key stays on the server. Approving allows this application to make Claude requests that may incur usage charges on your Anthropic account.</p>`, `
const oauthQuery=${json(data.oauthQuery)};
for(const [id,accept] of [['approve',true],['deny',false]]){document.getElementById(id).addEventListener('click',event=>{void busy(event.currentTarget,async()=>{follow(await send('/api/auth/oauth2/consent',{accept,oauth_query:oauthQuery}));});});}
`);
}

export function errorPage(res: Response, title: string, message: string): void {
  renderPage(res, title, `<div class="eyebrow">Claude MCP</div><h1>${escapeHtml(title)}</h1><section class="card"><p>${escapeHtml(message)}</p><a class="button" href="/account/claude-key">Open account settings</a></section>`);
}

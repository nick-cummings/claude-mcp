import type { Policy } from '../maintenance.js';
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
*{box-sizing:border-box}details{margin:16px 0;overflow-wrap:anywhere}summary{cursor:pointer;font-size:14px;font-weight:600}body{margin:0}a{color:#146a56;text-underline-offset:3px}header{max-width:1080px;margin:auto;padding:28px 26px;display:flex;justify-content:space-between;align-items:center;gap:20px}header a{text-decoration:none;font-weight:750;letter-spacing:-.035em;font-size:22px}header span{font-size:13px;color:#5d6c64}main{max-width:640px;margin:44px auto 64px;padding:0 24px}.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-size:11px;font-weight:750;color:#547366}h1{font-size:36px;line-height:1.15;letter-spacing:-.045em;margin:14px 0 18px}h2{font-size:18px;margin:0 0 10px}.intro{font-size:17px;color:#53655c;margin:0 0 28px}.card{background:#fff;border:1px solid #dfe5db;border-radius:18px;padding:28px;box-shadow:0 8px 24px #17322c05;margin:20px 0}.field{margin:18px 0}label{display:block;font-size:14px;font-weight:650;margin-bottom:7px}input{width:100%;font:inherit;padding:12px 14px;color:#17322c;background:#fafbf8;border:1px solid #cbd5c8;border-radius:9px}input:focus{outline:3px solid #bde1d1;outline-offset:1px;border-color:#34856b}button,.button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:44px;font:inherit;font-weight:650;border:0;border-radius:9px;padding:11px 18px;cursor:pointer;background:#18634e;color:#fff;text-decoration:none}button:hover,.button:hover{background:#104d3c}button:disabled{opacity:.55;cursor:wait}.wide{width:100%}.secondary{background:#eaf0e7;color:#244a3c}.secondary:hover{background:#dde7d8}.danger{background:transparent;color:#a1392a;border:1px solid #e0c4bd}.danger:hover{background:#fbefec}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}.small{font-size:13px;color:#66736b}.hint{font-size:13px;color:#66736b;margin:7px 0}.divider{border:0;border-top:1px solid #e5e9e1;margin:24px 0}.notice{font-size:14px;border-left:3px solid #75a48b;padding:9px 14px;background:#f5f8f0;margin:18px 0}.status{padding:14px 16px;background:#f0f5ee;border-radius:10px;font-size:14px;overflow-wrap:anywhere}.error{color:#9b3024;background:#fff0ec;border-radius:8px;padding:12px 14px;font-size:14px}.success{color:#245b42;font-size:14px}#message:empty{display:none}code{background:#eaf0e7;padding:3px 6px;border-radius:4px;overflow-wrap:anywhere;font-size:13px}.account{display:flex;gap:12px;justify-content:space-between;align-items:center;flex-wrap:wrap}footer{font-size:12px;color:#748076;margin:26px 0}.steps{padding-left:22px}.steps li{margin:12px 0}.scope{list-style:none;padding:0}.scope li{padding:8px 0}.scope li::before{content:'✓';color:#368367;margin-right:9px}@media(max-width:540px){header{padding:20px}header span{display:none}main{margin-top:28px;padding:0 18px}h1{font-size:31px}.card{padding:22px}.actions button{flex:1}}
`;

const clientHelpers = `
const message=document.querySelector('#message');
function say(text,success=false){message.textContent=text;message.className=success?'success':'error';}
async function send(path,body,method='POST'){
 const response=await fetch(path,{method,credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error'});
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw new Error(data.message||'The request could not be completed. Please try again.');
 return data;
}
let pending=false;
async function busy(button,work){if(pending)return;pending=true;button.disabled=true;message.textContent='';try{await work();}catch(error){say(error instanceof Error?error.message:'The request could not be completed.');}finally{pending=false;button.disabled=false;if(typeof updateButtons==='function')updateButtons();}}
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
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Claude MCP</title><style nonce="${nonce}">${styles}</style></head><body><header><a href="/connection">Claude MCP</a><span>A direct connection to Claude</span></header><main>${body}<footer>Independent integration. Claude API usage is billed by Anthropic to the account associated with your saved key.</footer></main>${script ? `<script nonce="${nonce}">${clientHelpers}\n${script}</script>` : ''}</body></html>`);
}

function keyFields(status: CredentialStatus): string {
 return `<div class="field"><label for="api-key">Anthropic API key</label><input id="api-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" required><p class="hint">Use a Developer API key from <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">Claude Console</a>. It goes directly to this service and is never entered in chat.</p></div><div class="field"><label for="workspace">Anthropic workspace ID <span class="small">(optional, when your key requires it)</span></label><input id="workspace" name="workspaceId" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(status.workspaceId ?? '')}"></div>`;
}

function retention(policy: Policy) {
 const inactivity = policy.mode === 'report'
   ? 'Inactivity reporting is enabled. It never deletes a saved key or session.'
   : `After ${policy.days} inactive days the relay can delete this connection, its key and sessions. Reconnect with your key to resume.`;
 return `Foreground requests are not saved. Optional background jobs encrypt inputs while processing and keep encrypted results for seven days. Replacing your key or deleting this connection clears job data. ${inactivity}`;
}

export function connectPage(res: Response, data: {
 policy: Policy; requestId: string; csrfToken: string; clientName: string; redirectUri: string; scopes: string[];
}): void {
 renderPage(res, 'Connect Claude', `<div class="eyebrow">Connect your key</div><h1>A direct line to Claude.</h1><p class="intro">Enter your Anthropic API key to connect. No account or password to create.</p><section class="card"><h2>Connect ${escapeHtml(data.clientName)}</h2><p class="small">This name is supplied by the application. Your connection will return to:</p><p><code>${escapeHtml(data.redirectUri)}</code></p><p>This application will be able to check connection status, list Claude models, and send your requested prompts and files using your key. For requested CAD generation the relay renders new OpenSCAD source in isolation. Claude responses may incur charges with Anthropic.</p><form id="key-form"><input type="hidden" name="requestId" value="${escapeHtml(data.requestId)}"><input type="hidden" name="csrfToken" value="${escapeHtml(data.csrfToken)}">${keyFields({configured:false,status:'missing'})}<p id="message" role="status" aria-live="polite"></p><button id="save-key" class="wide" type="submit" disabled>Validate key and connect</button></form><div class="actions"><button id="cancel" class="secondary" type="button">Cancel</button></div></section><div class="notice">Setup checks Anthropic’s Models API. It does not generate a Claude answer or guarantee credits for later requests.</div><p class="small">Your key is encrypted for this connection. ChatGPT receives a separate access token. ${retention(data.policy)} Keep this browser session to replace or delete the key in <a href="/connection">connection settings</a>.</p>`, `
const requestId=${json(data.requestId)},csrfToken=${json(data.csrfToken)};
const input=document.querySelector('#api-key'),save=document.querySelector('#save-key');
function updateButtons(){save.disabled=pending||!input.value.trim();document.querySelector('#cancel').disabled=pending;}
input.addEventListener('input',updateButtons);
document.querySelector('#key-form').addEventListener('submit',event=>{event.preventDefault();if(!input.value.trim()||pending)return;void busy(save,async()=>{
 try{const data=await send('/api/connection/enroll',{requestId,csrfToken,apiKey:input.value,workspaceId:document.querySelector('#workspace').value});if(data.redirect&&typeof data.url==='string')window.location.assign(data.url);}finally{input.value='';}
});});
document.querySelector('#cancel').addEventListener('click',event=>{void busy(event.currentTarget,async()=>{const data=await send('/api/connection/cancel',{requestId,csrfToken});if(data.redirect&&typeof data.url==='string')window.location.assign(data.url);});});
updateButtons();
`);
}

export function managementPage(res: Response, data: { policy: Policy; expiresAt: Date; status: CredentialStatus; csrfToken: string }): void {
 renderPage(res, 'Connection settings', `<div class="eyebrow">Connection settings</div><h1>Your connection to Claude.</h1><p class="intro">Replace the encrypted key or delete this connection. There is no profile or password.</p><section class="card"><div id="key-status" class="status" role="status"></div><details><summary>Connection activity</summary><div class="hint" id="activity"></div><p class="hint">This browser can manage the connection until <time id="management-expiry" datetime="${data.expiresAt.toISOString()}"></time>. Your ChatGPT connection stays active after that.</p></details><form id="key-form"><input type="hidden" name="csrfToken" value="${escapeHtml(data.csrfToken)}">${keyFields(data.status)}<p id="message" role="status" aria-live="polite"></p><button id="save-key" class="wide" type="submit" disabled>Validate and replace key</button></form><hr class="divider"><button id="delete-key" class="danger" type="button">Delete connection and key</button><p class="hint">This removes the stored key and revokes this connection’s access. It does not revoke the key at Anthropic or undo a request already in progress.</p></section><p class="small">If this browser session is lost or expires, reconnect from ChatGPT and supply your key again. Removing the plugin in ChatGPT alone may not delete the key stored here. ${retention(data.policy)}</p>`, `
let credential=${json(data.status)};const csrfToken=${json(data.csrfToken)};
const input=document.querySelector('#api-key'),save=document.querySelector('#save-key');
const date=value=>new Date(value).toLocaleString();
const expiry=document.querySelector('#management-expiry');
expiry.textContent=date(expiry.dateTime);
function showStatus(){
 const activity=document.querySelector('#activity');
 const lines=[
   credential.lastUsedAt?'Last successful provider request on '+date(credential.lastUsedAt):'No successful requests since this key was saved.',
   credential.lastRevalidatedAt?'Last automatic key check on '+date(credential.lastRevalidatedAt):'',
   credential.revalidationDue?'A key check is due on the next provider request.':credential.revalidationDueAt?'A key check is due on the first request after '+date(credential.revalidationDueAt)+'.':'',
   credential.lastProviderError?'Last provider error was '+credential.lastProviderError.code+' on '+date(credential.lastProviderError.at):'',
 ];
 activity.replaceChildren(...lines.filter(Boolean).map(text=>{const p=document.createElement('p');p.textContent=text;return p;}));
 document.querySelector('#key-status').textContent=credential.status==='ready'?'Saved key'+(credential.displaySuffix?' ending in '+credential.displaySuffix:'')+' · ready to use':credential.status==='needs_attention'?'Your saved key needs attention. Replace it to resume Claude requests.':'No Anthropic API key saved.';}
function updateButtons(){save.disabled=pending||!input.value.trim();document.querySelector('#delete-key').disabled=pending;}
input.addEventListener('input',updateButtons);
document.querySelector('#key-form').addEventListener('submit',event=>{event.preventDefault();if(!input.value.trim()||pending)return;void busy(save,async()=>{
 try{const data=await send('/api/connection/key',{csrfToken,apiKey:input.value,workspaceId:document.querySelector('#workspace').value},'PUT');credential=data.credential;showStatus();say('Key validated and replaced.',true);}finally{input.value='';}
});});
document.querySelector('#delete-key').addEventListener('click',event=>{if(!window.confirm('Delete this connection and its saved Anthropic key? New requests through this connection will stop.'))return;void busy(event.currentTarget,async()=>{await send('/api/connection',{csrfToken},'DELETE');window.location.assign('/connection?deleted=1');});});
showStatus();updateButtons();
`);
}

export function errorPage(res: Response, title: string, message: string): void {
 renderPage(res, title, `<div class="eyebrow">Claude MCP</div><h1>${escapeHtml(title)}</h1><section class="card"><p>${escapeHtml(message)}</p></section>`);
}

const SESSION_COOKIE = '__Host-r2re_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const PAGE_SIZE_MAX = 500;
const RESTORE_BATCH_MAX = 100;
const INSERT_BATCH_SIZE = 50;
const encoder = new TextEncoder();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), { status, headers: {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extraHeaders,
  }});
}
function securityHeaders() {
  return {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
}
function isRecoverableKey(key) {
  return typeof key === 'string' && key.length > 0
    && !key.startsWith('manage@') && !key.startsWith('chunk_') && !key.includes('\0');
}

export function resolveDatabase(env) {
  // 与 ImgBed 主程序一致：同时绑定 KV 和 D1 时优先使用 KV。
  if (env.IMG_BED_KV && typeof env.IMG_BED_KV.getWithMetadata === 'function'
    && typeof env.IMG_BED_KV.put === 'function') {
    return { ok: true, type: 'KV', binding: env.IMG_BED_KV };
  }
  if (env.IMG_BED_D1 && typeof env.IMG_BED_D1.prepare === 'function'
    && typeof env.IMG_BED_D1.batch === 'function') {
    return { ok: true, type: 'D1', binding: env.IMG_BED_D1 };
  }
  return { ok: false, error: '未检测到 ImgBed 数据库绑定。请绑定现有 KV（IMG_BED_KV）或 D1（IMG_BED_D1）。' };
}
function resolveR2(env) {
  const bucket = env.R2_BUCKET;
  if (!bucket || typeof bucket.list !== 'function' || typeof bucket.head !== 'function') {
    return { ok: false, error: '未检测到 R2 绑定。请将 ImgBed 正在使用的 R2 Bucket 绑定为 R2_BUCKET。' };
  }
  return { ok: true, binding: bucket };
}
async function digestText(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function passwordMatches(candidate, expected) {
  const [left, right] = await Promise.all([digestText(candidate), digestText(expected)]);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
async function signPayload(payload, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
export async function createSessionToken(secret, now = Date.now()) {
  const expiresAt = String(Math.floor(now / 1000) + SESSION_TTL_SECONDS);
  return expiresAt + '.' + await signPayload(expiresAt, secret);
}
export async function verifySessionToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || !secret) return false;
  const separator = token.indexOf('.');
  if (separator <= 0) return false;
  const expiresAt = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!/^\d{10,}$/.test(expiresAt) || !signature || Number(expiresAt) <= Math.floor(now / 1000)) return false;
  return constantTimeEqual(signature, await signPayload(expiresAt, secret));
}
function getCookie(request, name) {
  const cookie = request.headers.get('Cookie') || '';
  for (const part of cookie.split(';')) {
    const index = part.indexOf('=');
    if (index >= 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}
function authConfigError(env) {
  if (typeof env.RECOVERY_PASSWORD !== 'string' || env.RECOVERY_PASSWORD.length < 12) {
    return '尚未正确设置 RECOVERY_PASSWORD。请设置至少 12 个字符的独立登录密码。';
  }
  if (typeof env.SESSION_SECRET !== 'string' || env.SESSION_SECRET.length < 32) {
    return '尚未正确设置 SESSION_SECRET。请设置至少 32 个字符的随机密钥。';
  }
  return null;
}
function checkSameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  return !origin || origin === url.origin;
}

async function findExistingIds(database, ids) {
  const existing = new Set();
  if (!ids.length) return existing;
  if (database.type === 'D1') {
    for (let offset = 0; offset < ids.length; offset += 100) {
      const group = ids.slice(offset, offset + 100);
      const placeholders = group.map(() => '?').join(',');
      const result = await database.binding.prepare(
        'SELECT id FROM files WHERE id IN (' + placeholders + ')',
      ).bind(...group).all();
      for (const row of result.results || []) existing.add(row.id);
    }
    return existing;
  }
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset, offset + 50);
    const results = await Promise.all(group.map(async key => ({
      key, record: await database.binding.getWithMetadata(key),
    })));
    for (const item of results) {
      if (item.record && item.record.value !== null && item.record.value !== undefined) existing.add(item.key);
    }
  }
  return existing;
}

export async function scanPage(env, url, database) {
  const requestedLimit = Number(url.searchParams.get('limit')) || 200;
  const limit = Math.max(1, Math.min(PAGE_SIZE_MAX, Math.floor(requestedLimit)));
  const cursor = url.searchParams.get('cursor') || undefined;
  const prefix = url.searchParams.get('prefix') || undefined;
  const listed = await env.R2_BUCKET.list({ limit, cursor, prefix, include: ['httpMetadata', 'customMetadata'] });
  const objects = (listed.objects || []).filter(object => isRecoverableKey(object.key));
  const existing = await findExistingIds(database, objects.map(object => object.key));
  return {
    success: true, databaseType: database.type, scanned: objects.length,
    objects: objects.map(object => ({
      key: object.key, size: Number(object.size) || 0,
      uploaded: object.uploaded ? new Date(object.uploaded).toISOString() : null,
      contentType: object.httpMetadata?.contentType || null, exists: existing.has(object.key),
    })),
    truncated: Boolean(listed.truncated), cursor: listed.truncated ? listed.cursor : null,
  };
}
function guessContentType(key) {
  const extension = key.split('.').pop()?.toLowerCase() || '';
  const types = {
    avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', heic: 'image/heic',
    heif: 'image/heif', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png',
    svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp',
    ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
    wav: 'audio/wav', pdf: 'application/pdf', txt: 'text/plain',
    json: 'application/json', zip: 'application/zip',
  };
  return types[extension] || 'application/octet-stream';
}
export function buildMetadata(object) {
  const key = object.key;
  const slash = key.lastIndexOf('/');
  const fileName = slash >= 0 ? key.slice(slash + 1) : key;
  const directory = slash >= 0 ? key.slice(0, slash + 1) : '';
  const sizeBytes = Number(object.size) || 0;
  const uploadedAt = object.uploaded ? new Date(object.uploaded).getTime() : Date.now();
  return {
    FileName: fileName, FileType: object.httpMetadata?.contentType || guessContentType(key),
    FileSize: (sizeBytes / 1024 / 1024).toFixed(2), FileSizeBytes: sizeBytes,
    ListType: 'None', TimeStamp: Number.isFinite(uploadedAt) ? uploadedAt : Date.now(),
    Label: 'None', Directory: directory, Channel: 'CloudflareR2',
    ChannelName: 'R2_env (recovered)', Tags: [], IsChunked: false,
    Recovery: { Source: 'R2', RecoveredAt: Date.now(), MetadataIncomplete: true },
  };
}

export async function restoreKeys(env, database, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return { success: false, error: '请提供需要恢复的 R2 文件 Key。' };
  if (keys.length > RESTORE_BATCH_MAX) return { success: false, error: '单次最多恢复 ' + RESTORE_BATCH_MAX + ' 个文件。' };
  const uniqueKeys = [...new Set(keys)].filter(isRecoverableKey);
  const d1Statements = [];
  let inserted = 0, alreadyPresent = 0, missingInR2 = 0;

  for (const key of uniqueKeys) {
    const object = await env.R2_BUCKET.head(key);
    if (!object) { missingInR2++; continue; }

    let exists = false;
    if (database.type === 'D1') {
      exists = Boolean(await database.binding.prepare('SELECT id FROM files WHERE id = ? LIMIT 1').bind(key).first());
    } else {
      const record = await database.binding.getWithMetadata(key);
      exists = Boolean(record && record.value !== null && record.value !== undefined);
    }
    if (exists) { alreadyPresent++; continue; }

    const metadata = buildMetadata(object);
    if (database.type === 'D1') {
      d1Statements.push(database.binding.prepare(
        'INSERT OR IGNORE INTO files (id, value, metadata, file_name, file_type, file_size, upload_ip, upload_address, list_type, timestamp, label, directory, channel, channel_name, tg_file_id, tg_chat_id, tg_bot_token, is_chunked) VALUES (?, \'\', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0)',
      ).bind(key, JSON.stringify(metadata), metadata.FileName, metadata.FileType, metadata.FileSize,
        metadata.ListType, metadata.TimeStamp, metadata.Label, metadata.Directory, metadata.Channel, metadata.ChannelName));
    } else {
      // 恢复元数据不含过期时间；写入 ImgBed 兼容的 KV 元数据格式。
      await database.binding.put(key, '', { metadata });
      inserted++;
    }
  }

  if (database.type === 'D1') {
    for (let offset = 0; offset < d1Statements.length; offset += INSERT_BATCH_SIZE) {
      const results = await database.binding.batch(d1Statements.slice(offset, offset + INSERT_BATCH_SIZE));
      for (const result of results || []) {
        const changes = Number(result?.meta?.changes) || 0;
        if (changes > 0) inserted += changes;
        else alreadyPresent++;
      }
    }
  }
  return {
    success: true, databaseType: database.type, requested: uniqueKeys.length,
    inserted, alreadyPresent, missingInR2,
    note: database.type === 'D1'
      ? '只新增 D1 文件记录；不会修改或删除 R2 对象，也不会覆盖已有记录。'
      : '通过 ImgBed 兼容的 KV 元数据格式新增文件记录；不会修改或删除 R2 对象。KV 不提供原子性的仅当不存在时写入，恢复期间请避免同时上传同 Key 文件。',
  };
}

const LOGIN_PAGE = \`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>R2 文件记录恢复 - 登录</title>
<style>
*{box-sizing:border-box}body{min-height:100vh;margin:0;padding:24px;display:grid;place-items:center;background:#f3f5f9;color:#202633;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.card{width:min(100%,420px);padding:34px;background:#fff;border:1px solid #e1e6ef;border-radius:16px;box-shadow:0 18px 55px #1c2b461c}
h1{font-size:23px;margin:0 0 8px}p{color:#647084;line-height:1.7;margin:0 0 22px}
input{width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:9px;font:inherit}
button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:9px;background:#2563eb;color:#fff;font:inherit;font-weight:700;cursor:pointer}
#status{min-height:24px;margin-top:14px;color:#b45309;font-size:14px}
</style></head><body><main class="card">
<h1>R2 文件记录恢复</h1><p>这是独立部署的恢复工具。请输入部署时设置的恢复密码。</p>
<form id="login"><input id="password" type="password" autocomplete="current-password" placeholder="恢复密码" required><button>登录</button></form>
<div id="status" role="status"></div></main>
<script>
const form=document.getElementById('login'),status=document.getElementById('status');
form.addEventListener('submit',async event=>{
 event.preventDefault();status.textContent='正在验证……';
 try{
  const response=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({password:document.getElementById('password').value})});
  const data=await response.json().catch(()=>({error:'服务器响应异常'}));
  if(!response.ok)throw new Error(data.error||'登录失败');
  location.replace('/');
 }catch(error){status.textContent=error.message}
});
</script></body></html>\`;

const APP_PAGE = \`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>R2 文件记录恢复</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
body{max-width:1100px;margin:32px auto;padding:0 18px;line-height:1.6}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
h1{font-size:24px;margin:0 0 8px}.muted{opacity:.72}
.toolbar{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
button{border:0;border-radius:8px;padding:10px 16px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:wait}
input{padding:9px;border:1px solid #8888;border-radius:8px;min-width:220px}
.panel{padding:14px;border:1px solid #8885;border-radius:10px;margin:14px 0}
.stats{display:flex;gap:20px;flex-wrap:wrap}.stat strong{font-size:22px;display:block}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:9px;border-bottom:1px solid #8884}
td.key{overflow-wrap:anywhere;max-width:560px}.status{margin:12px 0;white-space:pre-wrap}
.warning{border-left:4px solid #d99a25;padding:10px 14px;background:#d99a2518}
.small{font-size:12px;opacity:.72}#logout{padding:8px 12px}
</style></head><body>
<header><div><h1>R2 文件记录恢复</h1><p class="muted">独立运行的 ImgBed R2 恢复工具</p></div><button id="logout" type="button">退出登录</button></header>
<p class="muted">自动识别已绑定的 ImgBed D1 或 KV 数据库，扫描 R2 并补齐缺失的文件记录。不会下载、修改或删除 R2 文件。</p>
<div class="panel warning"><strong>注意：</strong>恢复前请先备份当前数据库（D1 或 KV）。R2 无法还原原数据库中的原始文件名、IP、地理位置、标签、审核结果、图片尺寸和有效期等历史信息；恢复记录会标记为 metadata 不完整。原记录如果设置过有效期，恢复后无法自动还原到期时间，请先确认这批 R2 对象是否包含已过期文件。</div>
<div class="toolbar"><label>Key 前缀（可留空）<input id="prefix" placeholder="例如：2026/"></label><button id="scan">扫描 R2</button><button id="restore" disabled>恢复缺失记录</button></div>
<div class="panel"><div class="stats">
<div class="stat"><strong id="databaseType">-</strong><span>当前数据库</span></div>
<div class="stat"><strong id="scanned">0</strong><span>已扫描对象</span></div>
<div class="stat"><strong id="missing">0</strong><span>数据库缺失记录</span></div>
<div class="stat"><strong id="present">0</strong><span>数据库已有记录</span></div>
</div><div id="status" class="status muted">等待扫描。</div></div>
<div class="panel"><table><thead><tr><th>R2 对象 Key</th><th>大小</th><th>上传时间</th><th>数据库状态</th></tr></thead>
<tbody id="rows"><tr><td colspan="4" class="muted">尚无扫描结果</td></tr></tbody></table>
<p class="small">列表仅展示缺失记录中的前 300 条；点击恢复会处理本次扫描发现的全部缺失记录。</p></div>
<script>
const state={missing:[],scanned:0,present:0,databaseType:'-',busy:false};
const el=id=>document.getElementById(id);
function setStatus(text){el('status').textContent=text}
function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function formatSize(bytes){if(bytes<1024)return bytes+' B';if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';return (bytes/1048576).toFixed(2)+' MB'}
function render(){
 el('databaseType').textContent=state.databaseType;el('scanned').textContent=state.scanned.toLocaleString();
 el('missing').textContent=state.missing.length.toLocaleString();el('present').textContent=state.present.toLocaleString();
 el('restore').disabled=state.busy||state.missing.length===0;
 const visible=state.missing.slice(0,300);
 el('rows').innerHTML=visible.length?visible.map(o=>'<tr><td class="key">'+escapeHtml(o.key)+'</td><td>'+formatSize(o.size)+'</td><td>'+escapeHtml(o.uploaded||'未知')+'</td><td>缺失</td></tr>').join(''):'<tr><td colspan="4" class="muted">没有发现缺失记录</td></tr>';
}
async function api(path,body){
 const response=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,credentials:'same-origin'});
 const data=await response.json().catch(()=>({error:'服务器返回了无法解析的响应'}));
 if(response.status===401){location.replace('/');throw new Error('登录状态已过期，请重新登录。')}
 if(!response.ok)throw new Error(data.error||('HTTP '+response.status));return data;
}
el('logout').addEventListener('click',async()=>{await fetch('/api/logout',{method:'POST',credentials:'same-origin'});location.replace('/')});
el('scan').addEventListener('click',async()=>{
 if(state.busy)return;state.busy=true;state.missing=[];state.scanned=0;state.present=0;render();
 el('scan').disabled=true;setStatus('正在扫描 R2，请不要关闭页面……');
 try{
  let cursor=null,page=0;
  do{
   const params=new URLSearchParams({limit:'500'});const prefix=el('prefix').value.trim();
   if(prefix)params.set('prefix',prefix);if(cursor)params.set('cursor',cursor);
   const result=await api('/api/scan?'+params.toString());page++;
   state.databaseType=result.databaseType||state.databaseType;state.scanned+=result.scanned;
   for(const object of result.objects){if(object.exists)state.present++;else state.missing.push(object)}
   cursor=result.cursor||null;render();
   setStatus('已完成 '+page+' 页，扫描 '+state.scanned+' 个对象，发现 '+state.missing.length+' 条缺失记录……');
  }while(cursor);
  setStatus('扫描完成。已识别 '+state.databaseType+' 数据库；共扫描 '+state.scanned+' 个对象；数据库已有 '+state.present+' 条；待恢复 '+state.missing.length+' 条。');
 }catch(error){setStatus('扫描失败：'+error.message)}
 finally{state.busy=false;el('scan').disabled=false;render()}
});
el('restore').addEventListener('click',async()=>{
 if(state.busy||!state.missing.length)return;const keys=state.missing.map(item=>item.key);
 if(!keys.length){setStatus('没有需要恢复的记录。');return}
 if(!confirm('将为 '+keys.length+' 个 R2 对象补录数据库文件记录。已有记录不会覆盖，是否继续？'))return;
 state.busy=true;render();el('scan').disabled=true;let inserted=0,already=0,missing=0;
 try{
  for(let offset=0;offset<keys.length;offset+=100){
   const result=await api('/api/restore',{keys:keys.slice(offset,offset+100)});
   inserted+=result.inserted;already+=result.alreadyPresent;missing+=result.missingInR2;
   setStatus('恢复进度 '+Math.min(offset+100,keys.length)+' / '+keys.length+'；新增 '+inserted+' 条……');
  }
  state.missing=[];state.present+=inserted+already;render();
  setStatus('恢复完成：新增 '+inserted+' 条；执行时发现已存在 '+already+' 条；R2 对象已不存在 '+missing+' 个。请返回 ImgBed 原版后台手动执行「重新索引」。');
 }catch(error){setStatus('恢复中断：'+error.message+'。可以重新扫描后再次恢复；已写入的记录不会被覆盖。')}
 finally{state.busy=false;el('scan').disabled=false;render()}
});
</script></body></html>\`;

function cookieHeader(token, maxAge = SESSION_TTL_SECONDS) {
  return SESSION_COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;
}
async function handleLogin(request, env, url) {
  if (!checkSameOrigin(request, url)) return json({ error: '跨站请求已拒绝。' }, 403);
  const configError = authConfigError(env);
  if (configError) return json({ error: configError }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ error: '请求格式无效。' }, 400); }
  if (typeof body?.password !== 'string' || body.password.length === 0) return json({ error: '请输入恢复密码。' }, 400);
  if (!await passwordMatches(body.password, env.RECOVERY_PASSWORD)) return json({ error: '密码不正确。' }, 401);
  const token = await createSessionToken(env.SESSION_SECRET);
  return json({ success: true }, 200, { 'Set-Cookie': cookieHeader(token) });
}
async function isAuthenticated(request, env) {
  return verifySessionToken(getCookie(request, SESSION_COOKIE), env.SESSION_SECRET);
}
function htmlResponse(html) {
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...securityHeaders() } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), pathname = url.pathname;
    if (pathname === '/health' && request.method === 'GET') return json({ success: true, service: 'imgbed-r2-recovery' });
    if (pathname === '/api/login' && request.method === 'POST') return handleLogin(request, env, url);
    if (pathname === '/api/logout' && request.method === 'POST') {
      if (!checkSameOrigin(request, url)) return json({ error: '跨站请求已拒绝。' }, 403);
      return json({ success: true }, 200, { 'Set-Cookie': cookieHeader('', 0) });
    }

    const isPage = pathname === '/' || pathname === '/index.html';
    if (request.method !== 'GET' && !(pathname === '/api/restore' && request.method === 'POST')) {
      return json({ success: false, error: 'Not Found' }, 404);
    }
    const configError = authConfigError(env);
    if (configError) {
      return isPage
        ? htmlResponse('<!doctype html><meta charset="utf-8"><title>配置未完成</title><h1>配置未完成</h1><p>' + configError + '</p>')
        : json({ success: false, error: configError }, 503);
    }
    if (!await isAuthenticated(request, env)) {
      return isPage ? htmlResponse(LOGIN_PAGE) : json({ success: false, error: '登录状态无效或已过期，请重新登录。' }, 401);
    }
    if (isPage) return htmlResponse(APP_PAGE);

    if (pathname === '/api/scan' && request.method === 'GET') {
      const database = resolveDatabase(env), r2 = resolveR2(env);
      if (!database.ok) return json({ success: false, error: database.error }, 503);
      if (!r2.ok) return json({ success: false, error: r2.error }, 503);
      try { return json(await scanPage(env, url, database)); }
      catch (error) {
        console.error('R2 recovery scan failed:', error);
        return json({ success: false, error: error.message || 'R2 扫描失败' }, 500);
      }
    }

    if (pathname === '/api/restore' && request.method === 'POST') {
      if (!checkSameOrigin(request, url)) return json({ success: false, error: '跨站请求已拒绝。' }, 403);
      const database = resolveDatabase(env), r2 = resolveR2(env);
      if (!database.ok) return json({ success: false, error: database.error }, 503);
      if (!r2.ok) return json({ success: false, error: r2.error }, 503);
      let body;
      try { body = await request.json(); } catch { return json({ success: false, error: '请求格式无效。' }, 400); }
      try {
        const result = await restoreKeys(env, database, body?.keys);
        return json(result, result.success ? 200 : 400);
      } catch (error) {
        console.error('R2 recovery restore failed:', error);
        return json({ success: false, error: error.message || '数据库恢复失败' }, 500);
      }
    }
    return json({ success: false, error: 'Not Found' }, 404);
  },
};

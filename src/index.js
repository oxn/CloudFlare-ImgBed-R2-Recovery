const BASE_PATH = "/";
const SESSION_COOKIE = "r2re_session";
const SESSION_TTL = 12 * 60 * 60;
const PAGE_SIZE_MAX = 500;
const RESTORE_BATCH_MAX = 100;
const INSERT_BATCH_SIZE = 50;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function createSession(secret) {
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_TTL })));
  return payload + "." + base64url(await sign(payload, secret));
}

async function hasSession(request, env) {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.length < 32) return false;
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(new RegExp("(?:^|;\\\\s*)" + SESSION_COOKIE + "=([^;]+)"));
  if (!match) return false;
  const parts = match[1].split(".");
  if (parts.length !== 2) return false;
  try {
    const expected = base64url(await sign(parts[0], secret));
    if (!safeEqual(expected, parts[1])) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
    return Number.isInteger(payload.exp) && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function cookieHeader(value, request, maxAge) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return SESSION_COOKIE + "=" + value + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + maxAge + secure;
}

function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  return Boolean(origin && origin === new URL(request.url).origin);
}

function isRecoverableKey(key) {
  return typeof key === "string" && key.length > 0
    && !key.startsWith("manage@") && !key.startsWith("chunk_") && !key.includes("\\0");
}

function resolveDatabase(env) {
  const hasD1 = Boolean(env.img_d1 && typeof env.img_d1.prepare === "function" && typeof env.img_d1.batch === "function");
  const hasKV = Boolean(env.img_url && typeof env.img_url.getWithMetadata === "function"
    && typeof env.img_url.put === "function");
  if (hasD1 && hasKV) return { ok: false, error: "同时检测到 img_d1 和 img_url。请只绑定 ImgBed 当前使用的数据库。" };
  if (!hasD1 && !hasKV) return { ok: false, error: "未检测到数据库。请绑定 D1（img_d1）或 KV（img_url）。" };
  return { ok: true, type: hasD1 ? "D1" : "KV" };
}

async function authorize(request, env) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 16) {
    return { ok: false, response: json({ success: false, error: "请设置至少 16 位的 ADMIN_PASSWORD Secret。" }, 503) };
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    return { ok: false, response: json({ success: false, error: "请设置至少 32 位的 SESSION_SECRET Secret。" }, 503) };
  }
  const database = resolveDatabase(env);
  if (!database.ok) return { ok: false, response: json({ success: false, error: database.error }, 503) };
  if (!env.img_r2 || typeof env.img_r2.list !== "function" || typeof env.img_r2.head !== "function") {
    return { ok: false, response: json({ success: false, error: "请将 ImgBed 使用的 R2 Bucket 绑定为 img_r2。" }, 503) };
  }
  if (!await hasSession(request, env)) {
    return { ok: false, response: json({ success: false, error: "管理员身份验证失败，请重新登录。" }, 401) };
  }
  return { ok: true, database };
}

async function findExistingIds(env, database, ids) {
  const existing = new Set();
  if (database.type === "D1") {
    for (let offset = 0; offset < ids.length; offset += 100) {
      const group = ids.slice(offset, offset + 100);
      if (!group.length) continue;
      const placeholders = group.map(() => "?").join(",");
      const result = await env.img_d1.prepare("SELECT id FROM files WHERE id IN (" + placeholders + ")").bind(...group).all();
      for (const row of result.results || []) existing.add(row.id);
    }
    return existing;
  }
  for (let offset = 0; offset < ids.length; offset += 50) {
    const group = ids.slice(offset, offset + 50);
    const results = await Promise.all(group.map(async key => ({ key, record: await env.img_url.getWithMetadata(key) })));
    for (const item of results) {
      if (item.record && item.record.value !== null && item.record.value !== undefined) existing.add(item.key);
    }
  }
  return existing;
}

async function scanPage(env, url, database) {
  const requestedLimit = Number(url.searchParams.get("limit")) || 200;
  const limit = Math.max(1, Math.min(PAGE_SIZE_MAX, Math.floor(requestedLimit)));
  const cursor = url.searchParams.get("cursor") || undefined;
  const prefix = url.searchParams.get("prefix") || undefined;
  const listed = await env.img_r2.list({ limit, cursor, prefix, include: ["httpMetadata", "customMetadata"] });
  const objects = (listed.objects || []).filter(object => isRecoverableKey(object.key));
  const existing = await findExistingIds(env, database, objects.map(object => object.key));
  return {
    success: true,
    databaseType: database.type,
    scanned: objects.length,
    objects: objects.map(object => ({
      key: object.key,
      size: Number(object.size) || 0,
      uploaded: object.uploaded ? new Date(object.uploaded).toISOString() : null,
      contentType: object.httpMetadata?.contentType || null,
      exists: existing.has(object.key),
    })),
    truncated: Boolean(listed.truncated),
    cursor: listed.truncated ? listed.cursor : null,
  };
}

function guessContentType(key) {
  const extension = key.split(".").pop()?.toLowerCase() || "";
  const types = {
    avif: "image/avif", bmp: "image/bmp", gif: "image/gif", heic: "image/heic",
    heif: "image/heif", jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png",
    svg: "image/svg+xml", tif: "image/tiff", tiff: "image/tiff", webp: "image/webp",
    ico: "image/x-icon", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg",
    wav: "audio/wav", pdf: "application/pdf", txt: "text/plain", json: "application/json",
    zip: "application/zip",
  };
  return types[extension] || "application/octet-stream";
}

function buildMetadata(object) {
  const key = object.key;
  const slash = key.lastIndexOf("/");
  const sizeBytes = Number(object.size) || 0;
  const uploadedAt = object.uploaded ? new Date(object.uploaded).getTime() : Date.now();
  return {
    FileName: slash >= 0 ? key.slice(slash + 1) : key,
    FileType: object.httpMetadata?.contentType || guessContentType(key),
    FileSize: (sizeBytes / 1024 / 1024).toFixed(2),
    FileSizeBytes: sizeBytes,
    ListType: "None",
    TimeStamp: Number.isFinite(uploadedAt) ? uploadedAt : Date.now(),
    Label: "None",
    Directory: slash >= 0 ? key.slice(0, slash + 1) : "",
    Channel: "CloudflareR2",
    ChannelName: "R2_env (recovered)",
    Tags: [],
    IsChunked: false,
    Recovery: { Source: "R2", RecoveredAt: Date.now(), MetadataIncomplete: true },
  };
}

async function restoreKeys(env, database, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return { success: false, error: "请提供需要恢复的 R2 文件 Key。" };
  if (keys.length > RESTORE_BATCH_MAX) return { success: false, error: "单次最多恢复 " + RESTORE_BATCH_MAX + " 个文件。" };
  const uniqueKeys = [...new Set(keys)].filter(isRecoverableKey);
  const statements = [];
  let inserted = 0;
  let alreadyPresent = 0;
  let missingInR2 = 0;

  for (const key of uniqueKeys) {
    const object = await env.img_r2.head(key);
    if (!object) { missingInR2++; continue; }
    let existing;
    if (database.type === "D1") {
      existing = await env.img_d1.prepare("SELECT id FROM files WHERE id = ?").bind(key).first();
    } else {
      existing = await env.img_url.getWithMetadata(key);
    }
    if (existing && (database.type === "D1" || (existing.value !== null && existing.value !== undefined))) {
      alreadyPresent++;
      continue;
    }
    const metadata = buildMetadata(object);
    if (database.type === "D1") {
      statements.push(env.img_d1.prepare(
        "INSERT OR IGNORE INTO files (id, value, metadata, file_name, file_type, file_size, upload_ip, upload_address, list_type, timestamp, label, directory, channel, channel_name, tg_file_id, tg_chat_id, tg_bot_token, is_chunked) VALUES (?, '', ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0)"
      ).bind(
        key, JSON.stringify(metadata), metadata.FileName, metadata.FileType, metadata.FileSize,
        metadata.ListType, metadata.TimeStamp, metadata.Label, metadata.Directory,
        metadata.Channel, metadata.ChannelName,
      ));
    } else {
      // No ExpiresAt is set, so ImgBed's KV expiry-marker mechanism is not needed.
      await env.img_url.put(key, "", { metadata });
      inserted++;
    }
  }

  if (database.type === "D1") {
    for (let offset = 0; offset < statements.length; offset += INSERT_BATCH_SIZE) {
      const results = await env.img_d1.batch(statements.slice(offset, offset + INSERT_BATCH_SIZE));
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
    note: database.type === "D1"
      ? "只新增 D1 文件记录，不覆盖已有记录，也不修改 R2 对象。"
      : "通过 KV put 写入原版兼容的空 value + metadata 格式。KV 不支持原子性的仅当不存在时写入，请避免恢复期间并发上传相同 Key。",
  };
}

const LOGIN_PAGE = String.raw\`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>R2 Recovery 登录</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#f3f5f9;color:#202633;font:16px system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(100%,420px);padding:32px;background:#fff;border:1px solid #e1e6ef;border-radius:16px;box-shadow:0 16px 48px #1c2b4618}
h1{font-size:23px;margin:0 0 8px}p{color:#647084;line-height:1.6}input,button{width:100%;padding:12px;border-radius:9px;font:inherit}input{border:1px solid #cbd2df;margin:12px 0}button{border:0;background:#2563eb;color:#fff;font-weight:700;cursor:pointer}#status{min-height:24px;color:#b45309}
</style></head><body><main><h1>R2 文件记录恢复</h1><p>请输入独立恢复工具的管理员密码。该密码通过 Cloudflare Secret 配置，不使用 ImgBed 后台登录凭据。</p>
<form id="login"><input id="password" type="password" autocomplete="current-password" placeholder="管理员密码" required><button>登录</button></form><p id="status"></p></main>
<script>
document.getElementById("login").addEventListener("submit",async e=>{e.preventDefault();const status=document.getElementById("status");status.textContent="正在验证……";try{const r=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:document.getElementById("password").value})});const d=await r.json();if(!r.ok)throw new Error(d.error||"登录失败");location.reload()}catch(err){status.textContent=err.message}});
</script></body></html>\`;

const APP_PAGE = String.raw\`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>R2 文件记录恢复</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}body{max-width:1100px;margin:32px auto;padding:0 18px;line-height:1.6}
h1{font-size:24px;margin-bottom:8px}.muted{opacity:.72}.toolbar{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
button{border:0;border-radius:8px;padding:10px 16px;font-weight:600;cursor:pointer}button:disabled{opacity:.5;cursor:wait}
input{padding:9px;border:1px solid #8888;border-radius:8px;min-width:220px}.panel{padding:14px;border:1px solid #8885;border-radius:10px;margin:14px 0}
.stats{display:flex;gap:20px;flex-wrap:wrap}.stat strong{font-size:22px;display:block}table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:9px;border-bottom:1px solid #8884}td.key{overflow-wrap:anywhere;max-width:560px}.status{margin:12px 0;white-space:pre-wrap}
.warning{border-left:4px solid #d99a25;padding:10px 14px;background:#d99a2518}.small{font-size:12px;opacity:.72}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
</style></head><body>
<div class="top"><div><h1>R2 文件记录恢复</h1><p class="muted">独立工具：扫描 R2，并补齐 ImgBed D1 / KV 中缺失的文件记录。</p></div><button id="logout">退出登录</button></div>
<div class="panel warning"><strong>重要：</strong>恢复前请备份数据库。R2 无法还原原始 IP、地理位置、标签、审核状态、图片尺寸或历史有效期。恢复记录会标记为 metadata 不完整。请确认对象不包含已过期文件。</div>
<div class="toolbar"><label>Key 前缀（可留空）<input id="prefix" placeholder="例如：2026/"></label><button id="scan">扫描 R2</button><button id="restore" disabled>恢复缺失记录</button></div>
<div class="panel"><div class="stats"><div class="stat"><strong id="databaseType">-</strong><span>当前数据库</span></div><div class="stat"><strong id="scanned">0</strong><span>已扫描对象</span></div><div class="stat"><strong id="missing">0</strong><span>数据库缺失记录</span></div><div class="stat"><strong id="present">0</strong><span>数据库已有记录</span></div></div><div id="status" class="status muted">等待扫描。</div></div>
<div class="panel"><table><thead><tr><th>R2 对象 Key</th><th>大小</th><th>上传时间</th><th>数据库状态</th></tr></thead><tbody id="rows"><tr><td colspan="4" class="muted">尚无扫描结果</td></tr></tbody></table><p class="small">列表仅展示缺失记录中的前 300 条；恢复会处理本次扫描发现的全部缺失记录。</p></div>
<script>
const state={missing:[],scanned:0,present:0,databaseType:"-",busy:false};const el=id=>document.getElementById(id);
function status(text){el("status").textContent=text}function esc(v){return String(v).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function size(n){if(n<1024)return n+" B";if(n<1048576)return(n/1024).toFixed(1)+" KB";return(n/1048576).toFixed(2)+" MB"}
function render(){el("databaseType").textContent=state.databaseType;el("scanned").textContent=state.scanned.toLocaleString();el("missing").textContent=state.missing.length.toLocaleString();el("present").textContent=state.present.toLocaleString();el("restore").disabled=state.busy||!state.missing.length;const rows=state.missing.slice(0,300);el("rows").innerHTML=rows.length?rows.map(o=>'<tr><td class="key">'+esc(o.key)+'</td><td>'+size(o.size)+'</td><td>'+esc(o.uploaded||"未知")+'</td><td>缺失</td></tr>').join(""):'<tr><td colspan="4" class="muted">没有发现缺失记录</td></tr>'}
async function api(path,body){const r=await fetch(path,{method:body?"POST":"GET",headers:body?{"Content-Type":"application/json"}:{},body:body?JSON.stringify(body):undefined,credentials:"same-origin"});const d=await r.json().catch(()=>({error:"服务器返回无法解析的响应"}));if(!r.ok)throw new Error(d.error||("HTTP "+r.status));return d}
el("logout").addEventListener("click",async()=>{await api("/api/logout",{});location.reload()});
el("scan").addEventListener("click",async()=>{if(state.busy)return;state.busy=true;state.missing=[];state.scanned=0;state.present=0;render();el("scan").disabled=true;status("正在扫描 R2，请不要关闭页面……");try{let cursor=null,page=0;do{const p=new URLSearchParams({limit:"500"});const prefix=el("prefix").value.trim();if(prefix)p.set("prefix",prefix);if(cursor)p.set("cursor",cursor);const d=await api("/api/scan?"+p);page++;state.databaseType=d.databaseType||state.databaseType;state.scanned+=d.scanned;for(const o of d.objects){if(o.exists)state.present++;else state.missing.push(o)}cursor=d.cursor||null;render();status("已完成 "+page+" 页，扫描 "+state.scanned+" 个对象，发现 "+state.missing.length+" 条缺失记录……")}while(cursor);status("扫描完成。数据库："+state.databaseType+"；扫描 "+state.scanned+" 个对象；已有 "+state.present+" 条；待恢复 "+state.missing.length+" 条。")}catch(e){status("扫描失败："+e.message)}finally{state.busy=false;el("scan").disabled=false;render()}});
el("restore").addEventListener("click",async()=>{if(state.busy||!state.missing.length)return;const keys=state.missing.map(o=>o.key);if(!confirm("将为 "+keys.length+" 个 R2 对象补录数据库记录。已有记录不会覆盖，是否继续？"))return;state.busy=true;render();el("scan").disabled=true;let inserted=0,already=0,missing=0;try{for(let i=0;i<keys.length;i+=100){const d=await api("/api/restore",{keys:keys.slice(i,i+100)});inserted+=d.inserted;already+=d.alreadyPresent;missing+=d.missingInR2;status("恢复进度 "+Math.min(i+100,keys.length)+" / "+keys.length+"；新增 "+inserted+" 条……")}state.missing=[];state.present+=inserted+already;render();status("恢复完成：新增 "+inserted+" 条；执行时已存在 "+already+" 条；R2 对象已不存在 "+missing+" 个。请回到 ImgBed 后台手动重新索引。")}catch(e){status("恢复中断："+e.message+"。请重新扫描后再次恢复；已写入记录不会被覆盖。")}finally{state.busy=false;el("scan").disabled=false;render()}});
</script></body></html>\`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\\/$/, "") || "/";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, POST, OPTIONS" } });

    if (path === "/api/login" && request.method === "POST") {
      if (!checkOrigin(request)) return json({ success: false, error: "无效的请求来源。" }, 403);
      if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || env.ADMIN_PASSWORD.length < 16 || env.SESSION_SECRET.length < 32) {
        return json({ success: false, error: "管理员 Secret 未正确配置。" }, 503);
      }
      let body;
      try { body = await request.json(); } catch { return json({ success: false, error: "请求格式错误。" }, 400); }
      if (!safeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) {
        return json({ success: false, error: "管理员密码错误。" }, 401);
      }
      const token = await createSession(env.SESSION_SECRET);
      return json({ success: true }, 200, { "Set-Cookie": cookieHeader(token, request, SESSION_TTL) });
    }

    if (path === "/api/logout" && request.method === "POST") {
      if (!checkOrigin(request)) return json({ success: false, error: "无效的请求来源。" }, 403);
      return json({ success: true }, 200, { "Set-Cookie": cookieHeader("", request, 0) });
    }

    if (path === "/" && request.method === "GET") {
      const loggedIn = await hasSession(request, env);
      return new Response(loggedIn ? APP_PAGE : LOGIN_PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          "Referrer-Policy": "same-origin",
        },
      });
    }

    if (path.startsWith("/api/")) {
      const auth = await authorize(request, env);
      if (!auth.ok) return auth.response;
      if (path === "/api/scan" && request.method === "GET") {
        try { return json(await scanPage(env, url, auth.database)); }
        catch (error) { return json({ success: false, error: error.message || "扫描失败。" }, 500); }
      }
      if (path === "/api/restore" && request.method === "POST") {
        if (!checkOrigin(request)) return json({ success: false, error: "无效的请求来源。" }, 403);
        let body;
        try { body = await request.json(); } catch { return json({ success: false, error: "请求格式错误。" }, 400); }
        try {
          const result = await restoreKeys(env, auth.database, body.keys);
          return json(result, result.success ? 200 : 400);
        } catch (error) { return json({ success: false, error: error.message || "恢复失败。" }, 500); }
      }
      return json({ success: false, error: "API 路径不存在。" }, 404);
    }
    return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  },
};

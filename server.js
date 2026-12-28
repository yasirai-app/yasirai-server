// YasirAI Phase-1 backend — zero dependencies, Node >= 18 (global fetch).
// Binds 127.0.0.1 by default. All /api routes except /api/health need a bearer token.
// API keys live only in data/db.json (chmod 600) and are masked in every response.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = process.env.YASIRAI_DATA_DIR ? path.resolve(process.env.YASIRAI_DATA_DIR) : path.join(ROOT, 'data');
const APP_DIR = path.join(ROOT, 'app');
const WORKSPACE = process.env.YASIRAI_WORKSPACE_DIR ? path.resolve(process.env.YASIRAI_WORKSPACE_DIR) : path.join(ROOT, 'workspace');
const UPLOAD_DIR = path.join(WORKSPACE, 'uploads');
const VIDEO_DIR = path.join(WORKSPACE, 'videos');
const MAX_UPLOAD = parseInt(process.env.YASIRAI_MAX_UPLOAD_BYTES || String(50*1024*1024), 10);
const DB_FILE = path.join(DATA, 'db.json');
const TOKEN_FILE = path.join(DATA, 'token.txt');
// Render/cloud: PORT env set hota hai, tab 0.0.0.0 par bind karo. Local par 127.0.0.1 safe hai.
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const PORT = parseInt(process.env.PORT || '8787', 10);
const HOME = require('os').homedir();
const CLI_DIRS = [
  path.join(HOME, 'workspace/tools/npm-global/bin'),
  path.join(HOME, '.local/bin'),
  ...(process.env.PATH || '').split(':'),
];

const PRESETS = [
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', kind: 'openai' },
  { id: 'opencode-zen', name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1', kind: 'openai' },
  { id: 'anthropic', name: 'Anthropic (Claude API)', baseUrl: 'https://api.anthropic.com/v1', kind: 'anthropic' },
  { id: 'gemini', name: 'Google Gemini (OpenAI-compatible)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', kind: 'openai' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', kind: 'openai' },
  { id: 'custom', name: 'Custom (koi bhi OpenAI-compatible API)', baseUrl: '', kind: 'openai' },
];

function ensureDirs() {
  for (const d of [DATA, WORKSPACE, UPLOAD_DIR, VIDEO_DIR, path.join(DATA, 'skills')]) fs.mkdirSync(d, { recursive: true });
}
function loadDb() {
  ensureDirs();
  if (!fs.existsSync(DB_FILE)) {
    const db = { providers: [], agents: [], plugins: [], videoJobs: [], terminalJobs: [], uploads: [] };
    saveDb(db); return db;
  }
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { providers: [], agents: [], plugins: [], videoJobs: [], terminalJobs: [], uploads: [] }; }
}
function saveDb(db) {
  ensureDirs();
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), { mode: 0o600 });
  try { fs.chmodSync(DB_FILE, 0o600); } catch {}
}
function getToken() {
  ensureDirs();
  if (process.env.APP_TOKEN) return process.env.APP_TOKEN;
  if (process.env.YASIRAI_TOKEN) return process.env.YASIRAI_TOKEN;
  if (fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch {}
  return t;
}
const TOKEN = getToken();
let db = loadDb();
const uid = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();
const mask = (k) => (k ? k.slice(0, 3) + '…' + k.slice(-4) : '');
function publicProvider(p) {
  const { apiKey, ...rest } = p;
  return { ...rest, apiKeyMasked: mask(apiKey), hasKey: !!apiKey };
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' });
  res.end(body);
}
function sendErr(res, code, ur, en, extra = {}) {
  return send(res, code, { error: ur, errorUr: ur, errorEn: en, ...extra });
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function authed(req) {
  const h = req.headers.authorization || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!given || given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}
function findCli(name) {
  for (const d of CLI_DIRS) {
    const p = path.join(d, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}
function cliVersion(name) {
  return new Promise((resolve) => {
    const p = findCli(name);
    if (!p) return resolve({ name, installed: false, path: null, version: null });
    execFile(p, ['--version'], { timeout: 15000 }, (err, stdout, stderr) => {
      const v = String(stdout || stderr || '').trim().split('\n')[0] || null;
      resolve({ name, installed: true, path: p, version: err && !v ? null : v });
    });
  });
}
async function providerFetch(p, suffix, opts = {}) {
  const base = String(p.baseUrl || '').replace(/\/+$/, '');
  const url = base + suffix;
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (p.kind === 'anthropic') { headers['x-api-key'] = p.apiKey; headers['anthropic-version'] = '2023-06-01'; }
  else if (p.apiKey) headers.Authorization = 'Bearer ' + p.apiKey;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeoutMs || 120000);
  try {
    const r = await fetch(url, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctrl.signal });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, ok: r.ok, json, text: json ? undefined : text.slice(0, 2000) };
  } finally { clearTimeout(t); }
}
async function chatWithProvider(p, model, messages, extra = {}) {
  if (p.kind === 'anthropic') {
    const system = messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : '').join('\n');
    const msgs = toAnthropicMessages(messages);
    const r = await providerFetch(p, '/messages', { method: 'POST', body: { model, max_tokens: extra.max_tokens || 4096, system: system || undefined, messages: msgs } });
    if (!r.ok) return r;
    const text = (r.json.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    return { status: 200, ok: true, json: { id: r.json.id, model: r.json.model, choices: [{ message: { role: 'assistant', content: text } }], usage: r.json.usage } };
  }
  return providerFetch(p, '/chat/completions', { method: 'POST', body: { model, messages, temperature: extra.temperature, max_tokens: extra.max_tokens } });
}
const TEXT_EXTS = new Set(['.txt','.md','.csv','.json','.js','.ts','.py','.html','.css','.xml','.log','.yml','.yaml']);
function uploadKind(mime, ext) {
  if ((mime||'').startsWith('image/')) return 'image';
  if ((mime||'').startsWith('video/')) return 'video';
  if ((mime||'').startsWith('text/') || TEXT_EXTS.has(ext)) return 'text';
  return 'file';
}
function publicUpload(u) { const { storedName, ...rest } = u; return { ...rest, url: '/api/uploads/' + u.id }; }
function attachmentParts(ids) {
  const parts = [], notes = [];
  for (const id of (Array.isArray(ids) ? ids.slice(0, 10) : [])) {
    const u = (db.uploads || []).find(x => x.id === id);
    if (!u) { notes.push('[Attachment ' + id + ' server par nahi mili / not found on server]'); continue; }
    const fp = path.join(UPLOAD_DIR, u.storedName);
    if (!fs.existsSync(fp)) { notes.push('[Attachment "' + u.name + '" file server par nahi mili / file missing on server]'); continue; }
    if (u.kind === 'image' && u.size <= 10*1024*1024) {
      const b64 = fs.readFileSync(fp).toString('base64');
      parts.push({ type: 'image_url', image_url: { url: 'data:' + (u.mime || 'image/png') + ';base64,' + b64 } });
      notes.push('[Tasveer / image attached: ' + u.name + ']');
    } else if (u.kind === 'text') {
      const text = fs.readFileSync(fp, 'utf8').slice(0, 20000);
      notes.push('[File "' + u.name + '" ka text / file text:\n' + text + '\n]');
    } else if (u.kind === 'video') {
      notes.push('[Video attached: "' + u.name + '" (' + Math.round(u.size/1024) + ' KB) server par save hai. Provider ko video direct nahi bheja gaya, is liye video ke andar ka content tum ne nahi dekha — user ko ye saaf batao. / Video saved on server; it was NOT sent to the provider, so you have not seen its content — tell the user clearly.]');
    } else {
      notes.push('[File attached: "' + u.name + '" (' + Math.round(u.size/1024) + ' KB, ' + (u.mime||'unknown') + ') server par save hai; provider ko direct nahi bheji gayi. / File saved on server; not sent directly to the provider.]');
    }
  }
  return { parts, notes };
}
function withAttachments(messages, ids) {
  if (!Array.isArray(ids) || !ids.length) return messages;
  const { parts, notes } = attachmentParts(ids);
  const msgs = messages.map(m => ({ ...m }));
  let idx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { idx = i; break; }
  if (idx < 0) { msgs.push({ role: 'user', content: '' }); idx = msgs.length - 1; }
  const orig = typeof msgs[idx].content === 'string' ? msgs[idx].content : '';
  const text = [orig, ...notes].filter(Boolean).join('\n\n');
  msgs[idx] = { role: 'user', content: parts.length ? [{ type: 'text', text }, ...parts] : text };
  return msgs;
}
function toAnthropicMessages(messages) {
  return messages.filter(m => m.role !== 'system').map(m => {
    if (typeof m.content === 'string') return { role: m.role, content: m.content };
    const blocks = (Array.isArray(m.content) ? m.content : []).map(part => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'image_url') {
        const match = /^data:([^;]+);base64,(.*)$/s.exec(part.image_url?.url || '');
        if (match) return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
      }
      return { type: 'text', text: '[attachment]' };
    });
    return { role: m.role, content: blocks.length ? blocks : '' };
  });
}
function wrapCaption(text, width = 26, maxLines = 6) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = []; let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width && line) { lines.push(line); line = w; }
    else line = (line + ' ' + w).trim();
    if (lines.length >= maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines.join('\n') || 'YasirAI';
}
function renderLocalVideo({ caption, imagePath, audioPath, durationSec, outPath }) {
  // Local CPU render with ffmpeg — no GPU, no Muse limit, no API key.
  ensureDirs();
  const dur = Math.min(Math.max(parseInt(durationSec || '6', 10) || 6, 3), 60);
  const capFile = outPath + '.caption.txt';
  fs.writeFileSync(capFile, wrapCaption(caption));
  const font = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
  const draw = "drawtext=fontfile='" + font + "':textfile='" + capFile + "':fontsize=46:fontcolor=white:line_spacing=14:box=1:boxcolor=black@0.55:boxborderw=26:x=(w-text_w)/2:y=h-text_h-100";
  const args = ['-y'];
  let filter;
  if (imagePath) {
    args.push('-i', imagePath);
    filter = "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,zoompan=z='min(zoom+0.0012,1.18)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=" + (dur * 25) + ":s=720x1280:fps=25," + draw + ",fade=t=in:st=0:d=0.6,fade=t=out:st=" + Math.max(dur - 0.6, 0) + ":d=0.6,format=yuv420p";
  } else {
    args.push('-f', 'lavfi', '-i', 'color=c=0x241259:s=720x1280:r=25:d=' + dur);
    filter = draw.replace('y=h-text_h-100', 'y=(h-text_h)/2') + ",fade=t=in:st=0:d=0.6,fade=t=out:st=" + Math.max(dur - 0.6, 0) + ":d=0.6,format=yuv420p";
  }
  if (audioPath) args.push('-stream_loop', '-1', '-i', audioPath);
  else args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  args.push('-filter_complex', '[0:v]' + filter + '[v]', '-map', '[v]', '-map', '1:a',
    '-t', String(dur), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outPath);
  return new Promise((resolve) => {
    execFile('ffmpeg', args, { timeout: 180000 }, (err, stdout, stderr) => {
      try { fs.unlinkSync(capFile); } catch {}
      resolve({ ok: !err && fs.existsSync(outPath) && fs.statSync(outPath).size > 10000, error: err ? String(stderr || err.message).slice(-800) : null });
    });
  });
}
function listSkills() {
  const dir = path.join(DATA, 'skills');
  ensureDirs();
  return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => {
    const f = path.join(dir, d.name, 'SKILL.md');
    const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    const desc = (text.match(/^description:\s*(.+)$/m) || [])[1] || '';
    return { id: d.name, name: d.name, description: desc, content: text };
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // Static frontend (browser use; APK embeds the same files)
    if (!pathname.startsWith('/api/')) {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      const fp = path.join(APP_DIR, file);
      if (!fp.startsWith(APP_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) return sendErr(res, 404, 'Nahi mila', 'Not found');
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
      res.writeHead(200, { 'Content-Type': (types[path.extname(fp)] || 'text/plain') + '; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      return res.end(fs.readFileSync(fp));
    }
    if (pathname === '/api/health' || pathname === '/api/version') {
      let fv = '0.1.0';
      try { fv = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'version.json'), 'utf8')).version || fv; } catch {}
      return send(res, 200, { ok: true, app: 'YasirAI', version: '0.1.0', frontendVersion: fv, time: now() });
    }
    if (!authed(req)) return sendErr(res, 401, 'Ijazaat nahi — sahi server token bhejo', 'Unauthorized — send the correct server token');

    const parts = pathname.split('/').filter(Boolean); // ['api', ...]
    const body = (['POST', 'PUT', 'PATCH'].includes(req.method) && !(pathname === '/api/uploads' && req.method === 'POST')) ? await readBody(req) : {};

    if (pathname === '/api/status' && req.method === 'GET') {
      const clis = await Promise.all(['opencode', 'claude', 'agy', 'codex'].map(cliVersion));
      return send(res, 200, {
        ok: true, app: 'YasirAI', version: '0.1.0', node: process.version,
        host: HOST, port: PORT, workspace: WORKSPACE, clis,
        counts: { providers: db.providers.length, agents: db.agents.length, plugins: db.plugins.length, skills: listSkills().length },
        presets: PRESETS,
      });
    }

    // ---- Uploads (files / pictures / videos) ----
    if (parts[1] === 'uploads') {
      if (!Array.isArray(db.uploads)) db.uploads = [];
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, { uploads: db.uploads.map(publicUpload) });
      if (req.method === 'POST' && parts.length === 2) {
        let rawName = 'file';
        try { rawName = decodeURIComponent(req.headers['x-file-name'] || 'file'); } catch {}
        const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'file';
        const ext = path.extname(safeName).toLowerCase().slice(0, 12);
        const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
        const id = uid();
        const storedName = id + ext;
        ensureDirs();
        const fp = path.join(UPLOAD_DIR, storedName);
        const out = fs.createWriteStream(fp);
        let size = 0, tooBig = false;
        await new Promise((resolve) => {
          req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { tooBig = true; } else out.write(c); });
          req.on('end', () => { out.end(resolve); });
          req.on('error', resolve); req.on('close', resolve);
        });
        if (tooBig) { try { fs.unlinkSync(fp); } catch {} return sendErr(res, 413, 'File bohat bari hai — zyada se zyada ' + Math.round(MAX_UPLOAD/1024/1024) + ' MB bhej sakte ho', 'File is too large — maximum ' + Math.round(MAX_UPLOAD/1024/1024) + ' MB'); }
        if (!size) { try { fs.unlinkSync(fp); } catch {} return sendErr(res, 400, 'Khali file nahi bhej sakte', 'Cannot upload an empty file'); }
        const u = { id, name: safeName, storedName, mime, size, kind: uploadKind(mime, ext), createdAt: now() };
        db.uploads.unshift(u); saveDb(db);
        return send(res, 201, { upload: publicUpload(u) });
      }
      const u = db.uploads.find(x => x.id === parts[2]);
      if (!u) return sendErr(res, 404, 'File nahi mili', 'File not found');
      if (req.method === 'GET' && parts.length === 3) {
        const fp = path.join(UPLOAD_DIR, u.storedName);
        if (!fs.existsSync(fp)) return sendErr(res, 404, 'File server par nahi mili', 'File missing on server');
        res.writeHead(200, { 'Content-Type': u.mime || 'application/octet-stream', 'Content-Length': fs.statSync(fp).size, 'Content-Disposition': 'inline; filename="' + u.name.replace(/"/g, '') + '"', 'Access-Control-Allow-Origin': '*' });
        return fs.createReadStream(fp).pipe(res);
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        try { fs.unlinkSync(path.join(UPLOAD_DIR, u.storedName)); } catch {}
        db.uploads = db.uploads.filter(x => x.id !== u.id); saveDb(db);
        return send(res, 200, { deleted: u.id });
      }
    }

    // ---- Providers ----
    if (parts[1] === 'providers') {
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, { providers: db.providers.map(publicProvider), presets: PRESETS });
      if (req.method === 'POST' && parts.length === 2) {
        if (!body.name || !body.baseUrl) return sendErr(res, 400, 'Naam aur Base URL lazmi hain', 'Name and Base URL are required');
        const p = { id: uid(), name: body.name, baseUrl: body.baseUrl, apiKey: body.apiKey || '', kind: body.kind || 'openai', preset: body.preset || 'custom', videoEndpoint: body.videoEndpoint || '', defaultModel: body.defaultModel || '', createdAt: now() };
        db.providers.push(p); saveDb(db);
        return send(res, 201, { provider: publicProvider(p) });
      }
      const p = db.providers.find(x => x.id === parts[2]);
      if (!p) return sendErr(res, 404, 'Provider nahi mila', 'Provider not found');
      if (req.method === 'PUT' && parts.length === 3) {
        for (const k of ['name', 'baseUrl', 'kind', 'preset', 'videoEndpoint', 'defaultModel']) if (body[k] !== undefined) p[k] = body[k];
        if (body.apiKey) p.apiKey = body.apiKey;
        saveDb(db); return send(res, 200, { provider: publicProvider(p) });
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        db.providers = db.providers.filter(x => x.id !== p.id); saveDb(db);
        return send(res, 200, { deleted: p.id });
      }
      if (req.method === 'POST' && parts[3] === 'models') {
        try {
          const r = await providerFetch(p, '/models', { timeoutMs: 30000 });
          if (!r.ok) return sendErr(res, 502, 'Models nahi aaye (provider ne ' + r.status + ' diya)', 'Models could not be fetched (provider returned ' + r.status + ')', { detail: r.json || r.text });
          const models = (r.json.data || r.json.models || []).map(m => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
          return send(res, 200, { providerId: p.id, models });
        } catch (e) { return sendErr(res, 502, 'Provider tak pohanch nahi hua: ' + e.message, 'Could not reach the provider: ' + e.message); }
      }
    }

    // ---- Chat ----
    if (pathname === '/api/chat' && req.method === 'POST') {
      const p = db.providers.find(x => x.id === body.providerId) || db.providers[0];
      if (!p) return sendErr(res, 400, 'Pehle Providers tab mein apni API key add karo, phir chat chalegi.', 'Add your API key in the Providers tab first, then chat will work.');
      const model = body.model || p.defaultModel;
      if (!model) return sendErr(res, 400, 'Model select karo (Providers se models fetch karke).', 'Select a model (fetch models from Providers).');
      if ((!Array.isArray(body.messages) || !body.messages.length) && !(Array.isArray(body.attachmentIds) && body.attachmentIds.length)) return sendErr(res, 400, 'Message ya attachment lazmi hai', 'A message or attachment is required');
      try {
        const r = await chatWithProvider(p, model, withAttachments(Array.isArray(body.messages) ? body.messages : [], body.attachmentIds), body);
        if (!r.ok) return sendErr(res, 502, 'Provider error ' + r.status, 'Provider error ' + r.status, { detail: r.json || r.text });
        return send(res, 200, { providerId: p.id, model, reply: r.json.choices?.[0]?.message?.content ?? '', usage: r.json.usage || null, raw: r.json });
      } catch (e) { return sendErr(res, 502, 'Chat fail ho gayi: ' + e.message, 'Chat failed: ' + e.message); }
    }

    // ---- Agents ----
    if (parts[1] === 'agents') {
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, { agents: db.agents });
      if (req.method === 'POST' && parts.length === 2) {
        if (!body.name || !body.spec) return sendErr(res, 400, 'Agent ka naam aur kaam/spec lazmi hai', 'Agent name and job/spec are required');
        const a = { id: uid(), name: body.name, spec: body.spec, providerId: body.providerId || '', model: body.model || '', tools: body.tools || [], connectors: body.connectors || [], schedule: body.schedule || '', humanApproval: !!body.humanApproval, createdAt: now() };
        db.agents.push(a); saveDb(db); return send(res, 201, { agent: a });
      }
      const a = db.agents.find(x => x.id === parts[2]);
      if (!a) return sendErr(res, 404, 'Agent nahi mila', 'Agent not found');
      if (req.method === 'PUT' && parts.length === 3) { Object.assign(a, body, { id: a.id }); saveDb(db); return send(res, 200, { agent: a }); }
      if (req.method === 'DELETE' && parts.length === 3) { db.agents = db.agents.filter(x => x.id !== a.id); saveDb(db); return send(res, 200, { deleted: a.id }); }
      if (req.method === 'POST' && parts[3] === 'run') {
        if (a.humanApproval && !body.approved) return send(res, 200, { status: 'pending_approval', message: 'Ye agent human approval mangta hai. Approve karke dobara run karo.', messageEn: 'This agent needs human approval. Approve and run again.' });
        const p = db.providers.find(x => x.id === (a.providerId || body.providerId)) || db.providers[0];
        if (!p) return sendErr(res, 400, 'Pehle provider/API key add karo.', 'Add a provider/API key first.');
        const model = a.model || body.model || p.defaultModel;
        if (!model) return sendErr(res, 400, 'Agent ke liye model select karo.', 'Select a model for the agent.');
        const messages = [{ role: 'system', content: 'Tum "' + a.name + '" naam ke agent ho. Tumhara kaam: ' + a.spec }, { role: 'user', content: body.input || 'Apna kaam shuru karo aur result do.' }];
        try {
          const r = await chatWithProvider(p, model, messages, {});
          if (!r.ok) return sendErr(res, 502, 'Provider error ' + r.status, 'Provider error ' + r.status, { detail: r.json || r.text });
          return send(res, 200, { status: 'done', agentId: a.id, reply: r.json.choices?.[0]?.message?.content ?? '', usage: r.json.usage || null });
        } catch (e) { return sendErr(res, 502, 'Agent run fail ho gaya: ' + e.message, 'Agent run failed: ' + e.message); }
      }
    }

    // ---- Skills ----
    if (parts[1] === 'skills') {
      if (req.method === 'GET') return send(res, 200, { skills: listSkills() });
      if (req.method === 'POST') {
        const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
        if (!name || !body.content) return sendErr(res, 400, 'Skill ka naam aur SKILL.md content lazmi hai', 'Skill name and SKILL.md content are required');
        const dir = path.join(DATA, 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), body.content);
        return send(res, 201, { skill: { id: name, name } });
      }
      if (req.method === 'DELETE' && parts[2]) {
        const dir = path.join(DATA, 'skills', path.basename(parts[2]));
        fs.rmSync(dir, { recursive: true, force: true });
        return send(res, 200, { deleted: parts[2] });
      }
    }

    // ---- Plugins ----
    if (parts[1] === 'plugins') {
      if (req.method === 'GET') return send(res, 200, { plugins: db.plugins });
      if (req.method === 'POST' && parts.length === 2) {
        const m = body.manifest || body;
        if (!m.name) return sendErr(res, 400, 'Plugin manifest mein naam lazmi hai', 'Plugin manifest must include a name');
        const pl = { id: uid(), name: m.name, version: m.version || '0.1.0', description: m.description || '', type: m.type || 'tool', entry: m.entry || '', permissions: m.permissions || [], enabled: m.enabled !== false, manifest: m, createdAt: now() };
        db.plugins.push(pl); saveDb(db); return send(res, 201, { plugin: pl });
      }
      const pl = db.plugins.find(x => x.id === parts[2]);
      if (!pl) return sendErr(res, 404, 'Plugin nahi mila', 'Plugin not found');
      if (req.method === 'PATCH') { if (body.enabled !== undefined) pl.enabled = !!body.enabled; saveDb(db); return send(res, 200, { plugin: pl }); }
      if (req.method === 'DELETE') { db.plugins = db.plugins.filter(x => x.id !== pl.id); saveDb(db); return send(res, 200, { deleted: pl.id }); }
    }

    // ---- Video jobs ----
    if (parts[1] === 'video') {
      if (req.method === 'GET' && parts[2] === 'jobs' && parts[4] === 'download') {
        const job = db.videoJobs.find(j => j.id === parts[3]);
        if (!job || !job.file) return sendErr(res, 404, 'Video nahi mili', 'Video not found');
        const fp = path.join(VIDEO_DIR, path.basename(job.file));
        if (!fs.existsSync(fp)) return sendErr(res, 404, 'Video file server par nahi mili', 'Video file missing on server');
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(fp).size, 'Content-Disposition': 'inline; filename="' + path.basename(job.file) + '"', 'Access-Control-Allow-Origin': '*' });
        return fs.createReadStream(fp).pipe(res);
      }
      if (req.method === 'POST' && parts[2] === 'local') {
        const caption = String(body.caption || body.prompt || '').trim();
        if (!caption) return sendErr(res, 400, 'Video par likhne ke liye caption likho', 'Write a caption for the video');
        if (!Array.isArray(db.uploads)) db.uploads = [];
        const img = body.attachmentId ? db.uploads.find(u => u.id === body.attachmentId && u.kind === 'image') : null;
        if (body.attachmentId && !img) return sendErr(res, 400, 'Tasveer nahi mili — pehle tasveer upload karo', 'Picture not found — upload a picture first');
        const aud = body.audioAttachmentId ? db.uploads.find(u => u.id === body.audioAttachmentId) : null;
        const job = { id: uid(), mode: 'local', prompt: caption, caption, status: 'rendering', createdAt: now(), result: null, file: null };
        const fileName = 'yasirai-' + job.id + '.mp4';
        const outPath = path.join(VIDEO_DIR, fileName);
        const r = await renderLocalVideo({
          caption,
          imagePath: img ? path.join(UPLOAD_DIR, img.storedName) : null,
          audioPath: aud ? path.join(UPLOAD_DIR, aud.storedName) : null,
          durationSec: body.durationSec, outPath,
        });
        job.status = r.ok ? 'done' : 'failed';
        job.file = r.ok ? fileName : null;
        job.downloadUrl = r.ok ? '/api/video/jobs/' + job.id + '/download' : null;
        job.result = r.ok ? { size: fs.statSync(outPath).size, note: 'Local CPU render (ffmpeg) — Muse limit use nahi hui / Local CPU render — no Muse limit used' } : { error: r.error };
        db.videoJobs.unshift(job); saveDb(db);
        if (!r.ok) return sendErr(res, 502, 'Local video render fail ho gaya', 'Local video render failed', { job });
        return send(res, 201, { job });
      }
      if (req.method === 'GET') return send(res, 200, { jobs: db.videoJobs });
      if (req.method === 'POST' && parts[2] === 'jobs') {
        if (!body.prompt) return sendErr(res, 400, 'Video ke liye prompt likho', 'Write a prompt for the video');
        const p = db.providers.find(x => x.id === body.providerId) || db.providers.find(x => x.videoEndpoint);
        const endpoint = body.endpoint || (p && p.videoEndpoint);
        if (!endpoint) return sendErr(res, 400, 'Video provider abhi set nahi hai. Providers tab mein video endpoint add karo, phir video job chalega. Google Flow wala hissa agle phase mein aayega.', 'No video provider is set yet. Add a video endpoint in the Providers tab, then video jobs will run. Google Flow comes in a later phase.');
        const job = { id: uid(), mode: 'provider', prompt: body.prompt, model: body.model || '', status: 'submitted', createdAt: now(), result: null };
        try {
          const r = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(p && p.apiKey ? { Authorization: 'Bearer ' + p.apiKey } : {}) }, body: JSON.stringify({ prompt: body.prompt, model: body.model || undefined }) });
          const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
          job.status = r.ok ? 'accepted' : 'failed';
          job.result = json || text.slice(0, 2000);
        } catch (e) { job.status = 'failed'; job.result = { error: e.message }; }
        db.videoJobs.unshift(job); saveDb(db);
        return send(res, job.status === 'failed' ? 502 : 201, { job });
      }
    }

    // ---- Terminal (Linux execution layer, replaces Termux) ----
    if (pathname === '/api/terminal/run' && req.method === 'POST') {
      if (!body.command) return sendErr(res, 400, 'Command lazmi hai', 'A command is required');
      const timeoutMs = Math.min(Math.max(parseInt(body.timeoutMs || '30000', 10), 1000), 120000);
      const env = { ...process.env, PATH: [path.join(HOME, 'workspace/tools/npm-global/bin'), path.join(HOME, '.local/bin'), process.env.PATH || ''].join(':') };
      const started = Date.now();
      const result = await new Promise((resolve) => {
        const child = spawn('/bin/bash', ['-lc', String(body.command)], { cwd: WORKSPACE, env, timeout: timeoutMs });
        let out = '', err = '';
        child.stdout.on('data', d => { if (out.length < 200000) out += d; });
        child.stderr.on('data', d => { if (err.length < 200000) err += d; });
        child.on('error', e => resolve({ exitCode: -1, stdout: out, stderr: err + e.message }));
        child.on('close', code => resolve({ exitCode: code, stdout: out, stderr: err }));
      });
      const job = { id: uid(), command: String(body.command), exitCode: result.exitCode, ms: Date.now() - started, createdAt: now() };
      db.terminalJobs.unshift(job); db.terminalJobs = db.terminalJobs.slice(0, 50); saveDb(db);
      return send(res, 200, { ...job, stdout: result.stdout, stderr: result.stderr, cwd: WORKSPACE });
    }
    if (pathname === '/api/terminal/jobs' && req.method === 'GET') return send(res, 200, { jobs: db.terminalJobs });

    return sendErr(res, 404, 'Route nahi mila: ' + req.method + ' ' + pathname, 'Route not found: ' + req.method + ' ' + pathname);
  } catch (e) {
    return sendErr(res, 500, 'Server error: ' + e.message, 'Server error: ' + e.message);
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('YasirAI server chal raha hai: http://' + HOST + ':' + PORT);
    console.log('Token file: ' + TOKEN_FILE + ' (ye token app ke Server tab mein dalna hai, kisi ko mat do)');
  });
}
module.exports = { server, PRESETS };

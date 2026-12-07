const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const TTL = 10 * 60 * 1000; // 10 menit
const MAX_PER_USER = 20;
const store = new Map(); // hash(key) -> [entries]

// CORS (Janitor manggil proxy dari browser)
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function getKey(req) {
  const auth = req.get('authorization') || '';
  const k = auth.replace(/^Bearer\s+/i, '').trim() || (req.get('x-key') || '').trim();
  return k.length >= 4 ? k : null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('\n');
  return '';
}

// ---- Parser (heuristik, bakal di-tweak setelah lihat format asli Janitor) ----
function parseFields(text) {
  const labelRe = /^\s*[\[\{(]?\s*(Description|Personality|Persona|Scenario|Example Dialogues?|Dialogue Examples?|Example Messages?)\s*[:=]\s*/i;
  const sections = {};
  let current = null;
  const rest = [];
  for (const line of text.split('\n')) {
    const m = line.match(labelRe);
    if (m) {
      current = m[1].toLowerCase();
      sections[current] = (sections[current] || '') + line.replace(labelRe, '') + '\n';
    } else if (current) {
      sections[current] += line + '\n';
    } else {
      rest.push(line);
    }
  }
  const pick = (...names) => {
    for (const n of names) if (sections[n]) return sections[n].trim();
    return '';
  };

  let name = '';
  const nameRes = [
    /character\(\s*["“']([^"”']+)["”']\s*\)/i,
    /^\s*Name\s*:\s*(.+)$/im,
    /^\s*([^\n:]{1,40})'s\s+Persona\s*:/im,
    /\[\s*([^\]\n]{1,40})'s\s+(?:Persona|Description)/i,
  ];
  for (const re of nameRes) {
    const m = text.match(re);
    if (m) { name = m[1].trim(); break; }
  }

  const description = pick('description', 'persona') || (Object.keys(sections).length ? rest.join('\n').trim() : text.trim());
  return {
    name: name || 'Unknown',
    description,
    personality: pick('personality'),
    scenario: pick('scenario'),
    mes_example: pick('example dialogue', 'example dialogues', 'dialogue example', 'dialogue examples', 'example message', 'example messages'),
  };
}

// ---- Parser khusus format Janitor: <Nama's Persona>...</Nama's Persona>, <Scenario>...</Scenario> ----
const USER_TAG = process.env.USER_TAG || 'USERX';
const fix = (s) => (s || '').split(USER_TAG).join('{{user}}').trim();

function parseJanitor(text) {
  const blocks = [];
  const re = /<([^<>\/\n]{1,60})>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(text)) !== null) blocks.push([m[1].trim(), m[2].trim()]);

  let name = '', description = '', scenario = '', mes_example = '';
  for (const [tag, body] of blocks) {
    const pm = tag.match(/^(.+?)['’]s\s+Persona$/i);
    if (pm && !name && pm[1].trim().toLowerCase() !== USER_TAG.toLowerCase()) {
      name = pm[1].trim();
      description = body;
    } else if (/^scenario$/i.test(tag) && !scenario) {
      scenario = body;
    } else if (/example/i.test(tag) && !mes_example) {
      mes_example = body;
    }
  }
  if (!name) {
    const f = parseFields(text);
    return { name: f.name, description: fix(f.description), personality: fix(f.personality), scenario: fix(f.scenario), mes_example: fix(f.mes_example) };
  }
  return { name, description: fix(description), personality: '', scenario: fix(scenario), mes_example: fix(mes_example) };
}

// ---- Lorebook: kumpulin blok teks "ekstra" yang ga selalu muncul di prompt ----
function extrasOf(text) {
  let rest = text;
  const re = /<([^<>\/\n]{1,60})>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const tag = m[1].trim();
    if (/Persona$/i.test(tag) || /^scenario$/i.test(tag) || /example/i.test(tag)) rest = rest.replace(m[0], '');
  }
  return rest.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => b.length > 0 && b.length <= 6000);
}
function countExtras(text) {
  const o = {};
  for (const b of new Set(extrasOf(text))) o[b] = 1;
  return o;
}
function loreBlocks(e) {
  const n = e.reqCount || 1;
  return Object.entries(e.extras || {}).filter(([, c]) => c < n).map(([b]) => b);
}

const STOP = new Set(('that with have this from they their them were would could there about which when what will been into just like only more than then some such also even very much over after before because while where every other being still never always '
  + 'user char said says back down away again around through without within between under against another these those here your yours mine into onto upon each both many most must might should shall does done doing made make makes take took know known knew come came goes going gone want wanted look looked looks seem seems feel felt little something nothing everything anything someone anyone '
  + 'yang dengan untuk dari dalam pada adalah itu ini dia mereka kamu aku saya tidak bisa akan sudah masih juga atau karena tetapi').split(' '));
function suggestKeywords(e) {
  const c = e.card;
  const text = [c.description, c.scenario, c.first_mes, ...(c.alternate_greetings || [])].join('\n').replace(/\{\{[^}]*\}\}/g, ' ');
  // kata label kayak "Name:", "Hair:", "Traits:" bukan nama orang/tempat
  const labels = new Set();
  for (const m of text.matchAll(/([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’ \/-]{0,30}?)\s*:/g)) {
    for (const w of m[1].split(/[\s\/]+/)) labels.add(w.toLowerCase());
  }
  const capCount = new Map();
  const lowerCount = new Map();
  for (const w of text.match(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’-]{2,}/g) || []) {
    const k = w.toLowerCase().replace(/['’]s$/, '');
    if (STOP.has(k) || labels.has(k)) continue;
    if (/^[A-ZÀ-Þ]/.test(w)) capCount.set(k, (capCount.get(k) || 0) + 1);
    else lowerCount.set(k, (lowerCount.get(k) || 0) + 1);
  }
  const out = [];
  const name = (c.name || '').toLowerCase();
  if (name && name !== 'unknown') out.push(name);
  const scored = [];
  for (const [k, n] of capCount) {
    if (k === name || k.length < 3) continue;
    if (lowerCount.get(k)) continue; // pernah muncul huruf kecil = kata biasa, bukan nama
    scored.push([k, n]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  for (const [k] of scored) { if (out.length >= 30) break; out.push(k); }
  return out;
}

function buildEntry(messages) {
  const systems = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content));
  const systemText = systems.join('\n\n');
  const firstAssistant = messages.find((m) => m.role === 'assistant');
  const parsed = parseJanitor(systemText);
  return {
    id: crypto.randomBytes(6).toString('hex'),
    hash: sha(parsed.name + '|' + parsed.description + '|' + parsed.scenario),
    reqCount: 1,
    extras: countExtras(systemText),
    createdAt: Date.now(),
    raw: systemText,
    rawAll: messages.map((m, i) => '#' + (i + 1) + ' [' + m.role + ']\n' + (m.role === 'system' ? textOf(m.content) : textOf(m.content).slice(0, 2000))).join('\n\n----\n\n'),
    messageCount: messages.length,
    card: { ...parsed, first_mes: fix(firstAssistant ? textOf(firstAssistant.content) : ''), alternate_greetings: [] },
  };
}

function getList(key) {
  const h = sha(key);
  const now = Date.now();
  const list = (store.get(h) || []).filter((e) => now - e.createdAt < TTL);
  store.set(h, list);
  return list;
}

// ---- Endpoint "OpenAI-compatible" ----
app.get('/v1/models', (req, res) => {
  res.json({ object: 'list', data: [{ id: 'catcher', object: 'model', owned_by: 'local' }] });
});

app.post('/v1/chat/completions', (req, res) => {
  const key = getKey(req);
  if (!key) return res.status(401).json({ error: { message: 'API key minimal 4 karakter' } });
  const messages = Array.isArray(req.body.messages) ? req.body.messages : [];

  let name = 'Unknown';
  if (messages.some((m) => m.role === 'system')) {
    const list = getList(key);
    const entry = buildEntry(messages);
    const dup = list.find((e) => e.hash === entry.hash);
    if (dup) {
      dup.createdAt = Date.now();
      name = dup.card.name;
      dup.reqCount = (dup.reqCount || 1) + 1;
      dup.raw = entry.raw;
      dup.rawAll = entry.rawAll;
      for (const b of Object.keys(entry.extras)) {
        if (b in dup.extras || Object.keys(dup.extras).length < 300) dup.extras[b] = (dup.extras[b] || 0) + 1;
      }
      const g = entry.card.first_mes;
      if (g && g !== dup.card.first_mes && !dup.card.alternate_greetings.includes(g)) dup.card.alternate_greetings.push(g);
    }
    else {
      list.unshift(entry);
      if (list.length > MAX_PER_USER) list.length = MAX_PER_USER;
      name = entry.card.name;
    }
  }

  const reply = `Card "${name}" ketangkap. Buka web-nya buat download (hilang dalam 10 menit).`;
  const base = { id: 'chatcmpl-' + crypto.randomBytes(4).toString('hex'), created: Math.floor(Date.now() / 1000), model: req.body.model || 'catcher' };

  if (req.body.stream) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  res.json({
    ...base,
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
});

// ---- API buat halaman web (pakai header x-key) ----
function needKey(req, res) {
  const key = getKey(req);
  if (!key) { res.status(401).json({ error: 'key kosong/terlalu pendek' }); return null; }
  return key;
}

app.get('/api/cards', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  res.json(getList(key).map((e) => ({
    id: e.id, name: e.card.name, createdAt: e.createdAt, expiresAt: e.createdAt + TTL,
    hasFirst: !!e.card.first_mes, hasAvatar: !!e.avatar, link: e.link || '', reqCount: e.reqCount || 1, loreCount: loreBlocks(e).length, loreImported: e.lorebook ? e.lorebook.entries.length : 0, greetings: (e.card.first_mes ? 1 : 0) + e.card.alternate_greetings.length, rawLength: e.raw.length,
  })));
});

app.get('/api/cards/:id', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  res.json({ ...e, avatar: undefined, hasAvatar: !!e.avatar });
});

// ---- PNG + metadata kartu ST (chunk tEXt "chara") ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngWithChara(png, jsonStr) {
  const b64 = Buffer.from(jsonStr, 'utf8').toString('base64');
  const data = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(b64, 'latin1')]);
  const type = Buffer.from('tEXt', 'latin1');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  const chunk = Buffer.concat([len, type, data, crc]);
  const iend = png.lastIndexOf(Buffer.from('IEND', 'latin1')) - 4;
  return Buffer.concat([png.subarray(0, iend), chunk, png.subarray(iend)]);
}

let Jimp = null;
try { Jimp = require('jimp'); } catch (e) { /* opsional */ }
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let webpLib = null;
try { webpLib = require('@cwasm/webp'); } catch (e) { /* opsional */ }
const isWebp = (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
async function toPng(buf) {
  if (isWebp(buf) && webpLib && Jimp) {
    const { width, height, data } = webpLib.decode(buf);
    const img = new Jimp({ data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), width, height });
    return await img.getBufferAsync(Jimp.MIME_PNG);
  }
  if (Jimp) {
    try { const img = await Jimp.read(buf); return await img.getBufferAsync(Jimp.MIME_PNG); } catch (e) { /* coba fallback */ }
  }
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return buf;
  throw new Error('format foto ga didukung');
}

// ---- Ambil info dari link halaman bot ----
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
function getMeta(html, prop) {
  const p = prop.replace(/[:.]/g, '\\$&');
  const a = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + p + '["\'][^>]*content=["\']([^"\']*)["\']', 'i'));
  const b = html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + p + '["\']', 'i'));
  const v = (a && a[1]) || (b && b[1]) || '';
  return v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// ---- Impor lorebook Janitor (JSON hasil copy dari editor) -> character_book ST ----
function convertJanitorLore(raw, charName) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.entries) ? raw.entries : null);
  if (!list) throw new Error('format ga dikenali (harusnya daftar entry berformat JSON)');
  const splitKeys = (x) => (Array.isArray(x) ? x : String(x || '').split(',')).map((k) => String(k).trim()).filter(Boolean);
  const entries = list
    .filter((x) => x && typeof x.content === 'string' && x.content.trim())
    .map((x, i) => {
      const keys = splitKeys(x.key && x.key.length ? x.key : x.keysRaw);
      const secondary = splitKeys(x.keysecondary && x.keysecondary.length ? x.keysecondary : x.keysecondaryRaw);
      return {
        id: i,
        keys,
        secondary_keys: secondary,
        comment: x.name || x.comment || keys[0] || 'entry ' + (i + 1),
        content: fix(x.content),
        constant: !!x.constant,
        selective: secondary.length > 0,
        insertion_order: Number(x.insertion_order) || (i + 1) * 100,
        enabled: x.enabled !== false,
        position: 'before_char',
        case_sensitive: !!x.case_sensitive,
        use_regex: false,
        extensions: {},
      };
    });
  if (!entries.length) throw new Error('ga ada entry yang bisa dibaca');
  return { name: (charName || 'Lore') + ' lore', description: '', scan_depth: 50, token_budget: 2000, recursive_scanning: false, extensions: {}, entries };
}

app.post('/api/cards/:id/lorebook', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  try {
    const raw = JSON.parse(String(req.body.text || ''));
    e.lorebook = convertJanitorLore(raw, e.card.name);
    res.json({ ok: true, count: e.lorebook.entries.length });
  } catch (err) {
    res.status(400).json({ error: err instanceof SyntaxError ? 'bukan JSON yang valid (mungkin teksnya kepotong waktu disalin)' : err.message });
  }
});

function makeCard(e, nameOverride) {
  const c = { ...e.card };
  if (nameOverride) c.name = String(nameOverride).slice(0, 100);
  const data = {
    name: c.name, description: c.description, personality: c.personality, scenario: c.scenario,
    first_mes: c.first_mes, mes_example: c.mes_example,
    creator_notes: e.notes || '', system_prompt: '', post_history_instructions: '',
    alternate_greetings: c.alternate_greetings || [], tags: [], creator: '', character_version: '1', extensions: {},
  };
  const lore = e.lorebook ? [] : loreBlocks(e);
  if (e.lorebook) data.character_book = e.lorebook;
  if (lore.length) {
    data.character_book = {
      name: (c.name || 'Lore') + ' lore', description: '', scan_depth: 50, token_budget: 1000, recursive_scanning: false, extensions: {},
      entries: lore.map((b, i) => ({
        id: i, keys: [], secondary_keys: [], comment: 'entry ' + (i + 1), content: b, constant: true, selective: false,
        insertion_order: i, enabled: true, position: 'before_char', use_regex: false, extensions: {},
      })),
    };
  }
  return { spec: 'chara_card_v2', spec_version: '2.0', ...data, data };
}

app.get('/api/cards/:id/download', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  res.json(makeCard(e, req.query.name));
});

app.post('/api/cards/:id/link', async (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  let url;
  try { url = new URL(String(req.body.url || '')); } catch (err) { return res.status(400).json({ error: 'link ga valid' }); }
  const looksImg = /\.(webp|png|jpe?g|gif)$/i.test(url.pathname);
  if (url.protocol !== 'https:') return res.status(400).json({ error: 'link harus https' });
  if (!looksImg && !/(^|\.)janitorai\.com$/i.test(url.hostname)) {
    return res.status(400).json({ error: 'link harus dari janitorai.com atau alamat gambar langsung' });
  }
  try {
    let imgUrl = looksImg ? url.href : '';
    let desc = '';
    if (!looksImg) {
      const page = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      if (!page.ok) return res.status(502).json({ error: 'halaman diblok (status ' + page.status + '). Pakai alamat gambar langsung atau Upload foto.' });
      const html = await page.text();
      imgUrl = getMeta(html, 'og:image') || getMeta(html, 'twitter:image');
      desc = getMeta(html, 'og:description');
      if (desc) e.notes = desc;
    }
    if (imgUrl) {
      const iu = new URL(imgUrl, url);
      if (iu.protocol !== 'https:') throw new Error('alamat foto bukan https');
      const ir = await fetch(iu, { headers: { 'user-agent': UA, referer: 'https://janitorai.com/' }, signal: AbortSignal.timeout(15000) });
      if (!ir.ok) throw new Error('foto balas status ' + ir.status + ' (coba Upload foto)');
      const buf = Buffer.from(await ir.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) throw new Error('foto kegedean');
      e.avatar = buf;
      e.avatarType = ir.headers.get('content-type') || '';
    }
    e.link = url.href;
    res.json({ ok: true, image: !!e.avatar, notes: !!desc });
  } catch (err) {
    res.status(502).json({ error: 'gagal ambil: ' + err.message });
  }
});

app.post('/api/cards/:id/avatar', express.raw({ type: '*/*', limit: '8mb' }), (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'file kosong' });
  e.avatar = req.body;
  e.avatarType = req.get('content-type') || '';
  res.json({ ok: true });
});

app.get('/api/cards/:id/keywords', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  res.json({ keywords: suggestKeywords(e) });
});

app.get('/api/cards/:id/png', async (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  if (!e.avatar) return res.status(400).json({ error: 'belum ada foto, tempel link dulu' });
  let png;
  try { png = await toPng(e.avatar); } catch (err) {
    return res.status(415).json({ error: 'format foto (' + (e.avatarType || '?') + ') ga didukung, pakai Download JSON' });
  }
  res.set('Content-Type', 'image/png');
  res.send(pngWithChara(png, JSON.stringify(makeCard(e, req.query.name))));
});

app.delete('/api/cards/:id', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const h = sha(key);
  store.set(h, getList(key).filter((x) => x.id !== req.params.id));
  res.json({ ok: true });
});

// bersihin yang expired tiap menit
setInterval(() => {
  const now = Date.now();
  for (const [h, list] of store) {
    const kept = list.filter((e) => now - e.createdAt < TTL);
    if (kept.length) store.set(h, kept); else store.delete(h);
  }
}, 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('jalan di port ' + PORT));

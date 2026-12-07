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

function buildEntry(messages) {
  const systems = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content));
  const systemText = systems.join('\n\n');
  const firstAssistant = messages.find((m) => m.role === 'assistant');
  const parsed = parseJanitor(systemText);
  return {
    id: crypto.randomBytes(6).toString('hex'),
    hash: sha(systemText),
    createdAt: Date.now(),
    raw: systemText,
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
    hasFirst: !!e.card.first_mes, greetings: (e.card.first_mes ? 1 : 0) + e.card.alternate_greetings.length, rawLength: e.raw.length,
  })));
});

app.get('/api/cards/:id', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  res.json(e);
});

app.get('/api/cards/:id/download', (req, res) => {
  const key = needKey(req, res); if (!key) return;
  const e = getList(key).find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'ga ketemu / udah expired' });
  const c = { ...e.card };
  if (req.query.name) c.name = String(req.query.name).slice(0, 100);
  const data = {
    name: c.name, description: c.description, personality: c.personality, scenario: c.scenario,
    first_mes: c.first_mes, mes_example: c.mes_example,
    creator_notes: '', system_prompt: '', post_history_instructions: '',
    alternate_greetings: c.alternate_greetings || [], tags: [], creator: '', character_version: '1', extensions: {},
  };
  const card = { spec: 'chara_card_v2', spec_version: '2.0', ...data, data };
  res.json(card);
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
    

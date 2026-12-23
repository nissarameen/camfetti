// Camfetti backend: rooms and photo data in D1, photo files in R2.
// Everything in a room (photos, votes, members) is deleted 7 days after the room is created.

const DAY = 24 * 60 * 60 * 1000;
const TTL = 7 * DAY;
const FILM_SHOTS = 24;
const MAX_UPLOAD = 8 * 1024 * 1024;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, name TEXT NOT NULL, date TEXT, film INTEGER NOT NULL DEFAULT 0, host INTEGER, created INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS members (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, nick TEXT NOT NULL, token TEXT NOT NULL UNIQUE, pick TEXT, joined INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS photos (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, member INTEGER NOT NULL, nick TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, mission INTEGER, meta TEXT, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS votes (photo INTEGER NOT NULL, member INTEGER NOT NULL, PRIMARY KEY (photo, member))`,
  `CREATE TABLE IF NOT EXISTS quests (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, member INTEGER NOT NULL, nick TEXT NOT NULL, topic TEXT NOT NULL, shots INTEGER NOT NULL, mins INTEGER NOT NULL, created INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS quests_room ON quests (room)`,
  `CREATE INDEX IF NOT EXISTS members_room ON members (room)`,
  `CREATE INDEX IF NOT EXISTS photos_room ON photos (room, id)`,
  `CREATE INDEX IF NOT EXISTS rooms_created ON rooms (created)`,
];

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).then(async () => {
      // Columns added after launch. ALTER fails harmlessly when the column already exists.
      for (const s of ['ALTER TABLE members ADD COLUMN qstate TEXT', 'ALTER TABLE members ADD COLUMN qseen INTEGER', 'ALTER TABLE rooms ADD COLUMN hide INTEGER']) {
        try { await env.DB.prepare(s).run(); } catch (e) {}
      }
    }).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (status, error) => json({ error }, status);

function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function randomCode() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
}
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function liveRoom(env, code) {
  const room = await env.DB.prepare('SELECT * FROM rooms WHERE code = ?').bind(code).first();
  if (!room || room.created + TTL < Date.now()) return null;
  return room;
}

async function memberFor(env, request, code) {
  const token = request.headers.get('x-token');
  if (!token) return null;
  return env.DB.prepare('SELECT * FROM members WHERE token = ? AND room = ?').bind(token, code).first();
}

// Photos hidden until the party ends. Rooms made before the setting existed hide them in film mode.
const hides = (room) => (room.hide === null || room.hide === undefined ? !!room.film : !!room.hide);

function roomView(room, me) {
  return {
    code: room.code,
    name: room.name,
    date: room.date,
    film: !!room.film,
    hide: hides(room),
    ended: !!room.ended,
    created: room.created,
    expires: room.created + TTL,
    isHost: !!me && me.id === room.host,
  };
}

async function addMember(env, code, nick) {
  const token = randomToken();
  const res = await env.DB.prepare('INSERT INTO members (room, nick, token, joined) VALUES (?, ?, ?, ?)')
    .bind(code, nick, token, Date.now())
    .run();
  return { id: res.meta.last_row_id, nick, token };
}

async function createRoom(env, request) {
  const b = await body(request);
  const name = clean(b.name, 60) || 'Christmas party';
  const nick = clean(b.nick, 24);
  if (!nick) return fail(400, 'Add a nickname');
  let code = '';
  for (let i = 0; i < 8; i++) {
    const c = randomCode();
    const taken = await env.DB.prepare('SELECT 1 FROM rooms WHERE code = ?').bind(c).first();
    if (!taken) { code = c; break; }
  }
  if (!code) return fail(503, 'Could not make a room code, try again');
  await env.DB.prepare('INSERT INTO rooms (code, name, date, film, hide, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(code, name, clean(b.date, 40), b.film ? 1 : 0, b.hide ? 1 : 0, Date.now())
    .run();
  const me = await addMember(env, code, nick);
  await env.DB.prepare('UPDATE rooms SET host = ? WHERE code = ?').bind(me.id, code).run();
  const room = await liveRoom(env, code);
  return json({ room: roomView(room, me), me });
}

async function joinRoom(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'No room with that code, or it has expired');
  const b = await body(request);
  const nick = clean(b.nick, 24);
  if (!nick) return fail(400, 'Add a nickname');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM members WHERE room = ?').bind(code).first();
  if (n.n >= 80) return fail(403, 'This room is full');
  const me = await addMember(env, code, nick);
  return json({ room: roomView(room, me), me });
}

async function getRoom(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'No room with that code, or it has expired');
  const me = await memberFor(env, request, code);
  const { results } = await env.DB.prepare('SELECT id, nick, pick, qstate, qseen FROM members WHERE room = ? ORDER BY id').bind(code).all();
  const now = Date.now();
  const { results: qs } = await env.DB.prepare('SELECT id, nick, topic, shots, mins, created FROM quests WHERE room = ? ORDER BY id DESC LIMIT 20').bind(code).all();
  return json({
    // custom side quests that members started: everyone in the room can join them
    quests: qs.map((q) => ({ id: q.id, by: q.nick, topic: q.topic, shots: q.shots, mins: q.mins, created: q.created })),
    room: roomView(room, me),
    me: me ? { id: me.id, nick: me.nick } : null,
    // state: where a player is in the color pick (choosing, wait, ready); null once they have been away for 15 seconds
    members: results.map((m) => ({ id: m.id, nick: m.nick, pick: m.pick ? JSON.parse(m.pick) : null, state: m.qseen && now - m.qseen < 15000 ? m.qstate : null })),
  });
}

async function addQuest(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, code);
  if (!me) return fail(401, 'Join the room first');
  const b = await body(request);
  const topic = clean(b.topic, 60);
  if (!topic) return fail(400, 'Give the quest a topic');
  const shots = [1, 4, 6, 9].includes(b.shots) ? b.shots : 4;
  const mins = [15, 30, 60].includes(b.mins) ? b.mins : 30;
  const res = await env.DB.prepare('INSERT INTO quests (room, member, nick, topic, shots, mins, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(code, me.id, me.nick, topic, shots, mins, Date.now()).run();
  return json({ id: res.meta.last_row_id });
}

async function setPick(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, code);
  if (!me) return fail(401, 'Join the room first');
  const b = await body(request);
  const state = ['choosing', 'wait', 'ready'].includes(b.state) ? b.state : null;
  if ('color' in b) {
    let pick = null;
    if (Array.isArray(b.color) && b.color.length === 2) pick = JSON.stringify([clean(b.color[0], 30), clean(b.color[1], 9)]);
    await env.DB.prepare('UPDATE members SET pick = ?, qstate = ?, qseen = ? WHERE id = ?').bind(pick, state, Date.now(), me.id).run();
  } else {
    await env.DB.prepare('UPDATE members SET qstate = ?, qseen = ? WHERE id = ?').bind(state, Date.now(), me.id).run();
  }
  return json({ ok: true });
}

async function listPhotos(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, code);
  if (!me) return fail(401, 'Join the room first');
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.member, p.nick, p.key, p.kind, p.mission, p.meta, p.created,
            (SELECT COUNT(*) FROM votes v WHERE v.photo = p.id) AS votes,
            EXISTS (SELECT 1 FROM votes v WHERE v.photo = p.id AND v.member = ?) AS voted
       FROM photos p WHERE p.room = ? ORDER BY p.id DESC LIMIT 1000`
  ).bind(me.id, code).all();
  const developing = hides(room) && !room.ended;
  const photos = results.map((p) => {
    const mine = p.member === me.id;
    const hidden = developing && p.kind === 'photo';
    return {
      id: p.id,
      nick: p.nick,
      mine,
      kind: p.kind,
      mission: p.mission,
      meta: p.meta ? JSON.parse(p.meta) : null,
      created: p.created,
      votes: p.votes,
      voted: !!p.voted,
      hidden,
      url: hidden ? null : `/img/${p.key}`,
    };
  });
  const shots = results.filter((p) => p.member === me.id && p.kind === 'photo').length;
  return json({ room: roomView(room, me), photos, filmLeft: room.film ? Math.max(0, FILM_SHOTS - shots) : null });
}

async function uploadPhoto(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, code);
  if (!me) return fail(401, 'Join the room first');
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return fail(400, 'No photo attached');
  if (file.size > MAX_UPLOAD) return fail(413, 'That photo is too big');
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const kind = ['photo', 'strip', 'quest'].includes(form.get('kind')) ? form.get('kind') : 'photo';
  if (kind === 'photo' && room.film) {
    if (room.ended) return fail(403, 'The party has ended');
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos WHERE member = ? AND kind = 'photo'").bind(me.id).first();
    if (n.n >= FILM_SHOTS) return fail(403, 'Out of film');
  }
  const missionRaw = form.get('mission');
  const mission = missionRaw === null || missionRaw === '' ? null : Number(missionRaw) | 0;
  let meta = null;
  try {
    const m = form.get('meta');
    if (m) meta = JSON.stringify(JSON.parse(String(m))).slice(0, 2000);
  } catch {}
  const key = `${code}/${crypto.randomUUID()}.${type === 'image/png' ? 'png' : 'jpg'}`;
  await env.PHOTOS.put(key, file.stream(), { httpMetadata: { contentType: type, cacheControl: 'public, max-age=604800, immutable' } });
  const res = await env.DB.prepare('INSERT INTO photos (room, member, nick, key, kind, mission, meta, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(code, me.id, me.nick, key, kind, mission, meta, Date.now())
    .run();
  return json({ id: res.meta.last_row_id, url: `/img/${key}` });
}

async function vote(env, request, id) {
  const photo = await env.DB.prepare('SELECT id, room FROM photos WHERE id = ?').bind(id).first();
  if (!photo) return fail(404, 'Photo not found');
  const room = await liveRoom(env, photo.room);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, photo.room);
  if (!me) return fail(401, 'Join the room first');
  const had = await env.DB.prepare('SELECT 1 FROM votes WHERE photo = ? AND member = ?').bind(id, me.id).first();
  if (had) await env.DB.prepare('DELETE FROM votes WHERE photo = ? AND member = ?').bind(id, me.id).run();
  else await env.DB.prepare('INSERT INTO votes (photo, member) VALUES (?, ?)').bind(id, me.id).run();
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE photo = ?').bind(id).first();
  return json({ voted: !had, votes: n.n });
}

async function endParty(env, request, code) {
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'Room not found');
  const me = await memberFor(env, request, code);
  if (!me || me.id !== room.host) return fail(403, 'Only the host can end the party');
  await env.DB.prepare('UPDATE rooms SET ended = 1 WHERE code = ?').bind(code).run();
  return json({ ok: true });
}

async function serveImage(env, key) {
  const code = key.split('/')[0];
  if (!/^[A-Z0-9]{6}\/[0-9a-f-]{36}\.(jpg|png)$/.test(key)) return fail(404, 'Not found');
  const room = await liveRoom(env, code);
  if (!room) return fail(404, 'This photo has expired');
  const obj = await env.PHOTOS.get(key);
  if (!obj) return fail(404, 'Not found');
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  return new Response(obj.body, { headers });
}

// Delete rooms older than 7 days, with their photos (R2 files and D1 rows), members and votes.
async function sweep(env) {
  await ensureSchema(env);
  const cutoff = Date.now() - TTL;
  const { results: rooms } = await env.DB.prepare('SELECT code FROM rooms WHERE created < ? LIMIT 200').bind(cutoff).all();
  for (const { code } of rooms) {
    for (;;) {
      const { results } = await env.DB.prepare('SELECT id, key FROM photos WHERE room = ? LIMIT 500').bind(code).all();
      if (!results.length) break;
      await env.PHOTOS.delete(results.map((p) => p.key));
      const ids = results.map((p) => p.id);
      const marks = ids.map(() => '?').join(',');
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM votes WHERE photo IN (${marks})`).bind(...ids),
        env.DB.prepare(`DELETE FROM photos WHERE id IN (${marks})`).bind(...ids),
      ]);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM members WHERE room = ?').bind(code),
      env.DB.prepare('DELETE FROM quests WHERE room = ?').bind(code),
      env.DB.prepare('DELETE FROM rooms WHERE code = ?').bind(code),
    ]);
  }
  return rooms.length;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const m = request.method;
    try {
      if (path.startsWith('/img/')) {
        await ensureSchema(env);
        return serveImage(env, decodeURIComponent(path.slice(5)));
      }
      if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
      await ensureSchema(env);
      let r;
      if (path === '/api/health') return json({ ok: true });
      if (path === '/api/rooms' && m === 'POST') return createRoom(env, request);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})$/)) && m === 'GET') return getRoom(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/join$/)) && m === 'POST') return joinRoom(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/pick$/)) && m === 'POST') return setPick(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/quests$/)) && m === 'POST') return addQuest(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/photos$/)) && m === 'GET') return listPhotos(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/photos$/)) && m === 'POST') return uploadPhoto(env, request, r[1]);
      if ((r = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/end$/)) && m === 'POST') return endParty(env, request, r[1]);
      if ((r = path.match(/^\/api\/photos\/(\d+)\/vote$/)) && m === 'POST') return vote(env, request, Number(r[1]));
      return fail(404, 'Not found');
    } catch (e) {
      console.error(e);
      return fail(500, 'Something went wrong');
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sweep(env));
  },
};

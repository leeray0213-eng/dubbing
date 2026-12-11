const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const MAX_PLAYERS = 3;
const rooms = {};

app.use(express.static(path.join(__dirname, 'public')));

function newCode() {
  let c;
  do { c = Math.random().toString(36).slice(2, 6).toUpperCase(); } while (rooms[c]);
  return c;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function videoIdOf(url) {
  const m = String(url).match(/(?:youtu\.be\/|v=|shorts\/|embed\/)([\w-]{11})/);
  return m ? m[1] : null;
}
function stateFor(room, pid) {
  const p = room.players[pid];
  const segments = room.segments.map((s, i) => ({
    start: s.start, end: s.end, speaker: s.speaker,
    nick: s.owner && room.players[s.owner] ? room.players[s.owner].nick : null,
    mine: s.owner === pid,
    uploaded: !!(s.owner && room.players[s.owner] && room.players[s.owner].uploaded.has(i)),
  }));
  return {
    code: room.code, phase: room.phase, hostId: room.hostId, videoId: room.videoId,
    me: pid, listened: p ? p.listened : false,
    players: Object.entries(room.players).map(([id, x]) => ({ id, nick: x.nick, done: x.done })),
    segments,
  };
}
function emitState(room) {
  for (const pid of Object.keys(room.players)) io.to(pid).emit('state', stateFor(room, pid));
}

io.on('connection', (s) => {
  let room = null;
  const mk = (nick) => ({ nick: String(nick || '').trim().slice(0, 12) || '익명', listened: false, uploaded: new Set(), done: false });

  s.on('create', ({ nick }, cb) => {
    const code = newCode();
    room = rooms[code] = { code, hostId: s.id, players: {}, phase: 'lobby', segments: [], videoId: null, mime: {} };
    room.players[s.id] = mk(nick);
    s.join(s.id);
    cb && cb({ ok: true });
    emitState(room);
  });

  s.on('join', ({ code, nick }, cb) => {
    const r = rooms[String(code || '').trim().toUpperCase()];
    if (!r) return cb({ ok: false, msg: '방을 찾을 수 없어요.' });
    if (r.phase !== 'lobby') return cb({ ok: false, msg: '이미 시작된 방이에요.' });
    if (Object.keys(r.players).length >= MAX_PLAYERS) return cb({ ok: false, msg: '방이 가득 찼어요(최대 3인).' });
    room = r;
    room.players[s.id] = mk(nick);
    s.join(s.id);
    cb({ ok: true });
    emitState(room);
  });

  s.on('setVideo', ({ url }) => {
    if (!room || room.hostId !== s.id || room.phase !== 'lobby') return;
    const vid = videoIdOf(url);
    if (!vid) return s.emit('err', '유튜브 링크를 확인해 주세요.');
    room.videoId = vid;
    emitState(room);
  });

  s.on('setSegments', ({ segments }) => {
    if (!room || room.hostId !== s.id || room.phase !== 'lobby') return;
    room.segments = (segments || [])
      .map((x) => ({ start: +x.start, end: +x.end, speaker: String(x.speaker || '').trim() }))
      .filter((x) => x.speaker && x.end > x.start)
      .sort((a, b) => a.start - b.start);
  });

  s.on('start', () => {
    if (!room || room.hostId !== s.id || room.phase !== 'lobby') return;
    const speakers = [...new Set(room.segments.map((x) => x.speaker))];
    const pids = Object.keys(room.players);
    if (!room.videoId || !speakers.length) return s.emit('err', '영상 링크와 대사 구간이 필요해요.');
    if (speakers.length < pids.length) return s.emit('err', `인물(${speakers.length}명)이 플레이어(${pids.length}명)보다 적어요.`);
    shuffle(speakers); shuffle(pids);
    const map = {};
    speakers.forEach((sp, i) => { map[sp] = pids[i % pids.length]; });
    room.segments.forEach((x) => { x.owner = map[x.speaker]; });
    fs.mkdirSync(path.join(__dirname, 'rec', room.code), { recursive: true });
    room.phase = 'record';
    emitState(room);
  });

  s.on('listenStart', (_, cb) => {
    const p = room && room.players[s.id];
    if (!p || room.phase !== 'record') return cb({ ok: false });
    if (p.listened) return cb({ ok: false, msg: '이미 1회 청취했어요.' });
    p.listened = true;
    cb({ ok: true });
    emitState(room);
  });

  s.on('disconnect', () => {
    if (!room) return;
    delete room.players[s.id];
    if (!Object.keys(room.players).length) delete rooms[room.code];
    else { if (room.hostId === s.id) room.hostId = Object.keys(room.players)[0]; emitState(room); }
  });
});

app.post('/upload/:code/:pid/:idx', express.raw({ type: '*/*', limit: '30mb' }), (req, res) => {
  const room = rooms[req.params.code];
  const idx = parseInt(req.params.idx, 10);
  const pid = req.params.pid;
  const p = room && room.players[pid];
  const seg = room && room.segments[idx];
  if (!p || !seg || room.phase !== 'record' || !p.listened || seg.owner !== pid) return res.sendStatus(403);
  fs.writeFileSync(path.join(__dirname, 'rec', room.code, String(idx)), req.body);
  room.mime[idx] = req.headers['content-type'] || 'audio/webm';
  p.uploaded.add(idx);
  p.done = room.segments.every((x, i) => x.owner !== pid || p.uploaded.has(i));
  if (Object.values(room.players).every((x) => x.done)) room.phase = 'final';
  emitState(room);
  res.sendStatus(200);
});

app.get('/rec/:code/:idx', (req, res) => {
  const room = rooms[req.params.code];
  if (!room || room.phase !== 'final') return res.sendStatus(403);
  const f = path.join(__dirname, 'rec', room.code, String(parseInt(req.params.idx, 10)));
  if (!fs.existsSync(f)) return res.sendStatus(404);
  res.type(room.mime[req.params.idx] || 'audio/webm');
  res.sendFile(f);
});

server.listen(process.env.PORT || 3000, () => console.log('http://localhost:' + (process.env.PORT || 3000)));

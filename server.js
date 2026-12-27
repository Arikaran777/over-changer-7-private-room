// Over Changer 7 — Private Room Multiplayer Server (blueprint 2026-12-27)
// Server-authoritative: phones send inputs only; server decides runs/wicket/score/winner.
// Run: npm install && node server.js   (PORT env, default 3000; put behind HTTPS/WSS in production)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const TEAMS = require('./teams.json'); // IPL (10) + International (22) squads extracted from game data

const PORT = process.env.PORT || 3000;
const LOBBY_TTL_MS = 10 * 60 * 1000;          // blueprint: lobby expire 10 min
const RECONNECT_GRACE_MS = +(process.env.RECONNECT_GRACE_MS || 60000); // blueprint: 60s
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const rooms = new Map();

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const cleanName = n => String(n || 'Player').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 16) || 'Player';
function newCode() {
  let c; do { c = Array.from(crypto.randomBytes(6), b => CODE_CHARS[b % CODE_CHARS.length]).join(''); }
  while (rooms.has(c)); return c;
}
const teamByAbv = abv => TEAMS.find(t => t.abv === abv);
function lobbyState(r) {
  return { code: r.code, status: r.status, settings: r.settings,
    players: r.players.map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready, connected: p.connected, host: p.id === r.hostId })) };
}
function matchState(r) {
  const m = r.match; if (!m) return null;
  return { innings: m.innings, score: m.score, wickets: m.wickets, legalBalls: m.legalBalls,
    overs: Math.floor(m.legalBalls / 6) + '.' + (m.legalBalls % 6), target: m.target,
    battingId: m.battingId, bowlingId: m.bowlingId, striker: m.striker, nonStriker: m.nonStriker,
    bowler: m.bowler, ballId: m.ballId, history: m.history };
}
function emitLobby(io, r) { io.to(r.code).emit('lobby_updated', lobbyState(r)); }
function err(socket, msg) { socket.emit('error_message', { message: msg }); }

function startInnings(r, battingId) {
  const bat = r.players.find(p => p.id === battingId);
  const bowl = r.players.find(p => p.id !== battingId);
  const batXI = teamByAbv(bat.team).xi, bowlXI = teamByAbv(bowl.team).xi;
  r.match = { innings: r.match ? 2 : 1, score: 0, wickets: 0, legalBalls: 0,
    target: r.match ? r.match.score + 1 : null, battingId, bowlingId: bowl.id,
    strikerIdx: 0, nonStrikerIdx: 1, nextBatIdx: 2, bowlerIdx: 10,
    striker: batXI[0], nonStriker: batXI[1], bowler: bowlXI[10],
    ballSeq: 0, ballId: null, delivery: null, shot: null, history: r.match ? r.match.history : [] };
}
function nextBall(io, r) {
  const m = r.match; m.delivery = null; m.shot = null;
  m.ballId = r.code + '-i' + m.innings + '-b' + (++m.ballSeq);
  io.to(r.code).emit('ball_started', { ballId: m.ballId, deadlineMs: 30000, state: matchState(r) });
}
// Server decides result from delivery vs shot matchup + timing category (blueprint sec.7)
function decideBall(r) {
  const m = r.match, d = m.delivery, s = m.shot;
  const rnd = Math.random();
  if (rnd < 0.03) return { type: 'wide', runs: 1, legal: false };
  if (rnd < 0.05) return { type: 'noball', runs: 1, legal: false };
  let wicketP = { defensive: 0.02, normal: 0.07, lofted: 0.16 }[s.shot] ?? 0.07;
  if (s.timing === 'perfect') wicketP *= 0.3;
  if (s.timing === 'early' || s.timing === 'late') wicketP *= 1.8;
  if (d.delivery === 'yorker' || d.delivery === 'bouncer') wicketP *= 1.3;
  if (r.settings.difficulty === 'hard') wicketP *= 1.25;
  if (r.settings.difficulty === 'easy') wicketP *= 0.75;
  if (Math.random() < wicketP) return { type: 'wicket', runs: 0, legal: true };
  const table = s.timing === 'perfect' ? [0,1,2,4,6] : s.shot === 'lofted' ? [0,1,2,4,6]
    : s.shot === 'defensive' ? [0,0,1,1,2] : [0,1,1,2,3,4];
  const runs = table[Math.floor(Math.random() * table.length)];
  return { type: runs === 4 ? 'four' : runs === 6 ? 'six' : 'runs', runs, legal: true };
}
function applyBall(io, r) {
  const m = r.match, res = decideBall(r);
  m.score += res.runs; if (res.legal) m.legalBalls++;
  if (res.type === 'wicket') m.wickets++;
  const batXI = teamByAbv(r.players.find(p => p.id === m.battingId).team).xi;
  const bowlXI = teamByAbv(r.players.find(p => p.id === m.bowlingId).team).xi;
  if (res.type === 'wicket' && m.wickets < 10) {
    m.strikerIdx = m.nextBatIdx++; m.striker = batXI[m.strikerIdx];
  } else if (res.legal && res.runs % 2 === 1) {
    [m.striker, m.nonStriker] = [m.nonStriker, m.striker];
    [m.strikerIdx, m.nonStrikerIdx] = [m.nonStrikerIdx, m.strikerIdx];
  }
  if (res.legal && m.legalBalls % 6 === 0 && m.legalBalls > 0) {
    [m.striker, m.nonStriker] = [m.nonStriker, m.striker];
    m.bowlerIdx = m.bowlerIdx > 6 ? m.bowlerIdx - 1 : 10; m.bowler = bowlXI[m.bowlerIdx];
  }
  const entry = { ballId: m.ballId, innings: m.innings, ...res, score: m.score, wickets: m.wickets, legalBalls: m.legalBalls };
  m.history.push(entry);
  io.to(r.code).emit('ball_result', { ...entry, state: matchState(r) });
  const maxBalls = r.settings.overs * 6;
  const inningsOver = m.wickets >= 10 || m.legalBalls >= maxBalls || (m.target && m.score >= m.target);
  if (!inningsOver) return nextBall(io, r);
  if (m.innings === 1) {
    const firstBatting = m.battingId, firstScore = m.score;
    io.to(r.code).emit('innings_ended', { target: firstScore + 1, state: matchState(r) });
    r.status = 'INNINGS_BREAK';
    startInnings(r, r.players.find(p => p.id !== firstBatting).id);
    r.status = 'IN_MATCH';
    return nextBall(io, r);
  }
  r.status = 'FINISHED';
  const winnerId = m.score >= m.target ? m.battingId : m.score === m.target - 1 ? null : m.bowlingId;
  io.to(r.code).emit('match_finished', { winnerId, tie: !winnerId, state: matchState(r) });
}

function createServer() {
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/health') { res.end(JSON.stringify({ ok: true, rooms: rooms.size, teams: TEAMS.length })); return; }
    if (req.url === '/teams') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(TEAMS)); return; }
    if (req.url === '/' || req.url === '/index.html') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html'))); return;
    }
    res.statusCode = 404; res.end('not found');
  });
  const io = new Server(httpServer, { cors: { origin: '*' } });
  io.on('connection', socket => {
    let joinTries = 0;
    const myRoom = () => [...rooms.values()].find(r => r.players.some(p => p.socketId === socket.id));
    const me = r => r.players.find(p => p.socketId === socket.id);

    socket.on('create_room', ({ name } = {}) => {
      const code = newCode();
      const token = crypto.randomBytes(24).toString('hex');
      const player = { id: 'p_' + crypto.randomBytes(6).toString('hex'), socketId: socket.id,
        name: cleanName(name), team: null, ready: false, connected: true, tokenHash: sha(token) };
      const r = { code, hostId: player.id, players: [player], status: 'WAITING',
        settings: { overs: 5, difficulty: 'normal' }, match: null, toss: {}, rematch: new Set(),
        createdAt: Date.now(), expiresAt: Date.now() + LOBBY_TTL_MS };
      rooms.set(code, r); socket.join(code);
      socket.emit('room_created', { code, playerId: player.id, reconnectToken: token, lobby: lobbyState(r), teams: TEAMS.map(t => ({ category: t.category, abv: t.abv, team: t.team, xi: t.xi })) });
    });

    socket.on('join_room', ({ code, name } = {}) => {
      if (++joinTries > 10) return err(socket, 'Too many tries. Konjam wait pannu.');
      const r = rooms.get(String(code || '').toUpperCase().trim());
      if (!r || Date.now() > r.expiresAt && r.status === 'WAITING') return err(socket, 'Wrong code illa room expired.');
      if (r.players.length >= 2) return err(socket, 'Room full (2 players mattum).');
      if (r.status !== 'WAITING') return err(socket, 'Match already started.');
      const token = crypto.randomBytes(24).toString('hex');
      const player = { id: 'p_' + crypto.randomBytes(6).toString('hex'), socketId: socket.id,
        name: cleanName(name), team: null, ready: false, connected: true, tokenHash: sha(token) };
      r.players.push(player); socket.join(r.code);
      socket.emit('room_joined', { code: r.code, playerId: player.id, reconnectToken: token, lobby: lobbyState(r), teams: TEAMS.map(t => ({ category: t.category, abv: t.abv, team: t.team, xi: t.xi })) });
      emitLobby(io, r);
    });

    socket.on('reconnect_room', ({ code, playerId, reconnectToken } = {}) => {
      const r = rooms.get(String(code || '').toUpperCase().trim());
      const p = r && r.players.find(x => x.id === playerId);
      if (!p || p.tokenHash !== sha(String(reconnectToken || ''))) return err(socket, 'Reconnect failed.');
      p.socketId = socket.id; p.connected = true; socket.join(r.code);
      if (r.graceTimer) { clearTimeout(r.graceTimer); r.graceTimer = null; }
      socket.emit('reconnected', { lobby: lobbyState(r), state: matchState(r) });
      io.to(r.code).emit('opponent_reconnected', { playerId: p.id });
      if (r.status === 'IN_MATCH' && r.match) nextBall(io, r);
    });

    socket.on('select_team', ({ team } = {}) => {
      const r = myRoom(); if (!r) return;
      if (!teamByAbv(team)) return err(socket, 'Invalid team.');
      me(r).team = team; emitLobby(io, r);
    });
    socket.on('player_ready', ({ ready } = {}) => {
      const r = myRoom(); if (!r) return;
      me(r).ready = !!ready; emitLobby(io, r);
    });
    socket.on('update_settings', ({ overs, difficulty } = {}) => {
      const r = myRoom(); if (!r) return;
      if (me(r).id !== r.hostId) return err(socket, 'Host mattum settings maathalam.');
      if ([2, 5, 10].includes(overs)) r.settings.overs = overs;
      if (['easy', 'normal', 'hard'].includes(difficulty)) r.settings.difficulty = difficulty;
      emitLobby(io, r);
    });
    socket.on('start_match', () => {
      const r = myRoom(); if (!r) return;
      if (me(r).id !== r.hostId) return err(socket, 'Host mattum start pannalam.');
      if (r.players.length !== 2 || !r.players.every(p => p.ready && p.team))
        return err(socket, 'Rendu perum team select + Ready aaganum.');
      r.status = 'TOSS'; r.toss = {};
      io.to(r.code).emit('toss_started', { settings: r.settings, lobby: lobbyState(r) });
    });
    socket.on('toss_choice', ({ call, choice } = {}) => {
      const r = myRoom(); if (!r || r.status !== 'TOSS') return;
      if (!['heads', 'tails'].includes(call) || !['bat', 'bowl'].includes(choice)) return err(socket, 'Invalid toss choice.');
      r.toss[me(r).id] = { call, choice };
      if (Object.keys(r.toss).length < 2) return;
      const flip = Math.random() < 0.5 ? 'heads' : 'tails';
      const host = r.players.find(p => p.id === r.hostId);
      const winner = r.toss[host.id].call === flip ? host : r.players.find(p => p.id !== r.hostId);
      const battingId = r.toss[winner.id].choice === 'bat' ? winner.id : r.players.find(p => p.id !== winner.id).id;
      r.status = 'IN_MATCH'; r.match = null; startInnings(r, battingId);
      io.to(r.code).emit('toss_result', { flip, winnerId: winner.id, battingId });
      io.to(r.code).emit('match_started', { state: matchState(r), lobby: lobbyState(r) });
      nextBall(io, r);
    });
    socket.on('submit_delivery', ({ ballId, delivery } = {}) => {
      const r = myRoom(); if (!r || r.status !== 'IN_MATCH' || !r.match) return;
      const m = r.match;
      if (me(r).id !== m.bowlingId) return err(socket, 'Nee bowler illa.');
      if (ballId !== m.ballId || m.delivery) return err(socket, 'Duplicate / wrong ball.');
      if (!['pace', 'spin', 'yorker', 'bouncer'].includes(delivery)) return err(socket, 'Invalid delivery.');
      m.delivery = { delivery }; socket.emit('input_locked', { ballId });
      if (m.shot) applyBall(io, r);
    });
    socket.on('submit_shot', ({ ballId, shot, direction, timing } = {}) => {
      const r = myRoom(); if (!r || r.status !== 'IN_MATCH' || !r.match) return;
      const m = r.match;
      if (me(r).id !== m.battingId) return err(socket, 'Nee batsman illa.');
      if (ballId !== m.ballId || m.shot) return err(socket, 'Duplicate / wrong ball.');
      if (!['defensive', 'normal', 'lofted'].includes(shot)) return err(socket, 'Invalid shot.');
      m.shot = { shot, direction: String(direction || '').slice(0, 20),
        timing: ['early', 'good', 'perfect', 'late'].includes(timing) ? timing : 'good' };
      socket.emit('input_locked', { ballId });
      if (m.delivery) applyBall(io, r);
    });
    socket.on('request_rematch', () => {
      const r = myRoom(); if (!r || r.status !== 'FINISHED') return;
      r.rematch.add(me(r).id);
      io.to(r.code).emit('rematch_requested', { playerId: me(r).id });
      if (r.rematch.size === 2) {
        r.rematch.clear(); r.match = null; r.status = 'WAITING';
        r.players.forEach(p => p.ready = false); r.expiresAt = Date.now() + LOBBY_TTL_MS;
        emitLobby(io, r);
      }
    });
    socket.on('leave_room', () => {
      const r = myRoom(); if (!r) return;
      io.to(r.code).emit('opponent_left', { playerId: me(r).id });
      if (r.status === 'WAITING' || r.status === 'FINISHED') rooms.delete(r.code);
    });
    socket.on('disconnect', () => {
      const r = myRoom(); if (!r) return;
      const p = me(r); p.connected = false;
      io.to(r.code).emit('opponent_disconnected', { playerId: p.id, graceMs: RECONNECT_GRACE_MS });
      emitLobby(io, r);
      if (r.status === 'IN_MATCH') {
        r.graceTimer = setTimeout(() => {
          if (p.connected) return;
          r.status = 'FINISHED';
          const winner = r.players.find(x => x.id !== p.id);
          io.to(r.code).emit('match_finished', { winnerId: winner && winner.id, forfeit: true, state: matchState(r) });
        }, RECONNECT_GRACE_MS);
      } else if (r.status === 'WAITING' && p.id === r.hostId) {
        r.graceTimer = setTimeout(() => { if (!p.connected) rooms.delete(r.code); }, RECONNECT_GRACE_MS);
      }
    });
  });
  // lobby expiry sweep
  setInterval(() => { for (const [c, r] of rooms) if (r.status === 'WAITING' && Date.now() > r.expiresAt) rooms.delete(c); }, 60000).unref();
  return { httpServer, io, rooms };
}
if (require.main === module) {
  const { httpServer } = createServer();
  httpServer.listen(PORT, () => console.log('Private room server listening on', PORT, 'teams', TEAMS.length));
}
module.exports = { createServer, TEAMS };

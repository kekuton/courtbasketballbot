const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.COURT_DATA_DIR || path.join(ROOT, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'games.json');
const PORT = Number(process.env.PORT || 8080);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const MAX_AUTH_AGE = 12 * 60 * 60;
const COURT_IDS = new Set(['gorky', 'kristall', 'school8', 'school3', 'school11', 'school14', 'school23', 'amurskaya']);
const FORMATS = new Set(['3×3', '5×5', 'Броски']);

let writes = Promise.resolve();

async function readGames() {
  try { return JSON.parse(await fs.readFile(DATA_FILE, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function updateGames(mutator) {
  const task = writes.then(async () => {
    const games = await readGames();
    const result = await mutator(games);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = `${DATA_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(games, null, 2), { mode: 0o600 });
    await fs.rename(temp, DATA_FILE);
    return result;
  });
  writes = task.catch(() => {});
  return task;
}

function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN) throw Object.assign(new Error('TELEGRAM_BOT_TOKEN is not configured'), { status: 503 });
  if (!initData || initData.length > 10_000) throw Object.assign(new Error('Missing Telegram init data'), { status: 401 });
  const params = new URLSearchParams(initData);
  const suppliedHash = params.get('hash');
  if (!suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash)) throw Object.assign(new Error('Invalid Telegram signature'), { status: 401 });
  params.delete('hash');
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const actualHash = Buffer.from(suppliedHash, 'hex');
  if (actualHash.length !== expectedHash.length || !crypto.timingSafeEqual(actualHash, expectedHash)) {
    throw Object.assign(new Error('Invalid Telegram signature'), { status: 401 });
  }
  const authDate = Number(params.get('auth_date'));
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (!Number.isFinite(authDate) || age < -60 || age > MAX_AUTH_AGE) throw Object.assign(new Error('Telegram login expired; reopen the app'), { status: 401 });
  let user;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !Number.isSafeInteger(Number(user.id))) throw Object.assign(new Error('Telegram user is missing'), { status: 401 });
  return { id: String(user.id), name: String(user.first_name || 'Игрок').slice(0, 64) };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 32_000) reject(Object.assign(new Error('Request too large'), { status: 413 })); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

function cleanGame(game) {
  return { id: game.id, courtId: game.courtId, time: game.time, format: game.format, capacity: game.capacity, players: game.players };
}

async function api(req, res, url) {
  if (!BOT_TOKEN) return sendJson(res, 503, { error: 'Server needs TELEGRAM_BOT_TOKEN' });
  let user;
  try { user = verifyTelegramInitData(req.headers['x-telegram-init-data']); }
  catch (error) { return sendJson(res, error.status || 401, { error: error.message }); }

  if (req.method === 'GET' && url.pathname === '/api/games') {
    const games = (await readGames()).filter(game => game.time > Date.now()).sort((a, b) => a.time - b.time).map(cleanGame);
    return sendJson(res, 200, { games, user });
  }

  if (req.method === 'POST' && url.pathname === '/api/games') {
    const body = await readBody(req);
    const time = Number(body.time), capacity = Number(body.capacity);
    if (!COURT_IDS.has(body.courtId) || !FORMATS.has(body.format) || !Number.isInteger(capacity) || capacity < 2 || capacity > 20 || !Number.isFinite(time) || time < Date.now() + 60_000 || time > Date.now() + 30 * 24 * 60 * 60 * 1000) {
      return sendJson(res, 400, { error: 'Invalid game details' });
    }
    const game = { id: crypto.randomUUID(), courtId: body.courtId, time, format: body.format, capacity, createdBy: user.id, players: [user.id], createdAt: Date.now() };
    await updateGames(games => games.push(game));
    return sendJson(res, 201, { game: cleanGame(game) });
  }

  const match = url.pathname.match(/^\/api\/games\/([\w-]+)\/(join|leave)$/);
  if (req.method === 'POST' && match) {
    let result;
    const status = await updateGames(games => {
      const game = games.find(item => item.id === match[1]);
      if (!game || game.time <= Date.now()) return 404;
      if (match[2] === 'join') {
        if (!game.players.includes(user.id)) {
          if (game.players.length >= game.capacity) return 409;
          game.players.push(user.id);
        }
      } else game.players = game.players.filter(id => id !== user.id);
      result = cleanGame(game);
      return 200;
    });
    if (status !== 200) return sendJson(res, status, { error: status === 409 ? 'Game is full' : 'Game not found' });
    return sendJson(res, 200, { game: result });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
    let pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.resolve(ROOT, `.${pathname}`);
    if (!file.startsWith(`${ROOT}${path.sep}`) || file.startsWith(`${DATA_DIR}${path.sep}`)) return sendJson(res, 403, { error: 'Forbidden' });
    const content = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    res.end(content);
  } catch (error) {
    if (error.code === 'ENOENT') return sendJson(res, 404, { error: 'Not found' });
    console.error(error);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.status ? error.message : 'Server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`COURT server listening on :${PORT}`));

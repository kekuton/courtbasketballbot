const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.COURT_DATA_DIR || path.join(ROOT, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'games.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat-messages.json');
const NOTIFICATIONS_FILE = path.join(DATA_DIR, 'notifications.json');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');
const PLAYER_NAMES_FILE = path.join(DATA_DIR, 'player-names.json');
const BLOCKS_FILE = path.join(DATA_DIR, 'chat-blocks.json');
const REPORTS_FILE = path.join(DATA_DIR, 'chat-reports.json');
const TEAMS_FILE = path.join(DATA_DIR, 'teams.json');
const TEAM_MATCHES_FILE = path.join(DATA_DIR, 'team-matches.json');
const CHECKINS_FILE = path.join(DATA_DIR, 'checkins.json');
const SUBSCRIPTIONS_FILE = path.join(DATA_DIR, 'court-subscriptions.json');
const PROFILE_COVERS_DIR = path.join(DATA_DIR, 'profile-covers');
const CHECKIN_TTL = 2 * 60 * 60 * 1000;
const RECRUIT_COOLDOWN = 30 * 60 * 1000;
const WAITLIST_OFFER_TTL = 10 * 60 * 1000;
const RSVP_REQUEST_WINDOW = 2 * 60 * 60 * 1000;
const RSVP_REMINDER_WINDOW = 90 * 60 * 1000;
const RSVP_CONFIRMATION_CUTOFF = 60 * 60 * 1000;
const INITIAL_PLAYER_OVERALL = 60;
const MAX_PLAYER_OVERALL = 99;
const SEASON_XP_PER_GAME = 100;
const SEASON_XP_WIN_BONUS = 50;
const SEASON_XP_PER_LEVEL = 500;
const INITIAL_TEAM_ELO = 1000;
const TEAM_ELO_K = 32;
const TEAM_RATING_MIN_MATCHES = 3;
const ARCHETYPES = new Set(['Снайпер', 'Плеймейкер', 'Защитник', 'Атлет', 'Универсал']);
const SEASON_YEAR_FORMATTER = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Sakhalin', year: 'numeric' });
const SAKHALIN_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Sakhalin', year: 'numeric', month: '2-digit', day: '2-digit' });
const MAX_PROFILE_COVER_BYTES = 1_000_000;
const MAX_PROFILE_COVER_WIDTH = 1600;
const MAX_PROFILE_COVER_HEIGHT = 1080;
const CHECKIN_FORMATS = new Set(['Просто бросаю', '3×3', '5×5']);
const PORT = Number(process.env.PORT || 8080);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const MAX_AUTH_AGE = 12 * 60 * 60;
const COURT_IDS = new Set(['zelenka', 'kristall', 'school8', 'school3']);
const FORMATS = new Set(['1×1', '2×2', '3×3', '4×4', '5×5', 'Броски']);
const MATCH_CAPACITIES = { '1×1': 2, '2×2': 4, '3×3': 6, '4×4': 8, '5×5': 10 };
const COURT_LABELS = { zelenka: 'площадка «Зелёнка»', kristall: 'Дворец спорта «Кристалл»', school8: 'площадка СОШ №8', school3: 'площадка СОШ №3' };

function cleanTelegramPhotoUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 't.me' && url.pathname.startsWith('/i/userpic/') ? url.href : '';
  } catch { return ''; }
}

let writes = Promise.resolve();
const chatRate = new Map();
let reminderScanRunning = false;
let recruitmentScanRunning = false;
let waitlistScanRunning = false;
let confirmationScanPromise = null;

async function readJsonFile(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

function saveJsonFile(file, value) {
  const task = writes.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
  });
  writes = task.catch(() => {});
  return task;
}

function readImageBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
      } else chunks.push(chunk);
    });
    req.on('end', () => tooLarge
      ? reject(Object.assign(new Error('Изображение слишком большое'), { status: 413 }))
      : resolve(Buffer.concat(chunks, size)));
    req.on('error', reject);
  });
}

function jpegDimensions(image) {
  if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8 || image[image.length - 2] !== 0xff || image[image.length - 1] !== 0xd9) return null;
  const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2, dimensions = null;
  while (offset < image.length) {
    if (image[offset] !== 0xff) return null;
    while (image[offset] === 0xff) offset++;
    const marker = image[offset++];
    if (marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > image.length) return null;
    const length = image.readUInt16BE(offset);
    if (length < 2 || offset + length > image.length) return null;
    if (marker === 0xda) return dimensions;
    if (frameMarkers.has(marker)) {
      if (length < 7) return null;
      dimensions = { width: image.readUInt16BE(offset + 5), height: image.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  return null;
}

function profileCoverPath(userId, coverImageId) {
  return path.join(PROFILE_COVERS_DIR, `${userId}-${coverImageId}.jpg`);
}

function cleanProfileCovers(userId, keepIds) {
  const task = writes.then(() => cleanProfileCoversNow(userId, keepIds));
  writes = task.catch(() => {});
  return task;
}

async function saveProfileCover(userId, image) {
  const coverImageId = crypto.randomBytes(16).toString('hex');
  const task = writes.then(async () => {
    const dimensions = jpegDimensions(image);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1 ||
        dimensions.width > MAX_PROFILE_COVER_WIDTH || dimensions.height > MAX_PROFILE_COVER_HEIGHT) {
      throw Object.assign(new Error('Не удалось обработать изображение обложки'), { status: 400 });
    }
    await fs.mkdir(PROFILE_COVERS_DIR, { recursive: true, mode: 0o700 });
    await fs.writeFile(profileCoverPath(userId, coverImageId), image, { flag: 'wx', mode: 0o600 });
    const profiles = await readJsonFile(PROFILES_FILE, {});
    await cleanProfileCoversNow(userId, [coverImageId, profiles[userId]?.coverImageId]);
    return coverImageId;
  });
  writes = task.catch(() => {});
  return task;
}

async function cleanProfileCoversNow(userId, keepIds) {
  let files;
  try { files = await fs.readdir(PROFILE_COVERS_DIR); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const keep = new Set(keepIds.filter(id => /^[a-f0-9]{32}$/.test(id)).map(id => `${userId}-${id}.jpg`));
  await Promise.all(files.filter(file => new RegExp(`^${userId}-[a-f0-9]{32}\\.jpg$`).test(file) && !keep.has(file))
    .map(file => fs.unlink(path.join(PROFILE_COVERS_DIR, file))));
}

// Keep the read, mutation and atomic replacement in the same queue.
function updateStore(file, fallback, mutator) {
  const task = writes.then(async () => {
    const value = await readJsonFile(file, fallback);
    const result = await mutator(value);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
    return result;
  });
  writes = task.catch(() => {});
  return task;
}

async function activitySnapshot(userId) {
  const [checkins, profiles] = await Promise.all([
    readJsonFile(CHECKINS_FILE, {}), readJsonFile(PROFILES_FILE, {})
  ]);
  const now = Date.now();
  const players = Object.entries(checkins).filter(([, entry]) => entry.expiresAt > now && COURT_IDS.has(entry.courtId));
  return {
    serverTime: now,
    mine: checkins[userId]?.expiresAt > now ? checkins[userId] : null,
    courts: [...COURT_IDS].map(courtId => {
      const present = players.filter(([, entry]) => entry.courtId === courtId).map(([id, entry]) => ({
        userId: id, name: profiles[id]?.nickname || entry.name || 'Игрок',
        format: entry.format, updatedAt: entry.updatedAt, expiresAt: entry.expiresAt
      })).sort((a, b) => b.updatedAt - a.updatedAt);
      return { courtId, players: present };
    })
  };
}

async function updateTeams(mutator) {
  const task = writes.then(async () => {
    const teams = await readJsonFile(TEAMS_FILE, []);
    const result = await mutator(teams);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = `${TEAMS_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(teams, null, 2), { mode: 0o600 });
    await fs.rename(temp, TEAMS_FILE);
    return result;
  });
  writes = task.catch(() => {});
  return task;
}

function teamCapacity(team) {
  return Number.isInteger(team.capacity) && team.capacity >= 2 && team.capacity <= 50 ? team.capacity : 50;
}

function playerDisplayName(id, profiles, names = {}) {
  const nickname = profiles[id]?.nickname;
  if (typeof nickname === 'string' && nickname.trim()) return nickname.trim();
  const name = names[id];
  return typeof name === 'string' && name.trim() ? name.trim() : 'Игрок COURT';
}

async function rememberPlayerName(user) {
  const name = typeof user.name === 'string' ? user.name.trim().slice(0, 100) : '';
  if (!name) return;
  const saved = await readJsonFile(PLAYER_NAMES_FILE, {});
  if (saved[user.id] === name) return;
  await updateStore(PLAYER_NAMES_FILE, {}, names => { names[user.id] = name; });
}

function cleanTeam(team, userId) {
  return { id: team.id, name: team.name, description: team.description, createdBy: team.createdBy, members: team.members.length, capacity: teamCapacity(team), isMember: team.members.includes(userId) };
}

function sakhalinDate(timestamp = Date.now()) {
  const parts = Object.fromEntries(SAKHALIN_DATE_FORMATTER.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function validateTeamMatchDate(value, now = Date.now()) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value || value > sakhalinDate(now)) return null;
  return { playedOn: value, season: Number(value.slice(0, 4)) };
}

function calculateTeamElo(matches) {
  const ratingsBySeason = new Map();
  const snapshots = new Map();
  const completed = matches.filter(match => match.status === 'confirmed')
    .sort((a, b) => (a.playedOn < b.playedOn ? -1 : a.playedOn > b.playedOn ? 1 : 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const match of completed) {
    let ratings = ratingsBySeason.get(match.season);
    if (!ratings) {
      ratings = new Map();
      ratingsBySeason.set(match.season, ratings);
    }
    const [teamA, teamB] = match.teamIds;
    const beforeA = ratings.get(teamA) ?? INITIAL_TEAM_ELO;
    const beforeB = ratings.get(teamB) ?? INITIAL_TEAM_ELO;
    const scoreA = match.reports[teamA].scoreFor;
    const scoreB = match.reports[teamB].scoreFor;
    const expectedA = 1 / (1 + 10 ** ((beforeB - beforeA) / 400));
    const actualA = scoreA === scoreB ? 0.5 : scoreA > scoreB ? 1 : 0;
    const delta = Math.round(TEAM_ELO_K * (actualA - expectedA));
    const afterA = beforeA + delta;
    const afterB = beforeB - delta;
    ratings.set(teamA, afterA);
    ratings.set(teamB, afterB);
    snapshots.set(match.id, { [teamA]: { before: beforeA, after: afterA }, [teamB]: { before: beforeB, after: afterB } });
  }
  return { ratingsBySeason, snapshots, completed };
}

function teamStandings(teams, matches, season) {
  const { ratingsBySeason, snapshots, completed } = calculateTeamElo(matches);
  const stats = new Map(teams.map(team => [team.id, {
    teamId: team.id, name: team.name, matches: 0, wins: 0, losses: 0, draws: 0,
    rating: ratingsBySeason.get(season)?.get(team.id) ?? INITIAL_TEAM_ELO
  }]));
  for (const match of completed) {
    if (match.season !== season) continue;
    const [teamA, teamB] = match.teamIds;
    const scoreA = match.reports[teamA].scoreFor;
    const scoreB = match.reports[teamB].scoreFor;
    const a = stats.get(teamA), b = stats.get(teamB);
    if (!a || !b) continue;
    a.matches++; b.matches++;
    if (scoreA === scoreB) { a.draws++; b.draws++; }
    else if (scoreA > scoreB) { a.wins++; b.losses++; }
    else { a.losses++; b.wins++; }
    a.rating = snapshots.get(match.id)[teamA].after;
    b.rating = snapshots.get(match.id)[teamB].after;
  }
  return [...stats.values()].map(team => ({ ...team, eligible: team.matches >= TEAM_RATING_MIN_MATCHES }))
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.rating - a.rating || b.matches - a.matches || b.wins - a.wins || a.name.localeCompare(b.name, 'ru'));
}

function cleanTeamMatch(match, userId, teamsById) {
  const teamA = teamsById.get(match.teamIds[0]), teamB = teamsById.get(match.teamIds[1]);
  const captainIds = [teamA?.createdBy, teamB?.createdBy];
  const isCaptain = captainIds.includes(userId);
  if (match.status !== 'confirmed' && match.status !== 'cancelled' && !isCaptain) return null;
  const clean = {
    id: match.id, teamIds: match.teamIds,
    teams: match.teamIds.map(id => ({ id, name: teamsById.get(id)?.name || 'Команда' })),
    playedOn: match.playedOn, season: match.season, status: match.status,
    createdAt: match.createdAt, confirmedAt: match.confirmedAt || null
  };
  if (match.status === 'confirmed') {
    clean.score = { [match.teamIds[0]]: match.reports[match.teamIds[0]].scoreFor, [match.teamIds[1]]: match.reports[match.teamIds[1]].scoreFor };
    clean.eloSnapshot = match.eloSnapshot;
  } else if (isCaptain) {
    const myTeamId = teamA?.createdBy === userId ? teamA.id : teamB?.createdBy === userId ? teamB.id : null;
    clean.myTeamId = myTeamId;
    clean.myReport = myTeamId && match.reports[myTeamId] ? {
      scoreFor: match.reports[myTeamId].scoreFor,
      scoreAgainst: match.reports[myTeamId].scoreAgainst
    } : null;
    clean.opponentReported = match.teamIds.some(id => id !== myTeamId && Boolean(match.reports[id]));
    if (match.status === 'disputed') {
      clean.reports = Object.fromEntries(match.teamIds.filter(id => match.reports[id]).map(id => [id, {
        scoreFor: match.reports[id].scoreFor, scoreAgainst: match.reports[id].scoreAgainst
      }]));
    }
  }
  return clean;
}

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

async function migrateLegacyCourtReferences() {
  await updateGames(games => {
    for (const game of games) if (game.courtId === 'gorky') game.courtId = 'zelenka';
  });
  await updateStore(CHECKINS_FILE, {}, checkins => {
    for (const entry of Object.values(checkins)) if (entry?.courtId === 'gorky') entry.courtId = 'zelenka';
  });
  await updateStore(SUBSCRIPTIONS_FILE, {}, subscriptions => {
    for (const [userId, courtIds] of Object.entries(subscriptions)) {
      if (Array.isArray(courtIds) && courtIds.includes('gorky')) {
        subscriptions[userId] = [...new Set(courtIds.map(courtId => courtId === 'gorky' ? 'zelenka' : courtId))];
      }
    }
  });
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
  return { id: String(user.id), name: String(user.first_name || 'Игрок').slice(0, 64), username: /^[a-zA-Z0-9_]{5,32}$/.test(user.username || '') ? user.username : '', photoUrl: cleanTelegramPhotoUrl(user.photo_url) };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 32_000) reject(Object.assign(new Error('Request too large'), { status: 413 })); });
    req.on('end', () => { try {
      const body = data ? JSON.parse(data) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body');
      resolve(body);
    } catch { reject(Object.assign(new Error('Invalid JSON object'), { status: 400 })); } });
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

function cleanGame(game, userId) {
  const waitlist = Array.isArray(game.waitlist) ? game.waitlist : [];
  const waitlistOffer = game.waitlistOffer?.userId === userId ? game.waitlistOffer : null;
  const reservedSeats = game.waitlistOffer?.expiresAt > Date.now() ? 1 : 0;
  const confirmations = game.confirmations && typeof game.confirmations === 'object' && !Array.isArray(game.confirmations) ? game.confirmations : {};
  const confirmationStatus = userId ? confirmations[userId]?.status || null : null;
  const confirmationSummary = userId === game.createdBy ? {
    confirmed: game.players.filter(id => confirmations[id]?.status === 'confirmed').length,
    pending: game.players.filter(id => confirmations[id]?.status === 'pending').length,
    notRequested: game.players.filter(id => !['confirmed', 'pending'].includes(confirmations[id]?.status)).length,
    removed: Object.values(confirmations).filter(entry => ['declined', 'expired'].includes(entry?.status)).length,
    freeSeats: Math.max(0, game.capacity - game.players.length - reservedSeats),
    waitlistCount: waitlist.length,
    reservedUntil: reservedSeats ? game.waitlistOffer.expiresAt : null
  } : null;
  return {
    id: game.id, courtId: game.courtId, time: game.time, format: game.format,
    capacity: game.capacity, players: game.players, createdBy: game.createdBy,
    confirmationStatus, confirmationSummary,
    recruiting: Boolean(game.recruitment?.active && gameIsOpen(game) && game.players.length + reservedSeats < game.capacity),
    recruitAvailableAt: game.lastRecruitAt ? game.lastRecruitAt + RECRUIT_COOLDOWN : 0,
    waitlistCount: waitlist.length,
    waitlistPosition: userId ? waitlist.findIndex(entry => entry.userId === userId) + 1 || null : null,
    waitlistOfferExpiresAt: waitlistOffer?.expiresAt || null,
    reservedSeats
  };
}

function getPlayerRating(games, userId) {
  const wins = games.reduce((total, game) => {
    const winnerIds = game.result?.winnerIds;
    return total + (!game.cancelledAt && game.status !== 'cancelled' && game.time <= Date.now() &&
      Array.isArray(winnerIds) && winnerIds.includes(userId) ? 1 : 0);
  }, 0);
  return { overall: Math.min(MAX_PLAYER_OVERALL, INITIAL_PLAYER_OVERALL + wins), wins };
}

function gameSeasonYear(timestamp) {
  const date = new Date(Number(timestamp));
  return Number.isFinite(date.getTime()) ? Number(SEASON_YEAR_FORMATTER.format(date)) : 0;
}

function validGameStat(value) {
  return Number.isInteger(value) && value >= 0 && value <= 99 ? value : 0;
}

function getPlayerProgress(games, userId, now = Date.now()) {
  const season = gameSeasonYear(now);
  const completed = games.filter(game => !game.cancelledAt && game.status !== 'cancelled' && game.time <= now &&
    Array.isArray(game.players) && game.players.includes(userId) && Array.isArray(game.result?.winnerIds));
  const seasonGames = completed.filter(game => gameSeasonYear(game.time) === season);
  const sumStats = matches => matches.reduce((total, game) => {
    const stats = game.result?.playerStats?.[userId] || {};
    total.points += validGameStat(stats.points);
    total.rebounds += validGameStat(stats.rebounds);
    total.assists += validGameStat(stats.assists);
    return total;
  }, { points: 0, rebounds: 0, assists: 0 });
  const seasonWins = seasonGames.filter(game => game.result.winnerIds.includes(userId)).length;
  const seasonStats = sumStats(seasonGames);
  const mvpAwards = seasonGames.filter(game => game.result?.mvpId === userId).length;
  const allTimeMvpAwards = completed.filter(game => game.result?.mvpId === userId).length;
  const xp = seasonGames.length * SEASON_XP_PER_GAME + seasonWins * SEASON_XP_WIN_BONUS;
  const badges = [
    { id: 'debut', name: 'Дебют', description: 'Заверши первый матч', unlocked: completed.length >= 1 },
    { id: 'sharpshooter', name: 'Снайпер', description: 'Набери 10+ очков за матч', unlocked: completed.some(game => validGameStat(game.result?.playerStats?.[userId]?.points) >= 10) },
    { id: 'playmaker', name: 'Плеймейкер', description: 'Сделай 5+ передач за матч', unlocked: completed.some(game => validGameStat(game.result?.playerStats?.[userId]?.assists) >= 5) },
    { id: 'rebounder', name: 'На щите', description: 'Возьми 5+ подборов за матч', unlocked: completed.some(game => validGameStat(game.result?.playerStats?.[userId]?.rebounds) >= 5) },
    { id: 'mvp', name: 'MVP', description: 'Получи награду MVP', unlocked: allTimeMvpAwards > 0 }
  ];
  return {
    season, games: seasonGames.length, wins: seasonWins,
    ...seasonStats, mvpAwards, xp,
    level: 1 + Math.floor(xp / SEASON_XP_PER_LEVEL),
    levelProgress: xp % SEASON_XP_PER_LEVEL,
    xpPerLevel: SEASON_XP_PER_LEVEL,
    allTimeGames: completed.length, allTimeMvpAwards,
    badges: badges.map(badge => ({ ...badge, unlocked: Boolean(badge.unlocked) })),
  };
}

function getSeasonLeaderboard(games, profiles, now = Date.now()) {
  const season = gameSeasonYear(now), standings = new Map();
  for (const game of games) {
    if (game.cancelledAt || game.status === 'cancelled' || !Number.isFinite(Number(game.time)) || game.time > now || gameSeasonYear(game.time) !== season ||
        !Array.isArray(game.players) || !Array.isArray(game.result?.winnerIds)) continue;
    for (const userId of game.players) {
      if (profiles[userId]?.profileVisibility === 'closed') continue;
      const entry = standings.get(userId) || {
        name: typeof profiles[userId]?.nickname === 'string' && profiles[userId].nickname.trim() ? profiles[userId].nickname.trim() : 'Игрок COURT',
        archetype: ARCHETYPES.has(profiles[userId]?.archetype) ? profiles[userId].archetype : 'Универсал',
        games: 0, wins: 0, points: 0, xp: 0
      };
      entry.games++;
      if (game.result.winnerIds.includes(userId)) entry.wins++;
      entry.points += validGameStat(game.result?.playerStats?.[userId]?.points);
      entry.xp += SEASON_XP_PER_GAME + (game.result.winnerIds.includes(userId) ? SEASON_XP_WIN_BONUS : 0);
      standings.set(userId, entry);
    }
  }
  return [...standings.values()]
    .sort((a, b) => b.xp - a.xp || b.wins - a.wins || b.points - a.points || a.name.localeCompare(b.name, 'ru'))
    .slice(0, 10)
    .map((entry, index) => ({ rank: index + 1, ...entry, level: 1 + Math.floor(entry.xp / SEASON_XP_PER_LEVEL) }));
}

function gameIsOpen(game, now = Date.now()) {
  return game.time > now && !game.cancelledAt && game.status !== 'cancelled';
}

function isBlocked(blocks, userId, organizerId) {
  return (blocks[userId] || []).includes(organizerId) || (blocks[organizerId] || []).includes(userId);
}

function advanceWaitlist(game, blocks, now = Date.now()) {
  game.waitlist = Array.isArray(game.waitlist)
    ? game.waitlist.filter(entry => entry && typeof entry.userId === 'string')
    : [];
  if (!gameIsOpen(game, now)) {
    game.waitlist = [];
    game.waitlistOffer = null;
    return null;
  }

  const offer = game.waitlistOffer;
  if (offer) {
    const queued = game.waitlist.some(entry => entry.userId === offer.userId);
    if (!Number.isFinite(offer.expiresAt) || offer.expiresAt <= now || !queued || game.players.includes(offer.userId) || isBlocked(blocks, offer.userId, game.createdBy)) {
      game.waitlist = game.waitlist.filter(entry => entry.userId !== offer.userId);
      game.waitlistOffer = null;
    } else if (game.players.length < game.capacity) {
      return offer;
    } else {
      game.waitlistOffer = null;
      return null;
    }
  }

  if (game.players.length >= game.capacity) return null;
  while (game.waitlist.length) {
    const next = game.waitlist[0];
    if (game.players.includes(next.userId) || next.userId === game.createdBy || isBlocked(blocks, next.userId, game.createdBy)) {
      game.waitlist.shift();
      continue;
    }
    game.waitlistOffer = { userId: next.userId, offeredAt: now, expiresAt: now + WAITLIST_OFFER_TTL };
    return game.waitlistOffer;
  }
  game.waitlistOffer = null;
  return null;
}

function initializePlayerConfirmation(game, userId, now = Date.now()) {
  if (!game.confirmations || typeof game.confirmations !== 'object' || Array.isArray(game.confirmations)) game.confirmations = {};
  const existing = game.confirmations[userId];
  if (existing?.status === 'confirmed' || existing?.status === 'pending') return existing;

  const remaining = game.time - now;
  if (remaining <= RSVP_CONFIRMATION_CUTOFF) {
    return game.confirmations[userId] = { status: 'confirmed', confirmedAt: now, reason: 'joined-after-cutoff' };
  }
  if (remaining <= RSVP_REQUEST_WINDOW) {
    return game.confirmations[userId] = { status: 'pending', requestedAt: now };
  }
  delete game.confirmations[userId];
  return null;
}

const courtPlus = require('./court-plus')({ dataDir: DATA_DIR, botToken: BOT_TOKEN, readJsonFile, updateStore, readGames, sendJson, readBody });

async function api(req, res, url) {
  if (!BOT_TOKEN) return sendJson(res, 503, { error: 'Server needs TELEGRAM_BOT_TOKEN' });
  let user;
  try { user = verifyTelegramInitData(req.headers['x-telegram-init-data']); }
  catch (error) { return sendJson(res, error.status || 401, { error: error.message }); }

  await rememberPlayerName(user);
  if (await courtPlus.api(req, res, url, user)) return;

  if (req.method === 'GET' && url.pathname === '/api/activity') {
    return sendJson(res, 200, await activitySnapshot(user.id));
  }

  if (url.pathname === '/api/checkin' && req.method === 'POST') {
    const body = await readBody(req);
    if (!COURT_IDS.has(body.courtId) || !CHECKIN_FORMATS.has(body.format)) {
      return sendJson(res, 400, { error: 'Выбери площадку и формат игры' });
    }
    await updateStore(CHECKINS_FILE, {}, checkins => {
      const now = Date.now();
      for (const [id, entry] of Object.entries(checkins)) if (entry.expiresAt <= now) delete checkins[id];
      checkins[user.id] = { courtId: body.courtId, format: body.format, name: user.name, updatedAt: now, expiresAt: now + CHECKIN_TTL };
    });
    return sendJson(res, 200, await activitySnapshot(user.id));
  }

  if (url.pathname === '/api/checkin' && req.method === 'DELETE') {
    await updateStore(CHECKINS_FILE, {}, checkins => { delete checkins[user.id]; });
    return sendJson(res, 200, await activitySnapshot(user.id));
  }

  if (url.pathname === '/api/court-subscriptions' && req.method === 'GET') {
    const subscriptions = await readJsonFile(SUBSCRIPTIONS_FILE, {});
    return sendJson(res, 200, { courtIds: subscriptions[user.id] || [] });
  }

  if (url.pathname === '/api/court-subscriptions' && req.method === 'POST') {
    const body = await readBody(req);
    if (!COURT_IDS.has(body.courtId) || typeof body.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'Некорректная подписка' });
    }
    const courtIds = await updateStore(SUBSCRIPTIONS_FILE, {}, subscriptions => {
      const ids = new Set(subscriptions[user.id] || []);
      if (body.enabled) ids.add(body.courtId); else ids.delete(body.courtId);
      subscriptions[user.id] = [...ids];
      return subscriptions[user.id];
    });
    return sendJson(res, 200, { courtIds });
  }

  if (req.method === 'GET' && url.pathname === '/api/chat') {
    const courtId = url.searchParams.get('courtId');
    if (courtId !== null && !COURT_IDS.has(courtId)) return sendJson(res, 400, { error: 'Неизвестная площадка' });
    const [messages, blocks, profiles] = await Promise.all([readJsonFile(CHAT_FILE, []), readJsonFile(BLOCKS_FILE, {}), readJsonFile(PROFILES_FILE, {})]);
    const blockedUsers = new Set(blocks[user.id] || []);
    const inRoom = message => courtId === null ? !message.courtId : message.courtId === courtId;
    const visibleMessages = messages.filter(message => inRoom(message) && !message.hidden && !blockedUsers.has(message.userId)).slice(-100)
      .map(message => ({ ...message, photoUrl: cleanTelegramPhotoUrl(message.photoUrl) || cleanTelegramPhotoUrl(profiles[message.userId]?.photoUrl) }));
    return sendJson(res, 200, { messages: visibleMessages });
  }

  if (req.method === 'GET' && url.pathname === '/api/chat/activity') {
    const [messages, blocks] = await Promise.all([readJsonFile(CHAT_FILE, []), readJsonFile(BLOCKS_FILE, {})]);
    const blockedUsers = new Set(blocks[user.id] || []);
    const latestByRoom = new Map();
    for (const message of messages) {
      if (message.hidden || blockedUsers.has(message.userId)) continue;
      const courtId = message.courtId || null;
      if (courtId !== null && !COURT_IDS.has(courtId)) continue;
      const roomId = courtId || 'global', previous = latestByRoom.get(roomId);
      if (!previous || message.createdAt >= previous.createdAt) {
        latestByRoom.set(roomId, { id: message.id, text: message.text, createdAt: message.createdAt });
      }
    }
    return sendJson(res, 200, { rooms: [
      { roomId: 'global', courtId: null, message: latestByRoom.get('global') || null },
      ...[...COURT_IDS].map(courtId => ({ roomId: courtId, courtId, message: latestByRoom.get(courtId) || null }))
    ] });
  }

  if (req.method === 'POST' && url.pathname === '/api/chat') {
    const body = await readBody(req);
    const courtId = body.courtId;
    if (courtId !== undefined && !COURT_IDS.has(courtId)) return sendJson(res, 400, { error: 'Неизвестная площадка' });
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return sendJson(res, 400, { error: 'Напиши сообщение' });
    const now = Date.now(), previous = chatRate.get(user.id) || 0;
    if (now - previous < 1500) return sendJson(res, 429, { error: 'Не отправляй сообщения так часто' });
    chatRate.set(user.id, now);
    let message;
    const task = writes.then(async () => {
      const messages = await readJsonFile(CHAT_FILE, []), profiles = await readJsonFile(PROFILES_FILE, {});
      message = { id: crypto.randomUUID(), userId: user.id, name: profiles[user.id]?.nickname || user.name, text, createdAt: now, ...(courtId ? { courtId } : {}), ...(user.photoUrl ? { photoUrl: user.photoUrl } : {}) };
      messages.push(message);
      const inRoom = item => courtId ? item.courtId === courtId : !item.courtId;
      const storedMessages = [...messages.filter(item => !inRoom(item)), ...messages.filter(inRoom).slice(-200)];
      await fs.mkdir(DATA_DIR, { recursive: true });
      const temp = `${CHAT_FILE}.${process.pid}.tmp`;
      await fs.writeFile(temp, JSON.stringify(storedMessages, null, 2), { mode: 0o600 });
      await fs.rename(temp, CHAT_FILE);
    });
    writes = task.catch(() => {});
    await task;
    return sendJson(res, 201, { message });
  }

  if (req.method === 'GET' && url.pathname === '/api/profile') {
    const [profiles, games] = await Promise.all([readJsonFile(PROFILES_FILE, {}), readGames()]);
    const saved = profiles[user.id];
    const profile = saved ? { ...saved, profileVisibility: saved.profileVisibility === 'closed' ? 'closed' : 'open' } : null;
    return sendJson(res, 200, { profile, photoUrl: user.photoUrl, rating: getPlayerRating(games, user.id), progress: getPlayerProgress(games, user.id) });
  }

  if (req.method === 'POST' && url.pathname === '/api/profile/cover') {
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'image/jpeg') {
      return sendJson(res, 415, { error: 'Обложка должна быть изображением JPEG' });
    }
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > MAX_PROFILE_COVER_BYTES) {
      return sendJson(res, 413, { error: 'Изображение слишком большое' });
    }
    const image = await readImageBody(req, MAX_PROFILE_COVER_BYTES);
    if (!image.length) return sendJson(res, 400, { error: 'Выбери изображение обложки' });
    const coverImageId = await saveProfileCover(user.id, image);
    return sendJson(res, 201, { coverImageId });
  }

  if (req.method === 'POST' && url.pathname === '/api/profile') {
    const body = await readBody(req);
    const profile = { nickname: String(body.nickname || '').trim().slice(0, 32), position: String(body.position || '').slice(0, 40), level: String(body.level || '').slice(0, 24), homeCourt: COURT_IDS.has(body.homeCourt) ? body.homeCourt : '' };
    const validPositions = new Set(['Любая позиция', 'Разыгрывающий', 'Атакующий защитник', 'Лёгкий форвард', 'Тяжёлый форвард', 'Центровой']);
    const validLevels = new Set(['Начинающий', 'Любитель', 'Опытный']);
    if ((profile.position && !validPositions.has(profile.position)) || (profile.level && !validLevels.has(profile.level)) ||
        (body.archetype !== undefined && body.archetype !== '' && !ARCHETYPES.has(body.archetype))) return sendJson(res, 400, { error: 'Проверь данные профиля' });
    const saved = await updateStore(PROFILES_FILE, {}, async profiles => {
      const previous = profiles[user.id] || {};
      const interests = ['3×3', '5×5', 'Броски', 'Тренировки', 'Турниры'];
      const cover = body.cover ?? previous.cover ?? 'lines';
      if (!['lines', 'night', 'sunset', 'hardwood', 'arena', 'dawn', 'custom'].includes(cover)) throw Object.assign(new Error('Выбери обложку'), { status: 400 });
      if (body.interests !== undefined && (!Array.isArray(body.interests) || body.interests.some(value => !interests.includes(value)))) throw Object.assign(new Error('Выбери интересы из списка'), { status: 400 });
      if (body.allowContact !== undefined && typeof body.allowContact !== 'boolean') throw Object.assign(new Error('Проверь настройку сообщений'), { status: 400 });
      if (body.profileVisibility !== undefined && !['open', 'closed'].includes(body.profileVisibility)) throw Object.assign(new Error('Проверь видимость профиля'), { status: 400 });
      const coverImageId = body.coverImageId ?? previous.coverImageId ?? '';
      if (cover === 'custom') {
        if (typeof coverImageId !== 'string' || !/^[a-f0-9]{32}$/.test(coverImageId)) throw Object.assign(new Error('Загрузи изображение обложки'), { status: 400 });
        try { await fs.access(profileCoverPath(user.id, coverImageId)); }
        catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('Загрузи изображение обложки ещё раз'), { status: 400 }); throw error; }
      }
      profiles[user.id] = { ...profile,
        archetype: body.archetype ?? previous.archetype ?? '',
        bio: String(body.bio ?? previous.bio ?? '').trim().slice(0, 280),
        availability: String(body.availability ?? previous.availability ?? '').trim().slice(0, 80),
        interests: body.interests ? [...new Set(body.interests)].slice(0, 5) : previous.interests || [],
        cover, ...(cover === 'custom' ? { coverImageId } : {}), allowContact: body.allowContact ?? previous.allowContact ?? false,
        profileVisibility: body.profileVisibility ?? (previous.profileVisibility === 'closed' ? 'closed' : 'open'),
        username: user.username, photoUrl: user.photoUrl
      };
      return profiles[user.id];
    });
    await cleanProfileCovers(user.id, saved.cover === 'custom' ? [saved.coverImageId] : []);
    return sendJson(res, 200, { profile: saved });
  }

  const publicProfileMatch = url.pathname.match(/^\/api\/profiles\/(\d{1,16})$/);
  if (req.method === 'GET' && publicProfileMatch) {
    const [profiles, games] = await Promise.all([readJsonFile(PROFILES_FILE, {}), readGames()]);
    const id = publicProfileMatch[1], saved = profiles[id], isOpen = saved?.profileVisibility !== 'closed';
    const username = saved?.allowContact && /^[a-zA-Z0-9_]{5,32}$/.test(saved.username || '') ? saved.username : '';
    const publicProfile = saved ? isOpen
      ? { ...saved, username }
      : {
          nickname: typeof saved.nickname === 'string' ? saved.nickname : '',
          photoUrl: cleanTelegramPhotoUrl(saved.photoUrl) || '',
          username,
          allowContact: Boolean(saved.allowContact)
        }
      : null;
    const blocks = await readJsonFile(BLOCKS_FILE, {});
    if (publicProfile && ((blocks[user.id] || []).includes(id) || (blocks[id] || []).includes(user.id))) {
      publicProfile.username = '';
      publicProfile.allowContact = false;
    }
    const teams = await readJsonFile(TEAMS_FILE, []);
    return sendJson(res, 200, {
      userId: id, profile: publicProfile,
      rating: getPlayerRating(games, id),
      progress: isOpen ? getPlayerProgress(games, id) : null,
      teams: isOpen ? teams.filter(t => t.members.includes(id)).map(t => ({ name: t.name, members: t.members.length })) : [],
      plus: isOpen ? await courtPlus.publicStatus(id) : null
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/blocks') {
    const blocks = await readJsonFile(BLOCKS_FILE, {});
    return sendJson(res, 200, { users: blocks[user.id] || [] });
  }

  if (req.method === 'POST' && url.pathname === '/api/blocks') {
    const body = await readBody(req), target = String(body.userId || '');
    if (!/^\d{1,16}$/.test(target) || target === user.id || typeof body.blocked !== 'boolean') return sendJson(res, 400, { error: 'Некорректный игрок' });
    const users = await updateStore(BLOCKS_FILE, {}, blocks => {
      const current = new Set(blocks[user.id] || []);
      if (body.blocked) current.add(target); else current.delete(target);
      blocks[user.id] = [...current];
      return blocks[user.id];
    });
    return sendJson(res, 200, { users });
  }

  const reportMatch = url.pathname.match(/^\/api\/chat\/([\w-]+)\/report$/);
  if (req.method === 'POST' && reportMatch) {
    const messages = await readJsonFile(CHAT_FILE, []), message = messages.find(item => item.id === reportMatch[1]);
    if (!message) return sendJson(res, 404, { error: 'Сообщение уже недоступно' });
    if (message.userId === user.id) return sendJson(res, 400, { error: 'Нельзя пожаловаться на своё сообщение' });
    const reports = await readJsonFile(REPORTS_FILE, []);
    if (reports.some(report => report.messageId === message.id && report.reporterId === user.id)) return sendJson(res, 409, { error: 'Ты уже пожаловался на это сообщение' });
    reports.push({ messageId: message.id, reporterId: user.id, createdAt: Date.now() });
    const uniqueReports = new Set(reports.filter(report => report.messageId === message.id).map(report => report.reporterId));
    if (uniqueReports.size >= 3) message.hidden = true;
    await Promise.all([saveJsonFile(REPORTS_FILE, reports.slice(-1000)), saveJsonFile(CHAT_FILE, messages)]);
    return sendJson(res, 200, { hidden: Boolean(message.hidden) });
  }

  if (url.pathname === '/api/notifications' && req.method === 'GET') {
    const settings = await readJsonFile(NOTIFICATIONS_FILE, {});
    return sendJson(res, 200, { enabled: Boolean(settings[user.id]?.enabled) });
  }

  if (url.pathname === '/api/notifications' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'Некорректная настройка' });
    await updateStore(NOTIFICATIONS_FILE, {}, settings => {
      settings[user.id] = { ...(settings[user.id] || {}), enabled: body.enabled };
    });
    return sendJson(res, 200, { enabled: body.enabled });
  }

  if (req.method === 'GET' && url.pathname === '/api/teams') {
    const teams = await readJsonFile(TEAMS_FILE, []);
    return sendJson(res, 200, { teams: teams.map(team => cleanTeam(team, user.id)) });
  }

  if (req.method === 'POST' && url.pathname === '/api/teams') {
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 32);
    const description = String(body.description || '').trim().slice(0, 160);
    if (name.length < 2) return sendJson(res, 400, { error: 'Название команды должно быть не короче 2 символов' });
    const capacity = body.capacity === undefined ? 5 : body.capacity;
    if (!Number.isInteger(capacity) || capacity < 2 || capacity > 50) return sendJson(res, 400, { error: 'Размер команды должен быть целым числом от 2 до 50' });
    const team = { id: crypto.randomUUID(), name, description, capacity, createdBy: user.id, members: [user.id], createdAt: Date.now() };
    await updateTeams(teams => teams.push(team));
    return sendJson(res, 201, { team: cleanTeam(team, user.id) });
  }

  if (req.method === 'GET' && url.pathname === '/api/team-ratings') {
    const teams = await readJsonFile(TEAMS_FILE, []);
    const matches = await readJsonFile(TEAM_MATCHES_FILE, []);
    const currentSeason = gameSeasonYear(Date.now());
    const requestedSeason = url.searchParams.get('season');
    if (requestedSeason !== null && !/^\d{4}$/.test(requestedSeason)) return sendJson(res, 400, { error: 'Некорректный сезон' });
    const season = requestedSeason === null ? currentSeason : Number(requestedSeason);
    const seasons = [...new Set([currentSeason, ...matches.filter(match => match.status === 'confirmed').map(match => match.season)])].sort((a, b) => b - a);
    return sendJson(res, 200, {
      season, seasons, today: sakhalinDate(), initialElo: INITIAL_TEAM_ELO, kFactor: TEAM_ELO_K, minimumMatches: TEAM_RATING_MIN_MATCHES,
      standings: teamStandings(teams, matches, season)
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/team-matches') {
    const requestedSeason = url.searchParams.get('season');
    if (requestedSeason !== null && !/^\d{4}$/.test(requestedSeason)) return sendJson(res, 400, { error: 'Некорректный сезон' });
    const [teams, matches] = await Promise.all([readJsonFile(TEAMS_FILE, []), readJsonFile(TEAM_MATCHES_FILE, [])]);
    const teamsById = new Map(teams.map(team => [team.id, team]));
    const filtered = matches.filter(match => requestedSeason === null || match.season === Number(requestedSeason))
      .sort((a, b) => b.playedOn.localeCompare(a.playedOn) || b.createdAt - a.createdAt);
    return sendJson(res, 200, { matches: filtered.map(match => cleanTeamMatch(match, user.id, teamsById)).filter(Boolean) });
  }

  if (req.method === 'POST' && url.pathname === '/api/team-matches') {
    const body = await readBody(req);
    const id = typeof body.id === 'string' ? body.id : '';
    const teamId = typeof body.teamId === 'string' ? body.teamId : '';
    const opponentTeamId = typeof body.opponentTeamId === 'string' ? body.opponentTeamId : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
        !teamId || !opponentTeamId || teamId === opponentTeamId ||
        !Number.isInteger(body.scoreFor) || body.scoreFor < 0 || body.scoreFor > 300 ||
        !Number.isInteger(body.scoreAgainst) || body.scoreAgainst < 0 || body.scoreAgainst > 300) {
      return sendJson(res, 400, { error: 'Проверь команды, ID матча и счёт от 0 до 300' });
    }
    const suppliedDate = body.playedOn === undefined ? null : validateTeamMatchDate(body.playedOn);
    if (body.playedOn !== undefined && !suppliedDate) return sendJson(res, 400, { error: 'Укажи корректную дату матча не позднее сегодняшнего дня на Сахалине' });
    const result = await updateStore(TEAM_MATCHES_FILE, [], async matches => {
      const teams = await readJsonFile(TEAMS_FILE, []);
      const team = teams.find(item => item.id === teamId);
      const opponent = teams.find(item => item.id === opponentTeamId);
      if (!team || !opponent) return { status: 404 };
      if (team.createdBy !== user.id) return { status: 403 };
      if (team.createdBy === opponent.createdBy) return { status: 400 };
      const teamIds = [teamId, opponentTeamId].sort();
      const teamsById = new Map(teams.map(item => [item.id, item]));
      let match = matches.find(item => item.id === id);
      if (match && (match.teamIds[0] !== teamIds[0] || match.teamIds[1] !== teamIds[1] ||
          (suppliedDate && suppliedDate.playedOn !== match.playedOn))) return { status: 409 };
      if (!match) {
        if (!suppliedDate) return { status: 400 };
        match = {
          id, teamIds, playedOn: suppliedDate.playedOn, season: suppliedDate.season,
          createdAt: Date.now(), status: 'pending', reports: {}, reportHistory: []
        };
        matches.push(match);
      }
      const previous = match.reports[teamId];
      if (previous?.scoreFor === body.scoreFor && previous?.scoreAgainst === body.scoreAgainst) {
        return { status: 200, match: cleanTeamMatch(match, user.id, teamsById), duplicate: true };
      }
      if (match.status !== 'pending' && match.status !== 'disputed') return { status: 409 };
      const now = Date.now();
      if (!previous || previous.scoreFor !== body.scoreFor || previous.scoreAgainst !== body.scoreAgainst) {
        match.reportHistory.push({ teamId, userId: user.id, scoreFor: body.scoreFor, scoreAgainst: body.scoreAgainst, submittedAt: now });
      }
      match.reports[teamId] = { scoreFor: body.scoreFor, scoreAgainst: body.scoreAgainst, submittedBy: user.id, submittedAt: now };
      match.updatedAt = now;
      if (match.reports[teamIds[0]] && match.reports[teamIds[1]]) {
        const reportA = match.reports[teamIds[0]], reportB = match.reports[teamIds[1]];
        match.status = reportA.scoreFor === reportB.scoreAgainst && reportA.scoreAgainst === reportB.scoreFor ? 'confirmed' : 'disputed';
        if (match.status === 'confirmed') {
          match.confirmedAt = now;
          const { snapshots } = calculateTeamElo(matches);
          for (const confirmed of matches) if (confirmed.status === 'confirmed') confirmed.eloSnapshot = snapshots.get(confirmed.id);
        }
      } else {
        match.status = 'pending';
      }
      return { status: 200, match: cleanTeamMatch(match, user.id, teamsById), duplicate: false };
    });
    if (result.status !== 200) {
      const messages = { 400: 'Некорректный матч или дата', 403: 'Подтвердить счёт может только создатель своей команды', 404: 'Одна из команд не найдена', 409: 'ID уже относится к другому или закрытому матчу' };
      return sendJson(res, result.status, { error: messages[result.status] });
    }
    return sendJson(res, 200, { match: result.match, duplicate: result.duplicate });
  }

  const teamMatchCancel = url.pathname.match(/^\/api\/team-matches\/([0-9a-f-]+)\/cancel$/i);
  if (req.method === 'POST' && teamMatchCancel) {
    const result = await updateStore(TEAM_MATCHES_FILE, [], async matches => {
      const match = matches.find(item => item.id === teamMatchCancel[1]);
      if (!match) return { status: 404 };
      const teams = await readJsonFile(TEAMS_FILE, []);
      const teamsById = new Map(teams.map(team => [team.id, team]));
      if (!match.teamIds.some(teamId => teamsById.get(teamId)?.createdBy === user.id)) return { status: 403 };
      if (match.status !== 'disputed') return { status: 409 };
      match.status = 'cancelled';
      match.cancelledAt = Date.now();
      match.cancelledBy = user.id;
      return { status: 200, match: cleanTeamMatch(match, user.id, teamsById) };
    });
    if (result.status !== 200) {
      const messages = { 403: 'Отменить спорный счёт может только создатель одной из команд', 404: 'Матч не найден', 409: 'Можно отменить только спорный результат' };
      return sendJson(res, result.status, { error: messages[result.status] });
    }
    return sendJson(res, 200, { match: result.match });
  }

  const rosterMatch = url.pathname.match(/^\/api\/teams\/([0-9a-f-]+)\/members$/i);
  if (req.method === 'GET' && rosterMatch) {
    const teams = await readJsonFile(TEAMS_FILE, []);
    const team = teams.find(item => item.id === rosterMatch[1]);
    if (!team) return sendJson(res, 404, { error: 'Команда не найдена' });
    if (team.createdBy !== user.id && !team.members.includes(user.id)) return sendJson(res, 403, { error: 'Состав доступен участникам команды' });
    const [profiles, names] = await Promise.all([readJsonFile(PROFILES_FILE, {}), readJsonFile(PLAYER_NAMES_FILE, {})]);
    return sendJson(res, 200, { name: team.name, capacity: teamCapacity(team),
      members: team.members.map(id => ({ name: playerDisplayName(id, profiles, names), isCreator: id === team.createdBy, isYou: id === user.id })) });
  }

  const teamPath = url.pathname.split('/');
  if (req.method === 'POST' && teamPath.length === 5 && teamPath[1] === 'api' && teamPath[2] === 'teams' && ['join', 'leave'].includes(teamPath[4])) {
    let result = null;
    const status = await updateTeams(teams => {
      const team = teams.find(item => item.id === teamPath[3]);
      if (!team) return 404;
      if (teamPath[4] === 'join') {
        if (team.members.length >= teamCapacity(team) && !team.members.includes(user.id)) return 409;
        if (!team.members.includes(user.id)) team.members.push(user.id);
      } else team.members = team.members.filter(id => id !== user.id);
      result = cleanTeam(team, user.id);
      return 200;
    });
    if (status !== 200) return sendJson(res, status, { error: status === 404 ? 'Команда не найдена' : 'Состав команды заполнен' });
    return sendJson(res, 200, { team: result });
  }

  if (req.method === 'GET' && url.pathname === '/api/games') {
    const allGames = await readGames();
    const games = allGames.filter(game => gameIsOpen(game)).sort((a, b) => a.time - b.time).map(game => cleanGame(game, user.id));
    const completedByUser = allGames.filter(game => !game.cancelledAt && game.time <= Date.now() && game.players.includes(user.id));
    const gamesAwaitingResult = allGames.filter(game => game.createdBy === user.id && game.format !== 'Броски' && !game.cancelledAt && game.status !== 'cancelled' &&
      !game.result && game.time <= Date.now() && Array.isArray(game.players) && game.players.length > 1).sort((a, b) => b.time - a.time);
    const [profiles, names, checkins, messages] = await Promise.all([
      readJsonFile(PROFILES_FILE, {}), readJsonFile(PLAYER_NAMES_FILE, {}),
      readJsonFile(CHECKINS_FILE, {}), readJsonFile(CHAT_FILE, [])
    ]);
    const knownNames = {};
    for (const message of messages) if (message.name) knownNames[message.userId] = message.name;
    for (const [id, entry] of Object.entries(checkins)) if (entry.name) knownNames[id] = entry.name;
    Object.assign(knownNames, names);
    const resultCandidates = gamesAwaitingResult
      .map(game => ({
        id: game.id, courtId: game.courtId, time: game.time, format: game.format,
        players: game.players.map(playerId => ({ userId: playerId, name: playerDisplayName(playerId, profiles, knownNames) }))
      }));
    const activityStats = { completedGames: completedByUser.length, hostedGames: allGames.filter(game => game.createdBy === user.id).length, courtsPlayed: new Set(completedByUser.map(game => game.courtId)).size };
    return sendJson(res, 200, {
      games, user, activityStats, rating: getPlayerRating(allGames, user.id),
      progress: getPlayerProgress(allGames, user.id), seasonLeaderboard: getSeasonLeaderboard(allGames, profiles), resultCandidates
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/games') {
    const body = await readBody(req);
    const time = Number(body.time), capacity = Number(body.capacity);
    if (!COURT_IDS.has(body.courtId) || !FORMATS.has(body.format) ||
        (body.courtId === 'kristall' && ['4×4', '5×5'].includes(body.format)) ||
        !Number.isInteger(capacity) || capacity < 2 || capacity > 20 ||
        (MATCH_CAPACITIES[body.format] && capacity !== MATCH_CAPACITIES[body.format]) ||
        !Number.isFinite(time) || time < Date.now() + 60_000 || time > Date.now() + 30 * 24 * 60 * 60 * 1000) {
      return sendJson(res, 400, { error: 'Invalid game details' });
    }
    const game = { id: crypto.randomUUID(), courtId: body.courtId, time, format: body.format, capacity, createdBy: user.id, players: [user.id], createdAt: Date.now() };
    initializePlayerConfirmation(game, user.id);
    await updateGames(games => games.push(game));
    void scanGameConfirmations();
    return sendJson(res, 201, { game: cleanGame(game, user.id) });
  }

  const gameResultMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/result$/);
  if (req.method === 'POST' && gameResultMatch) {
    const body = await readBody(req);
    if (!Array.isArray(body.winnerIds) || body.winnerIds.some(id => typeof id !== 'string')) {
      return sendJson(res, 400, { error: 'Укажи победителей матча' });
    }
    const winnerIds = [...new Set(body.winnerIds)];
    let result;
    const status = await updateGames(games => {
      const game = games.find(item => item.id === gameResultMatch[1]);
      if (!game || game.cancelledAt || game.status === 'cancelled') return 404;
      if (game.createdBy !== user.id) return 403;
      if (game.format === 'Броски') return 409;
      if (game.time > Date.now()) return 409;
      if (game.result) return 409;
      if (!Array.isArray(game.players) || game.players.length < 2 ||
          winnerIds.length === 0 || winnerIds.length >= game.players.length ||
          winnerIds.some(id => !game.players.includes(id))) return 400;
      let playerStats;
      if (body.playerStats !== undefined) {
        const rawStats = body.playerStats;
        if (!rawStats || typeof rawStats !== 'object' || Array.isArray(rawStats) ||
            Object.keys(rawStats).length !== game.players.length || game.players.some(id => !Object.prototype.hasOwnProperty.call(rawStats, id))) return 400;
        playerStats = {};
        for (const id of game.players) {
          const stats = rawStats[id];
          if (!stats || typeof stats !== 'object' || Array.isArray(stats) ||
              Object.keys(stats).length !== 3 || !['points', 'rebounds', 'assists'].every(key => Object.prototype.hasOwnProperty.call(stats, key)) ||
              !['points', 'rebounds', 'assists'].every(key => Number.isInteger(stats[key]) && stats[key] >= 0 && stats[key] <= 99)) return 400;
          playerStats[id] = { points: stats.points, rebounds: stats.rebounds, assists: stats.assists };
        }
      }
      if (body.mvpId !== undefined && body.mvpId !== '' && (typeof body.mvpId !== 'string' || !game.players.includes(body.mvpId))) return 400;
      if (body.mvpId && !playerStats) return 400;
      result = {
        winnerIds, ...(playerStats ? { playerStats } : {}),
        ...(body.mvpId ? { mvpId: body.mvpId } : {}),
        recordedAt: Date.now(), recordedBy: user.id
      };
      game.result = result;
      return 200;
    });
    if (status !== 200) {
      const messages = {
        400: 'Проверь победителей и статистику: выбери записанных игроков и укажи очки, подборы и передачи от 0 до 99',
        403: 'Результат может отметить только организатор',
        404: 'Игра не найдена или отменена',
        409: 'Результат можно отметить только после баскетбольного матча и только один раз'
      };
      return sendJson(res, status, { error: messages[status] });
    }
    const allGames = await readGames();
    const profiles = await readJsonFile(PROFILES_FILE, {});
    return sendJson(res, 200, {
      result, rating: getPlayerRating(allGames, user.id),
      progress: getPlayerProgress(allGames, user.id), seasonLeaderboard: getSeasonLeaderboard(allGames, profiles)
    });
  }

  const recruitMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/recruit$/);
  if (req.method === 'POST' && recruitMatch) {
    const body = await readBody(req);
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'Укажи статус поиска игроков' });
    let result, queued = 0;
    const status = await updateGames(async games => {
      const game = games.find(item => item.id === recruitMatch[1]);
      if (!game || !gameIsOpen(game)) return 404;
      if (game.createdBy !== user.id) return 403;
      if (!body.enabled) {
        if (game.recruitment) game.recruitment.active = false;
      } else if (!game.recruitment?.active) {
        if (game.players.length >= game.capacity) return 409;
        if (game.lastRecruitAt && Date.now() - game.lastRecruitAt < RECRUIT_COOLDOWN) return 429;
        const subscriptions = await readJsonFile(SUBSCRIPTIONS_FILE, {});
        const targets = Object.entries(subscriptions).filter(([id, ids]) => id !== user.id && !game.players.includes(id) && ids.includes(game.courtId)).map(([id]) => id);
        game.lastRecruitAt = Date.now();
        game.recruitment = { active: true, round: crypto.randomUUID(), targets, attempted: [] };
        queued = targets.length;
      }
      result = cleanGame(game, user.id);
      return 200;
    });
    const messages = { 404: 'Игра уже недоступна', 403: 'Поиск включает только организатор', 409: 'Все места уже заняты', 429: 'Повторное приглашение можно отправить через 30 минут после предыдущего' };
    if (status !== 200) return sendJson(res, status, { error: messages[status] });
    return sendJson(res, 200, { game: result, queued });
  }

  const match = url.pathname.match(/^\/api\/games\/([\w-]+)\/(join|leave)$/);
  if (req.method === 'POST' && match) {
    let result;
    const status = await updateGames(async games => {
      const game = games.find(item => item.id === match[1]);
      if (!game || !gameIsOpen(game)) return 404;
      const blocks = await readJsonFile(BLOCKS_FILE, {});
      advanceWaitlist(game, blocks);
      if (match[2] === 'join') {
        if (!game.players.includes(user.id)) {
          if (game.players.length + (game.waitlistOffer?.expiresAt > Date.now() ? 1 : 0) >= game.capacity) return 409;
          game.players.push(user.id);
          game.waitlist = (game.waitlist || []).filter(entry => entry.userId !== user.id);
          initializePlayerConfirmation(game, user.id);
          if (game.players.length >= game.capacity && game.recruitment) game.recruitment.active = false;
        }
      } else {
        if (game.players.includes(user.id)) {
          if (!game.confirmations || typeof game.confirmations !== 'object' || Array.isArray(game.confirmations)) game.confirmations = {};
          game.confirmations[user.id] = { status: 'declined', declinedAt: Date.now(), reason: 'left-game' };
          game.players = game.players.filter(id => id !== user.id);
        }
        advanceWaitlist(game, blocks);
      }
      result = cleanGame(game, user.id);
      return 200;
    });
    if (status !== 200) return sendJson(res, status, { error: status === 409 ? 'Game is full' : 'Game not found' });
    void scanGameConfirmations();
    return sendJson(res, 200, { game: result });
  }

  const confirmationMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/confirmation$/);
  if (req.method === 'POST' && confirmationMatch) {
    const body = await readBody(req);
    if (!['confirm', 'decline'].includes(body.action)) return sendJson(res, 400, { error: 'Укажи подтверждение участия или отказ' });
    let result;
    const status = await updateGames(async games => {
      const game = games.find(item => item.id === confirmationMatch[1]);
      if (!game || !gameIsOpen(game)) return 404;
      if (!Array.isArray(game.players) || !game.players.includes(user.id)) return 409;
      if (!game.confirmations || typeof game.confirmations !== 'object' || Array.isArray(game.confirmations)) game.confirmations = {};
      const confirmation = game.confirmations[user.id];
      const now = Date.now();
      if (body.action === 'confirm') {
        if (confirmation?.status !== 'confirmed' && game.time - now <= RSVP_CONFIRMATION_CUTOFF) return 410;
        game.confirmations[user.id] = { status: 'confirmed', confirmedAt: confirmation?.confirmedAt || now };
      } else {
        game.confirmations[user.id] = { status: 'declined', declinedAt: now, reason: 'player-declined' };
        game.players = game.players.filter(id => id !== user.id);
        const blocks = await readJsonFile(BLOCKS_FILE, {});
        advanceWaitlist(game, blocks, now);
      }
      result = cleanGame(game, user.id);
      return 200;
    });
    if (status !== 200) {
      const messages = { 404: 'Игра уже недоступна', 409: 'Ты больше не записан на эту игру', 410: 'Срок подтверждения уже прошёл' };
      return sendJson(res, status, { error: messages[status] });
    }
    return sendJson(res, 200, { game: result });
  }

  const waitlistMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/waitlist$/);
  if (req.method === 'POST' && waitlistMatch) {
    const body = await readBody(req);
    if (!['join', 'leave'].includes(body.action)) return sendJson(res, 400, { error: 'Некорректное действие с очередью' });
    let result, status;
    status = await updateGames(async games => {
      const game = games.find(item => item.id === waitlistMatch[1]);
      if (!game || !gameIsOpen(game)) return 404;
      if (!Array.isArray(game.waitlist)) game.waitlist = [];
      const blocks = await readJsonFile(BLOCKS_FILE, {});
      advanceWaitlist(game, blocks);
      if (body.action === 'join') {
        if (game.players.includes(user.id) || game.createdBy === user.id) return 409;
        if (game.players.length + (game.waitlistOffer?.expiresAt > Date.now() ? 1 : 0) < game.capacity) return 409;
        if (!game.waitlist.some(entry => entry.userId === user.id)) game.waitlist.push({ userId: user.id, joinedAt: Date.now() });
      } else {
        game.waitlist = game.waitlist.filter(entry => entry.userId !== user.id);
        if (game.waitlistOffer?.userId === user.id) game.waitlistOffer = null;
        advanceWaitlist(game, blocks);
      }
      result = cleanGame(game, user.id);
      return 200;
    });
    if (status !== 200) {
      const message = status === 404 ? 'Игра уже недоступна' : 'Ты уже записан в игру или для очереди нет оснований';
      return sendJson(res, status, { error: message });
    }
    return sendJson(res, 200, { game: result });
  }

  const offerMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/offer$/);
  if (req.method === 'POST' && offerMatch) {
    const body = await readBody(req);
    if (typeof body.accept !== 'boolean') return sendJson(res, 400, { error: 'Укажи, принять ли предложение' });
    let result;
    const status = await updateGames(async games => {
      const game = games.find(item => item.id === offerMatch[1]);
      if (!game || !gameIsOpen(game)) return 404;
      if (!Array.isArray(game.waitlist)) game.waitlist = [];
      const blocks = await readJsonFile(BLOCKS_FILE, {});
      const offer = game.waitlistOffer;
      const now = Date.now();
      if (offer?.userId !== user.id || offer.expiresAt <= now) {
        advanceWaitlist(game, blocks, now);
        return 409;
      }
      if (isBlocked(blocks, user.id, game.createdBy) || game.players.length >= game.capacity) {
        advanceWaitlist(game, blocks, now);
        return 409;
      }
      if (body.accept) {
        if (!game.players.includes(user.id)) {
          game.players.push(user.id);
          initializePlayerConfirmation(game, user.id, now);
        }
        game.waitlist = game.waitlist.filter(entry => entry.userId !== user.id);
        game.waitlistOffer = null;
        if (game.players.length >= game.capacity && game.recruitment) game.recruitment.active = false;
        advanceWaitlist(game, blocks, now);
      } else {
        game.waitlist = game.waitlist.filter(entry => entry.userId !== user.id);
        game.waitlistOffer = null;
        advanceWaitlist(game, blocks, now);
      }
      result = cleanGame(game, user.id);
      return 200;
    });
    if (status !== 200) return sendJson(res, status, { error: status === 404 ? 'Игра уже недоступна' : 'Предложение уже недоступно' });
    if (body.accept) void scanGameConfirmations();
    return sendJson(res, 200, { game: result });
  }

  const cancelMatch = url.pathname.match(/^\/api\/games\/([\w-]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    let result;
    const status = await updateGames(games => {
      const game = games.find(item => item.id === cancelMatch[1]);
      if (!game || !gameIsOpen(game)) return 404;
      if (game.createdBy !== user.id) return 403;
      game.cancelledAt = Date.now();
      game.waitlist = [];
      game.waitlistOffer = null;
      if (game.recruitment) game.recruitment.active = false;
      result = cleanGame(game, user.id);
      return 200;
    });
    if (status !== 200) return sendJson(res, status, { error: status === 403 ? 'Отменить игру может только организатор' : 'Игра уже недоступна' });
    return sendJson(res, 200, { game: result });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

async function sendTelegramMessage(chatId, text) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || 'Telegram sendMessage failed');
}

async function scanRecruitmentAlerts() {
  if (recruitmentScanRunning || !BOT_TOKEN) return;
  recruitmentScanRunning = true;
  try {
    const pending = (await readGames()).filter(game => game.recruitment?.active && game.time > Date.now());
    for (const item of pending) {
      for (const target of item.recruitment.targets.filter(id => !item.recruitment.attempted.includes(id))) {
        // Claim persistently before sending: crashes or timeouts must not cause duplicate invitations.
        const game = await updateGames(async games => {
          const current = games.find(g => g.id === item.id);
          const recruit = current?.recruitment;
          if (!recruit?.active || recruit.round !== item.recruitment.round || current.time <= Date.now() || current.players.length >= current.capacity || recruit.attempted.includes(target)) return null;
          recruit.attempted.push(target);
          const [subscriptions, blocks] = await Promise.all([readJsonFile(SUBSCRIPTIONS_FILE, {}), readJsonFile(BLOCKS_FILE, {})]);
          if (current.players.includes(target) || !subscriptions[target]?.includes(current.courtId) || blocks[target]?.includes(current.createdBy) || blocks[current.createdBy]?.includes(target)) return null;
          if (games.some(g => g.recruitment?.deliveryAttemptAt?.[target] > Date.now() - RECRUIT_COOLDOWN)) return null;
          recruit.deliveryAttemptAt ||= {};
          recruit.deliveryAttemptAt[target] = Date.now();
          return cleanGame(current);
        });
        if (!game) continue;
        const when = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Sakhalin', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(game.time);
        try {
          await sendTelegramMessage(target, `🏀 Ищем игроков на ${game.format}!\n${COURT_LABELS[game.courtId]}\n${when} (Сахалин) · свободных мест: ${game.capacity - game.players.length}.\nОткрой раздел «Игры» в COURT и присоединяйся.\nЭто подписка на площадку — её можно отключить в карточке площадки.`);
        } catch (error) { console.warn('COURT recruitment delivery failed:', error.message); }
      }
    }
  } catch (error) { console.error('COURT recruitment scan failed:', error.message); }
  finally { recruitmentScanRunning = false; }
}

async function scanWaitlistOffers() {
  if (waitlistScanRunning || !BOT_TOKEN) return;
  waitlistScanRunning = true;
  try {
    const pending = (await readGames()).filter(game => game.waitlistOffer || game.waitlist?.length);
    for (const item of pending) {
      const notification = await updateGames(async games => {
        const game = games.find(current => current.id === item.id);
        if (!game) return null;
        const blocks = await readJsonFile(BLOCKS_FILE, {});
        const offer = advanceWaitlist(game, blocks);
        if (!offer || offer.deliveryAttemptedAt) return null;
        offer.deliveryAttemptedAt = Date.now();
        return { userId: offer.userId, game: cleanGame(game), offerExpiresAt: offer.expiresAt };
      });
      if (!notification) continue;
      const [latestGames, blocks] = await Promise.all([readGames(), readJsonFile(BLOCKS_FILE, {})]);
      const current = latestGames.find(game => game.id === item.id);
      if (!current || !gameIsOpen(current) || current.waitlistOffer?.userId !== notification.userId ||
          current.waitlistOffer.expiresAt <= Date.now() || isBlocked(blocks, notification.userId, current.createdBy)) continue;
      const when = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Sakhalin', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(notification.game.time);
      const until = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Sakhalin', hour: '2-digit', minute: '2-digit' }).format(notification.offerExpiresAt);
      try {
        await sendTelegramMessage(notification.userId, `🏀 В игре ${notification.game.format} освободилось место!\n${COURT_LABELS[notification.game.courtId]}\n${when} (Сахалин).\nМесто зарезервировано за тобой до ${until}. Открой COURT → «Игры» и подтверди вход. Если не подходит, откажись от предложения.`);
      } catch (error) {
        console.warn('COURT waitlist delivery failed:', error.message);
      }
    }
  } catch (error) {
    console.error('COURT waitlist scan failed:', error);
  } finally {
    waitlistScanRunning = false;
  }
}

function scanGameConfirmations() {
  if (confirmationScanPromise) return confirmationScanPromise;
  confirmationScanPromise = (async () => {
    try {
      const scan = await updateGames(async games => {
        const blocks = await readJsonFile(BLOCKS_FILE, {});
        const notifications = [];
        const now = Date.now();
        for (const game of games) {
          if (!gameIsOpen(game, now) || game.time - now > RSVP_REQUEST_WINDOW) continue;
          if (!game.confirmations || typeof game.confirmations !== 'object' || Array.isArray(game.confirmations)) game.confirmations = {};

          if (game.time - now > RSVP_CONFIRMATION_CUTOFF) {
            for (const userId of game.players) {
              let confirmation = game.confirmations[userId];
              if (!confirmation) confirmation = game.confirmations[userId] = { status: 'pending', requestedAt: now };
              if (confirmation.status !== 'pending') continue;
              if (!confirmation.notificationAttemptedAt) {
                confirmation.notificationAttemptedAt = now;
                notifications.push({ gameId: game.id, userId, blocked: isBlocked(blocks, userId, game.createdBy), kind: 'request' });
              } else if (game.time - now <= RSVP_REMINDER_WINDOW && !confirmation.reminderAttemptedAt &&
                  now - (confirmation.requestedAt || confirmation.notificationAttemptedAt) >= 15 * 60 * 1000) {
                confirmation.reminderAttemptedAt = now;
                notifications.push({ gameId: game.id, userId, blocked: isBlocked(blocks, userId, game.createdBy), kind: 'reminder' });
              }
            }
            continue;
          }

          let removedPlayer = false;
          for (const userId of [...game.players]) {
            const confirmation = game.confirmations[userId];
            if (!confirmation) {
              game.confirmations[userId] = { status: 'confirmed', confirmedAt: now, reason: 'confirmation-window-missed' };
            } else if (confirmation.status === 'pending') {
              confirmation.status = 'expired';
              confirmation.expiredAt = now;
              game.players = game.players.filter(id => id !== userId);
              removedPlayer = true;
            }
          }
          if (removedPlayer) advanceWaitlist(game, blocks, now);
        }
        return notifications;
      });

      for (const notification of scan) {
        if (notification.blocked) continue;
        const [games, blocks] = await Promise.all([readGames(), readJsonFile(BLOCKS_FILE, {})]);
        const game = games.find(item => item.id === notification.gameId);
        if (!game || !gameIsOpen(game) || !game.players.includes(notification.userId) ||
            game.confirmations?.[notification.userId]?.status !== 'pending' ||
            isBlocked(blocks, notification.userId, game.createdBy)) continue;
        if (!BOT_TOKEN) {
          console.warn('COURT RSVP notification skipped: TELEGRAM_BOT_TOKEN is not configured');
          continue;
        }
        const when = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Sakhalin', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(game.time);
        const deadline = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Sakhalin', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(game.time - RSVP_CONFIRMATION_CUTOFF);
        const minutesToCutoff = Math.max(1, Math.ceil((game.time - Date.now() - RSVP_CONFIRMATION_CUTOFF) / 60_000));
        const message = notification.kind === 'reminder'
          ? `⏰ Напоминание: подтверди участие в игре ${game.format}.\n${COURT_LABELS[game.courtId] || 'площадка COURT'} · ${when} (Сахалин).\nДо снятия неподтверждённой записи осталось ${minutesToCutoff} мин. Подтверди в COURT → «Игры» или нажми «Не смогу».`
          : `🏀 Подтверди участие в игре ${game.format}.\n${COURT_LABELS[game.courtId] || 'площадка COURT'} · ${when} (Сахалин).\nОткрой COURT → «Игры» и выбери «Подтвердить» или «Не смогу». Если не подтвердить до ${deadline}, запись будет снята.`;
        try {
          await sendTelegramMessage(notification.userId, message);
        } catch (error) {
          console.warn(`COURT RSVP ${notification.kind} delivery failed:`, error.message);
        }
      }
    } catch (error) {
      console.error('COURT RSVP scan failed:', error);
    } finally {
      confirmationScanPromise = null;
    }
  })();
  return confirmationScanPromise;
}

async function scanGameReminders() {
  if (reminderScanRunning || !BOT_TOKEN) return;
  reminderScanRunning = true;
  try {
    const [games, settings] = await Promise.all([readGames(), readJsonFile(NOTIFICATIONS_FILE, {})]);
    const now = Date.now();
    let changed = false;
    for (const [userId, preference] of Object.entries(settings)) {
      if (!preference.enabled) continue;
      preference.delivered ||= [];
      for (const game of games) {
        const due = game.time - now <= 30 * 60 * 1000 && game.time > now;
        if (!due || !game.players?.includes(userId) || preference.delivered.includes(game.id)) continue;
        const minutes = Math.max(1, Math.ceil((game.time - now) / 60_000));
        const label = COURT_LABELS[game.courtId] || 'площадка COURT';
        try {
          await sendTelegramMessage(userId, `🏀 Напоминание: игра ${game.format} начнётся через ${minutes} мин. Место: ${label}.`);
          preference.delivered.push(game.id);
          changed = true;
        } catch (error) {
          console.warn('COURT reminder delivery failed:', error.message);
        }
      }
    }
    if (changed) await updateStore(NOTIFICATIONS_FILE, {}, latest => {
      for (const [userId, preference] of Object.entries(settings)) {
        if (!latest[userId]) continue;
        latest[userId].delivered = [...new Set([...(latest[userId].delivered || []), ...(preference.delivered || [])])];
      }
    });
  } catch (error) {
    console.error('COURT reminder scan failed:', error);
  } finally {
    reminderScanRunning = false;
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/api/telegram/webhook') return await courtPlus.webhook(req, res);
    if (url.pathname === '/api/plus/admin/refund') return await courtPlus.admin(req, res);
    if (url.pathname === '/api/plus/catalog' && req.method === 'GET') return sendJson(res, 200, courtPlus.catalog());
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
    let pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    // The app is self-contained. Never expose source, payment data or environment files.
    const profileCoverMatch = pathname.match(/^\/profile-covers\/(\d{1,16})-([a-f0-9]{32})\.jpg$/);
    if (pathname !== '/index.html' && !['/assets/courts/kristall.jpg', '/assets/courts/zelenka.jpg', '/assets/courts/school3.jpg', '/assets/courts/school8.jpg'].includes(pathname) && !profileCoverMatch) return sendJson(res, 404, { error: 'Not found' });
    if (profileCoverMatch) {
      const profiles = await readJsonFile(PROFILES_FILE, {});
      if (profiles[profileCoverMatch[1]]?.profileVisibility === 'closed') return sendJson(res, 404, { error: 'Not found' });
    }
    const file = profileCoverMatch
      ? profileCoverPath(profileCoverMatch[1], profileCoverMatch[2])
      : path.resolve(ROOT, `.${pathname}`);
    if (!profileCoverMatch && (!file.startsWith(`${ROOT}${path.sep}`) || file.startsWith(`${DATA_DIR}${path.sep}`))) return sendJson(res, 403, { error: 'Forbidden' });
    const content = await fs.readFile(file);
    const cacheControl = pathname === '/index.html' ? 'no-cache' : profileCoverMatch ? 'no-store' : 'public, max-age=86400';
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    res.end(content);
  } catch (error) {
    if (error.code === 'ENOENT') return sendJson(res, 404, { error: 'Not found' });
    console.error(error);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.status ? error.message : 'Server error' });
  }
});

async function startServer() {
  await migrateLegacyCourtReferences();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`COURT server listening on :${PORT}`);
    scanGameReminders();
    const reminderTimer = setInterval(scanGameReminders, 60_000);
    reminderTimer.unref();
    scanRecruitmentAlerts();
    const recruitmentTimer = setInterval(scanRecruitmentAlerts, 15_000);
    recruitmentTimer.unref();
    scanWaitlistOffers();
    const waitlistTimer = setInterval(scanWaitlistOffers, 15_000);
    waitlistTimer.unref();
    scanGameConfirmations();
    const confirmationTimer = setInterval(scanGameConfirmations, 15_000);
    confirmationTimer.unref();
    courtPlus.start().catch(() => console.warn('COURT Plus: payment setup failed; purchases disabled. Restart to retry.'));
  });
}

if (require.main === module && process.argv[2] === '--plus-payments') {
  courtPlus.adminPayments().then(rows => console.log(JSON.stringify(rows, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
} else if (require.main === module && process.argv[2] === '--plus-refund') {
  courtPlus.requestAdminRefund(process.argv[3]).then(console.log).catch(error => { console.error(error.message); process.exitCode = 1; });
} else if (require.main === module) startServer().catch(error => {
  console.error('COURT server failed to migrate legacy court references:', error);
  process.exitCode = 1;
});

module.exports = { server, scanRecruitmentAlerts, scanWaitlistOffers, scanGameConfirmations, scanGameReminders, migrateLegacyCourtReferences };

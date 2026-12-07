const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

let app, base, dir, deliveries, failDelivery, duringDelivery;
const nativeFetch = global.fetch;
const token = 'court-local-test-token-not-a-real-bot';
function auth(id, date = Math.floor(Date.now() / 1000), photoUrl = '') {
  const user = { id, first_name: 'Игрок ' + id, username: 'player_' + id };
  if (photoUrl) user.photo_url = photoUrl;
  const params = new URLSearchParams({ auth_date: String(date), user: JSON.stringify(user) });
  const checked = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', key).update(checked).digest('hex'));
  return params.toString();
}
async function api(id, route, method = 'GET', body, photoUrl = '') {
  const result = await nativeFetch(base + route, { method, headers: { 'X-Telegram-Init-Data': auth(id, undefined, photoUrl), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: result.status, ...(await result.json()) };
}
async function imageApi(id, route, body, contentType = 'image/jpeg') {
  const result = await nativeFetch(base + route, { method: 'POST', headers: { 'X-Telegram-Init-Data': auth(id), 'Content-Type': contentType }, body });
  return { status: result.status, ...(await result.json()) };
}
function withJpegWidth(image, width) {
  const copy = Buffer.from(image);
  const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset < copy.length) {
    if (copy[offset] !== 0xff) break;
    while (copy[offset] === 0xff) offset++;
    const marker = copy[offset++];
    if (frameMarkers.has(marker)) {
      copy.writeUInt16BE(width, offset + 5);
      return copy;
    }
    offset += copy.readUInt16BE(offset);
  }
  throw new Error('JPEG frame marker not found');
}
const subscribe = (id, courtId = 'zelenka', enabled = true) => api(id, '/api/court-subscriptions', 'POST', { courtId, enabled });
const recruit = (id, gameId, enabled = true) => api(id, `/api/games/${gameId}/recruit`, 'POST', { enabled });
const waitlist = (id, gameId, action = 'join') => api(id, `/api/games/${gameId}/waitlist`, 'POST', { action });
const offer = (id, gameId, accept) => api(id, `/api/games/${gameId}/offer`, 'POST', { accept });
const confirmation = (id, gameId, action) => api(id, `/api/games/${gameId}/confirmation`, 'POST', { action });
async function createTeam(id, name) {
  const result = await api(id, '/api/teams', 'POST', { name });
  assert.equal(result.status, 201);
  return result.team;
}
function teamScore(userId, matchId, team, opponent, scoreFor, scoreAgainst, playedOn) {
  return api(userId, '/api/team-matches', 'POST', {
    id: matchId, teamId: team.id, opponentTeamId: opponent.id, scoreFor, scoreAgainst,
    ...(playedOn ? { playedOn } : {})
  });
}
async function createGame(id = 1, capacity = 4, minutes = 60, format = ({ 2: '1×1', 4: '2×2', 6: '3×3', 8: '4×4', 10: '5×5' })[capacity] || 'Броски') {
  const result = await api(id, '/api/games', 'POST', { courtId: 'zelenka', time: Date.now() + minutes * 60_000, capacity, format });
  assert.equal(result.status, 201);
  await app.scanGameConfirmations();
  return result.game;
}
async function setGameStart(gameId, minutes) {
  const games = await read('games.json');
  games.find(game => game.id === gameId).time = Date.now() + minutes * 60_000;
  await write('games.json', games);
}
const read = file => fs.readFile(path.join(dir, file), 'utf8').then(JSON.parse);
const write = (file, value) => fs.writeFile(path.join(dir, file), JSON.stringify(value));

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'court-community-test-'));
  process.env.TELEGRAM_BOT_TOKEN = token;
  process.env.COURT_DATA_DIR = dir;
  app = require('../server');
  await app.migrateLegacyCourtReferences();
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  global.fetch = async (url, options) => {
    assert.ok(String(url).startsWith(`https://api.telegram.org/bot${token}/`), 'No external requests in tests');
    deliveries.push(JSON.parse(options.body));
    if (duringDelivery) { const action = duringDelivery; duringDelivery = null; await action(); }
    return new Response(JSON.stringify(failDelivery ? { ok: false, description: 'Simulated delivery failure' } : { ok: true }), { status: failDelivery ? 429 : 200 });
  };
});
beforeEach(async () => {
  await app.scanGameConfirmations();
  deliveries = []; failDelivery = false; duringDelivery = null;
  await fs.rm(path.join(dir, 'profile-covers'), { recursive: true, force: true });
  for (const [file, value] of Object.entries({ 'games.json': [], 'checkins.json': {}, 'court-subscriptions.json': {}, 'profiles.json': {}, 'chat-messages.json': [], 'chat-blocks.json': {}, 'notifications.json': {}, 'teams.json': [], 'team-matches.json': [] })) await write(file, value);
});
after(async () => {
  global.fetch = nativeFetch;
  await new Promise(resolve => app.server.close(resolve));
  await fs.rm(dir, { recursive: true, force: true });
});

test('activity requires Telegram authentication; invalid check-ins are rejected', async () => {
  assert.equal((await nativeFetch(base + '/api/activity')).status, 401);
  assert.equal((await nativeFetch(base + '/api/activity', { headers: { 'X-Telegram-Init-Data': auth(1, 1) } })).status, 401);
  assert.equal((await api(1, '/api/checkin', 'POST', { courtId: 'unknown', format: '3×3' })).status, 400);
  assert.equal((await api(1, '/api/checkin', 'POST', { courtId: 'gorky', format: '3×3' })).status, 400);
  for (const courtId of ['school11', 'school14', 'school23', 'amurskaya']) {
    assert.equal((await api(1, '/api/checkin', 'POST', { courtId, format: '3×3' })).status, 400);
  }
  assert.equal((await api(1, '/api/checkin', 'POST', { courtId: 'zelenka', format: 'bad' })).status, 400);
  assert.equal((await api(1, '/api/checkin', 'POST', null)).status, 400);
});

test('profile returns only the Telegram photo URL verified from initData', async () => {
  const photoUrl = 'https://t.me/i/userpic/123.jpg';
  const withPhoto = await api(1, '/api/profile', 'GET', undefined, photoUrl);
  assert.equal(withPhoto.status, 200);
  assert.equal(withPhoto.profile, null);
  assert.equal(withPhoto.photoUrl, photoUrl);
  assert.deepEqual(withPhoto.rating, { overall: 60, wins: 0 });

  const unapprovedUrl = await api(2, '/api/profile', 'GET', undefined, 'https://example.com/avatar.jpg');
  assert.equal(unapprovedUrl.photoUrl, '');
});

test('player OVR starts at 60 and advances once for each recorded win', async () => {
  const game = await createGame(1, 4, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await api(3, `/api/games/${game.id}/join`, 'POST', {});
  assert.equal((await api(2, '/api/profile')).rating.overall, 60);
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'] })).status, 409);
  await setGameStart(game.id, -1);

  const organizerGames = await api(1, '/api/games');
  assert.equal(organizerGames.resultCandidates.length, 1);
  assert.deepEqual(organizerGames.resultCandidates[0].players.map(player => player.userId), ['1', '2', '3']);
  assert.equal((await api(2, '/api/games')).resultCandidates.length, 0, 'Only the organizer receives games awaiting a result');

  const notOrganizer = await api(2, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'] });
  assert.equal(notOrganizer.status, 403);
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', 'outside'] })).status, 400);
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2', '3'] })).status, 400);

  const attempts = await Promise.all([
    api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'] }),
    api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'] })
  ]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409]);
  assert.deepEqual((await api(1, '/api/profile')).rating, { overall: 61, wins: 1 });
  assert.deepEqual((await api(2, '/api/profiles/2')).rating, { overall: 61, wins: 1 });
  assert.deepEqual((await api(3, '/api/profile')).rating, { overall: 60, wins: 0 });
  assert.equal((await api(1, '/api/games')).resultCandidates.length, 0);
});

test('organizer records box scores, MVP, archetype and seasonal MyPLAYER progress', async () => {
  const game = await createGame(1, 4, 150);
  assert.equal(game.format, '2×2');
  for (const id of [2, 3, 4]) assert.equal((await api(id, `/api/games/${game.id}/join`, 'POST', {})).status, 200);
  await new Promise(resolve => setTimeout(resolve, 25));
  await setGameStart(game.id, -1);
  const started = (await read('games.json')).find(item => item.id === game.id);
  assert.ok(started.time <= Date.now());
  assert.equal(started.result, undefined);
  assert.equal((await api(1, '/api/profile', 'POST', { nickname: 'Снайпер', archetype: 'Снайпер' })).status, 200);
  assert.equal((await api(1, '/api/profile', 'POST', { archetype: 'Читер' })).status, 400);

  const playerStats = {
    '1': { points: 10, rebounds: 5, assists: 5 },
    '2': { points: 4, rebounds: 8, assists: 2 },
    '3': { points: 2, rebounds: 1, assists: 1 },
    '4': { points: 0, rebounds: 2, assists: 0 }
  };
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'], mvpId: '1' })).status, 400);
  const invalidStats = await api(1, `/api/games/${game.id}/result`, 'POST', {
    winnerIds: ['1', '2'], playerStats: { ...playerStats, '1': { ...playerStats['1'], points: 100 } }, mvpId: '1'
  });
  assert.equal(invalidStats.status, 400, JSON.stringify(invalidStats));
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', {
    winnerIds: ['1', '2'], playerStats, mvpId: 'outsider'
  })).status, 400);

  const recorded = await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1', '2'], playerStats, mvpId: '1' });
  assert.equal(recorded.status, 200);
  const profile = await api(1, '/api/profile');
  assert.deepEqual(profile.progress, {
    season: Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Sakhalin', year: 'numeric' }).format(new Date())), games: 1, wins: 1, points: 10, rebounds: 5, assists: 5,
    mvpAwards: 1, xp: 150, level: 1, levelProgress: 150, xpPerLevel: 500,
    allTimeGames: 1, allTimeMvpAwards: 1,
    badges: [
      { id: 'debut', name: 'Дебют', description: 'Заверши первый матч', unlocked: true },
      { id: 'sharpshooter', name: 'Снайпер', description: 'Набери 10+ очков за матч', unlocked: true },
      { id: 'playmaker', name: 'Плеймейкер', description: 'Сделай 5+ передач за матч', unlocked: true },
      { id: 'rebounder', name: 'На щите', description: 'Возьми 5+ подборов за матч', unlocked: true },
      { id: 'mvp', name: 'MVP', description: 'Получи награду MVP', unlocked: true }
    ]
  });
  const publicProfile = await api(2, '/api/profiles/1');
  assert.equal(publicProfile.profile.archetype, 'Снайпер');
  assert.equal(publicProfile.progress.points, 10);
  const leaderboard = (await api(3, '/api/games')).seasonLeaderboard;
  assert.equal(leaderboard[0].name, 'Снайпер');
  assert.equal(leaderboard[0].xp, 150);

  assert.equal((await api(1, '/api/profile', 'POST', { archetype: 'Снайпер', profileVisibility: 'closed' })).status, 200);
  assert.equal((await api(2, '/api/profiles/1')).progress, null);
  assert.ok(!(await api(3, '/api/games')).seasonLeaderboard.some(player => player.name === 'Снайпер'));
});

test('player OVR caps at 99 and cancelled games do not count as wins', async () => {
  const completed = Array.from({ length: 50 }, (_, index) => ({
    id: `win-${index}`, time: Date.now() - 60_000, players: ['42', '43'], result: { winnerIds: ['42'] }
  }));
  completed.push({ id: 'cancelled-win', time: Date.now() - 60_000, cancelledAt: Date.now(), players: ['42', '43'], result: { winnerIds: ['42'] } });
  await write('games.json', completed);

  assert.deepEqual((await api(42, '/api/profile')).rating, { overall: 99, wins: 50 });
  const progress = (await api(42, '/api/profile')).progress;
  assert.equal(progress.xp, 7500);
  assert.equal(progress.level, 16);
  assert.equal(progress.levelProgress, 0);
});

test('open shootaround sessions cannot award a match win', async () => {
  const game = await createGame(1, 4, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await setGameStart(game.id, -1);
  const games = await read('games.json');
  games.find(item => item.id === game.id).format = 'Броски';
  await write('games.json', games);

  assert.equal((await api(1, '/api/games')).resultCandidates.length, 0);
  assert.equal((await api(1, `/api/games/${game.id}/result`, 'POST', { winnerIds: ['1'] })).status, 409);
  assert.deepEqual((await api(1, '/api/profile')).rating, { overall: 60, wins: 0 });
});

test('closed profiles keep owner access and optional contact but redact public profile details', async () => {
  const photoUrl = 'https://t.me/i/userpic/801.jpg';
  await write('profiles.json', {
    '801': {
      nickname: 'Игрок 801', position: 'Разыгрывающий', level: 'Опытный', homeCourt: 'zelenka',
      bio: 'Личное описание', availability: 'Вечером', interests: ['3×3'], cover: 'night',
      allowContact: true, username: 'player_801', photoUrl
    }
  });
  await write('teams.json', [{ id: 'private-team', name: 'Закрытая команда', members: ['801'] }]);

  const ownerBefore = await api(801, '/api/profile');
  assert.equal(ownerBefore.profile.profileVisibility, 'open');
  assert.equal(ownerBefore.profile.bio, 'Личное описание');
  const openProfile = await api(802, '/api/profiles/801');
  assert.equal(openProfile.profile.bio, 'Личное описание');
  assert.equal(openProfile.teams[0].name, 'Закрытая команда');

  const updated = await api(801, '/api/profile', 'POST', {
    nickname: 'Игрок 801', position: 'Разыгрывающий', level: 'Опытный', homeCourt: 'zelenka',
    bio: 'Личное описание', availability: 'Вечером', interests: ['3×3'], cover: 'night',
    allowContact: true, profileVisibility: 'closed'
  }, photoUrl);
  assert.equal(updated.status, 200);
  assert.equal(updated.profile.profileVisibility, 'closed');
  assert.equal(updated.profile.allowContact, true);
  assert.equal((await api(801, '/api/profile')).profile.bio, 'Личное описание');

  const closedProfile = await api(802, '/api/profiles/801');
  assert.deepEqual(Object.keys(closedProfile.profile).sort(), ['allowContact', 'nickname', 'photoUrl', 'username']);
  assert.equal(closedProfile.profile.nickname, 'Игрок 801');
  assert.equal(closedProfile.profile.photoUrl, photoUrl);
  assert.equal(closedProfile.profile.username, 'player_801');
  assert.deepEqual(closedProfile.rating, { overall: 60, wins: 0 });
  assert.equal(closedProfile.teams.length, 0);
  assert.equal(closedProfile.plus, null);
  assert.equal((await api(801, '/api/profile', 'POST', { profileVisibility: 'private' })).status, 400);

  await write('chat-messages.json', [{ id: 'closed-profile-chat', userId: '801', name: 'Игрок 801', text: 'Привет', createdAt: 1 }]);
  const chatIdentity = (await api(802, '/api/chat')).messages[0];
  assert.equal(chatIdentity.name, 'Игрок 801');
  assert.equal(chatIdentity.photoUrl, photoUrl);

  await write('chat-blocks.json', { '802': ['801'] });
  const blockedProfile = await api(802, '/api/profiles/801');
  assert.equal(blockedProfile.profile.username, '');
  assert.equal(blockedProfile.profile.allowContact, false);
});

test('profile cover uploads validate bounded JPEGs and remain available to public profile previews', async () => {
  const image = await fs.readFile(path.join(__dirname, '../assets/courts/school8.jpg'));
  assert.equal((await nativeFetch(base + '/api/profile/cover', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: image })).status, 401);
  assert.equal((await imageApi(717, '/api/profile/cover', image, 'image/png')).status, 415);
  assert.equal((await imageApi(717, '/api/profile/cover', Buffer.from('not a JPEG'))).status, 400);
  assert.equal((await imageApi(717, '/api/profile/cover', withJpegWidth(image, 1601))).status, 400);
  assert.equal((await imageApi(717, '/api/profile/cover', Buffer.alloc(1_000_001))).status, 413);
  assert.equal((await api(717, '/api/profile', 'POST', { cover: 'https://example.com/banner.jpg' })).status, 400);
  assert.equal((await api(717, '/api/profile', 'POST', { cover: 'custom' })).status, 400);

  const uploaded = await imageApi(717, '/api/profile/cover', image);
  assert.equal(uploaded.status, 201);
  assert.match(uploaded.coverImageId, /^[a-f0-9]{32}$/);
  const saved = await api(717, '/api/profile', 'POST', { nickname: 'Игрок', cover: 'custom', coverImageId: uploaded.coverImageId });
  assert.equal(saved.status, 200);
  assert.equal(saved.profile.cover, 'custom');
  assert.equal(saved.profile.coverImageId, uploaded.coverImageId);
  assert.equal((await api(718, '/api/profiles/717')).profile.coverImageId, uploaded.coverImageId);

  const assetUrl = `/profile-covers/717-${uploaded.coverImageId}.jpg`;
  const response = await nativeFetch(base + assetUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /image\/jpeg/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
  assert.equal((await api(717, '/api/profile', 'POST', { nickname: 'Игрок', profileVisibility: 'closed' })).status, 200);
  assert.equal((await api(718, '/api/profiles/717')).profile.coverImageId, undefined);
  assert.equal((await nativeFetch(base + assetUrl)).status, 404);
  assert.equal((await api(717, '/api/profile', 'POST', { cover: 'arena' })).profile.coverImageId, undefined);
  assert.equal((await nativeFetch(base + assetUrl)).status, 404);
  assert.equal((await nativeFetch(base + '/profile-covers/717-../../profiles.json')).status, 404);
});

test('team match results need independent matching creator reports and keep season archives', async () => {
  const home = await createTeam(901, 'Север'), away = await createTeam(902, 'Юг');
  const id = crypto.randomUUID();
  const first = await teamScore(901, id, home, away, 80, 70, '2025-12-31');
  assert.equal(first.status, 200);
  assert.equal(first.match.status, 'pending');

  const opponentView = (await api(902, '/api/team-matches')).matches.find(match => match.id === id);
  assert.equal(opponentView.status, 'pending');
  assert.equal(opponentView.myReport, null);
  assert.equal(opponentView.opponentReported, true);
  assert.equal(opponentView.score, undefined, 'the first score stays hidden until the other creator reports independently');
  assert.equal((await api(903, '/api/team-matches')).matches.some(match => match.id === id), false);

  const confirmed = await teamScore(902, id, away, home, 70, 80);
  assert.equal(confirmed.match.status, 'confirmed');
  assert.deepEqual(confirmed.match.score, { [home.id]: 80, [away.id]: 70 });
  assert.equal(confirmed.match.eloSnapshot[home.id].before, 1000);
  assert.equal(confirmed.match.eloSnapshot[home.id].after, 1016);
  assert.equal(confirmed.match.eloSnapshot[away.id].after, 984);

  const newYearId = crypto.randomUUID();
  await teamScore(901, newYearId, home, away, 60, 70, '2026-01-01');
  const newYear = await teamScore(902, newYearId, away, home, 70, 60);
  assert.equal(newYear.match.eloSnapshot[home.id].before, 1000, 'the calendar year starts from base Elo');
  assert.equal(newYear.match.eloSnapshot[away.id].before, 1000);
  assert.equal(newYear.match.eloSnapshot[away.id].after, 1016);

  const archive = await api(903, '/api/team-ratings?season=2025');
  assert.ok(archive.seasons.includes(2025));
  assert.equal(archive.standings.find(team => team.teamId === home.id).matches, 1);
  assert.equal(archive.standings.find(team => team.teamId === home.id).eligible, false);
  const newSeason = await api(903, '/api/team-ratings?season=2026');
  assert.equal(newSeason.standings.find(team => team.teamId === home.id).rating, 984);
  assert.equal(newSeason.standings.find(team => team.teamId === home.id).matches, 1);
  assert.equal((await read('team-matches.json')).length, 2, 'confirming a result does not discard its archived season');
});

test('team score disagreements can be corrected by their reporter or cancelled by either creator', async () => {
  const home = await createTeam(911, 'Оранжевые'), away = await createTeam(912, 'Зелёные');
  const correctedId = crypto.randomUUID();
  await teamScore(911, correctedId, home, away, 50, 41, '2026-03-15');
  const disagreement = await teamScore(912, correctedId, away, home, 39, 50);
  assert.equal(disagreement.match.status, 'disputed');
  assert.equal(disagreement.match.reports[home.id].scoreAgainst, 41);
  assert.equal(disagreement.match.reports[away.id].scoreFor, 39);
  const correction = await teamScore(911, correctedId, home, away, 50, 39);
  assert.equal(correction.match.status, 'confirmed');
  assert.equal((await read('team-matches.json'))[0].reportHistory.length, 3);

  const cancelledId = crypto.randomUUID();
  await teamScore(911, cancelledId, home, away, 20, 10, '2026-03-15');
  assert.equal((await teamScore(912, cancelledId, away, home, 15, 20)).match.status, 'disputed');
  const cancelled = await api(912, `/api/team-matches/${cancelledId}/cancel`, 'POST', {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.match.status, 'cancelled');
  assert.equal((await api(913, '/api/team-ratings?season=2026')).standings.find(team => team.teamId === home.id).matches, 1);
});

test('team Elo handles wins, losses, draws, same-day matches and the three-match threshold', async () => {
  const home = await createTeam(921, 'Быстрые'), away = await createTeam(922, 'Меткие');
  const scores = [[21, 18], [18, 18], [18, 19]];
  const snapshots = [];
  for (const [scoreA, scoreB] of scores) {
    const id = crypto.randomUUID();
    await teamScore(921, id, home, away, scoreA, scoreB, '2026-03-15');
    const result = await teamScore(922, id, away, home, scoreB, scoreA);
    assert.equal(result.match.status, 'confirmed');
    snapshots.push(result.match.eloSnapshot);
  }
  for (const snapshot of snapshots) assert.equal(snapshot[home.id].after + snapshot[away.id].after, snapshot[home.id].before + snapshot[away.id].before);
  assert.deepEqual(snapshots.map(snapshot => [snapshot[home.id].before, snapshot[home.id].after, snapshot[away.id].before, snapshot[away.id].after]), [
    [1000, 1016, 1000, 984], [1016, 1015, 984, 985], [1015, 998, 985, 1002]
  ]);
  const standings = await api(923, '/api/team-ratings?season=2026');
  assert.equal(standings.standings.find(team => team.teamId === home.id).matches, 3);
  assert.equal(standings.standings.find(team => team.teamId === home.id).eligible, true);
  assert.equal(standings.standings.find(team => team.teamId === away.id).eligible, true);
});

test('late confirmation replays immutable results in match-date order', async () => {
  const home = await createTeam(925, 'Ранние'), away = await createTeam(926, 'Поздние');
  const laterId = crypto.randomUUID();
  await teamScore(925, laterId, home, away, 20, 10, '2026-03-20');
  const later = await teamScore(926, laterId, away, home, 10, 20);
  assert.equal(later.match.eloSnapshot[home.id].after, 1016);

  const earlierId = crypto.randomUUID();
  await teamScore(925, earlierId, home, away, 10, 20, '2026-03-01');
  const earlier = await teamScore(926, earlierId, away, home, 20, 10);
  assert.equal(earlier.match.eloSnapshot[home.id].after, 984);
  const records = await read('team-matches.json');
  assert.equal(records.find(match => match.id === laterId).eloSnapshot[home.id].before, 984);
  assert.equal(records.find(match => match.id === laterId).eloSnapshot[home.id].after, 1001);
  assert.equal(records.find(match => match.id === laterId).reports[home.id].scoreFor, 20, 'replay changes snapshots, never accepted scores');
});

test('team match authorization, server date validation and request-ID retries are race-safe', async () => {
  const home = await createTeam(931, 'Хозяева'), away = await createTeam(932, 'Гости'), sameOwner = await createTeam(931, 'Вторая команда'), other = await createTeam(934, 'Другие');
  const id = crypto.randomUUID();
  assert.equal((await teamScore(931, crypto.randomUUID(), home, sameOwner, 1, 0, '2026-03-15')).status, 400, 'the same creator cannot report both sides');
  assert.equal((await teamScore(933, id, home, away, 1, 0, '2026-03-15')).status, 403, 'only a team creator can submit for that side');
  assert.equal((await teamScore(931, crypto.randomUUID(), home, away, 301, 0, '2026-03-15')).status, 400);
  assert.equal((await teamScore(931, crypto.randomUUID(), home, away, 1, 0, '9999-12-31')).status, 400);
  assert.equal((await teamScore(931, crypto.randomUUID(), home, away, 1, 0, '2026-02-30')).status, 400);

  const retries = await Promise.all([
    teamScore(931, id, home, away, 70, 68, '2026-03-15'),
    teamScore(931, id, home, away, 70, 68, '2026-03-15')
  ]);
  assert.ok(retries.every(result => result.status === 200));
  assert.equal((await teamScore(931, id, home, other, 70, 68, '2026-03-15')).status, 409, 'an idempotency key cannot be reused for another pairing');
  const confirmations = await Promise.all([
    teamScore(932, id, away, home, 68, 70),
    teamScore(932, id, away, home, 68, 70)
  ]);
  assert.ok(confirmations.every(result => result.status === 200));
  assert.ok(confirmations.some(result => result.match.status === 'confirmed'));
  assert.equal((await read('team-matches.json')).length, 1);
  assert.equal((await read('team-matches.json'))[0].status, 'confirmed');
  assert.equal((await teamScore(931, id, home, away, 69, 68)).status, 409, 'confirmed scores cannot be edited');
});

test('court chats are isolated, validate court IDs and preserve the legacy global chat', async () => {
  await write('chat-messages.json', [
    { id: 'legacy', userId: '700', name: 'Игрок', text: 'Общее сообщение', createdAt: 1 },
    { id: 'zelenka-old', courtId: 'zelenka', userId: '701', name: 'Игрок', text: 'Сообщение Зелёнки', createdAt: 2 },
    { id: 'kristall-old', courtId: 'kristall', userId: '702', name: 'Игрок', text: 'Сообщение Кристалла', createdAt: 3 }
  ]);

  assert.deepEqual((await api(700, '/api/chat')).messages.map(message => message.id), ['legacy']);
  assert.deepEqual((await api(700, '/api/chat?courtId=zelenka')).messages.map(message => message.id), ['zelenka-old']);
  assert.deepEqual((await api(700, '/api/chat?courtId=kristall')).messages.map(message => message.id), ['kristall-old']);
  assert.equal((await api(700, '/api/chat?courtId=unknown')).status, 400);
  assert.equal((await api(700, '/api/chat', 'POST', { text: 'Не та площадка', courtId: 'unknown' })).status, 400);

  assert.equal((await api(703, '/api/chat', 'POST', { text: 'Новое общее' })).status, 201);
  assert.equal((await api(703, '/api/chat', 'POST', { text: 'Слишком быстро', courtId: 'school8' })).status, 429);
  assert.equal((await api(704, '/api/chat', 'POST', { text: 'Новое на площадке', courtId: 'school8' })).status, 201);
  assert.deepEqual((await api(700, '/api/chat')).messages.map(message => message.text), ['Общее сообщение', 'Новое общее']);
  assert.deepEqual((await api(700, '/api/chat?courtId=school8')).messages.map(message => message.text), ['Новое на площадке']);
  assert.deepEqual((await api(700, '/api/chat?courtId=zelenka')).messages.map(message => message.id), ['zelenka-old']);

  await write('chat-blocks.json', { '705': ['701'] });
  assert.deepEqual((await api(705, '/api/chat?courtId=zelenka')).messages, []);
  assert.equal((await api(706, '/api/chat/zelenka-old/report', 'POST', {})).status, 200);
  assert.deepEqual((await read('chat-reports.json')).map(report => report.messageId), ['zelenka-old']);
});

test('chat activity returns each room latest visible message without hidden or blocked content', async () => {
  await write('chat-messages.json', [
    { id: 'global-old', userId: '700', text: 'Старое общее', createdAt: 1 },
    { id: 'global-hidden', userId: '701', text: 'Скрытое общее', createdAt: 8, hidden: true },
    { id: 'global-latest', userId: '702', text: 'Новое общее', createdAt: 5 },
    { id: 'global-blocked', userId: '800', text: 'Заблокированное общее', createdAt: 9 },
    { id: 'zelenka-latest', courtId: 'zelenka', userId: '703', text: 'Новое на Зелёнке', createdAt: 7 },
    { id: 'kristall-latest', courtId: 'kristall', userId: '704', text: 'Новое на Кристалле', createdAt: 6 },
    { id: 'school8-hidden', courtId: 'school8', userId: '705', text: 'Скрытое на площадке', createdAt: 10, hidden: true },
    { id: 'invalid-room', courtId: 'unknown', userId: '706', text: 'Неизвестная комната', createdAt: 11 }
  ]);
  await write('chat-blocks.json', { '1': ['800'] });

  assert.equal((await nativeFetch(base + '/api/chat/activity')).status, 401);
  const { rooms } = await api(1, '/api/chat/activity');
  assert.deepEqual(rooms.map(room => [room.roomId, room.message?.id || null]), [
    ['global', 'global-latest'],
    ['zelenka', 'zelenka-latest'],
    ['kristall', 'kristall-latest'],
    ['school8', null],
    ['school3', null]
  ]);
  assert.equal(rooms[0].message.text, 'Новое общее');
  assert.ok(rooms.every(room => !JSON.stringify(room).includes('Заблокированное')));
  assert.ok(rooms.every(room => !JSON.stringify(room).includes('Скрытое')));
  assert.ok(rooms.every(room => !JSON.stringify(room).includes('Неизвестная комната')));
});

test('chat messages expose validated Telegram profile photos in global and court rooms', async () => {
  await write('chat-messages.json', [
    { id: 'old-photo', userId: '713', name: 'Старый игрок', text: 'Привет', createdAt: 1 },
    { id: 'bad-photo', userId: '714', name: 'Без фото', text: 'Привет', createdAt: 2, photoUrl: 'https://example.com/avatar.jpg' }
  ]);
  await write('profiles.json', { '713': { photoUrl: 'https://t.me/i/userpic/713.jpg' } });

  const legacy = (await api(700, '/api/chat')).messages;
  assert.equal(legacy.find(message => message.id === 'old-photo').photoUrl, 'https://t.me/i/userpic/713.jpg');
  assert.equal(legacy.find(message => message.id === 'bad-photo').photoUrl, '');

  assert.equal((await api(715, '/api/chat', 'POST', { text: 'Общее с фото' }, 'https://t.me/i/userpic/715.jpg')).status, 201);
  assert.equal((await api(716, '/api/chat', 'POST', { text: 'Площадка с фото', courtId: 'school3' }, 'https://t.me/i/userpic/716.jpg')).status, 201);
  assert.equal((await api(700, '/api/chat')).messages.find(message => message.userId === '715').photoUrl, 'https://t.me/i/userpic/715.jpg');
  assert.equal((await api(700, '/api/chat?courtId=school3')).messages.find(message => message.userId === '716').photoUrl, 'https://t.me/i/userpic/716.jpg');
});

test('legacy court records migrate to Zelenka and its photo is served locally', async () => {
  const now = Date.now();
  await write('games.json', [{ id: 'legacy-game', courtId: 'gorky', time: now + 60_000, format: '3×3', capacity: 4, createdBy: '1', players: ['1'] }]);
  await write('checkins.json', { '1': { courtId: 'gorky', format: '3×3', name: 'Игрок 1', updatedAt: now, expiresAt: now + 60_000 } });
  await write('court-subscriptions.json', { '1': ['gorky', 'zelenka', 'kristall'] });
  await app.migrateLegacyCourtReferences();

  assert.equal((await read('games.json'))[0].courtId, 'zelenka');
  assert.equal((await read('checkins.json'))['1'].courtId, 'zelenka');
  assert.deepEqual((await read('court-subscriptions.json'))['1'], ['zelenka', 'kristall']);
  assert.equal((await api(1, '/api/games')).games[0].courtId, 'zelenka');
  assert.equal((await api(1, '/api/activity')).mine.courtId, 'zelenka');
  assert.deepEqual((await api(1, '/api/court-subscriptions')).courtIds, ['zelenka', 'kristall']);

  const photo = await nativeFetch(base + '/assets/courts/zelenka.jpg');
  assert.equal(photo.status, 200);
  assert.match(photo.headers.get('content-type'), /image\/jpeg/);
  assert.ok((await photo.arrayBuffer()).byteLength > 0);
  const schoolPhoto = await nativeFetch(base + '/assets/courts/school3.jpg');
  assert.equal(schoolPhoto.status, 200);
  assert.match(schoolPhoto.headers.get('content-type'), /image\/jpeg/);
  assert.ok((await schoolPhoto.arrayBuffer()).byteLength > 0);
  const school8Photo = await nativeFetch(base + '/assets/courts/school8.jpg');
  assert.equal(school8Photo.status, 200);
  assert.match(school8Photo.headers.get('content-type'), /image\/jpeg/);
  assert.ok((await school8Photo.arrayBuffer()).byteLength > 0);
});

test('one shared check-in per player; another device sees it; renewal, moving and leaving work', async () => {
  let result = await api(1, '/api/checkin', 'POST', { courtId: 'zelenka', format: '3×3', userId: '99' });
  assert.equal(result.status, 200); assert.equal(result.mine.courtId, 'zelenka');
  assert.equal(result.mine.expiresAt - result.mine.updatedAt, 7200000);
  let other = await api(2, '/api/activity');
  assert.equal(other.mine, null); assert.equal(other.courts.find(c => c.courtId === 'zelenka').players[0].userId, '1');
  await api(1, '/api/checkin', 'POST', { courtId: 'zelenka', format: '5×5' });
  other = await api(2, '/api/activity'); assert.equal(other.courts.find(c => c.courtId === 'zelenka').players.length, 1);
  assert.equal(other.courts.find(c => c.courtId === 'zelenka').players[0].format, '5×5');
  await api(1, '/api/checkin', 'POST', { courtId: 'kristall', format: 'Просто бросаю' });
  other = await api(2, '/api/activity'); assert.equal(other.courts.find(c => c.courtId === 'zelenka').players.length, 0);
  assert.equal(other.courts.find(c => c.courtId === 'kristall').players.length, 1);
  await api(2, '/api/checkin', 'DELETE', { userId: '1' });
  assert.ok((await api(1, '/api/activity')).mine);
  await api(1, '/api/checkin', 'DELETE'); assert.equal((await api(1, '/api/activity')).mine, null);
});

test('expired presence disappears and parallel check-ins do not overwrite each other', async () => {
  await Promise.all(Array.from({ length: 10 }, (_, n) => api(n + 1, '/api/checkin', 'POST', { courtId: 'zelenka', format: '3×3' })));
  assert.equal((await api(1, '/api/activity')).courts.find(c => c.courtId === 'zelenka').players.length, 10);
  const rows = await read('checkins.json'); rows['1'].expiresAt = Date.now() - 1; await write('checkins.json', rows);
  const result = await api(1, '/api/activity'); assert.equal(result.mine, null); assert.equal(result.courts.find(c => c.courtId === 'zelenka').players.length, 9);
});

test('subscriptions are explicit, independent and retained under concurrent updates', async () => {
  assert.deepEqual((await api(1, '/api/court-subscriptions')).courtIds, []);
  await Promise.all([subscribe(1, 'zelenka'), subscribe(1, 'kristall'), subscribe(2, 'zelenka')]);
  assert.deepEqual(new Set((await api(1, '/api/court-subscriptions')).courtIds), new Set(['zelenka', 'kristall']));
  await subscribe(1, 'zelenka', false);
  assert.deepEqual((await api(1, '/api/court-subscriptions')).courtIds, ['kristall']);
  assert.deepEqual((await api(2, '/api/court-subscriptions')).courtIds, ['zelenka']);
  assert.equal((await subscribe(1, 'unknown')).status, 400);
});

test('only the organizer recruits; alerts respect court subscriptions, membership and blocks', async () => {
  const game = await createGame();
  assert.equal(game.createdBy, '1');
  await Promise.all([subscribe(2), subscribe(3, 'kristall'), subscribe(4), subscribe(5)]);
  await api(4, `/api/games/${game.id}/join`, 'POST', {});
  await api(5, '/api/blocks', 'POST', { userId: '1', blocked: true });
  assert.equal((await recruit(2, game.id)).status, 403);
  const result = await recruit(1, game.id); assert.equal(result.status, 200); assert.equal(result.game.recruiting, true);
  assert.equal(result.game.recruitment, undefined, 'Private delivery targets must not leak');
  await app.scanRecruitmentAlerts(); await app.scanRecruitmentAlerts();
  assert.deepEqual(deliveries.map(d => d.chat_id), ['2']); assert.match(deliveries[0].text, /свободных мест: 2/);
  assert.match(deliveries[0].text, /Сахалин/);
  await recruit(1, game.id); await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 1);
});

test('unsubscribe or stop before delivery cancels queued alerts', async () => {
  let game = await createGame(); await subscribe(2); await recruit(1, game.id); await subscribe(2, 'zelenka', false);
  await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 0);
  game = await createGame(); await subscribe(2); await recruit(1, game.id); await recruit(1, game.id, false);
  await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 0);
});

test('filling the game stops recruitment; leaving does not restart invitations; retries are limited', async () => {
  const game = await createGame(1, 2); await subscribe(3); await recruit(1, game.id);
  const responses = await Promise.all([api(2, `/api/games/${game.id}/join`, 'POST', {}), api(4, `/api/games/${game.id}/join`, 'POST', {})]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  let listed = (await api(1, '/api/games')).games[0]; assert.equal(listed.recruiting, false);
  await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 0);
  assert.equal((await recruit(1, game.id)).status, 409);
  await api(Number(listed.players.find(id => id !== '1')), `/api/games/${game.id}/leave`, 'POST', {});
  assert.equal((await recruit(1, game.id)).status, 429);
  const stored = await read('games.json'); stored[0].lastRecruitAt = Date.now() - 1800001; await write('games.json', stored);
  assert.equal((await recruit(1, game.id)).status, 200);
});

test('1×1 format is limited to two players and supports two-person games', async () => {
  const time = Date.now() + 150 * 60_000;
  assert.equal((await api(1, '/api/games', 'POST', { courtId: 'zelenka', time, capacity: 4, format: '1×1' })).status, 400);

  const game = await createGame(1, 2, 150, '1×1');
  assert.equal(game.capacity, 2);
  assert.equal(game.format, '1×1');
  assert.equal((await api(2, `/api/games/${game.id}/join`, 'POST', {})).status, 200);
  assert.equal((await api(3, `/api/games/${game.id}/join`, 'POST', {})).status, 409);
});

test('game formats and player capacity follow court limits', async () => {
  const time = Date.now() + 150 * 60_000;
  for (const format of ['4×4', '5×5']) {
    assert.equal((await api(1, '/api/games', 'POST', { courtId: 'kristall', time, capacity: format === '4×4' ? 8 : 10, format })).status, 400);
  }
  assert.equal((await api(1, '/api/games', 'POST', { courtId: 'kristall', time, capacity: 4, format: '3×3' })).status, 400);

  const twoOnTwo = await api(1, '/api/games', 'POST', { courtId: 'kristall', time, capacity: 4, format: '2×2' });
  const crystalGame = await api(1, '/api/games', 'POST', { courtId: 'kristall', time, capacity: 6, format: '3×3' });
  assert.equal(twoOnTwo.status, 201);
  assert.equal(crystalGame.status, 201);
  assert.equal(crystalGame.game.capacity, 6);

  const fourOnFour = await api(2, '/api/games', 'POST', { courtId: 'school8', time, capacity: 8, format: '4×4' });
  const fiveOnFive = await api(3, '/api/games', 'POST', { courtId: 'school3', time, capacity: 10, format: '5×5' });
  assert.equal(fourOnFour.status, 201);
  assert.equal(fiveOnFive.status, 201);
});

test('full games have an ordered waitlist with idempotent concurrent joins', async () => {
  const game = await createGame(1, 2);
  assert.equal((await waitlist(3, game.id)).status, 409);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  const duplicate = await Promise.all([waitlist(3, game.id), waitlist(3, game.id)]);
  assert.deepEqual(duplicate.map(response => response.status), [200, 200]);
  assert.equal((await waitlist(4, game.id)).status, 200);
  assert.equal((await waitlist(1, game.id)).status, 409);
  assert.equal((await waitlist(2, game.id)).status, 409);
  const first = (await api(3, '/api/games')).games[0];
  const second = (await api(4, '/api/games')).games[0];
  assert.equal(first.waitlistPosition, 1);
  assert.equal(second.waitlistPosition, 2);
  assert.equal(first.waitlistCount, 2);
  assert.equal(first.waitlist, undefined, 'Other players’ Telegram IDs are never exposed');
  await waitlist(3, game.id, 'leave');
  assert.equal((await api(4, '/api/games')).games[0].waitlistPosition, 1);
});

test('a released seat is reserved atomically and only the offered player can accept it', async () => {
  const game = await createGame(1, 2);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await api(2, `/api/games/${game.id}/leave`, 'POST', {});
  const expiresAt = (await api(3, '/api/games')).games[0].waitlistOfferExpiresAt;
  assert.ok(expiresAt - Date.now() > 9 * 60_000 && expiresAt - Date.now() <= 10 * 60_000);
  assert.equal((await api(4, `/api/games/${game.id}/join`, 'POST', {})).status, 409);
  const attempts = await Promise.all([offer(3, game.id, true), offer(3, game.id, true)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  const stored = await read('games.json');
  assert.equal(stored[0].players.filter(id => id === '3').length, 1);
  assert.equal(stored[0].players.length, stored[0].capacity);
});

test('organizer summaries distinguish players who have not been asked yet', async () => {
  const game = await createGame(1, 4, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});

  const summary = (await api(1, '/api/games')).games[0].confirmationSummary;
  assert.deepEqual(summary, { confirmed: 0, pending: 0, notRequested: 2, removed: 0, freeSeats: 2, waitlistCount: 0, reservedUntil: null });
});

test('RSVP requests are stored per game, delivered once and remain visible when Telegram delivery fails', async () => {
  const game = await createGame(1, 4, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await api(3, `/api/games/${game.id}/join`, 'POST', {});
  await api(2, '/api/blocks', 'POST', { userId: '1', blocked: true });
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  failDelivery = true;

  await app.scanGameConfirmations();
  assert.deepEqual(deliveries.map(message => message.chat_id).sort(), ['1', '3'], 'Blocked participants keep in-app status but receive no Telegram message');
  assert.ok(deliveries.every(message => /Подтверди участие/.test(message.text)));
  assert.equal((await api(2, '/api/games')).games[0].confirmationStatus, 'pending');
  const stored = await read('games.json');
  assert.deepEqual(stored[0].players.map(id => stored[0].confirmations[id].status), ['pending', 'pending', 'pending']);
  const organizerGame = (await api(1, '/api/games')).games[0];
  assert.deepEqual(organizerGame.confirmationSummary, { confirmed: 0, pending: 3, notRequested: 0, removed: 0, freeSeats: 1, waitlistCount: 0, reservedUntil: null });
  assert.equal((await api(2, '/api/games')).games[0].confirmationSummary, null, 'Player summaries stay private to the organizer');

  failDelivery = false;
  await app.scanGameConfirmations();
  assert.equal(deliveries.length, 2, 'A restart/rescan must not duplicate claimed reminders');
  assert.equal((await api(2, '/api/games')).games[0].confirmationStatus, 'pending');

  const serverPath = require.resolve('../server');
  const loadedModule = require.cache[serverPath];
  delete require.cache[serverPath];
  const restartedApp = require('../server');
  require.cache[serverPath] = loadedModule;
  await restartedApp.scanGameConfirmations();
  assert.equal(deliveries.length, 2, 'A fresh scheduler instance must honor persisted delivery claims');
});

test('one persisted 90-minute reminder goes only to participants still pending', async () => {
  const game = await createGame(1, 4, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await api(3, `/api/games/${game.id}/join`, 'POST', {});
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  await app.scanGameConfirmations();
  assert.deepEqual(deliveries.map(message => message.chat_id).sort(), ['1', '2', '3']);

  await confirmation(1, game.id, 'confirm');
  await confirmation(3, game.id, 'confirm');
  const games = await read('games.json');
  const stored = games.find(item => item.id === game.id);
  stored.time = Date.now() + 80 * 60_000;
  stored.confirmations['2'].requestedAt = Date.now() - 30 * 60_000;
  await write('games.json', games);

  failDelivery = true;
  await app.scanGameConfirmations();
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries[3].chat_id, '2');
  assert.match(deliveries[3].text, /Напоминание: подтверди участие/);
  const organizerGame = (await api(1, '/api/games')).games[0];
  assert.deepEqual(organizerGame.confirmationSummary, { confirmed: 2, pending: 1, notRequested: 0, removed: 0, freeSeats: 1, waitlistCount: 0, reservedUntil: null });
  failDelivery = false;
  await app.scanGameConfirmations();
  assert.equal(deliveries.length, 4, 'The reminder is not repeated on rescan');
  const serverPath = require.resolve('../server');
  const loadedModule = require.cache[serverPath];
  delete require.cache[serverPath];
  const restartedApp = require('../server');
  require.cache[serverPath] = loadedModule;
  await restartedApp.scanGameConfirmations();
  assert.equal(deliveries.length, 4, 'The reminder claim survives a fresh scheduler instance');
});

test('confirmation keeps a seat through the one-hour cutoff', async () => {
  const game = await createGame(1, 2, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  await app.scanGameConfirmations();

  assert.equal((await confirmation(2, game.id, 'confirm')).status, 200);
  assert.equal((await api(2, '/api/games')).games[0].confirmationStatus, 'confirmed');
  await setGameStart(game.id, 50);
  await app.scanGameConfirmations();

  const stored = await read('games.json');
  assert.ok(stored[0].players.includes('2'));
  assert.equal(stored[0].confirmations['2'].status, 'confirmed');
  assert.equal((await api(3, '/api/games')).games[0].waitlistPosition, 1);
});

test('early RSVP refusal releases the seat to the first eligible waitlisted player', async () => {
  const game = await createGame(1, 2, 150);
  const otherGame = await createGame(5, 3, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await api(2, `/api/games/${otherGame.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await api(3, '/api/blocks', 'POST', { userId: '1', blocked: true });
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  await app.scanGameConfirmations();

  const refused = await confirmation(2, game.id, 'decline');
  assert.equal(refused.status, 200);
  assert.equal(refused.game.confirmationStatus, 'declined');
  const stored = await read('games.json');
  assert.ok(!stored[0].players.includes('2'));
  assert.equal(stored[0].waitlistOffer.userId, '4', 'Blocked candidates are skipped without changing queue order');
  assert.ok(stored.find(item => item.id === otherGame.id).players.includes('2'), 'Declining this game must not remove the same player from another game');
  await app.scanWaitlistOffers();
  assert.ok((await api(4, '/api/games')).games[0].waitlistOfferExpiresAt > Date.now());
  const organizerGame = (await api(1, '/api/games')).games.find(item => item.id === game.id);
  assert.equal(organizerGame.confirmationSummary.removed, 1);
  assert.ok(organizerGame.confirmationSummary.reservedUntil > Date.now());
  assert.equal((await offer(4, game.id, true)).status, 200);
  const filledGame = (await api(1, '/api/games')).games.find(item => item.id === game.id);
  assert.equal(filledGame.confirmationSummary.freeSeats, 0);
  assert.equal(filledGame.confirmationSummary.reservedUntil, null);
});

test('one-hour timeout removes only pending players and immediately advances the waitlist', async () => {
  const game = await createGame(1, 2, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  await app.scanGameConfirmations();
  await confirmation(1, game.id, 'confirm');
  await setGameStart(game.id, 50);
  assert.equal((await confirmation(2, game.id, 'confirm')).status, 410, 'Confirmation closes at the one-hour cutoff');
  await app.scanGameConfirmations();

  const stored = await read('games.json');
  assert.ok(stored[0].players.includes('1'));
  assert.ok(!stored[0].players.includes('2'));
  assert.equal(stored[0].confirmations['2'].status, 'expired');
  assert.equal(stored[0].waitlistOffer.userId, '3');
  await app.scanWaitlistOffers();
  assert.ok((await api(3, '/api/games')).games[0].waitlistOfferExpiresAt > Date.now());
});

test('late scans preserve legacy participants and cancel/join/leave races stay game-scoped', async () => {
  const legacy = { id: 'legacy-rsvp', courtId: 'zelenka', time: Date.now() + 50 * 60_000, format: '3×3', capacity: 3, createdBy: '1', players: ['1', '2'] };
  await write('games.json', [legacy]);
  await app.scanGameConfirmations();
  const preserved = await read('games.json');
  assert.deepEqual(preserved[0].players, ['1', '2']);
  assert.equal(preserved[0].confirmations['2'].reason, 'confirmation-window-missed');

  const game = await createGame(1, 2, 150);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await app.scanGameConfirmations();
  await setGameStart(game.id, 110);
  await app.scanGameConfirmations();
  await setGameStart(game.id, 50);
  const outcomes = await Promise.all([
    confirmation(2, game.id, 'confirm'),
    api(2, `/api/games/${game.id}/leave`, 'POST', {}),
    api(4, `/api/games/${game.id}/join`, 'POST', {}),
    api(1, `/api/games/${game.id}/cancel`, 'POST', {}),
    app.scanGameConfirmations()
  ]);
  assert.ok(outcomes[3].status === 200 || outcomes[3].status === 404);
  const cancelled = (await read('games.json')).find(item => item.id === game.id);
  assert.ok(cancelled.cancelledAt);
  assert.deepEqual(cancelled.waitlist, []);
  assert.equal(cancelled.waitlistOffer, null);
  await app.scanGameConfirmations();
  await app.scanWaitlistOffers();
  assert.equal((await read('games.json')).find(item => item.id === game.id).waitlistOffer, null);

  const lateJoin = await createGame(1, 3, 150);
  await setGameStart(lateJoin.id, 50);
  assert.equal((await api(2, `/api/games/${lateJoin.id}/join`, 'POST', {})).game.confirmationStatus, 'confirmed');
  await app.scanGameConfirmations();
  assert.ok((await read('games.json')).find(item => item.id === lateJoin.id).players.includes('2'));
});

test('offer timeout removes the first candidate and promotes the next in order', async () => {
  const game = await createGame(1, 2);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await api(2, `/api/games/${game.id}/leave`, 'POST', {});
  await app.scanWaitlistOffers();
  assert.deepEqual(deliveries.map(message => message.chat_id), ['3']);
  const stored = await read('games.json');
  stored[0].waitlistOffer.expiresAt = Date.now() - 1;
  await write('games.json', stored);
  await app.scanWaitlistOffers();
  assert.deepEqual(deliveries.map(message => message.chat_id), ['3', '4']);
  assert.equal((await api(4, '/api/games')).games[0].waitlistPosition, 1);
  assert.ok((await api(4, '/api/games')).games[0].waitlistOfferExpiresAt > Date.now());
});

test('leaving the queue while holding an offer immediately releases it to the next player', async () => {
  const game = await createGame(1, 2);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await api(2, `/api/games/${game.id}/leave`, 'POST', {});
  await waitlist(3, game.id, 'leave');
  assert.equal((await api(3, '/api/games')).games[0].waitlistPosition, null);
  assert.ok((await api(4, '/api/games')).games[0].waitlistOfferExpiresAt > Date.now());
});

test('declining or leaving an offer advances the queue; cancelled and deleted games close it', async () => {
  const game = await createGame(1, 2);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await api(2, `/api/games/${game.id}/leave`, 'POST', {});
  assert.equal((await offer(3, game.id, false)).status, 200);
  assert.ok((await api(4, '/api/games')).games[0].waitlistOfferExpiresAt > Date.now());
  assert.equal((await api(2, `/api/games/${game.id}/cancel`, 'POST', {})).status, 403);
  assert.equal((await api(1, `/api/games/${game.id}/cancel`, 'POST', {})).status, 200);
  await app.scanWaitlistOffers();
  assert.equal(deliveries.length, 0);
  const cancelled = await read('games.json');
  assert.deepEqual(cancelled[0].waitlist, []);
  assert.equal(cancelled[0].waitlistOffer, null);
  assert.deepEqual((await api(4, '/api/games')).games, []);
  assert.equal((await api(4, `/api/games/${game.id}/offer`, 'POST', { accept: true })).status, 404);

  const missing = await createGame();
  await write('games.json', []);
  assert.equal((await waitlist(2, missing.id)).status, 404);
});

test('blocked players are skipped and failed Telegram delivery leaves an in-app offer', async () => {
  const game = await createGame(1, 2);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await waitlist(3, game.id);
  await waitlist(4, game.id);
  await api(3, '/api/blocks', 'POST', { userId: '1', blocked: true });
  await api(2, `/api/games/${game.id}/leave`, 'POST', {});
  failDelivery = true;
  await app.scanWaitlistOffers();
  assert.deepEqual(deliveries.map(message => message.chat_id), ['4']);
  const gameForPlayer = (await api(4, '/api/games')).games[0];
  assert.ok(gameForPlayer.waitlistOfferExpiresAt > Date.now());
  assert.equal((await offer(4, game.id, true)).status, 200);
});

test('legacy games without waitlist fields remain readable and can use the queue', async () => {
  const game = { id: 'legacy-game', courtId: 'zelenka', time: Date.now() + 60_000, format: '3×3', capacity: 2, createdBy: '1', players: ['1', '2'] };
  await write('games.json', [game]);
  const listed = (await api(3, '/api/games')).games[0];
  assert.equal(listed.waitlistCount, 0);
  assert.equal(listed.waitlistPosition, null);
  assert.equal((await waitlist(3, game.id)).status, 200);
  assert.equal((await api(3, '/api/games')).games[0].waitlistPosition, 1);
  const stored = await read('games.json');
  stored[0].time = Date.now() - 1;
  await write('games.json', stored);
  assert.deepEqual((await api(3, '/api/games')).games, []);
  assert.equal((await waitlist(3, game.id)).status, 404);
});

test('recipient cooldown spans games and failed deliveries are not repeatedly sent', async () => {
  await subscribe(2); const first = await createGame(); await recruit(1, first.id);
  failDelivery = true; await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 1);
  failDelivery = false; await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 1);
  const second = await createGame(3); await recruit(3, second.id); await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 1);
});

test('expired games cannot recruit or send queued alerts', async () => {
  const game = await createGame(); await subscribe(2); await recruit(1, game.id);
  const stored = await read('games.json'); stored[0].time = Date.now() - 1; await write('games.json', stored);
  assert.equal((await recruit(1, game.id)).status, 404);
  await app.scanRecruitmentAlerts(); assert.equal(deliveries.length, 0);
});

test('reminder delivery does not overwrite a concurrent opt-out', async () => {
  const game = await createGame(1, 4, 15);
  await api(2, `/api/games/${game.id}/join`, 'POST', {});
  await api(2, '/api/notifications', 'POST', { enabled: true });
  duringDelivery = () => api(2, '/api/notifications', 'POST', { enabled: false });
  await app.scanGameReminders();
  assert.equal((await api(2, '/api/notifications')).enabled, false);
  assert.deepEqual((await read('notifications.json'))['2'].delivered, [game.id]);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
function functionSource(name) {
  const start = script.search(new RegExp('^    (?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, 'Function exists: ' + name);
  const tail = script.slice(start);
  const next = tail.slice(1).search(/^    (?:async )?function /m);
  return next < 0 ? tail : tail.slice(0, next + 1);
}
function sandbox(telegramInitData = 'signed-test-user') {
  const nodes = new Map(), writes = [], applied = [];
  const doc = { hidden: false, getElementById(id) { if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', innerHTML: '', dataset: {}, classList: { contains: () => false, toggle: () => {} }, querySelectorAll: () => [], setAttribute: () => {} }); return nodes.get(id); } };
  const ctx = vm.createContext({ telegramInitData, courts: [{ id: 'zelenka', short: 'Зелёнка', name: 'Площадка', address: 'Зелёнка', surface: 'Открытая' }, { id: 'kristall', short: 'Кристалл' }], checkedIn: null, playerId: '1', selectedCourtId: 'zelenka', selectedFormat: '3×3', profilePrefs: {}, currentTab: 'map', document: doc, localStorage: { removeItem: key => writes.push(key), setItem: (key, value) => writes.push([key, value]) }, render: () => {}, refreshCourtGame: () => {}, toast: () => {}, updateSubscriptionButton: () => {}, applyActivity: value => applied.push(value), uiIcon: () => '<svg></svg>', console, Date, Set, Math });
  const variables = script.slice(script.indexOf('    let presenceSnapshot='), script.indexOf('    function updatePresence()'));
  vm.runInContext(variables, ctx);
  for (const name of ['updatePresence', 'syncPresenceControls', 'loadActivity', 'checkIn', 'courtVisual', 'refreshCourtDetail', 'playersNeeded', 'recruitmentControls', 'formatRsvpCountdown', 'escapeChat']) vm.runInContext(functionSource(name), ctx);
  return { ctx, nodes, writes, applied, run: code => vm.runInContext(code, ctx) };
}

test('complete application script compiles', () => { new vm.Script(script); });

test('RSVP countdown formats time remaining without storing a timer per game', () => {
  const s = sandbox();
  assert.equal(s.run('formatRsvpCountdown(90000, 0)'), 'До дедлайна: 1 мин 30 сек');
  assert.equal(s.run('formatRsvpCountdown(90000, 90000)'), 'Дедлайн прошёл');
});

test('first run skips profile onboarding and keeps Telegram identity and manual profile editing', () => {
  assert.doesNotMatch(html, /welcomeModal|welcomeSave|welcomeLater|Соберём твой профиль/);
  assert.doesNotMatch(script, /\bstartOnboarding\b|court-onboarding-complete/);
  assert.match(script, /render\(\);requestAnimationFrame\(\(\)=>\{initMap\(\);openInvitedGame\(\)\}\)/);

  const nodes = new Map();
  for (const id of ['profilePanel', 'profileAvatar', 'profileName', 'profileHandle', 'profileNickname', 'profilePosition', 'profileLevel', 'profileHomeCourt', 'profileEdit', 'profileEditor', 'createTeamButton', 'teamName', 'teamDescription', 'profileCancel', 'profileSave', 'profileCheckin']) {
    nodes.set(id, { value: '', textContent: '', classList: { toggle(name) { this.toggled = name; } }, replaceChildren(...children) { this.children = children; } });
  }
  const ctx = vm.createContext({
    telegramInitData: 'signed-test-user',
    telegramApp: { initDataUnsafe: { user: { first_name: 'Алексей', last_name: 'Игроков', username: 'alex', photo_url: 'https://t.me/i/userpic/alex.jpg' } } },
    profilePrefs: {}, games: [], playerId: '42', checkedIn: null, activityStats: null, playerRating: { overall: 60, wins: 0 }, courts: [], socialInterests: [],
    socialCover: () => 'lines', uiIcon: () => '', socialTags: () => '', plusTeaser: () => '', escapeChat: String, Date,
    document: { getElementById: id => nodes.get(id), createElement: () => ({}) },
    renderTeams() {}, decoratePlus() {}, setupSocialProfile() {}, saveSocialProfile() {}
  });
  vm.runInContext(functionSource('renderProfile'), ctx);
  ctx.renderProfile();

  assert.equal(nodes.get('profileName').textContent, 'Алексей Игроков');
  assert.equal(nodes.get('profileAvatar').children[0].src, 'https://t.me/i/userpic/alex.jpg');
  assert.match(nodes.get('profilePanel').innerHTML, /OVR <b>60<\/b><small>0 побед<\/small>/);
  nodes.get('profileEdit').onclick();
  assert.equal(nodes.get('profileEditor').classList.toggled, 'open');
  assert.match(nodes.get('profilePanel').innerHTML, /id="profileNickname"/);
  assert.match(nodes.get('profilePanel').innerHTML, /id="profileHomeCourt"/);
});

test('profile save sends visibility independently from Telegram contact permission', async () => {
  const values = {
    profileNickname: { value: 'Игрок' }, profilePosition: { value: 'Любая позиция' }, profileArchetype: { value: 'Плеймейкер' }, profileLevel: { value: 'Любитель' },
    profileHomeCourt: { value: '' }, profileBio: { value: 'Описание' }, profileAvailability: { value: 'Вечером' },
    profileCover: { value: 'lines' }, profileAllowContact: { checked: true }, profileVisibility: { checked: false },
    profileSave: { disabled: false, textContent: '', isConnected: true }
  };
  const nodes = new Map(Object.entries(values));
  let savedBody = null;
  const ctx = vm.createContext({
    telegramInitData: 'signed-test-user', profilePrefs: {}, profileSaving: false, profileCoverUploading: false,
    pendingProfileCover: null,
    document: {
      getElementById(id) { return nodes.get(id) || { value: '', checked: false }; },
      querySelectorAll: () => []
    },
    gamesApi: async (route, method, body) => { savedBody = body; return { profile: body }; },
    localStorage: { setItem() {}, removeItem() {} },
    renderProfile() {}, toast() {}, console
  });
  vm.runInContext(functionSource('saveSocialProfile'), ctx);

  await ctx.saveSocialProfile();
  assert.equal(savedBody.profileVisibility, 'closed');
  assert.equal(savedBody.allowContact, true);
  assert.equal(savedBody.archetype, 'Плеймейкер');
});

test('team profile shows escaped seasonal standings, under-threshold teams and report controls', () => {
  const myTeam = { id: 'my-team', name: '<img src=x>', createdBy: '1' };
  const opponent = { id: 'opponent', name: 'Соперники', createdBy: '2' };
  const panel = { innerHTML: '' }, season = {};
  const nodes = new Map([['teamRatingPanel', panel], ['teamRatingSeason', season]]);
  const ctx = vm.createContext({
    teams: [myTeam, opponent], playerId: '1', teamRatingsData: {
      season: 2026, seasons: [2026, 2025], today: '2026-03-15', initialElo: 1000, kFactor: 32, minimumMatches: 3,
      standings: [
        { teamId: myTeam.id, name: myTeam.name, matches: 1, wins: 1, losses: 0, draws: 0, rating: 1016, eligible: false },
        { teamId: opponent.id, name: opponent.name, matches: 3, wins: 2, losses: 1, draws: 0, rating: 1000, eligible: true }
      ]
    },
    teamMatchesData: [{
      id: 'match-id', teamIds: [myTeam.id, opponent.id], teams: [myTeam, opponent], playedOn: '2026-03-15', season: 2026,
      status: 'disputed', myTeamId: myTeam.id, myReport: { scoreFor: 20, scoreAgainst: 18 }, opponentReported: true,
      reports: { [myTeam.id]: { scoreFor: 20, scoreAgainst: 18 }, [opponent.id]: { scoreFor: 17, scoreAgainst: 20 } }
    }],
    teamRatingSeason: '', document: { getElementById: id => nodes.get(id) || null, querySelectorAll: () => [] },
    escapeChat: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
    newTeamMatchId: () => 'new-match-id', loadTeamRatingData() {}, toast() {}, gamesApi() {}, console
  });
  vm.runInContext(functionSource('renderTeamRatingPanel'), ctx);
  ctx.renderTeamRatingPanel({ after() {} });
  assert.match(panel.innerHTML, /Турнирная таблица/);
  assert.match(panel.innerHTML, /Недостаточно матчей/);
  assert.match(panel.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(panel.innerHTML, /<img src=x>/);
  assert.match(panel.innerHTML, /data-match-report="match-id"/);
  assert.match(panel.innerHTML, /Отменить спорный матч/);
  assert.match(panel.innerHTML, /value="2026-03-15"/);
});

test('result submission sends winners, every player box score and the selected MVP', async () => {
  const winners = [{ value: '1' }];
  const rows = [
    { dataset: { playerStatRow: '1' }, querySelectorAll: () => [
      { dataset: { stat: 'points' }, valueAsNumber: 12 },
      { dataset: { stat: 'rebounds' }, valueAsNumber: 4 },
      { dataset: { stat: 'assists' }, valueAsNumber: 3 }
    ] },
    { dataset: { playerStatRow: '2' }, querySelectorAll: () => [
      { dataset: { stat: 'points' }, valueAsNumber: 2 },
      { dataset: { stat: 'rebounds' }, valueAsNumber: 8 },
      { dataset: { stat: 'assists' }, valueAsNumber: 1 }
    ] }
  ];
  const card = {
    querySelectorAll(selector) { return selector === 'input[data-winner]:checked' ? winners : rows; },
    querySelector: () => ({ value: '1' })
  };
  const button = { disabled: false, closest: () => card };
  let submitted = null;
  const ctx = vm.createContext({
    encodeURIComponent, resultCandidates: [{ id: 'game-1' }], playerRating: { overall: 60, wins: 0 },
    seasonProgress: null, seasonLeaderboard: [], currentTab: 'games',
    gamesApi: async (route, method, body) => { submitted = body; return { rating: { overall: 61, wins: 1 }, progress: { games: 1 }, seasonLeaderboard: [] }; },
    renderGames() {}, toast() {}, loadSharedGames() {}
  });
  vm.runInContext(functionSource('submitGameResult'), ctx);
  await ctx.submitGameResult('game-1', button);
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)), {
    winnerIds: ['1'], mvpId: '1',
    playerStats: {
      '1': { points: 12, rebounds: 4, assists: 3 },
      '2': { points: 2, rebounds: 8, assists: 1 }
    }
  });
  assert.equal(ctx.resultCandidates.length, 0);
  assert.equal(ctx.seasonProgress.games, 1);
});

test('MyPLAYER progress shows season level, box score badges and leaderboard', () => {
  const ctx = vm.createContext({ Date, escapeChat: String, uiIcon: name => name });
  vm.runInContext(functionSource('playerProgressMarkup'), ctx);
  const html = ctx.playerProgressMarkup({
    season: 2026, games: 3, wins: 2, points: 24, rebounds: 18, assists: 9,
    mvpAwards: 1, xp: 400, level: 1, levelProgress: 400, xpPerLevel: 500,
    badges: [{ id: 'sharpshooter', name: 'Снайпер', description: '10+ очков', unlocked: true }]
  }, [{ rank: 1, name: 'Игрок', archetype: 'Снайпер', level: 2, xp: 600 }]);
  assert.match(html, /СЕЗОН 2026/);
  assert.match(html, /400 XP/);
  assert.match(html, /Снайпер/);
  assert.match(html, /Игрок/);
  assert.match(html, /Очков|очков/);
});

test('profile cover presets and custom image paths are restricted to generated values', () => {
  const ctx = vm.createContext({ telegramInitData: 'signed-test-user', playerId: '42', PROFILE_COVER_LOCAL_KEY: 'court-profile-cover', console, localStorage: { getItem: () => null } });
  for (const name of ['socialCover', 'localProfileCover', 'applySocialCover']) vm.runInContext(functionSource(name), ctx);
  for (const cover of ['lines', 'night', 'sunset', 'hardwood', 'arena', 'dawn', 'custom']) {
    ctx.coverName = cover;
    assert.equal(vm.runInContext('socialCover(coverName)', ctx), cover);
  }
  assert.equal(vm.runInContext("socialCover('https://example.com/banner.jpg')", ctx), 'lines');

  const element = { className: '', style: {} };
  ctx.element = element;
  ctx.profile = { cover: 'custom', coverImageId: 'a'.repeat(32) };
  vm.runInContext("applySocialCover(element, profile, '42')", ctx);
  assert.equal(element.className, 'social-cover cover-custom');
  assert.equal(element.style.backgroundImage, `url("/profile-covers/42-${'a'.repeat(32)}.jpg")`);

  ctx.profile = { cover: 'custom', coverImageId: 'bad-id' };
  vm.runInContext("applySocialCover(element, profile, '42')", ctx);
  assert.equal(element.className, 'social-cover cover-lines');
  assert.equal(element.style.backgroundImage, '');

  ctx.profile = { cover: 'custom', coverImageId: 'a'.repeat(32) };
  vm.runInContext("applySocialCover(element, profile, '42\"><img src=x>')", ctx);
  assert.equal(element.className, 'social-cover cover-lines');
  ctx.telegramInitData = '';
  ctx.localStorage.getItem = key => key === 'court-profile-cover' ? 'data:image/jpeg;base64,/9j/2Q==' : null;
  vm.runInContext("applySocialCover(element, {cover:'custom'}, '42')", ctx);
  assert.equal(element.className, 'social-cover cover-custom');
  assert.equal(element.style.backgroundImage, 'url(\"data:image/jpeg;base64,/9j/2Q==\")');
  ctx.localStorage.getItem = () => 'data:image/jpeg;base64,abc\") url(https://example.com/x)';
  vm.runInContext("applySocialCover(element, {cover:'custom'}, '42')", ctx);
  assert.equal(element.className, 'social-cover cover-lines');
  assert.equal(element.style.backgroundImage, '');
});

test('profile cover images are cropped to banner dimensions and encoded as bounded JPEGs', async () => {
  const draws = [];
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ fillRect() {}, drawImage: (...args) => draws.push(args) }),
    toBlob(callback, type) { callback(new Blob(['small image'], { type })); }
  };
  let closed = false;
  const ctx = vm.createContext({
    MAX_PROFILE_COVER_BYTES: 1_000_000, Blob,
    createImageBitmap: async () => ({ width: 4000, height: 1000, close() { closed = true; } }),
    document: { createElement: () => canvas }
  });
  vm.runInContext(functionSource('normalizeProfileCover'), ctx);

  const image = await ctx.normalizeProfileCover({ type: 'image/png', size: 4000 });
  assert.equal(image.type, 'image/jpeg');
  assert.equal(canvas.width, 1600);
  assert.equal(canvas.height, 600);
  assert.equal(draws.length, 1);
  assert.equal(closed, true);
  await assert.rejects(ctx.normalizeProfileCover({ type: 'image/svg+xml', size: 100 }), /JPG, PNG или WebP/);
  await assert.rejects(ctx.normalizeProfileCover({ type: 'image/jpeg', size: 10 * 1024 * 1024 + 1 }), /меньше 10 МБ/);
});

test('header avatar uses Telegram photo URLs and restores the icon after a load failure', () => {
  const fallback = { hidden: false };
  let attachedImage = null;
  const button = {
    querySelector: selector => selector === '.ui-icon' ? fallback : selector === '.header-profile-photo' ? attachedImage : null,
    appendChild(image) { attachedImage = image; },
  };
  const ctx = vm.createContext({
    document: {
      getElementById: id => id === 'headerProfile' ? button : null,
      createElement: () => ({ remove() { attachedImage = null; } }),
    },
  });
  vm.runInContext(functionSource('setHeaderProfilePhoto'), ctx);

  vm.runInContext("setHeaderProfilePhoto('https://example.com/avatar.jpg')", ctx);
  assert.equal(attachedImage, null);
  vm.runInContext("setHeaderProfilePhoto('https://t.me/i/userpic/123.jpg')", ctx);
  assert.equal(attachedImage.src, 'https://t.me/i/userpic/123.jpg');
  assert.equal(attachedImage.referrerPolicy, 'no-referrer');
  assert.equal(fallback.hidden, false);
  const image = attachedImage;
  vm.runInContext("setHeaderProfilePhoto('https://t.me/i/userpic/123.jpg')", ctx);
  assert.equal(attachedImage, image);

  attachedImage.onload();
  assert.equal(fallback.hidden, true);
  attachedImage.onerror();
  assert.equal(attachedImage, null);
  assert.equal(fallback.hidden, false);
});

test('Zelenka uses the verified location and photo; browser records migrate from Gorky', () => {
  const start = script.indexOf('const courts=['), end = script.indexOf('];', start) + 2;
  const courts = vm.runInNewContext(`${script.slice(start, end)};courts`, {});
  const zelenka = courts.find(court => court.id === 'zelenka');
  assert.equal(zelenka.short, 'Зелёнка');
  assert.equal(zelenka.photo, 'assets/courts/zelenka.jpg');
  assert.deepEqual([zelenka.lat, zelenka.lng], [46.941696, 142.750085]);
  assert.equal(courts.find(court => court.id === 'school8').photo, 'assets/courts/school8.jpg');
  assert.equal(courts.find(court => court.id === 'school3').photo, 'assets/courts/school3.jpg');
  assert.deepEqual(Array.from(courts, court => court.id).sort(), ['kristall', 'school3', 'school8', 'zelenka']);

  const storage = new Map([
    ['court-checkin', JSON.stringify({ courtId: 'gorky', format: '3×3' })],
    ['court-games', JSON.stringify([{ courtId: 'gorky' }, { courtId: 'kristall' }])],
    ['court-favorites', JSON.stringify(['gorky', 'zelenka', 'kristall'])]
  ]);
  const ctx = vm.createContext({ localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) } });
  const migrationStart = script.indexOf('    function migrateLegacyCourtReferences(){');
  const migrationEnd = script.indexOf('    migrateLegacyCourtReferences();', migrationStart);
  vm.runInContext(script.slice(migrationStart, migrationEnd), ctx);
  vm.runInContext('migrateLegacyCourtReferences()', ctx);
  assert.equal(JSON.parse(storage.get('court-checkin')).courtId, 'zelenka');
  assert.deepEqual(JSON.parse(storage.get('court-games')).map(game => game.courtId), ['zelenka', 'kristall']);
  assert.deepEqual(JSON.parse(storage.get('court-favorites')), ['zelenka', 'kristall']);
});

test('game court picker selects a court card instead of a dropdown', () => {
  assert.match(html, /id="gameCourtOptions"[^>]+role="group"/);
  assert.doesNotMatch(html, /<select\b[^>]*id="gameCourt"/);
  assert.match(html, /data-game-court=/);

  const input = { value: 'zelenka' };
  const options = ['zelenka', 'school8'].map(gameCourt => ({
    dataset: { gameCourt },
    pressed: '',
    setAttribute(name, value) { if (name === 'aria-pressed') this.pressed = value; }
  }));
  const document = { getElementById: () => input, querySelectorAll: () => options };
  const ctx = vm.createContext({ courts: options.map(option => ({ id: option.dataset.gameCourt })), document, syncGameFormatOptions() {} });
  vm.runInContext(functionSource('selectGameCourt'), ctx);

  vm.runInContext("selectGameCourt('school8')", ctx);
  assert.equal(input.value, 'school8');
  assert.deepEqual(options.map(option => option.pressed), ['false', 'true']);
  vm.runInContext("selectGameCourt('unknown')", ctx);
  assert.equal(input.value, 'school8');
});

test('game formats set the correct player capacity', () => {
  assert.match(html, /data-format="1×1"/);
  assert.match(html, /data-format="2×2"/);
  assert.match(html, /data-format="4×4"/);
  assert.match(html, /<option>2<\/option>/);
  const capacity = { value: '4', disabled: false };
  const selected = { classList: { remove() {} } };
  const ctx = vm.createContext({
    selectedGameFormat: '3×3', selectedGameCapacity: '6',
    document: { querySelector: () => selected, getElementById: () => capacity }
  });
  vm.runInContext(functionSource('selectGameFormat'), ctx);

  ctx.selectGameFormat({ dataset: { format: '1×1' }, textContent: '1×1', classList: { add() {} } });
  assert.equal(capacity.value, '2');
  assert.equal(capacity.disabled, true);
  ctx.selectGameFormat({ dataset: { format: '2×2' }, textContent: '2×2', classList: { add() {} } });
  assert.equal(capacity.value, '4');
  ctx.selectGameFormat({ dataset: { format: '3×3' }, textContent: '3×3', classList: { add() {} } });
  assert.equal(capacity.value, '6');
  ctx.selectGameFormat({ dataset: { format: '4×4' }, textContent: '4×4', classList: { add() {} } });
  assert.equal(capacity.value, '8');
  ctx.selectGameFormat({ dataset: { format: '5×5' }, textContent: '5×5', classList: { add() {} } });
  assert.equal(capacity.value, '10');
  assert.equal(capacity.disabled, true);
  ctx.selectGameFormat({ dataset: { format: 'Броски' }, textContent: 'Броски', classList: { add() {} } });
  assert.equal(capacity.value, '4');
  assert.equal(capacity.disabled, false);
});

test('court format selector hides formats unavailable at Kristall and falls back to 3×3', () => {
  const formats = ['1×1', '2×2', '3×3', '4×4', '5×5', 'Броски'].map(format => ({
    dataset: { format }, hidden: false
  }));
  const note = { textContent: '' };
  const ctx = vm.createContext({
    selectedGameFormat: '5×5',
    document: {
      querySelectorAll: () => formats,
      getElementById: () => note
    },
  });
  vm.runInContext('function selectGameFormat(button) { selectedGameFormat = button.dataset.format; }', ctx);
  vm.runInContext(functionSource('syncGameFormatOptions'), ctx);
  vm.runInContext("syncGameFormatOptions('kristall')", ctx);
  assert.deepEqual(formats.map(button => button.hidden), [false, false, false, true, true, false]);
  assert.equal(ctx.selectedGameFormat, '3×3');
  assert.match(note.textContent, /две площадки/);
});

test('court details open the matching court chat without changing the global chat entry', () => {
  assert.match(html, /id="courtChatButton"[^>]*>Чат площадки/);
  assert.match(html, /id="chatGlobalLink"[^>]*><span>Общий чат игроков<\/span>/);
  const removed = [];
  const opened = [];
  const ctx = vm.createContext({
    courts: [{ id: 'zelenka' }, { id: 'kristall' }],
    selectedCourtId: 'kristall',
    document: { getElementById: id => ({ classList: { remove: value => removed.push([id, value]) } }) },
    openChat: courtId => opened.push(courtId)
  });
  vm.runInContext(functionSource('openCourtChat'), ctx);
  vm.runInContext('openCourtChat(selectedCourtId)', ctx);
  vm.runInContext("openCourtChat('unknown')", ctx);
  assert.deepEqual(opened, ['kristall']);
  assert.deepEqual(removed, [['detailModal', 'show']]);
});

test('court chat loads and sends through the scoped chat endpoint', async () => {
  assert.match(html, /\.chat-row\.mine\{justify-content:flex-start;flex-direction:row-reverse\}/);
  assert.match(html, /\.chat-avatar\{width:48px;height:48px;flex:0 0 48px/);
  assert.match(html, /\.chat-avatar\{width:42px;height:42px;flex-basis:42px/);
  const failedAvatar = { parentElement: { dataset: { initial: 'И' }, textContent: '' }, dataset: { initial: 'И' }, onerror: null };
  const chatMessages = {
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, innerHTML: '',
    querySelectorAll: selector => selector === '.chat-avatar img' ? [failedAvatar] : []
  };
  const nodes = new Map([
    ['chatMessages', chatMessages],
    ['chatStatus', { textContent: '' }],
    ['chatInput', { value: ' Зелёнка ', focus() {} }]
  ]);
  const calls = [];
  const sendButton = { disabled: false };
  const ctx = vm.createContext({
    telegramInitData: 'signed-test-user',
    chatLoading: false,
    currentTab: 'chat',
    activeChatCourtId: 'zelenka',
    chatRoomVersion: 1,
    playerId: '1',
    markChatRead() {},
    document: {
      hidden: false,
      getElementById: id => nodes.get(id),
      querySelector: () => sendButton
    },
    gamesApi: async (route, method, body) => {
      calls.push({ route, method, body });
      if (method === 'POST') ctx.chatRoomVersion++;
      return { messages: [
        { id: 'photo', userId: '2', name: 'Игрок', text: 'С фото', createdAt: Date.now(), photoUrl: 'https://t.me/i/userpic/2.jpg' },
        { id: 'fallback', userId: '3', name: 'Борис', text: 'Без фото', createdAt: Date.now() }
      ] };
    },
    Date,
    encodeURIComponent
  });
  vm.runInContext(functionSource('escapeChat'), ctx);
  vm.runInContext(functionSource('chatAvatarMarkup'), ctx);
  vm.runInContext(functionSource('loadChat'), ctx);
  vm.runInContext(functionSource('sendChatMessage'), ctx);

  await vm.runInContext('loadChat()', ctx);
  assert.match(nodes.get('chatMessages').innerHTML, /<img src="https:\/\/t\.me\/i\/userpic\/2\.jpg"/);
  assert.match(nodes.get('chatMessages').innerHTML, /aria-hidden="true">Б<\/span>/);
  failedAvatar.onerror();
  assert.equal(failedAvatar.parentElement.textContent, 'И');
  await vm.runInContext("sendChatMessage({preventDefault(){}})", ctx);
  assert.equal(calls[0].route, '/api/chat?courtId=zelenka');
  assert.equal(calls[1].route, '/api/chat');
  assert.equal(calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)), { text: 'Зелёнка', courtId: 'zelenka' });
});

test('chat unread markers persist independently for each room and user', () => {
  const saved = new Map();
  const ctx = vm.createContext({
    playerId: '42',
    chatActivity: { global: { id: 'global-1' }, zelenka: { id: 'court-1' } },
    chatRead: {}, chatReadUserId: '',
    localStorage: {
      getItem: key => saved.get(key) || null,
      setItem: (key, value) => saved.set(key, value)
    },
    document: { getElementById: () => null },
    updateChatRoomNav() {}
  });
  for (const name of ['loadChatReadState', 'ensureChatReadState', 'isChatUnread', 'markChatRead']) {
    vm.runInContext(functionSource(name), ctx);
  }
  vm.runInContext('loadChatReadState()', ctx);
  assert.equal(vm.runInContext('isChatUnread(null)', ctx), true);
  assert.equal(vm.runInContext("isChatUnread('zelenka')", ctx), true);

  vm.runInContext("markChatRead(null, 'global-1')", ctx);
  assert.equal(vm.runInContext('isChatUnread(null)', ctx), false);
  assert.equal(vm.runInContext("isChatUnread('zelenka')", ctx), true);
  assert.deepEqual(JSON.parse(saved.get('court-chat-read-42')), { global: 'global-1' });

  vm.runInContext("chatActivity.global.id='global-2'", ctx);
  assert.equal(vm.runInContext('isChatUnread(null)', ctx), true);
});

test('court cards show escaped latest chat activity and an unread marker', () => {
  const ctx = vm.createContext({
    telegramInitData: 'signed-test-user',
    presenceReady: true, presenceError: false, courtGamesReady: true, sharedGamesError: false,
    chatActivity: { zelenka: { id: 'message-1', text: '<img src=x>', createdAt: Date.now() } },
    isChatUnread: () => true,
    nextCourtGame: () => null, courtVisual: () => '<div></div>', chatActivityTime: () => '14:10',
    escapeChat: value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]),
    uiIcon: () => '<svg></svg>'
  });
  vm.runInContext(functionSource('courtCard'), ctx);
  const markup = vm.runInContext("courtCard({id:'zelenka',short:'Зелёнка',address:'Адрес',count:0,livePlayers:[]},0)", ctx);
  assert.match(markup, /class="court-chat-activity"/);
  assert.match(markup, /&lt;img src=x&gt;/);
  assert.doesNotMatch(markup, /<img src=x>/);
  assert.match(markup, /chat-unread-dot/);
});

test('chat room navigation marks unread rooms and opens the selected court', () => {
  const buttons = [{ dataset: { chatRoom: 'zelenka' } }, { dataset: { chatRoom: 'kristall' } }];
  const holder = { innerHTML: '', querySelectorAll: () => buttons };
  const globalButton = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
  const globalDot = { hidden: true };
  const opened = [];
  const ctx = vm.createContext({
    courts: [{ id: 'zelenka', short: 'Зелёнка' }, { id: 'kristall', short: 'Кристалл' }],
    activeChatCourtId: 'zelenka',
    isChatUnread: roomId => roomId === 'kristall' || roomId === null,
    escapeChat: value => String(value),
    openChat: roomId => opened.push(roomId),
    document: { getElementById: id => ({ chatGlobalLink: globalButton, chatGlobalUnread: globalDot, chatRoomLinks: holder })[id] }
  });
  vm.runInContext(functionSource('updateChatRoomNav'), ctx);
  vm.runInContext('updateChatRoomNav()', ctx);

  assert.equal(globalDot.hidden, false);
  assert.equal(globalButton.attributes['aria-label'], 'Общий чат игроков · есть непрочитанные сообщения');
  assert.match(holder.innerHTML, /data-chat-room="zelenka" aria-pressed="true"/);
  assert.match(holder.innerHTML, /data-chat-room="kristall" aria-pressed="false".*chat-unread-dot/);
  buttons[1].onclick();
  assert.deepEqual(opened, ['kristall']);
});

test('shared presence expires using server time and does not restore a browser check-in', () => {
  const s = sandbox();
  s.run("presenceClockOffset=60000;presenceSnapshot={courts:[{courtId:'zelenka',players:[{userId:'2',updatedAt:Date.now(),expiresAt:Date.now()+30000},{userId:'3',updatedAt:Date.now(),expiresAt:Date.now()+120000}]}]};checkedIn={courtId:'zelenka',expiresAt:Date.now()+30000};updatePresence()");
  assert.equal(s.run('checkedIn'), null); assert.equal(s.run('courts[0].count'), 1); assert.equal(s.run('courts[0].livePlayers[0].userId'), '3');
  assert.equal(s.run('courts[1].count'), 0); assert.equal(s.writes.length, 0);
});

test('preview check-ins stay local and expire', () => {
  const s = sandbox('');
  s.run("checkedIn={courtId:'zelenka',time:Date.now()-7200001};updatePresence()");
  assert.equal(s.run('checkedIn'), null); assert.equal(s.run('courts[0].count'), 0); assert.deepEqual(s.writes, ['court-checkin']);
});

test('an old activity response cannot undo a new check-in, and hidden/busy screens do not poll', async () => {
  const s = sandbox(); let resolve, requests = 0;
  s.ctx.gamesApi = () => { requests++; return new Promise(r => { resolve = r; }); };
  const loading = s.run('loadActivity()'); s.run('presenceVersion++'); resolve({ serverTime: Date.now() }); await loading;
  assert.equal(s.applied.length, 0);
  s.run('checkinBusy=true'); await s.run('loadActivity()');
  s.run('checkinBusy=false;document.hidden=true'); await s.run('loadActivity()'); assert.equal(requests, 1);
});

test('a failed shared check-in does not fabricate a local success', async () => {
  const s = sandbox(); s.ctx.gamesApi = async () => { throw new Error('offline'); };
  assert.equal(await s.run("checkIn('zelenka')"), false); assert.equal(s.run('checkedIn'), null); assert.equal(s.writes.length, 0); assert.equal(s.run('checkinBusy'), false);
});

test('public player names are escaped in the court panel', () => {
  const s = sandbox();
  s.run("presenceReady=true;courts[0].count=1;courts[0].livePlayers=[{userId:'2',name:'<img onerror=bad>',format:'3×3',expiresAt:Date.now()+10000}];refreshCourtDetail()");
  const markup = s.nodes.get('courtPlayers').innerHTML;
  assert.match(markup, /&lt;img onerror=bad&gt;/); assert.doesNotMatch(markup, /<img onerror=bad>/);
});

test('recruitment controls enforce owner, capacity and cooldown display', () => {
  const s = sandbox(); s.ctx.game = { id: 'one', createdBy: '2', capacity: 4, players: ['2'], recruiting: true };
  let markup = s.run('recruitmentControls(game)'); assert.match(markup, /3 игрока/); assert.doesNotMatch(markup, /data-recruit/);
  s.run("game.createdBy='1';game.recruiting=false;game.recruitAvailableAt=Date.now()+60000");
  markup = s.run('recruitmentControls(game)'); assert.match(markup, /disabled/); assert.match(markup, /Повторить через/);
  s.run('game.recruiting=true'); markup = s.run('recruitmentControls(game)'); assert.match(markup, /Остановить поиск/); assert.doesNotMatch(markup, /disabled/);
  s.run("game.players=['1','2','3','4']"); assert.equal(s.run('recruitmentControls(game)'), '');
});

test('game cards show waitlist, offer and organizer cancellation actions', () => {
  const holder = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = vm.createContext({
    games: [
      { id: 'queued', courtId: 'zelenka', time: Date.now() + 60_000, format: '3×3', capacity: 2, players: ['1', '2'], createdBy: '1', waitlistCount: 2, waitlistPosition: 2 },
      { id: 'offered', courtId: 'zelenka', time: Date.now() + 120_000, format: '5×5', capacity: 2, players: ['1'], createdBy: '1', reservedSeats: 1, waitlistCount: 1, waitlistPosition: 1, waitlistOfferExpiresAt: Date.now() + 300_000 },
      { id: 'open-queue', courtId: 'zelenka', time: Date.now() + 150_000, format: '3×3', capacity: 4, players: ['1'], createdBy: '1', waitlistCount: 1, waitlistPosition: 1 },
      { id: 'owned', courtId: 'zelenka', time: Date.now() + 180_000, format: '3×3', capacity: 4, players: ['3'], createdBy: '3' },
      { id: 'rsvp-pending', courtId: 'zelenka', time: Date.now() + 240_000, format: '3×3', capacity: 4, players: ['3'], createdBy: '3', confirmationStatus: 'pending' },
      { id: 'rsvp-confirmed', courtId: 'zelenka', time: Date.now() + 300_000, format: '3×3', capacity: 4, players: ['3'], createdBy: '3', confirmationStatus: 'confirmed' },
      { id: 'rsvp-expired', courtId: 'zelenka', time: Date.now() + 360_000, format: '3×3', capacity: 4, players: ['1'], createdBy: '1', confirmationStatus: 'expired' },
      { id: 'rsvp-declined', courtId: 'zelenka', time: Date.now() + 420_000, format: '3×3', capacity: 4, players: ['1'], createdBy: '1', confirmationStatus: 'declined' },
      { id: 'organizer-summary', courtId: 'zelenka', time: Date.now() + 480_000, format: '3×3', capacity: 4, players: ['3', '4'], createdBy: '3', confirmationSummary: { confirmed: 1, pending: 1, notRequested: 0, removed: 1, freeSeats: 0, waitlistCount: 2, reservedUntil: Date.now() + 300_000 } }
    ],
    playerId: '3', telegramInitData: 'signed-test-user', sharedGamesError: false,
    playerRating: { overall: 61, wins: 1 }, resultCandidates: [{ id: 'finished', courtId: 'zelenka', time: Date.now() - 3_600_000, format: '3×3', players: [{ userId: '3', name: 'Победитель' }, { userId: '4', name: 'Игрок 4' }] }],
    courts: [{ id: 'zelenka', short: 'Зелёнка', address: 'Площадка' }],
    document: { getElementById: () => holder, hidden: false },
    Date, Array, Math, escapeChat: String, uiIcon: () => '<svg></svg>', recruitmentControls: () => '',
    formatRsvpCountdown: () => 'До дедлайна: 59 мин 59 сек', startRsvpCountdown: () => {}, stopRsvpCountdown: () => {}, showCreateGame: () => {}
  });
  vm.runInContext(functionSource('renderGames'), ctx);
  ctx.renderGames();
  assert.match(holder.innerHTML, /data-waitlist="queued">Выйти из очереди/);
  assert.match(holder.innerHTML, /data-offer-accept="offered">Занять место/);
  assert.match(holder.innerHTML, /data-offer-decline="offered"/);
  assert.match(holder.innerHTML, /data-waitlist="open-queue">Выйти из очереди/);
  assert.match(holder.innerHTML, /data-cancel-game="owned">Отменить игру/);
  assert.match(holder.innerHTML, /data-confirm-game="rsvp-pending">Подтвердить/);
  assert.match(holder.innerHTML, /data-decline-game="rsvp-pending">Не смогу/);
  assert.match(holder.innerHTML, /Ожидает подтверждения · <span data-rsvp-countdown/);
  assert.match(holder.innerHTML, /class="game-join joined" disabled>Иду ✓/);
  assert.match(holder.innerHTML, /Запись снята — участие не подтверждено/);
  assert.match(holder.innerHTML, /Ты отказался от игры/);
  assert.match(holder.innerHTML, /Подтвердили: 1 · Ждут: 1 · Без запроса: 0 · Отказались\/сняты: 1/);
  assert.match(holder.innerHTML, /Место в резерве очереди до .*в очереди: 2/);
  assert.match(holder.innerHTML, /data-result-card="finished"/);
  assert.match(holder.innerHTML, /value="3">Победитель/);
  assert.match(holder.innerHTML, /data-stat="points"/);
  assert.match(holder.innerHTML, /name="mvp-finished"/);
  assert.match(holder.innerHTML, /data-submit-result="finished">Сохранить результат матча/);
  ctx.games = [];
  ctx.renderGames();
  assert.match(holder.innerHTML, /Нет предстоящих игр/);
  assert.match(holder.innerHTML, /data-result-card="finished"/);
});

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
  const doc = { hidden: false, getElementById(id) { if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', innerHTML: '', classList: { contains: () => false, toggle: () => {} }, querySelectorAll: () => [], setAttribute: () => {} }); return nodes.get(id); } };
  const ctx = vm.createContext({ telegramInitData, courts: [{ id: 'gorky', short: 'Горького', name: 'Площадка', address: 'Горького', surface: 'Открытая' }, { id: 'kristall', short: 'Кристалл' }], checkedIn: null, playerId: '1', selectedCourtId: 'gorky', selectedFormat: '3×3', profilePrefs: {}, currentTab: 'map', document: doc, localStorage: { removeItem: key => writes.push(key), setItem: (key, value) => writes.push([key, value]) }, render: () => {}, toast: () => {}, updateSubscriptionButton: () => {}, applyActivity: value => applied.push(value), uiIcon: () => '<svg></svg>', console, Date, Set, Math });
  const variables = script.slice(script.indexOf('    let presenceSnapshot='), script.indexOf('    function updatePresence()'));
  vm.runInContext(variables, ctx);
  for (const name of ['updatePresence', 'syncPresenceControls', 'loadActivity', 'checkIn', 'refreshCourtDetail', 'playersNeeded', 'recruitmentControls', 'escapeChat']) vm.runInContext(functionSource(name), ctx);
  return { ctx, nodes, writes, applied, run: code => vm.runInContext(code, ctx) };
}

test('complete application script compiles', () => { new vm.Script(script); });

test('shared presence expires using server time and does not restore a browser check-in', () => {
  const s = sandbox();
  s.run("presenceClockOffset=60000;presenceSnapshot={courts:[{courtId:'gorky',players:[{userId:'2',updatedAt:Date.now(),expiresAt:Date.now()+30000},{userId:'3',updatedAt:Date.now(),expiresAt:Date.now()+120000}]}]};checkedIn={courtId:'gorky',expiresAt:Date.now()+30000};updatePresence()");
  assert.equal(s.run('checkedIn'), null); assert.equal(s.run('courts[0].count'), 1); assert.equal(s.run('courts[0].livePlayers[0].userId'), '3');
  assert.equal(s.run('courts[1].count'), 0); assert.equal(s.writes.length, 0);
});

test('preview check-ins stay local and expire', () => {
  const s = sandbox('');
  s.run("checkedIn={courtId:'gorky',time:Date.now()-7200001};updatePresence()");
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
  assert.equal(await s.run("checkIn('gorky')"), false); assert.equal(s.run('checkedIn'), null); assert.equal(s.writes.length, 0); assert.equal(s.run('checkinBusy'), false);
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

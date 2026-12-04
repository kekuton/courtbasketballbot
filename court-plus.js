const crypto = require('node:crypto');
const path = require('node:path');

const PRICE = 100;
const PERIOD = 30 * 24 * 60 * 60 * 1000;
const THEMES = new Set(['ember', 'electric', 'court']);
// Match the creator only against a server-verified Telegram ID, never a username.
const CREATOR_ID_HASH = '2912826e285c3a924145bed9fe0a22e47cebe8fd7c56e30b809e8dd5d6f5d556';
const emptyLedger = () => ({ orders: {}, charges: {}, themes: {} });
const fail = (status, message) => Object.assign(new Error(message), { status });

// One process and a persistent volume are required, as for the other JSON stores.
module.exports = function createCourtPlus({ dataDir, botToken, readJsonFile, updateStore, readGames, sendJson, readBody }) {
  const file = path.join(dataDir, 'court-plus.json');
  const support = String(process.env.COURT_SUPPORT_USERNAME || 'nbnlkj').replace(/^@/, '');
  const supportUrl = /^[a-zA-Z0-9_]{5,32}$/.test(support) ? `https://t.me/${support}` : null;
  const origin = process.env.COURT_PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  let webhookUrl = '';
  try { const url = new URL(origin); if (url.protocol === 'https:') webhookUrl = `${url.origin}/api/telegram/webhook`; } catch {}
  const webhookSecret = botToken ? crypto.createHmac('sha256', botToken).update('court-plus-webhook-v1').digest('hex') : '';
  const adminSecret = botToken ? crypto.createHmac('sha256', botToken).update('court-plus-admin-v1').digest('hex') : '';
  let paymentsReady = false;

  function isCreator(userId) {
    const configuredId = process.env.COURT_CREATOR_ID;
    if (configuredId) return /^\d{1,16}$/.test(configuredId) && userId === configuredId;
    return Boolean(CREATOR_ID_HASH && crypto.createHash('sha256').update(String(userId)).digest('hex') === CREATOR_ID_HASH);
  }

  async function telegram(method, body) {
    // Never log a fetch exception: its URL can contain the bot token.
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(7000)
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error('Telegram rejected request');
      return result.result;
    } catch { throw fail(502, 'Telegram временно недоступен. Попробуй позже.'); }
  }

  function entitlement(ledger, userId) {
    let expiresAt = 0;
    Object.values(ledger.charges).filter(c => c.userId === userId && !c.refunded && c.paidAt)
      .sort((a, b) => a.paidAt - b.paidAt || a.orderId.localeCompare(b.orderId))
      .forEach(c => { expiresAt = Math.max(expiresAt, c.paidAt) + PERIOD; });
    const creator = isCreator(userId), active = creator || expiresAt > Date.now();
    return { active, creator, expiresAt: creator ? null : expiresAt, theme: active && THEMES.has(ledger.themes[userId]) ? ledger.themes[userId] : 'ember' };
  }

  async function publicStatus(userId) {
    const { active, theme } = entitlement(await readJsonFile(file, emptyLedger()), userId);
    return { active, theme };
  }

  function analytics(games, userId) {
    const now = Date.now();
    const history = games.filter(g => g.time <= now && g.players.includes(userId)).sort((a, b) => b.time - a.time);
    const courtCounts = {}, formats = {};
    const monthKey = time => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Sakhalin', year: 'numeric', month: '2-digit' }).format(new Date(time));
    const current = monthKey(now).split('-').map(Number);
    const months = Array.from({ length: 6 }, (_, index) => {
      const date = new Date(Date.UTC(current[0], current[1] - 6 + index, 15));
      return { month: date.toISOString().slice(0, 7), count: 0 };
    });
    history.forEach(g => {
      courtCounts[g.courtId] = (courtCounts[g.courtId] || 0) + 1;
      formats[g.format] = (formats[g.format] || 0) + 1;
      const month = months.find(m => m.month === monthKey(g.time));
      if (month) month.count++;
    });
    return {
      total: history.length, hosted: history.filter(g => g.createdBy === userId).length,
      courts: Object.entries(courtCounts).map(([courtId, count]) => ({ courtId, count })).sort((a, b) => b.count - a.count),
      formats: Object.entries(formats).map(([format, count]) => ({ format, count })).sort((a, b) => b.count - a.count),
      months, history: history.slice(0, 100).map(g => ({ id: g.id, courtId: g.courtId, time: g.time, format: g.format, hosted: g.createdBy === userId }))
    };
  }

  async function snapshot(userId) {
    const status = entitlement(await readJsonFile(file, emptyLedger()), userId);
    return { ...status, serverTime: Date.now(), price: PRICE, days: 30, paymentsReady, supportUrl,
      stats: status.active ? analytics(await readGames(), userId) : null };
  }

  async function api(req, res, url, user) {
    if (!url.pathname.startsWith('/api/plus')) return false;
    if (url.pathname === '/api/plus' && req.method === 'GET') {
      sendJson(res, 200, await snapshot(user.id)); return true;
    }
    if (url.pathname === '/api/plus/theme' && req.method === 'POST') {
      const body = await readBody(req);
      if (!THEMES.has(body.theme)) throw fail(400, 'Выбери оформление профиля');
      await updateStore(file, emptyLedger(), ledger => {
        if (!entitlement(ledger, user.id).active) throw fail(403, 'Оформление доступно с COURT Plus');
        ledger.themes[user.id] = body.theme;
      });
      sendJson(res, 200, await snapshot(user.id)); return true;
    }
    if (url.pathname === '/api/plus/invoice' && req.method === 'POST') {
      if (isCreator(user.id)) throw fail(409, 'У тебя уже есть бессрочный Plus создателя. Оплата не нужна.');
      if (!paymentsReady) throw fail(503, 'Продажи Plus ещё не открыты. Загляни позже.');
      const body = await readBody(req);
      if (body.acceptTerms !== true) throw fail(400, 'Подтверди условия покупки');
      const order = await updateStore(file, emptyLedger(), ledger => {
        const now = Date.now();
        const recent = Object.entries(ledger.orders).filter(([, o]) => o.userId === user.id).sort((a, b) => b[1].createdAt - a[1].createdAt)[0];
        if (recent && now - recent[1].createdAt < 15_000) throw fail(429, 'Подожди несколько секунд перед повторной покупкой');
        // Keep paid orders for refunds; discard abandoned, expired invoice attempts.
        for (const [id, value] of Object.entries(ledger.orders)) if (!value.chargeId && !value.checkoutId && now - value.createdAt > 86400000) delete ledger.orders[id];
        const id = crypto.randomUUID();
        ledger.orders[id] = { userId: user.id, price: PRICE, createdAt: now, termsVersion: 1 };
        return { id, ...ledger.orders[id] };
      });
      const invoiceUrl = await telegram('createInvoiceLink', {
        title: 'COURT Plus · 30 дней',
        description: 'Значок Plus, оформление профиля, история записей на игры и статистика. 100 Stars за 30 дней, без автопродления.',
        payload: `court-plus:${order.id}`, provider_token: '', currency: 'XTR',
        prices: [{ label: 'COURT Plus · 30 дней', amount: order.price }]
      });
      sendJson(res, 200, { invoiceUrl }); return true;
    }
    throw fail(404, 'Not found');
  }

  function orderId(payload) {
    return typeof payload === 'string' && /^court-plus:[a-f0-9-]{36}$/.test(payload) ? payload.slice(11) : null;
  }

  async function handleUpdate(update) {
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query, id = orderId(q.invoice_payload);
      const ok = await updateStore(file, emptyLedger(), ledger => {
        const order = ledger.orders[id];
        if (!paymentsReady || !order || isCreator(order.userId) || order.userId !== String(q.from?.id) || q.currency !== 'XTR' || q.total_amount !== order.price || order.chargeId || Date.now() - order.createdAt > 20 * 60_000 || (order.checkoutId && order.checkoutId !== q.id)) return false;
        order.checkoutId = q.id;
        return true;
      });
      await telegram('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok, ...(!ok ? { error_message: 'Счёт устарел или недоступен. Открой COURT и создай новый.' } : {}) });
      return;
    }
    const message = update.message;
    const payment = message?.successful_payment || message?.refunded_payment;
    if (payment) {
      const id = orderId(payment.invoice_payload), chargeId = payment.telegram_payment_charge_id;
      if (!id || typeof chargeId !== 'string' || !chargeId || chargeId.length > 512) return;
      await updateStore(file, emptyLedger(), ledger => {
        const order = ledger.orders[id];
        if (!order || payment.currency !== 'XTR' || payment.total_amount !== order.price) throw fail(400, 'Unknown payment');
        if (message.successful_payment && order.userId !== String(message.from?.id)) throw fail(400, 'Payment user mismatch');
        const existing = ledger.charges[chargeId];
        if (existing && existing.orderId !== id) throw fail(400, 'Payment mismatch');
        if (message.refunded_payment) {
          // Also handles a refund arriving before the successful_payment retry.
          ledger.charges[chargeId] = { ...existing, orderId: id, userId: order.userId, refunded: true };
        } else if (!existing) {
          if (order.chargeId && order.chargeId !== chargeId) throw fail(409, 'Duplicate order payment');
          const paidAt = Number(message.date) * 1000;
          if (!Number.isFinite(paidAt) || paidAt <= 0) throw fail(400, 'Missing payment date');
          ledger.charges[chargeId] = { orderId: id, userId: order.userId, paidAt, refunded: false };
          order.chargeId = chargeId;
        }
      });
      return;
    }
    if (message?.chat?.type === 'private' && /^\/(paysupport|terms)(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
      await telegram('sendMessage', { chat_id: message.chat.id, text: `COURT Plus: 100 Stars за 30 дней, без автопродления. Значок, оформление, история записей на игры и статистика. Посещение не подтверждается приложением. Поддержка и возвраты: ${supportUrl || 'продажи ещё не открыты'}. Укажи дату покупки и свой Telegram ID: ${message.from.id}.` });
    }
  }

  async function webhook(req, res) {
    const supplied = Buffer.from(String(req.headers['x-telegram-bot-api-secret-token'] || ''));
    const expected = Buffer.from(webhookSecret);
    if (!expected.length || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return sendJson(res, 403, { error: 'Forbidden' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    await handleUpdate(await readBody(req));
    sendJson(res, 200, { ok: true });
  }

  async function start() {
    paymentsReady = false;
    if (process.env.COURT_PLUS_ENABLED === 'false' || !botToken || !webhookUrl || !supportUrl || !process.env.COURT_DATA_DIR) return;
    const info = await telegram('getWebhookInfo', {});
    if (info.url && info.url !== webhookUrl) {
      console.warn('COURT Plus: another webhook is configured; payments stay disabled.');
      return;
    }
    await telegram('setWebhook', { url: webhookUrl, secret_token: webhookSecret, allowed_updates: ['message', 'pre_checkout_query'], max_connections: 1, drop_pending_updates: false });
    paymentsReady = true;
    console.log('COURT Plus payments ready');
  }

  async function adminPayments() {
    const ledger = await readJsonFile(file, emptyLedger());
    return Object.entries(ledger.charges).map(([chargeId, charge]) => ({ chargeId, ...charge }));
  }

  async function adminRefund(chargeId) {
    const ledger = await readJsonFile(file, emptyLedger()), charge = ledger.charges[chargeId];
    if (!charge) throw new Error('Платёж не найден');
    if (charge.refunded) return 'Возврат уже учтён';
    await telegram('refundStarPayment', { user_id: Number(charge.userId), telegram_payment_charge_id: chargeId });
    await updateStore(file, emptyLedger(), current => { current.charges[chargeId].refunded = true; });
    return 'Stars возвращены, доступ пересчитан';
  }

  async function admin(req, res) {
    const supplied = Buffer.from(String(req.headers['x-court-admin'] || '')), expected = Buffer.from(adminSecret);
    if (!expected.length || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return sendJson(res, 403, { error: 'Forbidden' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    const body = await readBody(req);
    if (typeof body.chargeId !== 'string' || body.chargeId.length > 512) throw fail(400, 'Укажи ID платежа');
    sendJson(res, 200, { message: await adminRefund(body.chargeId) });
  }

  // Send CLI mutations through the running process so all ledger writes share its queue.
  async function requestAdminRefund(chargeId) {
    if (!chargeId) throw new Error('Укажи ID платежа');
    try {
      const response = await fetch(`http://127.0.0.1:${Number(process.env.PORT || 8080)}/api/plus/admin/refund`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Court-Admin': adminSecret },
        body: JSON.stringify({ chargeId }), signal: AbortSignal.timeout(15000)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Возврат не выполнен');
      return data.message;
    } catch { throw new Error('Не удалось подтвердить возврат. Проверь работающий сервер и журнал платежей перед повтором.'); }
  }

  const catalog = () => ({ price: PRICE, days: 30, paymentsReady, supportUrl });
  return { api, webhook, start, publicStatus, catalog, adminPayments, admin, requestAdminRefund };
};

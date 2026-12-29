// Cloudflare Worker: бот обратной связи (замена Livegram) + интеграция ВКонтакте (Callback API)
// D1-привязка: BD. Секреты: BOT_TOKEN, GROUP_ID, WEBHOOK_SECRET.
// Для ВК: VK_TOKEN (ключ доступа сообщества: сообщения + фото + документы), VK_CONFIRM (строка подтверждения), VK_SECRET (опционально).
// Необязательные переменные: WELCOME, AUTOREPLY, TZ_OFFSET (часы от UTC, по умолчанию 3 = Москва),
//   NOTICE_TTL_SEC (секунды жизни уведомлений в General, по умолчанию 6),
//   NOTICE_LONG_TTL_SEC (секунды жизни ответа на /app в General, по умолчанию 20).
// Для рассылок и дочистки временных сообщений нужен Cron Trigger "* * * * *".
// Mini App теперь лежит на GitHub Pages (файл index.html). Воркер отдаёт только API.
// Переменная APP_URL: адрес Mini App (по умолчанию https://itsalexoncc-cell.github.io/support-bot/).
// Доп. секрет: ADMIN_USER_ID (Telegram ID владельца; несколько аккаунтов: через запятую).
//
// АНОНИМНОСТЬ ВЛАДЕЛЬЦА:
//   клиент -> группа: forwardMessage (в группе видна плашка «Переслано от <клиент>»);
//                     если клиент отвечает на конкретное сообщение: copyMessage с цитатой (одно сообщение)
//   группа -> клиент: ТОЛЬКО copyMessage (клиент видит бота, а не ваш аккаунт). Здесь forwardMessage использовать нельзя.
//
// ИНТЕГРАЦИЯ ВК:
//   Endpoint для Callback API: https://<ваш-воркер>.workers.dev/vk
//   Диагностика ВК: https://<ваш-воркер>.workers.dev/vk-debug
//   Права ключа VK_TOKEN: сообщения + фотографии + документы (для пересылки медиа в обе стороны).
//   Один топик на человека: привязка через команду /linkvk <vk_id> внутри топика клиента.
//   Маршрутизация ответа из топика: автоматически в последний активный канал (ТГ или ВК),
//   либо принудительно /vk или /tg (отдельно для переключения канала, или с текстом/подписью к медиа).

const BATCH = 45; // сообщений рассылки за один запуск (лимит подзапросов на free-плане: 50)
const AUTOREPLY_EVERY = 6 * 3600; // автоответ одному клиенту не чаще раза в 6 часов
const DEFAULT_APP_URL = 'https://itsalexoncc-cell.github.io/support-bot/';
const GENERAL_THREAD_ID = 1; // топик General в форуме
const TOPIC_UNPIN_MARKUP = { inline_keyboard: [[{ text: '📌 Открепить', callback_data: 'topic_unpin' }]] };
const VK_API_VER = '5.199';

const appUrl = (env) => env.APP_URL || DEFAULT_APP_URL;

// CORS: API вызывается со страницы на github.io, поэтому разрешаем именно этот origin
const corsHeaders = (env) => ({
  'Access-Control-Allow-Origin': new URL(appUrl(env)).origin,
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
});

const stripTgEmoji = (s) =>
  typeof s === 'string' ? s.replace(/<tg-emoji[^>]*>([\s\S]*?)<\/tg-emoji>/gi, '$1') : s;

const tg = async (env, method, body) => {
  const send = (payload) =>
    fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => r.json());
  const r = await send(body);
  if (
    !r.ok &&
    /emoji|entity|document_invalid/i.test(r.description || '') &&
    (/<tg-emoji/i.test(body?.text || '') || /<tg-emoji/i.test(body?.caption || ''))
  ) {
    const clean = { ...body };
    if (clean.text) clean.text = stripTgEmoji(clean.text);
    if (clean.caption) clean.caption = stripTgEmoji(clean.caption);
    return send(clean);
  }
  return r;
};

const vkApi = async (env, method, params = {}) => {
  const form = new URLSearchParams();
  form.set('access_token', env.VK_TOKEN || '');
  form.set('v', VK_API_VER);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) form.set(k, String(v));
  }
  const r = await fetch(`https://api.vk.com/method/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return r.json();
};

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Сколько секунд живёт временное сообщение (long: ответ с кнопкой, которую нужно успеть нажать)
const noticeSec = (env, long = false) =>
  Math.max(0, Number(long ? env.NOTICE_LONG_TTL_SEC ?? 20 : env.NOTICE_TTL_SEC ?? 6));

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // Диагностика ВК: открыть в браузере /vk-debug, чтобы увидеть, доходит ли запрос от ВК и какой код отдаётся
    if (url.pathname === '/vk-debug' || url.pathname === '/vk-debug/') {
      const confirmCode = getVkConfirmCode(env);
      const [lastHitRaw, lastAttRaw] = await Promise.all([
        getSetting(env, 'vk_last_hit').catch(() => null),
        getSetting(env, 'vk_last_attachments').catch(() => null),
      ]);
      let lastHit = null;
      let lastAtt = null;
      try { lastHit = lastHitRaw ? JSON.parse(lastHitRaw) : null; } catch { lastHit = lastHitRaw; }
      try { lastAtt = lastAttRaw ? JSON.parse(lastAttRaw) : null; } catch { lastAtt = lastAttRaw; }
      return new Response(JSON.stringify({
        ok: true,
        confirm_will_return: confirmCode || null,
        vk_confirm_env_set: !!env.VK_CONFIRM,
        vk_token_set: !!env.VK_TOKEN,
        vk_secret_set: !!env.VK_SECRET,
        last_vk_hit: lastHit,
        last_vk_attachments: lastAtt,
      }, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // Callback API ВКонтакте: работает на /vk и /vk/ (а также автоматически на /, если пришёл POST от ВК без Telegram-заголовка)
    const isVkPath = url.pathname === '/vk' || url.pathname === '/vk/';
    if (isVkPath) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        return new Response(getVkConfirmCode(env) || 'ok', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      if (req.method === 'POST') {
        return handleVkPost(req, url.pathname, env, ctx);
      }
      return new Response('method not allowed', { status: 405 });
    }

    // Установка webhook и меню команд: открыть /setup?key=WEBHOOK_SECRET
    if (url.pathname === '/setup' && url.searchParams.get('key') === env.WEBHOOK_SECRET) {
      const set = await tg(env, 'setWebhook', {
        url: url.origin,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'edited_message', 'callback_query', 'my_chat_member'],
      });
      const cmdsDm = await tg(env, 'setMyCommands', { commands: [{ command: 'app', description: 'Открыть мини-приложение' }] });
      const cmds = await tg(env, 'setMyCommands', {
        scope: { type: 'chat', chat_id: Number(env.GROUP_ID) },
        commands: [
          { command: 'del', description: 'Удалить сообщение (ответом на него)' },
          { command: 'ban', description: 'Заблокировать клиента' },
          { command: 'unban', description: 'Разблокировать клиента' },
          { command: 'linkvk', description: 'Привязать VK ID к этому топику' },
          { command: 'vk', description: 'Отправить или переключить канал на ВК' },
          { command: 'tg', description: 'Отправить или переключить канал на Telegram' },
          { command: 'app', description: 'Открыть мини-приложение' },
        ],
      });
      const menu = await tg(env, 'setChatMenuButton', {
        menu_button: { type: 'web_app', text: 'Меню', web_app: { url: appUrl(env) } },
      });
      const schema = await ensureSchema(env);
      const me = await tg(env, 'getMe', {});
      const vkEmoji = await ensureVkEmoji(env);
      if (url.searchParams.has('json')) {
        return new Response(JSON.stringify({ set, cmdsDm, cmds, menu, schema, me, vkEmoji }, null, 2), {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      return new Response(setupPage({ origin: url.origin, set, cmdsDm, cmds, menu, schema, me, vkEmoji }), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    if (url.pathname.startsWith('/api/')) {
      const cors = corsHeaders(env);
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      const res = await handleApi(req, env);
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    }

    // Старый адрес Mini App: отправляем на GitHub Pages
    if (req.method === 'GET' && url.pathname === '/') return Response.redirect(appUrl(env), 302);

    if (req.method !== 'POST') return new Response('ok');
    const tgSecret = req.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (!tgSecret) {
      // Если POST пришёл без заголовка Telegram (например, в ВК указали адрес воркера без /vk) — проверяем, не Callback API ли это
      return handleVkPost(req, url.pathname, env, ctx, true);
    }
    if (tgSecret !== env.WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    const update = await req.json();
    ctx.waitUntil(handle(update, env).catch((e) => console.error('handle error', e)));
    return new Response('ok');
  },

  // Cron: дочистка временных сообщений и порционная отправка рассылок
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sweepTemp(env));
    ctx.waitUntil(tickBroadcast(env).catch((e) => console.error('broadcast error', e)));
  },
};

async function handle(update, env) {
  if (update.my_chat_member) return onMyChatMember(update.my_chat_member, env);
  if (update.callback_query) return onCallback(update.callback_query, env);
  if (update.edited_message) return onEdit(update.edited_message, env);
  const m = update.message;
  if (!m) return;
  if (m.chat.type === 'private') return fromUser(m, env);
  if (String(m.chat.id) === String(env.GROUP_ID)) return fromGroup(m, env);
  if (m.chat.type === 'group' || m.chat.type === 'supergroup') return fromExtGroup(m, env);
}

// ---------- ВКонтакте: подтверждение, диагностика и входящие сообщения ----------
const DEFAULT_VK_CONFIRM = 'a803cfaa';

function getVkConfirmCode(env) {
  const raw = String(env.VK_CONFIRM || '').replace(/["'\s]+/g, '');
  if (!raw || raw.length > 32 || /https?:|vk1\./i.test(raw)) return DEFAULT_VK_CONFIRM;
  return raw;
}

async function handleVkPost(req, path, env, ctx, fallbackMode = false) {
  const rawText = await req.text();
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    if (fallbackMode) return new Response('forbidden', { status: 403 });
    return new Response('bad json', { status: 400 });
  }
  if (!body || typeof body !== 'object' || typeof body.type !== 'string') {
    if (fallbackMode) return new Response('forbidden', { status: 403 });
    return new Response('bad payload', { status: 400 });
  }

  const logHit = (status, returned) =>
    setSetting(env, 'vk_last_hit', JSON.stringify({
      at: new Date().toISOString(),
      path,
      type: body.type,
      group_id: body.group_id ?? null,
      has_secret: !!body.secret,
      status,
      returned,
    })).catch(() => {});

  if (body.type === 'confirmation') {
    const code = getVkConfirmCode(env);
    ctx.waitUntil(logHit(code ? 200 : 500, code || 'VK_CONFIRM_NOT_SET'));
    return new Response(code || 'VK_CONFIRM is not set in Worker variables', {
      status: code ? 200 : 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (env.VK_SECRET && body.secret !== env.VK_SECRET) {
    ctx.waitUntil(logHit(403, 'forbidden (secret mismatch)'));
    return new Response('forbidden', { status: 403 });
  }

  ctx.waitUntil(logHit(200, 'ok'));
  ctx.waitUntil(handleVkEvent(body, env).catch((e) => console.error('vk handle error', e)));
  return new Response('ok', {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

let vkColsReady;
function ensureVkCols(env) {
  vkColsReady ||= Promise.all([
    env.BD.prepare('ALTER TABLE users ADD COLUMN vk_user_id INTEGER').run().catch(() => {}),
    env.BD.prepare("ALTER TABLE users ADD COLUMN last_channel TEXT DEFAULT 'tg'").run().catch(() => {}),
    env.BD.prepare("ALTER TABLE users ADD COLUMN last_sender TEXT DEFAULT 'admin'").run().catch(() => {}),
    env.BD.prepare('CREATE INDEX IF NOT EXISTS idx_users_vk ON users(vk_user_id)').run().catch(() => {}),
  ]);
  return vkColsReady;
}

function getVkBlockedKind(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  const hasVideoMsg = attachments.some(isVkVideoMessage);
  const hasVideo = attachments.some(isVkVideo);
  if (hasVideoMsg && hasVideo) return 'both';
  if (hasVideoMsg) return 'video_message';
  if (hasVideo) return 'video';
  return null;
}

function getVkWarningText(blockedKind) {
  if (blockedKind === 'both') return VK_MEDIA_VIDEO_WARNING;
  if (blockedKind === 'video') return VK_VIDEO_WARNING;
  return VK_VIDEO_MSG_WARNING;
}

function isVkDefaultPhoto(url) {
  if (!url || typeof url !== 'string') return true;
  return /\/images\/(camera|deactivated)_/i.test(url);
}

async function getVkUserProfile(env, vkId) {
  if (!env.VK_TOKEN) return { ok: false, first_name: 'VK', last_name: String(vkId), photo_url: null, photo_id: null };
  try {
    const r = await vkApi(env, 'users.get', { user_ids: vkId, fields: 'photo_200,photo_100,photo_id' });
    const u = r?.response?.[0];
    if (u) {
      const rawUrl = u.photo_200 || u.photo_100 || null;
      const photo_url = isVkDefaultPhoto(rawUrl) ? null : rawUrl;
      return {
        ok: true,
        first_name: u.first_name || 'VK',
        last_name: u.last_name || '',
        photo_url,
        photo_id: photo_url ? (u.photo_id || null) : null,
      };
    }
  } catch (e) {
    console.error('vk users.get error', e);
  }
  return { ok: false, first_name: 'VK', last_name: String(vkId), photo_url: null, photo_id: null };
}

const VK_VIDEO_MSG_WARNING = '⚠️ Видеокружки сюда не доходят — воспользуйтесь Телеграмм для полного функционала ⚠️';
const VK_VIDEO_WARNING = '⚠️ Видео сюда не доходят — воспользуйтесь Телеграмм для полного функционала ⚠️';
const VK_MEDIA_VIDEO_WARNING = '⚠️ Видео и видеокружки сюда не доходят — воспользуйтесь Телеграмм для полного функционала ⚠️';
const isVkVideoMessage = (a) => a?.type === 'video_message' || (a?.type === 'video' && a?.video?.type === 'video_message');
const isVkVideo = (a) => a?.type === 'video' && !isVkVideoMessage(a);
const isVkBlockedVideo = (a) => isVkVideoMessage(a) || isVkVideo(a);

const MAX_TG_FILE_BYTES = 20 * 1024 * 1024; // лимит getFile у Telegram Bot API: 20 МБ
const MAX_VK_MEDIA_ITEMS = 10; // защита от лимита подзапросов Cloudflare Workers
const VK_SIZE_ORDER = ['s', 'm', 'o', 'p', 'q', 'r', 'x', 'y', 'z', 'w'];

// Встроенная иконка логотипа VK (PNG 100x100) для кастомного эмодзи вместо синего кружка 🔵
const VK_ICON_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAYAAABw4pVUAAAPxklEQVR42u2de5BU1Z3HP+fc2z09MwwI4bUqiyiYOBMgyGKMaKIboxVdw+4ahsRKyhRZE9faJFXGrMrKzo7LClg+skkqsZIUmliVVViXuARRAhGskPUBRuURE3CJi+6CCgjD9PRM33vO/nHO7e5huvv2zNxupvX+qnp6pu/cPvf+vuf3/T3OuedALLHEUlpE9ZvQ+Tb0e0FLQtcJIFrQgaANwW4Ee9CsRiGEfk91Ya0F7UhaEbSh2Y2mEx0VUMMHpENLQNIpvDLHU2RIkELQWwurjFAa0GTQpMgCGTqFKnGfLqBKHq86IAu1Qyu63wXcoWfgMwef2QimA1OAMUALmiZA1qldKARpoAs4BhxAsw+Hl3H4LcvE3n4dcA+CNcKvDSCByQYNLtEfQXEtcA2aVhpIIAFlfUbwXu/EJexLFrwroJcsgj3AOiSPcZd4Kddhh0DZYtBWEQBxq74Uyc1oriaFxAM8QOOj0YBAADrXhqhzSLS9C21/0wgEAgcXcIEMCsF6FPexUmwZoLNIAQm++Gt6AqNYgWQxDtALaDxAWgjqXfGDB0pbLhC4NAA+oFjFCW7ju+LtwYBSmfI+oV22Co+/1xfi8jBJppO2ZCRw4uyhHzw+IGhC0sc+evgi94tnczoMkXAnu1o7bBUet+jLcdmMZDppPAQyBqNoF3cQSNJ4SKbTyGZu0ZezVXis1s7wAOnQknbh8009jySPo2miDx+BG2s+FBiXPnw0TSR5nG/qebQL36YBQ6Cs4MRexgIv4DCNLH5sFUOgsAQOPvuBeTRwFKBUvlIarT0IOoXC515STKMPLwZjiBTWh0eKaSjuoVMo9pQ2BFHSb7QLn9v1fCS/xsOHGIxhio+Lg+JilottOR1XZCG7baTt8Q84NrCLZfjBsQP4LOmn41AL6dCSTqG4Vc9E8iIK532YW1QPFomP4nxWip05XYdYiLTVm0U04Nq4OpaoHLzRaXsp/Rfp+VqwEMk0XiTJLPpQiLotCo40QBRJJH28zH7msgZ1ctleDgx1hWYqZyE4Dy9XkYolmohLWJ22MpWzQOiT8xJZlK4kc2kggbJlgFiig0Th24r43GIYlKKi2fZIHF1Vx7EbHYcmhm05AM5BxZqrmiir4/46LwJIu/1XwdSCEY1YovYj2uq4UOcDAdGiwMmMzhXXY4masISFYHQuiCqYmTPQh4ymATMGHkv1QAFoAVLhpZO3SKJpyg1YxhI9aZk5Bk1kSJQGROf+XUKcCNZAJCnb4QvYKLKBJiHAqdCefA1aD6VrgSMrYwRfDbX7Vr+NnBSZo+ZGZIRoD7w+e0e6zN1qIGlbHiQoWoOXruA8ATQMjXC1Bq+7QuSG2EY5GTYgUoDqg4+fC1+YA54ynxUNvzW4En74PGzfDzJpPqvE+rQPE0dDx1+Vt0QBpLNwx0bo7gUhK7NGYTvVpNNMGzJE0T0eLH0KTmRsGyMKkCy0TYQbLqjsnOf+B7bvBdlQISCAVjC2EW66sLI2lj0N3ZnK78MRxsIXnAd/W0EbB96Fb/3CgDGiLCQIDY5mjHX4qjQHe8pYSGKIrfra9MyE7ZGiCN0IAe9mBu+jlDbauG5O+fsI7mHd7wx9us3msxEDiLZd+N0ec6Fhzt2VMKGZIdm4sOe7IYC4g+y1jgDVC+efDZecZdtxywcvm/ZVJykYvsFZzRzpyVNYmIxrHGEZjvVRN8+3FKxLO3xHwDvd8KvXTHDiqxEGiA4oq8eYrqig809usUoYAVg4EvwMzJ0Bi2YbMEpRrm8veO1uOHYUHDf6e5BRUlY6e1KSWcTcAaaOBRKgRkBFORivu/cqS4U6JIDR8MBzYCd/jFDKknAsY0yZkDQE4IzRkEpZzj+FYLiOyTkWz4dPnG0soKR12HB+w+/hxf82EaI/EgHRgJTQl4E/Hs1zbTkLmdwCp7cAfv6zU0FVXg+0ngXfucb0fBnCAkpDxybze7WuO5IoWgrAg73vhFuIryHpQOskc86pAERKUB40peDfroPmZP8OMyAkVsaZr9oOO/aCk4remUcKSIDCH96prDQBMPd0QNWesqQ0EZXUsOZ6mDU5T0el8hMp4GAX3LbeUJWuYjQiI8ICHNh1MDz0DQ5dMs069hqGWq40ZR5HwyPXw1UfNJFhuWKisrnNTT+Hw++CcKt7zZEAEmS5L/0fdPUaQHSZHgow70wYf5qhjmrTlrTJopeGiaPgiRvgsx/OZ91lJOub4yu3wtrt4DRVj6qitRBtes5bx2D3oTzvlvMjo1Pw8WkgspWX7YcCgiNNrc3rhiva4Ddfh0/NCAfDU5Bw4Km9cNs6cBprE6ZH5kMcAfTCcwfKO/ZCP7JoVvUe0D3RZ0DweqBtMjz4RXjqBjhnnOnlYWC4El54Az73UxsE1CiRjWyAKsjYN+2Fb8wv70cCzr7yXJg03liWjJCbpYCPToGzZ8KCNvj0h0xkp7W5znI+I6tM8fKVg3D1j0zCK5Om2kw9AaKUqe1s3Q+HTsCkUfliXzHa8hSMScH1c+HuDeBE4OCDtlqSsOUrAxM7R5aO6oIRwISEba/DtQ/B2yfsEEENKwoySgtxXOg6Bpv32RsMKUNo4MaPQmMLKD+6EDgAxrdl9DCrCDqCK+GxnfCpB+BQV+3BiDYPCUJaDY/tsgsfiJC6kIJp4+CrHwPVA07Ez2g5srxV5CoN9h9u3wCffQh6fDuaeQpqbZEC4isQKXjyVVNGcUR5GhL2+O2XwYTxJkeQNcwUlY0odrwJM++FFRsgkQLhnLrCZ6SAaEwvTx83ZYZCOihJWxomNsO3P2OTthoCEjTVkoQLzoSGZsimzXWdqqKnrEqvS8JD26HH5hg6hFZ8Bdd9BL50CWS7TPxfE0BskfDcCbBqETxzE1z6QfC7wysOdQWIk4QDB+GhHeaGw7LbYJzh+wvgovMge6J2oAR5ka/gginwqxvhzs+AVKaK4Mg6BySXuSdg2WYzThJQU1hU1JiA//ySGdsOQBlqJ81FWBVOAXKkjQo1LP0k/PKrMHkU+D21BaUqTSltopT/PQT3/9oAEjaYE1jJB5pg01fgypmQPW7ozpWDByYXYdnv9SoAx7EU5im47Bx45u+g9QwDiivrGJAcKI1w79OmLO/KykEZ2whPfBmWXgNJDX3pPDCVSMaDn70E2/4IR9L5ulZAn2FG40oDyowPwNabYN40U5h0nDoGRGsTPp5Iw+I1RtFB6SIMlCDDv/MK+K+vQ/tc03sPp8PbBBNMXL8aLv4OnHcP/MUqeHC7mYgR5CVhncO1wcb4Jlj/ZZg5pTb0VdWv9xW4jbDtd7BiS77nVRT92PPPPwMe/QK88i24+9P5SqQIOX9sk/Fjb3XD+p2w+GGTayzbDMd7DcBhwUYQAU5ohl/8DZwxDvwq50pVZ0ZfmXGEpU+YCQIJWflMP0cay1IaWieaulel0Vfg0KVjSudOM7x5DJY+Dhd8G554Nf/9YWG5p+BPx5gRxqRjZqqIegVEY0vXAj7/MOw8WLmlBBQW+JahDA4FIa2vzJiN2wK/fxuu/iH848Y8RZZz+MH1fmwK3LPAUJeUdQpIzp+4JgS+6sew9/DgQAmAGS5/aw2eDzIBTgP88zrj34JCp67A0X/tIrhyNvjp6viTmkXYSpmE8Y0j8MkHzHiDK834Q60loMHEaHjwGVj87zY0D4nAAuB+8JfQ3GwmS0Q9/FzTPNRXZgrNgSPw59+HJ/9gfEqgoFqKxoyZJ1rgwa1w5+Z8ZFUOEN9WqG+5DFQmegdf82cJfWXGGQ73mBG5FU/n/YSnqjvFpph4CtxR0LHezGgPAyWoYN98MUyeaMbrowTllDzcqayD1Q7c/nO44kew61A+efNU7SwmWHwbATf+B3T32aepysy+VHaSxjfmg+59DwBSmMQ5zfDL3XDhv8KSDfB2twEmoAe/BlajNLgpeO0NWLml/CMJhb5k8Z/BaWPBi3Aq0yl9/FkX5CndPix/EmbdB/+00Q5wFdSjfJ1/sqmSjH9IVJqC7/3GTBqXsjQowWjnxFFw7SygN7pxnBHxPLqvbMW1GQ4eh871BpjP/wzW7jIlE6dgnlUuk7c5hlfkNRSLlS4cPWIeSkUbp++p8q/2WUaLUVHsiFkQObAW4Zo8oasPHnkeHnkBJo6D+VNNBXbW6abo9ycttlcW6Znjm4ZGIUqDSMKPn4cll0GDWz4vAbhiBnxoCrz6ZuVPFdcFIP0ya1tclE3m77eOw9oXYe0Oc8XNzTBtLJw5xkw3mjQKxo8y4ymuhEzWvAZb31AaSMD+w7DkKdNGYL0lfY+EUcno7n/ELhleuFJCYDXCKqE7A7vegF2v0z/FLtwYwz7UP+iAwD6AtPzJIPyqQJLmFQVt1cUa7oHV5EJPaUr7osRkhCiWvXAaKzewKCPBulxUXwdhcxXDYb8WJZ2GgXeQj7JE7m7VIIw1lmGkP2QGLoI1MOydSB+C9MCFg2KJzMBNdJi2O7+F5CHH6QW64qXLqihGt11Apgwgdu0/sxb5cbsbWWwh0YMRLBN73OjarnVZ1EJW51brfd0uyRADEj1haavb1/vpvCggu3NE9Vq8yF8VRVod99d52VrWy7kVfGOJnrSU1XFJrApDMfNzB71kkdVa0eN9TFgSh16yKHb00/lJ2UfhOfF2FdWDI9iu4hX2c374dhUAHZhdKTXrbB4fJ4lRJoNm8c91rBE+HQP39ZJFTzJHHqUXP7aOSL2HQy8ekkeL0VVxQDqFokNLVoqdeGykAWn3uo1leHTl0YDAZ2Op/adKR1lt1re4/Ivd0iWOtoZvHcJuPnhXPx1XBEi78FmoHZaLbfTxExpxULGVDMNzeDTi0MdPWC62sbD4Hobl84x469WoqCqirVeDE1aIw2RZhCaNgxNvozdIMIzO0mRZxApxuBwYlWXiwRaht+jLSfI4kia7L268Y3SYE0/iokjTxwLuEZtKbbc6OEAg3uB+sFZR1Q3uAbYKj4Xa4W7xLF1cRC+rcJGkLBgaz4406vclBBqVSw1SOCSQ9LKKLi7ifvEsC7VTCRiVW0ggC7XJ4gFu1ZciuRnN1aSQeIBne4gu2FJM95sLUt+KN3cRDEpoBAKBg4uZnZBBIViP4j5Wii0DdBY5IABaC9qRBcDMQfDXwDVoWu2mieTsJXivd9sJJuXJgncF9JJFsAdYh+Qx7hIv5YBYjUIIPdhmhiYLtUMrul/EcIeegc8cfGYjmA5MAcZgNhlron63UlII0phh12PAATT7cHgZh9+yTOztly7sQQzGKqIBpH++IukswZHmeIoMCVKIYtv8jGhpQJNB2wkJmZIha4d2AVUupK0NIHkuE3QgaEOwG8Ee9FBMduR7EkvZrQja0OxG04k+uYw+AgApA1R/t1if/iP/RzxgF0ssp0z+H/wvUV8WwYR8AAAAAElFTkSuQmCC';

let vkEmojiIdCache = null;

async function ensureVkEmoji(env) {
  const envId = String(env.VK_EMOJI_ID || '').trim();
  if (/^\d+$/.test(envId)) {
    vkEmojiIdCache = envId;
    return { ok: true, emoji_id: envId };
  }
  if (vkEmojiIdCache) return { ok: true, emoji_id: vkEmojiIdCache };

  const saved = await getSetting(env, 'vk_emoji_id').catch(() => null);
  if (saved && /^\d+$/.test(saved)) {
    vkEmojiIdCache = saved;
    return { ok: true, emoji_id: saved };
  }

  const owner = adminIds(env)[0];
  if (!owner) return { ok: false, description: 'ADMIN_USER_ID не задан' };
  const uname = await botUsername(env);
  if (!uname) return { ok: false, description: 'не удалось получить username бота' };

  const name = `vklogo_by_${uname}`;
  const existing = await tg(env, 'getStickerSet', { name }).catch(() => null);
  const existingId = existing?.ok ? existing.result?.stickers?.[0]?.custom_emoji_id : null;
  if (existingId) {
    vkEmojiIdCache = String(existingId);
    await setSetting(env, 'vk_emoji_id', vkEmojiIdCache).catch(() => {});
    return { ok: true, emoji_id: vkEmojiIdCache };
  }

  const bytes = Uint8Array.from(atob(VK_ICON_PNG_B64), (c) => c.charCodeAt(0));
  const input = JSON.stringify({ sticker: 'attach://f1', format: 'static', emoji_list: ['🔵'] });
  const created = await tgForm(env, 'createNewStickerSet', {
    user_id: owner,
    name,
    title: 'VK Logo',
    sticker_type: 'custom_emoji',
    stickers: '[' + input + ']',
  }, bytes);

  if (!created?.ok && !/already occupied/i.test(created?.description || '')) {
    return { ok: false, description: created?.description || 'не удалось создать эмодзи ВК' };
  }

  const set = await tg(env, 'getStickerSet', { name });
  const id = set?.ok ? set.result?.stickers?.[0]?.custom_emoji_id : null;
  if (!id) return { ok: false, description: set?.description || 'нет custom_emoji_id' };

  vkEmojiIdCache = String(id);
  await setSetting(env, 'vk_emoji_id', vkEmojiIdCache).catch(() => {});
  return { ok: true, emoji_id: vkEmojiIdCache };
}

async function getVkBadge(env) {
  const res = await ensureVkEmoji(env).catch(() => null);
  if (res?.ok && res.emoji_id) {
    return `<tg-emoji emoji-id="${res.emoji_id}">🔵</tg-emoji>`;
  }
  return '🔵';
}

async function getVkHeader(env) {
  return getVkBadge(env);
}

function joinVkHeader(header, body) {
  if (!header) return body || '';
  if (!body) return header;
  return body.startsWith('<blockquote') ? `${header}\n${body}` : `${header} ${body}`;
}

async function tgUpload(env, method, fields, fileField, blob, filename) {
  const send = (f) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(f)) {
      if (v !== undefined && v !== null) fd.append(k, String(v));
    }
    fd.append(fileField, blob, filename);
    return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      body: fd,
    }).then((r) => r.json());
  };
  const r = await send(fields);
  if (
    !r.ok &&
    /emoji|entity|document_invalid/i.test(r.description || '') &&
    /<tg-emoji/i.test(fields?.caption || '')
  ) {
    return send({ ...fields, caption: stripTgEmoji(fields.caption) });
  }
  return r;
}

const VK_BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
  'Referer': 'https://vk.ru/',
};

async function fetchBinary(url, maxBytes = MAX_TG_FILE_BYTES, headers = null) {
  if (!url) return { ok: false, error: 'нет ссылки на файл' };
  try {
    const r = await fetch(url, headers ? { headers } : undefined);
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
    const cl = Number(r.headers.get('content-length') || 0);
    if (cl && cl > maxBytes) return { ok: false, error: 'файл слишком большой' };
    const buf = await r.arrayBuffer();
    if (buf.byteLength > maxBytes) return { ok: false, error: 'файл слишком большой' };
    return { ok: true, buf, type: r.headers.get('content-type') || 'application/octet-stream' };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function pickVkPhotoUrl(sizes = []) {
  if (!Array.isArray(sizes) || !sizes.length) return null;
  const sorted = [...sizes].sort((a, b) => {
    const areaDiff = (Number(b.width || 0) * Number(b.height || 0)) - (Number(a.width || 0) * Number(a.height || 0));
    if (areaDiff !== 0) return areaDiff;
    return VK_SIZE_ORDER.indexOf(b.type || '') - VK_SIZE_ORDER.indexOf(a.type || '');
  });
  return sorted[0]?.url || sorted[0]?.src || null;
}

function pickVkMp4(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['link_mp4', 'mp4_url', 'video_url', 'mp4']) {
    if (typeof obj[k] === 'string' && /^https?:\/\//i.test(obj[k])) return obj[k];
  }
  const f = obj.files || obj;
  for (const k of ['mp4_720', 'mp4_480', 'mp4_360', 'mp4_240', 'mp4_1080', 'mp4_144']) {
    if (typeof f[k] === 'string' && /^https?:\/\//i.test(f[k])) return f[k];
  }
  if (obj.files && typeof obj.files === 'object') {
    for (const [k, v] of Object.entries(obj.files)) {
      if (/^mp4_/i.test(k) && typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
    }
  }
  // Запасной поиск прямой .mp4-ссылки в любых вложенных полях объекта (глубина до 3)
  const scan = (node, depth) => {
    if (!node || depth > 3) return null;
    if (typeof node === 'string') {
      if (/^https?:\/\//i.test(node) && /\.mp4(\?|$)/i.test(node) && !/\.(m3u8|mpd)(\?|$)/i.test(node)) return node;
      return null;
    }
    if (Array.isArray(node)) {
      for (const it of node) {
        const found = scan(it, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (typeof node === 'object') {
      for (const v of Object.values(node)) {
        const found = scan(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return scan(obj, 0);
}

function pickVkPreviewUrl(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const fromArr = pickVkPhotoUrl(obj.first_frame) || pickVkPhotoUrl(obj.image);
  if (fromArr) return fromArr;
  for (const k of ['first_frame_800', 'first_frame_320', 'first_frame_160', 'photo_800', 'photo_320', 'thumb', 'preview']) {
    if (typeof obj[k] === 'string' && /^https?:\/\//i.test(obj[k])) return obj[k];
  }
  return null;
}

function decodeVkUrl(raw) {
  return String(raw || '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/gi, '&')
    .trim();
}

function parseMp4FromPlayerHtml(html) {
  if (!html || typeof html !== 'string') return { url: null, key: null, processing: false, hasHls: false };
  const keys = ['url480', 'url360', 'url720', 'url240', 'url1080', 'url144', 'mp4_480', 'mp4_360', 'mp4_720', 'mp4_240', 'mp4_1080', 'mp4_144'];
  for (const k of keys) {
    const re = new RegExp(`["']${k}["']\\s*:\\s*["'](https?:[^"'\\s]+)["']`, 'i');
    const m = re.exec(html);
    if (m?.[1]) {
      const u = decodeVkUrl(m[1]);
      if (/^https?:\/\//i.test(u)) return { url: u, key: k, processing: false, hasHls: false };
    }
  }
  const mp4Any = /["'](https?:(?:\\\/|\/)[^"'\s]+?\.mp4[^"'\s]*)["']/i.exec(html);
  if (mp4Any?.[1]) {
    const u = decodeVkUrl(mp4Any[1]);
    if (/^https?:\/\//i.test(u) && !/\.(m3u8|mpd)(\?|$)/i.test(u)) {
      return { url: u, key: 'regex_mp4', processing: false, hasHls: false };
    }
  }
  const processing = /"processing"\s*:\s*1|видео\s+обрабатывается|video\s+is\s+being\s+processed/i.test(html);
  const hasHls = /["']hls["']\s*:\s*["']https?:/i.test(html);
  return { url: null, key: null, processing, hasHls };
}

async function extractMp4FromVkPlayer(playerUrl, isProcessing, step) {
  if (!playerUrl || !/^https?:\/\//i.test(playerUrl)) return null;
  const maxAttempts = isProcessing ? 4 : 2;
  if (isProcessing) await sleep(2500);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await fetch(playerUrl, {
        headers: {
          ...VK_BROWSER_HEADERS,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        redirect: 'follow',
      });
      if (step) {
        step.player_status = r.status;
        step.player_attempts = attempt;
      }
      if (r.ok) {
        const html = await r.text();
        const parsed = parseMp4FromPlayerHtml(html);
        if (parsed.url) {
          if (step) step.mp4_key = parsed.key;
          return parsed.url;
        }
        if (step) {
          step.player_processing = parsed.processing;
          step.player_has_hls = parsed.hasHls;
          step.player_html_len = html.length;
        }
        if (!parsed.processing && !isProcessing) break;
      }
    } catch (e) {
      if (step) step.player_err = String(e?.message || e).slice(0, 120);
      break;
    }
    if (attempt < maxAttempts) await sleep(2500);
  }
  return null;
}

function pickVkStickerUrl(sticker) {
  if (!sticker) return null;
  const list = (Array.isArray(sticker.images_with_background) && sticker.images_with_background.length)
    ? sticker.images_with_background
    : (Array.isArray(sticker.images) ? sticker.images : []);
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => Number(a.width || 0) - Number(b.width || 0));
  const best = sorted.filter((i) => Number(i.width || 0) <= 512).pop() || sorted[sorted.length - 1];
  return best?.url || null;
}

function safeFilename(name, fallback = 'file') {
  const clean = String(name || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim();
  return clean || fallback;
}

// ---------- ВКонтакте -> Telegram (отправка реальных медиа в топик) ----------
async function sendVkAttachmentToTg(env, topicId, a, captionHtml, trace = null) {
  const base = { chat_id: env.GROUP_ID, message_thread_id: topicId };
  const cap = captionHtml ? { caption: captionHtml, parse_mode: 'HTML' } : {};

  // 1. Фото
  if (a.type === 'photo' && a.photo) {
    const url = pickVkPhotoUrl(a.photo.sizes);
    if (url) {
      const bin = await fetchBinary(url, 15 * 1024 * 1024);
      if (bin.ok) {
        const r = await tgUpload(env, 'sendPhoto', { ...base, ...cap }, 'photo', new Blob([bin.buf], { type: bin.type }), 'photo.jpg');
        if (r.ok || /thread not found/i.test(r.description || '')) return { res: r, usedCaption: true };
      }
      const rUrl = await tg(env, 'sendPhoto', { ...base, ...cap, photo: url });
      if (rUrl.ok || /thread not found/i.test(rUrl.description || '')) return { res: rUrl, usedCaption: true };
    }
    return { fallback: url ? `🖼 Фото: ${esc(url)}` : '🖼 [Фото ВК]' };
  }

  // 2. Голосовое сообщение (OGG/Opus -> sendVoice)
  if (a.type === 'audio_message' && a.audio_message) {
    const am = a.audio_message;
    const oggUrl = am.link_ogg;
    const mp3Url = am.link_mp3;
    const dur = am.duration ? { duration: Math.round(am.duration) } : {};
    if (oggUrl) {
      const bin = await fetchBinary(oggUrl, MAX_TG_FILE_BYTES);
      if (bin.ok) {
        const r = await tgUpload(env, 'sendVoice', { ...base, ...cap, ...dur }, 'voice', new Blob([bin.buf], { type: 'audio/ogg' }), 'voice.ogg');
        if (r.ok || /thread not found/i.test(r.description || '')) return { res: r, usedCaption: true };
      }
    }
    if (mp3Url) {
      const bin = await fetchBinary(mp3Url, MAX_TG_FILE_BYTES);
      if (bin.ok) {
        const r = await tgUpload(env, 'sendAudio', { ...base, ...cap, ...dur }, 'audio', new Blob([bin.buf], { type: 'audio/mpeg' }), 'voice.mp3');
        if (r.ok || /thread not found/i.test(r.description || '')) return { res: r, usedCaption: true };
      }
    }
    return { fallback: `🎤 Голосовое: ${esc(oggUrl || mp3Url || 'недоступно')}` };
  }

  // 3. Видеокружок ВК (video_message -> достаём mp4 напрямую или из player video_ext.php -> sendVideoNote / sendVideo; иначе превью + ссылка с access_key)
  if (a.type === 'video_message' && a.video_message) {
    const vm = a.video_message;
    let mp4Url = pickVkMp4(vm);
    const prevUrl = pickVkPreviewUrl(vm);
    const transcript = typeof vm.transcript === 'string' ? vm.transcript.trim() : '';
    const playerUrl = typeof vm.player === 'string' && /^https?:\/\//i.test(vm.player) ? vm.player : '';
    const directUrl = (typeof vm.direct_url === 'string' && /^https?:\/\//i.test(vm.direct_url))
      ? vm.direct_url
      : ((typeof vm.share_url === 'string' && /^https?:\/\//i.test(vm.share_url)) ? vm.share_url : '');
    const vkLink = directUrl || playerUrl || ((vm.owner_id && vm.id)
      ? `https://vkvideo.ru/video${vm.owner_id}_${vm.id}${vm.access_key ? '?list=' + vm.access_key : ''}`
      : '');
    const durSec = vm.duration ? Math.round(vm.duration) : 0;
    const dur = durSec ? { duration: durSec } : {};
    const step = {
      type: 'video_message',
      processing: !!vm.processing,
      has_direct_mp4: !!mp4Url,
      has_player: !!playerUrl,
      has_preview: !!prevUrl,
      has_transcript: !!transcript,
    };
    if (trace) trace.push(step);

    if (!mp4Url && playerUrl) {
      mp4Url = await extractMp4FromVkPlayer(playerUrl, !!vm.processing, step);
    }

    if (mp4Url) {
      const bin = await fetchBinary(mp4Url, MAX_TG_FILE_BYTES, VK_BROWSER_HEADERS);
      step.mp4_fetch = bin.ok ? `ok (${bin.buf.byteLength}b)` : bin.error;
      if (bin.ok) {
        let capSentBeforeNote = false;
        if (captionHtml) {
          const rHdr = await tg(env, 'sendMessage', {
            ...base,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            disable_notification: true,
            text: captionHtml,
          });
          if (!rHdr.ok && /thread not found/i.test(rHdr.description || '')) {
            return { res: rHdr, usedCaption: true };
          }
          capSentBeforeNote = !!rHdr.ok;
        }
        const len = Math.min(Math.max(Number(vm.width || 0), 240), 640);
        const rNote = await tgUpload(
          env,
          'sendVideoNote',
          { ...base, ...dur, length: len },
          'video_note',
          new Blob([bin.buf], { type: 'video/mp4' }),
          'video_note.mp4'
        );
        step.sendVideoNote = rNote.ok ? 'ok' : (rNote.description || 'fail');
        if (rNote.ok || /thread not found/i.test(rNote.description || '')) {
          if (rNote.ok && transcript) {
            await tg(env, 'sendMessage', {
              ...base,
              parse_mode: 'HTML',
              disable_notification: true,
              text: `💬 <i>${esc(transcript)}</i>`,
            }).catch(() => {});
          }
          return { res: rNote, usedCaption: capSentBeforeNote };
        }
        const vidCapParts = [];
        if (captionHtml && !capSentBeforeNote) vidCapParts.push(captionHtml);
        if (transcript) vidCapParts.push(`💬 <i>${esc(transcript)}</i>`);
        const vidCap = vidCapParts.length ? { caption: vidCapParts.join('\n').slice(0, 1024), parse_mode: 'HTML' } : {};
        const rVid = await tgUpload(
          env,
          'sendVideo',
          { ...base, ...vidCap, ...dur, supports_streaming: true },
          'video',
          new Blob([bin.buf], { type: 'video/mp4' }),
          'video_message.mp4'
        );
        step.sendVideo = rVid.ok ? 'ok' : (rVid.description || 'fail');
        if (rVid.ok || /thread not found/i.test(rVid.description || '')) {
          return { res: rVid, usedCaption: true };
        }
      }
    }

    const metaParts = [`🎥 <b>Видеокружок ВК</b>${durSec ? ` (${durSec} сек)` : ''}`];
    if (transcript) metaParts.push(`💬 <i>${esc(transcript)}</i>`);
    if (mp4Url) metaParts.push(`🔗 <a href="${esc(mp4Url)}">Открыть видео</a>`);
    else if (vkLink) metaParts.push(`🔗 <a href="${esc(vkLink)}">Открыть в ВК</a>`);
    const metaHtml = metaParts.join('\n');

    if (prevUrl) {
      const prevBin = await fetchBinary(prevUrl, 10 * 1024 * 1024, VK_BROWSER_HEADERS);
      step.preview_fetch = prevBin.ok ? `ok (${prevBin.buf.byteLength}b)` : prevBin.error;
      if (prevBin.ok) {
        const noteCap = ((captionHtml ? captionHtml + '\n' : '') + metaHtml).slice(0, 1024);
        const rPrev = await tgUpload(
          env,
          'sendPhoto',
          { ...base, caption: noteCap, parse_mode: 'HTML' },
          'photo',
          new Blob([prevBin.buf], { type: prevBin.type }),
          'preview.jpg'
        );
        step.sendPreview = rPrev.ok ? 'ok' : (rPrev.description || 'fail');
        if (rPrev.ok || /thread not found/i.test(rPrev.description || '')) return { res: rPrev, usedCaption: true };
      }
    }
    return { fallback: metaHtml };
  }

  // 4. Документ / GIF
  if (a.type === 'doc' && a.doc) {
    const d = a.doc;
    const ext = String(d.ext || '').toLowerCase();
    const fname = safeFilename(d.title || ('file' + (ext ? '.' + ext : '')));
    if (d.url && (!d.size || d.size <= MAX_TG_FILE_BYTES)) {
      const bin = await fetchBinary(d.url, MAX_TG_FILE_BYTES);
      if (bin.ok) {
        if (ext === 'gif') {
          const rAnim = await tgUpload(env, 'sendAnimation', { ...base, ...cap }, 'animation', new Blob([bin.buf], { type: 'image/gif' }), fname);
          if (rAnim.ok || /thread not found/i.test(rAnim.description || '')) return { res: rAnim, usedCaption: true };
        }
        const rDoc = await tgUpload(env, 'sendDocument', { ...base, ...cap }, 'document', new Blob([bin.buf], { type: bin.type }), fname);
        if (rDoc.ok || /thread not found/i.test(rDoc.description || '')) return { res: rDoc, usedCaption: true };
      }
    }
    return { fallback: `📎 Файл (${esc(d.title || 'документ')}): ${esc(d.url || '')}` };
  }

  // 5. Стикер ВК -> картинка PNG
  if (a.type === 'sticker' && a.sticker) {
    const url = pickVkStickerUrl(a.sticker);
    if (url) {
      const bin = await fetchBinary(url, 5 * 1024 * 1024);
      if (bin.ok) {
        const r = await tgUpload(env, 'sendPhoto', { ...base, ...cap }, 'photo', new Blob([bin.buf], { type: 'image/png' }), 'sticker.png');
        if (r.ok || /thread not found/i.test(r.description || '')) return { res: r, usedCaption: true };
      }
    }
    return { fallback: '🙂 [Стикер ВК]' };
  }

  // 6. Граффити
  if (a.type === 'graffiti' && a.graffiti?.url) {
    const bin = await fetchBinary(a.graffiti.url, 10 * 1024 * 1024);
    if (bin.ok) {
      const r = await tgUpload(env, 'sendPhoto', { ...base, ...cap }, 'photo', new Blob([bin.buf], { type: 'image/png' }), 'graffiti.png');
      if (r.ok || /thread not found/i.test(r.description || '')) return { res: r, usedCaption: true };
    }
    return { fallback: `🎨 Граффити: ${esc(a.graffiti.url)}` };
  }

  // 7. Обычное видео ВК
  if (a.type === 'video' && a.video) {
    const v = a.video;
    let mp4Url = pickVkMp4(v);
    const playerUrl = typeof v.player === 'string' && /^https?:\/\//i.test(v.player) ? v.player : '';
    const directUrl = (typeof v.direct_url === 'string' && /^https?:\/\//i.test(v.direct_url))
      ? v.direct_url
      : ((typeof v.share_url === 'string' && /^https?:\/\//i.test(v.share_url)) ? v.share_url : '');
    const vkLink = directUrl || playerUrl || ((v.owner_id && v.id)
      ? `https://vkvideo.ru/video${v.owner_id}_${v.id}${v.access_key ? '?list=' + v.access_key : ''}`
      : '');
    const vTitle = v.title ? esc(v.title) : 'Видеозапись ВК';
    const step = { type: 'video', processing: !!v.processing, has_direct_mp4: !!mp4Url, has_player: !!playerUrl };
    if (trace) trace.push(step);
    if (!mp4Url && playerUrl) {
      mp4Url = await extractMp4FromVkPlayer(playerUrl, !!v.processing, step);
    }
    if (mp4Url) {
      const bin = await fetchBinary(mp4Url, MAX_TG_FILE_BYTES, VK_BROWSER_HEADERS);
      step.mp4_fetch = bin.ok ? `ok (${bin.buf.byteLength}b)` : bin.error;
      if (bin.ok) {
        const dur = v.duration ? { duration: Math.round(v.duration) } : {};
        const rVid = await tgUpload(env, 'sendVideo', { ...base, ...cap, ...dur, supports_streaming: true }, 'video', new Blob([bin.buf], { type: 'video/mp4' }), 'video.mp4');
        step.sendVideo = rVid.ok ? 'ok' : (rVid.description || 'fail');
        if (rVid.ok || /thread not found/i.test(rVid.description || '')) return { res: rVid, usedCaption: true };
      }
    }
    const prevUrl = pickVkPreviewUrl(v);
    const desc = (captionHtml ? captionHtml + '\n' : '') + `🎬 <b>${vTitle}</b>` + (vkLink ? `\n${vkLink}` : '');
    if (prevUrl) {
      const bin = await fetchBinary(prevUrl, 10 * 1024 * 1024, VK_BROWSER_HEADERS);
      if (bin.ok) {
        const rPrev = await tgUpload(env, 'sendPhoto', { ...base, caption: desc.slice(0, 1024), parse_mode: 'HTML' }, 'photo', new Blob([bin.buf], { type: bin.type }), 'video.jpg');
        if (rPrev.ok || /thread not found/i.test(rPrev.description || '')) return { res: rPrev, usedCaption: true };
      }
    }
    return { fallback: `🎬 Видео: ${vTitle}` + (vkLink ? ` — ${vkLink}` : '') };
  }

  // 8. Аудиозапись
  if (a.type === 'audio' && a.audio) {
    const au = a.audio;
    const title = [au.artist, au.title].filter(Boolean).join(' — ') || 'Аудиозапись';
    if (au.url && !/\.m3u8(\?|$)/i.test(au.url)) {
      const bin = await fetchBinary(au.url, MAX_TG_FILE_BYTES);
      if (bin.ok) {
        const extra = {
          ...(au.artist ? { performer: au.artist } : {}),
          ...(au.title ? { title: au.title } : {}),
          ...(au.duration ? { duration: Math.round(au.duration) } : {}),
        };
        const rAu = await tgUpload(env, 'sendAudio', { ...base, ...cap, ...extra }, 'audio', new Blob([bin.buf], { type: 'audio/mpeg' }), safeFilename(title, 'audio') + '.mp3');
        if (rAu.ok || /thread not found/i.test(rAu.description || '')) return { res: rAu, usedCaption: true };
      }
    }
    return { fallback: `🎵 ${esc(title)}` };
  }

  // 9. Прочие вложения (посты, ссылки, опросы и т.д.)
  if (a.type === 'wall' && a.wall) {
    const w = a.wall;
    const link = (w.owner_id && w.id) ? `https://vk.com/wall${w.owner_id}_${w.id}` : '';
    const snippet = (w.text || '').trim().slice(0, 300);
    return { fallback: `📝 Запись со стены${link ? ': ' + link : ''}${snippet ? '\n' + esc(snippet) : ''}` };
  }
  if (a.type === 'link' && a.link) {
    return { fallback: `🔗 ${esc(a.link.title || 'Ссылка')}: ${esc(a.link.url || '')}` };
  }
  if (a.type === 'poll' && a.poll) {
    return { fallback: `📊 Опрос: ${esc(a.poll.question || '')}` };
  }
  return { fallback: `📦 Вложение ВК: ${esc(a.type || 'неизвестно')}` };
}

function buildVkContextHtml(msg) {
  const parts = [];
  if (msg.reply_message) {
    const rt = (msg.reply_message.text || '').trim();
    const rc = Array.isArray(msg.reply_message.attachments) && msg.reply_message.attachments.length
      ? `[вложений: ${msg.reply_message.attachments.length}]`
      : '';
    const line = [rt, rc].filter(Boolean).join(' ').slice(0, 200);
    if (line) parts.push(`<blockquote>↩️ ${esc(line)}</blockquote>`);
  }
  const rawText = (msg.text || '').trim();
  if (rawText) parts.push(esc(rawText));
  if (Array.isArray(msg.fwd_messages) && msg.fwd_messages.length) {
    const lines = msg.fwd_messages.slice(0, 5).map((f) => {
      const ft = (f.text || '').trim().slice(0, 200);
      const fc = Array.isArray(f.attachments) && f.attachments.length ? `[вложений: ${f.attachments.length}]` : '';
      return [ft, fc].filter(Boolean).join(' ');
    }).filter(Boolean);
    if (lines.length) parts.push(`<blockquote>↪️ Переслано:\n${esc(lines.join('\n'))}</blockquote>`);
  }
  return parts.join('\n');
}

async function enrichVkAttachments(env, msg) {
  const raw = Array.isArray(msg.attachments) ? msg.attachments.slice(0, MAX_VK_MEDIA_ITEMS) : [];
  // Callback API уже присылает response_type: "full" (с player и direct_url), а messages.getById часто отдаёт урезанный "min".
  // Поэтому используем getById только если в raw нет ни mp4, ни player, и подменяем только если getById реально дал mp4.
  if (!raw.length || !env.VK_TOKEN || !msg.id) return { attachments: raw, byIdAttachments: null };
  const needsEnrich = raw.some((a) => a.type === 'video_message' && !pickVkMp4(a.video_message) && !a.video_message?.player);
  if (!needsEnrich) return { attachments: raw, byIdAttachments: null };
  try {
    const r = await vkApi(env, 'messages.getById', { message_ids: msg.id });
    const fullAtts = r?.response?.items?.[0]?.attachments;
    if (Array.isArray(fullAtts) && fullAtts.length) {
      const hasBetter = fullAtts.some((a) => pickVkMp4(a.video_message || a.video));
      if (hasBetter) {
        return { attachments: fullAtts.slice(0, MAX_VK_MEDIA_ITEMS), byIdAttachments: fullAtts.slice(0, MAX_VK_MEDIA_ITEMS) };
      }
      return { attachments: raw, byIdAttachments: fullAtts.slice(0, MAX_VK_MEDIA_ITEMS) };
    }
  } catch (e) {
    console.error('vk getById error', e);
  }
  return { attachments: raw, byIdAttachments: null };
}

async function saveVkAttachDebug(env, msg, byIdAttachments, trace) {
  try {
    const payload = {
      at: new Date().toISOString(),
      msg_id: msg.id ?? null,
      raw_attachments: Array.isArray(msg.attachments) ? msg.attachments.slice(0, 5) : [],
      ...(byIdAttachments ? { by_id_attachments: byIdAttachments.slice(0, 5) } : {}),
      delivery_trace: trace,
    };
    let str = JSON.stringify(payload);
    if (str.length > 14000) str = str.slice(0, 14000) + '…(truncated)';
    await setSetting(env, 'vk_last_attachments', str);
  } catch {}
}

const vkNoticeKey = (topicId) => `vk_notices:${topicId}`;

async function sendTopicNotice(env, topicId, text) {
  const r = await tg(env, 'sendMessage', {
    chat_id: env.GROUP_ID,
    message_thread_id: topicId,
    parse_mode: 'HTML',
    disable_notification: true,
    text,
    reply_markup: { inline_keyboard: [[{ text: '✓ Скрыть', callback_data: 'vk_dismiss' }]] },
  });
  if (r.ok) {
    try {
      const key = vkNoticeKey(topicId);
      const raw = await getSetting(env, key);
      let ids = [];
      try { const parsed = raw ? JSON.parse(raw) : []; if (Array.isArray(parsed)) ids = parsed; } catch {}
      ids.push(r.result.message_id);
      if (ids.length > 20) ids = ids.slice(-20);
      await setSetting(env, key, JSON.stringify(ids));
    } catch {}
  }
  return r;
}

async function removeTopicNoticeId(env, topicId, msgId) {
  try {
    const key = vkNoticeKey(topicId);
    const raw = await getSetting(env, key);
    if (!raw) return;
    let ids = [];
    try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) ids = parsed; } catch {}
    const next = ids.filter((id) => Number(id) !== Number(msgId));
    if (!next.length) await delSetting(env, key);
    else await setSetting(env, key, JSON.stringify(next));
  } catch {}
}

async function clearTopicNotices(env, topicId) {
  try {
    const key = vkNoticeKey(topicId);
    const raw = await getSetting(env, key);
    if (!raw) return;
    let ids = [];
    try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) ids = parsed; } catch {}
    await delSetting(env, key).catch(() => {});
    if (!ids.length) return;
    await Promise.all(
      ids.map((id) => tg(env, 'deleteMessage', { chat_id: env.GROUP_ID, message_id: id }).catch(() => {}))
    );
  } catch {}
}

function vkBlockedNoticeText(blockedKind, standalone) {
  if (standalone) {
    if (blockedKind === 'both') return '🚫 Собеседник отправил видео и видеокружок — отправлено предупреждение.';
    if (blockedKind === 'video') return '🚫 Собеседник отправил видео — отправлено предупреждение.';
    return '🚫 Собеседник отправил видеокружок — отправлено предупреждение.';
  }
  if (blockedKind === 'both') return '🚫 Видео и видеокружок из этого сообщения отклонены — собеседнику отправлено предупреждение.';
  if (blockedKind === 'video') return '🚫 Видео из этого сообщения отклонено — собеседнику отправлено предупреждение.';
  return '🚫 Видеокружок из этого сообщения отклонён — собеседнику отправлено предупреждение.';
}

async function deliverVkToTopic(env, topicId, msg, showHeader = true) {
  const header = showHeader ? await getVkHeader(env) : '';
  const textHtml = buildVkContextHtml(msg);
  const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments.slice(0, MAX_VK_MEDIA_ITEMS) : [];

  const blockedKind = getVkBlockedKind(rawAttachments);
  const otherAttachments = rawAttachments.filter((a) => !isVkBlockedVideo(a));

  // Если прислали только видео/видеокружок (без текста и других вложений) — тихое уведомление с кнопкой «Скрыть» (удаляется по кнопке или при вашем ответе)
  if (blockedKind && !otherAttachments.length && !textHtml) {
    const noticeText = joinVkHeader(header, vkBlockedNoticeText(blockedKind, true));
    const r = await sendTopicNotice(env, topicId, noticeText);
    if (!r.ok && /thread not found/i.test(r.description || '')) {
      return { ok: false, threadNotFound: true, blockedKind, debugTrace: null };
    }
    return { ok: !!r.ok, threadNotFound: false, blockedKind, debugTrace: [{ type: blockedKind, action: 'blocked_and_warned' }] };
  }

  // Обычное текстовое сообщение без остальных вложений
  if (!otherAttachments.length) {
    const body = textHtml || '<i>[Пустое сообщение]</i>';
    const r = await tg(env, 'sendMessage', {
      chat_id: env.GROUP_ID,
      message_thread_id: topicId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: joinVkHeader(header, body),
    });
    if (!r.ok && /thread not found/i.test(r.description || '')) {
      return { ok: false, threadNotFound: true, blockedKind, debugTrace: null };
    }
    if (blockedKind) {
      await sendTopicNotice(env, topicId, vkBlockedNoticeText(blockedKind, false)).catch(() => null);
    }
    return {
      ok: !!r.ok,
      threadNotFound: false,
      blockedKind,
      debugTrace: blockedKind ? [{ type: blockedKind, action: 'blocked_and_warned' }] : null,
    };
  }

  const trace = blockedKind ? [{ type: blockedKind, action: 'blocked_and_warned' }] : [];
  const captionCandidate = joinVkHeader(header, textHtml);
  let headerSent = !captionCandidate;

  if (captionCandidate.length > 900) {
    const rText = await tg(env, 'sendMessage', {
      chat_id: env.GROUP_ID,
      message_thread_id: topicId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      disable_notification: !textHtml,
      text: captionCandidate,
    });
    if (!rText.ok && /thread not found/i.test(rText.description || '')) {
      return { ok: false, threadNotFound: true, blockedKind, debugTrace: null };
    }
    headerSent = true;
  }

  const fallbackLines = [];
  for (let i = 0; i < otherAttachments.length; i++) {
    const useCap = !headerSent ? captionCandidate : null;
    const out = await sendVkAttachmentToTg(env, topicId, otherAttachments[i], useCap, trace);
    if (out.res) {
      if (!out.res.ok && /thread not found/i.test(out.res.description || '')) {
        return { ok: false, threadNotFound: true, blockedKind, debugTrace: null };
      }
      if (out.res.ok && out.usedCaption) headerSent = true;
    } else if (out.fallback) {
      fallbackLines.push(out.fallback);
    }
  }

  if (fallbackLines.length || !headerSent) {
    const fbText = fallbackLines.join('\n');
    const finalText = !headerSent
      ? (textHtml ? (fbText ? `${captionCandidate}\n${fbText}` : captionCandidate) : joinVkHeader(header, fbText))
      : fbText;
    const r = await tg(env, 'sendMessage', {
      chat_id: env.GROUP_ID,
      message_thread_id: topicId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      text: finalText,
    });
    if (!r.ok && /thread not found/i.test(r.description || '')) {
      return { ok: false, threadNotFound: true, blockedKind, debugTrace: null };
    }
  }

  if (blockedKind) {
    await sendTopicNotice(env, topicId, vkBlockedNoticeText(blockedKind, false)).catch(() => null);
  }

  return { ok: true, threadNotFound: false, blockedKind, debugTrace: trace };
}

// ---------- Telegram -> ВКонтакте (скачивание из ТГ и загрузка в ВК) ----------
async function downloadTgFile(env, fileId, fileSize) {
  if (fileSize && Number(fileSize) > MAX_TG_FILE_BYTES) {
    return { ok: false, error: 'файл больше 20 МБ (лимит Telegram Bot API)' };
  }
  const f = await tg(env, 'getFile', { file_id: fileId });
  if (!f.ok || !f.result?.file_path) {
    return { ok: false, error: f.description || 'не удалось получить файл из Telegram' };
  }
  const url = `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`;
  const bin = await fetchBinary(url, MAX_TG_FILE_BYTES);
  if (!bin.ok) return bin;
  return { ...bin, filePath: f.result.file_path };
}

function vkPermHint(err) {
  if (!err) return 'ошибка API ВК';
  if ([7, 15, 27].includes(Number(err.error_code))) {
    return `нет прав у VK_TOKEN (код ${err.error_code}): перевыпустите ключ сообщества в ВК с правами на сообщения, фотографии и документы`;
  }
  return err.error_msg || ('ошибка API ВК #' + err.error_code);
}

async function uploadVkPhoto(env, peerId, buf, filename = 'photo.jpg', mime = 'image/jpeg') {
  const srv = await vkApi(env, 'photos.getMessagesUploadServer', { peer_id: peerId });
  if (!srv?.response?.upload_url) return { ok: false, error: vkPermHint(srv?.error) };

  const fd = new FormData();
  fd.append('photo', new Blob([buf], { type: mime }), safeFilename(filename, 'photo.jpg'));
  const up = await fetch(srv.response.upload_url, { method: 'POST', body: fd }).then((r) => r.json()).catch(() => null);
  if (!up || !up.photo || up.photo === '[]') {
    return { ok: false, error: 'ВК не принял фото (неподдерживаемый формат или пустой ответ)' };
  }

  const saved = await vkApi(env, 'photos.saveMessagesPhoto', {
    photo: up.photo,
    server: up.server,
    hash: up.hash,
  });
  const p = saved?.response?.[0];
  if (!p) return { ok: false, error: vkPermHint(saved?.error) };
  return { ok: true, attachment: `photo${p.owner_id}_${p.id}${p.access_key ? '_' + p.access_key : ''}` };
}

async function uploadVkDoc(env, peerId, docType, buf, filename, mime = 'application/octet-stream') {
  const srv = await vkApi(env, 'docs.getMessagesUploadServer', { type: docType, peer_id: peerId });
  if (!srv?.response?.upload_url) return { ok: false, error: vkPermHint(srv?.error) };

  const cleanName = safeFilename(filename, docType === 'audio_message' ? 'voice.ogg' : 'file.bin');
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime }), cleanName);
  const up = await fetch(srv.response.upload_url, { method: 'POST', body: fd }).then((r) => r.json()).catch(() => null);
  if (!up?.file) {
    return { ok: false, error: up?.error || 'ВК не принял загрузку файла' };
  }

  const saved = await vkApi(env, 'docs.save', { file: up.file, title: cleanName });
  const resp = saved?.response;
  const item = resp?.[resp?.type] || resp?.audio_message || resp?.doc || (Array.isArray(resp) ? resp[0] : null);
  if (!item?.owner_id || !item?.id) return { ok: false, error: vkPermHint(saved?.error) };
  return { ok: true, attachment: `doc${item.owner_id}_${item.id}${item.access_key ? '_' + item.access_key : ''}` };
}

async function uploadTgMediaToVk(env, m, peerId) {
  // 1. Фото (если ВК отклонил из-за нестандартных пропорций/размера, например узкий скриншот — отправляем документом)
  if (m.photo?.length) {
    const ph = m.photo[m.photo.length - 1];
    const dl = await downloadTgFile(env, ph.file_id, ph.file_size);
    if (!dl.ok) return dl;
    const res = await uploadVkPhoto(env, peerId, dl.buf, 'photo.jpg', 'image/jpeg');
    if (res.ok) return res;
    const asDoc = await uploadVkDoc(env, peerId, 'doc', dl.buf, 'photo.jpg', 'image/jpeg');
    return asDoc.ok ? asDoc : res;
  }

  // 2. Голосовое -> настоящее голосовое сообщение ВК (audio_message)
  if (m.voice) {
    const dl = await downloadTgFile(env, m.voice.file_id, m.voice.file_size);
    if (!dl.ok) return dl;
    return uploadVkDoc(env, peerId, 'audio_message', dl.buf, 'voice.ogg', 'audio/ogg');
  }

  // 3. Видеокружок -> mp4-документ (в ВК у ботов нет отдельного upload-сервера для video_message)
  if (m.video_note) {
    const dl = await downloadTgFile(env, m.video_note.file_id, m.video_note.file_size);
    if (!dl.ok) return dl;
    return uploadVkDoc(env, peerId, 'doc', dl.buf, 'video_note.mp4', 'video/mp4');
  }

  // 4. Видео -> mp4-документ
  if (m.video) {
    const dl = await downloadTgFile(env, m.video.file_id, m.video.file_size);
    if (!dl.ok) return dl;
    const fname = m.video.file_name || 'video.mp4';
    return uploadVkDoc(env, peerId, 'doc', dl.buf, fname, m.video.mime_type || 'video/mp4');
  }

  // 5. GIF / анимация
  if (m.animation) {
    const dl = await downloadTgFile(env, m.animation.file_id, m.animation.file_size);
    if (!dl.ok) return dl;
    const fname = m.animation.file_name || 'animation.mp4';
    return uploadVkDoc(env, peerId, 'doc', dl.buf, fname, m.animation.mime_type || 'video/mp4');
  }

  // 6. Документ / файл
  if (m.document) {
    const dl = await downloadTgFile(env, m.document.file_id, m.document.file_size);
    if (!dl.ok) return dl;
    const fname = m.document.file_name || 'file';
    const mime = m.document.mime_type || dl.type || 'application/octet-stream';
    const res = await uploadVkDoc(env, peerId, 'doc', dl.buf, fname, mime);
    if (!res.ok && /\.mp3$/i.test(fname)) {
      return uploadVkDoc(env, peerId, 'audio_message', dl.buf, fname, 'audio/mpeg');
    }
    return res;
  }

  // 7. Аудиофайл
  if (m.audio) {
    const dl = await downloadTgFile(env, m.audio.file_id, m.audio.file_size);
    if (!dl.ok) return dl;
    const fname = m.audio.file_name || ((m.audio.title || 'audio') + '.mp3');
    const res = await uploadVkDoc(env, peerId, 'audio_message', dl.buf, fname, m.audio.mime_type || 'audio/mpeg');
    if (res.ok) return res;
    return uploadVkDoc(env, peerId, 'doc', dl.buf, fname, m.audio.mime_type || 'audio/mpeg');
  }

  // 8. Стикер из Telegram
  if (m.sticker) {
    if (!m.sticker.is_animated && !m.sticker.is_video) {
      const dl = await downloadTgFile(env, m.sticker.file_id, m.sticker.file_size);
      if (dl.ok) {
        const asDoc = await uploadVkDoc(env, peerId, 'doc', dl.buf, 'sticker.webp', 'image/webp');
        if (asDoc.ok) return asDoc;
      }
    }
    return { ok: true, attachment: null, fallbackText: m.sticker.emoji || '[Стикер]' };
  }

  return { ok: true, attachment: null };
}

async function createVkTopic(vkId, profile, env, initialSender = 'admin') {
  const fullName = [profile.first_name, profile.last_name].filter(Boolean).join(' ') || `VK ${vkId}`;
  const title = fullName.slice(0, 128);

  const vkEmoji = await ensureVkEmoji(env).catch(() => null);
  const topicReq = {
    chat_id: env.GROUP_ID,
    name: title,
    ...(vkEmoji?.ok && vkEmoji.emoji_id ? { icon_custom_emoji_id: vkEmoji.emoji_id } : {}),
  };
  let res = await tg(env, 'createForumTopic', topicReq);
  if (!res.ok && topicReq.icon_custom_emoji_id) {
    res = await tg(env, 'createForumTopic', { chat_id: env.GROUP_ID, name: title });
  }
  if (!res.ok) throw new Error('createForumTopic vk: ' + res.description);
  const topicId = res.result.message_thread_id;
  const syntheticUserId = -Math.abs(Number(vkId));

  await ensureVkCols(env);
  await env.BD.prepare(
    `INSERT INTO users (user_id, topic_id, name, first_name, last_name, vk_user_id, last_channel, last_sender)
     VALUES (?, ?, ?, ?, ?, ?, 'vk', ?)
     ON CONFLICT(user_id) DO UPDATE SET
       topic_id = excluded.topic_id,
       name = excluded.name,
       vk_user_id = excluded.vk_user_id,
       last_channel = 'vk',
       last_sender = excluded.last_sender`
  ).bind(syntheticUserId, topicId, title, profile.first_name || null, profile.last_name || null, vkId, initialSender).run();

  const vkBadge = await getVkBadge(env);
  await tg(env, 'sendMessage', {
    chat_id: env.GROUP_ID,
    message_thread_id: topicId,
    parse_mode: 'HTML',
    reply_markup: TOPIC_UNPIN_MARKUP,
    text:
      `${vkBadge} <b>ВКонтакте:</b> <a href="https://vk.com/id${vkId}">${esc(fullName)}</a>\n` +
      `VK ID: <code>${vkId}</code>\n\n` +
      `<i>Ответ из этого топика уйдёт в ВК (переключить канал: /vk или /tg).</i>\n` +
      `<i>Чтобы объединить с топиком в Telegram, выполните там:</i> <code>/linkvk ${vkId}</code>`,
  });

  return { user_id: syntheticUserId, topic_id: topicId };
}

async function handleVkEvent(body, env) {
  if (!body || body.type !== 'message_new') return;
  const msg = body.object?.message || body.object;
  if (!msg || msg.out === 1) return; // исходящие от самого сообщества пропускаем

  const vkId = Number(msg.from_id);
  if (!vkId || vkId < 0) return; // сообщения от других сообществ игнорируем

  const syntheticId = -Math.abs(vkId);
  const findUser = () =>
    env.BD.prepare(
      'SELECT user_id, topic_id, banned, last_sender FROM users WHERE vk_user_id = ? OR user_id = ? ORDER BY user_id DESC LIMIT 1'
    ).bind(vkId, syntheticId).first();

  let u;
  try {
    u = await findUser();
  } catch {
    await ensureVkCols(env);
    u = await findUser();
  }

  if (u?.banned) return;

  // Запускаем предупреждение в ВК сразу после проверки бана — параллельно с Telegram и базой
  const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments.slice(0, MAX_VK_MEDIA_ITEMS) : [];
  const blockedKind = getVkBlockedKind(rawAttachments);
  const otherAttachments = rawAttachments.filter((a) => !isVkBlockedVideo(a));
  const hasRealContent = !!(buildVkContextHtml(msg) || otherAttachments.length);
  const vkWarnPromise = (blockedKind && env.VK_TOKEN)
    ? vkApi(env, 'messages.send', {
        peer_id: Number(msg.peer_id || vkId),
        random_id: Math.floor(Math.random() * 2000000000) + 1,
        message: getVkWarningText(blockedKind),
      }).catch((e) => console.error('vk video warn error', e))
    : Promise.resolve();

  let topicId = u?.topic_id;
  let internalUserId = u?.user_id;
  let fetchedProfile = null;
  const prevSender = u?.last_sender || 'admin';
  const needHeader = !topicId || prevSender !== 'vk';
  const nextSender = hasRealContent ? 'vk' : prevSender;
  let dbUpdatePromise = Promise.resolve();

  if (!topicId) {
    fetchedProfile = await getVkUserProfile(env, vkId);
    const created = await createVkTopic(vkId, fetchedProfile, env, nextSender);
    topicId = created.topic_id;
    internalUserId = created.user_id;
  } else {
    // Фиксируем last_sender заранее, чтобы при серии сообщений подряд иконка VK была только у первого
    await env.BD.prepare(
      "UPDATE users SET vk_user_id = ?, last_channel = 'vk', last_sender = ?, last_msg_at = ? WHERE user_id = ?"
    ).bind(vkId, nextSender, now(), internalUserId).run().catch(() => {});
  }

  let res = await deliverVkToTopic(env, topicId, msg, needHeader);
  if (res.threadNotFound) {
    fetchedProfile = await getVkUserProfile(env, vkId);
    const created = await createVkTopic(vkId, fetchedProfile, env, nextSender);
    topicId = created.topic_id;
    internalUserId = created.user_id;
    res = await deliverVkToTopic(env, topicId, msg, true);
  }

  const tailTasks = [vkWarnPromise, dbUpdatePromise];
  if (res?.debugTrace) {
    tailTasks.push(saveVkAttachDebug(env, msg, null, res.debugTrace));
  }
  if (internalUserId < 0) {
    tailTasks.push(checkVkAvatar(env, internalUserId, vkId, fetchedProfile).catch((e) => console.error('vk avatar', e)));
  }
  await Promise.all(tailTasks);
}

// ---------- настройки ----------
async function getSetting(env, key) {
  const r = await env.BD.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r?.value ?? null;
}
const setSetting = (env, key, value) =>
  env.BD.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, value).run();
const delSetting = (env, key) => env.BD.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();

async function isWorkTime(env) {
  const hours = await getSetting(env, 'work_hours');
  if (!hours) return true; // рабочее время не задано -> автоответ не нужен
  const days = (await getSetting(env, 'work_days')) || '1-7';
  const [a, b] = hours.split('-').map(Number);
  const [d1, d2] = days.split('-').map(Number);
  const tz = Number(env.TZ_OFFSET ?? 3);
  const t = new Date(Date.now() + tz * 3600 * 1000);
  const h = t.getUTCHours();
  const dow = t.getUTCDay() || 7;
  if (dow < d1 || dow > d2) return false;
  return a <= b ? h >= a && h < b : h >= a || h < b;
}

// ---------- временные сообщения и уведомления в General ----------
// Временные сообщения записываются в базу: если воркер остановят до удаления, их дочистит cron или следующее уведомление
let tempReady;
const ensureTemp = (env) =>
  (tempReady ||= env.BD.prepare(
    'CREATE TABLE IF NOT EXISTS temp_msgs (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, delete_at INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id))'
  ).run().catch(() => {}));

// Удаляет временные сообщения, которые не успели удалиться сами (запас в 30 секунд, чтобы не задеть живые)
async function sweepTemp(env, limit = 5) {
  try {
    await ensureTemp(env);
    const { results } = await env.BD.prepare('SELECT chat_id, message_id FROM temp_msgs WHERE delete_at < ? LIMIT ?')
      .bind(now(), limit).all();
    for (const t of results || []) {
      const d = await tg(env, 'deleteMessage', { chat_id: t.chat_id, message_id: t.message_id });
      if (d.error_code === 429) break; // Telegram просит подождать, повторим в следующий раз
      await env.BD.prepare('DELETE FROM temp_msgs WHERE chat_id = ? AND message_id = ?').bind(t.chat_id, t.message_id).run();
    }
  } catch (e) {
    console.error('sweep error', e);
  }
}

// Отправляет временное сообщение и через несколько секунд удаляет его
async function flash(env, params, seconds = noticeSec(env)) {
  try {
    await sweepTemp(env);
    const r = await tg(env, 'sendMessage', params);
    if (!r.ok) return r;
    const chat = String(params.chat_id);
    const id = r.result.message_id;
    await env.BD.prepare('INSERT OR REPLACE INTO temp_msgs (chat_id, message_id, delete_at) VALUES (?, ?, ?)')
      .bind(chat, id, now() + Math.ceil(seconds) + 30).run().catch(() => {});
    await sleep(seconds * 1000);
    const d = await tg(env, 'deleteMessage', { chat_id: params.chat_id, message_id: id });
    if (d.ok || /not found/i.test(d.description || '')) {
      await env.BD.prepare('DELETE FROM temp_msgs WHERE chat_id = ? AND message_id = ?').bind(chat, id).run().catch(() => {});
    }
    return r;
  } catch (e) {
    console.error('flash error', e);
  }
}

// Уведомление в General, исчезает само. С groupMsgId это ответ на сообщение из топика, без него (null) просто сообщение.
// Если Telegram не принял ответ на сообщение из другого топика, шлём в General без привязки.
async function generalNotice(env, groupMsgId, text) {
  const base = { chat_id: env.GROUP_ID, text, disable_notification: true };
  const r = await flash(env, {
    ...base,
    message_thread_id: GENERAL_THREAD_ID,
    ...(groupMsgId ? { reply_parameters: { message_id: groupMsgId, allow_sending_without_reply: true } } : {}),
  });
  if (!r?.ok) await flash(env, base);
}

// Сообщение у клиента уже исчезло: для нас это тоже успех
const deleteOk = (r) => r.ok || /message to delete not found/i.test(r.description || '');
const deleteReason = (r) =>
  /can't be deleted|too old/i.test(r.description || '') ? 'сообщение старше 48 часов' : r.description || 'ошибка';

// ---------- клиент -> группа ----------
async function fromUser(m, env) {
  await ensureVkCols(env);
  const u = await env.BD.prepare(
    'SELECT topic_id, banned, last_auto_reply, last_sender FROM users WHERE user_id = ?'
  ).bind(m.from.id).first();
  if (u?.banned) return;

  // /app в личке: кнопка, открывающая мини-приложение
  if (/^\/app(@\w+)?(\s|$)/i.test(m.text || '')) {
    await tg(env, 'sendMessage', {
      chat_id: m.chat.id,
      text: 'Откройте мини-приложение:',
      reply_markup: { inline_keyboard: [[{ text: 'Открыть', web_app: { url: appUrl(env) } }]] },
    });
    return;
  }

  // Если клиент закрепил сообщение у себя в чате — сохраняем в его «Закреп»
  if (m.pinned_message) {
    await ensureCustomName(env);
    const pm = m.pinned_message;
    const txt = (pm.text || pm.caption || '').trim();
    if (txt) {
      await env.BD.prepare(
        'INSERT INTO pins (user_id, group_msg_id, text, created_at) VALUES (?, ?, ?, ?)'
      ).bind(m.from.id, pm.message_id, txt, now()).run().catch(() => {});
    }
    return;
  }

  if ((m.text || '').startsWith('/start')) {
    // Приветствие отключено. Сотрудника тихо регистрируем (топик), чтобы он мог открыть Mini App.
    if (!u?.topic_id) {
      await createTopic(m.from, env);
      await env.BD.prepare('UPDATE users SET first_name = ?, last_name = ?, username = ? WHERE user_id = ?')
        .bind(m.from.first_name || null, m.from.last_name || null, m.from.username || null, m.from.id).run().catch(() => {});
    }
    await checkAvatar(env, m.from).catch((e) => console.error('avatar', e));
    return;
  }

  let topicId = u?.topic_id;
  const prevSender = u?.last_sender || 'admin';
  const needHeader = !topicId || prevSender !== 'tg';
  if (!topicId) topicId = await createTopic(m.from, env);

  // обновляем имя/username и сразу фиксируем last_sender = 'tg', чтобы при серии сообщений подряд «Переслано от» было только у первого
  await env.BD.prepare(
    "UPDATE users SET first_name = ?, last_name = ?, username = ?, blocked_bot = 0, last_channel = 'tg', last_sender = 'tg' WHERE user_id = ?"
  ).bind(m.from.first_name || null, m.from.last_name || null, m.from.username || null, m.from.id).run().catch(() => {});

  // ответ клиента на конкретное сообщение
  let replyTo;
  if (m.reply_to_message) {
    const row = await env.BD.prepare(
      'SELECT group_msg_id AS g FROM messages WHERE user_id = ? AND user_msg_id = ?'
    ).bind(m.from.id, m.reply_to_message.message_id).first();
    replyTo = row?.g;
  }

  // Отправка в группу: первое сообщение после ответа администратора уходит через forwardMessage («Переслано от»),
  // а следующие подряд сообщения до вашего ответа — через copyMessage (без лишней плашки).
  // Ответ на конкретное сообщение всегда уходит копией с цитатой (Telegram не позволяет forwardMessage быть ответом).
  const toGroup = async (tid, useHeader) => {
    if (replyTo || !useHeader) return copy(env, m.chat.id, m.message_id, env.GROUP_ID, tid, replyTo);
    const f = await fwd(env, m.chat.id, m.message_id, env.GROUP_ID, tid);
    if (f.ok || /thread not found/i.test(f.description || '')) return f;
    console.error('forward failed, using copy', f.description);
    return copy(env, m.chat.id, m.message_id, env.GROUP_ID, tid);
  };

  let r = await toGroup(topicId, needHeader);
  if (!r.ok && /thread not found/i.test(r.description || '')) {
    topicId = await createTopic(m.from, env); // топик удалили вручную
    r = await toGroup(topicId, true);
    if (r.ok) {
      await env.BD.prepare("UPDATE users SET last_sender = 'tg' WHERE user_id = ?").bind(m.from.id).run().catch(() => {});
    }
  }
  if (!r.ok) {
    if (needHeader) {
      await env.BD.prepare('UPDATE users SET last_sender = ? WHERE user_id = ?').bind(prevSender, m.from.id).run().catch(() => {});
    }
    console.error('send to group failed', r);
    return;
  }
  await saveMap(env, m.from.id, m.message_id, r.result.message_id);
  await env.BD.prepare('UPDATE users SET last_msg_at = ? WHERE user_id = ?').bind(now(), m.from.id).run();

  // автоответ вне рабочего времени
  const text = (await getSetting(env, 'autoreply')) || env.AUTOREPLY;
  if (text && !(await isWorkTime(env)) && !(u?.last_auto_reply && now() - u.last_auto_reply < AUTOREPLY_EVERY)) {
    await tg(env, 'sendMessage', { chat_id: m.chat.id, text });
    await env.BD.prepare('UPDATE users SET last_auto_reply = ? WHERE user_id = ?').bind(now(), m.from.id).run();
  }

  await checkAvatar(env, m.from).catch((e) => console.error('avatar', e));
}

async function createTopic(u, env) {
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Без имени';
  const title = (u.username ? `${fullName} (@${u.username})` : fullName).slice(0, 128);

  const res = await tg(env, 'createForumTopic', { chat_id: env.GROUP_ID, name: title });
  if (!res.ok) throw new Error('createForumTopic: ' + res.description);
  const topicId = res.result.message_thread_id;

  await env.BD.prepare(
    `INSERT INTO users (user_id, topic_id, name, last_channel, last_sender) VALUES (?, ?, ?, 'tg', 'admin')
     ON CONFLICT(user_id) DO UPDATE SET topic_id = excluded.topic_id, name = excluded.name, last_sender = 'admin'`
  ).bind(u.id, topicId, title).run();

  await tg(env, 'sendMessage', {
    chat_id: env.GROUP_ID,
    message_thread_id: topicId,
    parse_mode: 'HTML',
    reply_markup: TOPIC_UNPIN_MARKUP,
    text:
      `👤 <a href="tg://user?id=${u.id}">${esc(fullName)}</a>\n` +
      `ID: <code>${u.id}</code>\n` +
      (u.username ? `Username: @${esc(u.username)}\n` : '') +
      `\n<i>Сообщения, начинающиеся с //, пользователю не отправляются.</i>`,
  });
  return topicId;
}

// ---------- сторонние группы -> топик форума ----------
let extGroupsReady;
function ensureExtGroups(env) {
  extGroupsReady ||= Promise.all([
    env.BD.prepare(
      'CREATE TABLE IF NOT EXISTS ext_groups (chat_id TEXT PRIMARY KEY, topic_id INTEGER NOT NULL, title TEXT, banned INTEGER DEFAULT 0, updated_at INTEGER, av_file_id TEXT, av_emoji_id TEXT, av_checked_at INTEGER, av_pending INTEGER DEFAULT 0)'
    ).run().catch(() => {}),
    env.BD.prepare('ALTER TABLE ext_groups ADD COLUMN av_file_id TEXT').run().catch(() => {}),
    env.BD.prepare('ALTER TABLE ext_groups ADD COLUMN av_emoji_id TEXT').run().catch(() => {}),
    env.BD.prepare('ALTER TABLE ext_groups ADD COLUMN av_checked_at INTEGER').run().catch(() => {}),
    env.BD.prepare('ALTER TABLE ext_groups ADD COLUMN av_pending INTEGER DEFAULT 0').run().catch(() => {}),
    env.BD.prepare('CREATE INDEX IF NOT EXISTS idx_ext_groups_topic ON ext_groups(topic_id)').run().catch(() => {}),
    env.BD.prepare(
      'CREATE TABLE IF NOT EXISTS ext_group_messages (chat_id TEXT NOT NULL, ext_msg_id INTEGER NOT NULL, group_msg_id INTEGER NOT NULL, created_at INTEGER, PRIMARY KEY (chat_id, ext_msg_id))'
    ).run().catch(() => {}),
    env.BD.prepare('CREATE INDEX IF NOT EXISTS idx_ext_gm_group_msg ON ext_group_messages(group_msg_id)').run().catch(() => {}),
  ]);
  return extGroupsReady;
}

const extGroupTitle = (chat) => ('👥 ' + (chat?.title || `Группа ${chat?.id || ''}`)).slice(0, 128);

async function saveExtGroupMap(env, chatId, extMsgId, groupMsgId) {
  await ensureExtGroups(env);
  await env.BD.prepare(
    'INSERT OR REPLACE INTO ext_group_messages (chat_id, ext_msg_id, group_msg_id, created_at) VALUES (?, ?, ?, ?)'
  ).bind(String(chatId), extMsgId, groupMsgId, now()).run();
  if (Math.random() < 0.02) {
    await env.BD.prepare('DELETE FROM ext_group_messages WHERE created_at < ?').bind(now() - 3 * 86400).run();
  }
}

async function migrateExtGroupId(env, oldChatId, newChatId) {
  await ensureExtGroups(env);
  const oldId = String(oldChatId);
  const newId = String(newChatId);
  if (!oldId || !newId || oldId === newId) return;
  const existingNew = await env.BD.prepare('SELECT topic_id FROM ext_groups WHERE chat_id = ?').bind(newId).first();
  if (!existingNew) {
    await env.BD.prepare('UPDATE ext_groups SET chat_id = ?, updated_at = ? WHERE chat_id = ?')
      .bind(newId, now(), oldId).run().catch(() => {});
  }
  await env.BD.prepare('UPDATE OR IGNORE ext_group_messages SET chat_id = ? WHERE chat_id = ?')
    .bind(newId, oldId).run().catch(() => {});
  await env.BD.prepare('UPDATE avatar_log SET ext_chat_id = ? WHERE ext_chat_id = ?')
    .bind(newId, oldId).run().catch(() => {});
}

async function createExtGroupTopic(chat, env) {
  await ensureExtGroups(env);
  const title = extGroupTitle(chat);
  const res = await tg(env, 'createForumTopic', { chat_id: env.GROUP_ID, name: title });
  if (!res.ok) throw new Error('createForumTopic ext_group: ' + res.description);
  const topicId = res.result.message_thread_id;

  await env.BD.prepare(
    `INSERT INTO ext_groups (chat_id, topic_id, title, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET topic_id = excluded.topic_id, title = excluded.title, updated_at = excluded.updated_at`
  ).bind(String(chat.id), topicId, chat.title || null, now()).run();

  await tg(env, 'sendMessage', {
    chat_id: env.GROUP_ID,
    message_thread_id: topicId,
    parse_mode: 'HTML',
    reply_markup: TOPIC_UNPIN_MARKUP,
    text:
      `👥 <b>Группа:</b> ${esc(chat.title || 'Без названия')}\n` +
      `Chat ID: <code>${esc(String(chat.id))}</code>\n` +
      (chat.username ? `Username: @${esc(chat.username)}\n` : '') +
      `\n<i>Все сообщения из этой группы пересылаются сюда. Ваши ответы из этого топика уходят в группу от имени бота. Сообщения с // в группу не отправляются.</i>`,
  });
  return topicId;
}

async function ensureExtGroupTopic(chat, env) {
  await ensureExtGroups(env);
  const chatId = String(chat.id);
  const row = await env.BD.prepare('SELECT topic_id, title, banned FROM ext_groups WHERE chat_id = ?').bind(chatId).first();
  if (row?.topic_id) {
    if (chat.title && chat.title !== row.title) {
      await env.BD.prepare('UPDATE ext_groups SET title = ?, updated_at = ? WHERE chat_id = ?')
        .bind(chat.title, now(), chatId).run().catch(() => {});
      await tg(env, 'editForumTopic', { chat_id: env.GROUP_ID, message_thread_id: row.topic_id, name: extGroupTitle(chat) }).catch(() => {});
    }
    return { topicId: row.topic_id, banned: !!row.banned, created: false };
  }
  const topicId = await createExtGroupTopic(chat, env);
  return { topicId, banned: false, created: true };
}

async function fromExtGroup(m, env) {
  const botId = Number(env.BOT_TOKEN.split(':')[0]);
  if (m.from?.id === botId) return;

  if (m.migrate_to_chat_id) {
    await migrateExtGroupId(env, m.chat.id, m.migrate_to_chat_id);
    return;
  }
  if (m.migrate_from_chat_id) {
    await migrateExtGroupId(env, m.migrate_from_chat_id, m.chat.id);
    return;
  }

  // При смене названия группы обновляем название топика
  if (m.new_chat_title) {
    await ensureExtGroups(env);
    const row = await env.BD.prepare('SELECT topic_id FROM ext_groups WHERE chat_id = ?').bind(String(m.chat.id)).first();
    if (row?.topic_id) {
      await env.BD.prepare('UPDATE ext_groups SET title = ?, updated_at = ? WHERE chat_id = ?')
        .bind(m.new_chat_title, now(), String(m.chat.id)).run().catch(() => {});
      await tg(env, 'editForumTopic', {
        chat_id: env.GROUP_ID,
        message_thread_id: row.topic_id,
        name: extGroupTitle({ id: m.chat.id, title: m.new_chat_title }),
      }).catch(() => {});
    }
    return;
  }

  // Служебные события группы не пересылаем как сообщения
  if (
    m.new_chat_members || m.left_chat_member || m.new_chat_photo || m.delete_chat_photo ||
    m.group_chat_created || m.supergroup_chat_created || m.pinned_message ||
    m.forum_topic_created || m.forum_topic_edited || m.forum_topic_closed ||
    m.forum_topic_reopened || m.general_forum_topic_hidden || m.general_forum_topic_unhidden
  ) {
    if (Array.isArray(m.new_chat_members) && m.new_chat_members.some((u) => u.id === botId)) {
      await ensureExtGroupTopic(m.chat, env).catch((e) => console.error('ext group topic', e));
      await checkExtGroupAvatar(env, m.chat, true).catch((e) => console.error('ext group avatar', e));
    } else if (m.new_chat_photo || m.delete_chat_photo) {
      await checkExtGroupAvatar(env, m.chat, true).catch((e) => console.error('ext group avatar', e));
    }
    return;
  }

  const info = await ensureExtGroupTopic(m.chat, env);
  if (info.banned) return;
  let topicId = info.topicId;
  const chatId = String(m.chat.id);

  let replyTo;
  if (m.reply_to_message) {
    const mp = await env.BD.prepare(
      'SELECT group_msg_id AS g FROM ext_group_messages WHERE chat_id = ? AND ext_msg_id = ?'
    ).bind(chatId, m.reply_to_message.message_id).first();
    replyTo = mp?.g;
  }

  // В сторонней группе разные участники: обычные сообщения пересылаем через forwardMessage (видно автора),
  // а ответы на конкретное сообщение — через copyMessage с цитатой (Telegram не разрешает reply для forwardMessage).
  const toTopic = async (tid) => {
    if (replyTo) return copy(env, m.chat.id, m.message_id, env.GROUP_ID, tid, replyTo);
    const f = await fwd(env, m.chat.id, m.message_id, env.GROUP_ID, tid);
    if (f.ok || /thread not found/i.test(f.description || '')) return f;
    console.error('ext group forward failed, using copy', f.description);
    return copy(env, m.chat.id, m.message_id, env.GROUP_ID, tid);
  };

  let r = await toTopic(topicId);
  if (!r.ok && /thread not found/i.test(r.description || '')) {
    topicId = await createExtGroupTopic(m.chat, env);
    r = await toTopic(topicId);
  }
  if (!r.ok) {
    console.error('ext group to topic failed', r);
    return;
  }
  await saveExtGroupMap(env, chatId, m.message_id, r.result.message_id);
  await env.BD.prepare('UPDATE ext_groups SET updated_at = ? WHERE chat_id = ?').bind(now(), chatId).run().catch(() => {});
  await checkExtGroupAvatar(env, m.chat).catch((e) => console.error('ext group avatar', e));
}

// ---------- группа -> клиент ----------
// ВАЖНО: здесь только copyMessage (через copy). Если заменить на forwardMessage, клиент увидит ваш настоящий аккаунт.
async function fromGroup(m, env) {
  if (m.from?.is_bot && !m.sender_chat) return;
  if (
    m.forum_topic_created || m.forum_topic_edited || m.forum_topic_closed ||
    m.forum_topic_reopened || m.general_forum_topic_hidden || m.general_forum_topic_unhidden
  ) return;

  const noticeTid = m.message_thread_id && m.message_thread_id !== GENERAL_THREAD_ID ? m.message_thread_id : null;
  const clearNoticesP = noticeTid ? clearTopicNotices(env, noticeTid) : Promise.resolve();
  try {
    return await fromGroupInner(m, env);
  } finally {
    await clearNoticesP;
  }
}

async function fromGroupInner(m, env) {

  await ensureVkCols(env);

  // Если в топике клиента закрепили сообщение — добавляем его в раздел «Закреп» для этого юзера
  if (m.pinned_message) {
    const tid = m.message_thread_id;
    if (!tid || tid === GENERAL_THREAD_ID) return;
    const row = await env.BD.prepare('SELECT user_id FROM users WHERE topic_id = ?').bind(tid).first();
    if (!row) return;
    await ensureCustomName(env);
    const pm = m.pinned_message;
    const txt = (pm.text || pm.caption || '').trim();
    if (txt && !txt.startsWith('//')) {
      await env.BD.prepare(
        'INSERT INTO pins (user_id, group_msg_id, text, created_at) VALUES (?, ?, ?, ?)'
      ).bind(row.user_id, pm.message_id, txt, now()).run().catch(() => {});
      const mp = await env.BD.prepare(
        'SELECT user_msg_id AS u FROM messages WHERE user_id = ? AND group_msg_id = ?'
      ).bind(row.user_id, pm.message_id).first();
      if (mp?.u && row.user_id > 0) {
        await tg(env, 'pinChatMessage', { chat_id: row.user_id, message_id: mp.u }).catch(() => {});
      }
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '📌 Добавлено в раздел «Закреп» у друга.',
        disable_notification: true,
      });
    }
    return;
  }

  const text = m.text || '';
  const cmd = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  if (cmd && (await onCommand(m, env, cmd[1].toLowerCase(), (cmd[2] || '').trim()))) return;

  const tid = m.message_thread_id;
  if (!tid || tid === GENERAL_THREAD_ID) return;
  if ((m.text || m.caption || '').startsWith('//')) return; // заметка для команды

  const row = await env.BD.prepare(
    'SELECT user_id, vk_user_id, last_channel FROM users WHERE topic_id = ?'
  ).bind(tid).first();
  if (!row) {
    await ensureExtGroups(env);
    const ext = await env.BD.prepare('SELECT chat_id FROM ext_groups WHERE topic_id = ?').bind(tid).first();
    if (!ext) return;

    let replyTo;
    if (m.reply_to_message) {
      const mp = await env.BD.prepare(
        'SELECT ext_msg_id AS e FROM ext_group_messages WHERE chat_id = ? AND group_msg_id = ?'
      ).bind(ext.chat_id, m.reply_to_message.message_id).first();
      replyTo = mp?.e;
    }

    const r = await copy(env, m.chat.id, m.message_id, ext.chat_id, undefined, replyTo);
    if (r.ok) {
      await saveExtGroupMap(env, ext.chat_id, r.result.message_id, m.message_id);
      await env.BD.prepare('UPDATE ext_groups SET updated_at = ? WHERE chat_id = ?').bind(now(), ext.chat_id).run().catch(() => {});
    } else {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ Не доставлено в группу: ' + (r.description || 'ошибка'),
      });
    }
    return;
  }

  // Принудительный выбор канала через /vk или /tg (в тексте или в подписи к медиа)
  const rawTextOrCap = m.text || m.caption || '';
  const hasMedia = !!(m.photo || m.voice || m.video_note || m.video || m.document || m.animation || m.audio || m.sticker);

  let channel = row.last_channel || (row.user_id < 0 ? 'vk' : 'tg');
  let customText = null;

  const forceVk = /^\/vk(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(rawTextOrCap);
  const forceTg = /^\/tg(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(rawTextOrCap);

  if (forceVk) {
    const vkTarget = Number(row.vk_user_id) || (row.user_id < 0 ? Math.abs(row.user_id) : null);
    if (!vkTarget) {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ К этому топику не привязан VK ID. Используйте /linkvk <id>.',
      });
      return;
    }
    const rest = (forceVk[1] || '').trim();
    if (!rest && !hasMedia) {
      await env.BD.prepare("UPDATE users SET last_channel = 'vk' WHERE user_id = ?").bind(row.user_id).run().catch(() => {});
      const vkBadge = await getVkBadge(env);
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: `${vkBadge} Канал переключён на <b>ВК</b>. Следующие сообщения (и медиа) уйдут в ВКонтакте.`,
        parse_mode: 'HTML',
        disable_notification: true,
      });
      return;
    }
    channel = 'vk';
    customText = rest;
  } else if (forceTg) {
    if (row.user_id < 0) {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ У этого контакта нет привязанного Telegram-аккаунта (только ВК).',
      });
      return;
    }
    const rest = (forceTg[1] || '').trim();
    if (!rest && !hasMedia) {
      await env.BD.prepare("UPDATE users SET last_channel = 'tg' WHERE user_id = ?").bind(row.user_id).run().catch(() => {});
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '✈️ Канал переключён на <b>Telegram</b>.',
        parse_mode: 'HTML',
        disable_notification: true,
      });
      return;
    }
    channel = 'tg';
    customText = rest;
  }

  // Отправка в ВКонтакте (текст + фото, голосовые, кружки, видео, файлы, гифки, стикеры)
  if (channel === 'vk') {
    const vkTarget = Number(row.vk_user_id) || (row.user_id < 0 ? Math.abs(row.user_id) : null);
    if (!vkTarget) {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ К этому топику не привязан VK ID. Используйте /linkvk <id> или переключитесь на /tg.',
      });
      return;
    }

    let outText = (customText !== null ? customText : rawTextOrCap).trim();
    let attachment = null;

    if (hasMedia) {
      const up = await uploadTgMediaToVk(env, m, vkTarget);
      if (!up.ok) {
        await tg(env, 'sendMessage', {
          chat_id: m.chat.id,
          message_thread_id: tid,
          text: '⚠️ Медиа в ВК не отправлено: ' + (up.error || 'ошибка загрузки'),
        });
        return;
      }
      attachment = up.attachment || null;
      if (!outText && up.fallbackText) outText = up.fallbackText;
    }

    if (!outText && !attachment) {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ Этот тип сообщения пока не поддерживается для отправки в ВК.',
      });
      return;
    }

    const randomId = Math.floor(Math.random() * 2000000000) + 1;
    const sendParams = {
      peer_id: vkTarget,
      random_id: randomId,
      ...(outText ? { message: outText } : {}),
      ...(attachment ? { attachment } : {}),
    };
    const vr = await vkApi(env, 'messages.send', sendParams);
    if (vr?.response) {
      await env.BD.prepare("UPDATE users SET last_channel = 'vk', last_sender = 'admin' WHERE user_id = ?").bind(row.user_id).run().catch(() => {});
    } else {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ ВК не доставлено: ' + vkPermHint(vr?.error),
      });
    }
    return;
  }

  // Отправка в Telegram
  if (row.user_id < 0) {
    await tg(env, 'sendMessage', {
      chat_id: m.chat.id,
      message_thread_id: tid,
      text: '⚠️ У этого контакта пока нет привязанного Telegram-аккаунта (только ВК).',
    });
    return;
  }

  if (customText !== null && !hasMedia) {
    const r = await tg(env, 'sendMessage', { chat_id: row.user_id, text: customText });
    if (r.ok) {
      await saveMap(env, row.user_id, r.result.message_id, m.message_id);
      await env.BD.prepare("UPDATE users SET last_channel = 'tg', last_sender = 'admin' WHERE user_id = ?").bind(row.user_id).run().catch(() => {});
    } else {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: tid,
        text: '⚠️ Не доставлено: ' + (r.description || 'ошибка'),
      });
    }
    return;
  }

  let replyTo;
  if (m.reply_to_message) {
    const mp = await env.BD.prepare(
      'SELECT user_msg_id AS u FROM messages WHERE user_id = ? AND group_msg_id = ?'
    ).bind(row.user_id, m.reply_to_message.message_id).first();
    replyTo = mp?.u;
  }

  const r = await copy(env, m.chat.id, m.message_id, row.user_id, undefined, replyTo, customText !== null ? customText : undefined);
  if (r.ok) {
    await saveMap(env, row.user_id, r.result.message_id, m.message_id);
    await env.BD.prepare("UPDATE users SET last_channel = 'tg', last_sender = 'admin' WHERE user_id = ?").bind(row.user_id).run().catch(() => {});
  } else {
    if (/blocked by the user|user is deactivated/i.test(r.description || '')) {
      await env.BD.prepare('UPDATE users SET blocked_bot = 1 WHERE user_id = ?').bind(row.user_id).run().catch(() => {});
    }
    await tg(env, 'sendMessage', {
      chat_id: m.chat.id,
      message_thread_id: tid,
      text: '⚠️ Не доставлено: ' + (r.description || 'ошибка'),
    });
  }
}

// ---------- правки сообщений ----------
async function onEdit(m, env) {
  if (m.chat.type === 'private') {
    const row = await env.BD.prepare(
      `SELECT x.group_msg_id, u.topic_id, u.banned FROM messages x
       JOIN users u ON u.user_id = x.user_id
       WHERE x.user_id = ? AND x.user_msg_id = ?`
    ).bind(m.from.id, m.message_id).first();
    if (!row || row.banned) return;
    const r = await mirrorEdit(env, m, env.GROUP_ID, row.group_msg_id);
    if (r.ok) {
      await tg(env, 'sendMessage', {
        chat_id: env.GROUP_ID,
        message_thread_id: row.topic_id,
        reply_parameters: { message_id: row.group_msg_id, allow_sending_without_reply: true },
        text: '✏️ Клиент изменил это сообщение',
        disable_notification: true,
      });
    } else if (!/not modified/i.test(r.description || '')) {
      // Пересланные сообщения Telegram может не дать править: присылаем новую версию отдельным сообщением
      await tg(env, 'sendMessage', {
        chat_id: env.GROUP_ID,
        message_thread_id: row.topic_id,
        reply_parameters: { message_id: row.group_msg_id, allow_sending_without_reply: true },
        text: '✏️ Клиент изменил сообщение, новая версия ниже:',
        disable_notification: true,
      });
      await copy(env, m.chat.id, m.message_id, env.GROUP_ID, row.topic_id);
    }
    return;
  }

  if (String(m.chat.id) === String(env.GROUP_ID)) {
    if (m.from?.is_bot && !m.sender_chat) return;
    const row = await env.BD.prepare(
      'SELECT user_id, user_msg_id FROM messages WHERE group_msg_id = ?'
    ).bind(m.message_id).first();
    if (!row) {
      await ensureExtGroups(env);
      const extRow = await env.BD.prepare(
        'SELECT chat_id, ext_msg_id FROM ext_group_messages WHERE group_msg_id = ?'
      ).bind(m.message_id).first();
      if (extRow) {
        const er = await mirrorEdit(env, m, extRow.chat_id, extRow.ext_msg_id);
        if (!er.ok && !/not modified/i.test(er.description || '') && m.message_thread_id) {
          await tg(env, 'sendMessage', {
            chat_id: m.chat.id,
            message_thread_id: m.message_thread_id,
            text: '⚠️ Правку не удалось передать в группу: ' + (er.description || 'ошибка'),
          });
        }
        return;
      }
      // Связи с сообщением у клиента нет (старше 3 суток или не доставлялось): предупреждаем в General на несколько секунд.
      // Заметки «//», General и чужие топики не трогаем: их клиенту и не отправляли.
      const tid = m.message_thread_id;
      if (!tid || tid === GENERAL_THREAD_ID || (m.text || m.caption || '').startsWith('//')) return;
      const topic = await env.BD.prepare('SELECT user_id FROM users WHERE topic_id = ?').bind(tid).first();
      const extTopic = topic ? null : await env.BD.prepare('SELECT chat_id FROM ext_groups WHERE topic_id = ?').bind(tid).first();
      if (topic || extTopic) {
        await generalNotice(
          env,
          m.message_id,
          '⚠️ Правка не передана: сообщение не связано с перепиской (возможно, старше 3 суток)'
        );
      }
      return;
    }
    const r = await mirrorEdit(env, m, row.user_id, row.user_msg_id);
    if (!r.ok && !/not modified/i.test(r.description || '') && m.message_thread_id) {
      await tg(env, 'sendMessage', {
        chat_id: m.chat.id,
        message_thread_id: m.message_thread_id,
        text: '⚠️ Правку не удалось передать клиенту: ' + (r.description || 'ошибка'),
      });
    }
    return;
  }

  if (m.chat.type === 'group' || m.chat.type === 'supergroup') {
    await ensureExtGroups(env);
    const row = await env.BD.prepare(
      `SELECT x.group_msg_id, g.topic_id, g.banned FROM ext_group_messages x
       JOIN ext_groups g ON g.chat_id = x.chat_id
       WHERE x.chat_id = ? AND x.ext_msg_id = ?`
    ).bind(String(m.chat.id), m.message_id).first();
    if (!row || row.banned) return;
    const r = await mirrorEdit(env, m, env.GROUP_ID, row.group_msg_id);
    if (r.ok) {
      await tg(env, 'sendMessage', {
        chat_id: env.GROUP_ID,
        message_thread_id: row.topic_id,
        reply_parameters: { message_id: row.group_msg_id, allow_sending_without_reply: true },
        text: '✏️ Сообщение в группе изменено',
        disable_notification: true,
      });
    } else if (!/not modified/i.test(r.description || '')) {
      await tg(env, 'sendMessage', {
        chat_id: env.GROUP_ID,
        message_thread_id: row.topic_id,
        reply_parameters: { message_id: row.group_msg_id, allow_sending_without_reply: true },
        text: '✏️ Сообщение в группе изменено, новая версия ниже:',
        disable_notification: true,
      });
      await copy(env, m.chat.id, m.message_id, env.GROUP_ID, row.topic_id);
    }
  }
}

function inputMedia(m) {
  const cap = { caption: m.caption, caption_entities: m.caption_entities };
  if (m.photo) return { type: 'photo', media: m.photo[m.photo.length - 1].file_id, ...cap };
  if (m.video) return { type: 'video', media: m.video.file_id, ...cap };
  if (m.animation) return { type: 'animation', media: m.animation.file_id, ...cap };
  if (m.audio) return { type: 'audio', media: m.audio.file_id, ...cap };
  if (m.document) return { type: 'document', media: m.document.file_id, ...cap };
  return null;
}

async function mirrorEdit(env, m, chat_id, message_id) {
  if (m.text !== undefined) {
    return tg(env, 'editMessageText', { chat_id, message_id, text: m.text, entities: m.entities });
  }
  const media = inputMedia(m);
  if (media) {
    const r = await tg(env, 'editMessageMedia', { chat_id, message_id, media });
    if (r.ok || /not modified/i.test(r.description || '')) return r;
  }
  return tg(env, 'editMessageCaption', {
    chat_id,
    message_id,
    caption: m.caption || '',
    caption_entities: m.caption_entities,
    show_caption_above_media: m.show_caption_above_media,
  });
}

// ---------- команды (только админы группы) ----------
async function isAdminId(env, userId) {
  const r = await tg(env, 'getChatMember', { chat_id: env.GROUP_ID, user_id: userId });
  return r.ok && ['creator', 'administrator'].includes(r.result.status);
}

async function onCommand(m, env, cmd, arg) {
  const known = ['ban', 'unban', 'app', 'del', 'delete', 'linkvk'];
  if (!known.includes(cmd)) return false; // неизвестная команда (/vk, /tg и др.) обрабатывается дальше

  const isGeneral = !m.message_thread_id || m.message_thread_id === GENERAL_THREAD_ID;

  // В топике ответ остаётся. В General ничего не копится: команда убирается сразу, ответ через несколько секунд
  const say = async (text, extra = {}, long = false) => {
    const params = { chat_id: m.chat.id, message_thread_id: m.message_thread_id, text, parse_mode: 'HTML', ...extra };
    if (!isGeneral) return tg(env, 'sendMessage', params);
    await tg(env, 'deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }).catch(() => {});
    return flash(env, params, noticeSec(env, long));
  };

  // /app в группе: кнопка-ссылка (inline web_app работает только в личке; ссылка на Mini App из BotFather /newapp, short name в APP_SHORT, по умолчанию groouppi)
  if (cmd === 'app') {
    const uname = await botUsername(env);
    await say('Мини-приложение:', {
      reply_markup: { inline_keyboard: [[{ text: 'Открыть', url: `https://t.me/${uname}/${env.APP_SHORT || 'groouppi'}?mode=compact` }]] },
    }, true);
    return true;
  }

  const admin =
    (m.sender_chat && String(m.sender_chat.id) === String(env.GROUP_ID)) ||
    (await isAdminId(env, m.from.id));
  if (!admin) {
    await say('Команды доступны только администраторам группы.');
    return true;
  }

  if (cmd === 'linkvk') {
    if (isGeneral) {
      await say('Выполните команду <code>/linkvk 123456789</code> внутри топика клиента.');
      return true;
    }
    const vkId = Number(String(arg).replace(/\D+/g, ''));
    if (!vkId) {
      await say('Укажите числовой VK ID: <code>/linkvk 123456789</code>');
      return true;
    }
    await ensureVkCols(env);
    const current = await env.BD.prepare('SELECT user_id FROM users WHERE topic_id = ?').bind(m.message_thread_id).first();
    if (!current) {
      await say('Топик клиента не найден в базе.');
      return true;
    }
    const syntheticId = -Math.abs(vkId);
    if (current.user_id !== syntheticId) {
      await env.BD.prepare('DELETE FROM users WHERE user_id = ?').bind(syntheticId).run().catch(() => {});
      await env.BD.prepare('DELETE FROM avatars WHERE user_id = ?').bind(syntheticId).run().catch(() => {});
    }
    await env.BD.prepare('UPDATE users SET vk_user_id = ? WHERE user_id = ?').bind(vkId, current.user_id).run();
    await say(`🔗 VK ID <code>${vkId}</code> успешно привязан к этому топику. Сообщения из ВК и ТГ теперь объединены здесь.`);
    return true;
  }

  if (cmd === 'del' || cmd === 'delete') {
    await onDelete(m, env);
    return true;
  }

  if (cmd === 'ban' || cmd === 'unban') {
    const val = cmd === 'ban' ? 1 : 0;
    let uid = Number(arg) || null;
    if (!uid && m.message_thread_id && m.message_thread_id !== GENERAL_THREAD_ID) {
      const r = await env.BD.prepare('SELECT user_id FROM users WHERE topic_id = ?').bind(m.message_thread_id).first();
      uid = r?.user_id;
      if (!uid) {
        await ensureExtGroups(env);
        const ext = await env.BD.prepare('SELECT chat_id FROM ext_groups WHERE topic_id = ?').bind(m.message_thread_id).first();
        if (ext) {
          await env.BD.prepare('UPDATE ext_groups SET banned = ? WHERE chat_id = ?').bind(val, ext.chat_id).run();
          await say(val ? '🚫 Группа заглушена: её сообщения больше не пересылаются.' : '✅ Пересылка из группы снова включена.');
          return true;
        }
      }
    }
    if (!uid) {
      await say('Выполните команду в топике клиента/группы или укажите ID: /ban 123456789');
      return true;
    }
    const res = await env.BD.prepare('UPDATE users SET banned = ? WHERE user_id = ?').bind(val, uid).run();
    if (!res.meta.changes) await say('Клиент с таким ID не найден в базе.');
    else await say(val ? '🚫 Клиент заблокирован: его сообщения больше не пересылаются.' : '✅ Клиент разблокирован.');
    return true;
  }

  return false;
}

// ---------- удаление сообщений (/del) ----------
async function onDelete(m, env) {
  const tid = m.message_thread_id;
  const target = m.reply_to_message;
  const dropCommand = () =>
    tg(env, 'deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }).catch(() => {});

  const user =
    tid && tid !== GENERAL_THREAD_ID
      ? await env.BD.prepare('SELECT user_id FROM users WHERE topic_id = ?').bind(tid).first()
      : null;
  let ext = null;
  if (!user && tid && tid !== GENERAL_THREAD_ID) {
    await ensureExtGroups(env);
    ext = await env.BD.prepare('SELECT chat_id FROM ext_groups WHERE topic_id = ?').bind(tid).first();
  }

  // без ответа на конкретное сообщение reply_to_message в топике указывает на его заголовок
  if ((!user && !ext) || !target || target.forum_topic_created || target.message_id === tid) {
    await dropCommand();
    await flash(env, {
      chat_id: m.chat.id,
      ...(tid ? { message_thread_id: tid } : {}),
      text: 'Ответьте командой /del на сообщение в топике, которое нужно удалить.',
      disable_notification: true,
    });
    return;
  }
  await dropCommand();

  let remoteChatId, remoteMsgId;
  if (user) {
    const row = await env.BD.prepare(
      'SELECT user_msg_id AS u FROM messages WHERE user_id = ? AND group_msg_id = ?'
    ).bind(user.user_id, target.message_id).first();
    if (!row) {
      await generalNotice(env, target.message_id, '⚠️ Не удалено: сообщение старше 48 часов или не относится к переписке с клиентом');
      return;
    }
    remoteChatId = user.user_id;
    remoteMsgId = row.u;
  } else {
    const row = await env.BD.prepare(
      'SELECT ext_msg_id AS e FROM ext_group_messages WHERE chat_id = ? AND group_msg_id = ?'
    ).bind(ext.chat_id, target.message_id).first();
    if (!row) {
      await generalNotice(env, target.message_id, '⚠️ Не удалено: сообщение старше 48 часов или не относится к переписке с группой');
      return;
    }
    remoteChatId = ext.chat_id;
    remoteMsgId = row.e;
  }

  const del = await tg(env, 'deleteMessage', { chat_id: remoteChatId, message_id: remoteMsgId });
  if (!deleteOk(del)) {
    await generalNotice(env, target.message_id, '⚠️ Не удалено: ' + deleteReason(del));
    return;
  }
  if (user) {
    await env.BD.prepare('DELETE FROM messages WHERE user_id = ? AND group_msg_id = ?')
      .bind(user.user_id, target.message_id).run().catch(() => {});
  } else {
    await env.BD.prepare('DELETE FROM ext_group_messages WHERE chat_id = ? AND group_msg_id = ?')
      .bind(ext.chat_id, target.message_id).run().catch(() => {});
  }

  const fromClient = target.from?.is_bot && !target.sender_chat;
  if (!fromClient) {
    // своё сообщение: у клиента удалено, убираем и у себя в топике
    const d = await tg(env, 'deleteMessage', { chat_id: m.chat.id, message_id: target.message_id });
    if (!deleteOk(d)) {
      await generalNotice(env, target.message_id, '⚠️ У клиента удалено, а в топике не получилось: ' + (d.description || 'ошибка'));
    }
    return;
  }

  // сообщение клиента: в топике остаётся пометка вместо содержимого
  const text = '🗑 Сообщение удалено';
  const e = await tg(env, 'editMessageText', { chat_id: m.chat.id, message_id: target.message_id, text });
  if (e.ok || /not modified/i.test(e.description || '')) return;
  // пересланное или медиа-сообщение текстом не заменить: удаляем его из топика, а «Сообщение удалено» на несколько секунд показываем в General
  const d = await tg(env, 'deleteMessage', { chat_id: m.chat.id, message_id: target.message_id });
  if (!deleteOk(d)) {
    await generalNotice(env, target.message_id, '⚠️ У клиента удалено, а в топике не получилось: ' + (d.description || 'ошибка'));
    return;
  }
  await generalNotice(env, null, text);
}

async function onCallback(q, env) {
  const [act, idStr] = (q.data || '').split(':');
  if (String(q.message?.chat?.id) !== String(env.GROUP_ID)) return;

  if (act === 'topic_unpin') {
    const admin = isAdminUser(env, q.from.id) || (await isAdminId(env, q.from.id));
    if (!admin) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Только для админов', show_alert: true });
      return;
    }
    const chatId = q.message.chat.id;
    const msgId = q.message.message_id;
    const tid = q.message.message_thread_id;
    const [unpinCard, unpinHeader] = await Promise.all([
      tg(env, 'unpinChatMessage', { chat_id: chatId, message_id: msgId }).catch(() => ({ ok: false })),
      tid && tid !== GENERAL_THREAD_ID && tid !== msgId
        ? tg(env, 'unpinChatMessage', { chat_id: chatId, message_id: tid }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
    ]);
    const ok = !!(unpinCard?.ok || unpinHeader?.ok);
    const noRights = /not enough rights|can't unpin/i.test((unpinCard?.description || '') + ' ' + (unpinHeader?.description || ''));
    if (noRights) {
      await tg(env, 'answerCallbackQuery', {
        callback_query_id: q.id,
        text: 'У бота нет прав на открепление сообщений в группе',
        show_alert: true,
      });
      return;
    }
    await Promise.all([
      tg(env, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: msgId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {}),
      tg(env, 'answerCallbackQuery', {
        callback_query_id: q.id,
        text: ok ? 'Откреплено' : 'Сообщение уже не закреплено',
      }).catch(() => {}),
    ]);
    return;
  }

  if (act === 'vk_dismiss') {
    const admin = isAdminUser(env, q.from.id) || (await isAdminId(env, q.from.id));
    if (!admin) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Только для админов', show_alert: true });
      return;
    }
    const msgId = q.message.message_id;
    const tid = q.message.message_thread_id;
    const [del] = await Promise.all([
      tg(env, 'deleteMessage', { chat_id: q.message.chat.id, message_id: msgId }).catch(() => ({ ok: false })),
      tid ? removeTopicNoticeId(env, tid, msgId) : Promise.resolve(),
      tg(env, 'answerCallbackQuery', { callback_query_id: q.id }).catch(() => {}),
    ]);
    if (!del?.ok && !/not found/i.test(del?.description || '')) {
      await tg(env, 'editMessageReplyMarkup', {
        chat_id: q.message.chat.id,
        message_id: msgId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
    }
    return;
  }

  if (act !== 'bc_go' && act !== 'bc_no') return;

  if (!(await isAdminId(env, q.from.id))) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Только для админов', show_alert: true });
    return;
  }
  const b = await env.BD.prepare("SELECT id FROM broadcasts WHERE id = ? AND status = 'pending'")
    .bind(Number(idStr)).first();
  if (!b) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Уже обработано' });
    return;
  }
  const status = act === 'bc_go' ? 'running' : 'cancelled';
  await env.BD.prepare('UPDATE broadcasts SET status = ? WHERE id = ?').bind(status, b.id).run();
  await tg(env, 'answerCallbackQuery', { callback_query_id: q.id });
  await tg(env, 'editMessageText', {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text:
      act === 'bc_go'
        ? `🚀 Рассылка запущена. Отправка идёт порциями (около ${BATCH} сообщений в минуту), по завершении напишу итог здесь.`
        : 'Рассылка отменена.',
  });
}

// ---------- рассылка (вызывается по cron раз в минуту) ----------
async function tickBroadcast(env) {
  const b = await env.BD.prepare("SELECT * FROM broadcasts WHERE status = 'running' ORDER BY id LIMIT 1").first();
  if (!b) return;
  const { results } = await env.BD.prepare(
    'SELECT user_id FROM users WHERE banned = 0 AND user_id > ? ORDER BY user_id LIMIT ?'
  ).bind(b.cursor, BATCH).all();

  let sent = 0, failed = 0, cursor = b.cursor, stopped = false;
  for (const u of results) {
    const r = await copy(env, b.from_chat, b.msg_id, u.user_id);
    if (r.ok) sent++;
    else if (r.error_code === 429) { stopped = true; break; } // Telegram просит подождать
    else failed++;
    cursor = u.user_id;
  }
  const done = !stopped && results.length < BATCH;
  await env.BD.prepare(
    'UPDATE broadcasts SET cursor = ?, sent = sent + ?, failed = failed + ?, status = ? WHERE id = ?'
  ).bind(cursor, sent, failed, done ? 'done' : 'running', b.id).run();

  if (done) {
    await tg(env, 'sendMessage', {
      chat_id: b.notify_chat,
      text: `📣 Рассылка завершена. Доставлено: ${b.sent + sent}, не доставлено: ${b.failed + failed} (клиент заблокировал бота или удалил аккаунт).`,
    });
  }
}

// ---------- вспомогательное ----------
// copyMessage: без пометки об отправителе. Используется для всего, что уходит клиентам (анонимность владельца).
function copy(env, fromChat, msgId, toChat, threadId, replyTo, captionOverride) {
  const body = { chat_id: toChat, from_chat_id: fromChat, message_id: msgId };
  if (threadId) body.message_thread_id = threadId;
  if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  if (captionOverride !== undefined) body.caption = captionOverride;
  return tg(env, 'copyMessage', body);
}

// forwardMessage: с плашкой «Переслано от». Используется ТОЛЬКО для клиент -> группа.
function fwd(env, fromChat, msgId, toChat, threadId) {
  const body = { chat_id: toChat, from_chat_id: fromChat, message_id: msgId };
  if (threadId) body.message_thread_id = threadId;
  return tg(env, 'forwardMessage', body);
}

async function saveMap(env, userId, userMsgId, groupMsgId) {
  await env.BD.prepare(
    'INSERT OR REPLACE INTO messages (user_id, user_msg_id, group_msg_id, created_at) VALUES (?, ?, ?, ?)'
  ).bind(userId, userMsgId, groupMsgId, now()).run();
  if (Math.random() < 0.02) {
    // правки в Telegram возможны около 2 суток, храним 3
    await env.BD.prepare('DELETE FROM messages WHERE created_at < ?').bind(now() - 3 * 86400).run();
  }
}

// =====================  MINI APP: API  =====================

// Блокировка бота в личке + добавление/удаление бота в сторонних группах
async function onMyChatMember(ev, env) {
  const status = ev.new_chat_member?.status;
  if (ev.chat.type === 'private') {
    if (status !== 'kicked' && status !== 'member') return;
    await env.BD.prepare('UPDATE users SET blocked_bot = ? WHERE user_id = ?')
      .bind(status === 'kicked' ? 1 : 0, ev.chat.id).run();
    return;
  }

  if ((ev.chat.type === 'group' || ev.chat.type === 'supergroup') && String(ev.chat.id) !== String(env.GROUP_ID)) {
    const oldStatus = ev.old_chat_member?.status;
    if (status === 'member' || status === 'administrator') {
      const info = await ensureExtGroupTopic(ev.chat, env);
      await checkExtGroupAvatar(env, ev.chat, info.created).catch((e) => console.error('ext group avatar', e));
      if (!info.created && (oldStatus === 'left' || oldStatus === 'kicked')) {
        await tg(env, 'sendMessage', {
          chat_id: env.GROUP_ID,
          message_thread_id: info.topicId,
          text: `ℹ️ Бот снова добавлен в группу «${ev.chat.title || ev.chat.id}».`,
          disable_notification: true,
        }).catch(() => {});
      }
    } else if (status === 'left' || status === 'kicked') {
      await ensureExtGroups(env);
      const row = await env.BD.prepare('SELECT topic_id FROM ext_groups WHERE chat_id = ?')
        .bind(String(ev.chat.id)).first();
      if (row?.topic_id) {
        await tg(env, 'sendMessage', {
          chat_id: env.GROUP_ID,
          message_thread_id: row.topic_id,
          text: `ℹ️ Бот удалён из группы «${ev.chat.title || ev.chat.id}».`,
          disable_notification: true,
        }).catch(() => {});
      }
    }
  }
}

// ADMIN_USER_ID: один ID или несколько через запятую, например 123456789,987654321
const adminIds = (env) => String(env.ADMIN_USER_ID || '').split(/[,;\s]+/).map(Number).filter(Boolean);
const isAdminUser = (env, id) => adminIds(env).includes(Number(id));

// Запрет ссылок на Telegram в текстах, которые правит владелец (защита анонимности)
const LEAK = /t\.me|telegram\.me|tg:\/\/|(^|\s)@[A-Za-z]\w{3,}/i;

// Колонки и таблица pins создаются сами при первом обращении (ошибки игнорируются)
let customNameReady;
function ensureCustomName(env) {
  customNameReady ||= (async () => {
    for (const col of ['custom_name', 'custom_username']) {
      await DB(env).prepare('ALTER TABLE users ADD COLUMN ' + col + ' TEXT').run().catch(() => {});
    }
    await DB(env).prepare(
      'CREATE TABLE IF NOT EXISTS pins (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, group_msg_id INTEGER, text TEXT NOT NULL, created_at INTEGER)'
    ).run().catch(() => {});
  })();
  return customNameReady;
}

let accessColReady;
function ensureAccessCol(env) {
  accessColReady ||= DB(env)
    .prepare('ALTER TABLE users ADD COLUMN can_view INTEGER DEFAULT 0')
    .run()
    .catch(() => {});
  return accessColReady;
}

async function getContent(env, kind) {
  try { const v = JSON.parse((await getSetting(env, kind)) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

let botNameCache;
async function botName(env) {
  if (!botNameCache) {
    const r = await tg(env, 'getMe', {});
    botNameCache = r.ok ? r.result.first_name : 'Бот';
  }
  return botNameCache;
}

// Создаёт недостающие колонки и таблицы (ошибки «уже существует» безвредны)
// Страница /setup: таблица с галочками вместо сырого JSON (сырой ответ: добавить &json=1 к адресу)
function setupPage({ origin, set, cmdsDm, cmds, menu, schema, me, vkEmoji }) {
  const tgRow = (name, r, okNote) => ({ name, ok: !!r?.ok, note: r?.ok ? okNote : r?.description || 'нет ответа от Telegram' });
  const tgRows = [
    tgRow('Вебхук', set, 'установлен: ' + origin),
    tgRow('Команды бота в личке', cmdsDm, 'обновлены'),
    tgRow('Команды в группе', cmds, 'обновлены'),
    tgRow('Кнопка «Меню»', menu, 'мини-приложение подключено'),
    tgRow('Бот', me, me?.result ? `${me.result.first_name || ''} (@${me.result.username || ''})` : ''),
    tgRow('Иконка ВК (эмодзи)', vkEmoji, vkEmoji?.emoji_id ? 'ID: ' + vkEmoji.emoji_id : 'готово'),
  ];
  // «колонка уже есть» — это норма: ALTER TABLE ADD COLUMN в SQLite не умеет «если нет»
  const dbRows = Object.entries(schema || {}).map(([name, v]) => {
    if (v === 'ok') return { name, ok: true, note: 'готово' };
    if (/duplicate column name|already exists/i.test(v)) return { name, ok: true, note: 'уже есть' };
    return { name, ok: false, note: String(v) };
  });
  const dbBad = dbRows.filter((r) => !r.ok).length;
  const bad = tgRows.filter((r) => !r.ok).length + dbBad;

  const mark = (ok) => `<span class="mk ${ok ? 'y' : 'n'}">${ok ? '✓' : '✕'}</span>`;
  const line = (r) => `<tr><td>${mark(r.ok)}</td><td>${esc(r.name)}</td><td class="nt">${esc(r.note)}</td></tr>`;
  const dbSummary = {
    name: 'База данных',
    ok: !dbBad,
    note: dbBad ? `ошибок: ${dbBad} из ${dbRows.length}` : `все проверки пройдены (${dbRows.length})`,
  };

  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Настройка бота</title>
<style>
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--tx:#14171a;--mut:#6b7280;--ok:#1f9d55;--okbg:#e3f6ea;--bad:#d93f3f;--badbg:#fde8e8;--ln:#e5e7eb}
@media(prefers-color-scheme:dark){:root{--bg:#111316;--card:#1a1d21;--tx:#eceff1;--mut:#9aa3ad;--ok:#43c47a;--okbg:#17301f;--bad:#ff6b6b;--badbg:#3a1c1c;--ln:#2a2e34}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.4 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;padding:20px 14px}
.w{max-width:560px;margin:0 auto}
h1{font-size:20px;margin:0 0 14px}
h2{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--mut);margin:18px 4px 6px}
.sum{display:flex;gap:10px;align-items:center;padding:14px 16px;border-radius:16px;font-weight:600;font-size:16px}
.sum.y{background:var(--okbg);color:var(--ok)}.sum.n{background:var(--badbg);color:var(--bad)}
.card{background:var(--card);border-radius:16px;padding:2px 14px}
table{width:100%;border-collapse:collapse}
td{padding:11px 0;border-bottom:1px solid var(--ln);vertical-align:top}
tr:last-child td{border-bottom:0}
td:first-child{width:34px}
.mk{display:inline-flex;width:22px;height:22px;border-radius:50%;align-items:center;justify-content:center;color:#fff;font-size:13px;font-weight:700}
.mk.y{background:var(--ok)}.mk.n{background:var(--bad)}
.nt{color:var(--mut);text-align:right;word-break:break-word;padding-left:10px}
summary{cursor:pointer;color:var(--mut);padding:11px 0;font-size:14px}
.ft{color:var(--mut);font-size:12px;margin:16px 4px 0}
</style></head><body><div class="w">
<h1>Настройка бота</h1>
<div class="sum ${bad ? 'n' : 'y'}">${mark(!bad)}<span>${bad ? `Есть ошибки: ${bad}` : 'Всё в порядке'}</span></div>
<h2>Telegram</h2>
<div class="card"><table>${tgRows.map(line).join('')}</table></div>
<h2>База данных</h2>
<div class="card"><table>${line(dbSummary)}</table>
<details${dbBad ? ' open' : ''}><summary>Подробнее (${dbRows.length})</summary><table>${dbRows.map(line).join('')}</table></details></div>
<p class="ft">Сырой ответ: добавьте &amp;json=1 к адресу.</p>
</div></body></html>`;
}

async function ensureSchema(env) {
  const out = {};
  const run = async (name, sql) => {
    try { await env.BD.prepare(sql).run(); out[name] = 'ok'; }
    catch (e) { out[name] = String(e.message || e).slice(0, 80); }
  };
  await run('first_name', 'ALTER TABLE users ADD COLUMN first_name TEXT');
  await run('last_name', 'ALTER TABLE users ADD COLUMN last_name TEXT');
  await run('username', 'ALTER TABLE users ADD COLUMN username TEXT');
  await run('hidden', 'ALTER TABLE users ADD COLUMN hidden INTEGER DEFAULT 0');
  await run('can_view', 'ALTER TABLE users ADD COLUMN can_view INTEGER DEFAULT 0');
  await run('blocked_bot', 'ALTER TABLE users ADD COLUMN blocked_bot INTEGER DEFAULT 0');
  await run('custom_name', 'ALTER TABLE users ADD COLUMN custom_name TEXT');
  await run('custom_username', 'ALTER TABLE users ADD COLUMN custom_username TEXT');
  await run('vk_user_id', 'ALTER TABLE users ADD COLUMN vk_user_id INTEGER');
  await run('last_channel', "ALTER TABLE users ADD COLUMN last_channel TEXT DEFAULT 'tg'");
  await run('last_sender', "ALTER TABLE users ADD COLUMN last_sender TEXT DEFAULT 'admin'");
  await run('idx_users_vk', 'CREATE INDEX IF NOT EXISTS idx_users_vk ON users(vk_user_id)');
  await run('avatar_log', 'CREATE TABLE IF NOT EXISTS avatar_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, emoji_id TEXT, created_at INTEGER)');
  await run('avatars', 'CREATE TABLE IF NOT EXISTS avatars (user_id INTEGER PRIMARY KEY, file_unique_id TEXT, emoji_id TEXT, checked_at INTEGER, pending INTEGER DEFAULT 0)');
  await run('schedule_v2', 'CREATE TABLE IF NOT EXISTS schedule_v2 (day TEXT NOT NULL, kind TEXT NOT NULL, note TEXT, PRIMARY KEY (day, kind))');
  await run('pins', 'CREATE TABLE IF NOT EXISTS pins (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, group_msg_id INTEGER, text TEXT NOT NULL, created_at INTEGER)');
  await run('temp_msgs', 'CREATE TABLE IF NOT EXISTS temp_msgs (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, delete_at INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id))');
  await run('avatar_log_ext', 'ALTER TABLE avatar_log ADD COLUMN ext_chat_id TEXT');
  await run('ext_groups', 'CREATE TABLE IF NOT EXISTS ext_groups (chat_id TEXT PRIMARY KEY, topic_id INTEGER NOT NULL, title TEXT, banned INTEGER DEFAULT 0, updated_at INTEGER, av_file_id TEXT, av_emoji_id TEXT, av_checked_at INTEGER, av_pending INTEGER DEFAULT 0)');
  await run('ext_av_file', 'ALTER TABLE ext_groups ADD COLUMN av_file_id TEXT');
  await run('ext_av_emoji', 'ALTER TABLE ext_groups ADD COLUMN av_emoji_id TEXT');
  await run('ext_av_checked', 'ALTER TABLE ext_groups ADD COLUMN av_checked_at INTEGER');
  await run('ext_av_pending', 'ALTER TABLE ext_groups ADD COLUMN av_pending INTEGER DEFAULT 0');
  await run('idx_ext_groups_topic', 'CREATE INDEX IF NOT EXISTS idx_ext_groups_topic ON ext_groups(topic_id)');
  await run('ext_group_messages', 'CREATE TABLE IF NOT EXISTS ext_group_messages (chat_id TEXT NOT NULL, ext_msg_id INTEGER NOT NULL, group_msg_id INTEGER NOT NULL, created_at INTEGER, PRIMARY KEY (chat_id, ext_msg_id))');
  await run('idx_ext_gm_group_msg', 'CREATE INDEX IF NOT EXISTS idx_ext_gm_group_msg ON ext_group_messages(group_msg_id)');
  return out;
}

const enc = new TextEncoder();
const DB = (env) => env.BD;

const DEFAULT_HEADER = {
  title: 'На связи',
  company: '',
  phone: '',
  email: '',
};

// ---------- крипто ----------
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(key, data) {
  const k = await crypto.subtle.importKey(
    'raw', typeof key === 'string' ? enc.encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Проверка подписи Telegram initData. Возвращает объект user или null.
async function verifyInitData(initData, botToken, maxAgeSec = 86400) {
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const checkString = [...p.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = await hmac('WebAppData', botToken);
  const sig = hex(await hmac(secret, checkString));
  if (!safeEqual(sig, hash)) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date'));
  if (!(age >= 0 && age < maxAgeSec)) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

// Непрозрачный идентификатор коллеги: Telegram ID наружу не уходит.
async function refFor(userId, env) {
  return hex(await hmac('ref:' + env.BOT_TOKEN, String(userId))).slice(0, 16);
}

async function resolveRef(ref, env) {
  const { results } = await DB(env)
    .prepare('SELECT user_id FROM users WHERE topic_id IS NOT NULL').all();
  for (const r of results) {
    if (safeEqual(await refFor(r.user_id, env), ref)) return r.user_id;
  }
  return null;
}

async function groupRefFor(chatId, env) {
  return 'g_' + (await refFor('grp:' + String(chatId), env));
}

async function resolveGroupRef(ref, env) {
  if (typeof ref !== 'string' || !ref.startsWith('g_')) return null;
  await ensureExtGroups(env);
  const { results } = await DB(env).prepare('SELECT chat_id FROM ext_groups').all();
  for (const r of results) {
    if (safeEqual(await groupRefFor(r.chat_id, env), ref)) return r.chat_id;
  }
  return null;
}

// ---------- ответы ----------
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

// ---------- данные ----------
async function getHeader(env) {
  const row = await DB(env).prepare("SELECT value FROM settings WHERE key = 'header'").first();
  if (!row) return DEFAULT_HEADER;
  try { return { ...DEFAULT_HEADER, ...JSON.parse(row.value) }; } catch { return DEFAULT_HEADER; }
}

function validateHeader(h) {
  if (h.title.length > 60 || h.company.length > 60) return 'Слишком длинный текст';
  if (LEAK.test(h.title) || LEAK.test(h.company)) return 'Нельзя указывать ссылки на Telegram';
  if (h.phone && !/^\+?[0-9]{10,15}$/.test(h.phone)) return 'Некорректный телефон';
  if (h.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(h.email)) return 'Некорректная почта';
  return null;
}

// Список коллег (без звёздочек избранного и без данных владельца; только Telegram-пользователи user_id > 0)
async function listColleagues(env, viewerId) {
  await ensureAccessCol(env);
  const admins = JSON.stringify(adminIds(env));
  const isAdm = isAdminUser(env, viewerId);
  const sql = `SELECT user_id, first_name, last_name, name, username, hidden, blocked_bot, custom_name, custom_username, COALESCE(can_view, 0) AS can_view
                 FROM users
                WHERE topic_id IS NOT NULL AND user_id > 0 AND user_id != ?1 AND user_id NOT IN (SELECT value FROM json_each(?2))
                  AND COALESCE(banned,0) = 0
                  AND (?3 = 1 OR (COALESCE(hidden,0) = 0 AND COALESCE(blocked_bot,0) = 0 AND COALESCE(can_view,0) = 1))
                ORDER BY COALESCE(first_name, name) COLLATE NOCASE`;
  const { results } = await DB(env).prepare(sql).bind(viewerId, admins, isAdm ? 1 : 0).all();

  return Promise.all(results.map(async (u) => {
    const first = u.first_name || u.name || 'Без имени';
    return {
      ref: await refFor(u.user_id, env),
      name: u.custom_name || [first, u.last_name].filter(Boolean).join(' '),
      initial: (u.custom_name || first).trim().charAt(0).toUpperCase(),
      username: u.custom_username || u.username || null,
      ...(isAdm ? { hidden: !!u.hidden, blocked: !!u.blocked_bot, canView: !!u.can_view } : {}),
    };
  }));
}

// Список закреплённых сообщений для каждого юзера
async function listPins(env, viewerId, isAdm) {
  if (isAdm) {
    const { results } = await DB(env).prepare(
      `SELECT p.id, p.user_id, p.text, p.created_at, u.first_name, u.last_name, u.name, u.custom_name
         FROM pins p LEFT JOIN users u ON u.user_id = p.user_id
        ORDER BY p.id DESC LIMIT 100`
    ).all();
    return results.map((r) => {
      const first = r.first_name || r.name || 'Друг';
      const who = r.user_id === 0 ? 'Всем друзьям' : (r.custom_name || [first, r.last_name].filter(Boolean).join(' '));
      return { id: r.id, text: r.text, who };
    });
  }
  const { results } = await DB(env).prepare(
    'SELECT id, text, created_at FROM pins WHERE user_id = ? OR user_id = 0 ORDER BY id DESC LIMIT 50'
  ).bind(viewerId).all();
  return results.map((r) => ({ id: r.id, text: r.text }));
}

// Данные для /api/me и /api/bootstrap (одни и те же, чтобы ответы не расходились)
async function loadMe(env, isAdmin, canView = isAdmin) {
  const bot = await botName(env);
  if (!isAdmin && !canView) {
    // Для заглушки отдаём только баннер (null, если его нет или он скрыт)
    return { isAdmin: false, canView: false, bot, banner: await getBannerInfo(env, false) };
  }
  const [qr, header, banner] = await Promise.all([
    DB(env).prepare("SELECT 1 AS x FROM settings WHERE key = 'qr_png'").first(),
    getHeader(env),
    getBannerInfo(env, isAdmin),
  ]);
  return { isAdmin, canView: true, header, bot, qr: !!qr, banner };
}

async function loadSchedule(env) {
  await ensureSchedule(env);
  const { results } = await DB(env).prepare('SELECT day, kind, note FROM schedule_v2 ORDER BY day').all();
  return results.map((r) => ({ d: r.day, k: r.kind, n: r.note || '' }));
}

// Журнал новых аватарок (виден только админам, проверка прав — у вызывающего)
async function loadAvatarLog(env) {
  await Promise.all([ensureAvatars(env), ensureExtGroups(env)]);
  const { results } = await DB(env).prepare(
    `SELECT l.id, l.user_id, l.ext_chat_id, l.created_at,
            CASE
              WHEN l.ext_chat_id IS NOT NULL THEN (g.av_emoji_id = l.emoji_id AND COALESCE(g.av_pending, 0) = 0)
              ELSE (a.emoji_id = l.emoji_id AND COALESCE(a.pending, 0) = 0)
            END AS actual,
            u.first_name, u.last_name, u.name, u.custom_name,
            g.title AS group_title
       FROM avatar_log l
       LEFT JOIN users u ON u.user_id = l.user_id AND l.ext_chat_id IS NULL
       LEFT JOIN avatars a ON a.user_id = l.user_id AND l.ext_chat_id IS NULL
       LEFT JOIN ext_groups g ON g.chat_id = l.ext_chat_id
      ORDER BY l.id DESC LIMIT 50`
  ).all();
  return Promise.all(results.map(async (r) => {
    if (r.ext_chat_id) {
      const base = (r.group_title || 'Группа').trim();
      return {
        id: r.id,
        ref: await groupRefFor(r.ext_chat_id, env),
        name: `${base} · Группа`,
        initial: groupInitial(base),
        at: r.created_at,
        actual: !!r.actual,
      };
    }
    const base = userLabel(r);
    const nm = r.user_id < 0 ? `${base.replace(/\s*\[ВК\]\s*$/i, '')} · VK` : base;
    return { id: r.id, ref: await refFor(r.user_id, env), name: nm, initial: base.charAt(0).toUpperCase(), at: r.created_at, actual: !!r.actual };
  }));
}

// ---------- рекламный баннер ----------
const BANNER_MIMES = ['image/webp', 'image/jpeg', 'image/png'];

async function getBannerMeta(env) {
  const raw = await getSetting(env, 'banner_meta');
  if (!raw) return { url: '', hidden: false, v: 0, mime: 'image/webp' };
  try {
    const m = JSON.parse(raw);
    return {
      url: typeof m.url === 'string' ? m.url : '',
      hidden: !!m.hidden,
      v: Number(m.v) || 0,
      mime: BANNER_MIMES.includes(m.mime) ? m.mime : 'image/webp',
    };
  } catch {
    return { url: '', hidden: false, v: 0, mime: 'image/webp' };
  }
}

async function getBannerInfo(env, isAdmin) {
  const exists = !!(await DB(env).prepare("SELECT 1 AS x FROM settings WHERE key = 'banner_img'").first());
  const meta = await getBannerMeta(env);
  if (!exists) return isAdmin ? { exists: false, hidden: false, url: meta.url, v: 0 } : null;
  if (meta.hidden && !isAdmin) return null;
  return { exists: true, hidden: meta.hidden, url: meta.url, v: meta.v || 1 };
}

function normalizeBannerUrl(raw) {
  let u = typeof raw === 'string' ? raw.trim() : '';
  if (!u) return '';
  if (/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(u)) u = 'https://t.me/' + u.slice(1);
  else if (/^(t\.me|telegram\.me)\//i.test(u)) u = 'https://' + u;
  if (u.length > 300 || !/^https?:\/\/\S+$/i.test(u)) return null;
  return u;
}

async function photoResponse(env, userId) {
  const api = `https://api.telegram.org/bot${env.BOT_TOKEN}`;
  const photos = await (await fetch(`${api}/getUserProfilePhotos?user_id=${userId}&limit=1`)).json();
  const sizes = photos.ok && photos.result.photos[0];
  if (!sizes) return new Response(null, { status: 404 });
  const small = sizes[Math.min(1, sizes.length - 1)]; // средний размер
  const file = await (await fetch(`${api}/getFile?file_id=${small.file_id}`)).json();
  if (!file.ok) return new Response(null, { status: 404 });
  const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.result.file_path}`);
  return new Response(img.body, {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' },
  });
}

async function vkPhotoResponse(env, vkId) {
  const profile = await getVkUserProfile(env, vkId);
  if (!profile.photo_url) return new Response(null, { status: 404 });
  const img = await fetch(profile.photo_url);
  if (!img.ok) return new Response(null, { status: 404 });
  const ct = img.headers.get('Content-Type') || 'image/jpeg';
  return new Response(img.body, {
    headers: { 'Content-Type': ct, 'Cache-Control': 'private, max-age=3600' },
  });
}

async function groupPhotoResponse(env, chatId) {
  const ch = await tg(env, 'getChat', { chat_id: chatId });
  const fid = ch.ok && (ch.result?.photo?.small_file_id || ch.result?.photo?.big_file_id);
  if (!fid) return new Response(null, { status: 404 });
  const file = await tg(env, 'getFile', { file_id: fid });
  if (!file.ok || !file.result?.file_path) return new Response(null, { status: 404 });
  const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.result.file_path}`);
  if (!img.ok) return new Response(null, { status: 404 });
  return new Response(img.body, {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' },
  });
}

// ---------- роутер ----------
async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // 1. Аутентификация: заголовок "Authorization: tma <initData>"
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('tma ')) return json({ error: 'unauthorized' }, 401);
  const tgUser = await verifyInitData(auth.slice(4), env.BOT_TOKEN);
  if (!tgUser) return json({ error: 'unauthorized' }, 401);

  const me = Number(tgUser.id);
  const isAdmin = isAdminUser(env, me);

  // 2. Доступ только тем, кто есть в базе и не заблокирован
  await ensureAccessCol(env);
  const row = await DB(env)
    .prepare('SELECT banned, first_name, last_name, username, COALESCE(can_view, 0) AS can_view FROM users WHERE user_id = ?')
    .bind(me).first();
  if (!isAdmin && (!row || row.banned)) return json({ error: 'forbidden' }, 403);
  const canView = isAdmin || !!(row && row.can_view);

  // Схему создаёт /setup (ensureSchema): DDL на каждом холодном старте тормозил открытие.
  // Имя в базе обновляем только если оно изменилось.
  if (row && ((row.first_name || null) !== (tgUser.first_name || null) ||
              (row.last_name || null) !== (tgUser.last_name || null) ||
              (row.username || null) !== (tgUser.username || null))) {
    await DB(env).prepare('UPDATE users SET first_name = ?, last_name = ?, username = ? WHERE user_id = ?')
      .bind(tgUser.first_name || null, tgUser.last_name || null, tgUser.username || null, me).run().catch(() => {});
  }

  try {
    if (path === '/api/me' && request.method === 'GET') {
      return json(await loadMe(env, isAdmin, canView));
    }

    // Всё для запуска мини-аппа одним запросом: шапка, коллеги, закрепы, уведомления, график
    // и (только админам) журнал аватарок. Если доступ к странице не открыт — возвращаем только флаг заглушки (и баннер).
    if (path === '/api/bootstrap' && request.method === 'GET') {
      if (!canView) {
        return json({
          me: await loadMe(env, false, false),
          colleagues: [],
          pins: [],
          notifications: [],
          schedule: [],
        });
      }
      const [meData, colleagues, pins, notifications, schedule, avlog] = await Promise.all([
        loadMe(env, isAdmin, true),
        listColleagues(env, me),
        listPins(env, me, isAdmin),
        getContent(env, 'notifications'),
        loadSchedule(env),
        isAdmin ? loadAvatarLog(env) : Promise.resolve(null),
      ]);
      return json({ me: meData, colleagues, pins, notifications, schedule, ...(isAdmin ? { avlog } : {}) });
    }

    // Аватар бота и картинка баннера доступны и на экране заглушки, остальные данные — только при открытом доступе
    if (!canView && path !== '/api/photo/bot' && !(path === '/api/banner' && request.method === 'GET')) {
      return json({ error: 'access_restricted' }, 403);
    }

    if (path === '/api/colleagues') {
      if (request.method === 'GET') {
        return json({ items: await listColleagues(env, me) });
      }
      if (request.method === 'DELETE') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        const ref = url.searchParams.get('ref') || '';
        const target = ref ? await resolveRef(ref, env) : null;
        if (!target || isAdminUser(env, target)) return json({ error: 'not_found' }, 404);
        await Promise.all([
          DB(env).prepare('DELETE FROM messages WHERE user_id = ?').bind(target).run().catch(() => {}),
          DB(env).prepare('DELETE FROM pins WHERE user_id = ?').bind(target).run().catch(() => {}),
          DB(env).prepare('DELETE FROM avatar_log WHERE user_id = ?').bind(target).run().catch(() => {}),
          DB(env).prepare('DELETE FROM avatars WHERE user_id = ?').bind(target).run().catch(() => {}),
        ]);
        await DB(env).prepare('DELETE FROM users WHERE user_id = ?').bind(target).run();
        return json({ ok: true });
      }
    }

    if (path === '/api/pins') {
      if (request.method === 'GET') {
        return json({ items: await listPins(env, me, isAdmin) });
      }
      if (request.method === 'POST') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        const body = await request.json().catch(() => ({}));
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > 1000 || LEAK.test(text)) return json({ error: 'bad_request' }, 400);
        let targetId = 0;
        if (body.ref && body.ref !== 'all') {
          targetId = await resolveRef(body.ref, env);
          if (!targetId) return json({ error: 'not_found' }, 404);
        }
        await DB(env).prepare(
          'INSERT INTO pins (user_id, text, created_at) VALUES (?, ?, ?)'
        ).bind(targetId, text, now()).run();
        return json({ ok: true });
      }
      if (request.method === 'DELETE') {
        const id = Number(url.searchParams.get('id'));
        if (!id) return json({ error: 'bad_request' }, 400);
        if (isAdmin) {
          await DB(env).prepare('DELETE FROM pins WHERE id = ?').bind(id).run();
        } else {
          await DB(env).prepare('DELETE FROM pins WHERE id = ? AND user_id = ?').bind(id, me).run();
        }
        return json({ ok: true });
      }
    }

    // Очередь аватарок: мини-апп (владелец) рисует круг и присылает PNG (личные чаты, ВК и сторонние группы)
    if (path === '/api/avatars/pending' && request.method === 'GET') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      await Promise.all([ensureAvatars(env), ensureExtGroups(env)]);
      const [{ results: userRes }, { results: grpRes }] = await Promise.all([
        DB(env).prepare(
          `SELECT a.user_id, u.first_name, u.last_name, u.name, u.custom_name
             FROM avatars a LEFT JOIN users u ON u.user_id = a.user_id
            WHERE a.pending = 1 AND a.user_id NOT IN (SELECT value FROM json_each(?1))
            ORDER BY a.rowid LIMIT 10`
        ).bind(JSON.stringify(adminIds(env))).all(),
        DB(env).prepare(
          'SELECT chat_id, title FROM ext_groups WHERE COALESCE(av_pending, 0) = 1 ORDER BY updated_at DESC LIMIT 10'
        ).all(),
      ]);
      const userItems = await Promise.all(userRes.map(async (r) => {
        const nm = userLabel(r);
        return { ref: await refFor(r.user_id, env), name: nm, initial: initials(r) };
      }));
      const grpItems = await Promise.all(grpRes.map(async (g) => {
        const nm = (g.title || 'Группа').trim();
        return { ref: await groupRefFor(g.chat_id, env), name: nm, initial: groupInitial(nm) };
      }));
      return json({ items: [...userItems, ...grpItems].slice(0, 10) });
    }

    // Журнал новых аватарок: виден только админам (показывается в «Уведомлениях»)
    if (path === '/api/avatars/log' && request.method === 'GET') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      return json({ items: await loadAvatarLog(env) });
    }

    if (path === '/api/avatars/log' && request.method === 'DELETE') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      await Promise.all([ensureAvatars(env), ensureExtGroups(env)]);
      const id = Number(url.searchParams.get('id'));
      const l = id ? await DB(env).prepare('SELECT user_id, ext_chat_id, emoji_id FROM avatar_log WHERE id = ?').bind(id).first() : null;
      if (!l) return json({ error: 'not_found' }, 404);
      const err = await deleteEmoji(env, l.emoji_id);
      if (err) return json({ error: 'tg: ' + err }, 502);
      await DB(env).prepare('DELETE FROM avatar_log WHERE id = ?').bind(id).run();
      if (l.ext_chat_id) {
        await DB(env).prepare('UPDATE ext_groups SET av_emoji_id = NULL WHERE chat_id = ? AND av_emoji_id = ?').bind(l.ext_chat_id, l.emoji_id).run();
      } else {
        await DB(env).prepare('UPDATE avatars SET emoji_id = NULL WHERE user_id = ? AND emoji_id = ?').bind(l.user_id, l.emoji_id).run();
      }
      return json({ ok: true });
    }

    if (path === '/api/avatars/emoji' && request.method === 'POST') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      await Promise.all([ensureAvatars(env), ensureExtGroups(env)]);
      const body = await request.json().catch(() => ({}));
      if (typeof body.ref !== 'string' || typeof body.png !== 'string' || body.png.length > 400000) {
        return json({ error: 'bad_request' }, 400);
      }
      if (body.ref.startsWith('g_')) {
        const chatId = await resolveGroupRef(body.ref, env);
        if (!chatId) return json({ error: 'not_found' }, 404);
        const g = await DB(env).prepare('SELECT av_pending FROM ext_groups WHERE chat_id = ?').bind(chatId).first();
        if (!g) return json({ error: 'not_found' }, 404);
        const bytes = Uint8Array.from(atob(body.png), (c) => c.charCodeAt(0));
        const res = await makeEmoji(env, bytes);
        if (res.error) return json({ error: 'tg: ' + res.error }, 502);
        await DB(env).prepare('UPDATE ext_groups SET av_emoji_id = ?, av_pending = 0 WHERE chat_id = ?').bind(res.emoji, chatId).run();
        await DB(env).prepare('INSERT INTO avatar_log (user_id, ext_chat_id, emoji_id, created_at) VALUES (0, ?, ?, ?)').bind(chatId, res.emoji, now()).run();
        return json({ ok: true });
      }
      const target = body.ref ? await resolveRef(body.ref, env) : null;
      if (!target) return json({ error: 'bad_request' }, 400);
      const a = await DB(env).prepare('SELECT pending FROM avatars WHERE user_id = ?').bind(target).first();
      if (!a) return json({ error: 'not_found' }, 404);
      const bytes = Uint8Array.from(atob(body.png), (c) => c.charCodeAt(0));
      const res = await makeEmoji(env, bytes);
      if (res.error) return json({ error: 'tg: ' + res.error }, 502);
      await DB(env).prepare('UPDATE avatars SET emoji_id = ?, pending = 0 WHERE user_id = ?').bind(res.emoji, target).run();
      await DB(env).prepare('INSERT INTO avatar_log (user_id, emoji_id, created_at) VALUES (?, ?, ?)').bind(target, res.emoji, now()).run();
      return json({ ok: true });
    }

    // Расписание: читают все, правит только владелец.
    // На один день можно отметить работу и «занят» одновременно; отпуск исключает остальное.
    if (path === '/api/schedule') {
      await ensureSchedule(env);
      if (request.method === 'GET') {
        return json({ items: await loadSchedule(env) });
      }
      if (request.method === 'PUT') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        const b = await request.json().catch(() => ({}));
        if (typeof b.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return json({ error: 'bad_request' }, 400);
        if (!['work', 'busy', 'vacation'].includes(b.kind)) return json({ error: 'bad_request' }, 400);
        if (!b.on) {
          await DB(env).prepare('DELETE FROM schedule_v2 WHERE day = ? AND kind = ?').bind(b.date, b.kind).run();
          return json({ ok: true });
        }
        let note = typeof b.note === 'string' ? b.note.trim() : '';
        if (b.kind === 'vacation') note = '';
        if (note.length > 200 || LEAK.test(note)) return json({ error: 'Некорректный текст' }, 400);
        if (b.kind === 'work' && note && !/^\d{1,2}:\d{2}\s*[-–—]\s*\d{1,2}:\d{2}$/.test(note)) {
          return json({ error: 'Формат времени: 09:00-18:00' }, 400);
        }
        if (b.kind === 'vacation') {
          await DB(env).prepare('DELETE FROM schedule_v2 WHERE day = ?').bind(b.date).run();
        } else {
          await DB(env).prepare("DELETE FROM schedule_v2 WHERE day = ? AND kind = 'vacation'").bind(b.date).run();
        }
        await DB(env).prepare(
          'INSERT INTO schedule_v2 (day, kind, note) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET note = ?3'
        ).bind(b.date, b.kind, note).run();
        return json({ ok: true });
      }
    }

    // QR-код бота: картинка PNG в base64 лежит в settings, загружает владелец
    if (path === '/api/qr') {
      if (request.method === 'GET') {
        const b64 = await getSetting(env, 'qr_png');
        if (!b64) return new Response(null, { status: 404 });
        return new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), {
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' },
        });
      }
      if (request.method === 'POST') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        const body = await request.json().catch(() => ({}));
        const png = typeof body.png === 'string' ? body.png : '';
        if (!png || png.length > 700000 || !/^[A-Za-z0-9+/=]+$/.test(png) || !png.startsWith('iVBOR')) return json({ error: 'bad_request' }, 400);
        await setSetting(env, 'qr_png', png);
        return json({ ok: true });
      }
      if (request.method === 'DELETE') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        await delSetting(env, 'qr_png');
        return json({ ok: true });
      }
    }

    // Рекламный баннер: смотрят все (если не скрыт, в том числе на заглушке), загружает/скрывает/удаляет только владелец
    if (path === '/api/banner') {
      if (request.method === 'GET') {
        const meta = await getBannerMeta(env);
        if (meta.hidden && !isAdmin) return new Response(null, { status: 404 });
        const img = await getSetting(env, 'banner_img');
        if (!img) return new Response(null, { status: 404 });
        return new Response(Uint8Array.from(atob(img), (c) => c.charCodeAt(0)), {
          headers: { 'Content-Type': meta.mime, 'Cache-Control': 'private, max-age=3600' },
        });
      }
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      if (request.method === 'POST') {
        const b = await request.json().catch(() => ({}));
        const meta = await getBannerMeta(env);
        if (typeof b.url === 'string') {
          const u = normalizeBannerUrl(b.url);
          if (u === null) return json({ error: 'Некорректная ссылка баннера' }, 400);
          meta.url = u;
        }
        if (typeof b.img === 'string') {
          const mime = BANNER_MIMES.includes(b.mime) ? b.mime : 'image/webp';
          if (!b.img || b.img.length > 750000 || !/^[A-Za-z0-9+/=]+$/.test(b.img)) {
            return json({ error: 'Файл баннера слишком большой или повреждён' }, 400);
          }
          await setSetting(env, 'banner_img', b.img);
          meta.mime = mime;
          meta.v = Date.now();
        }
        if (typeof b.hidden === 'boolean') meta.hidden = b.hidden;
        await setSetting(env, 'banner_meta', JSON.stringify(meta));
        return json({ ok: true, banner: await getBannerInfo(env, true) });
      }
      if (request.method === 'DELETE') {
        await delSetting(env, 'banner_img');
        await delSetting(env, 'banner_meta');
        return json({ ok: true, banner: await getBannerInfo(env, true) });
      }
    }

    if (path.startsWith('/api/photo/') && request.method === 'GET') {
      const seg = path.slice('/api/photo/'.length);
      if (seg === 'bot') return photoResponse(env, Number(env.BOT_TOKEN.split(':')[0]));
      if (seg.startsWith('g_')) {
        const chatId = await resolveGroupRef(seg, env);
        if (!chatId) return new Response(null, { status: 404 });
        return groupPhotoResponse(env, chatId);
      }
      const target = await resolveRef(seg, env);
      if (!target || isAdminUser(env, target)) return new Response(null, { status: 404 });
      return target < 0 ? vkPhotoResponse(env, Math.abs(target)) : photoResponse(env, target);
    }

    if (path === '/api/rename' && request.method === 'POST') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      const body = await request.json().catch(() => ({}));
      const target = body.ref ? await resolveRef(body.ref, env) : null;
      if (!target) return json({ error: 'not_found' }, 404);
      const sets = [], vals = [];
      if (typeof body.name === 'string') {
        const name = body.name.trim();
        if (name.length > 60 || LEAK.test(name)) return json({ error: 'bad_request' }, 400);
        sets.push('custom_name = ?'); vals.push(name || null);
      }
      if (typeof body.username === 'string') {
        const un = body.username.trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '');
        if (un && !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(un)) return json({ error: 'Некорректный username' }, 400);
        sets.push('custom_username = ?'); vals.push(un || null);
      }
      if (!sets.length) return json({ error: 'bad_request' }, 400);
      await DB(env).prepare('UPDATE users SET ' + sets.join(', ') + ' WHERE user_id = ?').bind(...vals, target).run();
      return json({ ok: true });
    }

    if (path === '/api/hide' && request.method === 'POST') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      const body = await request.json().catch(() => ({}));
      const target = body.ref ? await resolveRef(body.ref, env) : null;
      if (!target) return json({ error: 'not_found' }, 404);
      await DB(env).prepare('UPDATE users SET hidden = ? WHERE user_id = ?').bind(body.hidden ? 1 : 0, target).run();
      return json({ ok: true });
    }

    if (path === '/api/access' && request.method === 'POST') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      await ensureAccessCol(env);
      const body = await request.json().catch(() => ({}));
      const target = body.ref ? await resolveRef(body.ref, env) : null;
      if (!target) return json({ error: 'not_found' }, 404);
      await DB(env).prepare('UPDATE users SET can_view = ? WHERE user_id = ?').bind(body.allowed ? 1 : 0, target).run();
      return json({ ok: true });
    }

    if (path.startsWith('/api/content/')) {
      const kind = path.slice('/api/content/'.length);
      if (!['instructions', 'notifications'].includes(kind)) return json({ error: 'not_found' }, 404);
      if (request.method === 'GET') return json({ items: await getContent(env, kind) });
      if (request.method === 'PUT') {
        if (!isAdmin) return json({ error: 'forbidden' }, 403);
        const body = await request.json().catch(() => ({}));
        const items = body.items;
        const bad = !Array.isArray(items) || items.length > 30 || items.some((i) =>
          typeof i?.title !== 'string' || typeof i?.text !== 'string' || !i.title.trim() || !i.text.trim() ||
          i.title.length > 80 || i.text.length > 1000 || LEAK.test(i.title + ' ' + i.text));
        if (bad) return json({ error: 'bad_request' }, 400);
        const clean = items.map((i) => ({ title: i.title.trim(), text: i.text.trim() }));
        await setSetting(env, kind, JSON.stringify(clean));
        return json({ ok: true });
      }
    }

    // Только владелец: правка шапки
    if (path === '/api/header' && request.method === 'PUT') {
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
      const body = await request.json().catch(() => ({}));
      const str = (v) => (typeof v === 'string' ? v.trim() : '');
      let phone = str(body.phone).replace(/[\s\-().]/g, '');
      if (/^8\d{10}$/.test(phone)) phone = '+7' + phone.slice(1);
      if (/^7\d{10}$/.test(phone)) phone = '+' + phone;
      const header = { title: str(body.title), company: str(body.company), phone, email: str(body.email) };
      const err = validateHeader(header);
      if (err) return json({ error: err }, 400);
      await DB(env).prepare(
        "INSERT INTO settings (key, value) VALUES ('header', ?1) " +
        'ON CONFLICT(key) DO UPDATE SET value = ?1'
      ).bind(JSON.stringify(header)).run();
      return json({ ok: true, header });
    }
  } catch (e) {
    console.error('miniapp api error', e);
    return json({ error: 'server_error' }, 500);
  }

  return json({ error: 'not_found' }, 404);
}

// =====================  АВТОАВАТАРКИ ТОПИКОВ  =====================
// Worker следит за сменой аватарки (не чаще раза в 3 дня на человека), а круглую PNG рисует
// мини-апп владельца (canvas) и присылает в /api/avatars/emoji. Дальше пак эмодзи и сообщение в General.
const AVATAR_CHECK_EVERY = 3 * 86400;
const PACK_LIMIT = 200;

let avReady;
function ensureAvatars(env) {
  avReady ||= (async () => {
    await DB(env).prepare(
      'CREATE TABLE IF NOT EXISTS avatars (user_id INTEGER PRIMARY KEY, file_unique_id TEXT, emoji_id TEXT, checked_at INTEGER, pending INTEGER DEFAULT 0)'
    ).run().catch(() => {});
    await DB(env).prepare('ALTER TABLE avatars ADD COLUMN pending INTEGER DEFAULT 0').run().catch(() => {});
    await DB(env).prepare('CREATE TABLE IF NOT EXISTS avatar_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, emoji_id TEXT, created_at INTEGER, ext_chat_id TEXT)').run().catch(() => {});
    await DB(env).prepare('ALTER TABLE avatar_log ADD COLUMN ext_chat_id TEXT').run().catch(() => {});
  })();
  return avReady;
}

function groupInitial(title) {
  const words = String(title || '').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return ((Array.from(words[0])[0] || '') + (Array.from(words[1])[0] || '')).toUpperCase();
  return (Array.from(words[0] || '')[0] || 'Г').toUpperCase();
}

async function checkExtGroupAvatar(env, chat, force = false) {
  await Promise.all([ensureAvatars(env), ensureExtGroups(env)]);
  const chatId = String(chat.id);
  const t = now();
  const row = await DB(env).prepare('SELECT av_file_id, av_checked_at FROM ext_groups WHERE chat_id = ?').bind(chatId).first();
  if (!row) return;
  if (!force && row.av_checked_at && t - row.av_checked_at < AVATAR_CHECK_EVERY) return;

  const r = await tg(env, 'getChat', { chat_id: chatId });
  if (!r.ok) return;
  const uid = r.result?.photo?.small_file_unique_id || r.result?.photo?.big_file_unique_id || null;

  if (row.av_checked_at && (row.av_file_id || null) === uid) {
    await DB(env).prepare('UPDATE ext_groups SET av_checked_at = ? WHERE chat_id = ?').bind(t, chatId).run();
    return;
  }
  await DB(env).prepare(
    'UPDATE ext_groups SET av_file_id = ?, av_checked_at = ?, av_pending = 1 WHERE chat_id = ?'
  ).bind(uid, t, chatId).run();
}

const userLabel = (r) => {
  const first = r.first_name || r.name || 'Без имени';
  return r.custom_name || [first, r.last_name].filter(Boolean).join(' ');
};

async function checkAvatar(env, user) {
  if (isAdminUser(env, user.id)) return; // администраторам аватарки не генерируем
  await ensureAvatars(env);
  const t = now();
  const row = await DB(env).prepare('SELECT file_unique_id, checked_at FROM avatars WHERE user_id = ?').bind(user.id).first();
  if (row && t - row.checked_at < AVATAR_CHECK_EVERY) return; // свежая проверка: в Telegram не ходим

  const r = await tg(env, 'getUserProfilePhotos', { user_id: user.id, limit: 1 });
  const uid = r.ok && r.result.photos[0] ? r.result.photos[0][0].file_unique_id : null; // самая маленькая версия

  if (row && (row.file_unique_id || null) === uid) {
    await DB(env).prepare('UPDATE avatars SET checked_at = ? WHERE user_id = ?').bind(t, user.id).run();
    return;
  }
  await DB(env).prepare(
    `INSERT INTO avatars (user_id, file_unique_id, checked_at, pending) VALUES (?, ?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET file_unique_id = excluded.file_unique_id, checked_at = excluded.checked_at, pending = 1`
  ).bind(user.id, uid, t).run();
}

async function checkVkAvatar(env, internalUserId, vkId, preloadedProfile = null) {
  if (internalUserId >= 0) return; // у контактов, склеенных с Telegram, аватарка берётся из Telegram
  await ensureAvatars(env);
  const t = now();
  const row = await DB(env).prepare('SELECT file_unique_id, checked_at FROM avatars WHERE user_id = ?').bind(internalUserId).first();
  if (row && t - row.checked_at < AVATAR_CHECK_EVERY) return; // свежая проверка: в ВК не ходим

  const profile = preloadedProfile || (await getVkUserProfile(env, vkId));
  if (!profile.ok) return; // временная ошибка VK API или не задан VK_TOKEN

  if (profile.first_name && profile.first_name !== 'VK') {
    await DB(env).prepare('UPDATE users SET first_name = ?, last_name = ? WHERE user_id = ?')
      .bind(profile.first_name || null, profile.last_name || null, internalUserId).run().catch(() => {});
  }

  let uid = null;
  if (profile.photo_id) {
    uid = 'vk:' + profile.photo_id;
  } else if (profile.photo_url) {
    try { uid = 'vk:' + new URL(profile.photo_url).pathname; }
    catch { uid = 'vk:' + profile.photo_url.split('?')[0]; }
  }

  if (row && (row.file_unique_id || null) === uid) {
    await DB(env).prepare('UPDATE avatars SET checked_at = ? WHERE user_id = ?').bind(t, internalUserId).run();
    return;
  }
  await DB(env).prepare(
    `INSERT INTO avatars (user_id, file_unique_id, checked_at, pending) VALUES (?, ?, ?, 1)
     ON CONFLICT(user_id) DO UPDATE SET file_unique_id = excluded.file_unique_id, checked_at = excluded.checked_at, pending = 1`
  ).bind(internalUserId, uid, t).run();
}

let botUserCache;
async function botUsername(env) {
  if (!botUserCache) {
    const r = await tg(env, 'getMe', {});
    botUserCache = r.ok ? r.result.username : '';
  }
  return botUserCache;
}

function tgForm(env, method, fields, bytes) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  fd.append('f1', new Blob([bytes], { type: 'image/png' }), 'avatar.png');
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: fd }).then((r) => r.json());
}

// Кладёт PNG в пак custom_emoji (имя заканчивается на _by_<username бота>), возвращает custom_emoji_id
async function makeEmoji(env, bytes) {
  const owner = adminIds(env)[0];
  if (!owner) return { error: 'ADMIN_USER_ID не задан' };
  const uname = await botUsername(env);
  let n = Number((await getSetting(env, 'emoji_pack_n')) || 1);
  let cnt = Number((await getSetting(env, 'emoji_pack_cnt')) || 0);
  if (cnt >= PACK_LIMIT) { n++; cnt = 0; } // старые эмодзи не удаляем
  const name = `av${n}_by_${uname}`;
  const input = JSON.stringify({ sticker: 'attach://f1', format: 'static', emoji_list: ['👤'] });

  const create = () => tgForm(env, 'createNewStickerSet', {
    user_id: owner, name, title: 'Avatars ' + n, sticker_type: 'custom_emoji', stickers: '[' + input + ']',
  }, bytes);
  let r = null;
  if (cnt === 0) {
    r = await create();
    if (!r.ok && /already occupied/i.test(r.description || '')) r = null; // пак уже есть, просто добавим
  }
  if (!r) {
    r = await tgForm(env, 'addStickerToSet', { user_id: owner, name, sticker: input }, bytes);
    if (!r.ok && /STICKERSET_INVALID|not found/i.test(r.description || '')) r = await create(); // пак пропал (стал пустым)
  }
  if (!r.ok) return { error: r.description || 'ошибка' };

  const set = await tg(env, 'getStickerSet', { name });
  if (!set.ok) return { error: set.description || 'getStickerSet' };
  const st = set.result.stickers;
  const emoji = st[st.length - 1]?.custom_emoji_id;
  if (!emoji) return { error: 'нет custom_emoji_id' };
  await setSetting(env, 'emoji_pack_n', String(n));
  await setSetting(env, 'emoji_pack_cnt', String(st.length));
  return { emoji };
}

// Инициалы для серой аватарки: имя и фамилия заполнены -> 2 буквы, иначе 1
function initials(r) {
  const f = Array.from((r.first_name || '').trim())[0];
  const l = Array.from((r.last_name || '').trim())[0];
  if (f) return (f + (l || '')).toUpperCase();
  return (Array.from(userLabel(r).trim())[0] || '?').toUpperCase();
}

// Удаляет эмодзи из пака по custom_emoji_id (null = успех)
async function deleteEmoji(env, emojiId) {
  if (!emojiId) return null;
  const g = await tg(env, 'getCustomEmojiStickers', { custom_emoji_ids: [emojiId] });
  const fid = g.ok && g.result[0] ? g.result[0].file_id : null;
  if (!fid) return null; // в паке уже нет
  const r = await tg(env, 'deleteStickerFromSet', { sticker: fid });
  if (!r.ok && !/not found|invalid/i.test(r.description || '')) return r.description || 'ошибка';
  return null;
}

let schedReady;
function ensureSchedule(env) {
  schedReady ||= DB(env)
    .prepare('CREATE TABLE IF NOT EXISTS schedule_v2 (day TEXT NOT NULL, kind TEXT NOT NULL, note TEXT, PRIMARY KEY (day, kind))')
    .run()
    .catch(() => {});
  return schedReady;
}

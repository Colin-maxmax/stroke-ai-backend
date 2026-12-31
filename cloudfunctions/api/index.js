'use strict';

/**
 * CloudBase 云函数 HTTP 入口
 *
 * 路由：POST /api
 * 请求体：{ action, token?, payload? }
 * 响应：{ ok: true, data } / { ok: false, error: { code, message } }
 *
 * 也支持 CloudBase 控制台/本地直接调用：event = { action, token, payload }。
 */

const {
  authenticate, register, login, wxLogin, publicUser, updateProfile, ensureUserNo,
  changePassword, listAdmins, createAdmin, setAdminDisabled,
} = require('./lib/auth');
const {
  createAssessment, listAssessments, deleteAssessment, deleteAssessments,
  clearAssessments, importAssessments,
} = require('./lib/assessments');
const { trackUsage, adminStats } = require('./lib/analytics');
const { synthesize } = require('./lib/tts');
const { recognize } = require('./lib/asr');
const {
  dailyContent, publicContents, listContents, saveContent, deleteContent, seedContents,
} = require('./lib/contents');
const { chat: aiChat } = require('./lib/ai');
const { deleteAccount } = require('./lib/account');
const {
  sendFeedback, replyFeedback, myFeedback, threadDetail,
  listFeedback, markFeedbackRead, deleteFeedback, feedbackUnread,
} = require('./lib/feedback');
const { ApiError, errors } = require('./lib/errors');

const DEFAULT_ORIGINS = [
  'https://colin-maxmax.github.io',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://localhost:5500',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5500',
];
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function allowedOrigins() {
  const fromEnv = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ORIGINS, ...fromEnv]);
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function response(statusCode, body, origin) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin),
    },
    body: JSON.stringify(body),
  };
}

function ok(data, origin) {
  return response(200, { ok: true, data }, origin);
}

function fail(err, origin) {
  const status = err instanceof ApiError ? err.status : 500;
  const code = err instanceof ApiError ? err.code : 'INTERNAL_ERROR';
  const message = err instanceof ApiError ? err.message : '服务暂时不可用';
  return response(status, { ok: false, error: { code, message } }, origin);
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return '';
}

function methodOf(event) {
  if (event.httpMethod) return String(event.httpMethod).toUpperCase();
  if (event.requestContext && event.requestContext.http && event.requestContext.http.method) {
    return String(event.requestContext.http.method).toUpperCase();
  }
  return 'POST';
}

function parseBody(event) {
  if (!event || event.body == null) return {};
  let raw = event.body;
  if (event.isBase64Encoded && typeof raw === 'string') {
    raw = Buffer.from(raw, 'base64').toString('utf8');
  }
  if (typeof raw === 'object') return raw;
  if (Buffer.byteLength(String(raw), 'utf8') > MAX_BODY_BYTES) {
    throw new ApiError('PAYLOAD_TOO_LARGE', '请求内容过大', 413);
  }
  try {
    return JSON.parse(String(raw));
  } catch (err) {
    throw errors.invalid('请求体不是合法的 JSON');
  }
}

function clientIp(event, headers) {
  const forwarded = headerValue(headers, 'x-forwarded-for');
  if (forwarded) return String(forwarded).split(',')[0].trim();
  const realIp = headerValue(headers, 'x-real-ip');
  if (realIp) return String(realIp).trim();
  if (event && event.requestContext && event.requestContext.identity) {
    return event.requestContext.identity.sourceIp || 'unknown';
  }
  return 'unknown';
}

async function dispatch(action, payload, token, meta) {
  switch (action) {
    case 'health':
      return {
        status: 'ok',
        serverTime: new Date().toISOString(),
        build: 'env-check-6',
        env: {
          wxAppIdPresent: !!process.env.WX_APPID,
          wxAppIdLength: (process.env.WX_APPID || '').length,
          wxSecretPresent: !!process.env.WX_SECRET,
          wxSecretLength: (process.env.WX_SECRET || '').length,
          ttsProvider: (process.env.TENCENT_SECRET_ID && process.env.TENCENT_SECRET_KEY)
            ? 'tencent'
            : ((process.env.TTS_APPKEY && (process.env.ALIYUN_ACCESS_KEY_ID || process.env.ACCESS_KEY_ID))
              ? 'aliyun'
              : 'none'),
          asrProvider: (process.env.TENCENT_SECRET_ID && process.env.TENCENT_SECRET_KEY)
            ? 'tencent'
            : 'none',
          keys: Object.keys(process.env).filter((key) => /^(WX_|JWT_|ALLOWED_|TOKEN_|BCRYPT_|TENCENT_|ALIYUN_|TTS_|ACCESS_KEY)/.test(key))
        }
      };

    case 'register':
      return register(payload);

    case 'login':
      return login(payload, { ip: meta.ip });

    case 'wxLogin':
      return wxLogin(payload);

    default:
      break;
  }

  const user = await authenticate(token);

  switch (action) {
    case 'me':
      return { user: publicUser(await ensureUserNo(user)) };
    case 'createAssessment':
      return createAssessment(user, payload);
    case 'listAssessments':
      return listAssessments(user, payload);
    case 'deleteAssessment':
      return deleteAssessment(user, payload);
    case 'deleteAssessments':
      return deleteAssessments(user, payload);
    case 'clearAssessments':
      return clearAssessments(user, payload);
    case 'importAssessments':
      return importAssessments(user, payload);

    // 使用统计
    case 'trackUsage':
      return trackUsage(user);
    case 'adminStats':
      return adminStats(user, payload);

    // 语音播报（语音合成，返回 base64 音频）
    case 'tts':
      return synthesize(payload.text);

    // 语音输入（一句话识别）
    case 'asr':
      return recognize(payload);

    // 健康内容库
    case 'dailyContent':
      return dailyContent(user);
    case 'publicContents':
      return publicContents(user, payload);
    case 'listContents':
      return listContents(user);
    case 'saveContent':
      return saveContent(user, payload);
    case 'deleteContent':
      return deleteContent(user, payload);
    case 'seedContents':
      return seedContents(user);

    // AI 健康助手
    case 'aiChat':
      return aiChat(user, payload.question, payload.history);

    // 个人资料
    case 'updateProfile':
      return updateProfile(user, payload);
    case 'deleteAccount':
      return deleteAccount(user, payload);

    // 管理员账号管理
    case 'changePassword':
      return changePassword(user, payload);
    case 'listAdmins':
      return listAdmins(user);
    case 'createAdmin':
      return createAdmin(user, payload);
    case 'setAdminDisabled':
      return setAdminDisabled(user, payload);

    // 站内客服
    case 'sendFeedback':
      return sendFeedback(user, payload);
    case 'myFeedback':
      return myFeedback(user);
    case 'replyFeedback':
      return replyFeedback(user, payload);
    case 'listFeedback':
      return listFeedback(user);
    case 'threadDetail':
      return threadDetail(user, payload);
    case 'markFeedbackRead':
      return markFeedbackRead(user, payload);
    case 'deleteFeedback':
      return deleteFeedback(user, payload);
    case 'feedbackUnread':
      return feedbackUnread(user);

    default:
      throw new ApiError('UNKNOWN_ACTION', '未知的接口操作', 404);
  }
}

exports.main = async (event = {}, context = {}) => {
  const origin = headerValue(event.headers, 'origin');
  const allowed = allowedOrigins();

  // 直接从控制台/本地调用时没有 Origin；浏览器跨域时必须命中白名单
  if (origin && !allowed.has(origin)) {
    return response(403, { ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: '来源域名未授权' } }, null);
  }

  const method = methodOf(event);
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: corsHeaders(origin),
      body: '',
    };
  }

  if (method === 'GET') {
    return ok({ status: 'ok', serverTime: new Date().toISOString() }, origin);
  }

  if (method !== 'POST') {
    return response(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }, origin);
  }

  try {
    const body = event.body == null && event.action
      ? event
      : parseBody(event);
    const action = body.action == null ? '' : String(body.action);
    if (!action) throw errors.invalid('缺少 action');

    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const authHeader = headerValue(event.headers, 'authorization');
    const token = body.token || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');

    const data = await dispatch(action, payload, token, {
      ip: clientIp(event, event.headers),
      context,
    });

    return ok(data, origin);
  } catch (err) {
    if (!(err instanceof ApiError)) {
      console.error('api error:', err && err.stack ? err.stack : err);
    }
    return fail(err, origin);
  }
};

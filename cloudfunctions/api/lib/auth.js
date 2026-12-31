'use strict';

const crypto = require('crypto');
const https = require('https');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const {
  getOne,
  addDoc,
  setDoc,
  updateDoc,
  removeDoc,
  query,
  ensureCollection,
  COLLECTIONS,
} = require('./db');
const { ApiError, errors } = require('./errors');
const { validateCredentials } = require('./validate');

// 普通用户令牌默认 6 小时，到期需重新登录
const TOKEN_TTL = process.env.TOKEN_TTL || '6h';
// 管理员后台令牌固定 6 小时，到期必须重新输入账号密码
const ADMIN_TOKEN_TTL = process.env.ADMIN_TOKEN_TTL || '6h';
const LOCK_MINUTES = 10;
const MAX_FAILURES = 5;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function jwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 16) {
    throw errors.internal('服务未配置 JWT_SECRET');
  }
  return secret;
}

function bcryptRounds() {
  const rounds = parseInt(process.env.BCRYPT_ROUNDS || '10', 10);
  return Number.isFinite(rounds) && rounds >= 8 && rounds <= 12 ? rounds : 10;
}

const USER_NO_COLLECTION = 'counters';
const USER_NO_VERSION = 2;

// 按注册时间重排全部用户编号（只执行一次，用于修正历史数据）
async function renumberAll() {
  const users = await query(COLLECTIONS.users, {}, {
    limit: 500,
    orderBy: 'createdAt',
    order: 'asc',
  });

  let n = 0;
  const assigned = {};
  for (const item of users) {
    n += 1;
    try {
      await updateDoc(COLLECTIONS.users, item._id, { userNo: n });
    } catch (err) {
      console.error('renumber user failed:', item._id, err.message);
    }
    assigned[item._id] = n;
  }

  await setDoc(USER_NO_COLLECTION, 'user_no', { value: n, version: USER_NO_VERSION });
  return { total: n, assigned };
}

async function readCounter() {
  await ensureCollection(USER_NO_COLLECTION);
  let doc = await getOne(USER_NO_COLLECTION, { _id: 'user_no' });
  if (!doc || doc.version !== USER_NO_VERSION) {
    const result = await renumberAll();
    doc = { value: result.total, version: USER_NO_VERSION };
    return { doc, assigned: result.assigned };
  }
  return { doc, assigned: null };
}

// 给新注册用户分配编号
async function nextUserNo() {
  try {
    const { doc } = await readCounter();
    const next = (Number(doc.value) || 0) + 1;
    await updateDoc(USER_NO_COLLECTION, 'user_no', { value: next, version: USER_NO_VERSION });
    return next;
  } catch (err) {
    console.error('assign userNo failed:', err.message);
    return 0;
  }
}

// 老用户补号；顺带完成一次全量重排
async function ensureUserNo(user) {
  if (!user) return user;
  try {
    const { doc, assigned } = await readCounter();

    if (assigned) {
      if (assigned[user._id]) {
        user.userNo = assigned[user._id];
        return user;
      }
    } else if (user.userNo) {
      return user;
    }

    const next = (Number(doc.value) || 0) + 1;
    await updateDoc(USER_NO_COLLECTION, 'user_no', { value: next, version: USER_NO_VERSION });
    await updateDoc(COLLECTIONS.users, user._id, { userNo: next });
    user.userNo = next;
  } catch (err) {
    console.error('ensureUserNo failed:', err.message);
  }
  return user;
}

function publicUser(user) {
  return {
    id: user._id,
    username: user.username || '',
    displayName: user.displayName || user.username || '用户',
    avatarUrl: user.avatarUrl || '',
    userNo: user.userNo || 0,
    role: user.role === 'admin' ? 'admin' : 'user',
    source: user.source || 'web',
    createdAt: user.createdAt || null,
  };
}

function signToken(user) {
  const role = user.role === 'admin' ? 'admin' : 'user';
  return jwt.sign(
    {
      uid: user._id,
      role,
      tv: user.tokenVersion || 0,
    },
    jwtSecret(),
    { expiresIn: role === 'admin' ? ADMIN_TOKEN_TTL : TOKEN_TTL }
  );
}

async function authenticate(token) {
  if (!token) throw errors.unauthorized();
  let payload;
  try {
    payload = jwt.verify(token, jwtSecret());
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') {
      throw new ApiError('TOKEN_EXPIRED', '登录已过期，请重新登录', 401);
    }
    throw errors.unauthorized('登录凭证无效，请重新登录');
  }

  const user = await getOne(COLLECTIONS.users, { _id: payload.uid });
  if (!user) throw errors.unauthorized('账号不存在，请重新登录');
  if (user.disabled) throw errors.unauthorized('账号已被禁用，请联系管理员');
  if ((user.tokenVersion || 0) !== (payload.tv || 0)) {
    // 同账号在别处登录后，旧令牌立即作废
    throw new ApiError('SESSION_REPLACED', '账号已在其他地方登录，请重新登录', 401);
  }
  return user;
}

function isAdmin(user) {
  return user && user.role === 'admin';
}

// ---------- 登录失败限流 ----------

function throttleId(ip, username) {
  return `th_${sha256(`${ip || 'unknown'}|${username || ''}`).slice(0, 40)}`;
}

async function readThrottle(id) {
  try {
    return await getOne(COLLECTIONS.throttle, { _id: id });
  } catch (err) {
    // 限流集合不存在等异常不应阻塞登录
    return null;
  }
}

async function assertNotLocked(ip, username) {
  const doc = await readThrottle(throttleId(ip, username));
  if (doc && doc.lockedUntil && Date.parse(doc.lockedUntil) > Date.now()) {
    throw errors.tooMany('登录尝试次数过多，请 10 分钟后再试');
  }
}

async function recordFailure(ip, username) {
  const id = throttleId(ip, username);
  const now = Date.now();
  const existing = await readThrottle(id);
  let attempts = 1;
  let firstAt = now;
  let lockedUntil = null;

  if (existing) {
    const first = Date.parse(existing.firstAt) || now;
    if (now - first > LOCK_MINUTES * 60 * 1000) {
      attempts = 1;
      firstAt = now;
    } else {
      attempts = (existing.attempts || 0) + 1;
      firstAt = first;
    }
  }
  if (attempts >= MAX_FAILURES) {
    lockedUntil = new Date(now + LOCK_MINUTES * 60 * 1000).toISOString();
  }

  const data = {
    attempts,
    firstAt: new Date(firstAt).toISOString(),
    lockedUntil,
    updatedAt: new Date(now).toISOString(),
  };
  try {
    await setDoc(COLLECTIONS.throttle, id, data);
  } catch (err) {
    try {
      await addDoc(COLLECTIONS.throttle, { _id: id, ...data });
    } catch (ignored) {
      // 限流写入失败时降级为仅依赖用户级锁
    }
  }
}

async function clearFailures(ip, username) {
  try {
    await removeDoc(COLLECTIONS.throttle, throttleId(ip, username));
  } catch (err) {
    // ignore
  }
}

// ---------- 账号 ----------

async function register(input = {}) {
  if (String(process.env.ALLOW_REGISTER || 'true').toLowerCase() === 'false') {
    throw errors.forbidden('暂未开放自助注册');
  }
  const { username, password, displayName } = validateCredentials(input);

  const existing = await getOne(COLLECTIONS.users, { username });
  if (existing) throw errors.conflict('该账号已存在，请换一个账号');

  const now = new Date().toISOString();
  const passwordHash = await bcrypt.hash(password, bcryptRounds());
  const userNo = await nextUserNo();
  const doc = {
    username,
    passwordHash,
    displayName,
    userNo,
    role: 'user',
    source: 'web',
    tokenVersion: 0,
    failedAttempts: 0,
    lockUntil: null,
    createdAt: now,
    lastLoginAt: now,
  };

  let id;
  try {
    id = await addDoc(COLLECTIONS.users, doc);
  } catch (err) {
    if (/duplicate|exist|E11000/i.test(err.message || '')) {
      throw errors.conflict('该账号已存在，请换一个账号');
    }
    throw err;
  }

  const user = { _id: id, ...doc };
  return { token: signToken(user), user: publicUser(user) };
}

async function login(input = {}, meta = {}) {
  const username = input.username == null ? '' : String(input.username).trim();
  const password = input.password == null ? '' : String(input.password);
  const ip = meta.ip || 'unknown';

  if (!username || !password) throw errors.invalid('请输入账号和密码');
  await assertNotLocked(ip, username);

  const user = await getOne(COLLECTIONS.users, { username });
  if (!user || !user.passwordHash) {
    await recordFailure(ip, username);
    throw errors.unauthorized('账号或密码错误');
  }
  if (user.disabled) {
    throw errors.forbidden('该账号已被禁用，请联系管理员');
  }

  if (user.lockUntil && Date.parse(user.lockUntil) > Date.now()) {
    throw errors.tooMany('该账号已被临时锁定，请 10 分钟后再试');
  }

  const matched = await bcrypt.compare(password, user.passwordHash);
  if (!matched) {
    const failedAttempts = (user.failedAttempts || 0) + 1;
    const lockUntil = failedAttempts >= MAX_FAILURES
      ? new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString()
      : null;
    try {
      await updateDoc(COLLECTIONS.users, user._id, { failedAttempts, lockUntil });
    } catch (err) {
      // ignore
    }
    await recordFailure(ip, username);
    throw errors.unauthorized('账号或密码错误');
  }

  // 老账号首次登录时补发编号
  await ensureUserNo(user);

  const now = new Date().toISOString();
  const patch = {
    failedAttempts: 0,
    lockUntil: null,
    lastLoginAt: now,
  };
  // 管理员登录即顶掉此前的会话（单点登录）
  if (user.role === 'admin') {
    patch.tokenVersion = (user.tokenVersion || 0) + 1;
  }

  try {
    await updateDoc(COLLECTIONS.users, user._id, patch);
    if (patch.tokenVersion != null) user.tokenVersion = patch.tokenVersion;
  } catch (err) {
    if (user.role === 'admin') {
      throw errors.internal('登录失败，请稍后重试');
    }
    // 普通用户更新失败不影响登录
  }
  await clearFailures(ip, username);

  return { token: signToken(user), user: publicUser(user) };
}

// ---------- 微信小程序登录 ----------

function httpsGetJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(new Error('微信接口返回格式异常'));
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('微信接口超时')));
    req.on('error', reject);
  });
}

async function wxLogin(input = {}) {
  const code = input.code == null ? '' : String(input.code).trim();
  if (!code) throw errors.invalid('缺少微信登录凭证');

  // WX_APPID 是公开信息；环境变量偶尔不生效时用内置值兜底。
  // WX_SECRET 仍必须由云函数环境变量提供。
  const appid = process.env.WX_APPID || 'wxc765f99f5598f8fa';
  const secret = process.env.WX_SECRET;
  if (!secret) {
    throw errors.internal('服务未配置微信登录参数（缺少 WX_SECRET）');
  }

  const url = 'https://api.weixin.qq.com/sns/jscode2session'
    + `?appid=${encodeURIComponent(appid)}`
    + `&secret=${encodeURIComponent(secret)}`
    + `&js_code=${encodeURIComponent(code)}`
    + '&grant_type=authorization_code';

  let data;
  try {
    data = await httpsGetJson(url);
  } catch (err) {
    console.error('jscode2session request failed:', err.message);
    throw errors.internal('微信登录服务暂时不可用');
  }

  if (!data || !data.openid) {
    console.error('jscode2session error:', data && data.errcode, data && data.errmsg);
    throw errors.unauthorized('微信登录失败，请重试');
  }

  let user = await getOne(COLLECTIONS.users, { openid: data.openid });
  if (!user) {
    const now = new Date().toISOString();
    const doc = {
      username: `mp_${sha256(data.openid).slice(0, 12)}`,
      openid: data.openid,
      unionid: data.unionid || null,
      passwordHash: null,
      displayName: `微信用户${sha256(data.openid).slice(0, 4)}`,
      role: 'user',
      source: 'miniprogram',
      tokenVersion: 0,
      failedAttempts: 0,
      lockUntil: null,
      createdAt: now,
      lastLoginAt: now,
    };

    let id = null;
    try {
      id = await addDoc(COLLECTIONS.users, doc);
    } catch (err) {
      // 并发首次登录时可能重复创建，重新读取
      user = await getOne(COLLECTIONS.users, { openid: data.openid });
      if (!user) throw err;
    }
    if (!user) user = { _id: id, ...doc };
  } else {
    try {
      await updateDoc(COLLECTIONS.users, user._id, { lastLoginAt: new Date().toISOString() });
    } catch (err) {
      // ignore
    }
  }

  await ensureUserNo(user);

  return { token: signToken(user), user: publicUser(user) };
}

// ---------- 个人资料 ----------

async function updateProfile(user, payload = {}) {
  const patch = {};

  if (payload.displayName != null) {
    const name = String(payload.displayName).trim().slice(0, 32);
    if (!name) throw errors.invalid('昵称不能为空');
    patch.displayName = name;
  }

  if (payload.avatarUrl != null) {
    patch.avatarUrl = String(payload.avatarUrl).trim().slice(0, 300);
  }

  if (!Object.keys(patch).length) throw errors.invalid('没有需要更新的内容');

  await updateDoc(COLLECTIONS.users, user._id, patch);
  const fresh = await getOne(COLLECTIONS.users, { _id: user._id });
  return { user: publicUser(fresh || user) };
}

// ---------- 管理员账号管理 ----------

async function changePassword(user, payload = {}) {
  const oldPassword = String(payload.oldPassword == null ? '' : payload.oldPassword);
  const newPassword = String(payload.newPassword == null ? '' : payload.newPassword);
  if (!oldPassword || !newPassword) throw errors.invalid('请输入原密码和新密码');
  if (newPassword.length < 6 || newPassword.length > 64) {
    throw errors.invalid('新密码长度需为 6-64 位');
  }
  if (oldPassword === newPassword) throw errors.invalid('新密码不能与原密码相同');

  const fresh = await getOne(COLLECTIONS.users, { _id: user._id });
  if (!fresh || !fresh.passwordHash) throw errors.unauthorized('该账号不支持密码登录');
  const matched = await bcrypt.compare(oldPassword, fresh.passwordHash);
  if (!matched) throw errors.unauthorized('原密码不正确');

  await updateDoc(COLLECTIONS.users, user._id, {
    passwordHash: await bcrypt.hash(newPassword, bcryptRounds()),
    // 改密后旧会话立即失效，需要重新登录
    tokenVersion: (fresh.tokenVersion || 0) + 1,
  });
  return { ok: true };
}

async function listAdmins(user) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const items = await query(COLLECTIONS.users, { role: 'admin' }, {
    limit: 100,
    orderBy: 'createdAt',
    order: 'asc',
  });
  return {
    items: items.map((item) => ({
      id: item._id,
      username: item.username || '',
      displayName: item.displayName || item.username || '',
      createdAt: item.createdAt || null,
      lastLoginAt: item.lastLoginAt || null,
      disabled: !!item.disabled,
      self: item._id === user._id,
    })),
  };
}

async function createAdmin(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const { username, password, displayName } = validateCredentials(payload);

  const existing = await getOne(COLLECTIONS.users, { username });
  if (existing) throw errors.conflict('该账号已存在，请换一个账号');

  const now = new Date().toISOString();
  const doc = {
    username,
    passwordHash: await bcrypt.hash(password, bcryptRounds()),
    displayName,
    userNo: await nextUserNo(),
    role: 'admin',
    source: 'web',
    tokenVersion: 0,
    failedAttempts: 0,
    lockUntil: null,
    disabled: false,
    createdAt: now,
    lastLoginAt: null,
  };

  let id;
  try {
    id = await addDoc(COLLECTIONS.users, doc);
  } catch (err) {
    if (/duplicate|exist|E11000/i.test(err.message || '')) {
      throw errors.conflict('该账号已存在，请换一个账号');
    }
    throw err;
  }
  return { user: publicUser({ _id: id, ...doc }) };
}

async function setAdminDisabled(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const id = payload.id == null ? '' : String(payload.id);
  const disabled = !!payload.disabled;
  if (!id) throw errors.invalid('缺少账号 ID');
  if (id === user._id && disabled) throw errors.invalid('不能禁用当前登录的账号');

  const target = await getOne(COLLECTIONS.users, { _id: id });
  if (!target) throw errors.notFound('账号不存在');
  if (target.role !== 'admin') throw errors.invalid('该账号不是管理员');

  await updateDoc(COLLECTIONS.users, id, {
    disabled,
    // 禁用时让已登录的会话立即失效
    tokenVersion: disabled ? (target.tokenVersion || 0) + 1 : (target.tokenVersion || 0),
  });
  return { ok: true };
}

module.exports = {
  authenticate,
  isAdmin,
  publicUser,
  register,
  login,
  wxLogin,
  updateProfile,
  ensureUserNo,
  changePassword,
  listAdmins,
  createAdmin,
  setAdminDisabled,
};

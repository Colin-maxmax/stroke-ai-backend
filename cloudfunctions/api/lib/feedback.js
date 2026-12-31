'use strict';

const {
  _, COLLECTIONS, getOne, addDoc, setDoc, updateDoc, removeWhere, query, ensureCollection,
} = require('./db');
const { errors } = require('./errors');
const { isAdmin } = require('./auth');

const MAX_LEN = 500;
const MAX_THREADS = 200;

function isMissingCollection(err) {
  const msg = String((err && err.message) || '');
  return (err && (err.code === -502005 || err.code === 'DATABASE_COLLECTION_NOT_EXIST'))
    || /not exist|does not exist|不存在/i.test(msg);
}

// 集合尚未创建时按空列表处理，避免整个接口 500
async function safeQuery(collection, where, options) {
  try {
    return await query(collection, where, options);
  } catch (err) {
    if (isMissingCollection(err)) return [];
    throw err;
  }
}

async function safeGetOne(collection, where) {
  try {
    return await getOne(collection, where);
  } catch (err) {
    if (isMissingCollection(err)) return null;
    throw err;
  }
}

function cleanContent(value) {
  const text = String(value == null ? '' : value)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .trim();
  if (!text) throw errors.invalid('内容不能为空');
  return text.slice(0, MAX_LEN);
}

function displayNameOf(user) {
  return user.displayName || user.username || '用户';
}

async function touchThread(ownerId, ownerName, message, fromAdmin) {
  const now = new Date().toISOString();
  await ensureCollection(COLLECTIONS.feedbackThreads);
  const existing = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: ownerId });
  if (!existing) {
    await setDoc(COLLECTIONS.feedbackThreads, ownerId, {
      ownerId,
      ownerName,
      lastMessage: message,
      lastAt: now,
      createdAt: now,
      userUnread: fromAdmin ? 1 : 0,
      adminUnread: fromAdmin ? 0 : 1,
    });
    return;
  }
  const patch = {
    ownerName: ownerName || existing.ownerName || '用户',
    lastMessage: message,
    lastAt: now,
  };
  if (fromAdmin) patch.userUnread = _.inc(1);
  else patch.adminUnread = _.inc(1);
  await updateDoc(COLLECTIONS.feedbackThreads, ownerId, patch);
}

async function addMessage(threadId, from, content, authorName, authorId) {
  await ensureCollection(COLLECTIONS.feedbackMessages);
  const doc = {
    threadId,
    from,
    content,
    authorName: authorName || '',
    authorId: authorId || '',
    createdAt: new Date().toISOString(),
  };
  await addDoc(COLLECTIONS.feedbackMessages, doc);
  return doc;
}

// 用户发送客服消息
async function sendFeedback(user, payload = {}) {
  const content = cleanContent(payload.content);
  const name = displayNameOf(user);
  await addMessage(user._id, 'user', content, name, user._id);
  await touchThread(user._id, name, content, false);
  return { ok: true };
}

// 管理员回复
async function replyFeedback(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const threadId = String(payload.threadId || '');
  if (!threadId) throw errors.invalid('缺少会话 ID');
  const thread = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: threadId });
  if (!thread) throw errors.notFound('会话不存在');

  const content = cleanContent(payload.content);
  await addMessage(threadId, 'admin', content, displayNameOf(user), user._id);
  await touchThread(threadId, thread.ownerName, content, true);
  return { ok: true };
}

async function assertThreadAccess(user, threadId) {
  if (!threadId) throw errors.invalid('缺少会话 ID');
  if (isAdmin(user)) return threadId;
  if (threadId !== user._id) throw errors.forbidden('无权查看该会话');
  return threadId;
}

async function listMessages(threadId) {
  const items = await safeQuery(COLLECTIONS.feedbackMessages, { threadId }, {
    limit: 200,
    orderBy: 'createdAt',
    order: 'asc',
  });

  const messages = items.map((item) => ({
    id: item._id,
    from: item.from,
    content: item.content,
    authorName: item.authorName || '',
    authorId: item.authorId || '',
    authorAvatar: '',
    createdAt: item.createdAt,
  }));

  // 一次性取出管理员的头像，避免逐条查询
  const adminIds = [...new Set(messages
    .filter((m) => m.from === 'admin' && m.authorId)
    .map((m) => m.authorId))];

  if (adminIds.length) {
    try {
      const users = await safeQuery(COLLECTIONS.users, { _id: _.in(adminIds) }, { limit: 50 });
      const avatarMap = {};
      users.forEach((u) => { avatarMap[u._id] = u.avatarUrl || ''; });
      messages.forEach((m) => {
        if (m.from === 'admin') m.authorAvatar = avatarMap[m.authorId] || '';
      });
    } catch (err) {
      console.error('load author avatar failed:', err.message);
    }
  }

  return messages;
}

// 小程序端：我的会话
async function myFeedback(user) {
  const thread = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: user._id });
  const messages = thread ? await listMessages(user._id) : [];
  return {
    thread: thread
      ? { id: thread.ownerId, lastAt: thread.lastAt, lastMessage: thread.lastMessage, unread: thread.userUnread || 0 }
      : null,
    messages,
  };
}

// 管理员端：会话详情
async function threadDetail(user, payload = {}) {
  const threadId = await assertThreadAccess(user, String(payload.threadId || ''));
  const thread = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: threadId });
  if (!thread) throw errors.notFound('会话不存在');
  const messages = await listMessages(threadId);
  return {
    thread: {
      id: thread.ownerId,
      ownerName: thread.ownerName || '用户',
      lastAt: thread.lastAt,
      unread: thread.adminUnread || 0,
    },
    messages,
  };
}

// 管理员端：会话列表
async function listFeedback(user) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const items = await safeQuery(COLLECTIONS.feedbackThreads, {}, {
    limit: MAX_THREADS,
    orderBy: 'lastAt',
    order: 'desc',
  });
  return {
    items: items.map((item) => ({
      id: item.ownerId,
      ownerName: item.ownerName || '用户',
      lastMessage: item.lastMessage || '',
      lastAt: item.lastAt,
      unread: item.adminUnread || 0,
    })),
  };
}

// 标记已读：管理员清 adminUnread，用户清 userUnread
async function markFeedbackRead(user, payload = {}) {
  const threadId = await assertThreadAccess(user, String(payload.threadId || user._id));
  const thread = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: threadId });
  if (!thread) return { ok: true };
  const patch = isAdmin(user) ? { adminUnread: 0 } : { userUnread: 0 };
  await updateDoc(COLLECTIONS.feedbackThreads, threadId, patch);
  return { ok: true };
}

// 管理员删除整个会话
async function deleteFeedback(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const threadId = String(payload.threadId || '');
  if (!threadId) throw errors.invalid('缺少会话 ID');
  await removeWhere(COLLECTIONS.feedbackMessages, { threadId });
  await removeWhere(COLLECTIONS.feedbackThreads, { _id: threadId });
  return { ok: true };
}

// 未读汇总（小程序角标 / 网站红点）
async function feedbackUnread(user) {
  if (isAdmin(user)) {
    const items = await safeQuery(COLLECTIONS.feedbackThreads, { adminUnread: _.gt(0) }, { limit: MAX_THREADS });
    const total = items.reduce((sum, item) => sum + (Number(item.adminUnread) || 0), 0);
    return { unread: total, threads: items.length };
  }
  const thread = await safeGetOne(COLLECTIONS.feedbackThreads, { _id: user._id });
  return { unread: thread ? (Number(thread.userUnread) || 0) : 0, threads: thread ? 1 : 0 };
}

module.exports = {
  sendFeedback,
  replyFeedback,
  myFeedback,
  threadDetail,
  listFeedback,
  markFeedbackRead,
  deleteFeedback,
  feedbackUnread,
};

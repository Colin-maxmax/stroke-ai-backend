'use strict';

const bcrypt = require('bcryptjs');
const {
  app, COLLECTIONS, removeWhere,
} = require('./db');
const { errors } = require('./errors');

// 注销账号：删除该用户名下的全部数据，且不可恢复
async function deleteAccount(user, payload = {}) {
  if (!user) throw errors.unauthorized();
  if (payload.confirm !== 'DELETE') throw errors.invalid('请确认注销操作');
  if (user.role === 'admin') {
    throw errors.forbidden('管理员账号暂不支持在小程序内注销，请联系系统管理员');
  }

  // 身份校验：账号密码用户必须输入当前密码
  if (user.passwordHash) {
    const password = String(payload.password == null ? '' : payload.password);
    if (!password) throw errors.invalid('请输入账号密码以确认身份');
    const matched = await bcrypt.compare(password, user.passwordHash);
    if (!matched) throw errors.unauthorized('密码不正确');
  }

  const uid = user._id;
  const avatarUrl = user.avatarUrl || '';

  if (avatarUrl) {
    try {
      await app.deleteFile({ fileList: [avatarUrl] });
    } catch (err) {
      console.warn('delete avatar failed:', err.message);
    }
  }

  await removeWhere(COLLECTIONS.assessments, { ownerId: uid });

  try {
    await removeWhere(COLLECTIONS.usage, { ownerId: uid });
  } catch (err) {
    console.warn('delete usage failed:', err.message);
  }

  try {
    await removeWhere(COLLECTIONS.feedbackMessages, { threadId: uid });
    await removeWhere(COLLECTIONS.feedbackThreads, { _id: uid });
  } catch (err) {
    console.warn('delete feedback failed:', err.message);
  }

  await removeWhere(COLLECTIONS.users, { _id: uid });

  return { ok: true };
}

module.exports = { deleteAccount };

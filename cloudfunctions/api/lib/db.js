'use strict';

const cloudbase = require('@cloudbase/node-sdk');

const initOptions = {
  env: process.env.TCB_ENV || cloudbase.SYMBOL_CURRENT_ENV,
};
const app = cloudbase.init(initOptions);
const db = app.database();
const _ = db.command;

const COLLECTIONS = {
  users: 'users',
  assessments: 'assessments',
  throttle: 'auth_throttle',
  usage: 'usage_daily',
  feedbackThreads: 'feedback_threads',
  feedbackMessages: 'feedback_messages',
  contents: 'contents',
};

async function getOne(collection, where) {
  const res = await db.collection(collection).where(where).limit(1).get();
  return (res && res.data && res.data[0]) || null;
}

async function getById(collection, id) {
  if (!id) return null;
  return getOne(collection, { _id: id });
}

// 注意：@cloudbase/node-sdk 的 add/set/update 直接接收文档对象，
// 不要再包一层 { data }（那是 wx-server-sdk 的写法）。
async function addDoc(collection, data) {
  const res = await db.collection(collection).add(data);
  return (res && (res.id || res._id)) || null;
}

async function setDoc(collection, id, data) {
  return db.collection(collection).doc(id).set(data);
}

async function updateDoc(collection, id, data) {
  return db.collection(collection).doc(id).update(data);
}

async function removeDoc(collection, id) {
  return db.collection(collection).doc(id).remove();
}

async function removeWhere(collection, where) {
  return db.collection(collection).where(where).remove();
}

async function updateWhere(collection, where, data) {
  const res = await db.collection(collection).where(where).update(data);
  if (!res) return 0;
  if (typeof res.updated === 'number') return res.updated;
  if (res.stats && typeof res.stats.updated === 'number') return res.stats.updated;
  return 0;
}

async function query(collection, where, options = {}) {
  const { orderBy, order = 'desc', limit = 200 } = options;
  let q = db.collection(collection);
  if (where && Object.keys(where).length > 0) q = q.where(where);
  if (orderBy) q = q.orderBy(orderBy, order);
  if (limit) q = q.limit(limit);
  const res = await q.get();
  return (res && res.data) || [];
}

async function queryPage(collection, where, options = {}) {
  const { orderBy, order = 'desc', limit = 20, skip = 0 } = options;
  let q = db.collection(collection);
  if (where && Object.keys(where).length > 0) q = q.where(where);
  if (orderBy) q = q.orderBy(orderBy, order);
  if (skip > 0) q = q.skip(skip);
  if (limit) q = q.limit(limit);
  const res = await q.get();
  return (res && res.data) || [];
}

async function count(collection, where) {
  let q = db.collection(collection);
  if (where && Object.keys(where).length > 0) q = q.where(where);
  const res = await q.count();
  return (res && res.total) || 0;
}

function missingCollection(err) {
  const msg = String((err && err.message) || '');
  return Boolean(err && (err.code === -502005 || err.code === 'DATABASE_COLLECTION_NOT_EXIST'))
    || /not exist|does not exist|不存在/i.test(msg);
}

// 集合不存在时自动创建：新功能上线前不会因为集合缺失而报错
async function ensureCollection(name) {
  try {
    await db.collection(name).limit(1).get();
    return;
  } catch (err) {
    if (!missingCollection(err)) return;
  }
  try {
    await db.createCollection(name);
  } catch (err) {
    // 并发下可能已被其他实例创建，忽略
  }
}

module.exports = {
  app,
  db,
  _,
  COLLECTIONS,
  getOne,
  getById,
  addDoc,
  setDoc,
  updateDoc,
  removeDoc,
  removeWhere,
  updateWhere,
  query,
  queryPage,
  count,
  ensureCollection,
};

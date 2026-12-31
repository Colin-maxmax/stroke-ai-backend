'use strict';

const {
  _, COLLECTIONS, getOne, setDoc, updateDoc, query, count, ensureCollection,
} = require('./db');
const { errors } = require('./errors');
const { isAdmin } = require('./auth');

const DAY_MS = 24 * 60 * 60 * 1000;
// 云南/北京时间固定 UTC+8，不依赖服务器时区
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_SIZE = 300;
const MAX_PAGES = 40;

function beijingDateStr(ms) {
  const d = new Date((ms == null ? Date.now() : ms) + BEIJING_OFFSET_MS);
  return d.toISOString().slice(0, 10);
}

function dateToMs(dateStr) {
  return Date.parse(`${dateStr}T00:00:00.000Z`) - BEIJING_OFFSET_MS;
}

function addDays(dateStr, days) {
  return beijingDateStr(dateToMs(dateStr) + days * DAY_MS);
}

function normalizeDate(value, fallback) {
  const s = value == null ? '' : String(value).trim();
  return DATE_RE.test(s) ? s : fallback;
}

function eachDate(from, to) {
  const out = [];
  let cur = from;
  let guard = 0;
  while (cur <= to && guard < 800) {
    out.push(cur);
    cur = addDays(cur, 1);
    guard += 1;
  }
  return out;
}

function isMissingCollection(err) {
  const msg = String((err && err.message) || '');
  return (err && (err.code === -502005 || err.code === 'DATABASE_COLLECTION_NOT_EXIST'))
    || /not exist|does not exist|不存在/i.test(msg);
}

// 云开发单次查询上限 1000 条，这里按 _id 游标翻页取全量
async function queryAll(collection, where) {
  const all = [];
  let lastId = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const condition = Object.assign({}, where);
    if (lastId) condition._id = _.gt(lastId);
    let items;
    try {
      items = await query(collection, condition, {
        limit: PAGE_SIZE,
        orderBy: '_id',
        order: 'asc',
      });
    } catch (err) {
      // 集合尚未创建（还没有任何埋点数据）时按空处理
      if (isMissingCollection(err)) break;
      throw err;
    }
    if (!items.length) break;
    all.push(...items);
    lastId = items[items.length - 1]._id;
    if (items.length < PAGE_SIZE) break;
  }
  return all;
}

function emptyBucket() {
  return { users: new Set(), opens: 0, assessUsers: new Set(), assessments: 0 };
}

function summarize(bucket) {
  return {
    users: bucket.users.size,
    opens: bucket.opens,
    assessmentUsers: bucket.assessUsers.size,
    assessments: bucket.assessments,
  };
}

async function trackUsage(user) {
  const date = beijingDateStr();
  const now = new Date().toISOString();
  const id = `${date}_${user._id}`;
  try {
    await ensureCollection(COLLECTIONS.usage);
    const existing = await getOne(COLLECTIONS.usage, { _id: id });
    if (existing) {
      await updateDoc(COLLECTIONS.usage, id, { opens: _.inc(1), lastAt: now });
    } else {
      await setDoc(COLLECTIONS.usage, id, {
        date,
        ownerId: user._id,
        opens: 1,
        createdAt: now,
        lastAt: now,
      });
    }
  } catch (err) {
    // 埋点失败不影响用户使用
    console.warn('trackUsage failed:', err && err.message);
  }
  return { date };
}

async function adminStats(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');

  const today = beijingDateStr();
  const to = normalizeDate(payload.to, today);
  const from = normalizeDate(payload.from, addDays(to, -29));
  if (from > to) throw errors.invalid('开始日期不能晚于结束日期');

  const monthStart = `${today.slice(0, 7)}-01`;
  const last3Start = addDays(today, -2);
  const yesterday = addDays(today, -1);

  // 一次查询同时覆盖「自定义区间」和固定统计周期，避免重复请求
  const queryFrom = [from, monthStart, last3Start, yesterday, today].sort()[0];
  const queryTo = [to, today].sort().pop();
  const rangeStart = dateToMs(queryFrom);
  const rangeEnd = dateToMs(queryTo) + DAY_MS - 1;

  const [usageDocs, assessmentDocs, totalUsers, totalAssessments] = await Promise.all([
    queryAll(COLLECTIONS.usage, { date: _.gte(queryFrom).and(_.lte(queryTo)) }),
    queryAll(COLLECTIONS.assessments, {
      createdAt: _.gte(new Date(rangeStart).toISOString()).and(_.lte(new Date(rangeEnd).toISOString())),
    }),
    count(COLLECTIONS.users, {}),
    count(COLLECTIONS.assessments, {}),
  ]);

  const allDays = eachDate(queryFrom, queryTo);
  const buckets = {};
  allDays.forEach((d) => { buckets[d] = emptyBucket(); });

  usageDocs.forEach((doc) => {
    const bucket = buckets[doc.date];
    if (!bucket) return;
    if (doc.ownerId) bucket.users.add(doc.ownerId);
    bucket.opens += Number(doc.opens) || 0;
  });

  assessmentDocs.forEach((doc) => {
    const date = beijingDateStr(Date.parse(doc.createdAt || doc.date));
    const bucket = buckets[date];
    if (!bucket) return;
    bucket.assessments += 1;
    // 评估人数单独统计，不混入「使用人数」，否则历史评估（无打开埋点）会让人数大于次数
    if (doc.ownerId) bucket.assessUsers.add(doc.ownerId);
  });

  const aggregate = (list) => {
    const merged = emptyBucket();
    list.forEach((d) => {
      const b = buckets[d];
      if (!b) return;
      b.users.forEach((u) => merged.users.add(u));
      b.assessUsers.forEach((u) => merged.assessUsers.add(u));
      merged.opens += b.opens;
      merged.assessments += b.assessments;
    });
    return summarize(merged);
  };

  const seriesDays = eachDate(from, to);
  const series = seriesDays.map((d) => Object.assign({ date: d }, summarize(buckets[d] || emptyBucket())));

  return {
    range: { from, to, days: seriesDays.length },
    totals: {
      users: totalUsers,
      assessments: totalAssessments,
    },
    periods: {
      today: Object.assign({ from: today, to: today }, summarize(buckets[today] || emptyBucket())),
      yesterday: Object.assign({ from: yesterday, to: yesterday }, summarize(buckets[yesterday] || emptyBucket())),
      last3: Object.assign({ from: last3Start, to: today }, aggregate(eachDate(last3Start, today))),
      month: Object.assign({ from: monthStart, to: today }, aggregate(eachDate(monthStart, today))),
      custom: Object.assign({ from, to }, aggregate(seriesDays)),
    },
    series,
  };
}

module.exports = {
  trackUsage,
  adminStats,
  beijingDateStr,
};

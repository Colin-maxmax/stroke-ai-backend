'use strict';

const {
  db, _, COLLECTIONS, getOne, getById, addDoc, removeWhere, query, queryPage, count,
} = require('./db');
const { errors } = require('./errors');
const { computeRisk, MODEL_INFO } = require('./risk');
const { validateAssessment } = require('./validate');
const { isAdmin } = require('./auth');

const RISK_LEVELS = ['低风险', '中风险', '高风险', '极低风险'];
const SOURCE_WEB = 'web';
const SOURCE_MP = 'miniprogram';

function nowIso() {
  return new Date().toISOString();
}

function sourceOf(user) {
  return user && user.source === SOURCE_MP ? SOURCE_MP : SOURCE_WEB;
}

function mapDoc(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return {
    id: _id,
    ...rest,
    riskFactors: Array.isArray(rest.riskFactors) ? rest.riskFactors : [],
    date: rest.date || rest.createdAt || null,
  };
}

function ownerFields(user) {
  return {
    ownerId: user._id,
    ownerName: user.displayName || user.username || '用户',
    assessedBy: user.username || user.displayName || '用户',
  };
}

function hasClinicalData(record) {
  return Number(record.systolicBP) > 0
    && Number(record.diastolicBP) > 0
    && Number(record.avgGlucoseLevel) > 0;
}

function sanitizeLegacyResult(record, fallbackRisk) {
  const level = RISK_LEVELS.includes(record.riskLevel) ? record.riskLevel : fallbackRisk.riskLevel;
  let probability = record.probability == null ? fallbackRisk.probability : String(record.probability).replace('%', '').trim();
  if (!Number.isFinite(Number(probability))) probability = fallbackRisk.probability;
  else probability = Number(probability).toFixed(1);

  const score = Number(record.riskScore);
  const riskFactors = Array.isArray(record.riskFactors)
    ? record.riskFactors.map((item) => String(item).slice(0, 50)).filter(Boolean).slice(0, 30)
    : fallbackRisk.riskFactors;

  return {
    riskScore: Number.isFinite(score) ? Math.round(score * 10) / 10 : fallbackRisk.riskScore,
    riskLevel: level,
    probability,
    riskFactors,
    modelInfo: record.modelInfo && typeof record.modelInfo === 'object'
      ? { ...MODEL_INFO, ...record.modelInfo }
      : { ...MODEL_INFO },
  };
}

function sanitizeProbability(value) {
  const p = String(value == null ? '' : value).replace('%', '').trim();
  if (!Number.isFinite(Number(p))) return null;
  return Math.min(100, Math.max(0, Number(p))).toFixed(1);
}

function sanitizeRiskFactors(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item).slice(0, 50)).filter(Boolean).slice(0, 30)
    : [];
}

function buildCreateDoc(user, data, source, rawData) {
  const now = nowIso();
  const useFrontend = !!rawData
    && rawData.riskSource === 'randomForest'
    && RISK_LEVELS.includes(rawData.riskLevel);

  let base;
  let riskLevel;
  let probability;
  let riskFactors;
  let modelInfo;

  if (useFrontend) {
    base = { ...data };
    const h = Number(data.height);
    const w = Number(data.weight);
    base.bmi = (h && w && h > 0 && w > 0)
      ? Math.round((w / ((h / 100) ** 2)) * 10) / 10
      : null;
    riskLevel = rawData.riskLevel;
    probability = sanitizeProbability(rawData.probability);
    riskFactors = sanitizeRiskFactors(rawData.riskFactors);
    modelInfo = { ...MODEL_INFO, algorithm: '随机森林（前端）' };
  } else {
    const computed = computeRisk(data);
    base = computed.input;
    riskLevel = computed.riskLevel;
    probability = computed.probability;
    riskFactors = computed.riskFactors;
    modelInfo = computed.modelInfo;
  }

  return {
    ...base,
    heartDisease: base.heartDiseaseType !== '0',
    riskLevel,
    probability,
    riskFactors,
    modelInfo,
    notes: base.notes || '',
    date: now,
    createdAt: now,
    ...ownerFields(user),
    source: source || sourceOf(user),
    clientRequestId: null,
    legacyKey: null,
  };
}

async function createAssessment(user, payload = {}) {
  const rawData = payload.data || {};
  const data = validateAssessment(rawData, { loose: false });
  const clientRequestId = payload.clientRequestId == null
    ? ''
    : String(payload.clientRequestId).slice(0, 80);

  if (clientRequestId) {
    const existing = await getOne(COLLECTIONS.assessments, {
      ownerId: user._id,
      clientRequestId,
    });
    if (existing) return mapDoc(existing);
  }

  // 账号密码登录的小程序用户，user.source 仍是 web；这里以客户端上报为准
  const clientSource = payload.clientSource === SOURCE_MP ? SOURCE_MP : null;
  const doc = buildCreateDoc(user, data, clientSource, rawData);
  doc.clientRequestId = clientRequestId || null;

  const id = await addDoc(COLLECTIONS.assessments, doc);
  return mapDoc({ _id: id, ...doc });
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildListWhere(user, payload = {}) {
  const where = {};
  if (!isAdmin(user)) where.ownerId = user._id;

  const riskLevel = payload.riskLevel ? String(payload.riskLevel) : '';
  if (riskLevel) where.riskLevel = riskLevel;

  const source = payload.source ? String(payload.source) : '';
  if (source) where.source = source;

  const keyword = payload.keyword ? String(payload.keyword).trim().slice(0, 30) : '';
  if (keyword) {
    where.patientName = db.RegExp({ regexp: escapeRegex(keyword), options: 'i' });
  }

  // 日期按北京时间当天 00:00 ~ 23:59:59 换算成 UTC 比较
  const fromMs = payload.from ? Date.parse(`${payload.from}T00:00:00+08:00`) : NaN;
  const toMs = payload.to ? Date.parse(`${payload.to}T23:59:59.999+08:00`) : NaN;
  if (Number.isFinite(fromMs) && Number.isFinite(toMs)) {
    where.createdAt = _.gte(new Date(fromMs).toISOString()).and(_.lte(new Date(toMs).toISOString()));
  } else if (Number.isFinite(fromMs)) {
    where.createdAt = _.gte(new Date(fromMs).toISOString());
  } else if (Number.isFinite(toMs)) {
    where.createdAt = _.lte(new Date(toMs).toISOString());
  } else if (payload.since) {
    const since = String(payload.since);
    if (!Number.isNaN(Date.parse(since))) where.createdAt = _.gte(since);
  }

  return where;
}

async function listAssessments(user, payload = {}) {
  const where = buildListWhere(user, payload);
  // 游标取查询前的时间：查询开始后新写入的记录下次一定还能被 since 查到
  const serverTime = nowIso();

  if (payload.page != null) {
    const page = Math.max(1, parseInt(payload.page, 10) || 1);
    const pageSize = Math.min(Math.max(parseInt(payload.pageSize || 20, 10) || 20, 1), 100);
    const [items, total] = await Promise.all([
      queryPage(COLLECTIONS.assessments, where, {
        orderBy: 'createdAt',
        order: 'desc',
        limit: pageSize,
        skip: (page - 1) * pageSize,
      }),
      count(COLLECTIONS.assessments, where),
    ]);
    return { items: items.map(mapDoc), total, page, pageSize, serverTime };
  }

  const limit = Math.min(Math.max(parseInt(payload.limit || 200, 10) || 200, 1), 500);
  const [items, total] = await Promise.all([
    query(COLLECTIONS.assessments, where, { orderBy: 'createdAt', order: 'desc', limit }),
    count(COLLECTIONS.assessments, where),
  ]);

  return {
    items: items.map(mapDoc),
    total,
    serverTime,
  };
}

async function deleteAssessments(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const ids = Array.isArray(payload.ids)
    ? payload.ids.map((id) => String(id)).filter(Boolean).slice(0, 500)
    : [];
  if (!ids.length) throw errors.invalid('缺少要删除的记录');
  await removeWhere(COLLECTIONS.assessments, { _id: _.in(ids) });
  return { removed: ids.length };
}

async function deleteAssessment(user, payload = {}) {
  const id = payload.id == null ? '' : String(payload.id);
  if (!id) throw errors.invalid('缺少评估记录 ID');

  const doc = await getById(COLLECTIONS.assessments, id);
  if (!doc) throw errors.notFound('评估记录不存在');
  if (!isAdmin(user) && doc.ownerId !== user._id) {
    throw errors.forbidden('只能删除自己的评估记录');
  }

  await removeWhere(COLLECTIONS.assessments, { _id: id });
  return { id };
}

async function removeInBatches(where) {
  let removed = 0;
  for (let round = 0; round < 100; round += 1) {
    const items = await query(COLLECTIONS.assessments, where, {
      limit: 100,
      orderBy: 'createdAt',
      order: 'asc',
    });
    if (!items.length) break;
    const ids = items.map((item) => item._id);
    await removeWhere(COLLECTIONS.assessments, { _id: _.in(ids) });
    removed += ids.length;
    if (ids.length < 100) break;
  }
  return removed;
}

async function clearAssessments(user, payload = {}) {
  const clearAll = isAdmin(user) && payload.scope === 'all';
  if (clearAll && payload.confirm !== 'CLEAR_ALL') {
    throw errors.invalid('清空全部数据需要确认参数 confirm=CLEAR_ALL');
  }

  const where = clearAll ? { _id: _.exists(true) } : { ownerId: user._id };
  const removed = await removeInBatches(where);
  return { removed };
}

function legacyKeyFor(user, source, record, index) {
  const legacyId = record.legacyId != null
    ? String(record.legacyId)
    : (record.id != null ? String(record.id) : `${record.date || ''}_${record.patientName || ''}_${index}`);
  return `${source}:${user._id}:${legacyId}`;
}

function legacyDate(record) {
  if (!record.date) return nowIso();
  const parsed = new Date(record.date);
  return Number.isNaN(parsed.getTime()) ? nowIso() : parsed.toISOString();
}

async function importAssessments(user, payload = {}) {
  const records = Array.isArray(payload.records) ? payload.records.slice(0, 200) : [];
  if (!records.length) throw errors.invalid('没有可导入的记录（单次最多 200 条）');

  const source = payload.source === SOURCE_MP || sourceOf(user) === SOURCE_MP ? SOURCE_MP : SOURCE_WEB;
  const prepared = records.map((record, index) => {
    const legacyKey = legacyKeyFor(user, source, record || {}, index);
    return { record: record || {}, legacyKey };
  });

  const legacyKeys = prepared.map((item) => item.legacyKey);
  const existing = await query(COLLECTIONS.assessments, {
    ownerId: user._id,
    legacyKey: _.in(legacyKeys),
  }, { limit: 500 });
  const existingKeys = new Set(existing.map((item) => item.legacyKey));

  let imported = 0;
  let skipped = existingKeys.size;
  let failed = 0;

  for (const item of prepared) {
    if (existingKeys.has(item.legacyKey)) continue;
    const record = item.record;

    try {
      const basics = validateAssessment(record, { loose: true });
      const date = legacyDate(record);
      let risk;
      if (hasClinicalData(record)) {
        const computed = computeRisk(record);
        risk = {
          riskScore: computed.riskScore,
          riskLevel: computed.riskLevel,
          probability: computed.probability,
          riskFactors: computed.riskFactors,
          modelInfo: computed.modelInfo,
        };
      } else {
        // 小程序旧记录只保存了结果，没有原始临床字段：保留原结果，避免重算后失真
        risk = sanitizeLegacyResult(record, computeRisk({}));
      }

      const doc = {
        ...basics,
        heartDisease: basics.heartDiseaseType !== '0',
        ...risk,
        date,
        createdAt: date,
        ...ownerFields(user),
        source,
        clientRequestId: null,
        legacyKey: item.legacyKey,
      };

      await addDoc(COLLECTIONS.assessments, doc);
      existingKeys.add(item.legacyKey);
      imported += 1;
    } catch (err) {
      failed += 1;
      console.error('import record failed:', item.legacyKey, err.message);
    }
  }

  return { imported, skipped, failed, total: records.length };
}

module.exports = {
  createAssessment,
  listAssessments,
  deleteAssessment,
  deleteAssessments,
  clearAssessments,
  importAssessments,
  mapDoc,
};

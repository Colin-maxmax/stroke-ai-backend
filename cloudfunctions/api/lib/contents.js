'use strict';

const {
  COLLECTIONS, getById, addDoc, updateDoc, removeDoc, query, ensureCollection,
} = require('./db');
const { errors } = require('./errors');
const { isAdmin } = require('./auth');

const MAX_TITLE = 60;
const MAX_SUMMARY = 120;
const MAX_BODY = 2000;
const MAX_ITEMS = 200;
const DAILY_COUNT = 2;

const TYPES = ['运动', '饮食', '科普', '用药安全', '医保政策', '急救', '复查'];
const TAGS = ['通用', '高血压', '糖尿病', '血脂异常', '吸烟', '肥胖', '缺乏运动', '卒中史', '心脏病', '家族史', '高龄'];
const RISK_LEVELS = ['低风险', '中风险', '高风险'];
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function isMissingCollection(err) {
  const msg = String((err && err.message) || '');
  return (err && (err.code === -502005 || err.code === 'DATABASE_COLLECTION_NOT_EXIST'))
    || /not exist|does not exist|不存在/i.test(msg);
}

async function safeQuery(collection, where, options) {
  try {
    return await query(collection, where, options);
  } catch (err) {
    if (isMissingCollection(err)) return [];
    throw err;
  }
}

function cleanText(value, max) {
  if (value == null) return '';
  return String(value)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
    .slice(0, max);
}

function pickList(value, allowed) {
  if (!Array.isArray(value)) return [];
  const out = [];
  value.forEach((item) => {
    const s = String(item);
    if (allowed.includes(s) && !out.includes(s)) out.push(s);
  });
  return out;
}

function mapContent(doc) {
  return {
    id: doc._id,
    title: doc.title || '',
    summary: doc.summary || '',
    body: doc.body || '',
    type: doc.type || '科普',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    riskLevels: Array.isArray(doc.riskLevels) ? doc.riskLevels : [],
    enabled: doc.enabled !== false,
    createdAt: doc.createdAt || '',
    updatedAt: doc.updatedAt || '',
  };
}

/* ---------- 管理端：内容 CRUD ---------- */

async function saveContent(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');

  const title = cleanText(payload.title, MAX_TITLE);
  if (!title) throw errors.invalid('请填写标题');
  const body = cleanText(payload.body, MAX_BODY);
  if (!body) throw errors.invalid('请填写正文');
  const summary = cleanText(payload.summary, MAX_SUMMARY) || body.replace(/\s+/g, ' ').slice(0, 60);
  const type = TYPES.includes(payload.type) ? payload.type : '科普';
  let tags = pickList(payload.tags, TAGS);
  if (!tags.length) tags = ['通用'];
  const riskLevels = pickList(payload.riskLevels, RISK_LEVELS);
  const enabled = payload.enabled !== false;
  const now = new Date().toISOString();
  const id = payload.id == null ? '' : String(payload.id);

  await ensureCollection(COLLECTIONS.contents);

  if (id) {
    const existing = await getById(COLLECTIONS.contents, id);
    if (!existing) throw errors.notFound('内容不存在');
    await updateDoc(COLLECTIONS.contents, id, {
      title, summary, body, type, tags, riskLevels, enabled,
      updatedAt: now,
      updatedBy: user._id,
    });
    return { id };
  }

  const doc = {
    title, summary, body, type, tags, riskLevels, enabled,
    createdAt: now,
    updatedAt: now,
    createdBy: user._id,
  };
  const newId = await addDoc(COLLECTIONS.contents, doc);
  return { id: newId };
}

async function listContents(user) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const items = await safeQuery(COLLECTIONS.contents, {}, {
    orderBy: 'updatedAt',
    order: 'desc',
    limit: MAX_ITEMS,
  });
  return { items: items.map(mapContent) };
}

async function deleteContent(user, payload = {}) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  const id = payload.id == null ? '' : String(payload.id);
  if (!id) throw errors.invalid('缺少内容 ID');
  await ensureCollection(COLLECTIONS.contents);
  try {
    await removeDoc(COLLECTIONS.contents, id);
  } catch (err) {
    // 已被删除时忽略
  }
  return { ok: true };
}

/* ---------- 示例内容 ---------- */

const DEFAULT_CONTENTS = [
  {
    title: '高血压：在家测血压的正确方法',
    summary: '测前静坐 5 分钟，选对袖带和姿势，记录数值。',
    type: '科普',
    tags: ['高血压'],
    body: '1. 测量前先安静休息 5 分钟，不要刚运动、吸烟或喝浓茶、咖啡。\n'
      + '2. 坐在有靠背的椅子上，双脚平放，手臂与心脏同高，袖带绑在上臂并松紧适中。\n'
      + '3. 每次测 2-3 遍，间隔 1 分钟，记录平均值。\n'
      + '4. 建议每天早晚各测一次，把记录带给医生看。\n'
      + '5. 如果血压明显升高并伴有头痛、胸闷、视物模糊等不适，请及时就医。\n'
      + '本内容仅供健康科普参考，用药和降压目标请遵医嘱。',
  },
  {
    title: '每天 10 分钟：中老年人居家活动',
    summary: '从温和的拉伸和原地活动开始，量力而行。',
    type: '运动',
    tags: ['缺乏运动', '肥胖', '通用'],
    body: '1. 原地踏步或慢走 3 分钟，热身。\n'
      + '2. 坐姿抬腿、扶椅深蹲（量力而行）各 8-10 次。\n'
      + '3. 上肢伸展：双手上举、扩胸、转肩各 8 次。\n'
      + '4. 结束前慢走 2 分钟放松。\n'
      + '每周累计 150 分钟中等强度活动即可，如快走、骑车、打太极。运动时如出现胸闷、头晕、心慌，请立即停止并休息，必要时就医。\n'
      + '本内容仅供健康科普参考，具体运动方案请结合自身情况咨询医生。',
  },
  {
    title: '低盐饮食：每天食盐不超过 5 克',
    summary: '少盐少油，用天然调味替代一部分盐。',
    type: '饮食',
    tags: ['高血压'],
    body: '1. 成人每天食盐建议不超过 5 克（大约一啤酒瓶盖）。\n'
      + '2. 留意隐形盐：酱油、咸菜、腊肉、加工食品、方便面里都含不少盐。\n'
      + '3. 可以用葱、姜、蒜、醋、柠檬汁、香料来提味，减少对盐的依赖。\n'
      + '4. 多吃新鲜蔬果和全谷物，少吃高糖、高脂食物。\n'
      + '本内容仅供健康科普参考，饮食调整请结合自身疾病在医生指导下进行。',
  },
  {
    title: '戒烟，从定一个戒烟日开始',
    summary: '设定日期、清理烟具、告诉家人朋友一起帮忙。',
    type: '科普',
    tags: ['吸烟'],
    body: '1. 给自己定一个明确的戒烟日，提前清理香烟、打火机和烟灰缸。\n'
      + '2. 告诉家人朋友你在戒烟，请他们提醒和支持。\n'
      + '3. 烟瘾来时先拖 10 分钟：喝水、散步、嚼无糖口香糖，多数烟瘾会慢慢过去。\n'
      + '4. 尽量避开经常吸烟的场合，少喝酒。\n'
      + '5. 如果烟瘾很重，可到戒烟门诊咨询医生，是否需要使用戒烟辅助药物。\n'
      + '本内容仅供健康科普参考，具体戒烟方案请咨询医生。',
  },
  {
    title: '血糖偏高，饮食上怎么安排',
    summary: '主食粗细搭配，少喝含糖饮料，规律进餐。',
    type: '饮食',
    tags: ['糖尿病'],
    body: '1. 主食定量，粗细搭配，可用部分燕麦、糙米、杂豆代替精细米面。\n'
      + '2. 多吃非淀粉类蔬菜，水果适量，选择两餐之间吃。\n'
      + '3. 少喝含糖饮料和果汁，少吃糕点、糖果。\n'
      + '4. 规律进餐，避免暴饮暴食；配合规律运动。\n'
      + '5. 按医嘱监测血糖和复查糖化血红蛋白，不要自行调整降糖药。\n'
      + '本内容仅供健康科普参考，具体饮食和用药方案请遵医嘱。',
  },
  {
    title: '出现这些症状，立即拨打 120',
    summary: '突然口角歪斜、肢体无力、言语不清，别等症状缓解。',
    type: '急救',
    tags: ['通用', '卒中史'],
    riskLevels: ['中风险', '高风险'],
    body: '中风 120：\n'
      + '1 看一张脸：让患者微笑或龇牙，看口角是否歪斜、面部是否不对称。\n'
      + '2 查两只胳膊：让患者平举双臂，看是否有一侧无力、下垂。\n'
      + '0 聆听语言：让患者说一句简单的话，听是否含糊不清、表达困难。\n'
      + '出现任意一项，立即拨打 120，记录症状最早出现的时间或最后看起来正常的时间。\n'
      + '不要等待症状自行缓解，不要喂水喂药，不要自行开车送医。',
  },
  {
    title: '用药安全：阿司匹林不能自己随便吃',
    summary: '出血性卒中和部分情况不适合用，需由医生评估。',
    type: '用药安全',
    tags: ['通用', '卒中史', '心脏病'],
    body: '1. 阿司匹林等抗血小板药并不是人人都要吃，是否使用需要医生根据病史、检查结果评估。\n'
      + '2. 怀疑卒中时不要自行服用阿司匹林，因为出血性卒中会加重出血。\n'
      + '3. 正在服用抗凝药或抗血小板药的患者，就医时请主动告知医生。\n'
      + '4. 不要自行停药或换药，调整用药请先咨询医生。\n'
      + '本内容仅供用药安全科普参考，不能替代医生的处方和用药建议。',
  },
  {
    title: '惠民保和医保，能帮我们什么',
    summary: '了解基本医保和普惠型补充医保的作用，按需参保。',
    type: '医保政策',
    tags: ['通用'],
    body: '1. 基本医保（职工医保 / 城乡居民医保）是基础保障，看病时请带上医保凭证。\n'
      + '2. 惠民保是面向当地参保人的普惠型补充医疗保险，通常保费较低、对既往症有不同程度约定，具体保障范围以当地当年产品条款为准。\n'
      + '3. 是否参保、如何报销请通过当地医保部门或官方渠道了解，谨防第三方虚假宣传。\n'
      + '4. 参保前请仔细阅读保障责任、免赔额和报销比例，不要轻信“什么都能报”。\n'
      + '本内容仅供健康保障科普参考，具体政策以当地医保部门和官方发布为准。',
  },
  {
    title: '中风或 TIA 后，为什么要按时复测',
    summary: '有过中风或短暂性脑缺血发作的人，复发风险更高。',
    type: '复查',
    tags: ['卒中史'],
    body: '1. 有过中风、短暂性脑缺血发作（TIA）的人，再次发生卒中的风险更高，需要长期管理。\n'
      + '2. 按医嘱规律复诊，控制血压、血糖、血脂，规范用药。\n'
      + '3. 可以定期在小程序里重新评估，了解风险变化。\n'
      + '4. 再次出现口角歪斜、肢体无力、言语不清等症状，立即拨打 120。\n'
      + '本内容仅供健康科普参考，复诊和用药请遵医嘱。',
  },
  {
    title: '血脂异常：复查与日常饮食',
    summary: '少吃饱和脂肪，规律复查血脂，遵医嘱用药。',
    type: '科普',
    tags: ['血脂异常'],
    body: '1. 减少肥肉、动物内脏、油炸食品和反式脂肪的摄入。\n'
      + '2. 多吃蔬菜、水果、全谷物和适量鱼类、豆类。\n'
      + '3. 按医生建议定期复查血脂，了解低密度脂蛋白胆固醇（LDL-C）的变化。\n'
      + '4. 需要用药时遵医嘱服用调脂药，不要自行停药。\n'
      + '本内容仅供健康科普参考，血脂管理请遵医嘱。',
  },
  {
    title: '脑卒中家族史，意味着什么',
    summary: '家人有中风史，更要管理好血压、血糖和生活方式。',
    type: '科普',
    tags: ['家族史'],
    body: '1. 亲属中有脑卒中患者的人，发生卒中的风险相对更高一些。\n'
      + '2. 遗传不能改变，但血压、血糖、血脂、吸烟、体重、运动等可以及早干预。\n'
      + '3. 建议定期体检，关注血压、血糖、血脂，保持健康饮食和规律运动。\n'
      + '4. 出现突然口角歪斜、肢体无力、言语不清等症状，立即拨打 120。\n'
      + '本内容仅供健康科普参考，请结合自身情况咨询医生。',
  },
  {
    title: '60 岁以上，更要留意这些信号',
    summary: '年龄是卒中危险因素之一，规律体检、出现症状及时就医。',
    type: '科普',
    tags: ['高龄', '通用'],
    body: '1. 年龄越大，脑卒中风险越高；同时常合并高血压、糖尿病等慢病。\n'
      + '2. 建议定期测量血压、血糖、血脂，按医嘱复诊。\n'
      + '3. 保持规律作息和适度活动，注意保暖，避免情绪大起大落。\n'
      + '4. 突然口角歪斜、单侧肢体无力或麻木、言语不清、视物模糊、剧烈头痛，立即拨打 120。\n'
      + '本内容仅供健康科普参考，具体健康管理请咨询医生。',
  },
  {
    title: '心脏病（房颤/心梗）与卒中风险',
    summary: '房颤等心脏问题会增加血栓风险，需按医嘱规范治疗。',
    type: '科普',
    tags: ['心脏病'],
    body: '1. 房颤、心梗等心脏疾病会增加血栓形成和脑卒中的风险。\n'
      + '2. 房颤患者是否需要抗凝，应由医生评估后决定，不要自行停药。\n'
      + '3. 定期复查心电图、心脏相关检查，控制血压、血糖、血脂。\n'
      + '4. 出现心悸、胸闷、突发肢体无力或言语不清，及时就医或拨打 120。\n'
      + '本内容仅供健康科普参考，治疗和用药请遵医嘱。',
  },
];

async function seedContents(user) {
  if (!isAdmin(user)) throw errors.forbidden('需要管理员权限');
  await ensureCollection(COLLECTIONS.contents);
  const existing = await safeQuery(COLLECTIONS.contents, {}, { limit: 1 });
  if (existing.length) return { inserted: 0 };
  const now = new Date().toISOString();
  for (const item of DEFAULT_CONTENTS) {
    await addDoc(COLLECTIONS.contents, {
      ...item,
      summary: item.summary || item.body.replace(/\s+/g, ' ').slice(0, 60),
      riskLevels: item.riskLevels || [],
      enabled: true,
      createdAt: now,
      updatedAt: now,
      createdBy: user._id,
    });
  }
  return { inserted: DEFAULT_CONTENTS.length };
}

/* ---------- 小程序端：今日推荐 ---------- */

function beijingDate(ms) {
  const d = new Date((ms == null ? Date.now() : ms) + BEIJING_OFFSET_MS);
  return d.toISOString().slice(0, 10);
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// 把最近一次评估转成内容标签
function tagsFromAssessment(a) {
  const tags = new Set();
  if (!a) return tags;
  const text = Array.isArray(a.riskFactors) ? a.riskFactors.map(String).join(' ') : '';
  const hit = (re) => re.test(text);
  if (a.hypertension || hit(/高血压/)) tags.add('高血压');
  if (a.diabetes || Number(a.avgGlucoseLevel) >= 7 || hit(/糖尿病/)) tags.add('糖尿病');
  if (a.hyperlipidemia || hit(/血脂/)) tags.add('血脂异常');
  if (a.smoking || a.smokingStatus === '目前吸烟' || hit(/吸烟/)) tags.add('吸烟');
  if (a.overweight || hit(/超重|肥胖/)) tags.add('肥胖');
  if (a.lackExercise || a.exerciseFrequency === '无运动' || a.exerciseFrequency === '少量运动' || hit(/运动缺乏/)) tags.add('缺乏运动');
  if (a.strokeHistory || a.tiaHistory || hit(/中风|TIA|短暂性脑缺血/)) tags.add('卒中史');
  if ((a.heartDiseaseType && a.heartDiseaseType !== '0') || hit(/心脏|房颤|心梗/)) tags.add('心脏病');
  if ((a.strokeFamilyHistory && a.strokeFamilyHistory !== '0') || hit(/家族/)) tags.add('家族史');
  if (Number(a.age) >= 60) tags.add('高龄');
  return tags;
}

async function dailyContent(user) {
  const date = beijingDate();
  await ensureCollection(COLLECTIONS.contents);
  const all = await safeQuery(COLLECTIONS.contents, {}, { limit: MAX_ITEMS });
  const enabled = all.filter((doc) => doc.enabled !== false);
  if (!enabled.length) {
    return { date, hasAssessment: false, riskLevel: '', userTags: [], items: [] };
  }

  let latest = null;
  try {
    const list = await query(COLLECTIONS.assessments, { ownerId: user._id }, {
      orderBy: 'createdAt',
      order: 'desc',
      limit: 1,
    });
    latest = list[0] || null;
  } catch (err) {
    latest = null;
  }

  const userTags = tagsFromAssessment(latest);
  const level = latest && latest.riskLevel ? String(latest.riskLevel) : '';
  const hasAssessment = Boolean(latest);

  const candidates = [];
  enabled.forEach((doc) => {
    const tags = Array.isArray(doc.tags) ? doc.tags : [];
    const levels = Array.isArray(doc.riskLevels) ? doc.riskLevels : [];
    const specific = tags.filter((t) => t !== '通用');

    if (!hasAssessment) {
      // 未评估：只推通用内容
      if (levels.length) return;
      if (specific.length && !tags.includes('通用')) return;
      candidates.push({ doc, matched: false, score: 1 });
      return;
    }

    if (levels.length && level && !levels.includes(level)) return;

    const overlap = specific.filter((t) => userTags.has(t)).length;
    if (specific.length && overlap === 0) {
      if (!tags.includes('通用')) return;
      candidates.push({ doc, matched: false, score: 1 });
      return;
    }

    let score = 10 + overlap * 5;
    if (tags.includes('通用')) score += 1;
    if (levels.length && levels.includes(level)) score += 3;
    candidates.push({ doc, matched: true, score });
  });

  const withOrder = candidates.map((c) => ({
    ...c,
    order: hashStr(`${date}|${user._id || ''}|${c.doc._id}`),
  }));
  const sortByOrder = (a, b) => a.order - b.order;
  const matchedList = withOrder.filter((c) => c.matched).sort(sortByOrder);
  const genericList = withOrder.filter((c) => !c.matched).sort(sortByOrder);

  const picked = [];
  if (matchedList.length) {
    picked.push(matchedList[0]);
    if (matchedList.length > 1) picked.push(matchedList[1]);
    else if (genericList.length) picked.push(genericList[0]);
  } else {
    genericList.slice(0, DAILY_COUNT).forEach((c) => picked.push(c));
  }

  return {
    date,
    hasAssessment,
    riskLevel: level,
    userTags: [...userTags],
    items: picked.map((c) => {
      const mapped = mapContent(c.doc);
      return {
        ...mapped,
        matched: c.matched,
      };
    }),
  };
}

// 小程序端：按类型查看已启用的公开内容（如「医保政策」）
async function publicContents(user, payload = {}) {
  const type = payload && payload.type ? String(payload.type) : '';
  await ensureCollection(COLLECTIONS.contents);
  const all = await safeQuery(COLLECTIONS.contents, {}, { limit: MAX_ITEMS });
  const items = all
    .filter((doc) => doc.enabled !== false && (!type || doc.type === type))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .map(mapContent);
  return { items };
}

module.exports = {
  TYPES,
  TAGS,
  RISK_LEVELS,
  dailyContent,
  publicContents,
  listContents,
  saveContent,
  deleteContent,
  seedContents,
};

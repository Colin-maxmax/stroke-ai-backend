'use strict';

const https = require('https');
const { errors } = require('./errors');
const { query, COLLECTIONS } = require('./db');

const MAX_QUESTION = 300;

// 优先 DeepSeek 官方，其次阿里云百炼（两者都是 OpenAI 兼容接口）
function provider() {
  const deepseekKey = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (deepseekKey) {
    return {
      host: 'api.deepseek.com',
      path: '/v1/chat/completions',
      key: deepseekKey,
      model: String(process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim(),
      label: 'DeepSeek',
    };
  }

  const bailianKey = String(process.env.BAILIAN_API_KEY || process.env.DASHSCOPE_API_KEY || '').trim();
  if (bailianKey) {
    return {
      host: 'dashscope.aliyuncs.com',
      path: '/compatible-mode/v1/chat/completions',
      key: bailianKey,
      model: String(process.env.BAILIAN_MODEL || 'deepseek-v3').trim(),
      label: '百炼',
    };
  }

  throw errors.internal('AI 助手未配置，请联系管理员');
}

function postJson(host, path, headers, bodyText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks) }));
    });
    req.setTimeout(timeoutMs || 45000, () => req.destroy(new Error('AI 请求超时')));
    req.on('error', reject);
    req.end(bodyText);
  });
}

async function latestAssessment(ownerId) {
  try {
    const items = await query(COLLECTIONS.assessments, { ownerId }, {
      limit: 1,
      orderBy: 'createdAt',
      order: 'desc',
    });
    return items[0] || null;
  } catch (err) {
    return null;
  }
}

function buildSystemPrompt(assessment) {
  let prompt = [
    '你是一位面向中老年用户的健康科普助手，语言亲切、通俗、简短。',
    '回答要求：',
    '1. 每次回答控制在 200 字以内，多用短句，避免专业术语堆砌。',
    '2. 只做健康科普和生活方式建议，不做诊断、不开具处方、不承诺疗效。',
    '3. 如果涉及紧急症状（突然口角歪斜、肢体无力、言语不清、剧烈头痛等），第一时间提醒立即拨打 120。',
    '4. 不知道或不确定的内容，直接说明并建议咨询医生，不要编造。',
    '5. 不要输出 Markdown 标记，用纯文本分段。',
    '6. 结合上文对话理解用户的问题，指代不明时优先按上文理解。',
  ].join('\n');

  if (assessment) {
    const factors = Array.isArray(assessment.riskFactors) && assessment.riskFactors.length
      ? assessment.riskFactors.join('、')
      : '未记录';
    prompt += '\n\n该用户最近一次自评信息（仅供回答参考，不要直接复述全部）：'
      + `\n- 年龄：${assessment.age || '未知'} 岁`
      + `\n- 风险等级：${assessment.riskLevel || '未知'}`
      + `\n- 患病概率：${assessment.probability == null ? '未知' : assessment.probability + '%'}`
      + `\n- 主要风险因素：${factors}`;
  } else {
    prompt += '\n\n该用户还没有评估记录，可以提供通用建议，并建议先完成一次自评。';
  }

  return prompt;
}

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 500) }))
    .filter((m) => m.content)
    .slice(-10);
}

async function chat(user, question, history) {
  const content = String(question == null ? '' : question).trim();
  if (!content) throw errors.invalid('请输入问题');
  if (content.length > MAX_QUESTION) throw errors.invalid('问题太长了，请精简后再问');

  const cfg = provider();
  const assessment = await latestAssessment(user._id);
  const previous = sanitizeHistory(history);

  const bodyText = JSON.stringify({
    model: cfg.model,
    messages: [
      { role: 'system', content: buildSystemPrompt(assessment) },
      ...previous,
      { role: 'user', content },
    ],
    temperature: 0.7,
    max_tokens: 800,
  });

  let result;
  try {
    result = await postJson(cfg.host, cfg.path, {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.key}`,
      Host: cfg.host,
    }, bodyText, 45000);
  } catch (err) {
    console.error('AI request failed:', err.message);
    throw errors.internal('AI 服务暂时不可用，请稍后重试');
  }

  let json;
  try {
    json = JSON.parse(result.buffer.toString('utf8'));
  } catch (err) {
    console.error('AI bad response:', result.status, result.buffer.slice(0, 200).toString('utf8'));
    throw errors.internal(`AI 服务返回异常（HTTP ${result.status}）`);
  }

  if (json.error) {
    const code = json.error.code || 'Unknown';
    const message = json.error.message || '';
    console.error('AI error:', code, message);
    if (/model/i.test(code) || /model/i.test(message)) {
      throw errors.internal('AI 模型不可用，请检查模型配置');
    }
    if (result.status === 401 || /invalid.*key|unauthor/i.test(message)) {
      throw errors.internal('AI 密钥无效，请联系管理员');
    }
    throw errors.internal(`AI 服务异常（${code}）`);
  }

  const answer = json.choices && json.choices[0] && json.choices[0].message
    ? String(json.choices[0].message.content || '').trim()
    : '';

  if (!answer) throw errors.internal('AI 没有返回内容，请稍后重试');

  return { answer };
}

module.exports = { chat };

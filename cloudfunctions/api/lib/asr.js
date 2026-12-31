'use strict';

const crypto = require('crypto');
const https = require('https');
const { errors } = require('./errors');

const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const ALLOWED_FORMATS = ['mp3', 'wav', 'm4a', 'ogg-opus', 'speex', 'silk'];

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmac(key, value) {
  return crypto.createHmac('sha256', key).update(value, 'utf8').digest();
}

function post(host, path, headers, bodyText) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks) }));
    });
    req.setTimeout(20000, () => req.destroy(new Error('语音识别超时')));
    req.on('error', reject);
    req.end(bodyText);
  });
}

// 腾讯云一句话识别（SentenceRecognition，TC3-HMAC-SHA256）
async function tencentRecognize(audioBase64, format, dataLen) {
  const secretId = String(process.env.TENCENT_SECRET_ID || '').trim();
  const secretKey = String(process.env.TENCENT_SECRET_KEY || '').trim();
  if (!secretId || !secretKey) {
    throw errors.internal('语音识别未配置，请联系管理员');
  }

  const host = 'asr.tencentcloudapi.com';
  const service = 'asr';
  const action = 'SentenceRecognition';
  const version = '2019-06-14';
  const region = process.env.TENCENT_ASR_REGION || 'ap-guangzhou';
  const contentType = 'application/json; charset=utf-8';

  const payload = JSON.stringify({
    ProjectId: 0,
    SubServiceType: 2,
    EngSerViceType: '16k_zh',
    SourceType: 1,
    VoiceFormat: format,
    Data: audioBase64,
    DataLen: dataLen,
    WordInfo: 0,
  });

  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const credentialScope = `${date}/${service}/tc3_request`;

  const canonicalRequest = [
    'POST',
    '/',
    '',
    `content-type:${contentType}\nhost:${host}\n`,
    'content-type;host',
    sha256Hex(payload),
  ].join('\n');

  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`TC3${secretKey}`, date);
  const kService = hmac(kDate, service);
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, `
    + `SignedHeaders=content-type;host, Signature=${signature}`;

  let result;
  try {
    result = await post(host, '/', {
      'Content-Type': contentType,
      Host: host,
      Authorization: authorization,
      'X-TC-Action': action,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': version,
      'X-TC-Region': region,
    }, payload);
  } catch (err) {
    console.error('Tencent ASR request failed:', err.message);
    throw errors.internal('语音识别服务暂时不可用');
  }

  let json;
  try {
    json = JSON.parse(result.buffer.toString('utf8'));
  } catch (err) {
    console.error('Tencent ASR bad response:', result.status, result.buffer.slice(0, 200).toString('utf8'));
    throw errors.internal(`语音识别失败（HTTP ${result.status}）`);
  }

  const resp = json.Response || {};
  if (resp.Error) {
    const code = resp.Error.Code || 'Unknown';
    const detail = resp.Error.Message || '';
    console.error('Tencent ASR error:', code, detail);
    if (code.indexOf('AuthFailure') === 0) {
      const brief = detail ? `：${detail.slice(0, 80)}` : '';
      throw errors.internal(`语音识别鉴权失败（${code}）${brief}`);
    }
    if (code.indexOf('NoFreeAmount') !== -1
      || code.indexOf('ServiceIsolate') !== -1
      || code.indexOf('UserNotRegistered') !== -1
      || code.indexOf('ResourceInsufficient') !== -1
      || code.indexOf('UnsupportedOperation') === 0) {
      throw errors.internal('语音识别服务未开通或免费额度已用完，请先在腾讯云控制台开通');
    }
    if (code.indexOf('Silence') !== -1 || code.indexOf('ErrorSilence') !== -1) {
      return { text: '' };
    }
    throw errors.internal(`语音识别失败（${code}）`);
  }

  const text = typeof resp.Result === 'string' ? resp.Result.trim() : '';
  return { text };
}

async function recognize(input = {}) {
  const raw = String(input.audio == null ? '' : input.audio).replace(/^data:[^,]*,/, '').trim();
  if (!raw) throw errors.invalid('没有可识别的语音');
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(raw)) throw errors.invalid('音频数据格式不正确');

  const format = String(input.format || 'mp3').toLowerCase();
  if (!ALLOWED_FORMATS.includes(format)) throw errors.invalid('不支持的音频格式');

  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) throw errors.invalid('音频数据为空');
  if (buffer.length > MAX_AUDIO_BYTES) throw errors.invalid('录音太长，请缩短后重试');

  const base64 = buffer.toString('base64');
  return tencentRecognize(base64, format, buffer.length);
}

module.exports = { recognize };

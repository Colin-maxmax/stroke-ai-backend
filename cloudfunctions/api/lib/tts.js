'use strict';

const crypto = require('crypto');
const https = require('https');
const { errors } = require('./errors');

const MAX_TEXT = 140;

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
    req.setTimeout(15000, () => req.destroy(new Error('语音合成超时')));
    req.on('error', reject);
    req.end(bodyText);
  });
}

// ---------- 腾讯云语音合成（TextToVoice，TC3-HMAC-SHA256） ----------
async function tencentSynthesize(content) {
  // 复制粘贴时常带入空格或换行，这里统一清洗
  const secretId = String(process.env.TENCENT_SECRET_ID || '').trim();
  const secretKey = String(process.env.TENCENT_SECRET_KEY || '').trim();

  const host = 'tts.tencentcloudapi.com';
  const service = 'tts';
  const action = 'TextToVoice';
  const version = '2019-08-23';
  const region = process.env.TENCENT_TTS_REGION || 'ap-guangzhou';
  const contentType = 'application/json; charset=utf-8';

  const payload = JSON.stringify({
    Text: content,
    SessionId: `tts-${Date.now()}`,
    Volume: 0,
    Speed: 0,
    ProjectId: 0,
    ModelType: 1,
    VoiceType: parseInt(process.env.TENCENT_TTS_VOICE || '1001', 10),
    PrimaryLanguage: 1,
    SampleRate: 16000,
    Codec: 'mp3',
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
    console.error('Tencent TTS request failed:', err.message);
    throw errors.internal('语音合成服务暂时不可用');
  }

  let json;
  try {
    json = JSON.parse(result.buffer.toString('utf8'));
  } catch (err) {
    console.error('Tencent TTS bad response:', result.status, result.buffer.slice(0, 200).toString('utf8'));
    throw errors.internal(`语音合成失败（HTTP ${result.status}）`);
  }

  const resp = json.Response || {};
  if (resp.Error) {
    const code = resp.Error.Code || 'Unknown';
    const detail = resp.Error.Message || '';
    console.error('Tencent TTS error:', code, detail);
    if (code.indexOf('AuthFailure') === 0) {
      const brief = detail ? `：${detail.slice(0, 80)}` : '';
      throw errors.internal(`语音鉴权失败（${code}）${brief}`);
    }
    if (code.indexOf('NoFreeAmount') !== -1 || code.indexOf('ResourceInsufficient') !== -1) {
      throw errors.internal('语音合成免费额度已用完，请联系管理员');
    }
    if (code.indexOf('ServiceIsolate') !== -1 || code.indexOf('NotActivated') !== -1) {
      throw errors.internal('语音合成服务未开通，请先在腾讯云控制台开通');
    }
    if (code.indexOf('UnsupportedOperation') === 0) {
      const brief = detail ? `：${detail.slice(0, 80)}` : '';
      throw errors.internal(`语音合成失败（${code}）${brief}`);
    }
    throw errors.internal(`语音合成失败（${code}）`);
  }
  if (!resp.Audio) throw errors.internal('语音合成失败（返回中没有音频）');

  return { audio: resp.Audio, format: 'mp3', provider: 'tencent' };
}

// ---------- 阿里云语音合成（可选回退） ----------
function aliyunSign(stringToSign, secret) {
  return crypto.createHmac('sha1', secret).update(stringToSign).digest('base64');
}

async function aliyunSynthesize(content) {
  const appkey = String(process.env.TTS_APPKEY || '').trim();
  const keyId = String(process.env.ALIYUN_ACCESS_KEY_ID || process.env.ACCESS_KEY_ID || '').trim();
  const keySecret = String(process.env.ALIYUN_ACCESS_KEY_SECRET || process.env.ACCESS_KEY_SECRET || '').trim();
  if (!appkey || !keyId || !keySecret) {
    throw errors.internal('语音播报未配置，请联系管理员');
  }

  const host = 'nls-meta.cn-shanghai.aliyuncs.com';
  const path = '/rest/tts/v1/convert';
  const bodyText = JSON.stringify({
    appkey,
    text: content,
    format: 'mp3',
    voice: 'xiaomei',
    volume: 50,
    speech_rate: 0,
    pitch_rate: 0,
    sample_rate: 16000,
  });

  const date = new Date().toUTCString();
  const signature = aliyunSign(`POST\napplication/json\n${date}\n${path}`, keySecret);

  let result;
  try {
    result = await post(host, path, {
      'Content-Type': 'application/json',
      Date: date,
      Authorization: `Dataplus ${keyId}:${signature}`,
      Host: host,
    }, bodyText);
  } catch (err) {
    console.error('Aliyun TTS request failed:', err.message);
    throw errors.internal('语音合成服务暂时不可用');
  }

  if (result.status !== 200 || !result.buffer || !result.buffer.length) {
    console.error('Aliyun TTS error:', result.status, result.buffer.slice(0, 200).toString('utf8'));
    throw errors.internal('语音合成失败，请稍后重试');
  }

  return {
    audio: result.buffer.toString('base64'),
    format: 'mp3',
    provider: 'aliyun',
  };
}

async function synthesize(text) {
  const content = String(text == null ? '' : text).trim().slice(0, MAX_TEXT);
  if (!content) throw errors.invalid('没有可播报的内容');

  if (process.env.TENCENT_SECRET_ID && process.env.TENCENT_SECRET_KEY) {
    return tencentSynthesize(content);
  }
  return aliyunSynthesize(content);
}

module.exports = { synthesize };

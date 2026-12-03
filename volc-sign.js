/**
 * 火山引擎 AK/SK 签名（HMAC-SHA256，V4 风格）。
 *
 * 即梦走的是火山引擎视觉智能平台的 OpenAPI，所有请求都得带签名，且签名
 * 覆盖 query、body 的 sha256 和时间戳，任何一项不一致就 403。这里只实现
 * 够用的一条路径：POST + JSON body + 固定 service/region。
 *
 * @module dsh-ai-video-studio/volc-sign
 */
import { createHash, createHmac } from 'node:crypto';

const SERVICE = 'cv';
const ALGORITHM = 'HMAC-SHA256';

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmac(key, msg) {
  return createHmac('sha256', key).update(msg, 'utf8').digest();
}

/** RFC 3986 编码，火山要求 '/' 在 path 里不编码，但 query 里要编码。 */
function enc(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * @param {object} opts
 * @param {'GET'|'POST'} opts.method
 * @param {string} opts.host          例：visual.volcengineapi.com
 * @param {string} opts.path          例：/
 * @param {Record<string,string>} opts.query
 * @param {object} [opts.body]        对象，内部会 JSON.stringify
 * @param {string} opts.accessKeyId
 * @param {string} opts.secretAccessKey
 * @param {string} [opts.region]
 * @param {string} [opts.service]
 * @param {Date}   [opts.now]
 * @returns {{ queryString: string, headers: Record<string,string> }}
 */
export function volcSign({ method, host, path, query, body, accessKeyId, secretAccessKey, region = 'cn-north-1', service = SERVICE, now = new Date() }) {
  const xDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261202T122500Z
  const shortDate = xDate.slice(0, 8);
  const payload = body === undefined ? '' : JSON.stringify(body);
  const bodyHash = sha256Hex(payload);

  const canonicalQuery = Object.keys(query)
    .filter((k) => query[k] !== undefined && query[k] !== '')
    .sort()
    .map((k) => `${enc(k)}=${enc(String(query[k]))}`)
    .join('&');

  const headers = {
    'content-type': 'application/json',
    host,
    'x-content-sha256': bodyHash,
    'x-date': xDate
  };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((k) => `${k}:${headers[k]}\n`)
    .join('');

  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join('\n');
  const credentialScope = `${shortDate}/${region}/${service}/request`;
  const stringToSign = [ALGORITHM, xDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(secretAccessKey, shortDate);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  headers.authorization = `${ALGORITHM} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  delete headers.host; // host 由 fetch 自己加，重复带会被拒

  return { queryString: canonicalQuery, headers };
}

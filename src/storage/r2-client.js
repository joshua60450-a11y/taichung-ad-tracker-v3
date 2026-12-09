import crypto from 'node:crypto';

/**
 * Zero-dependency Native AWS Signature Version 4 (SigV4) Client for Cloudflare R2.
 * Uses only Node.js built-in `node:crypto` and `fetch`.
 */

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacSha256Hex(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

/**
 * Formats a Date into AWS SigV4 amzDate (YYYYMMDDTHHMMSSZ) and dateStamp (YYYYMMDD).
 */
export function formatAmzDates(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // e.g. 20261209T030000Z
    dateStamp: iso.slice(0, 8), // e.g. 20261209
  };
}

/**
 * RFC 3986 URI encoding per S3 SigV4 specification (preserves `/` separators across segments).
 */
export function encodeS3Key(key) {
  return String(key)
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');
}

/**
 * Computes AWS Signature V4 headers for a Cloudflare R2 S3-compatible request.
 */
export function signR2Request({
  method,
  accountId,
  bucket,
  key,
  accessKeyId,
  secretAccessKey,
  body = Buffer.alloc(0),
  contentType = null,
  region = 'auto',
  service = 's3',
  date = new Date(),
}) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const encodedKey = encodeS3Key(key);
  const canonicalUri = `/${encodeURIComponent(bucket)}/${encodedKey}`;
  const { amzDate, dateStamp } = formatAmzDates(date);
  const payloadHash = sha256Hex(body);

  const headerMap = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) {
    headerMap['content-type'] = contentType;
  }

  const sortedHeaderNames = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedHeaderNames
    .map((name) => `${name}:${String(headerMap[name]).trim()}\n`)
    .join('');
  const signedHeaders = sortedHeaderNames.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    '', // canonical query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256Hex(kSigning, stringToSign);

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: authorization,
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }

  return {
    url: `https://${host}${canonicalUri}`,
    headers,
    signature,
    canonicalRequest,
    stringToSign,
  };
}

/**
 * Cloudflare R2 client supporting PutObject and HeadObject via native SigV4.
 */
export class R2Client {
  constructor(r2Config, { fetchImpl = globalThis.fetch } = {}) {
    if (!r2Config?.enabled) {
      throw new Error('R2Client requires complete R2 configuration');
    }
    this.accountId = r2Config.accountId;
    this.accessKeyId = r2Config.accessKeyId;
    this.secretAccessKey = r2Config.secretAccessKey;
    this.bucket = r2Config.bucket;
    this.publicUrl = r2Config.publicUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  getPublicObjectUrl(key) {
    return `${this.publicUrl}/${encodeS3Key(key)}`;
  }

  async headObject(key) {
    const signed = signR2Request({
      method: 'HEAD',
      accountId: this.accountId,
      bucket: this.bucket,
      key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
    });
    return res.ok;
  }

  async putObject(key, buffer, contentType = 'application/octet-stream') {
    const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const signed = signR2Request({
      method: 'PUT',
      accountId: this.accountId,
      bucket: this.bucket,
      key,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      body: payload,
      contentType,
    });
    const res = await this.fetchImpl(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: payload,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`R2 PutObject failed (${res.status}) for ${key}: ${errText.slice(0, 300)}`);
    }
    return {
      key,
      publicUrl: this.getPublicObjectUrl(key),
      etag: res.headers?.get?.('etag') || null,
      size: payload.length,
    };
  }
}

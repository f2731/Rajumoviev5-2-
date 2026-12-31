const { cleanTempFiles } = require('../kaiflib/cleaner');
const { kaif_getGlobalAutoForward, kaif_saveMessage } = require('../kaiflib/database');

async function getMovieSenderName(sessionId = 'Kaif-Md-V6') {
    try {
        if (process.env.MOVIE_SENDER_NAME && process.env.MOVIE_SENDER_NAME.trim()) {
            return process.env.MOVIE_SENDER_NAME.trim();
        }
        const cfg = await kaif_getGlobalAutoForward(sessionId);
        if (cfg?.movieSenderName && cfg.movieSenderName.trim()) {
            return cfg.movieSenderName.trim();
        }
    } catch (e) {}
    return '';
}
/**
 *  👑
 * Movie & Direct-Cloud Downloader Plugin
 * Features:
 * - Dynamic SSRmovies mirror resolution (auto-tracks ssrmovies.com redirects)
 * - 2-Stage interactive session: Search results -> Quality options -> On-demand fresh download
 * - In-chat document delivery up to 2GB on WhatsApp
 * - Fallback high-speed direct Google CDN link
 * - Support for both .movie 1/2/3 and standalone numeric replies 1/2/3
 * Developed for Kaif (ixxkaif) & @KaifxChaudhary-dev
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Readable, Transform, pipeline } = require('stream');
const { URL } = require('url');
const config = require('../kaif');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function normalizeTargetJid(str) {
    if (!str) return null;
    str = String(str).trim();
    if (!str) return null;
    if (str.endsWith('@g.us') || str.endsWith('@s.whatsapp.net') || str.endsWith('@newsletter') || str.endsWith('@lid')) {
        return str;
    }
    const digits = str.replace(/\D/g, '');
    if (!digits) return null;
    if (digits.startsWith('03') && digits.length === 11) {
        return '92' + digits.slice(1) + '@s.whatsapp.net';
    }
    if (digits.startsWith('0') && digits.length === 11) {
        return '92' + digits.slice(1) + '@s.whatsapp.net';
    }
    if (digits.length >= 15) {
        return digits + '@g.us';
    }
    if (digits.length >= 7) {
        return digits + '@s.whatsapp.net';
    }
    return null;
}

// In-memory store for active movie sessions per chat
const activeMovieSessions = new Map();

// Helper to check if chat has active movie session (used by index.js for standalone number replies)
function hasActiveSession(origin) {
    if (!origin || !activeMovieSessions.has(origin)) return false;
    const session = activeMovieSessions.get(origin);
    if (!session || !session.timestamp) return false;
    if (Date.now() - session.timestamp > 10 * 60 * 1000) {
        activeMovieSessions.delete(origin);
        return false;
    }
    return true;
}

function getSessionTimestamp(origin) {
    if (!hasActiveSession(origin)) return 0;
    return activeMovieSessions.get(origin)?.timestamp || 0;
}

// Auto-expiry interval for stale sessions (10 minute TTL)
setInterval(() => {
    const now = Date.now();
    for (const [origin, session] of activeMovieSessions.entries()) {
        if (session && session.timestamp && (now - session.timestamp > 10 * 60 * 1000)) {
            activeMovieSessions.delete(origin);
        }
    }
}, 3 * 60 * 1000).unref();

const mirrorRefererMap = new Map();
function setMirrorReferer(url, referer) {
    if (!url || !referer) return;
    if (mirrorRefererMap.size > 200) {
        const firstKey = mirrorRefererMap.keys().next().value;
        if (firstKey) mirrorRefererMap.delete(firstKey);
    }
    mirrorRefererMap.set(url, referer);
}
function getMirrorReferer(url) {
    if (!url) return '';
    return mirrorRefererMap.get(url) || (/uploadflix\./i.test(url) ? 'https://1uploadflix.net/' : '');
}

// -----------------------------------------------------------------------------
// FILEBEE / FILEPRESS (G-Drive) RESOLVER
// Link-shortener pages like filebee.xyz/file/<id>, filebee.live/file/<id> or
// new*.filepress.*/file/<id> are JavaScript SPAs — they never stream video and
// return HTTP 403 to a plain GET. They redirect to a single FilePress origin
// which exposes a small JSON API:
//   GET  <origin>/api/file/get/<id>        -> file metadata + downloadOptions
//   POST <origin>/api/file/downlaod/        -> { id, method } => download token / redirect
//   POST <origin>/api/file/downlaod2/       -> { id: <token>, method } => [direct urls]
// Supported public (no-login) methods:
//   indexDownlaod    -> Google index URL (often dead on older files -> 404 page)
//   dotFlixDownlaod  -> DotFlix share page -> POST /api/extract-download => direct URL
// -----------------------------------------------------------------------------
const filebeeResolvedMeta = new Map();
let cachedFilepressOrigin = '';
let cachedFilepressOriginAt = 0;

function parseFilebeeUrl(inputUrl) {
    if (!inputUrl || typeof inputUrl !== 'string') return null;
    const m = inputUrl.match(/^https?:\/\/([^/]+)\/file\/([a-f0-9]{24})/i);
    if (!m) return null;
    if (!/filebee|filepress/i.test(m[1])) return null;
    return { host: m[1], id: m[2] };
}

function isFilebeeUrl(inputUrl) {
    return !!parseFilebeeUrl(inputUrl);
}

function rememberFilebeeMeta(directUrl, meta) {
    if (!directUrl || !meta) return;
    if (filebeeResolvedMeta.size > 200) {
        const firstKey = filebeeResolvedMeta.keys().next().value;
        if (firstKey) filebeeResolvedMeta.delete(firstKey);
    }
    filebeeResolvedMeta.set(directUrl, meta);
}

async function filebeeJsonRequest(url, { method = 'GET', body = null, referer = '', origin = '', timeoutMs = 10000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method,
            redirect: 'follow',
            signal: controller.signal,
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                ...(referer ? { 'Referer': referer } : {}),
                ...(origin ? { 'Origin': origin } : {}),
                ...(body ? { 'Content-Type': 'application/json' } : {})
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        return { statusCode: res.status, finalUrl: res.url || url, json };
    } finally {
        clearTimeout(timer);
    }
}

function pickFilebeeUrl(data) {
    if (!data) return null;
    if (typeof data === 'string') return /^https?:\/\//i.test(data) ? data : null;
    if (Array.isArray(data)) {
        for (const item of data) {
            const u = pickFilebeeUrl(item);
            if (u) return u;
        }
        return null;
    }
    if (typeof data === 'object') {
        for (const key of ['downloadUrl', 'url', 'link', 'links', 'urls', 'data']) {
            const u = pickFilebeeUrl(data[key]);
            if (u) return u;
        }
    }
    return null;
}

// Verifies a candidate direct URL really returns media (dead index links return HTML 404 pages)
function verifyFilebeeDirectUrlViaCurl(url) {
    return new Promise((resolve) => {
        const marker = '__FBCHK__';
        const args = [
            '-g', '-s', '-L', '--max-time', '20',
            '-A', USER_AGENT,
            '-H', 'Accept: */*',
            '-H', 'Range: bytes=0-0',
            '-o', os.devNull,
            '-w', `${marker}%{http_code}|%{content_type}`,
            url
        ];
        execFile('curl', args, { timeout: 22000 }, (err, stdout) => {
            if (err) return resolve({ ok: false, error: err.message });
            const out = String(stdout || '');
            const idx = out.lastIndexOf(marker);
            const meta = idx >= 0 ? out.slice(idx + marker.length) : '';
            const [codeStr, ctRaw = ''] = meta.split('|');
            const code = parseInt(codeStr, 10);
            const ct = ctRaw.toLowerCase();
            const ok = (code === 200 || code === 206) && !ct.includes('text/html');
            resolve({ ok, error: `HTTP ${code || '?'}${ct ? ' ' + ct.split(';')[0] : ''}` });
        });
    });
}

async function verifyFilebeeDirectUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return { ok: false, meta: null, error: 'invalid url' };
    // NOTE: Google CDN drops Range requests on some mirrors (TLS socket reset), so only
    // send Range to non-Google hosts. Retry once because googleusercontent can reset
    // connections intermittently, then fall back to a curl probe (used for curl streaming).
    const isGoogle = /googleusercontent\.com/i.test(url);
    const attempts = isGoogle
        ? [{}, {}, {}]
        : [{ Range: 'bytes=0-0' }, {}, {}];
    let lastErr = 'verify failed';
    for (let i = 0; i < attempts.length; i++) {
        const extraHeaders = attempts[i];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        try {
            const res = await fetch(url, {
                method: 'GET',
                redirect: 'follow',
                signal: controller.signal,
                headers: {
                    'User-Agent': USER_AGENT,
                    'Accept': '*/*',
                    ...extraHeaders
                }
            });
            const ct = String(res.headers.get('content-type') || '').toLowerCase();
            const isMediaStatus = res.status === 200 || res.status === 206;
            const isHtml = ct.includes('text/html');
            const cl = parseInt(res.headers.get('content-length') || '', 10);
            const crMatch = String(res.headers.get('content-range') || '').match(/\/(\d+)\s*$/);
            try { if (res.body) await res.body.cancel(); } catch (e) {}
            if (!isMediaStatus || isHtml) {
                lastErr = `HTTP ${res.status}${ct ? ' ' + ct.split(';')[0] : ''}`;
                // A definitive HTTP error (404/403) will not improve with retries
                if (res.status === 403 || res.status === 404 || res.status === 410) break;
                continue;
            }
            let totalBytes = crMatch ? parseInt(crMatch[1], 10) : cl;
            if (isNaN(totalBytes) || totalBytes <= 0) totalBytes = 0;
            return { ok: true, meta: { fileName: null, fileSize: totalBytes > 0 ? formatByteSize(totalBytes) : 'Unknown' } };
        } catch (e) {
            lastErr = e?.cause?.code || e?.cause?.message || e?.message || 'network error';
            // Give a flaky TLS handshake a moment before retrying
            if (i < attempts.length - 1) await new Promise(r => setTimeout(r, 350));
        } finally {
            clearTimeout(timer);
        }
    }
    // Last resort: curl (also what downloadViaCurlToTemp uses for streaming)
    const curlCheck = await verifyFilebeeDirectUrlViaCurl(url);
    if (curlCheck.ok) {
        return { ok: true, meta: { fileName: null, fileSize: 'Unknown' } };
    }
    return { ok: false, meta: null, error: lastErr !== 'verify failed' ? lastErr : curlCheck.error };
}

async function resolveFilebeeMirror(linkUrl, diagNotes = null) {
    const pushDiag = (msg) => {
        if (Array.isArray(diagNotes) && diagNotes.length < 8 && msg) diagNotes.push(String(msg).slice(0, 90));
    };

    const parsed = parseFilebeeUrl(linkUrl);
    if (!parsed) throw new Error('Not a FileBee/FilePress file URL');

    let origin = `https://${parsed.host}`;
    // Follow alias domains (filebee.xyz / filebee.live -> new*.filepress.*) with 30-min origin cache
    if (/filebee/i.test(parsed.host) && cachedFilepressOrigin && (Date.now() - cachedFilepressOriginAt < 30 * 60 * 1000)) {
        origin = cachedFilepressOrigin;
    } else {
        try {
            const pageRes = await fetchUrl(`https://${parsed.host}/file/${parsed.id}`, { Referer: 'https://cinevood.college/' });
            if (pageRes?.finalUrl) {
                try {
                    origin = new URL(pageRes.finalUrl).origin;
                    if (/filepress/i.test(origin)) {
                        cachedFilepressOrigin = origin;
                        cachedFilepressOriginAt = Date.now();
                    }
                } catch (e) {}
            }
        } catch (e) {
            pushDiag(`filebee page: ${e.message}`);
        }
    }

    const filePageUrl = `${origin}/file/${parsed.id}`;
    const apiGetUrl = `${origin}/api/file/get/${parsed.id}`;
    const apiInitUrl = `${origin}/api/file/downlaod/`;
    const apiFinalUrl = `${origin}/api/file/downlaod2/`;

    const meta = { fileName: null, fileSize: 'Unknown' };
    let downloadOptions = {};
    try {
        const det = await filebeeJsonRequest(apiGetUrl, { referer: filePageUrl, origin });
        const d = det.json?.data || det.json || {};
        if (d && typeof d.name === 'string' && d.name.trim()) meta.fileName = d.name.trim();
        const sizeBytes = parseInt(d?.size, 10);
        if (!isNaN(sizeBytes) && sizeBytes > 0) meta.fileSize = formatByteSize(sizeBytes);
        if (d && d.downloadOptions && typeof d.downloadOptions === 'object') downloadOptions = d.downloadOptions;
    } catch (e) {
        pushDiag(`filebee meta: ${e.message}`);
    }

    // Two-step token download methods (POST /downlaod/ -> token, POST /downlaod2/ -> direct url(s))
    const tryTokenDownload = async (method, optionKey) => {
        if (downloadOptions[optionKey] === false) return null;
        const init = await filebeeJsonRequest(apiInitUrl, {
            method: 'POST',
            body: { id: parsed.id, method, captchaValue: '' },
            referer: filePageUrl,
            origin
        });
        if (init.json?.status !== true) return null;
        const tokenBody = init.json.data;
        const token = typeof tokenBody === 'string' ? tokenBody : pickFilebeeUrl(tokenBody);
        if (!token) return null;
        // Some methods return the final URL directly from step 1
        if (/^https?:\/\//i.test(token)) return token;
        const fin = await filebeeJsonRequest(apiFinalUrl, {
            method: 'POST',
            body: { id: token, method, captchaValue: '' },
            referer: filePageUrl,
            origin
        });
        if (fin.json?.status !== true) return null;
        return pickFilebeeUrl(fin.json.data);
    };
    const tryIndexDownload = () => tryTokenDownload('indexDownlaod', 'indexDownlaod');
    const tryGpixelDownload = () => tryTokenDownload('gpixelFastDownload', 'gpixelFastDownload');

    const tryDotFlixDownload = async () => {
        if (downloadOptions.dotFlixDownlaod === false) return null;
        const init = await filebeeJsonRequest(apiInitUrl, {
            method: 'POST',
            body: { id: parsed.id, method: 'dotFlixDownlaod', captchaValue: '' },
            referer: filePageUrl,
            origin
        });
        if (init.json?.status !== true) return null;
        const shareUrl = pickFilebeeUrl(init.json.data);
        if (!shareUrl) return null;

        const shareRes = await fetchUrl(shareUrl, { Referer: filePageUrl });
        const shareHtml = shareRes?.body || '';
        const extractApiM = shareHtml.match(/fetch\(\s*['"](https?:\/\/[^'"]+\/api\/extract-download)['"]/i);
        const codeM = shareHtml.match(/sharingCode\s*:\s*["']([A-Za-z0-9_-]{16,})["']/i);
        const pathCodeM = shareUrl.match(/\/share\/([A-Za-z0-9_-]{16,})/i);
        const extractApi = extractApiM ? extractApiM[1] : 'https://dt2.dotflix.website/api/extract-download';
        const sharingCode = codeM ? codeM[1] : (pathCodeM ? pathCodeM[1] : null);
        if (!sharingCode) return null;

        let shareOrigin = 'https://new3.dotflix.shop';
        try { shareOrigin = new URL(shareUrl).origin; } catch (e) {}
        const extracted = await filebeeJsonRequest(extractApi, {
            method: 'POST',
            body: { sharingCode, filepressProof: null },
            referer: shareUrl,
            origin: shareOrigin
        });
        if (extracted.json?.success !== true) return null;
        const direct = pickFilebeeUrl(extracted.json.downloadUrl);
        return direct && /^https?:\/\//i.test(direct) ? direct : null;
    };

    let directUrl = null;
    const attempts = [
        { label: 'index', run: tryIndexDownload, deadMsg: 'filebee index mirror dead' },
        { label: 'gpixel', run: tryGpixelDownload, deadMsg: 'filebee gpixel mirror dead' },
        { label: 'dotflix', run: tryDotFlixDownload, deadMsg: 'filebee dotflix mirror dead' }
    ];
    for (const attempt of attempts) {
        if (directUrl) break;
        try {
            const candUrl = await attempt.run();
            if (!candUrl) continue;
            const check = await verifyFilebeeDirectUrl(candUrl);
            if (check.ok) {
                directUrl = candUrl;
                if (check.meta?.fileSize && check.meta.fileSize !== 'Unknown') meta.fileSize = check.meta.fileSize;
                if (check.meta?.fileName && !meta.fileName) meta.fileName = check.meta.fileName;
            } else {
                pushDiag(`${attempt.deadMsg} (${check.error || 'unavailable'})`);
            }
        } catch (e) {
            pushDiag(`filebee ${attempt.label}: ${e.message}`);
        }
    }

    if (!directUrl) {
        const err = new Error('FileBee/FilePress mirrors are unavailable (index dead, DotFlix failed).');
        err._diagNotes = Array.isArray(diagNotes) ? diagNotes : [];
        throw err;
    }

    rememberFilebeeMeta(directUrl, meta);
    return { downloadUrl: directUrl, fileName: meta.fileName, fileSize: meta.fileSize };
}

function formatCookiesHeader(setCookieVal) {
    if (!setCookieVal) return '';
    const arr = Array.isArray(setCookieVal) ? setCookieVal : [String(setCookieVal)];
    return arr
        .flatMap(c => String(c || '').split(/,(?=\s*[^;=,\s]+=)/))
        .map(c => c.split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
}

function isCloudflareOrBlocked(statusCode, body = '') {
    if (statusCode === 403 || statusCode === 429 || statusCode === 503) return true;
    if (!body || typeof body !== 'string') return false;
    return /Just a moment\.\.\.|cf-browser-verification|Attention Required!\s*\|\s*Cloudflare/i.test(body);
}

function fetchTextViaCurl(targetUrl, headers = {}) {
    return new Promise((resolve, reject) => {
        const marker = '__CURL_META__';
        const args = ['-g', '-sS', '-L', '--max-time', '20', '--compressed', '-A', USER_AGENT, '-w', `\n${marker}%{http_code}|%{url_effective}`];
        for (const [k, v] of Object.entries(headers || {})) {
            if (v !== undefined && v !== null && String(v).trim() && !/^user-agent$/i.test(k) && !/^accept-encoding$/i.test(k)) {
                args.push('-H', `${k}: ${v}`);
            }
        }
        args.push(targetUrl);
        execFile('curl', args, { maxBuffer: 10 * 1024 * 1024, timeout: 22000 }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(stderr?.trim() || err.message));
            }
            const raw = String(stdout || '');
            const idx = raw.lastIndexOf(marker);
            let body = raw;
            let statusCode = 200;
            let finalUrl = targetUrl;
            if (idx !== -1) {
                body = raw.slice(0, idx).replace(/\r?\n$/, '');
                const meta = raw.slice(idx + marker.length).trim();
                const [codeStr, effUrl] = meta.split('|');
                const parsedCode = parseInt(codeStr, 10);
                if (!isNaN(parsedCode) && parsedCode > 0) statusCode = parsedCode;
                if (effUrl && effUrl.startsWith('http')) finalUrl = effUrl;
            }
            resolve({ statusCode, headers: {}, body, finalUrl });
        });
    });
}

async function fetchTextViaUndici(targetUrl, headers = {}) {
    if (typeof fetch !== 'function') {
        throw new Error('Global fetch API unavailable');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const reqHeaders = {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Upgrade-Insecure-Requests': '1',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'cross-site',
            ...headers
        };
        const res = await fetch(targetUrl, { method: 'GET', redirect: 'follow', signal: controller.signal, headers: reqHeaders });
        const body = await res.text();
        const hdrObj = {};
        res.headers.forEach((val, key) => { hdrObj[key.toLowerCase()] = val; });
        if (typeof res.headers.getSetCookie === 'function') {
            const setCookies = res.headers.getSetCookie();
            if (Array.isArray(setCookies) && setCookies.length > 0) {
                hdrObj['set-cookie'] = setCookies;
            }
        }
        return { statusCode: res.status, headers: hdrObj, body, finalUrl: res.url || targetUrl };
    } finally {
        clearTimeout(timer);
    }
}

function fetchUrlRaw(targetUrl, headers = {}, redirects = 10) {
    return new Promise((resolve, reject) => {
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        let u;
        try { u = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL: ' + targetUrl)); }
        const client = u.protocol === 'https:' ? https : http;
        const options = {
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            timeout: 15000,
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Accept-Encoding': 'gzip, deflate, br',
                'Upgrade-Insecure-Requests': '1',
                'Sec-Fetch-Dest': 'document',
                'Sec-Fetch-Mode': 'navigate',
                'Sec-Fetch-Site': 'cross-site',
                ...headers
            }
        };
        const req = client.request(options, (res) => {
            const cookies = formatCookiesHeader(res.headers['set-cookie']);
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                res.resume();
                const mergedCookie = [headers.Cookie, cookies].filter(Boolean).join('; ');
                return fetchUrlRaw(nextUrl, { ...headers, ...(mergedCookie ? { Cookie: mergedCookie } : {}) }, redirects - 1).then(resolve).catch(reject);
            }
            const enc = String(res.headers['content-encoding'] || '').toLowerCase();
            let stream = res;
            if (enc.includes('br')) {
                stream = res.pipe(zlib.createBrotliDecompress());
            } else if (enc.includes('gzip')) {
                stream = res.pipe(zlib.createGunzip());
            } else if (enc.includes('deflate')) {
                stream = res.pipe(zlib.createInflate());
            }
            const chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), finalUrl: targetUrl }));
            stream.on('error', (streamErr) => reject(streamErr));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out: ' + targetUrl)); });
        req.end();
    });
}

async function fetchUrl(targetUrl, headers = {}, redirects = 10) {
    let primaryRes = null;
    try {
        primaryRes = await fetchUrlRaw(targetUrl, headers, redirects);
        if (!isCloudflareOrBlocked(primaryRes.statusCode, primaryRes.body)) {
            return primaryRes;
        }
        console.warn(`[FETCH] Primary HTTPS blocked/challenged (${primaryRes.statusCode}) on ${targetUrl}, trying fetch() fallback...`);
    } catch (primaryErr) {
        console.warn(`[FETCH] Primary HTTPS failed on ${targetUrl}: ${primaryErr.message}, trying fetch() fallback...`);
    }

    try {
        const undiciRes = await fetchTextViaUndici(targetUrl, headers);
        if (!isCloudflareOrBlocked(undiciRes.statusCode, undiciRes.body)) {
            return undiciRes;
        }
        console.warn(`[FETCH] undici fetch() blocked/challenged (${undiciRes.statusCode}) on ${targetUrl}, trying curl fallback...`);
    } catch (undiciErr) {
        console.warn(`[FETCH] undici fetch() failed on ${targetUrl}: ${undiciErr.message}, trying curl fallback...`);
    }

    try {
        const curlRes = await fetchTextViaCurl(targetUrl, headers);
        if (curlRes && curlRes.body && !isCloudflareOrBlocked(curlRes.statusCode, curlRes.body)) {
            return curlRes;
        }
        if (curlRes && curlRes.body) return curlRes;
    } catch (curlErr) {
        console.warn(`[FETCH] curl fallback failed on ${targetUrl}: ${curlErr.message}`);
    }

    if (primaryRes) return primaryRes;
    throw new Error(`All HTTP fetch fallbacks failed for: ${targetUrl}`);
}

function fetchImageBuffer(targetUrl, redirects = 5) {
    return new Promise((resolve) => {
        if (!targetUrl || redirects <= 0) return resolve(null);
        let u;
        try { u = new URL(targetUrl); } catch (e) { return resolve(null); }
        const client = u.protocol === 'https:' ? https : http;
        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': u.origin,
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
            },
            timeout: 10000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                return fetchImageBuffer(next, redirects - 1).then(resolve).catch(() => resolve(null));
            }
            if (res.statusCode !== 200) {
                return resolve(null);
            }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                if (buf.length > 500) resolve(buf);
                else resolve(null);
            });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

function fetchMediaBuffer(targetUrl, timeoutMs = 25000, redirects = 5) {
    return new Promise((resolve) => {
        if (!targetUrl || redirects <= 0) return resolve(null);
        let u;
        try { u = new URL(targetUrl); } catch (e) { return resolve(null); }
        const client = u.protocol === 'https:' ? https : http;
        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': 'https://erfan-api.onrender.com/'
            },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                return fetchMediaBuffer(next, timeoutMs, redirects - 1).then(resolve).catch(() => resolve(null));
            }
            if (res.statusCode !== 200) return resolve(null);
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

function fetchJson(url, options = {}) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(url); } catch (e) { return resolve(null); }
        const client = u.protocol === 'https:' ? https : http;
        const req = client.get(url, {
            headers: {
                'User-Agent': USER_AGENT,
                ...options.headers
            },
            timeout: options.timeout || 8000
        }, (res) => {
            let d = ''; res.on('data', c => d += c);
            res.on('end', () => {
                try { resolve(JSON.parse(d)); } catch (e) { resolve(null); }
            });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

async function searchPosterByTitle(title) {
    if (!title) return null;
    const cleanTitle = title
        .replace(/\b(?:19|20)\d{2}\b.*$/, '')
        .replace(/\[.*?\]|\(.*?\)/g, '')
        .replace(/Season \d+|S\d+|EP\d+|Episode \d+/gi, '')
        .replace(/ORG|Hindi|Dual Audio|BluRay|Cleaned|WEB-DL|x264|x265|720p|1080p|480p/gi, '')
        .trim();
    if (!cleanTitle) return null;

    try {
        const matches = await searchSsrmovies(cleanTitle, false);
        if (matches && matches.length > 0) {
            for (const m of matches) {
                if (m.posterUrl) return m.posterUrl;
            }
        }
    } catch (e) {}

    // 2nd priority poster lookup: Cinevood
    try {
        const cineMatches = await searchCinevood(cleanTitle, false);
        if (cineMatches && cineMatches.length > 0) {
            for (const m of cineMatches) {
                if (m.posterUrl) return m.posterUrl;
            }
        }
    } catch (e) {}

    return null;
}


// -----------------------------------------------------------------------------
// DYNAMIC SSRMOVIES DOMAIN RESOLVER (Auto-follows ssrmovies.com redirects)
// -----------------------------------------------------------------------------
let cachedSsrBaseUrl = 'https://ssrmovies.com';
let ssrBaseUrlFetchedAt = 0;

async function getSsrmoviesBaseUrl() {
    const now = Date.now();
    if (cachedSsrBaseUrl && cachedSsrBaseUrl !== 'https://ssrmovies.com' && (now - ssrBaseUrlFetchedAt < 60 * 60 * 1000)) {
        return cachedSsrBaseUrl;
    }
    try {
        const { finalUrl } = await fetchUrl('https://ssrmovies.com');
        if (finalUrl) {
            const u = new URL(finalUrl);
            cachedSsrBaseUrl = `${u.protocol}//${u.host}`;
            ssrBaseUrlFetchedAt = now;
            console.log(`🎬 [SSRmovies] Resolved current active live domain: ${cachedSsrBaseUrl}`);
            return cachedSsrBaseUrl;
        }
    } catch (e) {
        console.warn('⚠️ [SSRmovies] Failed to resolve redirect from ssrmovies.com, using fallback:', e.message);
    }
    return cachedSsrBaseUrl || 'https://ssrmovies.com';
}

// -----------------------------------------------------------------------------
// DYNAMIC ROGMOVIES DOMAIN RESOLVER (Auto-follows rogmovies.beauty/boats redirects)
// -----------------------------------------------------------------------------
let cachedRogBaseUrl = 'https://rogmovies.boats';
let rogBaseUrlFetchedAt = 0;

async function getRogmoviesBaseUrl() {
    const now = Date.now();
    if (cachedRogBaseUrl && (now - rogBaseUrlFetchedAt < 60 * 60 * 1000)) {
        if (rogBaseUrlFetchedAt > 0) return cachedRogBaseUrl;
    }
    for (const seed of ['https://rogmovies.boats', 'https://rogmovies.beauty']) {
        try {
            const { finalUrl } = await fetchUrl(seed);
            if (finalUrl) {
                const u = new URL(finalUrl);
                cachedRogBaseUrl = `${u.protocol}//${u.host}`;
                rogBaseUrlFetchedAt = now;
                console.log(`🎬 [Rogmovies] Resolved current active live domain: ${cachedRogBaseUrl}`);
                return cachedRogBaseUrl;
            }
        } catch (e) { }
    }
    return cachedRogBaseUrl || 'https://rogmovies.boats';
}

// -----------------------------------------------------------------------------
// DYNAMIC VEGAMOVIES DOMAIN RESOLVER (Auto-follows vegamovies.latino / vegamoviez.cv redirects)
// -----------------------------------------------------------------------------
let cachedVegaBaseUrl = 'https://vegamoviez.cv';
let vegaBaseUrlFetchedAt = 0;

async function getVegamoviesBaseUrl() {
    const now = Date.now();
    if (cachedVegaBaseUrl && vegaBaseUrlFetchedAt > 0 && (now - vegaBaseUrlFetchedAt < 60 * 60 * 1000)) {
        return cachedVegaBaseUrl;
    }
    for (const seed of ['https://vegamoviez.cv', 'https://vegamovies.latino']) {
        try {
            const { finalUrl } = await fetchUrl(seed);
            if (finalUrl) {
                const u = new URL(finalUrl);
                cachedVegaBaseUrl = `${u.protocol}//${u.host}`;
                vegaBaseUrlFetchedAt = now;
                console.log(`🎬 [Vegamovies] Resolved current active live domain: ${cachedVegaBaseUrl}`);
                return cachedVegaBaseUrl;
            }
        } catch (e) { }
    }
    return cachedVegaBaseUrl || 'https://vegamoviez.cv';
}

// -----------------------------------------------------------------------------
// DYNAMIC CINEVOOD DOMAIN RESOLVER (Auto-follows cinevood.college redirects)
// -----------------------------------------------------------------------------
let cachedCineBaseUrl = 'https://cinevood.college';
let cineBaseUrlFetchedAt = 0;

async function getCinevoodBaseUrl() {
    const now = Date.now();
    if (cachedCineBaseUrl && cineBaseUrlFetchedAt > 0 && (now - cineBaseUrlFetchedAt < 60 * 60 * 1000)) {
        return cachedCineBaseUrl;
    }
    try {
        const { finalUrl } = await fetchUrl('https://cinevood.college');
        if (finalUrl) {
            const u = new URL(finalUrl);
            cachedCineBaseUrl = `${u.protocol}//${u.host}`;
            cineBaseUrlFetchedAt = now;
            console.log(`🎬 [Cinevood] Resolved current active live domain: ${cachedCineBaseUrl}`);
            return cachedCineBaseUrl;
        }
    } catch (e) { }
    return cachedCineBaseUrl || 'https://cinevood.college';
}

// Rewrites Cloudflare-gated Nexdrive alias domains (e.g. mobilejsr.click/genxfm.../?nocache)
// to their direct cached nexdrive.beer equivalent (same WordPress backend, 200 OK without challenge)
function normalizeNexdriveAliasUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
    const genM = rawUrl.match(/^https?:\/\/[^/]*mobilejsr\.[^/]+\/(genxfm\d+)\/?/i);
    if (genM) {
        return `https://nexdrive.beer/${genM[1]}/`;
    }
    return rawUrl;
}

function getRemoteStream(targetUrl, redirects = 10, retries = 3, ipFamily = 0) {
    return new Promise((resolve, reject) => {
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        let u;
        try { u = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL: ' + targetUrl)); }
        const client = u.protocol === 'https:' ? https : http;
        const ref = getMirrorReferer(targetUrl);
        const reqOpts = {
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
                'Connection': 'keep-alive',
                ...(ref ? { 'Referer': ref } : {})
            },
            timeout: 30000
        };
        if (ipFamily === 4 || ipFamily === 6) {
            reqOpts.family = ipFamily;
        }
        let headersReceived = false;
        const req = client.get(targetUrl, reqOpts, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                res.destroy();
                return getRemoteStream(nextUrl, redirects - 1, retries, ipFamily).then(resolve).catch(reject);
            }
            if ((res.statusCode === 429 || res.statusCode === 503) && retries > 0) {
                const retryAfterRaw = res.headers['retry-after'];
                let delayMs = (4 - retries) * 2000 + Math.floor(Math.random() * 500);
                if (retryAfterRaw) {
                    const parsedSec = parseInt(retryAfterRaw, 10);
                    if (!isNaN(parsedSec) && parsedSec > 0) {
                        delayMs = Math.min(Math.max(parsedSec * 1000, 1500), 10000);
                    }
                }
                // Alternate IPv4 <-> IPv6 on 429 in case only one IP stack is rate-limited
                const nextFamily = ipFamily === 0 ? 4 : (ipFamily === 4 ? 6 : 4);
                res.destroy();
                console.warn(`[MOVIE-STREAM] HTTP ${res.statusCode} on ${u.hostname}, retrying in ${delayMs}ms with IPv${nextFamily} (${retries} retries left)...`);
                return setTimeout(() => {
                    getRemoteStream(targetUrl, redirects, retries - 1, nextFamily).then(resolve).catch(reject);
                }, delayMs);
            }
            if (res.statusCode !== 200 && res.statusCode !== 206) {
                res.destroy();
                return reject(new Error('HTTP status ' + res.statusCode));
            }
            headersReceived = true;
            // Extend socket idle timeout to 10 minutes once streaming starts so Baileys encryption backpressure never kills large 1-2GB files
            req.setTimeout(10 * 60 * 1000);
            resolve(res);
        });
        req.on('timeout', () => {
            if (headersReceived) {
                console.warn(`[MOVIE-STREAM] Active stream idle for 10m on ${u.hostname}, aborting.`);
                req.destroy(new Error('Active stream idle timeout'));
                return;
            }
            req.destroy();
            if (retries > 0) {
                const delayMs = (4 - retries) * 2000;
                console.warn(`[MOVIE-STREAM] Stream connect timeout on ${u.hostname}, retrying in ${delayMs}ms...`);
                return setTimeout(() => {
                    getRemoteStream(targetUrl, redirects, retries - 1, ipFamily).then(resolve).catch(reject);
                }, delayMs);
            }
            reject(new Error('Stream request timed out'));
        });
        req.on('error', (err) => {
            // If IPv6 is unavailable on this host during a fallback attempt, fall back to IPv4
            if (ipFamily === 6 && retries > 0) {
                return getRemoteStream(targetUrl, redirects, retries - 1, 4).then(resolve).catch(reject);
            }
            reject(err);
        });
    });
}

function cleanMovieTitle(title) {
    if (!title) return 'Movie File';
    return title
        .replace(/SSRmovies\.COM\s*-\s*/gi, '')
        .replace(/SSRmovies\.COM/gi, '')
        .replace(/SSR\.COM/gi, '')
        .replace(/SSRmovies/gi, '')
        .trim();
}

// -----------------------------------------------------------------------------
// Season-pack / episode detection helpers
// -----------------------------------------------------------------------------
function stripEpisodeAddedBadges(text) {
    return String(text || '')
        .replace(/[\(\[\{][^)\]\}]*\badded\b[^)\]\}]*[\)\]\}]/gi, ' ')
        .replace(/\|\s*(?:ep(?:isodes?)?\.?[\s:_-]*0*\d+|s\d{1,2}e0*\d+)(?:\s*[-–—~]\s*(?:e?0*\d+))?\s+added\b/gi, ' ');
}

function isEpisodeRangeLabel(text) {
    const s = String(text || '');
    if (!s) return false;
    return /\b(?:episodes?|ep)\.?[\s:_-]*0*\d+\s*(?:[-–—~]|to)\s*(?:(?:episodes?|ep|e)\.?[\s:_-]*)?0*\d+\b/i.test(s) ||
        /\bs\d{1,2}e0*\d+\s*(?:[-–—~]|to)\s*e?0*\d+\b/i.test(s) ||
        /\be0*\d+\s*(?:[-–—~]|to)\s*e?0*\d+\b/i.test(s);
}

function isSeasonPackLabel(text) {
    const raw = String(text || '');
    if (!raw) return false;
    if (isEpisodeRangeLabel(raw)) return true;
    const s = stripEpisodeAddedBadges(raw);
    if (isEpisodeRangeLabel(s)) return true;
    if (/\b(?:all\s+episodes?|full\s+season|complete\s+(?:season|series|web\s*series)|(?:season|series)\s*pack|s\d{1,2}\s*completed?|season\s*0*\d+\s*completed?)\b/i.test(s)) return true;
    if (/\bcompleted?\b/i.test(s) && /\b(?:season|series|episodes?|ep\.?|s\d{1,2})\b/i.test(s)) return true;
    const hasSeason = /\bseason\s*0*\d+\b/i.test(s) || /\bs\d{1,2}\b/i.test(s) || /\bs\d{1,2}e0*\d+\b/i.test(s);
    const hasSingleEp = parseEpisodeNumber(s) > 0;
    if (hasSeason && !hasSingleEp) return true;
    return false;
}

function hasSeriesMarker(text) {
    const s = String(text || '');
    return /\bseason\s*0*\d+\b/i.test(s) ||
        /\bs\d{1,2}\b/i.test(s) ||
        /\bs\d{1,2}e0*\d+/i.test(s) ||
        /\bweb\s*series\b/i.test(s);
}

function parseEpisodeNumber(text) {
    const s = stripEpisodeAddedBadges(text);
    if (!s || isEpisodeRangeLabel(s)) return 0;
    const m = s.match(/\b(?:Episodes?|Ep)\.?[\s:_-]*0*(\d+)\b|\bS\d{1,2}E0*(\d+)\b|\bE0*(\d+)\b(?!\s*[-.]?\s*(?:AC3|AAC|DD))/i);
    return m ? parseInt(m[1] || m[2] || m[3], 10) : 0;
}

// Detects whether a resolved download URL / filename is a season-pack archive
function isPackResolution(url, fileName = '') {
    const parts = [];
    try { parts.push(decodeURIComponent(new URL(String(url || '')).pathname)); } catch (e) {}
    const fn = String(fileName || '').trim();
    if (fn && /\.(?:zip|mkv|mp4|avi|mov|webm|m4v)(?:$|\s)/i.test(fn)) parts.push(fn);
    const s = parts.join(' ');
    if (!s) return false;
    if (isSeasonPackLabel(s)) return true;
    const hasZip = /\.zip(?:$|\s)/i.test(s);
    if (hasZip && /\bs\d{1,2}\b/i.test(s) && !/\bs\d{1,2}e\d+\b/i.test(s) && !/\bepisodes?\s*\d+\b/i.test(s)) return true;
    return false;
}

// Lightweight Range-GET liveness probe: rejects 403/quota/HTML error pages
function probeUrlLiveness(targetUrl, redirects = 4) {
    return new Promise((resolve) => {
        if (!targetUrl || redirects <= 0) return resolve({ ok: false });
        let u;
        try { u = new URL(targetUrl); } catch (e) { return resolve({ ok: false }); }
        const client = u.protocol === 'https:' ? https : http;
        const ref = getMirrorReferer(targetUrl);
        let done = false;
        const finish = (ok, extra = {}) => {
            if (done) return;
            done = true;
            resolve({ ok, ...extra });
        };
        const req = client.request(targetUrl, {
            method: 'GET',
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Range': 'bytes=0-1023',
                ...(ref ? { Referer: ref } : {})
            },
            timeout: 8000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                try { res.destroy(); } catch (e) {}
                return probeUrlLiveness(nextUrl, redirects - 1).then(resolve);
            }
            const status = res.statusCode;
            const ct = String(res.headers['content-type'] || '').toLowerCase();
            if (status === 403 || status === 404 || status === 410 || status >= 500) {
                try { res.destroy(); } catch (e) {}
                return finish(false, { status, contentType: ct });
            }
            let sample = '';
            res.on('data', chunk => {
                if (sample.length < 400) sample += chunk.toString('utf8').slice(0, 400 - sample.length);
                const isText = ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain') || ct.includes('text/xml');
                if (!isText) {
                    if (status === 200 || status === 206) finish(true, { status, contentType: ct });
                    else finish(false, { status, contentType: ct });
                    try { res.destroy(); } catch (e) {}
                } else if (sample.length >= 300) {
                    try { res.destroy(); } catch (e) {}
                    finish(false, { status, contentType: ct });
                }
            });
            res.on('end', () => {
                const bad = /<!doctype|<html|quota|forbidden|error|not found/i.test(sample) || ct.includes('text/html');
                finish((status === 200 || status === 206) && !bad, { status, contentType: ct });
            });
            res.on('error', () => finish(false, { status, contentType: ct }));
        });
        req.on('error', () => finish(false));
        req.on('timeout', () => { try { req.destroy(); } catch (e) {} finish(false); });
        req.end();
    });
}

// Resolves alternative titles (e.g. "Chennai vs China" -> "7 Aum Arivu") via TMDB + Wikipedia
const TMDB_API_KEY = '4e44d9029b1270a757cddc766a1bcb63';
const titleAliasCache = new Map();
async function resolveTitleAliases(rawTitle, expectedYear = null) {
    const baseTitle = String(rawTitle || '')
        .replace(/\b(?:19|20)\d{2}\b.*$/, '')
        .replace(/\b(?:Season\s*\d+|S\d+E?\d*|Complete|All\s*Episodes?)\b.*$/i, '')
        .replace(/[\s\-–:|]+$/g, '')
        .trim();
    if (!baseTitle || baseTitle.length < 3) return [];
    const cacheKey = baseTitle.toLowerCase();
    if (titleAliasCache.has(cacheKey)) return titleAliasCache.get(cacheKey);

    const aliases = [];
    const seen = new Set([baseTitle.toLowerCase()]);
    const addAlias = (a) => {
        const clean = String(a || '').replace(/\s+/g, ' ').trim();
        if (clean.length < 3 || clean.length > 80) return;
        if (/[^\x00-\x7F]/.test(clean) && !/[A-Za-z]{3,}/.test(clean)) return;
        const key = clean.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        aliases.push(clean);
    };

    let tmdbFound = false;
    try {
        const variants = [baseTitle];
        if (/\bvs\.?\b/i.test(baseTitle) || /\bv\/s\b/i.test(baseTitle)) {
            variants.push(baseTitle.replace(/\bv\/s\b/gi, 'vs').replace(/\bvs\.?\b/gi, 'vs'));
            variants.push(baseTitle.replace(/\bvs\.?\b/gi, 'v/s').replace(/\bv\/s\b/gi, 'v/s'));
        }
        for (const q of [...new Set(variants)].slice(0, 3)) {
            const data = await fetchJson(`https://api.themoviedb.org/3/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(q)}&include_adult=false`, { timeout: 8000 });
            const results = Array.isArray(data?.results) ? data.results.slice(0, 2) : [];
            if (results.length > 0) {
                tmdbFound = true;
                for (const r of results) {
                    addAlias(r.title || r.name);
                    addAlias(r.original_title || r.original_name);
                    if (r.media_type === 'movie' && r.id) {
                        const alt = await fetchJson(`https://api.themoviedb.org/3/movie/${r.id}/alternative_titles?api_key=${TMDB_API_KEY}`, { timeout: 8000 });
                        (alt?.titles || []).slice(0, 10).forEach(t => addAlias(t.title));
                    } else if (r.media_type === 'tv' && r.id) {
                        const alt = await fetchJson(`https://api.themoviedb.org/3/tv/${r.id}/alternative_titles?api_key=${TMDB_API_KEY}`, { timeout: 8000 });
                        (alt?.results || []).slice(0, 10).forEach(t => addAlias(t.title));
                    }
                }
                break;
            }
        }
    } catch (e) {}

    if (!tmdbFound) {
        try {
            const wiki = await fetchJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(baseTitle)}&format=json&srlimit=3&origin=*`, { timeout: 8000 });
            const searchHits = Array.isArray(wiki?.query?.search) ? wiki.query.search : [];
            searchHits.slice(0, 1).forEach(h => addAlias(String(h?.title || '').replace(/\s*\([^)]*\)\s*$/, '')));
        } catch (e) {}
    }

    const normAliasTokens = (s) => String(s || '')
        .replace(/([A-Za-z])(\d)/g, '$1 $2')
        .replace(/(\d)([A-Za-z])/g, '$1 $2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter(w => (w.length >= 2 || /^\d+$/.test(w)) && !/^(?:the|and|for|with|vs)$/.test(w));
    const baseTokens = normAliasTokens(baseTitle);
    const usefulAliases = aliases.filter(a => {
        const aTokens = normAliasTokens(a);
        const baseAllInAlias = baseTokens.length > 0 && baseTokens.every(t => aTokens.includes(t));
        return !baseAllInAlias;
    });
    const result = usefulAliases.slice(0, 4);
    titleAliasCache.set(cacheKey, result);
    return result;
}

// Resolves a Direct-Cloud storage page (e.g. storage.direct-cloud.org/d/...) to a fresh download URL
async function resolveDirectCloud(storageUrl) {
    const { body, headers } = await fetchUrl(storageUrl);
    let cookies = formatCookiesHeader(headers['set-cookie']);
    const tokenMatch = body.match(/data-token="([^"]+)"/);
    const uidMatch = body.match(/data-uid="([^"]+)"/);
    const titleMatch = body.match(/SSRmovies\.COM[^<]+/i);
    const sizeMatch = body.match(/File Size[\s\S]*?text-blue-400">([^<]+)</i);
    const resMatch = body.match(/Resolution[\s\S]*?text-blue-400">([^<]+)</i);
    
    if (!tokenMatch || !uidMatch) {
        throw new Error('Could not extract security token from Direct-Cloud page.');
    }
    
    const token = tokenMatch[1];
    const uid = uidMatch[1];
    const rawFileName = titleMatch ? titleMatch[0].trim() : 'Movie File';
    const fileName = cleanMovieTitle(rawFileName);
    const fileSize = sizeMatch ? sizeMatch[1].trim() : 'Unknown';
    const resolution = resMatch ? resMatch[1].trim() : 'Unknown';
    
    const payload = JSON.stringify({ type: 'DOWNLOAD_GENERATE', payload: { uid, access_token: token } });
    const u = new URL('https://storage.direct-cloud.org/action');
    
    const result = await new Promise((resolve, reject) => {
        const req = https.request({
            hostname: u.hostname,
            path: u.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                'User-Agent': USER_AGENT,
                'Cookie': cookies,
                'Content-Length': Buffer.byteLength(payload)
            }
        }, (res) => {
            let resBody = '';
            res.on('data', c => resBody += c);
            res.on('end', () => {
                try { resolve(JSON.parse(resBody)); } catch (e) { reject(new Error('Invalid JSON response: ' + resBody)); }
            });
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
    });

    if (result && result.download_url) {
        return { fileName, fileSize, resolution, downloadUrl: result.download_url };
    } else {
        throw new Error(result?.error || 'Failed to generate download link from Direct-Cloud');
    }
}

// Converts intermediary links (linkszilla, dl.direct-cloud, etc.) to target direct-cloud link
async function resolveToDirectCloudLink(inputUrl) {
    if (inputUrl.includes('direct-cloud.org') || inputUrl.includes('direct-cloud.top')) {
        return inputUrl;
    }
    try {
        const { body, finalUrl } = await fetchUrl(inputUrl);
        if (finalUrl.includes('direct-cloud.org') || finalUrl.includes('direct-cloud.top')) {
            return finalUrl;
        }
        const dcMatch = body.match(/https?:\/\/[^\s"']*direct-cloud[^\s"']*/i);
        if (dcMatch) {
            return dcMatch[0].replace(/<\/a>.*$/i, '').trim();
        }
    } catch (e) { }
    return null;
}

function sanitizeDirectMediaUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    return decodeHtmlEntities(rawUrl)
        .trim()
        .replace(/ /g, '%20')
        .replace(/\[/g, '%5B')
        .replace(/\]/g, '%5D');
}

function postFormViaCurl(targetUrl, formBody, referer = '', cookie = '') {
    return new Promise((resolve, reject) => {
        const args = [
            '-g', '-sS', '-L', '--max-time', '20', '--compressed',
            '-A', USER_AGENT,
            '-X', 'POST',
            '-H', 'Content-Type: application/x-www-form-urlencoded',
            ...(referer ? ['-e', referer] : []),
            ...(cookie ? ['-H', `Cookie: ${cookie}`] : []),
            '--data', formBody,
            targetUrl
        ];
        execFile('curl', args, { maxBuffer: 10 * 1024 * 1024, timeout: 22000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error(stderr?.trim() || err.message));
            resolve(String(stdout || ''));
        });
    });
}

// Resolves UploadFlix (dl.uploadflix.com / 1uploadflix.net) to direct Nginx :8080 stream (no CAPTCHA, no Google CDN)
async function resolveUploadflixMirror(uploadflixUrl) {
    const res = await fetchUrl(uploadflixUrl);
    let body = res?.body || '';
    if (isCloudflareOrBlocked(res?.statusCode, body)) {
        throw new Error(`UploadFlix blocked (HTTP ${res?.statusCode || '?'})`);
    }
    const pageUrl = res?.finalUrl || uploadflixUrl;
    const cookies = formatCookiesHeader(res?.headers?.['set-cookie']);

    const extractDirect = (html) => {
        const cleanHtml = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
        const m = cleanHtml.match(/href=['"](https?:\/\/[^'"]*uploadflix\.[^'"]+\/d\/[^'"]+)['"]/i) ||
                  html.match(/href=['"](https?:\/\/(?:cloud|web|global|dl\d*)\.[^'"]*uploadflix\.[^'"]+\/d\/[^'"]+)['"]/i);
        return m ? m[1] : null;
    };

    let rawDirect = extractDirect(body);

    // On US/AWS IPs (e.g. Heroku), XFileSharing may show an active POST form (op=download1 / op=download2) first
    if (!rawDirect) {
        const uncommented = body.replace(/<!--[\s\S]*?-->/g, '');
        const formM = uncommented.match(/<form[^>]*method=['"]?POST['"]?[^>]*>([\s\S]*?)<\/form>/i);
        if (formM && !/g-recaptcha|turnstile|hcaptcha/i.test(formM[1])) {
            const params = new URLSearchParams();
            const inputRe = /<input\b[^>]*>/gi;
            let im;
            while ((im = inputRe.exec(formM[1])) !== null) {
                const tag = im[0];
                const nameM = tag.match(/\bname=['"]([^'"]+)['"]/i);
                if (!nameM) continue;
                const valM = tag.match(/\bvalue=['"]([^'"]*)['"]/i);
                params.set(nameM[1], valM ? decodeHtmlEntities(valM[1]) : '');
            }
            if (params.has('op')) {
                if (!params.get('method_free')) params.set('method_free', 'Free Download');
                const sec1M = uncommented.match(/<span[^>]*class=["']seconds["'][^>]*>\s*(\d+)\s*<\/span>/i);
                if (sec1M) {
                    const w1 = Math.min(Math.max((parseInt(sec1M[1], 10) + 0.5) * 1000, 1000), 6000);
                    await new Promise(r => setTimeout(r, w1));
                }
                body = await postFormViaCurl(pageUrl, params.toString(), pageUrl, cookies);
                rawDirect = extractDirect(body);
            }
        }
    }

    if (!rawDirect) {
        throw new Error('No direct download link found on UploadFlix page');
    }
    const directUrl = sanitizeDirectMediaUrl(rawDirect);
    setMirrorReferer(directUrl, pageUrl);
    const secM = body.match(/<span[^>]*class=["']seconds["'][^>]*>\s*(\d+)\s*<\/span>/i);
    const waitMs = secM ? Math.min(Math.max((parseInt(secM[1], 10) + 0.5) * 1000, 1500), 5500) : 3500;
    await new Promise(r => setTimeout(r, waitMs));
    return directUrl;
}

// Extracts and resolves non-Google mirrors (UploadFlix direct Nginx, GDFlix PixelDrain, HubCloud/gamerxyt R2) from Linkszilla
async function resolveLinkszillaMirrors(inputUrl, diagNotes = null) {
    const pushDiag = (msg) => {
        if (Array.isArray(diagNotes) && diagNotes.length < 4 && msg) {
            diagNotes.push(String(msg).slice(0, 80));
        }
    };
    if (!inputUrl || typeof inputUrl !== 'string') return [];

    if (/uploadflix\.|gdflix\.|gdlink\.|hubcloud\.|vcloud\.|gamerxyt\.com|filebee\.|filepress\.|dotflix\./i.test(inputUrl)) {
        return rankMirrorUrls(await resolveVegamoviesMirrors(inputUrl, 0, diagNotes));
    }

    const { body, statusCode } = await fetchUrl(inputUrl);
    if (isCloudflareOrBlocked(statusCode, body)) {
        pushDiag(`linkszilla: HTTP ${statusCode}`);
        return [];
    }

    const mirrors = [];
    const seen = new Set();
    const addM = (u) => {
        if (u && typeof u === 'string' && u.startsWith('http') && !u.includes('googleusercontent.com') && !seen.has(u)) {
            seen.add(u);
            mirrors.push(u);
        }
    };

    const hubcloudM = body.match(/href=["'](https?:\/\/[^"']*hubcloud\.[^"']+\/drive\/[^"']+)["']/i);
    const gdflixM = body.match(/href=["'](https?:\/\/[^"']*(?:gdflix|gdlink)\.[^"']+\/file\/[^"']+)["']/i);
    const uploadflixM = body.match(/href=["'](https?:\/\/[^"']*uploadflix\.[^"']+\/[a-zA-Z0-9]+)["']/i);

    // Run HubCloud (Cloudflare R2 / PixelServer 2) and GDFlix in parallel first for sub-second speed
    const fastTasks = [];
    if (hubcloudM) {
        fastTasks.push(
            resolveVegamoviesMirrors(hubcloudM[1], 0, diagNotes)
                .then(hc => hc.forEach(addM))
                .catch(e => pushDiag(`lz-hubcloud: ${e.message}`))
        );
    }
    if (gdflixM) {
        fastTasks.push(
            resolveVegamoviesMirrors(gdflixM[1], 0, diagNotes)
                .then(gd => gd.forEach(addM))
                .catch(e => pushDiag(`lz-gdflix: ${e.message}`))
        );
    }
    if (fastTasks.length > 0) {
        await Promise.all(fastTasks);
    }

    // Only wait for UploadFlix's 3.5s countdown if HubCloud/GDFlix didn't already give a working mirror
    if (mirrors.length === 0 && uploadflixM) {
        try {
            const ufUrl = await resolveUploadflixMirror(uploadflixM[1]);
            if (ufUrl) addM(ufUrl);
        } catch (e) {
            pushDiag(`lz-uploadflix: ${e.message}`);
        }
    }

    return rankMirrorUrls(mirrors);
}

// -----------------------------------------------------------------------------
// VEGAMOVIES LINK RESOLVER & SCRAPER
// -----------------------------------------------------------------------------
async function resolveVegamoviesMirrors(linkUrl, depth = 0, diagNotes = null) {
    const pushDiag = (msg) => {
        if (Array.isArray(diagNotes) && diagNotes.length < 4 && msg) {
            diagNotes.push(String(msg).slice(0, 80));
        }
    };
    const mirrors = [];
    const seen = new Set();
    const addMirror = (u) => {
        if (!u || typeof u !== 'string') return;
        const cleanU = decodeHtmlEntities(u).trim();
        if (!cleanU.startsWith('http')) return;
        // Never collect Google CDN (googleusercontent.com) links (429-blocked on Heroku)
        if (cleanU.includes('googleusercontent.com')) return;
        if (!seen.has(cleanU)) {
            seen.add(cleanU);
            mirrors.push(cleanU);
        }
    };

    if (!linkUrl || depth > 5) return mirrors;
    linkUrl = normalizeNexdriveAliasUrl(linkUrl);
    if (linkUrl.includes('googleusercontent.com') || linkUrl.includes('fastdl') || linkUrl.includes('cryptonewz') || linkUrl.includes('dl.php?link=')) {
        return mirrors;
    }
    if (linkUrl.includes('r2.cloudflarestorage.com') || linkUrl.includes('r2.dev')) {
        addMirror(linkUrl);
        return mirrors;
    }

    // HubCDN (hubcdn.club / hubcdn.wiki / hubcdn.fans) -> 1-hop instant Cloudflare R2 (pub-*.r2.dev) 480p stream
    if (/hubcdn\./i.test(linkUrl)) {
        const hcRes = await fetchUrl(linkUrl, { Referer: 'https://nexdrive.beer/' });
        const hcHtml = hcRes?.body || '';
        if (isCloudflareOrBlocked(hcRes?.statusCode, hcHtml)) {
            throw new Error(`${new URL(linkUrl).hostname} blocked by Cloudflare (HTTP ${hcRes?.statusCode || '?'})`);
        }
        const rParamM = hcHtml.match(/[?&]r=([A-Za-z0-9+/=%_-]{20,})/i);
        if (rParamM) {
            try {
                const decodedR = Buffer.from(decodeURIComponent(rParamM[1]), 'base64').toString('utf8').trim();
                const linkParamM = decodedR.match(/[?&]link=(https?:\/\/[^&"'\s]+)/i);
                if (linkParamM) {
                    addMirror(decodeURIComponent(linkParamM[1]));
                } else if (/r2\.dev|r2\.cloudflarestorage\.com|pixeldrain\./i.test(decodedR)) {
                    addMirror(decodedR);
                } else if (decodedR.startsWith('http') && decodedR !== linkUrl) {
                    const dlRes = await fetchUrl(decodedR, { Referer: linkUrl });
                    const dlHtml = dlRes?.body || '';
                    const r2M = dlHtml.match(/https?:\/\/[^"'\s<>]*(?:r2\.dev|r2\.cloudflarestorage\.com)[^"'\s<>]*/i);
                    if (r2M) addMirror(r2M[0]);
                }
            } catch (e) {}
        }
        const directR2 = hcHtml.match(/https?:\/\/[^"'\s<>]*(?:r2\.dev|r2\.cloudflarestorage\.com)[^"'\s<>]*/gi) || [];
        directR2.forEach(addMirror);
        const linkQ = hcHtml.match(/[?&]link=(https?:\/\/[^&"'\s<>]+)/i);
        if (linkQ) {
            try { addMirror(decodeURIComponent(linkQ[1])); } catch (e) { addMirror(linkQ[1]); }
        }
        return mirrors;
    }

    if (/uploadflix\./i.test(linkUrl)) {
        if (/\/d\/[a-z0-9]{20,}\//i.test(linkUrl)) {
            addMirror(sanitizeDirectMediaUrl(linkUrl));
            return mirrors;
        }
        const ufDirect = await resolveUploadflixMirror(linkUrl);
        if (ufDirect) addMirror(ufDirect);
        return mirrors;
    }

    if (linkUrl.includes('vcloud') || linkUrl.includes('hubcloud') || /gpdl\d*\.|gamerxyt\.com|gdflix\.|gdlink\./i.test(linkUrl)) {
        const vRes = await fetchUrl(linkUrl, { Referer: 'https://nexdrive.beer/' });
        let html = vRes.body || '';
        if (isCloudflareOrBlocked(vRes.statusCode, html)) {
            throw new Error(`${new URL(linkUrl).hostname} blocked by Cloudflare (HTTP ${vRes.statusCode || '?'})`);
        }

        // 1. Decode V-Cloud double/single base64 or plain JS/meta redirect
        const doubleB64M = html.match(/atob\(\s*atob\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)\s*\)/i);
        const singleB64M = !doubleB64M && html.match(/var\s+url\s*=\s*atob\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)/i);
        const plainJsUrlM = !doubleB64M && !singleB64M && (
            html.match(/var\s+url\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
            html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
            html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i)
        );
        let tokenUrl = null;
        if (doubleB64M) {
            try {
                const s1 = Buffer.from(doubleB64M[1], 'base64').toString('utf8');
                tokenUrl = Buffer.from(s1, 'base64').toString('utf8');
            } catch (e) {}
        } else if (singleB64M) {
            try {
                tokenUrl = Buffer.from(singleB64M[1], 'base64').toString('utf8');
            } catch (e) {}
        } else if (plainJsUrlM && plainJsUrlM[1]) {
            tokenUrl = decodeHtmlEntities(plainJsUrlM[1]);
        }

        if (tokenUrl && tokenUrl.startsWith('http') && tokenUrl !== linkUrl) {
            const vCookies = formatCookiesHeader(vRes.headers?.['set-cookie']);
            const step2 = await fetchUrl(tokenUrl, {
                Referer: linkUrl,
                ...(vCookies ? { Cookie: vCookies } : {})
            });
            if (isCloudflareOrBlocked(step2?.statusCode, step2?.body)) {
                throw new Error(`V-Cloud step2 blocked by Cloudflare (HTTP ${step2?.statusCode || '?'})`);
            }
            if (step2?.body) html = step2.body;
        } else {
            // Newer/older V-Cloud API pages (e.g. vcloud.my/api/index.php?link=...) only
            // expose a "Direct Download [Resume]" anchor to the real /<slug> page.
            try {
                const linkHost = new URL(linkUrl).hostname.toLowerCase();
                const anchorRe = /<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
                let am;
                let directPage = null;
                while ((am = anchorRe.exec(html)) !== null) {
                    const label = decodeHtmlEntities(am[2].replace(/<[^>]+>/g, ' '));
                    if (!/direct\s+download|resume/i.test(label)) continue;
                    let href = am[1].trim();
                    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue;
                    try {
                        const resolvedHref = new URL(href, linkUrl).href;
                        const h = new URL(resolvedHref);
                        const hHost = h.hostname.toLowerCase();
                        if (h.href === linkUrl || (hHost !== linkHost && !/vcloud|hubcloud/i.test(hHost))) continue;
                        directPage = resolvedHref;
                        break;
                    } catch (e) {}
                }
                if (directPage) {
                    const pageMirrors = await resolveVegamoviesMirrors(directPage, depth + 1, diagNotes);
                    pageMirrors.forEach(addMirror);
                    if (mirrors.length > 0) return mirrors;
                }
            } catch (e) {}
        }

        // 2. Prefer Cloudflare R2 (r2.cloudflarestorage.com / r2.dev) direct presigned stream (immune to Google CDN 429)
        // Scan an unescaped copy too, because HubCloud "drive/zd" / "gpq" pages embed the real
        // download link inside JS JSON as "link":"https:\/\/ddl2...\/*.zip" (escaped slashes).
        const scanHtml = html.replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=');
        const r2Matches = scanHtml.match(/href=["'](https?:\/\/[^"']*(?:r2\.cloudflarestorage\.com|r2\.dev)[^"']+)["']/gi) || [];
        for (const m of r2Matches) {
            const u = m.match(/href=["']([^"']+)["']/i);
            if (u) addMirror(u[1]);
        }

        // 3. Collect workers.dev direct stream URLs (embedded in script or href)
        const workerMatches = scanHtml.match(/["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["']/gi) || [];
        for (const m of workerMatches) {
            const u = m.slice(1, -1);
            if (!/\/(?:cdn-cgi|assets|static)\b/i.test(u)) addMirror(u);
        }

        // 3b. Collect JSON-embedded direct links: "link":"https://..." and "links":["https://...", ...]
        const jsonLinkBlocks = scanHtml.match(/"(?:link|links|download|download_url|downloadUrl)"\s*:\s*(?:"https?:\/\/[^"]+"|\[[^\]]*\])/gi) || [];
        for (const block of jsonLinkBlocks) {
            const urls = block.match(/https?:\/\/[^"'\s,\]}]+/gi) || [];
            urls.forEach((u) => {
                const cleanU = u.replace(/\\+$/, '');
                if (/\.(?:mkv|mp4|zip|m4v|avi)(?:$|\?)/i.test(cleanU) || /(?:workers\.dev|pixeldrain\.|r2\.dev|r2\.cloudflarestorage\.com|uploadflix\.)/i.test(cleanU)) {
                    addMirror(cleanU);
                }
            });
        }

        // 4. Collect direct FSL / HubCDN / CDN video links (.mkv / .mp4)
        const directCdnMatches = scanHtml.match(/href=["'](https?:\/\/[^"']+\.(?:mkv|mp4)(?:\?[^"']*)?)["']/gi) || [];
        for (const m of directCdnMatches) {
            const u = m.match(/href=["']([^"']+)["']/i);
            if (u && !u[1].includes('googleusercontent.com')) addMirror(u[1]);
        }

        // 5. Collect PixelDrain / PixelServer 2 API direct downloads
        // Extract real JS-assigned links FIRST (e.g. var pxl = "https://pixeldrain.dev/u/GJRqBSwy"),
        // because HTML <a href="...pixeldrain..." id="pxl-1"> is often a 404 DMCA decoy overwritten by script!
        const addPixelMirrors = (rawPxlUrl) => {
            const idM = String(rawPxlUrl || '').match(/(pixeldrain\.[^/"']+)\/(?:u|api\/file)\/([a-zA-Z0-9]+)/i);
            if (idM && idM[1] && idM[2]) {
                const origHost = idM[1].toLowerCase();
                const fileId = idM[2];
                addMirror(`https://${origHost}/api/file/${fileId}?download`);
                addMirror(`https://pixeldrain.dev/api/file/${fileId}?download`);
                addMirror(`https://pixeldrain.com/api/file/${fileId}?download`);
                addMirror(`https://pixeldrain.net/api/file/${fileId}?download`);
            }
        };

        const overwrittenPxlIds = new Set();
        const scriptBlocks = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
        for (const sc of scriptBlocks) {
            const jsPxlVarMatches = sc.match(/(?:var|let|const)\s+pxl\d*\s*=\s*["'](https?:\/\/pixeldrain\.[^"']+)["']/gi) || [];
            for (const jm of jsPxlVarMatches) {
                const uM = jm.match(/["'](https?:\/\/[^"']+)["']/i);
                if (uM) addPixelMirrors(uM[1]);
            }
            const jsHrefAssignMatches = sc.match(/\.href\s*=\s*["'](https?:\/\/pixeldrain\.[^"']+)["']/gi) || [];
            for (const jm of jsHrefAssignMatches) {
                const uM = jm.match(/["'](https?:\/\/[^"']+)["']/i);
                if (uM) addPixelMirrors(uM[1]);
            }
            const genericScriptPxl = sc.match(/["'](https?:\/\/pixeldrain\.[^/"']+\/(?:u|api\/file)\/[a-zA-Z0-9]+[^"']*)["']/gi) || [];
            for (const jm of genericScriptPxl) {
                addPixelMirrors(jm.slice(1, -1));
            }
            const overwriteIdMatches = sc.match(/getElementById\(\s*["']([^"']+)["']\s*\)\.href\s*=/gi) || [];
            for (const om of overwriteIdMatches) {
                const idM = om.match(/getElementById\(\s*["']([^"']+)["']\s*\)/i);
                if (idM) overwrittenPxlIds.add(idM[1]);
            }
        }

        // Only collect <a href="...pixeldrain..."> if its element id wasn't overwritten by JS
        const pxlAnchorMatches = html.match(/<a\b[^>]*href=["'](https?:\/\/pixeldrain\.[^/"']+\/(?:u|api\/file)\/[a-zA-Z0-9]+[^"']*)["'][^>]*>/gi) || [];
        for (const tag of pxlAnchorMatches) {
            const idAttrM = tag.match(/\bid=["']([^"']+)["']/i);
            if (idAttrM && overwrittenPxlIds.has(idAttrM[1])) continue;
            const hrefM = tag.match(/href=["']([^"']+)["']/i);
            if (hrefM) addPixelMirrors(hrefM[1]);
        }

        // 6. Follow HubCloud / gamerxyt / GPDL server link (often exposes FSL / R2 / PixelDrain / Google CDN)
        const gpdlCandidates = [];
        const addGpdlCandidate = (m) => {
            const u = m && m[1];
            if (!u || /\/drive\/admin\b/i.test(u) || /signup\.php|\/tg\/go|\/admin\b/i.test(u)) return;
            if (u === linkUrl || gpdlCandidates.includes(u)) return;
            gpdlCandidates.push(u);
        };
        addGpdlCandidate(scanHtml.match(/href=["'](https?:\/\/[^"']*(?:gamerxyt\.com\/hubcloud\.php|hubcloud\.php\?)[^"']+)["']/i));
        addGpdlCandidate(scanHtml.match(/href=["'](https?:\/\/(?:gpdl\d*|hubcloud)[^"']+\/\?id=[^"']+)["']/i));
        for (const dm of scanHtml.matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"']*hubcloud[^"']+\/drive\/[^"']+)["']/gi)) {
            addGpdlCandidate(dm);
        }
        // Prefer TBOX drive/zd links (they embed fresh escaped-JSON direct links)
        gpdlCandidates.sort((a, b) => (/\/drive\/zd\//i.test(b) ? 1 : 0) - (/\/drive\/zd\//i.test(a) ? 1 : 0));
        for (const gpdlUrl of gpdlCandidates.slice(0, 3)) {
            try {
                const gpdlMirrors = await resolveVegamoviesMirrors(gpdlUrl, depth + 1, diagNotes);
                for (const gm of gpdlMirrors) {
                    if (!gm.includes('vcloud') && !/hubcloud\.[^/]+\/drive\//i.test(gm)) addMirror(gm);
                }
                if (mirrors.length > 0) break;
            } catch (e) {
                pushDiag(`gpdl: ${e.message}`);
            }
        }

        if (mirrors.length > 0) return mirrors;
        throw new Error('Could not extract non-Google direct video stream from Cloud page.');
    }

    if (isFilebeeUrl(linkUrl)) {
        try {
            const fb = await resolveFilebeeMirror(linkUrl, diagNotes);
            if (fb && fb.downloadUrl && !seen.has(fb.downloadUrl)) {
                seen.add(fb.downloadUrl);
                mirrors.push(fb.downloadUrl);
            }
        } catch (e) {
            console.warn(`[VEGA-MIRRORS] FileBee/FilePress failed (${linkUrl}): ${e.message}`);
            pushDiag(`filebee: ${e.message}`);
        }
        return mirrors;
    }

    if (linkUrl.includes('nexdrive')) {
        const { body } = await fetchUrl(linkUrl, { Referer: 'https://vegamovies.latino/' });
        const vcloudMatch = body.match(/href=["'](https?:\/\/[^"']*vcloud[^"']+)["']/i);
        const hubcloudMatch = body.match(/href=["'](https?:\/\/[^"']*hubcloud[^"']+)["']/i);
        const gdflixMatch = body.match(/href=["'](https?:\/\/[^"']*(?:gdflix|gdlink)[^"']+)["']/i);
        const uploadflixMatch = body.match(/href=["'](https?:\/\/[^"']*uploadflix[^"']+)["']/i);

        // Only resolve non-Google mirrors (V-Cloud / HubCloud / GDFlix / UploadFlix; FastDL Google CDN is excluded)
        if (vcloudMatch) {
            try {
                const vcMirrors = await resolveVegamoviesMirrors(vcloudMatch[1], depth + 1, diagNotes);
                vcMirrors.forEach(addMirror);
            } catch (e) {
                console.warn(`[VEGA-MIRRORS] V-Cloud failed (${vcloudMatch[1]}): ${e.message}`);
                pushDiag(`vcloud: ${e.message}`);
            }
        }
        if (hubcloudMatch) {
            try {
                const hcMirrors = await resolveVegamoviesMirrors(hubcloudMatch[1], depth + 1, diagNotes);
                hcMirrors.forEach(addMirror);
            } catch (e) {
                console.warn(`[VEGA-MIRRORS] HubCloud failed (${hubcloudMatch[1]}): ${e.message}`);
                pushDiag(`hubcloud: ${e.message}`);
            }
        }
        if (gdflixMatch) {
            try {
                const gdMirrors = await resolveVegamoviesMirrors(gdflixMatch[1], depth + 1, diagNotes);
                gdMirrors.forEach(addMirror);
            } catch (e) {
                console.warn(`[VEGA-MIRRORS] GDFlix failed (${gdflixMatch[1]}): ${e.message}`);
                pushDiag(`gdflix: ${e.message}`);
            }
        }
        if (uploadflixMatch) {
            try {
                const ufMirrors = await resolveVegamoviesMirrors(uploadflixMatch[1], depth + 1, diagNotes);
                ufMirrors.forEach(addMirror);
            } catch (e) {
                console.warn(`[VEGA-MIRRORS] UploadFlix failed (${uploadflixMatch[1]}): ${e.message}`);
                pushDiag(`uploadflix: ${e.message}`);
            }
        }
        return mirrors;
    }

    // Never push HTML wrapper / shortener landing pages as raw direct video stream URLs
    const isKnownHtmlWrapper = /(?:filebee\.|filepress\.|dotflix\.|gdtot\.|dgdrive\.|dropgalaxy\.|vegadrive\.|transfer\.it|gofile\.io\/d\/|1fichier\.com|megaup\.net|clicknupload\.|indishare\.|9xupload\.|hexload\.|desiupload\.|ddownload\.|uptomega\.|sendgb\.|oxxfile\.|vikingfile\.|vik1ngf1le\.|hblinks\.|hubdrive\.|nexdrive\.|mobilejsr\.|linkszilla\.|direct-cloud\.)/i.test(linkUrl);
    if (!isKnownHtmlWrapper) {
        addMirror(linkUrl);
    }
    return mirrors;
}

async function resolveVegamoviesLink(linkUrl, depth = 0) {
    const mirrors = await resolveVegamoviesMirrors(linkUrl, depth);
    return mirrors.length > 0 ? mirrors[0] : null;
}

function decodeHtmlEntities(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanButtonLabel(rawBtnText) {
    const clean = decodeHtmlEntities(String(rawBtnText || '').replace(/<[^>]+>/g, ' '))
        .replace(/[⚡📥🔗📁🎬✅👉•]+/g, '')
        .trim();
    if (!clean) return '';
    if (/^(?:download\s*now|download\s*links?|click\s*here|get\s*link)$/i.test(clean)) return '';
    return clean;
}

/**
 * Unified HTML parser for Vegamovies / Rogmovies post pages.
 * Properly captures h2-h6 headings (including h3 used for Season + Quality blocks)
 * and pairs EVERY download button (G-Direct, V-Cloud, Batch/Zip, Episodes) with its heading.
 */
function parseVegaStyleDownloadLinks(body, siteRegexToStrip = /Vegamovies.*/i) {
    const titleM = body.match(/<h1[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i) ||
                  body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
                  body.match(/<title>([\s\S]*?)<\/title>/i);
    const rawTitle = titleM
        ? decodeHtmlEntities(titleM[1].replace(/<[^>]+>/g, ''))
            .replace(/^Download\s+/i, '')
            .replace(siteRegexToStrip, '')
            .trim()
        : 'Movie Details';
    const title = cleanMovieTitle(rawTitle);

    const posterM = body.match(/property="og:image"\s+content="([^"]+)"/i) ||
                    body.match(/<img[^>]+class="[^"]*wp-post-image[^"]*"[^>]+src="([^"]+)"/i);
    const posterUrl = posterM ? decodeHtmlEntities(posterM[1]) : null;

    // Focus strictly on post content body and stop before FAQ/recent-posts/tags/comments/related posts/sidebar
    const contentStart = body.search(/class="[^"]*entry-content[^"]*"|class="[^"]*entry-inner[^"]*"|id="content"|class="[^"]*post-inner/i);
    let scanHtml = contentStart !== -1 ? body.slice(contentStart) : body;
    const contentEnd = scanHtml.search(/<!--\s*END WordPress Post Body|class="[^"]*(?:mfx-faq-title|wp-block-heading|wp-block-latest-posts|post-tags|related-posts|comments-area|tg-banner|post-nav)[^"]*"|id="(?:comments|sidebar|secondary|respond)"|<\/main>|<\/article>/i);
    if (contentEnd !== -1) {
        scanHtml = scanHtml.slice(0, contentEnd);
    }

    const links = [];
    const seenUrls = new Set();
    let currentHeading = '';

    // Match headings (h2-h6) or external download links in document order
    const tokenRegex = /<(h[2-6])[^>]*>([\s\S]*?)<\/\1>|<a\s+[^>]*href=["'](https?:\/\/[^"']*(?:nexdrive|mobilejsr|genxfm|fastdl|vcloud|hubcloud|hubcdn|gdflix|gdlink|uploadflix|gdtot|filebee|filepress|dotflix|dgdrive|drive|direct-cloud|linkszilla|download)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = tokenRegex.exec(scanHtml)) !== null) {
        if (match[1]) {
            const headingText = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' '));
            if (!headingText) continue;
            // Ignore decorative/junk headings
            if (/screenshots|synopsis|storyline|movie\s*info|frequently\s*asked|watch\s*free\s*online|watch\s*online|please\s*note|keep\s*sharing|comment/i.test(headingText)) {
                if (/watch\s*(?:free|full\s*series)?\s*online/i.test(headingText)) {
                    currentHeading = '';
                }
                continue;
            }
            if (/(?:360p|480p|720p|1080p|2160p|4K|season|episode|ep\s*\d+|s\d+|web-dl|bluray|hdrip|hevc|x264|x265|hindi|english|dual)/i.test(headingText)) {
                const qMatch = headingText.match(/((?:Season\s*\d+|S\d+|Ep(?:isode)?\s*\d+)[\s\S]*|(?:[\[\{][^\]\}]{3,40}[\]\}]\s*)?(?:360p|480p|720p|1080p|2160p|4K)[\s\S]*)/i);
                currentHeading = qMatch ? qMatch[1].trim() : headingText;
            }
            continue;
        }

        const url = normalizeNexdriveAliasUrl(match[3]);
        const btnText = cleanButtonLabel(match[4]);

        if (!url || seenUrls.has(url)) continue;
        // Skip internal blog/comment/streaming/telegram links
        if (/vegamovie[sz]?\.|rogmovies\.|ssrmovies\.|cinevood\.|imdb\.com|#comment|playdrive|vglist|telegram|\/wp-content\/|how-to-download/i.test(url)) continue;
        if (/watch\s*(?:free\s*)?online/i.test(btnText)) continue;

        seenUrls.add(url);

        let headingForLink = currentHeading;
        if (!headingForLink) {
            // Try looking at the immediate preceding HTML text if no heading tag was matched
            const beforeSnippet = decodeHtmlEntities(
                scanHtml.slice(Math.max(0, match.index - 350), match.index).replace(/<[^>]+>/g, ' ')
            );
            const fallbackQ = beforeSnippet.match(/((?:Season\s*\d+|Ep(?:isode)?\s*\d+)[^|\n]{0,90}|\b(?:360p|480p|720p|1080p|2160p|4K)\b[^|\n]{0,80})$/i);
            if (fallbackQ) {
                headingForLink = fallbackQ[1].trim();
            }
        }

        let label = '';
        if (headingForLink && btnText) {
            // Avoid repeating Batch/Zip size if already clear
            label = `${headingForLink} • ${btnText}`;
        } else if (headingForLink) {
            label = headingForLink;
        } else if (btnText) {
            label = btnText;
        } else {
            label = `Quality Option ${links.length + 1}`;
        }

        links.push({
            url,
            text: label,
            qualityLabel: headingForLink || label,
            serverLabel: btnText || ''
        });
    }

    // Attach sibling server URLs (e.g. V-Cloud alongside G-Direct/FastDL) for the same quality as automatic fallbacks
    const byQuality = new Map();
    for (const item of links) {
        const key = (item.qualityLabel || '').trim();
        if (!key) continue;
        if (!byQuality.has(key)) byQuality.set(key, []);
        byQuality.get(key).push(item.url);
    }
    for (const item of links) {
        const key = (item.qualityLabel || '').trim();
        const siblings = (key && byQuality.get(key)) || [];
        const others = siblings.filter(u => u !== item.url);
        // Prefer vcloud/hubcloud/nexdrive fallbacks before fastdl
        others.sort((a, b) => {
            const score = (u) => /vcloud|hubcloud/i.test(u) ? 0 : (/nexdrive/i.test(u) ? 1 : 2);
            return score(a) - score(b);
        });
        if (others.length > 0) item.fallbackUrls = others;
    }

    return { title, posterUrl, links };
}

/**
 * Inspects a Nexdrive page for Web Series episodes (e.g. "-:Episodes: 1:-", "Episode 02", etc.).
 * Returns { isSeries: true, episodes: [...] } when multiple episodes exist,
 * or { isSeries: false, episodes: [] } for single movies / zip packs.
 */
async function getNexdriveEpisodes(nexdriveUrl, qualityLabel = '') {
    nexdriveUrl = normalizeNexdriveAliasUrl(nexdriveUrl);
    if (!nexdriveUrl || !nexdriveUrl.includes('nexdrive')) {
        return { isSeries: false, episodes: [] };
    }

    const { body } = await fetchUrl(nexdriveUrl, { Referer: 'https://vegamovies.latino/' });
    const pageTitleM = body.match(/<h1[^>]*entry-title[^>]*>([\s\S]*?)<\/h1>/i) || body.match(/<title>([\s\S]*?)<\/title>/i);
    const pageQuality = pageTitleM
        ? decodeHtmlEntities(pageTitleM[1].replace(/<[^>]+>/g, '')).replace(/\s*[–-]\s*Nexdrive.*$/i, '').trim()
        : '';

    const cleanQuality = (qualityLabel || pageQuality || '')
        .replace(/•\s*(?:G-Direct|V-Cloud|M-Cloud|V-Drive|FastDL|Download).*$/i, '')
        .trim();

    const contentStart = body.search(/class="[^"]*entry-inner[^"]*"|class="[^"]*entry-content[^"]*"|id="content"/i);
    const scanHtml = contentStart !== -1 ? body.slice(contentStart) : body;

    const episodes = [];
    let currentEp = null;

    const tokenRegex = /<(h[2-6])[^>]*>([\s\S]*?)<\/\1>|<p[^>]*>\s*<strong[^>]*>([\s\S]*?)<\/strong>\s*<\/p>|<a\s+[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;

    const flushCurrentEp = () => {
        if (!currentEp) return;
        const bestLink = currentEp.vcloud || currentEp.fallback || currentEp.fastdl;
        if (bestLink) {
            const epText = cleanQuality
                ? `${currentEp.label} (${cleanQuality})`
                : currentEp.label;
            const fallbackUrls = [currentEp.vcloud, currentEp.fallback, currentEp.fastdl].filter((u, i, arr) => u && arr.indexOf(u) === i && u !== bestLink);
            episodes.push({
                url: bestLink,
                text: epText,
                episodeLabel: currentEp.label,
                qualityLabel: cleanQuality,
                ...(fallbackUrls.length > 0 ? { fallbackUrls } : {})
            });
        }
        currentEp = null;
    };

    while ((match = tokenRegex.exec(scanHtml)) !== null) {
        if (match[1] || match[3]) {
            const rawHead = decodeHtmlEntities((match[2] || match[3] || '').replace(/<[^>]+>/g, ' '));
            if (!rawHead) continue;
            // Match episode markers like "-:Episodes: 1:-", "Episode 02", "Episode.01", "Ep 3", "S01E01", "Episode 1-5"
            const epMatch = rawHead.match(/(?:Episodes?|Ep)\.?[\s:\-]*(\d+(?:\s*[-–]\s*\d+)?)|(S\d{1,2}E\d{1,3})/i);
            if (epMatch) {
                flushCurrentEp();
                const epLabel = epMatch[2]
                    ? epMatch[2].toUpperCase()
                    : `Episode ${epMatch[1].replace(/\s+/g, '')}`;
                currentEp = { label: epLabel, fastdl: null, vcloud: null, fallback: null };
            }
            continue;
        }

        const href = match[4];
        if (!href || !currentEp) continue;
        if (href.includes('vglist') || href.includes('telegram') || href === '#') continue;

        if (href.includes('fastdl')) {
            if (!currentEp.fastdl) currentEp.fastdl = href;
        } else if (href.includes('vcloud')) {
            if (!currentEp.vcloud) currentEp.vcloud = href;
        } else if (href.includes('hubcloud') || href.includes('hubcdn') || href.includes('gdflix') || href.includes('gdlink') || href.includes('uploadflix') || href.includes('filebee') || href.includes('filepress') || href.includes('dotflix') || href.includes('vegadrive') || href.includes('transfer.it') || href.includes('googleusercontent')) {
            if (!currentEp.fallback) currentEp.fallback = href;
        }
    }
    flushCurrentEp();

    // If Nexdrive page has episode entries (2+ episodes, or explicitly labeled Episode), present episode picker
    if (episodes.length >= 2) {
        return {
            isSeries: true,
            qualityTitle: cleanQuality || pageQuality || 'Episodes',
            episodes
        };
    }

    return { isSeries: false, episodes: [] };
}

// Find all sibling episode source options (e.g. M-Cloud/V-Cloud alongside G-Direct/FastDL)
// for the same season + resolution so every episode gets extra fallback URLs.
function findSiblingEpisodeSourceOptions(parentOptions = [], selectedOption = null) {
    const ref = `${selectedOption?.text || ''} ${selectedOption?.qualityLabel || ''}`;
    const targetRes = normalizeQualityToken(ref);
    const targetSeason = extractSeasonToken(ref);
    const siblings = [];
    for (const option of (parentOptions || [])) {
        if (!option || !option.url || option === selectedOption) continue;
        if (isBatchOrPackOption(option)) continue;
        if (!/nexdrive|mobilejsr/i.test(option.url)) continue;
        const text = `${option.text || ''} ${option.qualityLabel || ''}`;
        const optRes = normalizeQualityToken(text);
        const optSeason = extractSeasonToken(text);
        if (targetRes && optRes !== targetRes) continue;
        if (targetSeason && optSeason !== targetSeason) continue;
        let score = 0;
        if (targetRes && optRes === targetRes) score += 4;
        if (targetSeason && optSeason === targetSeason) score += 4;
        // Prefer M-Cloud / Resumable sources (usually V-Cloud -> PixelDrain/R2) over FastDL/G-Direct (Google CDN)
        if (/m-?cloud|resumable/i.test(text)) score += 3;
        if (/g-?direct|instant/i.test(text)) score += 1;
        siblings.push({ option, score });
    }
    siblings.sort((a, b) => b.score - a.score);
    return siblings.map(s => s.option);
}

function episodeMatchKey(ep) {
    const num = parseEpisodeNumber(`${ep?.episodeLabel || ''} ${ep?.text || ''}`);
    if (num > 0) return `ep:${num}`;
    const label = String(ep?.episodeLabel || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return label ? `label:${label}` : '';
}

// Merge episode URLs from sibling server pages as automatic fallbacks, so a dead
// FastDL/FileBee source for one episode falls back to a working V-Cloud/PixelDrain mirror.
async function enrichEpisodeOptions(episodes = [], parentOptions = [], selectedOption = null) {
    if (!Array.isArray(episodes) || episodes.length === 0) return episodes;
    const siblings = findSiblingEpisodeSourceOptions(parentOptions, selectedOption).slice(0, 2);
    if (siblings.length === 0) return episodes;

    const extraByKey = new Map();
    const results = await Promise.allSettled(siblings.map(async (sib) => {
        const info = await getNexdriveEpisodes(sib.url, sib.qualityLabel || sib.text);
        return info;
    }));
    for (const res of results) {
        if (res.status !== 'fulfilled' || !res.value?.isSeries || !Array.isArray(res.value.episodes)) continue;
        for (const sep of res.value.episodes) {
            const key = episodeMatchKey(sep);
            if (!key) continue;
            if (!extraByKey.has(key)) extraByKey.set(key, []);
            const list = extraByKey.get(key);
            if (sep.url) list.push(sep.url);
            for (const fu of (sep.fallbackUrls || [])) list.push(fu);
        }
    }
    if (extraByKey.size === 0) return episodes;

    return episodes.map(ep => {
        const key = episodeMatchKey(ep);
        const extras = (key && extraByKey.get(key)) || [];
        const mergedFallback = [];
        const seen = new Set([ep.url]);
        const add = (u) => {
            if (u && typeof u === 'string' && u.startsWith('http') && !seen.has(u)) {
                seen.add(u);
                mergedFallback.push(u);
            }
        };
        // Sibling V-Cloud/PixelDrain links first, then original FileBee fallbacks, keeping no-op fastdl last
        extras.filter(u => !u.includes('fastdl')).forEach(add);
        (ep.fallbackUrls || []).filter(u => !u.includes('fastdl')).forEach(add);
        extras.filter(u => u.includes('fastdl')).forEach(add);
        (ep.fallbackUrls || []).filter(u => u.includes('fastdl')).forEach(add);
        // If primary ep.url is fastdl (Google CDN) and we have a non-fastdl mirror, promote the non-fastdl mirror to primary!
        if (ep.url && ep.url.includes('fastdl') && mergedFallback.length > 0 && !mergedFallback[0].includes('fastdl')) {
            const promoted = mergedFallback.shift();
            mergedFallback.push(ep.url);
            return { ...ep, url: promoted, ...(mergedFallback.length > 0 ? { fallbackUrls: mergedFallback } : {}) };
        }
        return { ...ep, ...(mergedFallback.length > 0 ? { fallbackUrls: mergedFallback } : {}) };
    });
}

function normalizeQualityToken(text) {
    const m = String(text || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
    if (!m) return '';
    return m[1].toLowerCase() === '4k' ? '2160p' : m[1].toLowerCase();
}

function extractSeasonToken(text) {
    const m = String(text || '').match(/\b(?:season\s*0*(\d+)\b|s0*(\d+)(?:e\d+|\b))/i);
    return m ? (m[1] || m[2]) : '';
}

function isBatchOrPackOption(option) {
    const text = `${option?.text || ''} ${option?.qualityLabel || ''}`;
    return /\b(?:batch|zip|season\s*pack|completed?\s+(?:season|series|web\s*series))\b/i.test(text) ||
        /\bcompleted?\b/i.test(text) && /\b(?:season|series|episodes?|s\d{1,2})\b/i.test(text);
}

// Find the Batch/ZIP option (e.g. "Season 2 480p ... Batch/Zip") matching a season/quality reference
function findMatchingBatchOption(parentOptions = [], reference = '') {
    const ref = String(reference || '');
    const targetRes = normalizeQualityToken(ref);
    const targetSeason = extractSeasonToken(ref);
    let best = null;
    let bestScore = -1;
    for (const option of (parentOptions || [])) {
        if (!option || !option.url || !isBatchOrPackOption(option)) continue;
        const text = `${option.text || ''} ${option.qualityLabel || ''}`;
        const optRes = normalizeQualityToken(text);
        const optSeason = extractSeasonToken(text);
        if (targetRes && optRes !== targetRes) continue;
        if (targetSeason && optSeason && optSeason !== targetSeason) continue;
        if (targetSeason && !optSeason) continue;
        let score = 0;
        if (targetRes && optRes === targetRes) score += 4;
        if (targetSeason && optSeason === targetSeason) score += 4;
        if (/\bbatch\b/i.test(text)) score += 2;
        if (/\bzip\b/i.test(text)) score += 1;
        if (score > bestScore) {
            bestScore = score;
            best = option;
        }
    }
    return best;
}

// Find the individual-episode source option (G-Direct / M-Cloud etc.) matching a Batch/ZIP option
function findMatchingEpisodeSourceOption(parentOptions = [], batchOption = null) {
    const ref = `${batchOption?.text || ''} ${batchOption?.qualityLabel || ''}`;
    const targetRes = normalizeQualityToken(ref);
    const targetSeason = extractSeasonToken(ref);
    let best = null;
    let bestScore = -1;
    for (const option of (parentOptions || [])) {
        if (!option || !option.url || option === batchOption) continue;
        if (isBatchOrPackOption(option)) continue;
        if (!/nexdrive|mobilejsr/i.test(option.url)) continue;
        const text = `${option.text || ''} ${option.qualityLabel || ''}`;
        const optRes = normalizeQualityToken(text);
        const optSeason = extractSeasonToken(text);
        if (targetRes && optRes !== targetRes) continue;
        if (targetSeason && optSeason !== targetSeason) continue;
        let score = 0;
        if (targetRes && optRes === targetRes) score += 4;
        if (targetSeason && optSeason === targetSeason) score += 4;
        if (/g-?direct|instant/i.test(text)) score += 2;
        if (/m-?cloud|resumable/i.test(text)) score += 1;
        if (score > bestScore) {
            bestScore = score;
            best = option;
        }
    }
    return best;
}

// Download every episode in a season sequentially and deliver each one as its own WhatsApp document (no ZIP)
// For web series batches: send poster + trailer ONCE, then all episodes 1 by 1 with no repeated info/status/link cards.
async function sendEpisodesOneByOne(kaif_sock, kaif_origin, session, kaif_msg) {
    const episodes = Array.isArray(session?.options) ? session.options : [];
    const movieSender = await getMovieSenderName(session?.sessionId);
    if (episodes.length === 0) {
        return await kaif_sock.sendMessage(kaif_origin, {
            text: `❌ *No episodes found to send 1 by 1.*\n\n📲 *${movieSender}*`
        }, { quoted: kaif_msg });
    }

    const seriesTitle = session.movieTitle || 'Web Series';
    const cleanSeriesName = cleanTrailerTitle(seriesTitle) || seriesTitle;

    // 1. Poster + series info (once)
    let posterBuffer = null;
    try {
        if (session.posterUrl) posterBuffer = await fetchImageBuffer(session.posterUrl);
    } catch (e) { }
    if (!posterBuffer) {
        try {
            const fallbackPoster = await searchPosterByTitle(cleanSeriesName || seriesTitle);
            if (fallbackPoster) posterBuffer = await fetchImageBuffer(fallbackPoster);
        } catch (e) { }
    }
    if (posterBuffer) {
        try {
            const qualityLine = session.qualityTitle ? `\n📺 *${session.qualityTitle}*` : '';
            await kaif_sock.sendMessage(kaif_origin, {
                image: posterBuffer,
                caption: `🎬 *${seriesTitle}*${qualityLine}\n\n📥 *Episodes:* ${episodes.length}\n\n👤 *${movieSender}*`
            }, { quoted: kaif_msg });
        } catch (e) { }
    }

    // 2. Trailer (once)
    try {
        const trailer = await getMovieTrailer(seriesTitle);
        if (trailer && trailer.url) {
            let trailerBuffer = null;
            try { trailerBuffer = await fetchMediaBuffer(trailer.url, 20000); } catch (e) { }
            await kaif_sock.sendMessage(kaif_origin, {
                video: trailerBuffer || { url: trailer.url },
                caption: `🎥 *Trailer: ${cleanSeriesName}*\n\n👤 *${movieSender}*`,
                mimetype: 'video/mp4'
            }, { quoted: kaif_msg });
        }
    } catch (e) { }

    // 3. Episodes one by one — only the episode documents, no repeated name/info/poster/trailer/status/link messages
    const batchPackOpt = session?.packOption || findMatchingBatchOption(session?.parentOptions || [], session?.qualityTitle || seriesTitle || '') || null;
    const batchState = {
        skipVegaPrimary: false,
        packZipUrls: [],
        pageCache: new Map(),
        packOption: batchPackOpt
    };
    const failedEpisodes = [];

    for (let i = 0; i < episodes.length; i++) {
        const rawEp = episodes[i];
        const ep = {
            ...rawEp,
            qualityLabel: rawEp?.qualityLabel || session?.qualityTitle || ''
        };
        const epLabel = ep.episodeLabel || `Episode ${i + 1}`;
        const epTitle = ep.episodeLabel ? `${seriesTitle} - ${ep.episodeLabel}` : seriesTitle;
        let delivered = false;
        for (let attempt = 1; attempt <= 2 && !delivered; attempt++) {
            try {
                delivered = await executeMovieDownload(
                    kaif_sock,
                    kaif_origin,
                    ep,
                    epTitle,
                    null,
                    kaif_msg,
                    session.sessionId || null,
                    session.qualityCaption,
                    {
                        skipStatus: true,
                        skipPoster: true,
                        skipTrailer: true,
                        skipDirectLink: true,
                        skipAutoForward: true,
                        batchEpisode: true,
                        batchState,
                        suppressErrorMessage: attempt === 1
                    }
                );
            } catch (err) {
                console.error(`[MOVIE] Episode ${i + 1}/${episodes.length} (attempt ${attempt}) failed:`, err.message);
            }
            if (!delivered && attempt === 1) {
                await new Promise(r => setTimeout(r, 2500));
            }
        }
        if (!delivered) {
            failedEpisodes.push(epLabel);
        }
        if (i < episodes.length - 1) {
            await new Promise(r => setTimeout(r, 1200));
        }
    }
    if (failedEpisodes.length > 0) {
        console.warn(`[MOVIE] Batch completed with ${failedEpisodes.length} undelivered episode(s): ${failedEpisodes.join(', ')}`);
    }
}

function parseHeadersToMeta(headers = {}) {
    let fileName = null;
    let fileSize = 'Unknown';
    const disp = headers['content-disposition'];
    if (disp) {
        const fnM = disp.match(/filename\*?=(?:UTF-8''|["']?)([^"';\r\n]+)["']?/i);
        if (fnM) {
            try { fileName = decodeURIComponent(fnM[1].trim()); } catch (e) { fileName = fnM[1].trim(); }
        } else if (/\.(?:mkv|mp4|avi|mov|webm|zip)$/i.test(disp.trim())) {
            try { fileName = decodeURIComponent(disp.trim()); } catch (e) { fileName = disp.trim(); }
        }
    }
    const len = parseInt(headers['content-length'], 10);
    if (!isNaN(len) && len > 0) {
        fileSize = len >= 1024 * 1024 * 1024
            ? (len / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
            : (len / (1024 * 1024)).toFixed(1) + ' MB';
    }
    return { fileName, fileSize };
}

function probeDirectUrl(directUrl, method = 'HEAD', redirects = 3) {
    if (method === 'HEAD' && directUrl && (directUrl.includes('r2.cloudflarestorage.com') || /uploadflix\./i.test(directUrl))) {
        method = 'GET';
    }
    return new Promise((resolve) => {
        try {
            if (redirects <= 0) return resolve({ fileName: null, fileSize: 'Unknown' });
            const u = new URL(directUrl);
            const ref = getMirrorReferer(directUrl);
            const client = u.protocol === 'https:' ? https : http;
            const req = client.request(directUrl, {
                method,
                headers: {
                    'User-Agent': USER_AGENT,
                    ...(ref ? { 'Referer': ref } : {}),
                    ...(method === 'GET' ? { 'Range': 'bytes=0-0' } : {})
                },
                timeout: 8000
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, directUrl).href;
                    res.destroy();
                    return probeDirectUrl(nextUrl, method, redirects - 1).then(resolve);
                }

                // Presigned S3/R2 GET URLs return 403/405 on HEAD — retry header-only probe via GET
                if (method === 'HEAD' && (res.statusCode === 403 || res.statusCode === 405 || res.statusCode === 500)) {
                    res.destroy();
                    return probeDirectUrl(directUrl, 'GET', redirects).then(resolve);
                }

                const meta = parseHeadersToMeta(res.headers);
                if (!meta.fileName && /\.(?:mkv|mp4)$/i.test(u.pathname)) {
                    try { meta.fileName = decodeURIComponent(u.pathname.split('/').pop()); } catch (e) {}
                }
                if (res.statusCode === 206 && res.headers['content-range']) {
                    const crM = res.headers['content-range'].match(/\/(\d+)$/);
                    if (crM) {
                        const totalBytes = parseInt(crM[1], 10);
                        if (!isNaN(totalBytes) && totalBytes > 0) {
                            meta.fileSize = totalBytes >= 1024 * 1024 * 1024
                                ? (totalBytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
                                : (totalBytes / (1024 * 1024)).toFixed(1) + ' MB';
                        }
                    }
                }
                res.destroy();
                resolve(meta);
            });
            req.on('error', () => resolve({ fileName: null, fileSize: 'Unknown' }));
            req.on('timeout', () => { req.destroy(); resolve({ fileName: null, fileSize: 'Unknown' }); });
            req.end();
        } catch (e) {
            resolve({ fileName: null, fileSize: 'Unknown' });
        }
    });
}

async function fetchWebStream(targetUrl) {
    if (typeof fetch !== 'function') {
        throw new Error('Global fetch API unavailable');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const ref = getMirrorReferer(targetUrl);
    try {
        const res = await fetch(targetUrl, {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal,
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
                ...(ref ? { 'Referer': ref } : {})
            }
        });
        if (!res.ok || !res.body) {
            throw new Error(`HTTP status ${res.status}`);
        }
        const stream = Readable.fromWeb(res.body);
        stream.headers = { 'content-length': res.headers.get('content-length') || '' };
        return stream;
    } finally {
        clearTimeout(timer);
    }
}

function downloadViaCurlToTemp(targetUrl, ext = '.mp4') {
    return new Promise((resolve, reject) => {
        const tmpFile = path.join(os.tmpdir(), `kaif_movie_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
        const ref = getMirrorReferer(targetUrl);
        const args = [
            '-g', '-L', '-s', '-S', '--fail',
            '--retry', '2', '--retry-delay', '2',
            '--connect-timeout', '20',
            '--max-time', '900',
            '-A', USER_AGENT,
            '-H', 'Accept: */*',
            '-H', 'Accept-Language: en-US,en;q=0.9',
            ...(ref ? ['-e', ref] : []),
            '-o', tmpFile,
            targetUrl
        ];
        execFile('curl', args, { timeout: 910000 }, (err, _stdout, stderr) => {
            if (err) {
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}
                return reject(new Error(stderr?.trim() || err.message));
            }
            try {
                const st = fs.statSync(tmpFile);
                if (!st.isFile() || st.size < 10240) {
                    fs.unlinkSync(tmpFile);
                    return reject(new Error('Downloaded temp file is empty or invalid'));
                }
                resolve({ filePath: tmpFile, sizeBytes: st.size });
            } catch (statErr) {
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}
                reject(statErr);
            }
        });
    });
}

function formatByteSize(bytes) {
    const num = parseInt(bytes, 10);
    if (isNaN(num) || num <= 0) return 'Unknown';
    return num >= 1024 * 1024 * 1024
        ? (num / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
        : (num / (1024 * 1024)).toFixed(1) + ' MB';
}

// Extract the single video file from a movie ZIP archive (e.g. HDHub TBOX .mkv.zip mirrors)
// so single-movie downloads are delivered as real MKV/MP4 files instead of ZIPs.
function extractSingleMovieFromZip(zipPath) {
    return new Promise((resolve, reject) => {
        let fd = null;
        let outPath = '';
        const fail = (msg) => {
            if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} fd = null; }
            if (outPath) { try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (e) {} }
            reject(new Error(msg));
        };
        try {
            const stat = fs.statSync(zipPath);
            if (!stat.isFile() || stat.size < 22) return fail('Invalid ZIP file');
            const tailLen = Math.min(stat.size, 65557);
            const tail = Buffer.alloc(tailLen);
            fd = fs.openSync(zipPath, 'r');
            fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
            let eocd = -1;
            for (let i = tail.length - 22; i >= 0; i--) {
                if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
            }
            if (eocd < 0) return fail('ZIP EOCD not found');
            const totalEntries = tail.readUInt16LE(eocd + 10);
            const cdSize = tail.readUInt32LE(eocd + 12);
            const cdOffset = tail.readUInt32LE(eocd + 16);
            if (!totalEntries || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return fail('Unsupported or empty ZIP');
            if (cdSize > 5 * 1024 * 1024 || cdOffset + cdSize > stat.size) return fail('Invalid ZIP central directory');
            const cd = Buffer.alloc(cdSize);
            fs.readSync(fd, cd, 0, cdSize, cdOffset);
            try { fs.closeSync(fd); } catch (e) {}
            fd = null;

            const mediaEntries = [];
            let p = 0;
            for (let i = 0; i < totalEntries; i++) {
                if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) return fail('Corrupt ZIP central directory');
                const flags = cd.readUInt16LE(p + 8);
                const method = cd.readUInt16LE(p + 10);
                const compSize = cd.readUInt32LE(p + 20);
                const uncompSize = cd.readUInt32LE(p + 24);
                const fnLen = cd.readUInt16LE(p + 28);
                const exLen = cd.readUInt16LE(p + 30);
                const cmLen = cd.readUInt16LE(p + 32);
                const localOffset = cd.readUInt32LE(p + 42);
                const name = cd.slice(p + 46, p + 46 + fnLen).toString('utf8');
                p += 46 + fnLen + exLen + cmLen;
                if (/\/$/.test(name)) continue;
                const extM = name.match(/\.(mkv|mp4|m4v|avi|mov|webm)$/i);
                if (!extM) continue;
                if (flags & 0x1) return fail('Encrypted ZIP entry');
                if (!compSize || compSize === 0xffffffff || uncompSize === 0xffffffff) return fail('Unsupported ZIP64 entry');
                if (uncompSize > 4 * 1024 * 1024 * 1024) return fail('Extracted video is too large');
                mediaEntries.push({ name, method, compSize, uncompSize, localOffset, ext: '.' + extM[1].toLowerCase() });
            }
            if (mediaEntries.length !== 1) return fail(`ZIP contains ${mediaEntries.length} media files`);
            const entry = mediaEntries[0];
            if (entry.method !== 0 && entry.method !== 8) return fail('Unsupported ZIP compression method');

            const lh = Buffer.alloc(30);
            fd = fs.openSync(zipPath, 'r');
            fs.readSync(fd, lh, 0, 30, entry.localOffset);
            if (lh.readUInt32LE(0) !== 0x04034b50) return fail('Invalid ZIP local header');
            const lfnLen = lh.readUInt16LE(26);
            const lexLen = lh.readUInt16LE(28);
            try { fs.closeSync(fd); } catch (e) {}
            fd = null;
            const dataStart = entry.localOffset + 30 + lfnLen + lexLen;
            if (dataStart + entry.compSize > stat.size) return fail('ZIP entry out of range');

            outPath = path.join(os.tmpdir(), `kaif_movie_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${entry.ext}`);
            const srcStream = fs.createReadStream(zipPath, { start: dataStart, end: dataStart + entry.compSize - 1 });
            const outStream = fs.createWriteStream(outPath);
            const stages = entry.method === 8 ? [srcStream, zlib.createInflateRaw(), outStream] : [srcStream, outStream];
            pipeline(...stages, (err) => {
                if (err) return fail(`ZIP extraction failed: ${err.message}`);
                try {
                    const st = fs.statSync(outPath);
                    if (!st.isFile() || st.size < 10240) return fail('Extracted video is empty');
                    resolve({ filePath: outPath, ext: entry.ext, fileName: entry.name, sizeBytes: st.size });
                } catch (e) {
                    fail(e.message);
                }
            });
        } catch (err) {
            fail(err.message);
        }
    });
}

// -----------------------------------------------------------------------------
// REMOTE SEASON-PACK .ZIP HTTP-RANGE SINGLE-EPISODE EXTRACTOR
// Reads only the 64 KB ZIP Central Directory via HTTP Range, locates the exact
// episode entry (e.g. S02E03.mkv), and streams + inflates ONLY that episode's
// byte slice (~100-250 MB) without downloading the entire multi-GB season ZIP.
// -----------------------------------------------------------------------------
const remoteZipIndexCache = new Map();

function fetchRemoteByteRange(targetUrl, startByte, endByte, timeoutMs = 20000, redirects = 5) {
    return new Promise((resolve, reject) => {
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        let u;
        try { u = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL')); }
        const client = u.protocol === 'https:' ? https : http;
        const ref = getMirrorReferer(targetUrl);
        const req = client.request(targetUrl, {
            method: 'GET',
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Range': `bytes=${startByte}-${endByte}`,
                ...(ref ? { 'Referer': ref } : {})
            },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                res.destroy();
                return fetchRemoteByteRange(nextUrl, startByte, endByte, timeoutMs, redirects - 1).then(resolve).catch(reject);
            }
            if (res.statusCode !== 206) {
                res.destroy();
                return reject(new Error(`Range request unsupported (HTTP ${res.statusCode})`));
            }
            const expectedMax = (endByte - startByte + 1) + 4096;
            let total = 0;
            const chunks = [];
            res.on('data', (chunk) => {
                total += chunk.length;
                if (total > expectedMax) {
                    res.destroy();
                    return reject(new Error('Range response exceeded requested slice'));
                }
                chunks.push(chunk);
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Range fetch timed out')); });
        req.end();
    });
}

function getRemoteFileTotalSize(targetUrl, useRangeGet = false, redirects = 5) {
    return new Promise((resolve, reject) => {
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        let u;
        try { u = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL')); }
        const client = u.protocol === 'https:' ? https : http;
        const ref = getMirrorReferer(targetUrl);
        const req = client.request(targetUrl, {
            method: useRangeGet ? 'GET' : 'HEAD',
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                ...(useRangeGet ? { 'Range': 'bytes=0-0' } : {}),
                ...(ref ? { 'Referer': ref } : {})
            },
            timeout: 12000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                res.destroy();
                return getRemoteFileTotalSize(nextUrl, useRangeGet, redirects - 1).then(resolve).catch(reject);
            }
            if (!useRangeGet && (res.statusCode === 403 || res.statusCode === 405 || res.statusCode === 500 || !res.headers['content-length'])) {
                res.destroy();
                return getRemoteFileTotalSize(targetUrl, true, redirects).then(resolve).catch(reject);
            }
            let totalSize = 0;
            const cr = String(res.headers['content-range'] || '');
            const crM = cr.match(/\/(\d+)\s*$/);
            if (crM) {
                totalSize = Number(crM[1]);
            } else if (res.statusCode === 200 && res.headers['content-length']) {
                totalSize = Number(res.headers['content-length']);
            }
            res.destroy();
            if (!Number.isFinite(totalSize) || totalSize < 100) {
                return reject(new Error(`Unable to determine remote ZIP size (HTTP ${res.statusCode})`));
            }
            resolve(totalSize);
        });
        req.on('error', (err) => {
            if (!useRangeGet) return getRemoteFileTotalSize(targetUrl, true, redirects).then(resolve).catch(reject);
            reject(err);
        });
        req.on('timeout', () => {
            req.destroy();
            if (!useRangeGet) return getRemoteFileTotalSize(targetUrl, true, redirects).then(resolve).catch(reject);
            reject(new Error('Size probe timed out'));
        });
        req.end();
    });
}

async function getRemoteZipMediaEntries(zipUrl) {
    const cached = remoteZipIndexCache.get(zipUrl);
    if (cached && (Date.now() - cached.ts < 25 * 60 * 1000)) {
        return cached.entries;
    }
    const totalSize = await getRemoteFileTotalSize(zipUrl);
    const tailLen = Math.min(totalSize, 65557);
    const tailStart = totalSize - tailLen;
    const tail = await fetchRemoteByteRange(zipUrl, tailStart, totalSize - 1, 20000);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Remote ZIP EOCD not found');

    let totalEntries = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);

    // Handle ZIP64 EOCD Locator (0x07064b50) if archive > 4 GB
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
            const z64EocdOffset = Number(tail.readBigUInt64LE(eocd - 12));
            const z64Buf = (z64EocdOffset >= tailStart && z64EocdOffset + 56 <= totalSize)
                ? tail.slice(z64EocdOffset - tailStart, z64EocdOffset - tailStart + 56)
                : await fetchRemoteByteRange(zipUrl, z64EocdOffset, z64EocdOffset + 55, 15000);
            if (z64Buf.length >= 56 && z64Buf.readUInt32LE(0) === 0x06064b50) {
                totalEntries = Number(z64Buf.readBigUInt64LE(32));
                cdSize = Number(z64Buf.readBigUInt64LE(40));
                cdOffset = Number(z64Buf.readBigUInt64LE(48));
            }
        }
    }

    if (!totalEntries || cdSize <= 0 || cdSize > 8 * 1024 * 1024 || cdOffset + cdSize > totalSize) {
        throw new Error('Invalid remote ZIP central directory');
    }

    const cd = (cdOffset >= tailStart && (cdOffset - tailStart + cdSize) <= tail.length)
        ? tail.slice(cdOffset - tailStart, cdOffset - tailStart + cdSize)
        : await fetchRemoteByteRange(zipUrl, cdOffset, cdOffset + cdSize - 1, 20000);

    const entries = [];
    let p = 0;
    for (let i = 0; i < totalEntries && p + 46 <= cd.length; i++) {
        if (cd.readUInt32LE(p) !== 0x02014b50) break;
        const flags = cd.readUInt16LE(p + 8);
        const method = cd.readUInt16LE(p + 10);
        let compSize = cd.readUInt32LE(p + 20);
        let uncompSize = cd.readUInt32LE(p + 24);
        const fnLen = cd.readUInt16LE(p + 28);
        const exLen = cd.readUInt16LE(p + 30);
        const cmLen = cd.readUInt16LE(p + 32);
        let localOffset = cd.readUInt32LE(p + 42);
        const name = cd.slice(p + 46, p + 46 + fnLen).toString('utf8');
        const extraBuf = cd.slice(p + 46 + fnLen, p + 46 + fnLen + exLen);
        p += 46 + fnLen + exLen + cmLen;

        if ((compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) && extraBuf.length >= 4) {
            let ep = 0;
            while (ep + 4 <= extraBuf.length) {
                const headerId = extraBuf.readUInt16LE(ep);
                const dataSize = extraBuf.readUInt16LE(ep + 2);
                if (headerId === 0x0001) {
                    let zp = ep + 4;
                    const zEnd = Math.min(extraBuf.length, ep + 4 + dataSize);
                    if (uncompSize === 0xffffffff && zp + 8 <= zEnd) { uncompSize = Number(extraBuf.readBigUInt64LE(zp)); zp += 8; }
                    if (compSize === 0xffffffff && zp + 8 <= zEnd) { compSize = Number(extraBuf.readBigUInt64LE(zp)); zp += 8; }
                    if (localOffset === 0xffffffff && zp + 8 <= zEnd) { localOffset = Number(extraBuf.readBigUInt64LE(zp)); zp += 8; }
                    break;
                }
                ep += 4 + dataSize;
            }
        }

        if (/\/$/.test(name) || (flags & 0x1)) continue;
        if (method !== 0 && method !== 8) continue;
        const baseName = name.split('/').pop() || name;
        if (/^\._|\bsample\b/i.test(baseName)) continue;
        const extM = baseName.match(/\.(mkv|mp4|m4v|avi|mov|webm)$/i);
        if (!extM || !compSize || uncompSize > 2.2 * 1024 * 1024 * 1024) continue;

        let epNum = parseEpisodeNumber(baseName);
        if (!epNum) {
            const stripped = baseName
                .replace(/\b(?:19|20)\d{2}\b/g, ' ')
                .replace(/\b(?:2160|1080|720|480|360)p?\b/gi, ' ')
                .replace(/\b(?:x264|x265|h264|h265|10bit|5\.1|2\.0|dd5\.1)\b/gi, ' ');
            const bareM = stripped.match(/(?:^|[\s._\-])0*(\d{1,2})(?=[\s._\-\[\(]|\.(?:mkv|mp4|m4v|avi|mov|webm)$)/i);
            if (bareM) epNum = parseInt(bareM[1], 10);
        }

        entries.push({
            name,
            baseName,
            epNum,
            method,
            compSize,
            uncompSize,
            localOffset,
            ext: '.' + extM[1].toLowerCase()
        });
    }

    if (remoteZipIndexCache.size > 40) {
        const firstKey = remoteZipIndexCache.keys().next().value;
        if (firstKey) remoteZipIndexCache.delete(firstKey);
    }
    remoteZipIndexCache.set(zipUrl, { ts: Date.now(), entries });
    return entries;
}

function streamRemoteZipSliceToFile(targetUrl, dataStart, dataEnd, method, outPath, redirects = 5) {
    return new Promise((resolve, reject) => {
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        let u;
        try { u = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL')); }
        const client = u.protocol === 'https:' ? https : http;
        const ref = getMirrorReferer(targetUrl);
        let settled = false;
        const doneErr = (err) => {
            if (settled) return;
            settled = true;
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (e) {}
            reject(err);
        };

        const req = client.request(targetUrl, {
            method: 'GET',
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': '*/*',
                'Connection': 'keep-alive',
                'Range': `bytes=${dataStart}-${dataEnd}`,
                ...(ref ? { 'Referer': ref } : {})
            },
            timeout: 30000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, targetUrl).href;
                res.destroy();
                return streamRemoteZipSliceToFile(nextUrl, dataStart, dataEnd, method, outPath, redirects - 1).then(resolve).catch(reject);
            }
            if (res.statusCode !== 206) {
                res.destroy();
                return doneErr(new Error(`Expected HTTP 206 for ZIP slice, got ${res.statusCode}`));
            }
            req.setTimeout(10 * 60 * 1000);
            const expectedBytes = dataEnd - dataStart + 1;
            let receivedBytes = 0;
            res.on('data', (c) => { receivedBytes += c.length; });

            const outStream = fs.createWriteStream(outPath);
            const stages = method === 8 ? [res, zlib.createInflateRaw(), outStream] : [res, outStream];
            pipeline(...stages, (err) => {
                if (err) return doneErr(new Error(`Remote ZIP slice inflate failed: ${err.message}`));
                if (receivedBytes < expectedBytes) {
                    return doneErr(new Error(`Truncated remote ZIP slice (${receivedBytes}/${expectedBytes} bytes)`));
                }
                try {
                    const st = fs.statSync(outPath);
                    if (!st.isFile() || st.size < 10240) return doneErr(new Error('Extracted episode file is empty'));
                    if (!settled) {
                        settled = true;
                        resolve(st.size);
                    }
                } catch (e) {
                    doneErr(e);
                }
            });
        });
        req.on('error', doneErr);
        req.on('timeout', () => { req.destroy(); doneErr(new Error('Remote ZIP slice stream timed out')); });
        req.end();
    });
}

async function extractEpisodeFromRemoteZip(zipUrl, targetEpisode) {
    if (!zipUrl || !targetEpisode || targetEpisode <= 0) return null;
    const entries = await getRemoteZipMediaEntries(zipUrl);
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error('No video episodes found in remote Season ZIP');
    }
    const entry = entries.find(e => e.epNum === targetEpisode);
    if (!entry) {
        throw new Error(`Episode ${targetEpisode} not found inside Season ZIP (${entries.length} files)`);
    }

    const lh = await fetchRemoteByteRange(zipUrl, entry.localOffset, entry.localOffset + 29, 15000);
    if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) {
        throw new Error('Invalid local file header in remote Season ZIP');
    }
    const lfnLen = lh.readUInt16LE(26);
    const lexLen = lh.readUInt16LE(28);
    const dataStart = entry.localOffset + 30 + lfnLen + lexLen;
    const dataEnd = dataStart + entry.compSize - 1;

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const outPath = path.join(os.tmpdir(), `kaif_ep${targetEpisode}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${entry.ext}`);
        try {
            console.log(`[REMOTE-ZIP] Streaming Episode ${targetEpisode} (${entry.baseName}, ${formatByteSize(entry.compSize)}) via HTTP Range...`);
            const sizeBytes = await streamRemoteZipSliceToFile(zipUrl, dataStart, dataEnd, entry.method, outPath);
            console.log(`[REMOTE-ZIP] Extracted Episode ${targetEpisode}: ${entry.baseName} (${formatByteSize(sizeBytes)})`);
            return {
                filePath: outPath,
                fileName: entry.baseName,
                sizeBytes,
                ext: entry.ext
            };
        } catch (err) {
            lastErr = err;
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (e) {}
            if (attempt === 1) await new Promise(r => setTimeout(r, 1500));
        }
    }
    throw lastErr || new Error('Failed to extract episode from remote Season ZIP');
}

async function openStreamWithMirrors(movieData) {
    const candidates = [];
    const seen = new Set();
    const add = (u) => {
        if (u && typeof u === 'string' && u.startsWith('http') && !seen.has(u)) {
            seen.add(u);
            candidates.push(u);
        }
    };
    add(movieData?.downloadUrl);
    if (Array.isArray(movieData?.mirrorUrls)) {
        movieData.mirrorUrls.forEach(add);
    }
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
        const url = candidates[i];
        try {
            const stream = await getRemoteStream(url);
            if (movieData && url !== movieData.downloadUrl) {
                console.log(`[MOVIE-STREAM] Switched to fallback mirror #${i + 1}: ${new URL(url).hostname}`);
                movieData.downloadUrl = url;
            }
            return stream;
        } catch (err) {
            lastErr = err;
            console.warn(`[MOVIE-STREAM] Mirror #${i + 1} (${new URL(url).hostname}) failed: ${err.message}`);
        }
    }
    throw lastErr || new Error('All download mirrors failed.');
}

function rankMirrorUrls(urls = []) {
    // Prefer mirrors that benchmark as fastest from typical bot hosts.
    // Note: presigned r2.cloudflarestorage.com links can be heavily throttled
    // (~300-400 KB/s) compared with PixelDrain (~3-4 MB/s), so keep them below PixelDrain.
    const rank = (u) => {
        if (/pixeldrain\.dev/i.test(u)) return 0;
        if (/pixeldrain\.com/i.test(u)) return 1;
        if (/r2\.dev/i.test(u)) return 2;
        if (/uploadflix\./i.test(u)) return 3;
        if (/r2\.cloudflarestorage\.com/i.test(u)) return 4;
        if (/pixeldrain\./i.test(u)) return 5;
        if (/workers\.dev/i.test(u)) return 6;
        if (/googleusercontent\.com/i.test(u)) return 9;
        return 7;
    };
    return [...urls].sort((a, b) => rank(a) - rank(b));
}

async function resolveVegamoviesDownload(optionUrl, fallbackTitle = 'Movie File', extraFallbackUrls = []) {
    const mirrorUrls = [];
    const diagNotes = [];
    const seenM = new Set();
    const addM = (u) => {
        if (u && typeof u === 'string' && u.startsWith('http') && !seenM.has(u)) {
            seenM.add(u);
            mirrorUrls.push(u);
        }
    };

    try {
        const primaryMirrors = await resolveVegamoviesMirrors(optionUrl, 0, diagNotes);
        primaryMirrors.forEach(addM);
    } catch (e) {
        diagNotes.push(`primary: ${e.message}`.slice(0, 80));
        if (!Array.isArray(extraFallbackUrls) || extraFallbackUrls.length === 0) {
            e._diagNotes = diagNotes;
            throw e;
        }
    }

    // If primary only yielded Google CDN / a slow mirror (or failed), also resolve sibling fallback buttons (e.g. V-Cloud)
    // so every episode gets fast PixelDrain / R2 / UploadFlix mirrors as backups.
    const hasFastMirror = mirrorUrls.some(u => /pixeldrain\.|uploadflix\.|r2\.dev/i.test(u));
    if ((!hasFastMirror || mirrorUrls.length === 0) && Array.isArray(extraFallbackUrls)) {
        const cleanFallbacks = extraFallbackUrls.filter(u => u && !String(u).includes('fastdl'));
        for (const fbUrl of cleanFallbacks.slice(0, 3)) {
            try {
                const fbMirrors = await resolveVegamoviesMirrors(fbUrl, 0, diagNotes);
                fbMirrors.forEach(addM);
            } catch (e) {
                diagNotes.push(`sibling: ${e.message}`.slice(0, 80));
            }
        }
    }

    // Always prioritize Cloudflare R2 -> PixelServer 2 -> Workers/CDN -> Google CDN last
    const rankedMirrors = rankMirrorUrls(mirrorUrls);
    mirrorUrls.length = 0;
    rankedMirrors.forEach(u => mirrorUrls.push(u));

    const directUrl = mirrorUrls[0];
    if (!directUrl) {
        const noMirrorErr = new Error('Could not resolve download link from Vegamovies / Nexdrive.');
        noMirrorErr._diagNotes = diagNotes;
        throw noMirrorErr;
    }
    try {
        console.log(`[VEGA-MIRRORS] Resolved ${mirrorUrls.length} mirror(s): ${mirrorUrls.map(u => new URL(u).hostname).join(', ')}`);
    } catch (e) {}

    let fileName = fallbackTitle;
    let fileSize = 'Unknown';
    let resolution = 'HD';

    // Extract size hint from title/label (e.g. [350MB], [1.6GB]) before probing
    const hintSizeM = String(fallbackTitle || '').match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
    if (hintSizeM) {
        fileSize = hintSizeM[1].toUpperCase();
    }

    // Avoid firing an extra HEAD/GET probe at googleusercontent.com (Google CDN rate-limits back-to-back hits with 429)
    if (!directUrl.includes('googleusercontent.com')) {
        try {
            const probed = await probeDirectUrl(directUrl);
            if (probed.fileName) fileName = probed.fileName;
            if (probed.fileSize && probed.fileSize !== 'Unknown') fileSize = probed.fileSize;
        } catch (e) {}
    }

    // FileBee/FilePress API returns the real release filename + exact byte size
    const fbMeta = filebeeResolvedMeta.get(directUrl);
    if (fbMeta) {
        if (fbMeta.fileName) fileName = fbMeta.fileName;
        if (fbMeta.fileSize && fbMeta.fileSize !== 'Unknown') fileSize = fbMeta.fileSize;
    }

    const resM = String(fileName || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i) ||
                 String(fallbackTitle || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
    if (resM) resolution = resM[1].toUpperCase();

    return {
        fileName,
        fileSize,
        resolution,
        downloadUrl: directUrl,
        mirrorUrls,
        fromFilebee: mirrorUrls.some(u => filebeeResolvedMeta.has(u)),
        _diagNotes: diagNotes
    };
}

async function searchVegamovies(query, allowFallback = true) {
    const baseUrl = await getVegamoviesBaseUrl();
    const searchUrl = `${baseUrl}/ts-search.php?q=${encodeURIComponent(query)}&page=1`;
    let results = [];
    try {
        const { body } = await fetchUrl(searchUrl, {
            Referer: `${baseUrl}/search.html?q=${encodeURIComponent(query)}`,
            Accept: 'application/json, text/plain, */*'
        });

        const json = JSON.parse(body);
        if (json.hits && Array.isArray(json.hits) && json.hits.length > 0) {
            results = json.hits.map(hit => {
                const doc = hit.document || {};
                const cleanTitle = cleanMovieTitle(doc.post_title || 'Untitled');
                const url = doc.permalink ? (doc.permalink.startsWith('http') ? doc.permalink : `${baseUrl}${doc.permalink}`) : '';
                return {
                    title: cleanTitle,
                    url: url,
                    posterUrl: doc.post_thumbnail || null,
                    category: doc.category || [],
                    source: 'VEGAMOVIES'
                };
            }).filter(r => r.url);
        }
    } catch (e) {
        console.error('[VEGA] Search JSON parse error:', e.message);
    }

    // 2nd priority fallback: Cinevood (cinevood.college), then 3rd priority: Rogmovies
    if (results.length === 0 && allowFallback) {
        try {
            const cineFallback = await searchCinevood(query, false);
            if (cineFallback && cineFallback.length > 0) {
                return cineFallback;
            }
        } catch (e) {}
        try {
            const rogFallback = await searchRogmovies(query, false);
            if (rogFallback && rogFallback.length > 0) {
                return rogFallback;
            }
        } catch (e) {}
    }

    return results;
}

async function getVegamoviesDownloadLinks(movieUrl) {
    let siteBase = await getVegamoviesBaseUrl();
    if (movieUrl.includes('cinevood')) siteBase = await getCinevoodBaseUrl();
    else if (movieUrl.includes('rogmovies')) siteBase = await getRogmoviesBaseUrl();
    const referer = `${siteBase}/`;
    const { body } = await fetchUrl(movieUrl, { Referer: referer });
    return parseVegaStyleDownloadLinks(body, /(?:Vegamovie[sz]?|RogMovies|Cine[Vv]ood).*/i);
}

// -----------------------------------------------------------------------------
// ROGMOVIES LINK RESOLVER & SCRAPER
// -----------------------------------------------------------------------------
async function searchRogmovies(query, allowFallback = true) {
    const baseUrl = await getRogmoviesBaseUrl();
    const searchUrl = `${baseUrl}/ts-search.php?q=${encodeURIComponent(query)}&page=1`;
    let results = [];
    try {
        const { body } = await fetchUrl(searchUrl, {
            Referer: `${baseUrl}/search.html?q=${encodeURIComponent(query)}`,
            Accept: 'application/json, text/plain, */*'
        });

        const json = JSON.parse(body);
        if (json.hits && Array.isArray(json.hits) && json.hits.length > 0) {
            results = json.hits.map(hit => {
                const doc = hit.document || {};
                const cleanTitle = cleanMovieTitle(doc.post_title || 'Untitled');
                const url = doc.permalink ? (doc.permalink.startsWith('http') ? doc.permalink : `${baseUrl}${doc.permalink}`) : '';
                return {
                    title: cleanTitle,
                    url: url,
                    posterUrl: doc.post_thumbnail || null,
                    category: doc.category || [],
                    source: 'ROGMOVIES'
                };
            }).filter(r => r.url);
        }
    } catch (e) {
        console.error('[ROG] Search JSON parse error:', e.message);
    }

    // 2nd priority fallback: Cinevood (cinevood.college), then 3rd priority: Vegamovies
    if (results.length === 0 && allowFallback) {
        try {
            const cineFallback = await searchCinevood(query, false);
            if (cineFallback && cineFallback.length > 0) {
                return cineFallback;
            }
        } catch (e) {}
        try {
            const vegaFallback = await searchVegamovies(query, false);
            if (vegaFallback && vegaFallback.length > 0) {
                return vegaFallback;
            }
        } catch (e) {}
    }

    return results;
}

async function getRogmoviesDownloadLinks(movieUrl) {
    let siteBase = await getRogmoviesBaseUrl();
    if (movieUrl.includes('cinevood')) siteBase = await getCinevoodBaseUrl();
    else if (/vegamovie[sz]?/i.test(movieUrl)) siteBase = await getVegamoviesBaseUrl();
    const { body } = await fetchUrl(movieUrl, { Referer: `${siteBase}/` });
    return parseVegaStyleDownloadLinks(body, /(?:RogMovies|Vegamovie[sz]?|Cine[Vv]ood).*/i);
}

// -----------------------------------------------------------------------------
// CINEVOOD (cinevood.college) SEARCH & LINK SCRAPER
// -----------------------------------------------------------------------------
async function searchCinevood(query, allowFallback = true) {
    const baseUrl = await getCinevoodBaseUrl();
    const parseCineSearchHtml = (html, hostStr) => {
        const list = [];
        const seen = new Set();
        const articleMatches = String(html || '').match(/<article[^>]*>([\s\S]*?)<\/article>/gi) || [];
        for (const art of articleMatches) {
            const entryLinkM = art.match(/<(?:h1|h2)[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>[\s\S]*?<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
                || art.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]+title=["']([^"']+)["']/i);
            if (!entryLinkM) continue;
            const url = entryLinkM[1].trim();
            if (!url || seen.has(url) || /\/(?:category|tag|page|author)\//i.test(url)) continue;
            seen.add(url);
            const rawTitle = decodeHtmlEntities(entryLinkM[2].replace(/<[^>]+>/g, ''))
                .replace(/^Download\*?\s+/i, '')
                .replace(/\s*\|\s*Free\s*Download.*$/i, '')
                .trim();
            // Skip pure trailer/teaser announcement posts that carry no release quality markers
            if (/\bofficial\s+(?:hindi\s+|english\s+)?(?:teaser|trailer)\b/i.test(rawTitle) &&
                !/\b(?:360p|480p|720p|1080p|2160p|4k|web-?dl|webrip|bluray|hdrip|hdtc|camrip)\b/i.test(rawTitle)) {
                seen.delete(url);
                continue;
            }
            const title = cleanMovieTitle(rawTitle);

            // Prefer highest-res poster from srcset if available, otherwise img src
            let posterUrl = null;
            const srcsetM = art.match(/srcset=["']([^"']+)["']/i);
            if (srcsetM) {
                const parts = srcsetM[1].split(',').map(s => s.trim().split(/\s+/)[0]).filter(u => u && u.startsWith('http'));
                if (parts.length > 0) posterUrl = parts[parts.length - 1];
            }
            if (!posterUrl) {
                posterUrl = extractPosterFromHtml(art, title);
            }
            if (posterUrl && posterUrl.startsWith('/')) {
                posterUrl = `${hostStr}${posterUrl}`;
            }

            list.push({
                title,
                url,
                posterUrl,
                source: 'CINEVOOD'
            });
        }
        return list;
    };

    const queryVariants = [query];
    // Retry dotted acronym form on WordPress search (e.g. "kgf" -> "k.g.f", "kgf 2" -> "k.g.f 2")
    const dottedVariant = String(query || '').replace(/\b([a-zA-Z]{3,4})\b/, (m) => {
        if (/^(?:the|and|war|leo|don|raw|uri|pk)$/i.test(m)) return m;
        return m.split('').join('.');
    });
    if (dottedVariant && dottedVariant !== query) {
        queryVariants.push(dottedVariant);
    }

    let results = [];
    for (const qVar of queryVariants) {
        try {
            const searchUrl = `${baseUrl}/?s=${encodeURIComponent(qVar)}`;
            const { body, finalUrl } = await fetchUrl(searchUrl, { Referer: `${baseUrl}/` });
            if (finalUrl) {
                try {
                    const u = new URL(finalUrl);
                    cachedCineBaseUrl = `${u.protocol}//${u.host}`;
                    cineBaseUrlFetchedAt = Date.now();
                } catch (e) {}
            }
            results = parseCineSearchHtml(body, cachedCineBaseUrl || baseUrl);
            if (results.length > 0) break;
        } catch (e) {
            console.error('[CINE] Search error:', e.message);
        }
    }

    if (results.length === 0 && allowFallback) {
        try {
            const vegaFallback = await searchVegamovies(query, false);
            if (vegaFallback && vegaFallback.length > 0) return vegaFallback;
        } catch (e) {}
        try {
            const rogFallback = await searchRogmovies(query, false);
            if (rogFallback && rogFallback.length > 0) return rogFallback;
        } catch (e) {}
    }

    return results;
}

async function getCinevoodDownloadLinks(movieUrl) {
    let siteBase = await getCinevoodBaseUrl();
    if (/vegamovie[sz]?/i.test(movieUrl)) siteBase = await getVegamoviesBaseUrl();
    else if (movieUrl.includes('rogmovies')) siteBase = await getRogmoviesBaseUrl();
    const { body } = await fetchUrl(movieUrl, { Referer: `${siteBase}/` });
    return parseVegaStyleDownloadLinks(body, /(?:Cine[Vv]ood|Vegamovie[sz]?|RogMovies).*/i);
}

// -----------------------------------------------------------------------------
// POSTER & IMAGE EXTRACTION HELPER
// -----------------------------------------------------------------------------
function extractPosterFromHtml(html, movieTitle = '') {
    if (!html) return null;

    // Scope search to article or post content if full page HTML was passed
    let scopedHtml = html;
    const contentMatch = html.match(/<div[^>]*class="[^"]*(?:post-single-content|entry-content)[^"]*"[^>]*>([sS]*?)<\/div>/i)
        || html.match(/<article[^>]*>([sS]*?)<\/article>/i);
    if (contentMatch) {
        scopedHtml = contentMatch[1];
    }

    // 1. Look inside <p class="posterbrrip"> (SSRmovies primary movie poster container)
    const posterBrrip = (contentMatch ? html : scopedHtml).match(/<p[^>]*class="[^"]*posterbrrip[^"]*"[^>]*>[\s\S]*?<img[^>]+src=["'](https?:\/\/[^"'\s]+)["']/i);
    if (posterBrrip && !posterBrrip[1].includes('Logo') && !posterBrrip[1].startsWith('data:')) {
        return posterBrrip[1].trim();
    }

    // 2. Look inside <div class="featured-thumbnail"> (Nelio EFI featured thumbnails on search cards & single posts)
    const featuredMatch = (contentMatch ? html : scopedHtml).match(/class="[^"]*featured-thumbnail[^"]*"[^>]*>[\s\S]*?background:\s*url\(['"]?(https?:\/\/[^'")\s]+)['"]?\)/i)
        || (contentMatch ? html : scopedHtml).match(/class="[^"]*featured-thumbnail[^"]*"[^>]*>[\s\S]*?src=["'](https?:\/\/[^"'\s]+)["']/i);
    if (featuredMatch && !featuredMatch[1].includes('Logo') && !featuredMatch[1].startsWith('data:')) {
        return featuredMatch[1].trim();
    }

    // 3. Look inside post-single-content or entry-content for aligncenter image (excluding screenshots/banners)
    const imgRegex = /<img[^>]+src=["'](https?:\/\/[^"'\s]+)["'][^>]*>/gi;
    let m;
    while ((m = imgRegex.exec(scopedHtml)) !== null) {
        const fullTag = m[0];
        const src = m[1];
        if (src.includes('Logo') || src.includes('Screenshots') || src.includes('banner') || src.endsWith('.gif') || src.endsWith('.svg') || src.startsWith('data:')) {
            continue;
        }
        if (fullTag.includes('aligncenter') || fullTag.includes('wp-post-image') || fullTag.includes('poster') || (movieTitle && fullTag.toLowerCase().includes(movieTitle.toLowerCase()))) {
            return src.trim();
        }
    }

    return null;
}

async function searchSsrmovies(query, allowFallback = true) {
    const baseUrl = await getSsrmoviesBaseUrl();
    const searchUrl = `${baseUrl}/?s=${encodeURIComponent(query)}`;
    const { body, finalUrl } = await fetchUrl(searchUrl);
    if (finalUrl) {
        try {
            const u = new URL(finalUrl);
            cachedSsrBaseUrl = `${u.protocol}//${u.host}`;
            ssrBaseUrlFetchedAt = Date.now();
        } catch (e) {}
    }

    const results = [];
    const seen = new Set();

    // Parse each <article> card independently to guarantee exact movie poster mapping
    const articleMatches = body.match(/<article[^>]*>([\s\S]*?)<\/article>/gi) || [];
    for (const art of articleMatches) {
        const titleM = art.match(/<h2[^>]*>[\s\S]*?<a[^>]*>([^<]+)<\/a>/i) || art.match(/title="([^"]+)"/);
        const hrefM = art.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"/i) || art.match(/href="([^"]+)"/);
        if (titleM && hrefM && /https?:\/\/[^\s"']*ssrmovies[^\s"']*/i.test(hrefM[1])) {
            const url = hrefM[1];
            if (!seen.has(url) && !url.includes('/category/') && !url.includes('/page/')) {
                seen.add(url);
                const rawTitle = titleM[1].replace(/&#8217;/g, "'").replace(/&#038;/g, "&").trim();
                const cleanTitleStr = cleanMovieTitle(rawTitle);
                const poster = extractPosterFromHtml(art, cleanTitleStr);
                results.push({
                    title: cleanTitleStr,
                    url: url,
                    posterUrl: poster
                });
            }
        }
    }

    // Fallback if no articles matched
    if (results.length === 0) {
        const matches = body.match(/<a\s+[^>]*href="([^"]+)"\s+title="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi) || [];
        for (const match of matches) {
            const hrefM = match.match(/href="([^"]+)"/);
            const titleM = match.match(/title="([^"]+)"/);
            if (hrefM && titleM && /https?:\/\/[^\s"']*ssrmovies[^\s"']*/i.test(hrefM[1])) {
                const url = hrefM[1];
                if (!seen.has(url) && !url.includes('/category/') && !url.includes('/page/')) {
                    seen.add(url);
                    const poster = extractPosterFromHtml(match);
                    results.push({
                        title: cleanMovieTitle(titleM[1].replace(/&#8217;/g, "'").replace(/&#038;/g, "&").trim()),
                        url: url,
                        posterUrl: poster
                    });
                }
            }
        }
    }

    // 2nd priority fallback: Cinevood (cinevood.college), then 3rd priority: Vegamovies / Rogmovies
    if (results.length === 0 && allowFallback) {
        try {
            const cineFallback = await searchCinevood(query, false);
            if (cineFallback && cineFallback.length > 0) return cineFallback;
        } catch (e) {}
        try {
            const vegaFallback = await searchVegamovies(query, false);
            if (vegaFallback && vegaFallback.length > 0) return vegaFallback;
        } catch (e) {}
        try {
            const rogFallback = await searchRogmovies(query, false);
            if (rogFallback && rogFallback.length > 0) return rogFallback;
        } catch (e) {}
    }

    return results;
}

async function getMovieDownloadLinks(movieUrl) {
    const { body } = await fetchUrl(movieUrl);
    const titleM = body.match(/<h1[^>]*class="[^"]*entry-title[^"]*"[^>]*>([^<]+)<\/h1>/i) || body.match(/<title>([^<]+)<\/title>/i);
    const rawTitle = titleM ? titleM[1].trim() : 'Movie Details';
    const title = cleanMovieTitle(rawTitle);

    // Extract Poster / Thumbnail Image with multi-layer fallback
    const posterUrl = extractPosterFromHtml(body, title);

    const links = [];
    const seenUrls = new Set();
    const linkRegex = /<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRegex.exec(body)) !== null) {
        const url = match[1];
        const text = match[2].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
        if ((url.includes('direct-cloud') || url.includes('linkszilla') || url.includes('/d/') || url.includes('/view/')) && !seenUrls.has(url) && !url.includes('guide')) {
            seenUrls.add(url);
            links.push({ url, text });
        }
    }
    return { title, posterUrl, links };
}

// Clean movie title for trailer search: e.g. "Download K.G.F: Chapter 2 (2022) Hindi Dubbed Movie WEB-DL 480p [450MB]" -> "KGF Chapter 2 2022"
function cleanTrailerTitle(title) {
    if (!title) return '';
    let cleaned = String(title)
        .replace(/SSRmovies\S*/gi, ' ')
        .replace(/Vegamovies\S*/gi, ' ')
        .replace(/Rogmovies\S*/gi, ' ')
        .replace(/\[.*?\]/g, ' ')
        .replace(/\(.*?\)/g, ' ')
        .replace(/^(?:download|watch)\s+/i, ' ')
        .replace(/\b\d+(?:\.\d+)?\s*(?:gb|mb)\b/gi, ' ')
        .replace(/\b(?:1080p|720p|480p|360p|2160p|4k|uhd|hd|sd)\b/gi, ' ')
        .replace(/\b(?:web[\s-]*dl|web[\s-]*rip|web|dl|hdtv|pdtv|blu-?ray|brrip|hdrip|dvdrip|camrip|hd-?ts|pre-?hd|hd-?tc)\b/gi, ' ')
        .replace(/\b(?:esubs?|subtitles?|proper|uncut|repack|extended|imax|remux|complete)\b/gi, ' ')
        .replace(/\b(?:dd\+?[\d.]*|ddp[\d.]*|5\.1|7\.1|atmos|truehd|aac|ac3|hevc|x264|x265|10bit)\b/gi, ' ')
        .replace(/\b(?:dual|multi|clean|org|line)\s*audio\b/gi, ' ')
        .replace(/\b(?:hindi|english|telugu|tamil|punjabi|kannada|malayalam|bengali|marathi|urdu|gujarati|bhojpuri)\b/gi, ' ')
        .replace(/\b(?:dubbed|dub|subs?|movies?|full\s*movie|films?|cinemas?|series|seasons?\s*\d+|episodes?\s*\d+)\b/gi, ' ')
        .replace(/\b(?:netflix|amzn|amazon|zee5|hotstar|jiocinema|sonyliv|mxplayer|voot|aha|original|originals)\b/gi, ' ')
        .replace(/[\[\](){}|+_:.\-\/\\]/g, ' ')
        .replace(/\b(?:audio|org|line|pre|hd|sd)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned;
}

// Erfan API movie trailer resolver (search + download only)
const ERFAN_API_BASE = 'https://erfan-api.onrender.com';

async function getMovieTrailer(movieTitle) {
    if (!movieTitle) return null;
    const cleaned = cleanTrailerTitle(movieTitle) || String(movieTitle).trim();
    if (!cleaned) return null;
    const searchQuery = `${cleaned} official trailer`;

    try {
        console.log(`[TRAILER] Searching Erfan API for: "${searchQuery}"...`);
        const searchData = await fetchJson(`${ERFAN_API_BASE}/api/yts?q=${encodeURIComponent(searchQuery)}`, { timeout: 20000 });
        if (!searchData || !searchData.ok) {
            console.warn(`[TRAILER] Erfan API search failed: ${searchData?.error || 'no response'}`);
            return null;
        }

        const videoId = searchData.videoId || (String(searchData.download || '').match(/[?&]v=([\w-]{11})/) || [])[1] || null;
        const watchUrl = /^https?:\/\//i.test(String(searchData.download || ''))
            ? String(searchData.download)
            : (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '');
        if (!watchUrl) {
            console.warn(`[TRAILER] Erfan API search returned no YouTube video for: "${cleaned}"`);
            return null;
        }

        const fallbackTitle = searchData.title || `${cleaned} Official Trailer`;
        console.log(`[TRAILER] Erfan API matched trailer: "${fallbackTitle}" (${watchUrl})`);

        for (const route of ['ytmp4', 'ytdl']) {
            try {
                console.log(`[TRAILER] Requesting Erfan API /api/${route}...`);
                const res = await fetchJson(`${ERFAN_API_BASE}/api/${route}?url=${encodeURIComponent(watchUrl)}`, { timeout: 45000 });
                const downloadUrl = res?.download || res?.url || res?.data?.download || res?.data?.url || res?.data?.video || res?.video_url || null;
                if (res?.ok && typeof downloadUrl === 'string' && /^https?:\/\//i.test(downloadUrl)) {
                    console.log(`[TRAILER] Erfan API /api/${route} resolved trailer: ${downloadUrl}`);
                    return {
                        url: downloadUrl,
                        title: res.title || fallbackTitle,
                        videoId: videoId || undefined
                    };
                }
                console.warn(`[TRAILER] Erfan API /api/${route} failed: ${res?.error || res?.message || 'no download url'}`);
            } catch (routeErr) {
                console.warn(`[TRAILER] Erfan API /api/${route} request failed: ${routeErr.message}`);
            }
        }
        return null;
    } catch (err) {
        console.warn(`[TRAILER] Error fetching trailer via Erfan API: ${err.message}`);
        return null;
    }
}

function wrapStreamWithProgress(sourceStream, label = 'Direct CDN') {
    if (!sourceStream) return sourceStream;
    const totalBytes = parseInt(sourceStream?.headers?.['content-length'] || '0', 10) || 0;
    let transferred = 0;
    let nextLogBytes = 100 * 1024 * 1024; // Log every 100 MB
    const tracker = new Transform({
        transform(chunk, _enc, cb) {
            transferred += chunk.length;
            if (transferred >= nextLogBytes) {
                const mb = (transferred / (1024 * 1024)).toFixed(1);
                if (totalBytes > 0) {
                    const totMb = (totalBytes / (1024 * 1024)).toFixed(1);
                    const pct = Math.min(100, Math.round((transferred / totalBytes) * 100));
                    console.log(`[MOVIE-STREAM] Buffering (${label}): ${mb} MB / ${totMb} MB (${pct}%)...`);
                } else {
                    console.log(`[MOVIE-STREAM] Buffering (${label}): ${mb} MB...`);
                }
                nextLogBytes = transferred + 100 * 1024 * 1024;
            }
            cb(null, chunk);
        },
        flush(cb) {
            const mb = (transferred / (1024 * 1024)).toFixed(1);
            console.log(`[MOVIE-STREAM] Finished reading ${mb} MB from ${label} — uploading encrypted media to WhatsApp servers...`);
            cb();
        }
    });
    sourceStream.on('error', (err) => tracker.destroy(err));
    tracker.on('close', () => {
        if (typeof sourceStream.destroy === 'function') {
            try { sourceStream.destroy(); } catch (e) {}
        }
    });
    return sourceStream.pipe(tracker);
}

function getCdnLabel(url = '') {
    const u = String(url || '');
    if (/r2\.cloudflarestorage\.com|r2\.dev/i.test(u)) return 'Cloudflare R2 (FSLv2)';
    if (/uploadflix\./i.test(u)) return 'UploadFlix Direct (Nginx)';
    if (/pixeldrain\./i.test(u)) return 'PixelServer 2';
    if (/workers\.dev/i.test(u)) return 'Cloudflare Workers';
    if (/googleusercontent\.com/i.test(u)) return 'Google CDN';
    return 'Direct CDN';
}

let cachedHdhubBaseUrl = 'https://new18.hdhub4u.cl';
let hdhubBaseUrlFetchedAt = 0;

async function getHdhubBaseUrl() {
    const now = Date.now();
    if (cachedHdhubBaseUrl && hdhubBaseUrlFetchedAt > 0 && (now - hdhubBaseUrlFetchedAt < 60 * 60 * 1000)) {
        return cachedHdhubBaseUrl;
    }
    const t = new Date();
    const vParam = t.getUTCFullYear() * 1e6 + (t.getUTCMonth() + 1) * 1e4 + t.getUTCDate() * 100 + t.getUTCHours() + 1;
    for (const ep of [`https://h4.suncdn.org/host/?v=${vParam}`, `https://dns.pingora.fyi/v2/host?v=${vParam}`]) {
        try {
            const j = await fetchJson(ep, { timeout: 6000 });
            if (j && j.c) {
                const rawUrl = Buffer.from(j.c, 'base64').toString('utf8').trim();
                const u = new URL(rawUrl);
                cachedHdhubBaseUrl = `${u.protocol}//${u.host}`;
                hdhubBaseUrlFetchedAt = now;
                console.log(`🎬 [HDHub4u] Resolved active live domain: ${cachedHdhubBaseUrl}`);
                return cachedHdhubBaseUrl;
            }
        } catch (e) {}
    }
    return cachedHdhubBaseUrl;
}

function rot13Str(str) {
    return String(str || '').replace(/[a-zA-Z]/g, (c) => {
        const base = c <= 'Z' ? 65 : 97;
        return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
}

function decodeHdhubRedirectToken(html) {
    if (!html || typeof html !== 'string') return null;
    const m = html.match(/s\(\s*['"]o['"]\s*,\s*['"]([A-Za-z0-9+/=]+)['"]/i);
    if (!m || !m[1]) return null;
    try {
        const s1 = Buffer.from(m[1], 'base64').toString('utf8');
        const s2 = Buffer.from(s1, 'base64').toString('utf8');
        const s3 = rot13Str(s2);
        const s4 = Buffer.from(s3, 'base64').toString('utf8');
        const obj = JSON.parse(s4);
        if (obj && obj.o) {
            const target = Buffer.from(obj.o, 'base64').toString('utf8').trim();
            if (target.startsWith('http')) return target;
        }
    } catch (e) {}
    return null;
}

async function resolveHdhubOptionMirrors(optUrl, diagNotes = null, targetResNum = 0, strictSectionRes = false) {
    const pushD = (m) => {
        if (Array.isArray(diagNotes) && diagNotes.length < 6 && m) diagNotes.push(String(m).slice(0, 80));
    };
    let currentUrl = optUrl;

    // Step 1: Decode HDHub4u JS redirector (e.g. greenmotors.club/?id=... -> hblinks.lol/archives/...)
    if (/\?id=[A-Za-z0-9+/=%]+/i.test(currentUrl) && !/hubcloud|hubcdn|gdflix|gdlink/i.test(currentUrl)) {
        const redirRes = await fetchUrl(currentUrl);
        const decoded = decodeHdhubRedirectToken(redirRes?.body || '');
        if (!decoded) {
            pushD(`hdhub-redir: token decode failed`);
            return [];
        }
        currentUrl = decoded;
    }

    // Step 2: If hblinks.* or hubdrive.*, extract hubcdn / hubcloud / gdflix / gdlink / hubdrive links
    if (/hblinks\.|hubdrive\./i.test(currentUrl)) {
        const hbRes = await fetchUrl(currentUrl);
        const hbBody = hbRes?.body || '';
        const mirrors = [];
        const seen = new Set();
        const addM = (u) => {
            if (u && u.startsWith('http') && !u.includes('googleusercontent.com') && !seen.has(u)) {
                seen.add(u);
                mirrors.push(u);
            }
        };

        // On multi-quality episode archive pages (e.g. hblinks.lol listing 480p, 720p, 1080p blocks),
        // focus strictly on the block matching targetResNum before the next resolution heading
        let scopedHb = hbBody;
        let matchedSection = false;
        if (targetResNum > 0 && currentUrl.includes('hblinks.')) {
            const wantRes = targetResNum <= 480 ? '480p' : (targetResNum <= 720 ? '720p' : (targetResNum <= 1080 ? '1080p' : '2160p'));
            const distinctOnPage = new Set((hbBody.match(/\b(?:2160p|1080p|720p|480p|360p)\b/gi) || []).map(x => x.toLowerCase()));
            const secIdx = hbBody.search(new RegExp(`\\b${wantRes}\\b`, 'i'));
            if (secIdx !== -1) {
                const afterSec = hbBody.slice(secIdx + wantRes.length);
                const otherResRe = new RegExp(`\\b(?!${wantRes}\\b)(?:2160p|1080p|720p|480p|360p)\\b`, 'i');
                const nextResOffset = afterSec.search(otherResRe);
                const endIdx = nextResOffset !== -1 ? Math.min(secIdx + wantRes.length + nextResOffset, secIdx + 2400) : Math.min(hbBody.length, secIdx + 1800);
                const candidateSlice = hbBody.slice(secIdx, endIdx);
                if (/hubcdn\.|hubcloud\.|gdflix\.|gdlink\.|hubdrive\./i.test(candidateSlice)) {
                    scopedHb = candidateSlice;
                    matchedSection = true;
                }
            } else if (strictSectionRes && distinctOnPage.size >= 2) {
                return [];
            }
        }

        const allowFullFallback = !(strictSectionRes && matchedSection);
        const hcdnM = scopedHb.match(/href=["'](https?:\/\/[^"']*hubcdn\.[^"']+\/file\/[^"']+)["']/i) || (allowFullFallback && hbBody.match(/href=["'](https?:\/\/[^"']*hubcdn\.[^"']+\/file\/[^"']+)["']/i));
        const hcM = scopedHb.match(/href=["'](https?:\/\/[^"']*hubcloud\.[^"']+\/drive\/[^"']+)["']/i) || (allowFullFallback && hbBody.match(/href=["'](https?:\/\/[^"']*hubcloud\.[^"']+\/drive\/[^"']+)["']/i));
        const gdM = scopedHb.match(/href=["'](https?:\/\/[^"']*(?:gdflix|gdlink)\.[^"']+\/file\/[^"']+)["']/i) || (allowFullFallback && hbBody.match(/href=["'](https?:\/\/[^"']*(?:gdflix|gdlink)\.[^"']+\/file\/[^"']+)["']/i));
        const hdM = currentUrl.includes('hblinks.') && (scopedHb.match(/href=["'](https?:\/\/[^"']*hubdrive\.[^"']+\/file\/[^"']+)["']/i) || (allowFullFallback && hbBody.match(/href=["'](https?:\/\/[^"']*hubdrive\.[^"']+\/file\/[^"']+)["']/i)));

        const subTasks = [];
        if (hcdnM) {
            subTasks.push(
                resolveVegamoviesMirrors(hcdnM[1], 0, diagNotes)
                    .then(m => m.forEach(addM))
                    .catch(e => pushD(`hdhub-hcdn: ${e.message}`))
            );
        }
        if (hcM) {
            subTasks.push(
                resolveVegamoviesMirrors(hcM[1], 0, diagNotes)
                    .then(m => m.forEach(addM))
                    .catch(e => pushD(`hdhub-hc: ${e.message}`))
            );
        }
        if (gdM) {
            subTasks.push(
                resolveVegamoviesMirrors(gdM[1], 0, diagNotes)
                    .then(m => m.forEach(addM))
                    .catch(e => pushD(`hdhub-gd: ${e.message}`))
            );
        }
        if (subTasks.length > 0) await Promise.all(subTasks);

        if (mirrors.length === 0 && hdM) {
            try {
                const m = await resolveHdhubOptionMirrors(hdM[1], diagNotes);
                m.forEach(addM);
            } catch (e) {}
        }
        return rankMirrorUrls(mirrors);
    }

    if (/hubcdn\.|hubcloud\.|gdflix\.|gdlink\.|uploadflix\./i.test(currentUrl)) {
        return rankMirrorUrls(await resolveVegamoviesMirrors(currentUrl, 0, diagNotes));
    }
    return [];
}

async function findNonGoogleMirrorsByTitle(title, targetResolution = '', preferSsrFirst = false, diagNotes = null, optionHintText = '', batchState = null) {
    const pushD = (m) => {
        if (Array.isArray(diagNotes) && diagNotes.length < 6 && m) diagNotes.push(String(m).slice(0, 80));
    };

    const cachedFetchText = async (url, headers = {}) => {
        const cache = batchState?.pageCache;
        if (cache && cache.has(url)) return cache.get(url);
        const res = await fetchUrl(url, headers);
        const body = res?.body || '';
        if (cache && body) cache.set(url, body);
        return body;
    };

    const rawInput = cleanMovieTitle(String(title || '')).replace(/^Download\*?\s+/i, '').trim();

    // Extract release year (ignoring a 4-digit movie name at index 0 like "1917 (2019)" or "2012 (2009)")
    let expectedYear = null;
    const yearRe = /\b((?:19|20)\d{2})\b/g;
    let ym;
    while ((ym = yearRe.exec(rawInput)) !== null) {
        if (ym.index > 0) {
            expectedYear = parseInt(ym[1], 10);
            break;
        }
    }

    // Extract Season & Episode hints — inspect optionHintText FIRST (e.g. "Episode 1 (Season 2 480p)")
    // and ignore multi-season ranges like "(Season 1 - 2)" in movieTitle so Season 1 doesn't override Season 2!
    const singleSeasonRe = /\bSeason\s*0*(\d+)(?!\s*(?:[-–—~]|to)\s*0*\d)\b|\bS0*(\d+)(?!\s*(?:[-–—~]|to)\s*S?0*\d)(?:E\d+|\b)/i;
    const optSeasonM = String(optionHintText || '').match(singleSeasonRe);
    const titleSeasonM = !optSeasonM && rawInput.match(singleSeasonRe);
    const seasonM = optSeasonM || titleSeasonM;
    const targetSeason = seasonM ? parseInt(seasonM[1] || seasonM[2], 10) : 0;
    const targetEpisode = parseEpisodeNumber(optionHintText) || parseEpisodeNumber(rawInput);

    // Strip everything starting from (YYYY) / [YYYY] / (Season X) / quality / codec tags BEFORE stripping brackets!
    const extractCleanCoreTitle = (inputStr) => {
        let s = cleanMovieTitle(String(inputStr || '')).replace(/^Download\*?\s+/i, '').trim();
        // Cut at first release year after index 0 (e.g. " (2024)...", " [2022]...", " 2025 Hindi...")
        const yrCut = s.match(/^(.+?)\s*[\(\[\{]?\s*\b(?:19|20)\d{2}\b[\)\]\}]?(?:\s|$|[\(\[\{|])/);
        if (yrCut && yrCut[1].trim().length >= 2) {
            s = yrCut[1].trim();
        }
        // Cut at Season / Episode / quality / language / rip metadata markers
        const metaCut = s.match(/^(.+?)\s*(?:[\(\[\{]\s*(?:Season|S\d|Complete|Episode|EP|Hindi|Dual|Multi|ORG|WEB|BluRay|\d{3,4}p)|[-–—]\s*(?:Episode\s*\d+|Season\s*\d+)|\b(?:Season\s*\d+|S0*\d+E?\d*|Complete\s*(?:Web\s*)?Series|Full\s*Movie|360p|480p|720p|1080p|2160p|4k|ds4k|amzn|nf|web-?dl|webrip|bluray|hdrip|dvdrip|camrip|hindi\s*dubbed|dual\s*audio|multi\s*audio|org)\b)/i);
        if (metaCut && metaCut[1].trim().length >= 2) {
            s = metaCut[1].trim();
        }
        return s
            .replace(/\[.*?\]|\(.*?\)|\{.*?\}/g, ' ')
            .replace(/\b([A-Za-z])\.(?=[A-Za-z]\b)/g, '$1')
            .replace(/[()[\]{}|+_:.,!?"'\/\\*–—-]+/g, ' ')
            .replace(/\b([A-Za-z])\s+([A-Za-z])\s+([A-Za-z])\b/g, '$1$2$3')
            .replace(/\s+/g, ' ')
            .trim();
    };

    const cleanQ = extractCleanCoreTitle(rawInput);
    if (!cleanQ) return null;

    // Optional shorter query before ":" when title has a descriptive subtitle (e.g. "Stree 2: Sarkate Ka Aatank" -> "Stree 2"),
    // unless the part after ":" is "Chapter N" / "Part N" / "Vol N" (e.g. "K.G.F: Chapter 2")
    let shortQ = '';
    const colonIdx = rawInput.indexOf(':');
    if (colonIdx > 2) {
        const beforeColon = extractCleanCoreTitle(rawInput.slice(0, colonIdx));
        const afterColon = rawInput.slice(colonIdx + 1).trim();
        if (beforeColon && beforeColon !== cleanQ && beforeColon.length >= 3 && !/^(?:chapter|part|vol(?:ume)?|episode|book|act)\b/i.test(afterColon)) {
            if (beforeColon.split(/\s+/).length >= 2 || /\d/.test(beforeColon) || beforeColon.length >= 5) {
                shortQ = beforeColon;
            }
        }
    }

    const aliasTitles = await resolveTitleAliases(cleanQ, expectedYear);

    const tokenizeCore = (str) => String(str || '')
        .replace(/([A-Za-z])(\d)/g, '$1 $2')
        .replace(/(\d)([A-Za-z])/g, '$1 $2')
        .toLowerCase()
        .split(/\s+/)
        .filter(w => (w.length >= 2 || /^\d+$/.test(w)) && !/^(?:the|and|for|with)$/i.test(w));

    const queryTokens = tokenizeCore(cleanQ);
    const shortTokens = shortQ ? tokenizeCore(shortQ) : [];
    const aliasTokenSets = aliasTitles.map(a => tokenizeCore(a)).filter(t => t.length > 0);

    const isGoodTitleMatch = (candidateTitle) => {
        const candStr = String(candidateTitle || '');
        let candMatchedExactSeason = false;
        if (targetSeason > 0) {
            // Reject theatrical/movie spin-offs (e.g. "Mirzapur: The Movie") when searching for a web-series season
            if (/\bfull\s*movie\b/i.test(candStr) && !hasSeriesMarker(candStr) && parseEpisodeNumber(candStr) === 0) {
                return false;
            }
            const candRangeM = candStr.match(/\b(?:Season|S)\s*0*(\d+)\s*(?:[-–—~]|to)\s*S?0*(\d+)\b/i);
            if (candRangeM) {
                const lo = parseInt(candRangeM[1], 10);
                const hi = parseInt(candRangeM[2], 10);
                if (lo > 0 && hi >= lo) {
                    if (targetSeason < lo || targetSeason > hi) return false;
                    candMatchedExactSeason = true;
                }
            } else {
                const candSeasonM = candStr.match(singleSeasonRe);
                if (candSeasonM) {
                    const cs = parseInt(candSeasonM[1] || candSeasonM[2], 10);
                    if (cs > 0 && cs !== targetSeason) return false;
                    if (cs === targetSeason) candMatchedExactSeason = true;
                }
            }
        }

        const candCore = extractCleanCoreTitle(candStr);
        const candCoreTokens = tokenizeCore(candCore);
        const candFullNorm = candStr
            .replace(/\b([A-Za-z])\.(?=[A-Za-z]\b)/g, '$1')
            .replace(/[()[\]{}|+_:.,!?"'\/\\*–—-]+/g, ' ')
            .replace(/\b([A-Za-z])\s+([A-Za-z])\s+([A-Za-z])\b/g, '$1$2$3')
            .toLowerCase();
        const candFullSet = new Set(candFullNorm.split(/\s+/).filter(Boolean));

        const matchesTokens = (tokens, ratioThreshold) => {
            if (!tokens || tokens.length === 0) return false;
            const matched = tokens.filter(tok => /^\d+$/.test(tok) ? candFullSet.has(tok) : candFullNorm.includes(tok)).length;
            const ratio = matched / tokens.length;
            const tokenSet = new Set(tokens);
            const reverseAllInQuery = candCoreTokens.length > 0 &&
                (candCoreTokens.length >= 2 || candCoreTokens[0].length >= 5) &&
                candCoreTokens.every(tok => tokenSet.has(tok));
            const digits = tokens.filter(t => /^\d+$/.test(t));
            const hasAllDigits = digits.every(d => candFullSet.has(d));
            return hasAllDigits && (ratio >= ratioThreshold || reverseAllInQuery);
        };

        // Primary / short query tokens use the original matching thresholds; aliases must match tightly.
        const primaryMatchOk = matchesTokens(queryTokens, 0.6);
        const shortMatchOk = shortTokens.length > 0 && matchesTokens(shortTokens, 0.85);
        const aliasMatchOk = aliasTokenSets.some(tokens => matchesTokens(tokens, 0.85));
        const tokenMatchOk = primaryMatchOk || shortMatchOk || aliasMatchOk;
        if (!tokenMatchOk) return false;

        // Multi-season shows often differ between premiere year and later season year (e.g. Panchayat 2020 vs S05 2026)
        if (expectedYear && !candMatchedExactSeason) {
            const cyRe = /\b((?:19|20)\d{2})\b/g;
            let cym;
            let cy = null;
            while ((cym = cyRe.exec(candStr)) !== null) {
                if (cym.index > 0) { cy = parseInt(cym[1], 10); break; }
            }
            if (cy) {
                const maxDiff = (primaryMatchOk && queryTokens.length >= 3) ? 2 : 1;
                if (Math.abs(cy - expectedYear) > maxDiff) return false;
            }
        }
        return true;
    };

    const parseResNum = (txt) => {
        const m = String(txt || '').match(/\b(2160|1080|720|480|360)p?\b/i);
        if (m) return parseInt(m[1], 10);
        if (/\b4k\b/i.test(String(txt || ''))) return 2160;
        return 0;
    };
    const targetRes = String(targetResolution || '').toLowerCase();
    const targetResNum = parseResNum(targetRes);
    // Never substitute a different resolution (e.g. return 720p when the user chose 360p/480p).
    // Only options whose explicit resolution matches the selected one are acceptable.
    const matchesTargetQuality = (resNum) => {
        if (targetResNum <= 0) return true;
        return resNum === targetResNum;
    };

    const parseEpNum = (txt) => parseEpisodeNumber(txt);

    const parseSizeMb = (txt) => {
        const sm = String(txt || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
        if (!sm) return 900;
        const val = parseFloat(sm[1]);
        return sm[2].toUpperCase() === 'GB' ? val * 1024 : val;
    };

    // Item matching: never deliver a full season pack for a movie or single-episode selection
    const selectedOptPack = isSeasonPackLabel(optionHintText || '');
    const wantSingleEpisode = targetEpisode > 0;
    const seriesContext = targetSeason > 0 || selectedOptPack || hasSeriesMarker(rawInput) || hasSeriesMarker(optionHintText || '');
    const isMovieSelection = !wantSingleEpisode && !seriesContext;
    const itemAllowed = (postTitle, optText) => {
        const pTitle = String(postTitle || '');
        const oText = String(optText || '');
        if (targetSeason > 0) {
            const optSeasonM = oText.match(singleSeasonRe);
            if (optSeasonM) {
                const os = parseInt(optSeasonM[1] || optSeasonM[2], 10);
                if (os > 0 && os !== targetSeason) return false;
            }
        }
        const optEp = parseEpisodeNumber(oText);
        const postEp = parseEpisodeNumber(pTitle);
        const optExplicitPack = isSeasonPackLabel(oText) || /\b(?:pack|zip|batch|completed?|all\s+episodes?|full\s+season)\b/i.test(oText);
        const postIsPack = isSeasonPackLabel(pTitle);
        // An individual episode link (optEp > 0 && !optExplicitPack) inside a full-season post is NOT a pack!
        const pack = optExplicitPack || (optEp === 0 && (postIsPack || (hasSeriesMarker(pTitle) && !postEp)));
        if (wantSingleEpisode) {
            if (pack) return false;
            const effEp = optEp || postEp;
            if (effEp > 0) return effEp === targetEpisode;
            return false;
        }
        if (seriesContext) return true;
        // Movie selection: reject season packs, single episodes, and series posts
        if (pack || optEp > 0 || postEp > 0 || hasSeriesMarker(pTitle)) return false;
        return true;
    };
    const candidateIsForbiddenPack = (cand) => {
        if (!cand) return true;
        if (!(wantSingleEpisode || isMovieSelection)) return false;
        return isPackResolution(cand.downloadUrl, cand.fileName || '') ||
            (Array.isArray(cand.mirrorUrls) && cand.mirrorUrls.some(u => isPackResolution(u, '')));
    };

    const compareByTargetQuality = (a, b) => {
        if (targetEpisode > 0) {
            const aEpMatch = a.epNum === targetEpisode ? 0 : (a.epNum === 0 ? 1 : 2);
            const bEpMatch = b.epNum === targetEpisode ? 0 : (b.epNum === 0 ? 1 : 2);
            if (aEpMatch !== bEpMatch) return aEpMatch - bEpMatch;
        }
        const aUnder2G = a.sizeMb <= 2048 ? 0 : 1;
        const bUnder2G = b.sizeMb <= 2048 ? 0 : 1;
        if (aUnder2G !== bUnder2G) return aUnder2G - bUnder2G;
        if (targetResNum > 0) {
            const aDist = a.resNum > 0 ? Math.abs(a.resNum - targetResNum) : 500;
            const bDist = b.resNum > 0 ? Math.abs(b.resNum - targetResNum) : 500;
            if (aDist !== bDist) return aDist - bDist;
        }
        return a.sizeMb - b.sizeMb;
    };

    const searchQueries = [];
    const addSearchQuery = (qStr) => {
        const q = String(qStr || '').trim();
        if (q && !searchQueries.some(existing => existing.toLowerCase() === q.toLowerCase())) searchQueries.push(q);
    };
    if (targetSeason > 0) addSearchQuery(`${cleanQ} Season ${targetSeason}`);
    addSearchQuery(cleanQ);
    if (shortQ) addSearchQuery(shortQ);
    for (const alias of aliasTitles) {
        if (targetSeason > 0) addSearchQuery(`${alias} Season ${targetSeason}`);
        addSearchQuery(alias);
    }

    // Source A: HDHub4u Pingora Search -> hubcdn / hblinks / hubdrive -> hubcloud -> Cloudflare R2 / PixelServer 2
    const tryHdhub = async () => {
        try {
            const baseUrl = await getHdhubBaseUrl();
            const hits = [];
            const seenIds = new Set();
            for (const qStr of searchQueries) {
                const searchApi = `https://search.pingora.fyi/collections/post/documents/search?q=${encodeURIComponent(qStr)}&query_by=post_title,category&limit=5`;
                const data = await fetchJson(searchApi, {
                    timeout: 8000,
                    headers: {
                        Referer: `${baseUrl}/`,
                        Origin: baseUrl
                    }
                });
                if (data?.hits?.length) {
                    for (const h of data.hits) {
                        const hid = h?.document?.id || h?.document?.permalink;
                        if (hid && !seenIds.has(hid)) {
                            seenIds.add(hid);
                            hits.push(h);
                        }
                    }
                    if (hits.some(h => isGoodTitleMatch(h?.document?.post_title || ''))) break;
                }
            }
            if (hits.length === 0) {
                pushD(`hdhub: 0 hits for "${cleanQ}"`);
                return null;
            }
            const matchedHits = hits.filter(h => isGoodTitleMatch(h?.document?.post_title || ''));
            if (matchedHits.length === 0) {
                pushD(`hdhub: 0/${hits.length} title match for "${cleanQ}"`);
                return null;
            }
            for (const hit of matchedHits.slice(0, 3)) {
                const doc = hit.document || {};
                const relPath = doc.permalink ? (doc.permalink.startsWith('http') ? new URL(doc.permalink).pathname : doc.permalink) : '';
                if (!relPath) continue;
                const postUrl = `${baseUrl}${relPath.startsWith('/') ? '' : '/'}${relPath}`;
                const body = await cachedFetchText(postUrl, { Referer: `${baseUrl}/` });
                if (!body) continue;

                const opts = [];
                let currentSectionRes = 0;
                let currentSectionEp = 0;
                // Only match pure headings that do NOT wrap an <a href> tag so nested download links inside <h3>/<h4> are never swallowed!
                const tokenRe = /<(h[2-6]|pre)[^>]*>((?:(?!<a\b)[\s\S])*?)<\/\1>|<a\b[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
                let m;
                while ((m = tokenRe.exec(body)) !== null) {
                    if (m[1]) {
                        const secText = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                        if (!secText) continue;
                        const secEp = parseEpNum(secText);
                        if (secEp > 0) {
                            currentSectionEp = secEp;
                        } else if (/\b(?:single\s+episode|pack|zip|batch|complete|all\s+episodes?|download)\b/i.test(secText)) {
                            currentSectionEp = 0;
                        }
                        const resTokens = secText.match(/\b(?:2160p|4k|1080p|720p|480p|360p)\b/gi) || [];
                        const uniqueSecRes = new Set(resTokens.map(r => r.toLowerCase() === '4k' ? '2160p' : r.toLowerCase()));
                        if (uniqueSecRes.size === 1) {
                            currentSectionRes = parseResNum([...uniqueSecRes][0]);
                        } else if (uniqueSecRes.size > 1 || /\bsingle\s+episode\b/i.test(secText)) {
                            currentSectionRes = 0;
                        }
                        continue;
                    }
                    const href = m[3];
                    const txt = decodeHtmlEntities(m[4].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                    if (!txt || /watch\s*online|^watch$|player|how\s*to|telegram|whatsapp/i.test(txt)) continue;
                    if (!/\?id=[A-Za-z0-9+/=%]{20,}|hubcdn\.|hubdrive\.|hubcloud\.|hblinks\.|gdflix\.|gdlink\./i.test(href)) continue;

                    // Capture same-line episode/resolution prefix when anchor text is generic (e.g. "<h4>720p – <a ...>Drive</a> | <a ...>Instant</a></h4>")
                    let contextPrefix = '';
                    if (/^(?:drive|g-?drive|instant|direct|download|links?)$/i.test(txt) || (!parseResNum(txt) && !parseEpNum(txt))) {
                        const rawBefore = body.slice(Math.max(0, m.index - 220), m.index);
                        const lastBlockIdx = Math.max(
                            rawBefore.lastIndexOf('<h'),
                            rawBefore.lastIndexOf('<p'),
                            rawBefore.lastIndexOf('<div'),
                            rawBefore.lastIndexOf('<br'),
                            rawBefore.lastIndexOf('<li'),
                            rawBefore.lastIndexOf('<tr')
                        );
                        const lineSlice = lastBlockIdx >= 0 ? rawBefore.slice(lastBlockIdx) : rawBefore;
                        contextPrefix = decodeHtmlEntities(lineSlice.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                    }

                    const baseCombined = `${contextPrefix} ${txt}`.trim().replace(/4\s+80p/gi, '480p');
                    const inlineEp = parseEpNum(baseCombined);
                    const effEp = inlineEp || currentSectionEp;
                    const combinedTxt = (effEp > 0 && !inlineEp)
                        ? `Episode ${effEp} ${baseCombined}`.trim()
                        : baseCombined;
                    if (!/(?:360p|480p|720p|1080p|2160p|4k|mb|gb|links|drive|instant|direct|hevc|x264|episode|ep\.?\s*\d|\be0*\d+\b)/i.test(combinedTxt)) continue;

                    const parsedRes = parseResNum(combinedTxt) || currentSectionRes;
                    opts.push({
                        url: href,
                        text: combinedTxt,
                        sizeMb: parseSizeMb(combinedTxt),
                        resNum: parsedRes,
                        hasExplicitRes: parsedRes > 0,
                        epNum: effEp
                    });
                }
                if (opts.length === 0) continue;
                const itemOpts = opts.filter(o => itemAllowed(doc.post_title || title, o.text));
                // Allow resNum === 0 on single-episode redirect links (e.g. "EPiSODE 1" -> hblinks.lol has 480p/720p/1080p inside)
                const qualityOpts = itemOpts.filter(o => matchesTargetQuality(o.resNum) || (wantSingleEpisode && o.epNum === targetEpisode && o.resNum === 0));
                if (qualityOpts.length === 0) {
                    pushD(`hdhub: no ${targetResNum}p option for "${cleanQ}"`);
                    continue;
                }

                // Sort by episode match (if series), <= 2GB, resolution distance, then smallest MB
                qualityOpts.sort(compareByTargetQuality);

                // Resolve top 4 matching-quality options in parallel for instant speed
                const topBatch = qualityOpts.slice(0, 4);
                const batchResults = await Promise.all(topBatch.map(async (opt) => {
                    try {
                        const requireHblinksSection = wantSingleEpisode && !opt.hasExplicitRes && targetResNum > 0;
                        const mirrors = await resolveHdhubOptionMirrors(opt.url, diagNotes, targetResNum, requireHblinksSection);
                        const candidateMirrors = rankMirrorUrls(mirrors.filter(u => /r2\.cloudflarestorage\.com|r2\.dev|pixeldrain\.|uploadflix\.|workers\.dev/i.test(u)));
                        if (candidateMirrors.length > 0) {
                            // Probe liveness (Range GET) so dead quota workers / 403 links fall through to the next mirror
                            const probePool = candidateMirrors.slice(0, 6);
                            const probeResults = await Promise.all(probePool.map(async (u) => {
                                try {
                                    const lv = await probeUrlLiveness(u);
                                    return lv.ok ? u : null;
                                } catch (e) { return null; }
                            }));
                            const liveMirrors = probeResults.filter(Boolean);
                            if (liveMirrors.length === 0) return null;
                            if ((wantSingleEpisode || isMovieSelection) && isPackResolution(liveMirrors[0], '')) return null;
                            // If outer episode link had no explicit resolution, verify URL filename doesn't specify a different resolution
                            if (requireHblinksSection) {
                                const urlRes = parseResNum(decodeURIComponent(liveMirrors[0]));
                                if (urlRes > 0 && !matchesTargetQuality(urlRes)) return null;
                            }
                            const sizeM = opt.text.match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
                            const resM = opt.text.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                            const effResNum = opt.resNum || targetResNum;
                            return {
                                fileName: cleanMovieTitle(doc.post_title || title),
                                fileSize: sizeM ? sizeM[1].toUpperCase() : 'Unknown',
                                resolution: resM ? resM[1].toUpperCase() : (targetResNum > 0 ? `${targetResNum}P` : (targetResolution || 'HD')),
                                downloadUrl: liveMirrors[0],
                                mirrorUrls: liveMirrors,
                                resNum: effResNum,
                                sizeMb: opt.sizeMb,
                                epNum: opt.epNum,
                                optText: opt.text
                            };
                        }
                    } catch (e) {}
                    return null;
                }));
                const validBatch = batchResults.filter(Boolean).sort(compareByTargetQuality);
                if (validBatch.length > 0) {
                    console.log(`[HDHUB-FALLBACK] Resolved R2/PixelDrain mirror from HDHub4u (${validBatch[0].optText})`);
                    return validBatch[0];
                }
            }
            pushD(`hdhub: 0 live mirrors for "${cleanQ}"`);
        } catch (e) {
            pushD(`hdhub: ${e.message}`);
        }
        return null;
    };

    const trySsr = async () => {
        const ssrHits = [];
        const seenSsr = new Set();
        for (const qStr of searchQueries) {
            try {
                const found = await searchSsrmovies(qStr, false);
                if (Array.isArray(found)) {
                    for (const f of found) {
                        if (f?.url && !seenSsr.has(f.url)) {
                            seenSsr.add(f.url);
                            ssrHits.push(f);
                        }
                    }
                    if (ssrHits.some(h => isGoodTitleMatch(h.title || ''))) break;
                }
            } catch (e) {
                pushD(`ssr-search: ${e.message}`);
            }
        }
        if (ssrHits.length === 0) {
            pushD(`ssr: 0 hits for "${cleanQ}"`);
            return null;
        }
        const matchedSsr = ssrHits.filter(h => isGoodTitleMatch(h.title || ''));
        if (matchedSsr.length === 0) {
            pushD(`ssr: 0/${ssrHits.length} title match for "${cleanQ}"`);
            return null;
        }
        for (const hit of matchedSsr.slice(0, 2)) {
            try {
                const details = await getMovieDownloadLinks(hit.url);
                if (!details?.links?.length) continue;
                const enriched = details.links.map(l => ({
                    ...l,
                    resNum: parseResNum(l.text),
                    sizeMb: parseSizeMb(l.text),
                    epNum: parseEpNum(l.text)
                })).filter(l => itemAllowed(details.title || hit.title, l.text)).filter(l => matchesTargetQuality(l.resNum)).sort(compareByTargetQuality);
                if (enriched.length === 0) {
                    pushD(`ssr: no ${targetResNum}p option for "${cleanQ}"`);
                    continue;
                }

                const resolvedPool = await Promise.all(enriched.slice(0, 3).map(async (opt) => {
                    try {
                        const lzMirrors = await resolveLinkszillaMirrors(opt.url, diagNotes);
                        if (lzMirrors.length > 0) {
                            if ((wantSingleEpisode || isMovieSelection) && lzMirrors.some(u => isPackResolution(u, ''))) return null;
                            const sizeM = String(opt.text || '').match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
                            const resM = String(opt.text || targetResolution || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                            return {
                                fileName: details.title || title,
                                fileSize: sizeM ? sizeM[1].toUpperCase() : 'Unknown',
                                resolution: resM ? resM[1].toUpperCase() : (targetResolution || 'HD'),
                                downloadUrl: lzMirrors[0],
                                mirrorUrls: lzMirrors,
                                resNum: opt.resNum,
                                sizeMb: opt.sizeMb,
                                epNum: opt.epNum
                            };
                        }
                    } catch (e) {
                        pushD(`ssr-lz: ${e.message}`);
                    }
                    return null;
                }));
                const bestSsr = resolvedPool.filter(Boolean).sort(compareByTargetQuality);
                if (bestSsr.length > 0) return bestSsr[0];
            } catch (e) {
                pushD(`ssr-page: ${e.message}`);
            }
        }
        pushD(`ssr: 0 live mirrors for "${cleanQ}"`);
        return null;
    };

    // Helper to expand outer Nexdrive season-quality buttons into targetEpisode links on Cinevood / Vegamovies / Rogmovies
    const expandNexdriveSeriesOptions = async (rawLinks, postTitleStr) => {
        const mapped = (rawLinks || []).map(l => ({
            ...l,
            resNum: parseResNum(l.text),
            sizeMb: parseSizeMb(l.text),
            epNum: parseEpNum(l.text)
        }));
        let directOpts = mapped
            .filter(l => itemAllowed(postTitleStr, l.text))
            .filter(l => matchesTargetQuality(l.resNum))
            .sort(compareByTargetQuality);
        if (directOpts.length > 0 || !wantSingleEpisode) return directOpts;

        // Outer web-series links on Cinevood/Vegamovies/Rogmovies list Season + Quality (not individual episode numbers) and point to Nexdrive
        const outerSeriesSources = mapped
            .filter(l => l.url && /nexdrive|mobilejsr/i.test(l.url) && !isBatchOrPackOption(l))
            .filter(l => matchesTargetQuality(l.resNum))
            .filter(l => {
                if (targetSeason <= 0) return true;
                const osM = String(l.text || '').match(singleSeasonRe);
                if (!osM) return true;
                return parseInt(osM[1] || osM[2], 10) === targetSeason;
            })
            .sort((a, b) => {
                const score = (x) => /m-?cloud|v-?cloud|resumable/i.test(x.text) ? 0 : 1;
                return score(a) - score(b);
            });
        if (outerSeriesSources.length === 0) return [];

        try {
            const primaryOuter = outerSeriesSources[0];
            const epInfo = await getNexdriveEpisodes(primaryOuter.url, primaryOuter.qualityLabel || primaryOuter.text);
            if (epInfo.isSeries && epInfo.episodes.length > 0) {
                const enrichedEps = await enrichEpisodeOptions(epInfo.episodes, rawLinks, primaryOuter);
                return enrichedEps.map(ep => ({
                    ...ep,
                    resNum: parseResNum(ep.text) || primaryOuter.resNum,
                    sizeMb: parseSizeMb(ep.text) || primaryOuter.sizeMb,
                    epNum: parseEpNum(ep.episodeLabel || ep.text)
                })).filter(ep => ep.epNum === targetEpisode).sort(compareByTargetQuality);
            }
        } catch (e) {}
        return [];
    };

    // 2nd Priority Mirror Resolver: Cinevood (cinevood.college)
    const tryCine = async () => {
        // When running a 1-by-1 batch whose primary Nexdrive links already failed, skip re-fetching the identical Nexdrive genxfm pool
        if (preferSsrFirst && batchState?.skipVegaPrimary) return null;
        const cineHits = [];
        const seenCine = new Set();
        for (const qStr of searchQueries) {
            try {
                const found = await searchCinevood(qStr, false);
                if (Array.isArray(found)) {
                    for (const f of found) {
                        if (f?.url && !seenCine.has(f.url)) {
                            seenCine.add(f.url);
                            cineHits.push(f);
                        }
                    }
                    if (cineHits.some(h => isGoodTitleMatch(h.title || ''))) break;
                }
            } catch (e) {
                pushD(`cine-search: ${e.message}`);
            }
        }
        if (cineHits.length === 0) return null;
        const matchedCine = cineHits.filter(h => isGoodTitleMatch(h.title || ''));
        if (matchedCine.length === 0) return null;

        for (const hit of matchedCine.slice(0, 2)) {
            try {
                const details = await getCinevoodDownloadLinks(hit.url);
                if (!details?.links?.length) continue;
                const candidateOpts = await expandNexdriveSeriesOptions(details.links, details.title || hit.title);
                if (candidateOpts.length === 0) continue;

                const resolvedCine = await Promise.all(candidateOpts.slice(0, 3).map(async (opt) => {
                    try {
                        const altData = await resolveVegamoviesDownload(opt.url, title || details.title, opt.fallbackUrls || []);
                        const nonGoogle = rankMirrorUrls((altData.mirrorUrls || []).filter(u => !u.includes('googleusercontent.com')));
                        const resolvedFileRes = parseResNum(altData.fileName || '');
                        if (nonGoogle.length > 0 && (resolvedFileRes <= 0 || matchesTargetQuality(resolvedFileRes))) {
                            if ((wantSingleEpisode || isMovieSelection) && isPackResolution(nonGoogle[0], altData.fileName || '')) return null;
                            return {
                                fileName: altData.fileName,
                                fileSize: altData.fileSize,
                                resolution: targetResNum > 0 ? `${targetResNum}P` : altData.resolution,
                                downloadUrl: nonGoogle[0],
                                mirrorUrls: nonGoogle,
                                resNum: opt.resNum,
                                sizeMb: opt.sizeMb,
                                epNum: opt.epNum
                            };
                        }
                    } catch (e) {}
                    return null;
                }));
                const bestCine = resolvedCine.filter(Boolean).sort(compareByTargetQuality);
                if (bestCine.length > 0) {
                    console.log(`[CINE-FALLBACK] Resolved 2nd-priority mirror from Cinevood: ${new URL(bestCine[0].downloadUrl).hostname}`);
                    return bestCine[0];
                }
            } catch (e) {}
        }
        return null;
    };

    const tryVegaRog = async () => {
        let searchResults = [];
        for (const qStr of searchQueries) {
            try {
                searchResults = await searchVegamovies(qStr, false);
            } catch (e) {}
            if (!searchResults || searchResults.length === 0) {
                try {
                    searchResults = await searchRogmovies(qStr, false);
                } catch (e) {}
            }
            if (searchResults && searchResults.some(h => isGoodTitleMatch(h.title || ''))) break;
        }
        if (!searchResults || searchResults.length === 0) return null;

        for (const hit of searchResults.slice(0, 2)) {
            if (!isGoodTitleMatch(hit.title || '')) continue;
            try {
                const details = await getVegamoviesDownloadLinks(hit.url);
                if (!details?.links?.length) continue;
                const resMatches = await expandNexdriveSeriesOptions(details.links, details.title || hit.title);
                if (resMatches.length === 0) continue;
                const pool = resMatches.slice(0, 4);
                pool.sort((a, b) => (/vcloud|hubcloud|hubcdn|gdflix|uploadflix/i.test(a.url) ? 0 : 1) - (/vcloud|hubcloud|hubcdn|gdflix|uploadflix/i.test(b.url) ? 0 : 1));
                for (const opt of pool) {
                    try {
                        const altData = await resolveVegamoviesDownload(opt.url, title || details.title, opt.fallbackUrls || []);
                        const nonGoogle = rankMirrorUrls((altData.mirrorUrls || []).filter(u => !u.includes('googleusercontent.com')));
                        const resolvedFileRes = parseResNum(altData.fileName || '');
                        if (nonGoogle.length > 0 && (resolvedFileRes <= 0 || matchesTargetQuality(resolvedFileRes))) {
                            if ((wantSingleEpisode || isMovieSelection) && isPackResolution(nonGoogle[0], altData.fileName || '')) continue;
                            return {
                                fileName: altData.fileName,
                                fileSize: altData.fileSize,
                                resolution: targetResNum > 0 ? `${targetResNum}P` : altData.resolution,
                                downloadUrl: nonGoogle[0],
                                mirrorUrls: nonGoogle,
                                resNum: parseResNum(opt.text),
                                sizeMb: parseSizeMb(opt.text),
                                epNum: opt.epNum || parseEpNum(opt.text)
                            };
                        }
                    } catch (e) {}
                }
            } catch (e) {}
        }
        return null;
    };

    // Fast path for batch episode downloads when an earlier episode already located a working remote Season Pack .zip!
    const tryExtractFromPackZipUrls = async (zipUrls) => {
        for (const zUrl of zipUrls) {
            try {
                const ex = await extractEpisodeFromRemoteZip(zUrl, targetEpisode);
                if (ex && ex.filePath) {
                    return {
                        fileName: ex.fileName,
                        fileSize: formatByteSize(ex.sizeBytes),
                        resolution: targetResNum > 0 ? `${targetResNum}P` : (targetResolution || 'HD'),
                        downloadUrl: zUrl,
                        mirrorUrls: [zUrl],
                        preExtractedPath: ex.filePath,
                        extractedFromPackZip: true,
                        resNum: targetResNum,
                        sizeMb: Math.round(ex.sizeBytes / (1024 * 1024)),
                        epNum: targetEpisode
                    };
                }
            } catch (e) {
                console.warn(`[REMOTE-ZIP] Could not extract Ep ${targetEpisode} from ${zUrl.split('/')[2]}: ${e.message}`);
            }
        }
        return null;
    };

    if (wantSingleEpisode && Array.isArray(batchState?.packZipUrls) && batchState.packZipUrls.length > 0) {
        const fastEp = await tryExtractFromPackZipUrls(batchState.packZipUrls);
        if (fastEp) return fastEp;
    }

    // Run 2nd-priority Cinevood concurrently alongside 3rd-priority HDHub4u + SSRmovies for zero latency,
    // and ALWAYS prefer Cinevood (2nd priority) first whenever it yields a working non-Google stream!
    const [cineCand, hdhubCand, ssrCand] = await Promise.all([tryCine(), tryHdhub(), trySsr()]);
    if (cineCand && cineCand.downloadUrl && !candidateIsForbiddenPack(cineCand)) {
        return cineCand;
    }
    const parallelPool = [hdhubCand, ssrCand]
        .filter(Boolean)
        .filter(x => !candidateIsForbiddenPack(x))
        .filter(x => matchesTargetQuality(x.resNum || parseResNum(x.resolution || '')))
        .sort(compareByTargetQuality);
    if (parallelPool.length > 0) return parallelPool[0];

    if (!preferSsrFirst) {
        const vegaCand = await tryVegaRog();
        if (vegaCand && !candidateIsForbiddenPack(vegaCand)) return vegaCand;
    }

    // Fallback for series seasons hosted ONLY as Season Pack .zip archives (e.g. Sunflower S01/S02 480p Pack):
    // Find matching-season, matching-resolution Season Pack .zip mirrors and extract ONLY targetEpisode via HTTP Range!
    if (wantSingleEpisode) {
        const packZipUrls = [];
        const seenZip = new Set();
        const addZipUrl = (u) => {
            if (u && typeof u === 'string' && u.startsWith('http') && !u.includes('googleusercontent.com') && !seenZip.has(u)) {
                if (/\.zip(?:$|\?)/i.test(u) || /r2\.cloudflarestorage\.com|r2\.dev|workers\.dev|pixeldrain\.|uploadflix\./i.test(u)) {
                    seenZip.add(u);
                    packZipUrls.push(u);
                }
            }
        };
        const epInPackRange = (txt) => {
            const rm = String(txt || '').match(/\b(?:episodes?|ep\.?)\s*0*(\d+)\s*(?:[-–—~]|to)\s*0*(\d+)\b/i);
            if (!rm) return true;
            const lo = parseInt(rm[1], 10);
            const hi = parseInt(rm[2], 10);
            return targetEpisode >= lo && targetEpisode <= hi;
        };

        const collectHdhubPackZips = async () => {
            try {
                const baseUrl = await getHdhubBaseUrl();
                const hits = [];
                const seenIds = new Set();
                for (const qStr of searchQueries) {
                    const searchApi = `https://search.pingora.fyi/collections/post/documents/search?q=${encodeURIComponent(qStr)}&query_by=post_title,category&limit=5`;
                    const data = await fetchJson(searchApi, { timeout: 8000, headers: { Referer: `${baseUrl}/`, Origin: baseUrl } });
                    if (data?.hits?.length) {
                        for (const h of data.hits) {
                            const hid = h?.document?.id || h?.document?.permalink;
                            if (hid && !seenIds.has(hid)) { seenIds.add(hid); hits.push(h); }
                        }
                        if (hits.some(h => isGoodTitleMatch(h?.document?.post_title || ''))) break;
                    }
                }
                for (const hit of hits.filter(h => isGoodTitleMatch(h?.document?.post_title || '')).slice(0, 2)) {
                    const doc = hit.document || {};
                    const relPath = doc.permalink ? (doc.permalink.startsWith('http') ? new URL(doc.permalink).pathname : doc.permalink) : '';
                    if (!relPath) continue;
                    const body = await cachedFetchText(`${baseUrl}${relPath.startsWith('/') ? '' : '/'}${relPath}`, { Referer: `${baseUrl}/` });
                    if (!body) continue;
                    const packOpts = [];
                    const linkRe = /<a\b[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
                    let m;
                    while ((m = linkRe.exec(body)) !== null) {
                        const href = m[1];
                        const txt = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().replace(/4\s+80p/gi, '480p');
                        if (!txt || !/\?id=[A-Za-z0-9+/=%]{20,}|hubcdn\.|hubdrive\.|hubcloud\.|hblinks\.|gdflix\.|gdlink\./i.test(href)) continue;
                        const rn = parseResNum(txt);
                        if (!matchesTargetQuality(rn) || !epInPackRange(txt)) continue;
                        if (/\b(?:pack|zip|batch|all\s*episodes?|complete)\b/i.test(txt) || isSeasonPackLabel(doc.post_title || '')) {
                            packOpts.push({ url: href, sizeMb: parseSizeMb(txt) });
                        }
                    }
                    packOpts.sort((a, b) => a.sizeMb - b.sizeMb);
                    const resolved = await Promise.all(packOpts.slice(0, 2).map(o => resolveHdhubOptionMirrors(o.url, null, targetResNum).catch(() => [])));
                    resolved.flat().forEach(addZipUrl);
                }
            } catch (e) {}
        };

        const collectSsrPackZips = async () => {
            try {
                const ssrHits = [];
                const seenSsr = new Set();
                for (const qStr of searchQueries) {
                    const found = await searchSsrmovies(qStr, false);
                    if (Array.isArray(found)) {
                        for (const f of found) {
                            if (f?.url && !seenSsr.has(f.url)) { seenSsr.add(f.url); ssrHits.push(f); }
                        }
                        if (ssrHits.some(h => isGoodTitleMatch(h.title || ''))) break;
                    }
                }
                for (const hit of ssrHits.filter(h => isGoodTitleMatch(h.title || '')).slice(0, 2)) {
                    const details = await getMovieDownloadLinks(hit.url);
                    const packLinks = (details?.links || [])
                        .filter(l => matchesTargetQuality(parseResNum(l.text)) && epInPackRange(l.text))
                        .slice(0, 2);
                    const resolved = await Promise.all(packLinks.map(o => resolveLinkszillaMirrors(o.url).catch(() => [])));
                    resolved.flat().forEach(addZipUrl);
                }
            } catch (e) {}
        };

        const collectBatchOptZip = async () => {
            if (batchState?.packOption?.url) {
                try {
                    const bd = await resolveVegamoviesDownload(batchState.packOption.url, title, batchState.packOption.fallbackUrls || []);
                    (bd?.mirrorUrls || []).forEach(addZipUrl);
                } catch (e) {}
            }
        };

        await Promise.all([collectHdhubPackZips(), collectSsrPackZips(), collectBatchOptZip()]);
        if (packZipUrls.length > 0) {
            const extractedCand = await tryExtractFromPackZipUrls(packZipUrls);
            if (extractedCand) {
                if (batchState) {
                    batchState.packZipUrls = [extractedCand.downloadUrl, ...packZipUrls.filter(u => u !== extractedCand.downloadUrl)];
                }
                return extractedCand;
            }
            pushD(`pack-zip: ep ${targetEpisode} extraction failed`);
        }
    }

    return null;
}

// Core execution: Resolves fresh direct download link on demand and uploads document directly to WhatsApp
async function executeMovieDownload(kaif_sock, kaif_origin, selectedOption, movieTitle, posterUrl, kaif_msg, passedSessionId = null, qualityCaption = null, deliveryOptions = {}) {
    let remoteStream = null;
    let tempDownloadPath = null;
    let movieData = null;
    let statusMsg = null;
    const skipStatus = !!deliveryOptions?.skipStatus;
    const skipPoster = !!deliveryOptions?.skipPoster;
    const skipTrailer = !!deliveryOptions?.skipTrailer;
    const skipDirectLink = !!deliveryOptions?.skipDirectLink;
    const skipAutoForward = !!deliveryOptions?.skipAutoForward;
    const suppressErrorMessage = !!deliveryOptions?.suppressErrorMessage;
    const batchState = deliveryOptions?.batchState || null;

    // Asynchronously initiate trailer fetch at the earliest possible millisecond so it resolves concurrently
    const trailerSearchTitle = (movieTitle && movieTitle !== 'Movie File') ? movieTitle : (selectedOption?.text || '');
    const trailerPromise = skipTrailer ? Promise.resolve(null) : getMovieTrailer(trailerSearchTitle);

    if (!skipStatus) {
        try {
            statusMsg = await kaif_sock.sendMessage(kaif_origin, {
                text: '⚡ *Preparing High-Speed Download...*\n⏳ *Resolving fresh download link from High-Speed Mirror / V-Cloud...*'
            }, { quoted: kaif_msg });
        } catch (e) { }
    }

    try {
        const optionUrl = normalizeNexdriveAliasUrl(selectedOption.url || '');
        const _selEpLabel = String(selectedOption?.episodeLabel || '');
        const _selOptText = String(selectedOption?.text || '');
        const selectedItemInfo = (() => {
            const wantsSingleEpisode = parseEpisodeNumber(_selEpLabel) > 0 ||
                parseEpisodeNumber(_selOptText) > 0 ||
                parseEpisodeNumber(movieTitle) > 0;
            const selectedOptionIsPack = isSeasonPackLabel(_selEpLabel) || isSeasonPackLabel(_selOptText);
            const titleHasSeriesMarker = hasSeriesMarker(String(movieTitle || ''));
            return {
                wantsSingleEpisode,
                selectedOptionIsPack,
                titleHasSeriesMarker,
                // A season pack is only acceptable when the selected item itself is a pack/season
                allowSeasonPack: selectedOptionIsPack || (titleHasSeriesMarker && !wantsSingleEpisode)
            };
        })();
        const selectionForbidsPack = (data) => !data?.preExtractedPath && !selectedItemInfo.allowSeasonPack &&
            isPackResolution(data?.downloadUrl, data?.fileName || movieTitle || '');
        const isVegamovies = optionUrl.includes('nexdrive') || 
                             optionUrl.includes('mobilejsr') ||
                             optionUrl.includes('fastdl') || 
                             optionUrl.includes('googleusercontent') || 
                             optionUrl.includes('vcloud') ||
                             optionUrl.includes('hubcloud') ||
                             optionUrl.includes('hubcdn') ||
                             optionUrl.includes('gdflix') ||
                             optionUrl.includes('gdlink') ||
                             optionUrl.includes('uploadflix') ||
                             optionUrl.includes('gamerxyt') ||
                             optionUrl.includes('pixeldrain') ||
                             optionUrl.includes('r2.cloudflarestorage') ||
                             optionUrl.includes('r2.dev') ||
                             optionUrl.includes('cryptonewz') ||
                             optionUrl.includes('filebee') ||
                             optionUrl.includes('filepress') ||
                             optionUrl.includes('dotflix') ||
                             /vegamovie[sz]?/i.test(optionUrl) ||
                             optionUrl.includes('rogmovies') ||
                             optionUrl.includes('cinevood');

        if (isVegamovies) {
            console.log(`[MOVIE] Generating fresh Vegamovies download URL from: ${optionUrl}`);
            const vegaDiag = [];
            if (!batchState?.skipVegaPrimary && !(Array.isArray(batchState?.packZipUrls) && batchState.packZipUrls.length > 0)) {
                try {
                    movieData = await resolveVegamoviesDownload(optionUrl, movieTitle, selectedOption.fallbackUrls || []);
                } catch (vegaErr) {
                    if (Array.isArray(vegaErr?._diagNotes) && vegaErr._diagNotes.length > 0) {
                        vegaErr._diagNotes.forEach(n => vegaDiag.push(n));
                    } else {
                        vegaDiag.push(`vega: ${vegaErr.message}`.slice(0, 80));
                    }
                    if (batchState) batchState.skipVegaPrimary = true;
                    console.warn(`[MOVIE] Vegamovies direct resolution failed (${vegaErr.message}); switching to HDHub4u/SSRmovies non-Google mirrors...`);
                }
            }
            if (!movieData || !movieData.downloadUrl || selectionForbidsPack(movieData) || (movieData.downloadUrl.includes('googleusercontent.com') && !movieData.fromFilebee && !filebeeResolvedMeta.has(movieData.downloadUrl))) {
                if (movieData && selectionForbidsPack(movieData)) {
                    vegaDiag.push('vega: refused season pack for single movie/episode selection');
                    movieData = null;
                }
                const prevDiag = [...(movieData?._diagNotes || []), ...vegaDiag];
                // Prefer the exact selected option's resolution (e.g. 360p) BEFORE inspecting the full post title (which lists 480p | 720p | 1080p)
                const optCombinedText = `${selectedOption?.text || ''} ${selectedOption?.qualityLabel || ''}`;
                const optOnlyResM = optCombinedText.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                const titleResM = !optOnlyResM && String(movieTitle || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                const resHint = optOnlyResM
                    ? optOnlyResM[1].toUpperCase()
                    : (movieData?.resolution && movieData.resolution !== 'Unknown' && movieData.resolution !== 'HD'
                        ? movieData.resolution
                        : (titleResM ? titleResM[1].toUpperCase() : ''));
                const optEpisodeHint = `${selectedOption?.episodeLabel || ''} ${selectedOption?.qualityLabel || ''} ${selectedOption?.text || ''}`.trim();
                const alt = await findNonGoogleMirrorsByTitle(movieTitle || selectedOption?.text || '', resHint, true, prevDiag, optEpisodeHint, batchState);
                if (alt && alt.downloadUrl) {
                    movieData = {
                        ...alt,
                        _diagNotes: prevDiag
                    };
                    console.log(`[MOVIE] Switched Vegamovies to non-Google mirror: ${new URL(movieData.downloadUrl).hostname}`);
                } else {
                    const err = new Error(`No working non-Google mirror (Cloudflare R2 / PixelServer 2 / UploadFlix) was available for this title${resHint ? ` at ${resHint}` : ''}.`);
                    movieData = { _diagNotes: prevDiag };
                    throw err;
                }
            }
        } else {
            const lzDiag = [];
            // 1. Try Linkszilla's non-Google servers FIRST (HubCloud/gamerxyt R2, GDFlix PixelDrain, UploadFlix Direct Nginx :8080)
            let lzMirrors = [];
            try {
                lzMirrors = await resolveLinkszillaMirrors(optionUrl, lzDiag);
            } catch (lzErr) {
                lzDiag.push(`linkszilla: ${lzErr.message}`.slice(0, 80));
            }

            if (lzMirrors.length > 0 && !(lzMirrors.some(u => isPackResolution(u, '')) && !selectedItemInfo.allowSeasonPack)) {
                const resM = `${selectedOption?.text || ''} ${movieTitle || ''}`.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                const sizeM = `${selectedOption?.text || ''} ${movieTitle || ''}`.match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
                let probedName = null;
                let probedSize = 'Unknown';
                try {
                    const probed = await probeDirectUrl(lzMirrors[0]);
                    probedName = probed.fileName;
                    probedSize = probed.fileSize;
                } catch (e) {}
                movieData = {
                    fileName: probedName || movieTitle || 'Movie File',
                    fileSize: (probedSize && probedSize !== 'Unknown') ? probedSize : (sizeM ? sizeM[1].toUpperCase() : 'Unknown'),
                    resolution: resM ? resM[1].toUpperCase() : 'HD',
                    downloadUrl: lzMirrors[0],
                    mirrorUrls: lzMirrors,
                    _diagNotes: lzDiag
                };
                console.log(`[MOVIE] Resolved ${lzMirrors.length} non-Google mirror(s) from Linkszilla: ${lzMirrors.map(u => new URL(u).hostname).join(', ')}`);
            } else {
                let dcErr = null;
                const resHintM = `${selectedOption?.text || ''} ${selectedOption?.qualityLabel || ''} ${movieTitle || ''}`.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
                const resHint = resHintM ? resHintM[1].toUpperCase() : '';
                const optEpisodeHint = `${selectedOption?.episodeLabel || ''} ${selectedOption?.qualityLabel || ''} ${selectedOption?.text || ''}`.trim();
                const alt = await findNonGoogleMirrorsByTitle(movieTitle || selectedOption?.text || '', resHint, false, lzDiag, optEpisodeHint, batchState);
                if (alt && alt.downloadUrl) {
                    movieData = {
                        ...alt,
                        _diagNotes: lzDiag
                    };
                    console.log(`[MOVIE] Switched to non-Google mirror: ${new URL(movieData.downloadUrl).hostname}`);
                } else {
                    movieData = { _diagNotes: lzDiag };
                    throw dcErr || new Error('No working non-Google mirror (Cloudflare R2 / PixelServer 2 / UploadFlix) was found for this title.');
                }
            }
        }
        if (selectionForbidsPack(movieData)) {
            const packErr = new Error('Resolved source is a full season pack, but a single movie/episode was selected. Refusing to send the season pack.');
            packErr._diagNotes = movieData._diagNotes || [];
            throw packErr;
        }
        if ((!movieData.fileSize || movieData.fileSize === 'Unknown') && selectedOption?.text) {
            const optSizeM = String(selectedOption.text).match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
            if (optSizeM) movieData.fileSize = optSizeM[1].toUpperCase();
        }
        // The quality the user actually selected is authoritative for display/caption metadata
        const selectedOptResM = String(selectedOption?.text || '').match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
        if (selectedOptResM) {
            movieData.resolution = selectedOptResM[1].toUpperCase() === '4K' ? '4K' : selectedOptResM[1].toUpperCase();
        }
        const qualityLabel = /^(\d{3,4})P$/i.test(String(movieData.resolution || ''))
            ? `${String(movieData.resolution).slice(0, -1).toLowerCase()}p`
            : (/^(?:4k|2160p)$/i.test(String(movieData.resolution || '')) ? '4K' : '');
        const cleanMultiQualityName = (rawName, appendQuality) => {
            const name = String(rawName || '').trim();
            const distinctRes = new Set((name.match(/\b(?:2160p|4k|1080p|720p|480p|360p)\b/gi) || []).map(x => x.toLowerCase()));
            if (distinctRes.size >= 2 || /\s\|\s/.test(name)) {
                const cut = name.replace(/\s*[\[\(]?\s*\b(?:2160p|4k|1080p|720p|480p|360p)\b[\s\S]*$/i, '').replace(/[\s|\-–:]+$/, '').trim();
                if (cut && cut.length >= 2) {
                    if (!appendQuality || !qualityLabel) return cut;
                    return new RegExp(`\\b${qualityLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(cut)
                        ? cut
                        : `${cut} ${qualityLabel}`;
                }
            }
            return name;
        };
        if (movieData?.preExtractedPath && fs.existsSync(movieData.preExtractedPath)) {
            tempDownloadPath = movieData.preExtractedPath;
        }
        let cleanName = cleanMovieTitle(movieData.fileName || movieTitle || 'Movie File');
        const resolveMediaExt = () => {
            if (tempDownloadPath) {
                const preExt = path.extname(tempDownloadPath).toLowerCase();
                if (preExt === '.mkv' || preExt === '.mp4') return preExt;
            }
            const lowerName = cleanName.toLowerCase();
            if (lowerName.endsWith('.zip')) return '.zip';
            if (lowerName.endsWith('.mkv')) return '.mkv';
            if (lowerName.endsWith('.mp4')) return '.mp4';
            const urlCandidates = [movieData.downloadUrl, ...(Array.isArray(movieData.mirrorUrls) ? movieData.mirrorUrls : [])];
            for (const candUrl of urlCandidates) {
                try {
                    const u = new URL(candUrl);
                    const disp = decodeURIComponent(String(u.searchParams.get('response-content-disposition') || ''));
                    const dispM = disp.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
                    const dispName = dispM ? dispM[1].toLowerCase() : '';
                    const pathName = decodeURIComponent(u.pathname.split('/').pop() || '').toLowerCase();
                    for (const candidateName of [pathName, dispName]) {
                        if (candidateName.endsWith('.zip')) return '.zip';
                        if (candidateName.endsWith('.mkv')) return '.mkv';
                        if (candidateName.endsWith('.mp4')) return '.mp4';
                    }
                } catch (e) {}
            }
            return '.mp4';
        };
        let ext = resolveMediaExt();
        let isZipArchive = ext === '.zip';
        const isSeasonPackZip = isZipArchive && (
            selectedItemInfo.selectedOptionIsPack ||
            selectedItemInfo.titleHasSeriesMarker ||
            isSeasonPackLabel(_selOptText) ||
            isSeasonPackLabel(movieTitle || '') ||
            hasSeriesMarker(_selOptText || '') ||
            hasSeriesMarker(cleanName) ||
            isPackResolution(movieData.downloadUrl, movieData.fileName || '')
        );

        // Single-movie ZIP mirrors (HDHub TBOX ".mkv.zip") contain one normal video file.
        // Extract it and deliver the real MKV/MP4 instead of sending a confusing ZIP archive.
        // Never fall back to delivering the ZIP itself for a single movie.
        if (isZipArchive && !isSeasonPackZip) {
            let zipExtractErr = '';
            try {
                console.log('[MOVIE-STREAM] Single-movie ZIP detected; extracting video before upload...');
                if (!skipStatus) {
                    try {
                        await kaif_sock.sendMessage(kaif_origin, {
                            text: `🗜️ *Extracting movie from ZIP archive...*\n⏳ Please wait, preparing the video file for WhatsApp...`
                        }, { quoted: kaif_msg });
                    } catch (e) { }
                }
                const zipCandidates = [];
                const addZipCandidate = (u) => {
                    if (u && typeof u === 'string' && u.startsWith('http') && !u.includes('googleusercontent.com') && !zipCandidates.includes(u)) {
                        zipCandidates.push(u);
                    }
                };
                addZipCandidate(movieData.downloadUrl);
                if (Array.isArray(movieData.mirrorUrls)) movieData.mirrorUrls.forEach(addZipCandidate);
                let zipPath = null;
                for (const zUrl of zipCandidates.slice(0, 6)) {
                    try {
                        const zr = await downloadViaCurlToTemp(zUrl, '.zip');
                        zipPath = zr.filePath;
                        movieData.downloadUrl = zUrl;
                        break;
                    } catch (zErr) {
                        zipExtractErr = `zip download (${zUrl.split('/')[2] || 'mirror'}): ${String(zErr.message).slice(0, 120)}`;
                        console.warn(`[MOVIE-STREAM] ZIP download failed on ${new URL(zUrl).hostname}: ${zErr.message}`);
                    }
                }
                if (zipPath) {
                    try {
                        const ex = await extractSingleMovieFromZip(zipPath);
                        tempDownloadPath = ex.filePath;
                        ext = ex.ext;
                        isZipArchive = false;
                        if (ex.fileName) movieData.fileName = ex.fileName;
                        cleanName = cleanMovieTitle(movieData.fileName || movieTitle || 'Movie File');
                        if (ex.sizeBytes > 0) movieData.fileSize = formatByteSize(ex.sizeBytes);
                        console.log(`[MOVIE-STREAM] Extracted movie from ZIP: ${ex.fileName} (${movieData.fileSize})`);
                    } catch (exErr) {
                        zipExtractErr = `zip extract: ${String(exErr.message).slice(0, 140)}`;
                        console.warn(`[MOVIE-STREAM] ZIP extraction failed on ${new URL(movieData.downloadUrl).hostname} (${exErr.message}).`);
                    } finally {
                        try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) {}
                    }
                }
            } catch (zipPrepErr) {
                zipExtractErr = `zip prep: ${String(zipPrepErr.message).slice(0, 120)}`;
                console.warn(`[MOVIE-STREAM] Single-movie ZIP extraction skipped: ${zipPrepErr.message}`);
            }
            if (isZipArchive) {
                const failErr = new Error(`Could not extract the movie video from the ZIP archive${zipExtractErr ? ` (${zipExtractErr})` : ''}; refusing to deliver a ZIP for a single movie.`);
                failErr._diagNotes = [...(Array.isArray(movieData._diagNotes) ? movieData._diagNotes : []), ...(zipExtractErr ? [`zip: ${zipExtractErr}`] : [])];
                throw failErr;
            }
        }
        let baseName = cleanName;
        if (/\.(?:mkv|mp4|zip)$/i.test(baseName)) {
            baseName = baseName.substring(0, baseName.lastIndexOf('.'));
        }
        // If the resolved name is really a multi-quality post title (e.g. "Movie 480p | 720p | 1080p"),
        // keep only the movie name + the real selected quality so the delivered file is never mislabeled.
        baseName = cleanMultiQualityName(baseName, true);
        const rawTitleClean = (movieTitle && movieTitle !== 'Movie File') ? cleanMovieTitle(movieTitle) : '';
        const safeTitle = cleanMultiQualityName(rawTitleClean, false);
        if (safeTitle && (/^(?:\d{3,4}p|bluray|web-?dl|hdrip|dvdrip|hevc|x264|x265|multi|dual|hindi|sd|hd|uhd|4k)/i.test(baseName) || !baseName.toLowerCase().includes(safeTitle.toLowerCase().split(' ')[0]))) {
            baseName = `${safeTitle} - ${baseName}`;
        }
        const trailerMovieName = cleanTrailerTitle(movieTitle) || cleanTrailerTitle(baseName) || 'Official Trailer';
        const movieSender = await getMovieSenderName(passedSessionId);
        const docFileName = `${baseName} - ${movieSender}${ext}`;

        // Attempt fallback poster lookup if missing (1st: SSRmovies, 2nd: Cinevood)
        let posterBuffer = null;
        if (!skipPoster) {
            if (!posterUrl && baseName) {
                try {
                    const searchQ = baseName.replace(/\b(?:19|20)\d{2}\b.*$/, '').trim() || baseName;
                    const searchMatches = await searchSsrmovies(searchQ, false);
                    if (searchMatches && searchMatches.length > 0 && searchMatches[0].posterUrl) {
                        posterUrl = searchMatches[0].posterUrl;
                    } else {
                        const cineMatches = await searchCinevood(searchQ, false);
                        if (cineMatches && cineMatches.length > 0 && cineMatches[0].posterUrl) {
                            posterUrl = cineMatches[0].posterUrl;
                        }
                    }
                } catch (e) { }
            }

            // Fetch poster as buffer to prevent 403 Forbidden / anti-hotlink blocks
            if (posterUrl) {
                try { posterBuffer = await fetchImageBuffer(posterUrl); } catch (e) {}
            }
            if (!posterBuffer && (movieTitle || baseName)) {
                try {
                    const fallbackUrl = await searchPosterByTitle(movieTitle || baseName);
                    if (fallbackUrl) {
                        posterBuffer = await fetchImageBuffer(fallbackUrl);
                    }
                } catch (e) {}
            }
        }

        // Send upload progress status to chat
        const packLabelNote = isZipArchive
            ? (isSeasonPackZip ? '\n📦 *Season Pack (ZIP Archive)*' : '\n🗜️ *ZIP Archive (extract after download)*')
            : '';
        if (!skipStatus) {
            const statusText = `⚡ *Downloading & Uploading ${baseName} (${movieData.resolution})...*${packLabelNote}\n\n📁 *Size:* ${movieData.fileSize}\n⏳ *Please wait... Streaming document to WhatsApp (up to 2GB supported)...*\n\n👤 *${movieSender}*`;
            try {
                await kaif_sock.sendMessage(kaif_origin, { text: statusText }, { quoted: kaif_msg });
            } catch (e) { }
        }

        // 1. Send Movie Picture / Poster to downloader chat (Message 1)
        if (!skipPoster && posterBuffer) {
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    image: posterBuffer,
                    caption: `🎬 *${baseName}*${packLabelNote}\n📁 *Size:* ${movieData.fileSize} | 📏 *Resolution:* ${movieData.resolution}\n\n👤 *${movieSender}*`
                }, { quoted: kaif_msg });
                console.log('[MOVIE-STREAM] Movie poster buffer sent successfully to downloader chat!');
            } catch (posterErr) {
                console.warn('[MOVIE-STREAM] Failed to send poster buffer to downloader chat:', posterErr.message);
            }
        }

        // 2. Non-blocking Official Trailer delivery (never delays document streaming by 30-55s!)
        let trailer = null;
        let trailerBuffer = null;
        const deliverTrailer = async (tr) => {
            if (!tr || !tr.url) return;
            try {
                console.log(`[MOVIE-STREAM] Delivering official trailer video (${tr.url})...`);
                trailerBuffer = await fetchMediaBuffer(tr.url, 20000);
                const videoPayload = trailerBuffer ? trailerBuffer : { url: tr.url };
                const sentTrailer = await kaif_sock.sendMessage(kaif_origin, {
                    video: videoPayload,
                    caption: `🎥 *Trailer: ${trailerMovieName}*\n\n👤 *${movieSender}*`,
                    mimetype: 'video/mp4'
                }, { quoted: kaif_msg });
                if (sentTrailer?.key?.id) {
                    if (global.mediaMsgStore) global.mediaMsgStore.set(sentTrailer.key.id, sentTrailer);
                    if (global.msgStore) global.msgStore.set(sentTrailer.key.id, sentTrailer);
                }
                console.log('[MOVIE-STREAM] Official trailer video delivered successfully to downloader chat!');
            } catch (trailerErr) {
                console.warn('[MOVIE-STREAM] Failed to send trailer video:', trailerErr.message);
            }
        };

        // Wait at most 3.5s for trailer; if still converting, let it finish in background while document streams immediately!
        let trailerHandledSync = false;
        try {
            const quickTrailer = await Promise.race([
                trailerPromise.then(res => ({ done: true, res })).catch(() => ({ done: true, res: null })),
                new Promise(r => setTimeout(() => r({ done: false, res: null }), 3500))
            ]);
            if (quickTrailer.done) {
                trailerHandledSync = true;
                trailer = quickTrailer.res;
                if (trailer && trailer.url) {
                    await deliverTrailer(trailer);
                }
            } else {
                trailerPromise.then(async (bgTr) => {
                    if (bgTr && bgTr.url) {
                        trailer = bgTr;
                        await deliverTrailer(bgTr);
                    }
                }).catch(() => {});
            }
        } catch (e) {}

        // Connect to remote stream (non-Google mirrors prioritized across HTTPS, fetch(), and curl)
        const allCandidates = [];
        const seenCandidates = new Set();
        const pushCandidate = (u) => {
            if (u && typeof u === 'string' && u.startsWith('http') && !seenCandidates.has(u)) {
                seenCandidates.add(u);
                allCandidates.push(u);
            }
        };
        pushCandidate(movieData.downloadUrl);
        if (Array.isArray(movieData.mirrorUrls)) movieData.mirrorUrls.forEach(pushCandidate);

        const trustsFilebeeGoogle = !!movieData.fromFilebee;
        let nonGoogleCandidates = rankMirrorUrls(allCandidates.filter(u => !u.includes('googleusercontent.com') || trustsFilebeeGoogle || filebeeResolvedMeta.has(u)));
        if (nonGoogleCandidates.length === 0) {
            if (!Array.isArray(movieData._diagNotes)) movieData._diagNotes = [];
            // Try cross-site title-based non-Google lookup (SSRmovies Linkszilla UploadFlix/GDFlix/HubCloud first when Vega V-Cloud was 403)
            const altTitleData = await findNonGoogleMirrorsByTitle(rawTitleClean || baseName || movieTitle || '', movieData.resolution || '', isVegamovies, movieData._diagNotes, `${_selEpLabel} ${_selOptText}`.trim());
            if (altTitleData && Array.isArray(altTitleData.mirrorUrls) && altTitleData.mirrorUrls.length > 0 && !selectionForbidsPack(altTitleData)) {
                nonGoogleCandidates = altTitleData.mirrorUrls;
                movieData.downloadUrl = altTitleData.downloadUrl;
                movieData.mirrorUrls = altTitleData.mirrorUrls;
                movieData.fileName = altTitleData.fileName || movieData.fileName;
                if ((!movieData.fileSize || movieData.fileSize === 'Unknown') && altTitleData.fileSize && altTitleData.fileSize !== 'Unknown') {
                    movieData.fileSize = altTitleData.fileSize;
                }
            }
        }

        const activeCandidates = nonGoogleCandidates.length > 0 ? nonGoogleCandidates : allCandidates;
        if (nonGoogleCandidates.length > 0) {
            movieData.downloadUrl = nonGoogleCandidates[0];
            movieData.mirrorUrls = nonGoogleCandidates;
        }
        console.log(`[MOVIE-STREAM] Connecting to remote stream (${getCdnLabel(movieData.downloadUrl)}): ${movieData.downloadUrl}`);

        // Method 1: node:https stream across active candidates
        const streamDiag = Array.isArray(movieData._diagNotes) ? [...movieData._diagNotes] : [];
        const addStreamDiag = (msg) => {
            if (streamDiag.length < 4 && msg) streamDiag.push(String(msg).slice(0, 80));
        };
        try {
            if (!tempDownloadPath) {
                remoteStream = await openStreamWithMirrors({ ...movieData, downloadUrl: activeCandidates[0], mirrorUrls: activeCandidates });
            }
        } catch (streamOpenErr) {
            console.warn(`[MOVIE-STREAM] Primary HTTPS stream failed across ${activeCandidates.length} mirror(s): ${streamOpenErr.message}`);
            addStreamDiag(`https: ${streamOpenErr.message}`);
        }

        // Method 2: Node undici fetch() stream across active candidates
        if (!remoteStream && !tempDownloadPath) {
            for (const candUrl of activeCandidates) {
                try {
                    console.log(`[MOVIE-STREAM] Trying fetch() stream for (${getCdnLabel(candUrl)}): ${candUrl}`);
                    remoteStream = await fetchWebStream(candUrl);
                    movieData.downloadUrl = candUrl;
                    break;
                } catch (fetchErr) {
                    console.warn(`[MOVIE-STREAM] fetch() failed on ${new URL(candUrl).hostname}: ${fetchErr.message}`);
                    addStreamDiag(`fetch(${getCdnLabel(candUrl)}): ${fetchErr.message}`);
                }
            }
        }

        // Method 3: Native curl download to temp file across active candidates
        if (!remoteStream && !tempDownloadPath) {
            for (const candUrl of activeCandidates) {
                try {
                    console.log(`[MOVIE-STREAM] Trying curl temp-file download for (${getCdnLabel(candUrl)}): ${candUrl}`);
                    const curlRes = await downloadViaCurlToTemp(candUrl, ext);
                    tempDownloadPath = curlRes.filePath;
                    movieData.downloadUrl = candUrl;
                    if (!movieData.fileSize || movieData.fileSize === 'Unknown') {
                        movieData.fileSize = formatByteSize(curlRes.sizeBytes);
                    }
                    console.log(`[MOVIE-STREAM] curl downloaded ${movieData.fileSize} to ${tempDownloadPath}`);
                    break;
                } catch (curlErr) {
                    console.warn(`[MOVIE-STREAM] curl failed on ${new URL(candUrl).hostname}: ${curlErr.message}`);
                    addStreamDiag(`curl(${getCdnLabel(candUrl)}): ${curlErr.message}`);
                }
            }
        }
        movieData._diagNotes = streamDiag;

        // Emergency stream rescue: if primary/FileBee mirror passed initial probe but failed/429'd when streaming,
        // automatically switch to cross-site non-Google mirrors (or HTTP-Range Season Pack ZIP extraction)!
        if (!remoteStream && !tempDownloadPath) {
            if (batchState) batchState.skipVegaPrimary = true;
            try {
                const rescueHint = `${_selEpLabel} ${selectedOption?.qualityLabel || ''} ${_selOptText}`.trim();
                const rescueAlt = await findNonGoogleMirrorsByTitle(movieTitle || rawTitleClean || baseName || '', movieData.resolution || '', true, streamDiag, rescueHint, batchState);
                if (rescueAlt && !selectionForbidsPack(rescueAlt)) {
                    if (rescueAlt.preExtractedPath && fs.existsSync(rescueAlt.preExtractedPath)) {
                        tempDownloadPath = rescueAlt.preExtractedPath;
                        movieData.extractedFromPackZip = !!rescueAlt.extractedFromPackZip;
                        movieData.downloadUrl = rescueAlt.downloadUrl;
                        if (rescueAlt.fileSize && rescueAlt.fileSize !== 'Unknown') movieData.fileSize = rescueAlt.fileSize;
                        const preExt = path.extname(tempDownloadPath).toLowerCase();
                        if (preExt === '.mkv' || preExt === '.mp4') ext = preExt;
                    } else if (rescueAlt.downloadUrl && !activeCandidates.includes(rescueAlt.downloadUrl)) {
                        const rescuePool = Array.isArray(rescueAlt.mirrorUrls) && rescueAlt.mirrorUrls.length > 0 ? rescueAlt.mirrorUrls : [rescueAlt.downloadUrl];
                        try {
                            remoteStream = await openStreamWithMirrors({ ...rescueAlt, downloadUrl: rescuePool[0], mirrorUrls: rescuePool });
                            movieData.downloadUrl = rescuePool[0];
                            movieData.mirrorUrls = rescuePool;
                        } catch (reOpenErr) {
                            for (const rUrl of rescuePool) {
                                try {
                                    const cr = await downloadViaCurlToTemp(rUrl, ext);
                                    tempDownloadPath = cr.filePath;
                                    movieData.downloadUrl = rUrl;
                                    movieData.fileSize = formatByteSize(cr.sizeBytes);
                                    break;
                                } catch (e) {}
                            }
                        }
                    }
                }
            } catch (e) {}
        }

        if (!remoteStream && !tempDownloadPath) {
            console.warn(`[MOVIE-STREAM] All pre-stream methods failed; will try Baileys direct URL upload fallback.`);
        }
        if ((!movieData.fileSize || movieData.fileSize === 'Unknown') && remoteStream?.headers?.['content-length']) {
            movieData.fileSize = formatByteSize(remoteStream.headers['content-length']);
        }
        console.log(`[MOVIE-STREAM] Ready to upload document to WhatsApp...`);

        // 3. Send actual document to WhatsApp (supporting files up to 2GB) (Message 3)
        const docMime = ext === '.zip' ? 'application/zip' : (ext === '.mkv' ? 'video/x-matroska' : 'video/mp4');
        const docCaption = `⚡ *${baseName}*${packLabelNote}\n\n📁 *Size:* ${movieData.fileSize} | 📏 *Resolution:* ${movieData.resolution}\n\n👤 *${movieSender}*`;
        
        let sentDocMsg = null;
        try {
            const trackedStream = remoteStream ? wrapStreamWithProgress(remoteStream, getCdnLabel(movieData.downloadUrl)) : null;
            const docPayload = tempDownloadPath
                ? { url: tempDownloadPath }
                : (trackedStream ? { stream: trackedStream } : { url: movieData.downloadUrl });
            sentDocMsg = await kaif_sock.sendMessage(kaif_origin, {
                document: docPayload,
                fileName: docFileName,
                mimetype: docMime,
                caption: docCaption
            }, {
                quoted: kaif_msg,
                mediaUploadTimeoutMs: 30 * 60 * 1000 // 30 minute timeout for large files up to 2GB
            });
            console.log(`[MOVIE-STREAM] Document sent successfully via ${tempDownloadPath ? 'curl temp file' : (remoteStream ? 'stream' : 'direct URL')} to WhatsApp!`);
        } catch (streamSendErr) {
            if ((!tempDownloadPath && !remoteStream) || movieData?.extractedFromPackZip) {
                throw streamSendErr;
            }
            console.warn('[MOVIE-STREAM] Primary upload failed, trying direct URL upload fallback:', streamSendErr.message);
            // Fallback attempt via URL
            sentDocMsg = await kaif_sock.sendMessage(kaif_origin, {
                document: { url: movieData.downloadUrl },
                fileName: docFileName,
                mimetype: docMime,
                caption: docCaption
            }, {
                quoted: kaif_msg,
                mediaUploadTimeoutMs: 30 * 60 * 1000
            });
            console.log('[MOVIE-STREAM] Document sent successfully via URL fallback to WhatsApp!');
        }

        // Cache the sent document and movie metadata so manual forwarding (.f) always succeeds with full keys
        if (sentDocMsg?.key?.id) {
            sentDocMsg._receivedAt = Date.now();
            if (global.mediaMsgStore) global.mediaMsgStore.set(sentDocMsg.key.id, sentDocMsg);
            if (global.msgStore) global.msgStore.set(sentDocMsg.key.id, sentDocMsg);
            kaif_saveMessage(passedSessionId || config.sessionId, {
                msgId: sentDocMsg.key.id,
                remoteJid: kaif_origin,
                sender: kaif_sock.user?.id,
                body: docCaption,
                fullMsgData: sentDocMsg
            }).catch(() => {});
        }
        if (global.lastMovieSentPerChat) {
            const lastSentEntry = {
                sentDocMsg,
                movieData,
                baseName,
                docFileName,
                ext,
                docCaption,
                movieSender,
                downloadUrl: movieData.downloadUrl,
                timestamp: Date.now()
            };
            global.lastMovieSentPerChat.set(kaif_origin, lastSentEntry);
            global.lastMovieSentGlobally = lastSentEntry;
        }

        // Also send direct download link card for convenience (skip when extracted from a multi-episode ZIP pack)
        if (!skipDirectLink && !movieData?.extractedFromPackZip) {
            let directMsg = `🎬 *${baseName}*\n\n`;
            directMsg += `✅ *DOCUMENT DELIVERED ON WHATSAPP!*\n`;
            directMsg += `📏 *Resolution:* ${movieData.resolution}\n`;
            directMsg += `⚖️ *File Size:* ${movieData.fileSize}\n`;
            directMsg += `🎯 *Quality:* ${selectedOption.text || 'Original'}\n\n`;
            directMsg += `⚡ *1-Click Direct Download Link (${getCdnLabel(movieData.downloadUrl)}):*\n${movieData.downloadUrl}\n\n`;
            directMsg += `💡 *Tips:*\n`;
            directMsg += `• You can stream directly in VLC or MX Player (Network Stream) without downloading!\n`;
            directMsg += `• Link is also available above for ultra-fast browser / IDM download.\n\n`;
            directMsg += `📲 *${movieSender}*`;

            await kaif_sock.sendMessage(kaif_origin, { text: directMsg }, { quoted: kaif_msg });
        }

        // ---------------------------------------------------------------------
        // DUAL-DELIVERY: AUTO-FORWARD MOVIE TO CONFIGURED DESTINATIONS (Below QR)
        // Forwards 2 Pictures (Poster Overview + File Details) and 1 Document (.mkv)
        // ---------------------------------------------------------------------
        try {
            const activeSessionId = passedSessionId || config.sessionId;
            const globalCfg = (await kaif_getGlobalAutoForward(activeSessionId)) || {};

            console.log(`🎬 [MOVIE-AUTOFORWARD] Checking dual-delivery: enabled=${!!globalCfg.movieForwardEnabled}, rawSources=${JSON.stringify(globalCfg.movieForwardSources)}, rawTargets=${JSON.stringify(globalCfg.movieForwardTargets)}`);

            if (!skipAutoForward && globalCfg && globalCfg.movieForwardEnabled) {
                // If specific movieForwardSources are defined, check if current origin chat is an allowed source
                const rawSources = Array.isArray(globalCfg.movieForwardSources)
                    ? globalCfg.movieForwardSources
                    : (globalCfg.movieForwardSources || '').split(/,|\n/).map(s => s.trim()).filter(Boolean);
                const allowedSources = rawSources.map(s => normalizeTargetJid(s)).filter(Boolean);

                if (allowedSources.length > 0 && !allowedSources.includes(kaif_origin)) {
                    console.log(`🎬 [MOVIE-AUTOFORWARD] Origin ${kaif_origin} is not in allowed movieForwardSources (${allowedSources.join(', ')}). Skipping auto-forward.`);
                } else {
                    const rawTargets = Array.isArray(globalCfg.movieForwardTargets)
                        ? globalCfg.movieForwardTargets
                        : (globalCfg.movieForwardTargets || '').split(/,|\n/).map(s => s.trim()).filter(Boolean);

                    const forwardTargets = rawTargets
                        .map(t => normalizeTargetJid(t))
                        .filter(Boolean);

                    if (forwardTargets.length > 0) {
                        console.log(`🎬 [MOVIE-AUTOFORWARD] Dual-delivery initiated: forwarding 1 photo, 1 trailer video, and 1 document to ${forwardTargets.length} destination(s): ${forwardTargets.join(', ')}`);

                    for (const targetJid of forwardTargets) {
                        try {
                            // 1. Forward Picture / Poster (1 photo only with file details)
                            if (globalCfg.movieForwardPic !== false && posterBuffer) {
                                const photoCaption = `🎬 *${baseName}*\n📁 *Size:* ${movieData.fileSize} | 📏 *Resolution:* ${movieData.resolution}\n\n👤 *${movieSender}*`;
                                try {
                                    await kaif_sock.sendMessage(targetJid, {
                                        image: posterBuffer,
                                        caption: photoCaption
                                    });
                                    console.log(`📸 [MOVIE-AUTOFORWARD] Movie poster delivered to ${targetJid}`);
                                } catch (picErr) {
                                    console.warn(`⚠️ [MOVIE-AUTOFORWARD] Could not send poster to ${targetJid}:`, picErr.message);
                                }
                            }

                            // 2. Forward Trailer Video (Playable WhatsApp Video)
                            if (globalCfg.movieForwardTrailer !== false && trailer && (trailerBuffer || trailer.url)) {
                                try {
                                    const forwardVideoPayload = trailerBuffer ? trailerBuffer : { url: trailer.url };
                                    await kaif_sock.sendMessage(targetJid, {
                                        video: forwardVideoPayload,
                                        caption: `🎥 *Trailer: ${trailerMovieName}*\n\n👤 *${movieSender}*`,
                                        mimetype: 'video/mp4'
                                    });
                                    console.log(`🎥 [MOVIE-AUTOFORWARD] Official trailer delivered to ${targetJid}`);
                                } catch (trErr) {
                                    console.warn(`⚠️ [MOVIE-AUTOFORWARD] Could not send trailer to ${targetJid}:`, trErr.message);
                                }
                            }

                            // 3. Document: Video File (.mkv / .mp4) streamed fresh or reused from tempDownloadPath
                            if (globalCfg.movieForwardDoc !== false && movieData.downloadUrl) {
                                try {
                                    let targetPayload = null;
                                    if (tempDownloadPath && fs.existsSync(tempDownloadPath)) {
                                        targetPayload = { url: tempDownloadPath };
                                    } else {
                                        let targetStream = null;
                                        try {
                                            targetStream = await openStreamWithMirrors(movieData);
                                        } catch (streamErr) {
                                            console.warn(`[MOVIE-AUTOFORWARD] Fresh stream failed for ${targetJid}, trying direct URL fallback:`, streamErr.message);
                                        }
                                        targetPayload = targetStream ? { stream: targetStream } : { url: movieData.downloadUrl };
                                    }

                                    await kaif_sock.sendMessage(targetJid, {
                                        document: targetPayload,
                                        fileName: docFileName,
                                        mimetype: docMime,
                                        caption: docCaption
                                    }, {
                                        mediaUploadTimeoutMs: 30 * 60 * 1000
                                    });
                                    console.log(`📁 [MOVIE-AUTOFORWARD] Document delivered to ${targetJid}`);
                                } catch (docErr) {
                                    console.warn(`⚠️ [MOVIE-AUTOFORWARD] Could not send document to ${targetJid}:`, docErr.message);
                                }
                            }
                        } catch (tgtErr) {
                            console.error(`⚠️ [MOVIE-AUTOFORWARD] Target dispatch failed for ${targetJid}:`, tgtErr.message);
                        }
                    }
                } else {
                    console.warn('⚠️ [MOVIE-AUTOFORWARD] Enabled, but no valid destination JIDs resolved from configuration.');
                }
                }
            }
        } catch (dualErr) {
            console.error('⚠️ [MOVIE-AUTOFORWARD] Dual-delivery error:', dualErr.message);
        }

        return true;

    } catch (err) {
        console.error('[MOVIE-STREAM] Error in executeMovieDownload:', err.message);
        if (suppressErrorMessage) {
            return false;
        }
        const movieSender = await getMovieSenderName(passedSessionId);
        let errorMsg = `❌ *Document Delivery Error:*\n${err.message}\n`;
        if (/429/.test(err.message)) {
            errorMsg += `⚠️ _Google CDN rate-limited this server's IP and no alternative mirror (R2/Workers/PixelDrain) was available for this file._\n`;
        }
        if (movieData && Array.isArray(movieData._diagNotes) && movieData._diagNotes.length > 0) {
            errorMsg += `🔍 _Debug: ${movieData._diagNotes.slice(0, 5).join(' | ')}_\n`;
        }
        errorMsg += `\n`;
        if (movieData && movieData.downloadUrl && !movieData.downloadUrl.includes('googleusercontent.com') && !movieData.extractedFromPackZip) {
            errorMsg += `⚡ *1-Click Direct High-Speed Download Link (${getCdnLabel(movieData.downloadUrl)}):*\n${movieData.downloadUrl}\n\n`;
            errorMsg += `💡 *You can download or stream directly in your browser or VLC/MX Player!*\n\n`;
        } else {
            errorMsg += `Please try another quality option or search again.\n\n`;
        }
        errorMsg += `📲 *${movieSender}*`;
        await kaif_sock.sendMessage(kaif_origin, { text: errorMsg }, { quoted: kaif_msg });
        return false;
    } finally {
        if (remoteStream && typeof remoteStream.destroy === 'function') {
            try { remoteStream.destroy(); } catch (e) { }
        }
        if (tempDownloadPath) {
            try { if (fs.existsSync(tempDownloadPath)) fs.unlinkSync(tempDownloadPath); } catch (e) { }
        }
        try { cleanTempFiles(true); } catch (e) { }
        if (global.gc) {
            try { global.gc(); } catch (e) { }
        }
    }
}

// -----------------------------------------------------------------------------
// ALL-SITES SEARCH: queries SSRmovies + Cinevood + Vegamovies + Rogmovies in parallel
// mode = 'all' (movies first, SSR priority) | 'series' (web series first, Cine/Vega/Rog priority)
// -----------------------------------------------------------------------------
function detectResultSite(r) {
    const u = String(r?.url || '');
    if (/cinevood/i.test(u) || r?.source === 'CINEVOOD') return { key: 'CINEVOOD', tag: 'CINE' };
    if (/rogmovies/i.test(u) || r?.source === 'ROGMOVIES') return { key: 'ROGMOVIES', tag: 'ROG' };
    if (/vegamovie[sz]?/i.test(u) || r?.source === 'VEGAMOVIES') return { key: 'VEGAMOVIES', tag: 'VEGA' };
    return { key: 'SSRMOVIES', tag: 'SSR' };
}

function isSeriesLikeTitle(title) {
    const s = String(title || '');
    return hasSeriesMarker(s) || /\b(?:web\s*-?\s*series|series|episodes?|ep\.?\s*\d|season)\b/i.test(s);
}

function resultTitleKey(title) {
    const s = String(title || '');
    const seasonM = s.match(/\bSeason\s*0*(\d+)(?!\s*(?:[-\u2013\u2014~]|to)\s*\d)|\bS0*(\d+)(?:E\d+|\b)/i);
    const seasonPart = seasonM ? `|s${seasonM[1] || seasonM[2]}` : '';
    const core = (cleanTrailerTitle(s) || s).toLowerCase().replace(/[^a-z0-9]+/g, '');
    return `${core}${seasonPart}`;
}

async function searchAllSites(query, mode = 'all') {
    const q = String(query || '').trim();
    if (!q) return [];
    const withTimeout = (p, ms) => Promise.race([
        Promise.resolve(p).catch(() => []),
        new Promise(r => setTimeout(() => r([]), ms))
    ]);
    const runners = [
        () => searchSsrmovies(q, false),
        () => searchCinevood(q, false),
        () => searchVegamovies(q, false),
        () => searchRogmovies(q, false)
    ];
    const settled = await Promise.all(runners.map(fn => withTimeout(Promise.resolve().then(fn), 20000)));

    const seenUrls = new Set();
    const merged = [];
    for (const list of settled) {
        if (!Array.isArray(list)) continue;
        for (const r of list) {
            if (!r || !r.url || seenUrls.has(r.url)) continue;
            seenUrls.add(r.url);
            const site = detectResultSite(r);
            merged.push({ ...r, source: site.key, siteTag: site.tag });
        }
    }
    if (merged.length === 0) return [];

    const qTokens = q.toLowerCase()
        .replace(/\b([a-z])\.(?=[a-z]\b)/g, '$1')
        .split(/[^a-z0-9]+/)
        .filter(t => t && (t.length >= 2 || /^\d+$/.test(t)) && !/^(?:the|and|of|season|series|web|episode|ep|full|movie|hindi)$/.test(t));
    const relevance = (title) => {
        if (qTokens.length === 0) return 1;
        const norm = String(title || '').toLowerCase().replace(/\b([a-z])\.(?=[a-z]\b)/g, '$1');
        const words = new Set(norm.split(/[^a-z0-9]+/).filter(Boolean));
        const hit = qTokens.filter(t => /^\d+$/.test(t) ? words.has(t) : norm.includes(t)).length;
        return hit / qTokens.length;
    };

    const sitePriority = mode === 'series'
        ? { CINE: 0, VEGA: 1, ROG: 2, SSR: 3 }
        : { SSR: 0, CINE: 1, VEGA: 2, ROG: 3 };

    let scored = merged.map(r => ({ ...r, _score: relevance(r.title), _series: isSeriesLikeTitle(r.title) }));
    const relevant = scored.filter(r => r._score >= 0.5);
    if (relevant.length > 0) scored = relevant;
    if (mode === 'series') {
        const seriesOnly = scored.filter(r => r._series);
        if (seriesOnly.length > 0) scored = seriesOnly;
    }

    scored.sort((a, b) => {
        if (b._score !== a._score) return b._score - a._score;
        return (sitePriority[a.siteTag] ?? 9) - (sitePriority[b.siteTag] ?? 9);
    });
    return scored.slice(0, 12).map(({ _score, _series, ...rest }) => rest);
}

async function loadDetailsForResult(result) {
    const site = detectResultSite(result);
    if (site.key === 'CINEVOOD') return await getCinevoodDownloadLinks(result.url);
    if (site.key === 'ROGMOVIES') return await getRogmoviesDownloadLinks(result.url);
    if (site.key === 'VEGAMOVIES') return await getVegamoviesDownloadLinks(result.url);
    return await getMovieDownloadLinks(result.url);
}

module.exports = {
    name: 'movie',
    aliases: ['movies', 'ssr', 'ssrmovie', 'ssrmovies', 'directcloud', 'dlmovie', 'season', 'seasons', 'webseries', 'web-series', 'series'],
    category: 'Tools',
    desc: 'Search ALL sites (SSRmovies, Cinevood, Vegamovies, Rogmovies) for movies (.movie) and web series (.season / .webseries), and download from whichever site has working links',
    searchAllSites,
    hasActiveSession,
    getSessionTimestamp,
    executeMovieDownload,
    getMovieSenderName,
    cleanMovieTitle,
    fetchUrl,
    fetchImageBuffer,
    fetchMediaBuffer,
    searchCinevood,
    getCinevoodDownloadLinks,
    searchVegamovies,
    getVegamoviesDownloadLinks,
    searchRogmovies,
    getRogmoviesDownloadLinks,
    parseVegaStyleDownloadLinks,
    getNexdriveEpisodes,
    findMatchingBatchOption,
    findMatchingEpisodeSourceOption,
    isBatchOrPackOption,
    enrichEpisodeOptions,
    sendEpisodesOneByOne,
    resolveVegamoviesDownload,
    resolveVegamoviesLink,
    probeDirectUrl,
    getMovieTrailer,
    kaif_handler: async (kaif_sock, kaif_origin, context) => {
        const { kaif_args, kaif_text, text, kaif_msg } = context || {};
        let query = '';
        if (kaif_args && Array.isArray(kaif_args) && kaif_args.length > 0) {
            query = kaif_args.join(' ').trim();
        } else if (kaif_text) {
            query = kaif_text.replace(/^\.\w+\s*/, '').trim();
        } else if (text) {
            query = text.replace(/^\.\w+\s*/, '').trim();
        }

        // Which command alias was used? (.movie / .ssr / .season / .webseries / .series)
        const invokedCmd = String(kaif_text || text || '').trim().replace(/^[^\w]+/, '').split(/\s+/)[0].toLowerCase();
        const isSeriesCmd = ['season', 'seasons', 'webseries', 'web-series', 'series'].includes(invokedCmd);
        const isSsrOnlyCmd = ['ssr', 'ssrmovie', 'ssrmovies'].includes(invokedCmd);
        const cmdLabel = isSeriesCmd ? invokedCmd : 'movie';

        const selectedNum = parseInt(query, 10);
        const actionToken = String(query || '').trim().toLowerCase();
        const isSendAllToken = ['0', 'all', 'sendall', 'send-all', 'send_all', 'onebyone', '1by1'].includes(actionToken);
        const isZipAllToken = ['00', 'zip', 'z', 'batch', 'allzip', 'zipall'].includes(actionToken);
        const hasSelection = !isNaN(selectedNum) && selectedNum > 0;
        const movieSender = await getMovieSenderName(context?.sessionId);

        // ---------------------------------------------------------------------
        // HANDLE NUMERIC SELECTION (Active Sessions)
        // ---------------------------------------------------------------------
        if (activeMovieSessions.has(kaif_origin) && (hasSelection || isSendAllToken || isZipAllToken)) {
            const session = activeMovieSessions.get(kaif_origin);
            if (session && session.stage === 'EPISODES' && (isSendAllToken || isZipAllToken)) {
                if (isSendAllToken) {
                    activeMovieSessions.delete(kaif_origin);
                    await sendEpisodesOneByOne(kaif_sock, kaif_origin, session, kaif_msg);
                    return;
                }
                const batchOption = findMatchingBatchOption(session.parentOptions || [], session.qualityTitle || session.movieTitle || '');
                if (!batchOption) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *No ZIP/Batch option is available for this season.*\n👇 Reply with *.movie 0* to receive all episodes 1 by 1 on WhatsApp.`
                    }, { quoted: kaif_msg });
                }
                activeMovieSessions.delete(kaif_origin);
                await executeMovieDownload(
                    kaif_sock,
                    kaif_origin,
                    batchOption,
                    session.movieTitle,
                    session.posterUrl,
                    kaif_msg,
                    session.sessionId || context?.sessionId,
                    session.qualityCaption
                );
                return;
            }
            if (session && session.stage === 'PACK_CHOICE' && (selectedNum === 1 || selectedNum === 2)) {
                activeMovieSessions.delete(kaif_origin);
                if (selectedNum === 1) {
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        session.packOption,
                        session.movieTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                } else {
                    await sendEpisodesOneByOne(kaif_sock, kaif_origin, session, kaif_msg);
                }
                return;
            }
            if (session && session.stage === 'SEARCH' && session.results && hasSelection) {
                // User picked a movie from search results
                const selectedMovie = session.results[selectedNum - 1];
                if (selectedMovie) {
                    let statusMsg;
                    try {
                        statusMsg = await kaif_sock.sendMessage(kaif_origin, {
                            text: `🔍 *Loading download options for:* "${selectedMovie.title}"...`
                        }, { quoted: kaif_msg });
                    } catch (e) { }

                    try {
                        let movie = null;
                        let lastLoadErr = null;
                        try {
                            movie = await loadDetailsForResult(selectedMovie);
                        } catch (loadErr) {
                            lastLoadErr = loadErr;
                        }
                        // If the chosen site has no working links, automatically try the same title on the other sites
                        if (!movie || !Array.isArray(movie.links) || movie.links.length === 0) {
                            const wantKey = resultTitleKey(selectedMovie.title);
                            const altPool = Array.isArray(session.allResults) ? session.allResults : session.results;
                            for (const alt of altPool) {
                                if (!alt || alt.url === selectedMovie.url) continue;
                                if (resultTitleKey(alt.title) !== wantKey) continue;
                                try {
                                    const altMovie = await loadDetailsForResult(alt);
                                    if (altMovie && Array.isArray(altMovie.links) && altMovie.links.length > 0) {
                                        console.log(`[MOVIE] "${selectedMovie.title}" had no links on ${detectResultSite(selectedMovie).tag}; switched to ${detectResultSite(alt).tag}`);
                                        movie = altMovie;
                                        if (!movie.posterUrl) movie.posterUrl = alt.posterUrl || selectedMovie.posterUrl || null;
                                        break;
                                    }
                                } catch (e) { lastLoadErr = e; }
                            }
                        }
                        if (!movie || !movie.links || movie.links.length === 0) {
                            return await kaif_sock.sendMessage(kaif_origin, {
                                text: `❌ No working download links found for this title on any site.${lastLoadErr ? `\n🔍 _${String(lastLoadErr.message || '').slice(0, 80)}_` : ''}\nTry another result.`
                            }, { quoted: kaif_msg });
                        }

                        let caption = `🎬 *${movie.title}*\n\n`;
                        caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                        movie.links.forEach((dl, idx) => {
                            caption += `*${idx + 1}.* ${dl.text}\n`;
                        });
                        caption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                        caption += `📲 *${movieSender}*`;

                        // Store quality options in session for step 2
                        activeMovieSessions.set(kaif_origin, {
                            stage: 'QUALITIES',
                            movieTitle: movie.title,
                            posterUrl: movie.posterUrl || selectedMovie.posterUrl || null,
                            options: movie.links,
                            qualityCaption: caption,
                            sessionId: context?.sessionId,
                            timestamp: Date.now()
                        });

                        return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
                    } catch (err) {
                        return await kaif_sock.sendMessage(kaif_origin, {
                            text: `❌ *Error loading movie details:* ${err.message}`
                        }, { quoted: kaif_msg });
                    }
                }
            } else if (session && session.stage === 'QUALITIES' && session.options) {
                // User picked a quality option — check if it leads to a web-series Nexdrive episode list
                const selectedOption = session.options[selectedNum - 1];
                if (selectedOption) {
                    if (selectedOption.url && /nexdrive|mobilejsr/i.test(selectedOption.url)) {
                        try {
                            const epCheck = await getNexdriveEpisodes(selectedOption.url, selectedOption.qualityLabel || selectedOption.text);
                            if (epCheck.isSeries && epCheck.episodes.length > 0) {
                                const episodeOptions = await enrichEpisodeOptions(epCheck.episodes, session.options || [], selectedOption);
                                let epCaption = `🎬 *${session.movieTitle}*\n`;
                                epCaption += `📺 *${epCheck.qualityTitle}*\n\n`;
                                epCaption += `✅ *SELECT EPISODE TO RECEIVE DOCUMENT:*\n\n`;
                                episodeOptions.forEach((ep, idx) => {
                                    epCaption += `*${idx + 1}.* ${ep.text}\n`;
                                });
                                epCaption += `\n📦 *SEASON OPTIONS:*\n`;
                                epCaption += `*0.* 📥 Download All — Send 1 by 1 on WhatsApp *(No ZIP)*\n`;
                                const batchOptForSeason = findMatchingBatchOption(session.options || [], epCheck.qualityTitle || selectedOption.qualityLabel || selectedOption.text);
                                if (batchOptForSeason) {
                                    epCaption += `*00.* 📦 Download All — Season ZIP Archive\n`;
                                }
                                epCaption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 FOR ONE EPISODE!*\n`;
                                epCaption += `*REPLY .movie 0 FOR 1-BY-1${batchOptForSeason ? ' OR .movie 00 FOR ZIP' : ''}.*\n\n`;
                                epCaption += `📲 *${movieSender}*`;

                                activeMovieSessions.set(kaif_origin, {
                                    stage: 'EPISODES',
                                    movieTitle: session.movieTitle,
                                    posterUrl: session.posterUrl,
                                    options: episodeOptions,
                                    parentOptions: session.options || [],
                                    qualityTitle: epCheck.qualityTitle || selectedOption.qualityLabel || selectedOption.text,
                                    qualityCaption: epCaption,
                                    sessionId: session.sessionId || context?.sessionId,
                                    timestamp: Date.now()
                                });

                                return await kaif_sock.sendMessage(kaif_origin, { text: epCaption }, { quoted: kaif_msg });
                            }
                        } catch (e) {}
                    }

                    // If a Batch/ZIP season pack was selected, offer ZIP vs sequential 1-by-1 delivery
                    if (isBatchOrPackOption(selectedOption) && selectedOption.url && /nexdrive|mobilejsr/i.test(selectedOption.url)) {
                        const sourceOption = findMatchingEpisodeSourceOption(session.options || [], selectedOption);
                        if (sourceOption) {
                            try {
                                const epSource = await getNexdriveEpisodes(sourceOption.url, sourceOption.qualityLabel || sourceOption.text);
                                if (epSource.isSeries && epSource.episodes.length > 0) {
                                    const packEpisodes = await enrichEpisodeOptions(epSource.episodes, session.options || [], sourceOption);
                                    let packCaption = `🎬 *${session.movieTitle}*\n`;
                                    packCaption += `📦 *${selectedOption.text}*\n\n`;
                                    packCaption += `✅ *HOW DO YOU WANT TO RECEIVE THIS SEASON?*\n\n`;
                                    packCaption += `*1.* 📦 Download All as ZIP Archive (single file)\n`;
                                    packCaption += `*2.* 📲 Send All Episodes 1 by 1 on WhatsApp *(No ZIP)*\n\n`;
                                    packCaption += `📺 *Episodes:* ${packEpisodes.length}\n`;
                                    packCaption += `👇 *REPLY WITH .movie 1 FOR ZIP OR .movie 2 FOR 1-BY-1!*\n\n`;
                                    packCaption += `📲 *${movieSender}*`;
                                    activeMovieSessions.set(kaif_origin, {
                                        stage: 'PACK_CHOICE',
                                        movieTitle: session.movieTitle,
                                        posterUrl: session.posterUrl,
                                        packOption: selectedOption,
                                        options: packEpisodes,
                                        qualityTitle: epSource.qualityTitle || selectedOption.qualityLabel || selectedOption.text,
                                        qualityCaption: packCaption,
                                        sessionId: session.sessionId || context?.sessionId,
                                        timestamp: Date.now()
                                    });
                                    return await kaif_sock.sendMessage(kaif_origin, { text: packCaption }, { quoted: kaif_msg });
                                }
                            } catch (e) {}
                        }
                    }

                    activeMovieSessions.delete(kaif_origin);
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        selectedOption,
                        session.movieTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                    return;
                }
            } else if (session && session.stage === 'EPISODES' && session.options && selectedNum > 0) {
                const selectedEpisode = session.options[selectedNum - 1];
                if (selectedEpisode) {
                    activeMovieSessions.delete(kaif_origin);
                    const epTitle = selectedEpisode.episodeLabel
                        ? `${session.movieTitle} - ${selectedEpisode.episodeLabel}`
                        : session.movieTitle;
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        selectedEpisode,
                        epTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                    return;
                }
            }
        }

        // ---------------------------------------------------------------------
        // HELP MESSAGE
        // ---------------------------------------------------------------------
        if (!query) {
            let helpMsg = `*🎬 MOVIE & DIRECT DOWNLOADER*\n\n`;
            helpMsg += `📌 *Usage Examples:*\n`;
            helpMsg += `• \`.movie Spider-Man\` — Search movies on ALL sites together\n`;
            helpMsg += `• \`.season Panchayat\` or \`.webseries Mirzapur\` — Search web series on ALL sites\n`;
            helpMsg += `• \`.ssr Spider-Man\` — Search SSRmovies only\n`;
            helpMsg += `• \`.cine Pushpa 2\` or \`.movie cine Pushpa 2\` — Search on Cinevood\n`;
            helpMsg += `• \`.vega Avatar\` or \`.movie vega Avatar\` — Search on Vegamovies\n`;
            helpMsg += `• \`.rog KGF\` or \`.movie rog KGF\` — Search on Rogmovies\n`;
            helpMsg += `• \`.movie <movie_url>\` — View download qualities directly\n`;
            helpMsg += `• \`.movie 1\`, \`.cine 1\`, \`.ssr 1\`, or just \`1\` — Reply to receive movie document file\n\n`;
            helpMsg += `⚡ High-speed direct streaming via Cloudflare R2 / Direct CDN up to 2GB supported!\n\n`;
            helpMsg += `📲 *${movieSender}*`;
            return await kaif_sock.sendMessage(kaif_origin, { text: helpMsg }, { quoted: kaif_msg });
        }

        // ---------------------------------------------------------------------
        // CINEVOOD SEARCH VIA .movie cine <name>
        // ---------------------------------------------------------------------
        const cinePrefixMatch = query.match(/^(?:cine|cinevood|cinewood)\s+(.+)$/i);
        if (cinePrefixMatch) {
            const cineQuery = cinePrefixMatch[1].trim();
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: `🔎 *Searching Cinevood for:* "${cineQuery}"...`
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const searchResults = await searchCinevood(cineQuery);
                if (!searchResults || searchResults.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *No movies found on Cinevood for:* "${cineQuery}"\n\nPlease check spelling or try another keyword.`
                    }, { quoted: kaif_msg });
                }

                const topResults = searchResults.slice(0, 8);
                activeMovieSessions.set(kaif_origin, {
                    stage: 'SEARCH',
                    query: cineQuery,
                    results: topResults,
                    timestamp: Date.now()
                });

                let responseText = `🔎 *CINEVOOD SEARCH RESULTS FOR:* "${cineQuery}"\n\n`;
                topResults.forEach((res, idx) => {
                    responseText += `*${idx + 1}.* ${res.title}\n`;
                });
                responseText += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO SELECT MOVIE!*\n\n`;
                responseText += `📲 *${movieSender}*`;

                return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
            } catch (error) {
                console.error('[MOVIE-CINE] Search error:', error);
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Cinevood Search Error:* ${error.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // DIRECT CINEVOOD POST LINK INPUT
        // ---------------------------------------------------------------------
        if (/https?:\/\/[^\s/]*cinevood[^\s/]*/i.test(query)) {
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: '🔍 *Fetching qualities from Cinevood post...*'
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const movie = await getCinevoodDownloadLinks(query);
                if (!movie.links || movie.links.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: '❌ No download links found on this Cinevood page.'
                    }, { quoted: kaif_msg });
                }

                let caption = `🎬 *${movie.title}*\n\n`;
                caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                movie.links.forEach((dl, idx) => {
                    caption += `*${idx + 1}.* ${dl.text}\n`;
                });
                caption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                caption += `📲 *${movieSender}*`;

                activeMovieSessions.set(kaif_origin, {
                    stage: 'QUALITIES',
                    movieTitle: movie.title,
                    posterUrl: movie.posterUrl || null,
                    options: movie.links,
                    qualityCaption: caption,
                    sessionId: context?.sessionId,
                    timestamp: Date.now()
                });

                return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
            } catch (err) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Error loading Cinevood page:* ${err.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // ROGMOVIES SEARCH VIA .movie rog <name>
        // ---------------------------------------------------------------------
        const rogPrefixMatch = query.match(/^(?:rog|rogmovie|rogmovies)\s+(.+)$/i);
        if (rogPrefixMatch) {
            const rogQuery = rogPrefixMatch[1].trim();
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: `🔎 *Searching Rogmovies for:* "${rogQuery}"...`
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const searchResults = await searchRogmovies(rogQuery);
                if (!searchResults || searchResults.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *No movies found on Rogmovies for:* "${rogQuery}"\n\nPlease check spelling or try another keyword.`
                    }, { quoted: kaif_msg });
                }

                const topResults = searchResults.slice(0, 8);
                activeMovieSessions.set(kaif_origin, {
                    stage: 'SEARCH',
                    query: rogQuery,
                    results: topResults,
                    timestamp: Date.now()
                });

                let responseText = `🔎 *ROGMOVIES SEARCH RESULTS FOR:* "${rogQuery}"\n\n`;
                topResults.forEach((res, idx) => {
                    responseText += `*${idx + 1}.* ${res.title}\n`;
                });
                responseText += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO SELECT MOVIE!*\n\n`;
                responseText += `📲 *${movieSender}*`;

                return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
            } catch (error) {
                console.error('[MOVIE-ROG] Search error:', error);
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Rogmovies Search Error:* ${error.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // DIRECT ROGMOVIES POST LINK INPUT
        // ---------------------------------------------------------------------
        if (/https?:\/\/[^\s/]*rogmovies[^\s/]*/i.test(query)) {
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: '🔍 *Fetching qualities from Rogmovies post...*'
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const movie = await getRogmoviesDownloadLinks(query);
                if (!movie.links || movie.links.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: '❌ No download links found on this Rogmovies page.'
                    }, { quoted: kaif_msg });
                }

                let caption = `🎬 *${movie.title}*\n\n`;
                caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                movie.links.forEach((dl, idx) => {
                    caption += `*${idx + 1}.* ${dl.text}\n`;
                });
                caption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                caption += `📲 *${movieSender}*`;

                activeMovieSessions.set(kaif_origin, {
                    stage: 'QUALITIES',
                    movieTitle: movie.title,
                    posterUrl: movie.posterUrl || null,
                    options: movie.links,
                    qualityCaption: caption,
                    sessionId: context?.sessionId,
                    timestamp: Date.now()
                });

                return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
            } catch (err) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Error loading Rogmovies page:* ${err.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // VEGAMOVIES SEARCH VIA .movie vega <name> or .movie weega <name>
        // ---------------------------------------------------------------------
        const vegaPrefixMatch = query.match(/^(?:vega|weega|vegamovie|vegamovies)\s+(.+)$/i);
        if (vegaPrefixMatch) {
            const vegaQuery = vegaPrefixMatch[1].trim();
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: `🔎 *Searching Vegamovies for:* "${vegaQuery}"...`
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const searchResults = await searchVegamovies(vegaQuery);
                if (!searchResults || searchResults.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *No movies found on Vegamovies for:* "${vegaQuery}"\n\nPlease check spelling or try another keyword.`
                    }, { quoted: kaif_msg });
                }

                const topResults = searchResults.slice(0, 8);
                activeMovieSessions.set(kaif_origin, {
                    stage: 'SEARCH',
                    query: vegaQuery,
                    results: topResults,
                    timestamp: Date.now()
                });

                let responseText = `🔎 *VEGAMOVIES SEARCH RESULTS FOR:* "${vegaQuery}"\n\n`;
                topResults.forEach((res, idx) => {
                    responseText += `*${idx + 1}.* ${res.title}\n`;
                });
                responseText += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO SELECT MOVIE!*\n\n`;
                responseText += `📲 *${movieSender}*`;

                return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
            } catch (error) {
                console.error('[MOVIE-VEGA] Search error:', error);
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Vegamovies Search Error:* ${error.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // DIRECT VEGAMOVIES POST LINK INPUT
        // ---------------------------------------------------------------------
        if (/https?:\/\/[^\s/]*vegamovie[sz]?[^\s/]*/i.test(query)) {
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: '🔍 *Fetching qualities from Vegamovies post...*'
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const movie = await getVegamoviesDownloadLinks(query);
                if (!movie.links || movie.links.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: '❌ No download links found on this Vegamovies page.'
                    }, { quoted: kaif_msg });
                }

                let caption = `🎬 *${movie.title}*\n\n`;
                caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                movie.links.forEach((dl, idx) => {
                    caption += `*${idx + 1}.* ${dl.text}\n`;
                });
                caption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                caption += `📲 *${movieSender}*`;

                activeMovieSessions.set(kaif_origin, {
                    stage: 'QUALITIES',
                    movieTitle: movie.title,
                    posterUrl: movie.posterUrl || null,
                    options: movie.links,
                    qualityCaption: caption,
                    sessionId: context?.sessionId,
                    timestamp: Date.now()
                });

                return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
            } catch (err) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Error loading Vegamovies page:* ${err.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // DIRECT CLOUD / LINKSZILLA LINK INPUT
        // ---------------------------------------------------------------------
        if (query.includes('direct-cloud.org') || query.includes('direct-cloud.top') || query.includes('linkszilla.top')) {
            await executeMovieDownload(
                kaif_sock,
                kaif_origin,
                { url: query, text: 'Direct Link' },
                'Movie File',
                null,
                kaif_msg,
                context?.sessionId,
                null
            );
            return;
        }

        // ---------------------------------------------------------------------
        // SSRMOVIES POST LINK INPUT
        // ---------------------------------------------------------------------
        if (/https?:\/\/[^\s/]*ssrmovies[^\s/]*/i.test(query)) {
            let statusMsg;
            try {
                statusMsg = await kaif_sock.sendMessage(kaif_origin, {
                    text: '🔍 *Fetching qualities from SSRmovies page...*'
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const movie = await getMovieDownloadLinks(query);
                if (!movie.links || movie.links.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: '❌ No download links found on this page.'
                    }, { quoted: kaif_msg });
                }

                let caption = `🎬 *${movie.title}*\n\n`;
                caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                movie.links.forEach((dl, idx) => {
                    caption += `*${idx + 1}.* ${dl.text}\n`;
                });
                caption += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                caption += `📲 *${movieSender}*`;

                activeMovieSessions.set(kaif_origin, {
                    stage: 'QUALITIES',
                    movieTitle: movie.title,
                    posterUrl: movie.posterUrl || null,
                    options: movie.links,
                    qualityCaption: caption,
                    sessionId: context?.sessionId,
                    timestamp: Date.now()
                });

                return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
            } catch (err) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Error loading page:* ${err.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // ALL-SITES KEYWORD SEARCH (.movie <name> / .season <name> / .webseries <name>)
        // Searches SSRmovies + Cinevood + Vegamovies + Rogmovies together.
        // Use ".ssr <name>" or ".movie ssr <name>" for SSRmovies only.
        // ---------------------------------------------------------------------
        const ssrPrefixMatch = query.match(/^(?:ssr|ssrmovie|ssrmovies)\s+(.+)$/i);
        if (ssrPrefixMatch) {
            query = ssrPrefixMatch[1].trim();
        }
        if (!ssrPrefixMatch && !isSsrOnlyCmd) {
            const searchMode = isSeriesCmd ? 'series' : 'all';
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: `🔎 *Searching ALL sites (SSRmovies • Cinevood • Vegamovies • Rogmovies) for ${isSeriesCmd ? 'web series' : 'movies'}:* "${query}"...`
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const allResults = await searchAllSites(query, searchMode);
                if (!allResults || allResults.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *Nothing found on any site for:* "${query}"\n\nPlease check spelling or try another keyword.`
                    }, { quoted: kaif_msg });
                }

                const topResults = allResults.slice(0, 10);
                activeMovieSessions.set(kaif_origin, {
                    stage: 'SEARCH',
                    query: query,
                    results: topResults,
                    allResults,
                    timestamp: Date.now()
                });

                let responseText = `🔎 *${isSeriesCmd ? 'WEB SERIES' : 'ALL SITES'} RESULTS FOR:* "${query}"\n\n`;
                topResults.forEach((res, idx) => {
                    responseText += `*${idx + 1}.* [${res.siteTag}] ${res.title}\n`;
                });
                responseText += `\n👇 *REPLY WITH .${cmdLabel} 1, .${cmdLabel} 2, OR JUST 1, 2 TO SELECT!*\n`;
                responseText += `_If a site's links are dead, the bot automatically downloads from another site._\n\n`;
                responseText += `📲 *${movieSender}*`;

                return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
            } catch (error) {
                console.error('[MOVIE-ALL] Search error:', error);
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Search Error:* ${error.message}`
                }, { quoted: kaif_msg });
            }
        }
        let searchStatusMsg;
        try {
            searchStatusMsg = await kaif_sock.sendMessage(kaif_origin, {
                text: `🔎 *Searching SSRmovies for:* "${query}"...`
            }, { quoted: kaif_msg });
        } catch (e) { }

        try {
            const searchResults = await searchSsrmovies(query);
            if (!searchResults || searchResults.length === 0) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *No movies found for:* "${query}"\n\nPlease check spelling or try another keyword.`
                }, { quoted: kaif_msg });
            }

            const topResults = searchResults.slice(0, 8);
            activeMovieSessions.set(kaif_origin, {
                stage: 'SEARCH',
                query: query,
                results: topResults,
                timestamp: Date.now()
            });

            let responseText = `🔎 *SEARCH RESULTS FOR:* "${query}"\n\n`;
            topResults.forEach((res, idx) => {
                responseText += `*${idx + 1}.* ${res.title}\n`;
            });
            responseText += `\n👇 *REPLY WITH .movie 1, .movie 2, OR JUST 1, 2 TO SELECT MOVIE!*\n\n`;
            responseText += `📲 *${movieSender}*`;

            return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
        } catch (error) {
            console.error('[MOVIE] Search error:', error);
            return await kaif_sock.sendMessage(kaif_origin, {
                text: `❌ *Search Error:* ${error.message}`
            }, { quoted: kaif_msg });
        }
    }
};

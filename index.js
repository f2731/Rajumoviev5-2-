const dns = require('dns');
try { dns.setServers(['8.8.8.8', '1.1.1.1']); } catch (e) {}
/**
 * ⚡ KAIF-MD-V6 VIP ⚡
 * Main Entry Point
 * Developed by Kaif (ixxkaif)
 */
require('dotenv').config();

// Backup original console methods
const originalConsoleError = console.error;
const originalConsoleLog = console.log;

// SSE log clients for dashboard live log streaming
const logClients = new Set();
const broadcastLog = (type, text) => {
    if (!logClients.size) return;
    const payload = `data: ${JSON.stringify({ type, text, timestamp: new Date().toISOString() })}\n\n`;
    for (const clientRes of logClients) {
        try {
            clientRes.write(payload);
        } catch (e) {
            logClients.delete(clientRes);
        }
    }
};
global.broadcastLog = broadcastLog;

process.on('uncaughtException', (err) => {
    try {
        const msg = `Uncaught Exception: ${err?.stack || err?.message || String(err)}`;
        broadcastLog('error', msg);
        originalConsoleError.apply(console, ['s,? Uncaught Exception:', err?.stack || err?.message || String(err)]);
    } catch (e) {}
});

process.on('unhandledRejection', (reason, promise) => {
    try {
        const msg = `Unhandled Rejection: ${reason?.stack || reason?.message || String(reason)}`;
        broadcastLog('error', msg);
        originalConsoleError.apply(console, ['s,? Unhandled Rejection:', reason?.stack || reason?.message || String(reason)]);
    } catch (e) {}
});

// Filter out noisy libsignal decryption/Bad MAC console spam
const isNoisyLog = (msg) => {
    if (!msg || typeof msg !== 'string') return false;
    return (
        msg.includes('Bad MAC') ||
        msg.includes('Closing session: SessionEntry') ||
        msg.includes('Failed to decrypt message') ||
        msg.includes('Decrypted message with closed session') ||
        msg.includes('Closing open session in favor of incoming prekey bundle') ||
        msg.includes('registrationId:') ||
        msg.includes('currentRatchet:') ||
        msg.includes('ephemeralKeyPair:') ||
        msg.includes('indexInfo:') ||
        msg.includes('pendingPreKey:')
    );
};

const safeFormatArg = (a) => {
    if (a === null || a === undefined) return String(a);
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message || String(a);
    if (typeof a === 'object') {
        try {
            return JSON.stringify(a);
        } catch (e) {
            return String(a);
        }
    }
    return String(a);
};

const checkArgsNoisy = (args) => {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a === 'string') {
            if (isNoisyLog(a)) return true;
        } else if (a && typeof a === 'object') {
            const s = a.message || (a.constructor && a.constructor.name) || '';
            if (s === 'SessionEntry' || (typeof s === 'string' && isNoisyLog(s))) return true;
        }
    }
    return false;
};

console.error = function (...args) {
    try {
        if (checkArgsNoisy(args)) return;
        if (logClients.size > 0) {
            const msg = args.map(safeFormatArg).join(' ');
            if (isNoisyLog(msg)) return;
            broadcastLog('error', msg);
        }
    } catch (e) {}
    originalConsoleError.apply(console, args);
};

console.log = function (...args) {
    try {
        if (checkArgsNoisy(args)) return;
        if (logClients.size > 0) {
            const msg = args.map(safeFormatArg).join(' ');
            if (isNoisyLog(msg)) return;
            broadcastLog('log', msg);
        }
    } catch (e) {}
    originalConsoleLog.apply(console, args);
};

const {
    DisconnectReason,
    jidNormalizedUser,
    downloadContentFromMessage,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const fs = require('fs');
const path = require('path');

const { kaif_connectSession, kaif_requestPairingCode, kaif_clearSession, kaif_normalizePhone } = require('./kaiflib/session');
const {
    kaif_connectDatabase,
    kaif_getGroupSettings,
    kaif_isDbConnected,
    kaif_getGlobalAutoForward,
    kaif_updateGlobalAutoForward,
    kaif_getBotConfig,
    kaif_updateBotConfig,
    kaif_saveMessage,
    kaif_getMessage,
    kaif_purgeOldMessages
} = require('./kaiflib/database');
const config = require('./kaif');
const qrcode = require('qrcode');

const kaif_app = express();
const kaif_port = process.env.PORT || 3000;

// In-memory store for fast anti-delete tracking
const msgStore = new Map();
global.msgStore = msgStore;

// Dedicated high-capacity store for media messages (documents, videos, images, audio)
const mediaMsgStore = new Map();
global.mediaMsgStore = mediaMsgStore;

// In-memory tracker for the last movie sent per chat (for 100% fail-proof manual forwarding)
const lastMovieSentPerChat = new Map();
global.lastMovieSentPerChat = lastMovieSentPerChat;

// In-memory Group Metadata Cache for 0ms Command Speed
const groupMetadataCache = new Map();

// Global in-memory cache for WhatsApp LID -> Phone JID resolution
const lidToPhoneMap = new Map();

async function resolveLidToPhone(sock, senderJid, originJid, kaif_msg) {
    if (!senderJid) return senderJid;
    if (senderJid.endsWith('@s.whatsapp.net')) return senderJid;

    if (lidToPhoneMap.has(senderJid)) return lidToPhoneMap.get(senderJid);
    const cleanLid = senderJid.split('@')[0];
    if (lidToPhoneMap.has(cleanLid)) return lidToPhoneMap.get(cleanLid);

    // 1. Resolve via group participants if in a group (@g.us)
    if (originJid && originJid.endsWith('@g.us')) {
        try {
            const gMeta = await getCachedGroupMetadata(sock, originJid).catch(() => null);
            if (gMeta && gMeta.participants) {
                for (const p of gMeta.participants) {
                    if (p.lid && p.id) {
                        const normLid = jidNormalizedUser(p.lid);
                        const normId = jidNormalizedUser(p.id);
                        lidToPhoneMap.set(normLid, normId);
                        lidToPhoneMap.set(normLid.split('@')[0], normId);
                    }
                }
                if (lidToPhoneMap.has(senderJid)) return lidToPhoneMap.get(senderJid);
                if (lidToPhoneMap.has(cleanLid)) return lidToPhoneMap.get(cleanLid);
            }
        } catch (e) {}
    }

    // 2. Resolve via Baileys SignalRepository LID Mapping
    try {
        if (sock?.signalRepository?.lidMapping) {
            const mapped = await sock.signalRepository.lidMapping.getPNForLID(senderJid).catch(() => null)
                || await sock.signalRepository.lidMapping.getPNForLID(cleanLid).catch(() => null);
            if (mapped) {
                const norm = jidNormalizedUser(mapped.includes('@') ? mapped : mapped + '@s.whatsapp.net');
                lidToPhoneMap.set(senderJid, norm);
                lidToPhoneMap.set(cleanLid, norm);
                return norm;
            }
        }
    } catch (e) {}

    // 3. Resolve via Baileys AuthState LID Mapping
    try {
        if (sock?.authState?.keys?.get) {
            const res = await sock.authState.keys.get('lid-mapping', [cleanLid, senderJid]).catch(() => null);
            if (res) {
                const val = res[cleanLid] || res[senderJid];
                if (val && typeof val === 'string') {
                    const norm = jidNormalizedUser(val.includes('@') ? val : val + '@s.whatsapp.net');
                    lidToPhoneMap.set(senderJid, norm);
                    lidToPhoneMap.set(cleanLid, norm);
                    return norm;
                }
            }
        }
    } catch (e) {}

    return senderJid;
}

// In-Memory Config Caching for 0ms Response Speed (60s TTL, immediately invalidated on updates)
const botConfigCacheMap = new Map();
const globalAutoForwardCacheMap = new Map();
const botConfigInFlight = new Map();
const globalForwardInFlight = new Map();

async function getCachedBotConfig(sessionId) {
    const cached = botConfigCacheMap.get(sessionId);
    if (cached && (Date.now() - cached.timestamp < 60000)) {
        return cached.data;
    }
    if (botConfigInFlight.has(sessionId)) {
        return botConfigInFlight.get(sessionId);
    }
    const p = (async () => {
        try {
            const data = await kaif_getBotConfig(sessionId);
            if (data) botConfigCacheMap.set(sessionId, { data, timestamp: Date.now() });
            return data;
        } catch (e) {
            return cached ? cached.data : null;
        } finally {
            botConfigInFlight.delete(sessionId);
        }
    })();
    botConfigInFlight.set(sessionId, p);
    return p;
}

async function getCachedGlobalAutoForward(sessionId) {
    const cached = globalAutoForwardCacheMap.get(sessionId);
    if (cached && (Date.now() - cached.timestamp < 60000)) {
        return cached.data;
    }
    if (globalForwardInFlight.has(sessionId)) {
        return globalForwardInFlight.get(sessionId);
    }
    const p = (async () => {
        try {
            const data = await kaif_getGlobalAutoForward(sessionId);
            if (data) globalAutoForwardCacheMap.set(sessionId, { data, timestamp: Date.now() });
            return data;
        } catch (e) {
            return cached ? cached.data : null;
        } finally {
            globalForwardInFlight.delete(sessionId);
        }
    })();
    globalForwardInFlight.set(sessionId, p);
    return p;
}

function invalidateConfigCaches(sessionId) {
    if (!sessionId) {
        botConfigCacheMap.clear();
        globalAutoForwardCacheMap.clear();
        return;
    }
    botConfigCacheMap.delete(sessionId);
    globalAutoForwardCacheMap.delete(sessionId);
    prewarmAutoForwardGroups(sessionId).catch(() => {});
}
global.invalidateConfigCaches = invalidateConfigCaches;

/// -----------------------------------------------------------------------------
// -----------------------------------------------------------------------------
// SEQUENTIAL ANTI-DELETE QUEUE (PREVENTS MIXING OF TEXT & MEDIA)
// -----------------------------------------------------------------------------
const antiDeleteQueue = [];
let isProcessingAntiDeleteQueue = false;

async function processAntiDeleteQueue() {
    if (isProcessingAntiDeleteQueue || antiDeleteQueue.length === 0) return;
    isProcessingAntiDeleteQueue = true;

    while (antiDeleteQueue.length > 0) {
        const task = antiDeleteQueue.shift();
        const { kaif_sock, ownerJid, infoText, mentions, fullMsgData } = task;

        try {
            // 1. Send Header for THIS specific message
            await kaif_sock.sendMessage(ownerJid, {
                text: infoText,
                mentions
            });

            // 2. Relay media immediately for THIS specific message
            if (fullMsgData?.message) {
                const cleanOriginal = unwrapMessage(fullMsgData.message);
                if (cleanOriginal.imageMessage || cleanOriginal.videoMessage || cleanOriginal.audioMessage || cleanOriginal.documentMessage || cleanOriginal.stickerMessage) {
                    const cleanMediaMsg = processAndCleanMessage(fullMsgData.message);
                    await kaif_sock.relayMessage(ownerJid, cleanMediaMsg, {
                        messageId: kaif_sock.generateMessageTag()
                    });
                }
            }

            // 3. Small 350ms delay so WhatsApp app renders each Header + Media together in 1-to-1 order
            await new Promise(resolve => setTimeout(resolve, 350));
        } catch (e) {
            console.error('[ANTIDELETE-QUEUE] Error sending recovery:', e.message);
        }
    }

    isProcessingAntiDeleteQueue = false;
}

function enqueueAntiDelete(item) {
    antiDeleteQueue.push(item);
    processAntiDeleteQueue().catch(err => {
        console.error('[ANTIDELETE-QUEUE] Queue execution error:', err.message);
        isProcessingAntiDeleteQueue = false;
    });
}

// INSTANT PARALLEL AUTO-FORWARD QUEUE & SANITIZED JID DISPATCH
// -----------------------------------------------------------------------------
function sanitizeJid(input) {
    if (!input || typeof input !== 'string') return null;
    let str = input.trim().toLowerCase();
    const keywords = ['global', 'set', 'add', 'del', 'delete', 'remove', 'rem', 'on', 'off', 'clear', 'source_jids', 'target_jids', 'sources', 'targets', 'source', 'target', 'src', 'tgt', 'dest', 'type', 'types', 'status'];
    if (keywords.includes(str)) return null;

    const parts = str.split(/\s+/);
    const lastPart = parts[parts.length - 1];
    if (lastPart.endsWith('@g.us') || lastPart.endsWith('@s.whatsapp.net') || lastPart.endsWith('@newsletter') || lastPart.endsWith('@lid')) {
        return lastPart;
    }

    const digits = str.replace(/\D/g, '');
    if (!digits) return null;
    if (digits.startsWith('03') && digits.length === 11) {
        return '92' + digits.slice(1) + '@s.whatsapp.net';
    }
    if (digits.length >= 15) return `${digits}@g.us`;
    if (digits.length >= 7) return `${digits}@s.whatsapp.net`;
    return null;
}

/**
 * Robust JID and Phone Matcher for Explicit Sources
 * Matches exact JIDs, newsletter IDs, group IDs, and participant phone numbers
 */
function isJidMatch(sourceItem, originJid, senderJid, realPhoneJid, remoteJid) {
    if (!sourceItem) return false;
    const cleanSource = sourceItem.trim().toLowerCase();
    const cleanOrigin = (originJid || '').trim().toLowerCase();
    const cleanRemote = (remoteJid || '').trim().toLowerCase();
    const cleanSender = (senderJid || '').trim().toLowerCase();
    const cleanPhone = (realPhoneJid || '').trim().toLowerCase();

    // 1. Direct exact string match against origin, remote, sender, or phone
    if (cleanSource === cleanOrigin || cleanSource === cleanRemote || cleanSource === cleanSender || cleanSource === cleanPhone) {
        return true;
    }

    // 2. Extract digits for numerical matching
    const sourceDigits = cleanSource.replace(/\D/g, '');
    if (!sourceDigits) return false;

    const sourceDomain = cleanSource.includes('@') ? cleanSource.split('@')[1] : null;

    // Check origin digits
    const originDigits = cleanOrigin.replace(/\D/g, '');
    if (originDigits && sourceDigits === originDigits) {
        const originDomain = cleanOrigin.includes('@') ? cleanOrigin.split('@')[1] : null;
        if (!sourceDomain || !originDomain || sourceDomain === originDomain) {
            return true;
        }
    }

    // Check remote digits
    const remoteDigits = cleanRemote.replace(/\D/g, '');
    if (remoteDigits && sourceDigits === remoteDigits) {
        const remoteDomain = cleanRemote.includes('@') ? cleanRemote.split('@')[1] : null;
        if (!sourceDomain || !remoteDomain || sourceDomain === remoteDomain) {
            return true;
        }
    }

    // Check sender or phone digits (for private chats or individual senders)
    const senderDigits = cleanSender.replace(/\D/g, '');
    const phoneDigits = cleanPhone.replace(/\D/g, '');
    if ((senderDigits && sourceDigits === senderDigits) || (phoneDigits && sourceDigits === phoneDigits)) {
        return true;
    }

    return false;
}

const processedAutoForwardMsgSet = new Set();
const MAX_PROCESSED_AF_IDS = 5000;
// Strict per-target FIFO queues: targets run in parallel, while posts to the SAME target never race or reorder!
const autoForwardTargetQueues = new Map();
const autoForwardTargetLastSentAt = new Map();
const groupMetadataInFlight = new Map();
const protectedAutoForwardGroupJids = new Set();

function rememberProcessedAutoForwardId(msgId) {
    if (!msgId) return;
    if (processedAutoForwardMsgSet.has(msgId)) {
        processedAutoForwardMsgSet.delete(msgId);
    }
    processedAutoForwardMsgSet.add(msgId);
    while (processedAutoForwardMsgSet.size > MAX_PROCESSED_AF_IDS) {
        const oldest = processedAutoForwardMsgSet.values().next().value;
        processedAutoForwardMsgSet.delete(oldest);
    }
}

function withPromiseTimeout(promise, ms, label = 'Operation') {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        })
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

async function waitForLiveSocket(sessionId, fallbackSock = null, maxWaitMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        const s = sessionId ? sessions.get(sessionId) : null;
        if (s && s.isConnected && s.sock) {
            const ws = s.sock.ws;
            const wsOpen = ws ? (ws.isOpen !== undefined ? ws.isOpen : ws.socket?.readyState === 1) : true;
            if (wsOpen) return s.sock;
        }
        if (!sessionId && fallbackSock) return fallbackSock;
        await new Promise(r => setTimeout(r, 250));
    }
    return (sessionId && sessions.get(sessionId)?.sock) || fallbackSock;
}

async function streamMediaToBuffer(mediaMsg, mediaType) {
    const stream = await withPromiseTimeout(
        downloadContentFromMessage(mediaMsg, mediaType),
        45000,
        `Media download (${mediaType})`
    );
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function deliverViaSendMessageFallback(sock, targetJid, rawRelayMsg) {
    const inner = rawRelayMsg?.documentWithCaptionMessage?.message || rawRelayMsg;
    if (!inner) throw new Error('Empty fallback payload');

    if (typeof inner.conversation === 'string') {
        return sock.sendMessage(targetJid, { text: inner.conversation });
    }
    if (inner.extendedTextMessage) {
        return sock.sendMessage(targetJid, { text: inner.extendedTextMessage.text || '' });
    }
    if (inner.imageMessage) {
        const buf = await streamMediaToBuffer(inner.imageMessage, 'image');
        return sock.sendMessage(targetJid, {
            image: buf,
            caption: inner.imageMessage.caption || undefined,
            mimetype: inner.imageMessage.mimetype || 'image/jpeg'
        });
    }
    if (inner.videoMessage || inner.ptvMessage) {
        const vm = inner.videoMessage || inner.ptvMessage;
        const buf = await streamMediaToBuffer(vm, 'video');
        return sock.sendMessage(targetJid, {
            video: buf,
            caption: vm.caption || undefined,
            gifPlayback: !!vm.gifPlayback,
            ptv: !!inner.ptvMessage,
            mimetype: vm.mimetype || 'video/mp4'
        });
    }
    if (inner.audioMessage) {
        const buf = await streamMediaToBuffer(inner.audioMessage, 'audio');
        return sock.sendMessage(targetJid, {
            audio: buf,
            ptt: !!inner.audioMessage.ptt,
            mimetype: inner.audioMessage.mimetype || 'audio/ogg; codecs=opus'
        });
    }
    if (inner.stickerMessage) {
        const buf = await streamMediaToBuffer(inner.stickerMessage, 'sticker');
        return sock.sendMessage(targetJid, { sticker: buf });
    }
    if (inner.documentMessage) {
        const dm = inner.documentMessage;
        const buf = await streamMediaToBuffer(dm, 'document');
        return sock.sendMessage(targetJid, {
            document: buf,
            fileName: dm.fileName || dm.title || 'file',
            mimetype: dm.mimetype || 'application/octet-stream',
            caption: dm.caption || undefined
        });
    }
    throw new Error('Unsupported message type for sendMessage fallback');
}

async function relaySingleTargetGuaranteed(sessionId, fallbackSock, cleanTarget, cleanOrigin, relayMsg, msgId) {
    const isOriginNewsletter = cleanOrigin.endsWith('@newsletter');
    const isTargetNewsletter = cleanTarget.endsWith('@newsletter');
    const inner = relayMsg?.documentWithCaptionMessage?.message || relayMsg;
    const hasMedia = !!(inner?.imageMessage || inner?.videoMessage || inner?.ptvMessage || inner?.audioMessage || inner?.documentMessage || inner?.stickerMessage);
    const needsCrossChannelReupload = hasMedia && (isOriginNewsletter !== isTargetNewsletter);

    // Micro-pace rapid bursts to the exact same target (35ms floor) so WhatsApp never drops back-to-back stanzas
    const lastSent = autoForwardTargetLastSentAt.get(cleanTarget) || 0;
    const elapsed = Date.now() - lastSent;
    if (elapsed < 35) {
        await new Promise(r => setTimeout(r, 35 - elapsed));
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        const liveSock = await waitForLiveSocket(sessionId, fallbackSock, 15000);
        if (!liveSock) {
            lastErr = new Error('No active WhatsApp socket available');
        } else {
            try {
                // Ensure target group metadata is warm in RAM before relayMessage so encryption takes 0ms network wait
                if (cleanTarget.endsWith('@g.us') && !groupMetadataCache.has(cleanTarget)) {
                    await getCachedGroupMetadata(liveSock, cleanTarget).catch(() => {});
                }

                if (needsCrossChannelReupload) {
                    await withPromiseTimeout(
                        deliverViaSendMessageFallback(liveSock, cleanTarget, relayMsg),
                        60000,
                        'Cross-channel media send'
                    );
                } else {
                    const relayMsgId = liveSock.generateMessageTag();
                    msgStore.set(relayMsgId, {
                        key: { remoteJid: cleanTarget, fromMe: true, id: relayMsgId },
                        message: relayMsg,
                        _receivedAt: Date.now()
                    });
                    if (msgStore.size > 2500) {
                        msgStore.delete(msgStore.keys().next().value);
                    }
                    await withPromiseTimeout(
                        liveSock.relayMessage(cleanTarget, relayMsg, {
                            messageId: relayMsgId
                        }),
                        20000,
                        'relayMessage'
                    );
                }
                autoForwardTargetLastSentAt.set(cleanTarget, Date.now());
                console.log(`⚡ [FAST-FORWARD] Relayed msg ${msgId || ''}${attempt > 1 ? ` (attempt #${attempt})` : ''} from ${cleanOrigin} to ${cleanTarget}`);
                return true;
            } catch (err) {
                lastErr = err;
                // Refresh cached group metadata if participant list changed or SenderKey stanza failed
                if (cleanTarget.endsWith('@g.us') && attempt === 1) {
                    groupMetadataCache.delete(cleanTarget);
                }
            }
        }
        if (attempt < 3) {
            await new Promise(r => setTimeout(r, attempt === 1 ? 250 : 900));
        }
    }

    // Final rescue attempt via standard sendMessage re-upload if raw protobuf relay was rejected
    if (!needsCrossChannelReupload) {
        try {
            const liveSock = await waitForLiveSocket(sessionId, fallbackSock, 10000);
            if (liveSock) {
                await withPromiseTimeout(
                    deliverViaSendMessageFallback(liveSock, cleanTarget, relayMsg),
                    60000,
                    'Fallback sendMessage'
                );
                autoForwardTargetLastSentAt.set(cleanTarget, Date.now());
                console.log(`⚡ [FAST-FORWARD-FALLBACK] Delivered msg ${msgId || ''} to ${cleanTarget} via sendMessage`);
                return true;
            }
        } catch (fbErr) {
            lastErr = fbErr;
        }
    }

    console.error(`[FAST-FORWARD] Failed to deliver msg ${msgId || ''} to ${cleanTarget}:`, lastErr?.message || 'Unknown error');
    return false;
}

/**
 * ⚡ Zero-Lag, Strict In-Order Per-Target Auto-Forward Queue
 * Guarantees:
 *  - 0ms dispatch start
 *  - Parallel delivery across different target groups
 *  - Strict 1->2->3 FIFO order within each target group (no scrambled/irregular posts, no SenderKey race drops)
 *  - Survives brief socket reconnects by dynamically resolving the live socket
 */
function enqueueAutoForward(task) {
    const { sessionId, kaif_sock, targetJids, relayMsg, kaif_origin, msgId } = task || {};
    if ((!kaif_sock && !sessionId) || !Array.isArray(targetJids) || !targetJids.length || !relayMsg) return;

    const cleanOrigin = (kaif_origin || '').trim().toLowerCase();
    const oDigits = cleanOrigin.replace(/\D/g, '');

    const validTargets = [...new Set(
        targetJids
            .map(t => sanitizeJid(t))
            .filter(target => {
                if (!target) return false;
                if (target === cleanOrigin) return false;
                const tDigits = target.replace(/\D/g, '');
                if (tDigits && oDigits && tDigits === oDigits && !target.endsWith('@g.us') && !target.endsWith('@newsletter')) {
                    return false;
                }
                return true;
            })
    )];

    if (!validTargets.length) return;

    for (const cleanTarget of validTargets) {
        // Isolate payload per target so concurrent targets never mutate shared fields
        const targetPayload = validTargets.length > 1 ? fastCloneMessage(relayMsg) : relayMsg;
        const prevChain = autoForwardTargetQueues.get(cleanTarget) || Promise.resolve();
        const nextChain = prevChain
            .catch(() => {})
            .then(() => relaySingleTargetGuaranteed(sessionId, kaif_sock, cleanTarget, cleanOrigin, targetPayload, msgId))
            .finally(() => {
                if (autoForwardTargetQueues.get(cleanTarget) === nextChain) {
                    autoForwardTargetQueues.delete(cleanTarget);
                }
            });
        autoForwardTargetQueues.set(cleanTarget, nextChain);
    }
}

async function getCachedGroupMetadata(sock, jid) {
    if (!jid || !jid.endsWith('@g.us')) return undefined;
    const cached = groupMetadataCache.get(jid);
    const ttlMs = protectedAutoForwardGroupJids.has(jid) ? (30 * 60 * 1000) : (15 * 60 * 1000);
    if (cached && (Date.now() - cached.timestamp < ttlMs)) {
        return cached.data;
    }
    if (!sock || typeof sock.groupMetadata !== 'function') {
        return cached?.data;
    }
    if (groupMetadataInFlight.has(jid)) {
        return groupMetadataInFlight.get(jid);
    }
    const fetchPromise = (async () => {
        try {
            const data = await withPromiseTimeout(sock.groupMetadata(jid), 10000, `groupMetadata(${jid})`);
            if (data) {
                if (groupMetadataCache.size >= 500 && !groupMetadataCache.has(jid)) {
                    for (const oldKey of groupMetadataCache.keys()) {
                        if (!protectedAutoForwardGroupJids.has(oldKey)) {
                            groupMetadataCache.delete(oldKey);
                            break;
                        }
                    }
                }
                groupMetadataCache.set(jid, { data, timestamp: Date.now() });
            }
            return data;
        } catch (e) {
            if (cached?.data) return cached.data;
            throw e;
        } finally {
            groupMetadataInFlight.delete(jid);
        }
    })();
    groupMetadataInFlight.set(jid, fetchPromise);
    return fetchPromise;
}

async function prewarmAutoForwardGroups(sessionId) {
    try {
        const sid = sessionId || config.sessionId || 'Kaif-Md-V6';
        const session = sessions.get(sid);
        const globalCfg = await getCachedGlobalAutoForward(sid);
        protectedAutoForwardGroupJids.clear();
        const jids = [
            ...(globalCfg?.sourceJids || []),
            ...(globalCfg?.targetJids || []),
            ...(globalCfg?.movieForwardTargets || [])
        ].map(j => sanitizeJid(j)).filter(j => j && j.endsWith('@g.us'));
        for (const gJid of jids) {
            protectedAutoForwardGroupJids.add(gJid);
        }
        if (session?.isConnected && session?.sock && jids.length > 0) {
            await Promise.allSettled(jids.map(gJid => getCachedGroupMetadata(session.sock, gJid)));
        }
    } catch (e) {}
}

// Strip Signal SenderKey / protocol transport fields and extract clean user-visible forwardable payload
const FORWARDABLE_CONTENT_KEYS = [
    'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'ptvMessage',
    'audioMessage', 'documentMessage', 'stickerMessage', 'locationMessage', 'liveLocationMessage',
    'contactMessage', 'contactsArrayMessage', 'pollCreationMessage', 'pollCreationMessageV2',
    'pollCreationMessageV3', 'groupInviteMessage', 'eventMessage', 'buttonsMessage',
    'listMessage', 'templateMessage', 'interactiveMessage'
];

function buildCleanForwardPayload(rawMessage) {
    if (!rawMessage) return null;
    let msg = fastCloneMessage(rawMessage);
    while (msg) {
        if (msg.ephemeralMessage?.message) { msg = msg.ephemeralMessage.message; continue; }
        if (msg.viewOnceMessage?.message) { msg = msg.viewOnceMessage.message; continue; }
        if (msg.viewOnceMessageV2?.message) { msg = msg.viewOnceMessageV2.message; continue; }
        if (msg.viewOnceMessageV2Extension?.message) { msg = msg.viewOnceMessageV2Extension.message; continue; }
        if (msg.documentWithCaptionMessage?.message) { msg = msg.documentWithCaptionMessage.message; continue; }
        if (msg.editedMessage?.message?.protocolMessage?.editedMessage) { msg = msg.editedMessage.message.protocolMessage.editedMessage; continue; }
        if (msg.editedMessage?.message) { msg = msg.editedMessage.message; continue; }
        if (msg.groupMentionedMessage?.message) { msg = msg.groupMentionedMessage.message; continue; }
        if (msg.associatedChildMessage?.message) { msg = msg.associatedChildMessage.message; continue; }
        if (msg.lottieStickerMessage?.message) { msg = msg.lottieStickerMessage.message; continue; }
        break;
    }
    if (!msg || typeof msg !== 'object') return null;

    // Never forward protocol revokes, reactions, poll votes, or group SenderKey distribution stanzas!
    // Leaving senderKeyDistributionMessage from Source Group A attached corrupts decryption in Target Group B!
    if (msg.protocolMessage || msg.reactionMessage || msg.encReactionMessage || msg.pollUpdateMessage || msg.keepInChatMessage || msg.pinInChatMessage || msg.encEventResponseMessage) {
        const hasRealContent = FORWARDABLE_CONTENT_KEYS.some(k => msg[k] !== undefined && msg[k] !== null);
        if (!hasRealContent) return null;
    }

    delete msg.senderKeyDistributionMessage;
    delete msg.fastRatchetKeySenderKeyDistributionMessage;
    delete msg.protocolMessage;
    delete msg.reactionMessage;
    delete msg.encReactionMessage;
    delete msg.pollUpdateMessage;
    delete msg.keepInChatMessage;
    delete msg.pinInChatMessage;
    delete msg.encEventResponseMessage;

    const isPoll = !!(msg.pollCreationMessage || msg.pollCreationMessageV2 || msg.pollCreationMessageV3);
    if (!isPoll) {
        delete msg.messageContextInfo;
    } else if (msg.messageContextInfo) {
        msg.messageContextInfo = msg.messageContextInfo.messageSecret
            ? { messageSecret: msg.messageContextInfo.messageSecret }
            : undefined;
    }

    // Remove viewOnce locks on inner media so forwarded media opens normally
    if (msg.imageMessage?.viewOnce) delete msg.imageMessage.viewOnce;
    if (msg.videoMessage?.viewOnce) delete msg.videoMessage.viewOnce;
    if (msg.audioMessage?.viewOnce) delete msg.audioMessage.viewOnce;

    const hasForwardableContent = FORWARDABLE_CONTENT_KEYS.some(k => msg[k] !== undefined && msg[k] !== null);
    return hasForwardableContent ? msg : null;
}

function isRegisteredBotCommandText(textStr) {
    const trimmed = String(textStr || '').trim();
    if (!trimmed.startsWith('.')) return false;
    const m = trimmed.match(/^\.([a-zA-Z0-9_-]+)(?:\s|$)/);
    if (!m) return false;
    return kaif_plugins.has(m[1].toLowerCase());
}

// Helper to prune in-memory message store entries older than 6 hours
function unwrapMessage(msg) {
    if (!msg) return {};
    let m = msg;
    while (m) {
        if (m.ephemeralMessage?.message) { m = m.ephemeralMessage.message; continue; }
        if (m.viewOnceMessage?.message) { m = m.viewOnceMessage.message; continue; }
        if (m.viewOnceMessageV2?.message) { m = m.viewOnceMessageV2.message; continue; }
        if (m.viewOnceMessageV2Extension?.message) { m = m.viewOnceMessageV2Extension.message; continue; }
        if (m.documentWithCaptionMessage?.message) { m = m.documentWithCaptionMessage.message; continue; }
        if (m.editedMessage?.message) { m = m.editedMessage.message; continue; }
        if (m.deviceSentMessage?.message) { m = m.deviceSentMessage.message; continue; }
        break;
    }
    return m;
}

function parseNumberList(input, fallback = []) {
    if (!input) return fallback;
    if (Array.isArray(input)) return input.map(s => String(s).trim()).filter(Boolean);
    if (typeof input === 'string') return input.split(',').map(s => s.trim()).filter(Boolean);
    return [String(input)];
}

function normalizePhoneNumber(num) {
    if (!num) return '';
    let cleaned = String(num).replace(/\D/g, '');
    if (!cleaned) return '';
    if (cleaned.startsWith('03') && cleaned.length === 11) {
        cleaned = '92' + cleaned.slice(1);
    } else if (cleaned.startsWith('0') && cleaned.length === 11) {
        cleaned = '92' + cleaned.slice(1);
    } else if (cleaned.length === 10 && cleaned.startsWith('3')) {
        cleaned = '92' + cleaned;
    }
    return cleaned;
}

function formatPhoneToJid(num) {
    if (!num) return null;
    if (typeof num === 'string' && num.endsWith('@s.whatsapp.net')) {
        const userPart = num.split('@')[0];
        const norm = normalizePhoneNumber(userPart);
        return norm ? `${norm}@s.whatsapp.net` : num;
    }
    const clean = normalizePhoneNumber(num);
    return clean ? `${clean}@s.whatsapp.net` : null;
}

function pruneInMemoryStore() {
    const now = Date.now();
    const fifteenMinsAgo = now - (15 * 60 * 1000);
    let prunedCount = 0;
    for (const [id, msgObj] of msgStore.entries()) {
        const timestamp = msgObj._receivedAt || (msgObj.messageTimestamp ? msgObj.messageTimestamp * 1000 : 0);
        if (timestamp && timestamp < fifteenMinsAgo) {
            msgStore.delete(id);
            prunedCount++;
        }
    }
    // Prune mediaMsgStore (> 15 mins old or cap at 500 to prevent night-time heap bloat)
    let prunedMediaCount = 0;
    for (const [id, msgObj] of mediaMsgStore.entries()) {
        const timestamp = msgObj._receivedAt || (msgObj.messageTimestamp ? msgObj.messageTimestamp * 1000 : 0);
        if (!timestamp || timestamp < fifteenMinsAgo) {
            mediaMsgStore.delete(id);
            prunedMediaCount++;
        }
    }
    while (mediaMsgStore.size > 500) {
        const firstKey = mediaMsgStore.keys().next().value;
        mediaMsgStore.delete(firstKey);
        prunedMediaCount++;
    }
    // Prune lastMovieSentPerChat (> 30 mins old)
    const thirtyMinsAgo = now - (30 * 60 * 1000);
    for (const [chatId, entry] of lastMovieSentPerChat.entries()) {
        if (!entry?.timestamp || entry.timestamp < thirtyMinsAgo) {
            lastMovieSentPerChat.delete(chatId);
        }
    }
    // Prune stale group metadata cache (> 20 mins, keeping active AutoForward groups warm)
    const twentyMinsAgo = now - (20 * 60 * 1000);
    for (const [jid, entry] of groupMetadataCache.entries()) {
        if (!protectedAutoForwardGroupJids.has(jid) && entry.timestamp && entry.timestamp < twentyMinsAgo) {
            groupMetadataCache.delete(jid);
        }
    }
    // FIFO trim processed auto-forward msg set (NEVER .clear() all at once or reconnect catchups can re-fire/skip)
    while (processedAutoForwardMsgSet.size > MAX_PROCESSED_AF_IDS) {
        const oldest = processedAutoForwardMsgSet.values().next().value;
        processedAutoForwardMsgSet.delete(oldest);
    }
    // FIFO trim LID mapping cache if grown
    while (lidToPhoneMap.size > 1000) {
        const oldestLid = lidToPhoneMap.keys().next().value;
        lidToPhoneMap.delete(oldestLid);
    }
    if (prunedCount > 0 || prunedMediaCount > 0) {
        console.log(`🧹 RAM Pruner: Removed ${prunedCount} msgs + ${prunedMediaCount} media (>15m old). msgStore=${msgStore.size}, mediaStore=${mediaMsgStore.size}`);
    }
    if (global.gc && (process.memoryUsage().heapUsed / 1024 / 1024) > 240) {
        try { global.gc(); } catch (e) {}
    }
}

function checkMemoryHealth() {
    try {
        const mem = process.memoryUsage();
        const rssMB = Math.round(mem.rss / 1024 / 1024);
        const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);

        // Heroku 512MB RAM warning thresholds (360MB RSS or 260MB Heap)
        if (rssMB > 360 || heapUsedMB > 260) {
            console.warn(`⚠️ [MEM-WATCHDOG] High RAM detected (RSS: ${rssMB}MB, Heap: ${heapUsedMB}MB). Triggering proactive cleanup...`);
            msgStore.clear();
            mediaMsgStore.clear();
            lastMovieSentPerChat.clear();
            for (const key of groupMetadataCache.keys()) {
                if (!protectedAutoForwardGroupJids.has(key)) groupMetadataCache.delete(key);
            }
            while (processedAutoForwardMsgSet.size > 1500) {
                processedAutoForwardMsgSet.delete(processedAutoForwardMsgSet.values().next().value);
            }
            cleanTempFiles(true);
            if (global.gc) {
                try { global.gc(); } catch (e) {}
            }
            const postMem = process.memoryUsage();
            console.log(`✅ [MEM-WATCHDOG] Proactive cleanup complete (RSS: ${Math.round(postMem.rss / 1024 / 1024)}MB, Heap: ${Math.round(postMem.heapUsed / 1024 / 1024)}MB).`);
        }
    } catch (e) {
        console.error('[MEM-WATCHDOG] Error:', e.message);
    }
}

// -----------------------------------------------------------------------------
// PLUGIN LOADER
// -----------------------------------------------------------------------------
const kaif_plugins = new Map();

function kaif_loadPlugins() {
    const pluginDir = path.join(__dirname, 'kaifplugins');
    if (!fs.existsSync(pluginDir)) return;

    const files = fs.readdirSync(pluginDir).filter(f => f.endsWith('.js'));
    
    for (const file of files) {
        try {
            const relPath = './kaifplugins/' + file;
            delete require.cache[require.resolve(relPath)];
            const plugin = require(relPath);
            if (plugin && plugin.name) {
                const name = plugin.name.toLowerCase();
                kaif_plugins.set(name, plugin);
                const aliases = plugin.aliases || plugin.alias;
                if (aliases && Array.isArray(aliases)) {
                    aliases.forEach(a => kaif_plugins.set(a.toLowerCase(), plugin));
                }
            }
        } catch (e) {
            console.error(`Failed to load plugin ${file}:`, e.message);
        }
    }
    console.log(`✅ Loaded ${kaif_plugins.size} core commands.`);
}

// -----------------------------------------------------------------------------
// TEXT REPLACEMENT & CLEANING CONFIG
// -----------------------------------------------------------------------------
const { processAndCleanMessage, cleanTempFiles, fastCloneMessage, replaceText } = require('./kaiflib/cleaner');

// -----------------------------------------------------------------------------
// SESSION STATE
// -----------------------------------------------------------------------------
const sessions = new Map();

// Middleware & Disable ETag caching for real-time APIs
kaif_app.set('etag', false);
kaif_app.use(express.json());
kaif_app.use(express.static(path.join(__dirname, 'public')));

// Keep-Alive Route
kaif_app.get('/ping', (req, res) => res.status(200).send('pong'));

// Dashboard APIs
// SSE Real-Time Logs Stream
kaif_app.get('/api/logs', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) res.flushHeaders();

    logClients.add(res);
    res.write(`data: ${JSON.stringify({ type: 'info', text: 'Connected to live log stream', timestamp: new Date().toISOString() })}\n\n`);

    // Heroku H15 prevention: Keep connection alive every 20 seconds
    const heartbeat = setInterval(() => {
        try {
            res.write(': keepalive\n\n');
        } catch (e) {}
    }, 20000);

    req.on('close', () => {
        clearInterval(heartbeat);
        logClients.delete(res);
    });
});

kaif_app.get('/api/status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const sessionId = config.sessionId || 'Kaif-Md-V6';
    const session = sessions.get(sessionId);
    const globalCfg = (await getCachedGlobalAutoForward(sessionId)) || {};
    const botCfg = (await getCachedBotConfig(sessionId)) || {};
    const mem = process.memoryUsage();
    const memRssMb = Math.round(mem.rss / 1024 / 1024);

    const userObj = session?.sock?.user ? {
        id: session.sock.user.id || '',
        name: session.sock.user.name || session.sock.user.notify || 'KAIF-MD-V6 VIP Bot',
        phone: (session.sock.user.id || '').split('@')[0].split(':')[0]
    } : null;

    res.json({
        sessionId: config.sessionId,
        connected: session?.isConnected || false,
        user: userObj,
        qr: session?.qr || null,
        pairingCode: session?.pairingCode || null,
        dbConnected: kaif_isDbConnected(),
        uptime: Math.floor(process.uptime()),
        memoryRss: `${memRssMb} MB`,
        antiDelete: botCfg ? botCfg.antiDelete === true : false,
        autoStatusSeen: botCfg ? botCfg.autoStatusSeen === true : false,
        autoStatusReact: botCfg ? botCfg.autoStatusReact === true : false,
        workMode: (botCfg?.workMode || config.workMode || 'public').toLowerCase(),
        autoForward: {
            enabled: !!globalCfg?.enabled,
            sourcesCount: (globalCfg?.sourceJids || []).length,
            targetsCount: (globalCfg?.targetJids || []).length,
            tcPatternsCount: (globalCfg?.replaceRules || globalCfg?.oldTextRegex || []).length,
            oldPatterns: globalCfg?.oldTextRegex || [],
            newText: globalCfg?.newText || '',
            replaceRules: globalCfg?.replaceRules || [],
            applyTextChanger: globalCfg ? globalCfg.applyTextChanger !== false : true,
            routingMode: globalCfg?.routingMode || 'broadcast',
            movieSenderName: globalCfg?.movieSenderName || '',
            movieForwardEnabled: globalCfg ? !!globalCfg.movieForwardEnabled : false,
            movieForwardTargetsCount: (globalCfg?.movieForwardTargets || []).length
        }
    });
});

kaif_app.post('/api/clean-text', (req, res) => {
    try {
        const { text, caption, fileName, rules, oldPatterns, newText } = req.body;
        const activeRules = (rules && rules.length) ? rules : oldPatterns;

        // Support structured caption & document filename cleaning
        if (fileName !== undefined || caption !== undefined) {
            const cleanedCaption = caption !== undefined ? replaceText(caption || '', activeRules, newText) : '';
            const cleanedFileName = fileName !== undefined ? replaceText(fileName || '', activeRules, newText) : '';
            return res.json({
                success: true,
                originalCaption: caption || '',
                cleanedCaption,
                originalFileName: fileName || '',
                cleanedFileName,
                cleaned: cleanedCaption || cleanedFileName
            });
        }

        const cleaned = replaceText(text || '', activeRules, newText);
        res.json({ success: true, original: text, cleaned });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

async function waitForPairingSocketReady(sessionId, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const session = sessions.get(sessionId);
        if (session && session.sock) {
            if (session.isConnected || session.sock.authState?.creds?.registered) {
                return session;
            }
            if (session.isReadyForPairing || session.sock.ws?.isOpen) {
                return session;
            }
        }
        await new Promise(r => setTimeout(r, 150));
    }
    return sessions.get(sessionId) || null;
}

kaif_app.post('/api/pairing-code', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'Kaif-Md-V6';
        const session = await waitForPairingSocketReady(sessionId, 8000);

        if (!session || !session.sock) {
            return res.status(400).json({ success: false, error: 'Session not ready yet. Please wait a second and try again.' });
        }

        const rawNumber = req.body?.phoneNumber || req.body?.number || req.query?.number || req.query?.phoneNumber;
        const targetNumber = kaif_normalizePhone(rawNumber);
        const code = await kaif_requestPairingCode(session.sock, targetNumber);

        const cleanCode = String(code || '').replace(/[^A-Z0-9]/g, '');
        session.pairingCode = code;
        broadcastLog('status_update', 'PAIRING_CODE_READY');

        res.json({
            success: true,
            pairingCode: code,
            rawCode: cleanCode,
            phoneNumber: targetNumber,
            code
        });
    } catch (e) {
        console.error('POST /api/pairing-code Error:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

// Alias endpoints for /api/pair (GET & POST)
kaif_app.all('/api/pair', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'Kaif-Md-V6';
        const session = await waitForPairingSocketReady(sessionId, 8000);

        if (!session || !session.sock) {
            return res.status(400).json({ success: false, error: 'Session not ready yet. Please wait a second and try again.' });
        }

        const rawNumber = req.body?.phoneNumber || req.body?.number || req.query?.number || req.query?.phoneNumber;
        const targetNumber = kaif_normalizePhone(rawNumber);
        const code = await kaif_requestPairingCode(session.sock, targetNumber);

        const cleanCode = String(code || '').replace(/[^A-Z0-9]/g, '');
        session.pairingCode = code;
        broadcastLog('status_update', 'PAIRING_CODE_READY');

        res.json({
            success: true,
            pairingCode: code,
            rawCode: cleanCode,
            phoneNumber: targetNumber,
            code
        });
    } catch (e) {
        console.error('All /api/pair Error:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

kaif_app.get('/api/config', async (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    try {
        const sessionId = config.sessionId || 'Kaif-Md-V6';
        const botCfg = await getCachedBotConfig(sessionId);
        const globalCfg = await getCachedGlobalAutoForward(sessionId);
        res.json({
            workMode: (botCfg?.workMode || config.workMode || 'public').toLowerCase(),
            antiDelete: botCfg ? botCfg.antiDelete === true : false,
            autoStatusSeen: botCfg ? botCfg.autoStatusSeen === true : false,
            autoStatusReact: botCfg ? botCfg.autoStatusReact === true : false,
            autoForwardEnabled: globalCfg ? globalCfg.enabled !== false : false,
            sourceJids: globalCfg?.sourceJids || [],
            targetJids: globalCfg?.targetJids || [],
            oldTextRegex: globalCfg?.oldTextRegex || [],
            newText: globalCfg?.newText || "",
            replaceRules: globalCfg?.replaceRules || [],
            applyTextChanger: globalCfg ? globalCfg.applyTextChanger !== false : true,
            routingMode: globalCfg?.routingMode || 'broadcast',
            movieSenderName: globalCfg?.movieSenderName || '',
            movieForwardEnabled: globalCfg ? !!globalCfg.movieForwardEnabled : false,
            movieForwardSources: globalCfg?.movieForwardSources || [],
            movieForwardTargets: globalCfg?.movieForwardTargets || [],
            movieForwardPic: globalCfg ? globalCfg.movieForwardPic !== false : true,
            movieForwardDoc: globalCfg ? globalCfg.movieForwardDoc !== false : true,
            movieForwardTrailer: globalCfg ? globalCfg.movieForwardTrailer !== false : true,
            forwardPicture: globalCfg ? globalCfg.forwardPicture !== false : true,
            forwardVideo: globalCfg ? globalCfg.forwardVideo !== false : true,
            forwardAudio: globalCfg ? globalCfg.forwardAudio !== false : true,
            forwardDocument: globalCfg ? globalCfg.forwardDocument !== false : true,
            forwardSticker: globalCfg ? globalCfg.forwardSticker !== false : true,
            forwardText: globalCfg ? globalCfg.forwardText !== false : true
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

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

kaif_app.post('/api/config', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'Kaif-Md-V6';
        const {
            antiDelete,
            autoStatusSeen,
            autoStatusReact,
            workMode,
            autoForwardEnabled,
            sourceJids,
            targetJids,
            oldTextRegex,
            newText,
            replaceRules,
            forwardPicture,
            forwardVideo,
            forwardAudio,
            forwardDocument,
            forwardSticker,
            forwardText,
            applyTextChanger,
            routingMode,
            movieSenderName,
            movieForwardEnabled,
            movieForwardSources,
            movieForwardTargets,
            movieForwardPic,
            movieForwardDoc,
            movieForwardTrailer
        } = req.body;

        const botConfigUpdate = {
            antiDelete: antiDelete === true,
            autoStatusSeen: autoStatusSeen === true,
            autoStatusReact: autoStatusReact === true
        };
        if (workMode !== undefined) {
            const cleanMode = (String(workMode).toLowerCase() === 'private') ? 'private' : 'public';
            botConfigUpdate.workMode = cleanMode;
            config.workMode = cleanMode;
        }

        await kaif_updateBotConfig(sessionId, botConfigUpdate);

        const updateObj = {
            enabled: autoForwardEnabled ?? false,
            sourceJids: Array.isArray(sourceJids) ? sourceJids : (sourceJids || '').split(',').map(s => s.trim()).filter(Boolean),
            targetJids: Array.isArray(targetJids) ? targetJids : (targetJids || '').split(',').map(t => t.trim()).filter(Boolean),
            oldTextRegex: Array.isArray(oldTextRegex) ? oldTextRegex : (oldTextRegex || '').split(',').map(r => r.trim()).filter(Boolean),
            newText: newText || "",
            forwardPicture: forwardPicture ?? true,
            forwardVideo: forwardVideo ?? true,
            forwardAudio: forwardAudio ?? true,
            forwardDocument: forwardDocument ?? true,
            forwardSticker: forwardSticker ?? true,
            forwardText: forwardText ?? true,
            applyTextChanger: applyTextChanger ?? true,
            routingMode: routingMode || 'broadcast'
        };

        if (movieSenderName !== undefined) {
            updateObj.movieSenderName = movieSenderName;
            process.env.MOVIE_SENDER_NAME = movieSenderName;
        }

        if (movieForwardEnabled !== undefined) {
            updateObj.movieForwardEnabled = !!movieForwardEnabled;
        }

        if (movieForwardSources !== undefined) {
            const rawSources = Array.isArray(movieForwardSources)
                ? movieForwardSources
                : (movieForwardSources || '').split(/,|\n/).map(s => s.trim()).filter(Boolean);
            updateObj.movieForwardSources = rawSources.map(t => normalizeTargetJid(t) || t).filter(Boolean);
        }

        if (movieForwardTargets !== undefined) {
            const rawTargets = Array.isArray(movieForwardTargets)
                ? movieForwardTargets
                : (movieForwardTargets || '').split(/,|\n/).map(s => s.trim()).filter(Boolean);
            updateObj.movieForwardTargets = rawTargets.map(t => normalizeTargetJid(t) || t).filter(Boolean);
        }

        if (movieForwardPic !== undefined) {
            updateObj.movieForwardPic = !!movieForwardPic;
        }

        if (movieForwardDoc !== undefined) {
            updateObj.movieForwardDoc = !!movieForwardDoc;
        }

        if (movieForwardTrailer !== undefined) {
            updateObj.movieForwardTrailer = !!movieForwardTrailer;
        }

        if (replaceRules !== undefined) {
            updateObj.replaceRules = replaceRules;
        }

        await kaif_updateGlobalAutoForward(sessionId, updateObj);

        invalidateConfigCaches(sessionId);
        res.json({ success: true, message: 'Settings saved successfully!' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

kaif_app.post('/api/clean', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'Kaif-Md-V6';
        const result = cleanTempFiles(true);
        pruneInMemoryStore();
        const purgedCount = await kaif_purgeOldMessages(sessionId, 6);

        res.json({
            success: true,
            message: `Refreshed! Cleaned ${result.cleanedCount} temp files and purged ${purgedCount} messages older than 6 hours from database!`
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

kaif_app.post('/api/reset-session', async (req, res) => {
    try {
        const result = await resetAndStartNewSession();
        const sessionId = typeof result === 'string' ? result : result.sessionId;
        const session = sessions.get(sessionId);
        res.json({
            success: true,
            sessionId,
            qr: session?.qr || null,
            pairingCode: session?.pairingCode || null,
            message: `Session reset successfully! New session: ${sessionId}. Please scan the new QR code.`
        });
    } catch (e) {
        console.error('Reset Session error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// -----------------------------------------------------------------------------
// SESSION MANAGEMENT
// -----------------------------------------------------------------------------
const session401Tracker = new Map();
const pendingReconnectTimers = new Map();
const sessionGeneration = new Map();
const activeSessionStartPromises = new Map();

function clearPendingReconnect(sessionId) {
    const timer = pendingReconnectTimers.get(sessionId);
    if (timer) {
        clearTimeout(timer);
        pendingReconnectTimers.delete(sessionId);
    }
}

function scheduleReconnect(sessionId, delayMs, opts = {}) {
    clearPendingReconnect(sessionId);
    const timer = setTimeout(() => {
        pendingReconnectTimers.delete(sessionId);
        startSession(sessionId, opts).catch(err => {
            console.error(`❌ [${sessionId}] Scheduled reconnect failed:`, err.message);
        });
    }, delayMs);
    pendingReconnectTimers.set(sessionId, timer);
}

async function teardownSocket(existing, opts = {}) {
    if (!existing) return;
    if (!opts.skipFlush && typeof existing.flushAuth === 'function') {
        try { await existing.flushAuth(); } catch (e) {}
    }
    if (existing.cleanupAuth) {
        try { await existing.cleanupAuth({ skipFlush: !!opts.skipFlush }); } catch (e) {}
    }
    if (existing.sock) {
        try {
            existing.sock.ev.removeAllListeners();
            if (existing.sock.ws) {
                existing.sock.ws.removeAllListeners();
                existing.sock.ws.close();
            }
            existing.sock.end(undefined);
        } catch (e) {}
    }
}

async function startSession(sessionId, connectOptions = {}) {
    clearPendingReconnect(sessionId);

    // Coalesce concurrent startSession calls unless forceRestart is requested
    if (!connectOptions.force && activeSessionStartPromises.has(sessionId)) {
        return activeSessionStartPromises.get(sessionId);
    }

    const startTask = (async () => {
        if (sessions.has(sessionId)) {
            const existing = sessions.get(sessionId);
            if (!connectOptions.force && existing.isConnected && existing.sock && existing.sock.ws?.isOpen) {
                return;
            }
            await teardownSocket(existing, { skipFlush: !!connectOptions.skipCredsRead });
            sessions.delete(sessionId);
        }

        const currentGen = (sessionGeneration.get(sessionId) || 0) + 1;
        sessionGeneration.set(sessionId, currentGen);

        console.log(`📡 Starting session: ${sessionId} (gen #${currentGen})`);
        const sessionState = {
            sock: null,
            cleanupAuth: null,
            flushAuth: null,
            isConnected: false,
            qr: null,
            pairingCode: null,
            isReadyForPairing: false,
            heartbeatFailCount: 0,
            lastInboundAt: Date.now(),
            connectedAt: 0,
            _hasAttempted401Recovery: false
        };
        sessions.set(sessionId, sessionState);

        let connectResult;
        try {
            connectResult = await kaif_connectSession(false, sessionId, {
                ...connectOptions,
                // Critical for Baileys Signal retry receipts when group members rotate sender-keys!
                getMessage: async (key) => {
                    try {
                        if (!key?.id) return undefined;
                        const mem = msgStore.get(key.id);
                        if (mem?.message) return mem.message;
                        const dbMsg = await kaif_getMessage(sessionId, key.id);
                        return dbMsg?.fullMsgData?.message || undefined;
                    } catch (e) {
                        return undefined;
                    }
                },
                cachedGroupMetadata: async (jid) => {
                    try {
                        const liveSock = sessions.get(sessionId)?.sock;
                        return await getCachedGroupMetadata(liveSock, jid);
                    } catch (e) {
                        return undefined;
                    }
                }
            });
        } catch (connInitErr) {
            console.error(`⚠️ [${sessionId}] Session initialization deferred (${connInitErr.message}). Retrying in 3000ms...`);
            if (sessionGeneration.get(sessionId) === currentGen) {
                scheduleReconnect(sessionId, 3000, { fastConnect: true });
            }
            return;
        }

        const { kaif_sock, saveCreds, cleanupAuth, flushAuth } = connectResult;

        // If a newer start/reset superseded this one while awaiting connectSession, abort cleanly
        if (sessionGeneration.get(sessionId) !== currentGen) {
            await teardownSocket({ sock: kaif_sock, cleanupAuth, flushAuth });
            return;
        }

        sessionState.sock = kaif_sock;
        sessionState.cleanupAuth = cleanupAuth;
        sessionState.flushAuth = flushAuth;

        // Track real inbound WebSocket frames so silent/zombie connections are detected accurately
        try {
            if (kaif_sock.ws && typeof kaif_sock.ws.on === 'function') {
                kaif_sock.ws.on('message', () => {
                    sessionState.lastInboundAt = Date.now();
                });
            }
        } catch (e) {}

        // Keep groupMetadataCache synchronized in real time so Auto-Forward never stalls on groupMetadata network queries
        kaif_sock.ev.on('groups.update', (updates) => {
            if (!Array.isArray(updates)) return;
            for (const u of updates) {
                if (u?.id && groupMetadataCache.has(u.id)) {
                    const prev = groupMetadataCache.get(u.id);
                    groupMetadataCache.set(u.id, {
                        data: { ...(prev?.data || {}), ...u },
                        timestamp: Date.now()
                    });
                }
            }
        });

        kaif_sock.ev.on('group-participants.update', ({ id, participants, action }) => {
            if (!id || !groupMetadataCache.has(id)) return;
            // Refresh group metadata asynchronously on membership change so SenderKey fanout has exact member list
            getCachedGroupMetadata(kaif_sock, id).catch(() => {});
            groupMetadataCache.delete(id);
            setTimeout(() => {
                if (sessionGeneration.get(sessionId) === currentGen && sessionState.isConnected) {
                    getCachedGroupMetadata(kaif_sock, id).catch(() => {});
                }
            }, 300);
        });

        console.log(`📡 [${sessionId}] Socket created, listening for events...`);

        kaif_sock.ev.on('connection.update', async (update) => {
            if (sessionGeneration.get(sessionId) !== currentGen) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                sessionState.isReadyForPairing = true;
                try {
                    sessionState.qr = await qrcode.toDataURL(qr);
                    console.log(`📸 New QR Code generated for [${sessionId}]`);
                    broadcastLog('status_update', 'QR_READY');
                } catch (e) {
                    console.error('Failed to generate QR:', e.message);
                }

                // Auto-request pairing code if PAIRING_NUMBER is configured in environment
                if (config.pairingNumber && !sessionState.pairingCode && !sessionState.hasAutoRequestedPair) {
                    sessionState.hasAutoRequestedPair = true;
                    setTimeout(async () => {
                        if (sessionGeneration.get(sessionId) !== currentGen) return;
                        try {
                            if (!sessionState.isConnected && !kaif_sock.authState?.creds?.registered && !sessionState.pairingCode) {
                                const normalized = kaif_normalizePhone(config.pairingNumber);
                                console.log(`⏳ [Baileys] Auto-requesting pairing code for configured number: +${normalized}...`);
                                const code = await kaif_requestPairingCode(kaif_sock, normalized);
                                sessionState.pairingCode = code;
                                broadcastLog('status_update', 'PAIRING_CODE_READY');
                                console.log(`\n======================================================`);
                                console.log(`⚡ YOUR WHATSAPP PAIRING CODE FOR +${normalized}: ${code}`);
                                console.log(`📱 1. Open WhatsApp on your phone (+${normalized})`);
                                console.log(`📱 2. Settings > Linked Devices > Link a Device`);
                                console.log(`📱 3. Tap "Link with phone number instead"`);
                                console.log(`📱 4. Enter the code above: ${code}`);
                                console.log(`======================================================\n`);
                            }
                        } catch (err) {
                            console.error('Auto pairing code error:', err.message);
                        }
                    }, 300);
                }
            }

            if (connection === 'close') {
                sessionState.isConnected = false;
                sessionState.qr = null;
                sessionState.pairingCode = null;
                sessionState.isReadyForPairing = false;
                const statusCode = (lastDisconnect?.error instanceof Boom) ?
                    lastDisconnect.error.output.statusCode : (lastDisconnect?.error?.code || 500);

                console.log(`📡 Session ${sessionId}: Connection closed (status: ${statusCode})`);

                // Always flush pending Signal keys / creds before reconnecting so keys never drift!
                if (typeof flushAuth === 'function') {
                    try { await flushAuth(); } catch (e) {}
                }

                // Code 515: Registration restart required during companion device linking
                if (statusCode === 515 || statusCode === DisconnectReason.restartRequired) {
                    console.log(`🔄 [${sessionId}] Registration restart (Code 515) - companion device linked, finalizing auth state...`);
                    try {
                        if (saveCreds) await saveCreds();
                        if (typeof flushAuth === 'function') await flushAuth();
                    } catch (e) {}
                    scheduleReconnect(sessionId, 800, { fastConnect: true });
                    return;
                }

                // Code 440: connectionReplaced (usually Heroku old+new dyno overlap during deploy/restart!)
                // Back off 6.5-9.5s with jitter so old and new dynos NEVER fight in a 1.5s kick-loop that corrupts Signal keys!
                if (statusCode === 440 || statusCode === DisconnectReason.connectionReplaced) {
                    session401Tracker.delete(sessionId);
                    const jitterDelay = 6500 + Math.floor(Math.random() * 3000);
                    console.warn(`⚠️ [${sessionId}] Connection replaced by another instance (Code 440). Backing off ${jitterDelay}ms to avoid dyno overlap conflict...`);
                    scheduleReconnect(sessionId, jitterDelay, { fastConnect: true });
                    return;
                }

                // Code 401: Logged out — require 3 confirmed consecutive 401s while DB is healthy before wiping session
                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    if (!kaif_isDbConnected()) {
                        console.warn(`⚠️ [${sessionId}] Received 401 while MongoDB is disconnected — waiting 3000ms instead of clearing session.`);
                        scheduleReconnect(sessionId, 3000, { fastConnect: true });
                        return;
                    }
                    const currentAttempts = (session401Tracker.get(sessionId) || 0) + 1;
                    session401Tracker.set(sessionId, currentAttempts);
                    console.warn(`⚠️ [${sessionId}] WhatsApp loggedOut (Status 401) - attempt #${currentAttempts}/3`);

                    if (currentAttempts >= 3) {
                        console.log(`🗑️ [${sessionId}] Confirmed explicit logout by WhatsApp (3x 401). Clearing credentials and generating fresh QR / Pairing Code...`);
                        session401Tracker.delete(sessionId);
                        try {
                            await kaif_clearSession(sessionId);
                        } catch (e) {}
                        scheduleReconnect(sessionId, 800, { skipCredsRead: true, fastConnect: true });
                        return;
                    }

                    const retry401Delay = currentAttempts * 2500;
                    console.log(`🔄 [${sessionId}] Verifying 401 status in ${retry401Delay}ms (protecting paired session)...`);
                    scheduleReconnect(sessionId, retry401Delay, { fastConnect: true });
                    return;
                }

                // All other disconnections: network drop, ping timeout (408), connection closed (428), badSession (500), 503
                session401Tracker.delete(sessionId);
                const reconnectDelay = (statusCode === 500 || statusCode === 503 || statusCode === 405) ? 2500 : 1200;
                console.log(`🔄 [${sessionId}] Auto-reconnecting in ${reconnectDelay}ms...`);
                scheduleReconnect(sessionId, reconnectDelay, { fastConnect: true });
            } else if (connection === 'open') {
                sessionState.isConnected = true;
                sessionState.connectedAt = Date.now();
                sessionState.lastInboundAt = Date.now();
                sessionState.qr = null;
                sessionState.pairingCode = null;
                sessionState.heartbeatFailCount = 0;
                session401Tracker.delete(sessionId);
                broadcastLog('status_update', 'CONNECTED');
                console.log(`✅ ${sessionId}: Connected to WhatsApp`);

                // Background post-connect maintenance: set unavailable presence, replenish Signal pre-keys, and prewarm AutoForward groups!
                (async () => {
                    try {
                        await kaif_sock.sendPresenceUpdate('unavailable');
                    } catch (e) {}
                    try {
                        if (typeof kaif_sock.uploadPreKeysToServerIfRequired === 'function') {
                            await kaif_sock.uploadPreKeysToServerIfRequired();
                        }
                    } catch (e) {}
                    await prewarmAutoForwardGroups(sessionId);
                })();
            }
        });

        kaif_sock.ev.on('creds.update', async () => {
            if (sessionGeneration.get(sessionId) !== currentGen) return;
            try {
                await saveCreds();
            } catch (saveErr) {
                console.error(`⚠️ [${sessionId}] Error saving credentials:`, saveErr.message);
            }
        });

        // -------------------------------------------------------------------------
        // BATCH MESSAGE HANDLER (Optimized 0ms response speed & Non-Blocking)
        // -------------------------------------------------------------------------
        // Precompute owner lists once per session instead of on every incoming message
        const superOwnerList = parseNumberList(
            config.superOwners,
            ['923298634113', '923453684061', '923466859436']
        );
        const ownerList = parseNumberList(
            config.ownerNumber,
            ['923453684061']
        );
        const combinedOwners = [...new Set([...superOwnerList, ...ownerList])];
        const superCores = superOwnerList
            .map(n => normalizePhoneNumber(n).slice(-9))
            .filter(c => c.length >= 7);
        const allOwnerCores = combinedOwners
            .map(n => normalizePhoneNumber(n).slice(-9))
            .filter(c => c.length >= 7);

        kaif_sock.ev.on('messages.upsert', async kaif_m => {
            if (sessionGeneration.get(sessionId) !== currentGen) return;
            sessionState.lastInboundAt = Date.now();
            if (!kaif_m.messages || !Array.isArray(kaif_m.messages)) return;
            const isLiveNotify = kaif_m.type === 'notify';
            const nowSec = Math.floor(Date.now() / 1000);
            const [botCfg, globalAfCfg] = await Promise.all([
                getCachedBotConfig(sessionId),
                getCachedGlobalAutoForward(sessionId)
            ]);
            const afEnabled = !!(globalAfCfg?.enabled && globalAfCfg.targetJids?.length > 0 && globalAfCfg.sourceJids?.length > 0);

            for (const kaif_msg of kaif_m.messages) {
                if (!kaif_msg) continue;

                // If Signal decryption produced a CIPHERTEXT stub (msg.message is null), Baileys automatically retries via getMessage;
                // ensure pre-keys are healthy in background so the sender's retry succeeds immediately.
                if (!kaif_msg.message) {
                    if (kaif_msg.messageStubType && typeof kaif_sock.uploadPreKeysToServerIfRequired === 'function') {
                        kaif_sock.uploadPreKeysToServerIfRequired().catch(() => {});
                    }
                    continue;
                }

                const rawOrigin = kaif_msg.message?.deviceSentMessage?.destinationJid || kaif_msg.key.remoteJid;
                if (!rawOrigin) continue;
                const kaif_origin = jidNormalizedUser(rawOrigin);

                // 0. FAST-PATH STATUS BROADCAST (Never store in msgStore/MongoDB/AutoForward!)
                if (kaif_origin === 'status@broadcast') {
                    if (isLiveNotify && (botCfg?.autoStatusSeen === true || botCfg?.autoStatusReact === true)) {
                        (async () => {
                            try {
                                if (botCfg.autoStatusSeen === true) {
                                    await kaif_sock.readMessages([kaif_msg.key]);
                                }
                                if (botCfg.autoStatusReact === true && kaif_msg.key?.participant) {
                                    await kaif_sock.sendMessage('status@broadcast', {
                                        react: { text: '❤️', key: kaif_msg.key }
                                    }, { statusJidList: [kaif_msg.key.participant] });
                                }
                            } catch (e) {}
                        })();
                    }
                    continue;
                }

                const msgTs = Number(kaif_msg.messageTimestamp?.low ?? kaif_msg.messageTimestamp ?? 0);
                const msgAgeSec = msgTs > 0 ? Math.max(0, nowSec - msgTs) : 0;

                const botJid = kaif_sock.user?.id ? jidNormalizedUser(kaif_sock.user.id) : '';
                const kaif_sender = kaif_msg.key.fromMe
                    ? botJid
                    : jidNormalizedUser(kaif_msg.key.participant || rawOrigin);

                const realMsg = unwrapMessage(kaif_msg.message);

                const kaif_text = realMsg.conversation ||
                    realMsg.extendedTextMessage?.text ||
                    realMsg.imageMessage?.caption ||
                    realMsg.videoMessage?.caption ||
                    realMsg.documentMessage?.caption || "";

                // ⚡ 0.1 ZERO-LAG PRIORITY AUTO-FORWARD FAST-PATH (Runs BEFORE any slow LID/DB/AntiDelete lookups!)
                // Allows up to 15-minute (900s) offline/reconnect catchup so posts sent during dyno restarts are NEVER left behind!
                if (afEnabled && (isLiveNotify || msgAgeSec <= 900)) {
                    try {
                        const msgId = kaif_msg.key?.id;
                        if (!msgId || !processedAutoForwardMsgSet.has(msgId)) {
                            // Fast synchronous 0ms match on group/channel/direct JID first
                            let matchedSourceIdx = globalAfCfg.sourceJids.findIndex(s =>
                                isJidMatch(s, kaif_origin, kaif_sender, '', kaif_msg.key?.remoteJid)
                            );
                            // Only do LID->phone lookup here if a source is a personal phone number and sender is @lid
                            if (matchedSourceIdx === -1 && kaif_sender.endsWith('@lid')) {
                                const hasPhoneSource = globalAfCfg.sourceJids.some(s => !String(s).includes('@g.us') && !String(s).includes('@newsletter'));
                                if (hasPhoneSource) {
                                    const resolvedForAf = await resolveLidToPhone(kaif_sock, kaif_sender, kaif_origin, kaif_msg);
                                    matchedSourceIdx = globalAfCfg.sourceJids.findIndex(s =>
                                        isJidMatch(s, kaif_origin, kaif_sender, resolvedForAf, kaif_msg.key?.remoteJid)
                                    );
                                }
                            }

                            if (matchedSourceIdx !== -1 && !isRegisteredBotCommandText(kaif_text)) {
                                let relayMsg = buildCleanForwardPayload(kaif_msg.message);
                                if (relayMsg) {
                                    let shouldForward = true;
                                    if (relayMsg.imageMessage && globalAfCfg.forwardPicture === false) shouldForward = false;
                                    else if ((relayMsg.videoMessage || relayMsg.ptvMessage) && globalAfCfg.forwardVideo === false) shouldForward = false;
                                    else if (relayMsg.audioMessage && globalAfCfg.forwardAudio === false) shouldForward = false;
                                    else if (relayMsg.documentMessage && globalAfCfg.forwardDocument === false) shouldForward = false;
                                    else if (relayMsg.stickerMessage && globalAfCfg.forwardSticker === false) shouldForward = false;
                                    else if ((relayMsg.conversation !== undefined || relayMsg.extendedTextMessage) && globalAfCfg.forwardText === false) shouldForward = false;

                                    if (shouldForward) {
                                        const validTargets = (globalAfCfg.targetJids || []).map(t => sanitizeJid(t)).filter(Boolean);
                                        if (validTargets.length > 0) {
                                            rememberProcessedAutoForwardId(msgId);
                                            let targetList = [...new Set(validTargets)];
                                            if (globalAfCfg.routingMode === 'oneToOne') {
                                                targetList = validTargets[matchedSourceIdx]
                                                    ? [validTargets[matchedSourceIdx]]
                                                    : [validTargets[0]];
                                            }

                                            if (globalAfCfg.applyTextChanger !== false) {
                                                relayMsg = processAndCleanMessage(
                                                    relayMsg,
                                                    (globalAfCfg?.replaceRules && globalAfCfg.replaceRules.length) ? globalAfCfg.replaceRules : (globalAfCfg?.oldTextRegex || null),
                                                    globalAfCfg?.newText !== undefined ? globalAfCfg.newText : null
                                                );
                                                // Re-strip any outer transport keys just in case
                                                delete relayMsg.senderKeyDistributionMessage;
                                            }

                                            if (globalAfCfg.autoForwardTimestamp) {
                                                const timeStr = '\n\n_[' + new Date().toLocaleTimeString() + ']_';
                                                if (typeof relayMsg.conversation === 'string') relayMsg.conversation += timeStr;
                                                else if (relayMsg.extendedTextMessage?.text) relayMsg.extendedTextMessage.text += timeStr;
                                                else if (relayMsg.imageMessage) relayMsg.imageMessage.caption = (relayMsg.imageMessage.caption || '') + timeStr;
                                                else if (relayMsg.videoMessage) relayMsg.videoMessage.caption = (relayMsg.videoMessage.caption || '') + timeStr;
                                                else if (relayMsg.documentMessage) relayMsg.documentMessage.caption = (relayMsg.documentMessage.caption || '') + timeStr;
                                            }

                                            // Normalize bare conversation to extendedTextMessage so @newsletter channels & all clients render 100% of text posts!
                                            if (typeof relayMsg.conversation === 'string' && Object.keys(relayMsg).length === 1) {
                                                relayMsg = {
                                                    extendedTextMessage: {
                                                        text: relayMsg.conversation
                                                    }
                                                };
                                            }

                                            if (relayMsg.documentMessage && relayMsg.documentMessage.caption) {
                                                relayMsg = {
                                                    documentWithCaptionMessage: {
                                                        message: {
                                                            documentMessage: relayMsg.documentMessage
                                                        }
                                                    }
                                                };
                                            }

                                            enqueueAutoForward({
                                                sessionId,
                                                kaif_sock,
                                                targetJids: targetList,
                                                relayMsg,
                                                kaif_origin,
                                                msgId
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    } catch (afErr) {
                        console.error('[GLOBAL-AUTO-FORWARD] Fast-path error:', afErr.message);
                    }
                }

                // Skip stale history sync bursts (> 2 mins old) for commands / anti-delete
                if (!isLiveNotify && msgAgeSec > 120) {
                    continue;
                }

                // 👑 1. SUPER OWNER & SENDER IDENTIFICATION
                // Avoid slow groupMetadata network lookups when sender is not invoking a command and already known
                let realPhoneJid = kaif_sender;
                if (kaif_sender.endsWith('@lid')) {
                    const cachedPhone = lidToPhoneMap.get(kaif_sender) || lidToPhoneMap.get(kaif_sender.split('@')[0]);
                    if (cachedPhone) {
                        realPhoneJid = cachedPhone;
                    } else if (kaif_text.trim().startsWith('.') || /^\d+$/.test(kaif_text.trim())) {
                        realPhoneJid = await resolveLidToPhone(kaif_sock, kaif_sender, kaif_origin, kaif_msg);
                    } else {
                        // Resolve asynchronously in background so message loop never blocks!
                        resolveLidToPhone(kaif_sock, kaif_sender, kaif_origin, kaif_msg).catch(() => {});
                    }
                }

                const rawSenderData = [
                    kaif_origin,
                    kaif_sender,
                    realPhoneJid,
                    kaif_msg.key?.participant,
                    kaif_msg.key?.participantAlt,
                    kaif_msg.key?.remoteJidAlt,
                    kaif_msg.pushName
                ].filter(Boolean).join(' ');

                const normalizedSender = normalizePhoneNumber(realPhoneJid || kaif_sender || '');

                const rawSenderWithNormalized = rawSenderData + ' ' + normalizedSender;
                const isSuperOwner = superCores.some(core => rawSenderWithNormalized.includes(core));
                const isOwnerMessage = allOwnerCores.some(core => rawSenderData.includes(core));

                // Diagnostic Logger
                if (!kaif_msg.key.fromMe) {
                    console.log(`[MSG-TRACE] origin:${kaif_origin} sender:${kaif_sender} realPhone:${realPhoneJid} isSuper:${isSuperOwner}`);
                }

                // Save message in bounded RAM store & only persist to MongoDB when AntiDelete is enabled
                if (kaif_msg.key?.id) {
                    kaif_msg._receivedAt = Date.now();
                    msgStore.set(kaif_msg.key.id, kaif_msg);
                    if (msgStore.size > 2000) {
                        const firstKey = msgStore.keys().next().value;
                        msgStore.delete(firstKey);
                    }

                    // If message contains media (document, video, image, audio), store in bounded mediaMsgStore
                    if (realMsg?.documentMessage || realMsg?.videoMessage || realMsg?.imageMessage || realMsg?.audioMessage) {
                        mediaMsgStore.set(kaif_msg.key.id, kaif_msg);
                        if (mediaMsgStore.size > 500) {
                            const firstMKey = mediaMsgStore.keys().next().value;
                            mediaMsgStore.delete(firstMKey);
                        }
                    }

                    // Only persist to MongoDB if AntiDelete is enabled and not a newsletter broadcast
                    if (botCfg?.antiDelete === true && !kaif_origin.endsWith('@newsletter')) {
                        kaif_saveMessage(sessionId, {
                            msgId: kaif_msg.key.id,
                            remoteJid: kaif_origin,
                            sender: kaif_sender,
                            body: kaif_text,
                            fullMsgData: kaif_msg
                        }).catch(() => {});
                    }
                }

            // 0.5 ADVANCED ANTI-DELETE DETECTION & RECOVERY (SEQUENTIAL PRIVATE DM PAIRING)
            const protocolMsg = kaif_msg.message?.protocolMessage || realMsg?.protocolMessage;
            if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 1)) {
                const keyToRevoke = protocolMsg.key;
                if (keyToRevoke?.id && !kaif_msg.key?.fromMe) {
                    try {
                        const botCfg = await getCachedBotConfig(sessionId);
                        const isAntiDeleteActive = botCfg ? botCfg.antiDelete === true : false;

                        if (isAntiDeleteActive) {
                            let deletedMsg = msgStore.get(keyToRevoke.id);
                            let body = null;
                            let fullMsgData = null;

                            if (deletedMsg) {
                                fullMsgData = deletedMsg;
                                const innerReal = unwrapMessage(deletedMsg.message);
                                body = innerReal?.conversation ||
                                    innerReal?.extendedTextMessage?.text ||
                                    innerReal?.imageMessage?.caption ||
                                    innerReal?.videoMessage?.caption ||
                                    innerReal?.documentMessage?.caption || null;
                            } else {
                                const dbMsg = await kaif_getMessage(sessionId, keyToRevoke.id);
                                if (dbMsg) {
                                    fullMsgData = dbMsg.fullMsgData || null;
                                    body = dbMsg.body || null;
                                }
                            }

                            if (fullMsgData) {
                                const chatJid = kaif_origin;
                                const originalSender = fullMsgData.key?.participant || fullMsgData.key?.remoteJid || kaif_sender;
                                const deleterJid = kaif_msg.key?.participant || kaif_msg.key?.remoteJid || kaif_sender;

                                const originalPhone = (originalSender || '').replace(/\D/g, '');
                                const deleterPhone = (deleterJid || '').replace(/\D/g, '');

                                const originalNumStr = originalPhone ? `@${originalPhone}` : 'Unknown';
                                const deleterNumStr = deleterPhone ? `@${deleterPhone}` : 'Unknown';

                                const isGroup = chatJid.endsWith('@g.us');
                                let groupName = chatJid;
                                if (isGroup) {
                                    try {
                                        const meta = await getCachedGroupMetadata(kaif_sock, chatJid);
                                        groupName = meta?.subject || chatJid;
                                    } catch (e) {
                                        groupName = chatJid;
                                    }
                                }

                                console.log(`🗑️ [ANTIDELETE] Deleted message recovered from ${chatJid} by ${deleterJid}`);

                                let infoText = `🗑️ *DELETED MESSAGE RECOVERED*\n\n` +
                                    `👤 *Original Sender:* ${originalNumStr}\n`;

                                if (isGroup && deleterJid !== originalSender) {
                                    infoText += `🗑️ *Deleted By:* ${deleterNumStr}\n`;
                                }

                                infoText += `⏰ *Time:* ${new Date().toLocaleString()}\n`;
                                if (isGroup) {
                                    infoText += `📍 *Group:* ${groupName}\n`;
                                }

                                if (body) {
                                    infoText += `\n📝 *Message Content:* ${body}`;
                                } else {
                                    infoText += `\n📁 *Media / Attachment Below:*`;
                                }

                                const mentions = [];
                                if (originalPhone) mentions.push(originalSender);
                                if (isGroup && deleterJid !== originalSender && deleterPhone) mentions.push(deleterJid);

                                const botSelf = jidNormalizedUser(kaif_sock.user?.id || '');
                                const ownerJid = botSelf || (botCfg?.ownerJid || (botCfg?.ownerNumber ? botCfg.ownerNumber.replace(/\D/g, '') + '@s.whatsapp.net' : null));

                                if (ownerJid) {
                                    enqueueAntiDelete({
                                        kaif_sock,
                                        ownerJid,
                                        infoText,
                                        mentions,
                                        fullMsgData
                                    });
                                }
                            }
                        }
                    } catch (e) {
                        console.error('[ANTIDELETE] Recovery Error:', e.message);
                    }
                }
            }

            // (Global Auto-Forward already dispatched at 0ms priority fast-path above)

            // 2. AUTO VIEW ONCE (RECOVER / ANTI-VV)
            try {
                const rawMsg = kaif_msg.message;
                let viewOnceContent = null;

                if (rawMsg?.viewOnceMessageV2) {
                    viewOnceContent = rawMsg.viewOnceMessageV2.message;
                } else if (rawMsg?.viewOnceMessage) {
                    viewOnceContent = rawMsg.viewOnceMessage.message;
                } else if (rawMsg?.viewOnceMessageV2Extension) {
                    viewOnceContent = rawMsg.viewOnceMessageV2Extension.message;
                } else {
                    if (rawMsg?.imageMessage?.viewOnce) viewOnceContent = { imageMessage: rawMsg.imageMessage };
                    else if (rawMsg?.videoMessage?.viewOnce) viewOnceContent = { videoMessage: rawMsg.videoMessage };
                    else if (rawMsg?.audioMessage?.viewOnce) viewOnceContent = { audioMessage: rawMsg.audioMessage };
                }

                if (viewOnceContent && !kaif_msg.key?.fromMe) {
                    const botConfig = botCfg || await getCachedBotConfig(sessionId);
                    const autoVVEnabled = botConfig ? (botConfig.autoViewOnce !== false && botConfig.antiViewOnce !== false) : true;

                    if (autoVVEnabled) {
                        // Run ViewOnce download/recovery asynchronously so it doesn't stall other messages
                        (async () => {
                            try {
                                console.log('🔓 [AUTO-VV] ViewOnce Message Detected! Recovering...');
                                const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

                                const actualMsg = viewOnceContent.imageMessage ||
                                    viewOnceContent.videoMessage ||
                                    viewOnceContent.audioMessage;

                                if (actualMsg) {
                                    let type = '';
                                    if (viewOnceContent.imageMessage) type = 'image';
                                    else if (viewOnceContent.videoMessage) type = 'video';
                                    else if (viewOnceContent.audioMessage) type = 'audio';

                                    if (type) {
                                        const stream = await downloadContentFromMessage(actualMsg, type);
                                        let buffer = Buffer.from([]);
                                        for await (const chunk of stream) {
                                            buffer = Buffer.concat([buffer, chunk]);
                                        }

                                        if (buffer.length > 0) {
                                            const destination = botJid || (botConfig?.ownerJid || (botConfig?.ownerNumber ? botConfig.ownerNumber.replace(/\D/g, '') + '@s.whatsapp.net' : null));
                                            if (destination) {
                                                await kaif_sock.sendMessage(destination, {
                                                    [type]: buffer,
                                                    caption: '🔓 *ViewOnce Recovered*\nfrom @' + (kaif_sender ? kaif_sender.split('@')[0] : '') + '',
                                                    contextInfo: { mentionedJid: kaif_sender ? [kaif_sender] : [] }
                                                }, { quoted: kaif_msg });
                                                console.log('✅ [AUTO-VV] ViewOnce recovered and sent to self/owner.');
                                            }
                                            buffer = null;
                                        }
                                    }
                                }
                            } catch (vvErr) {
                                console.error('[AUTO-VV] Recovery Error:', vvErr.message);
                            }
                        })();
                    }
                }
            } catch (vvErr) {
                console.error('[AUTO-VV] Recovery Error:', vvErr.message);
            }

            // 2.5 AUTO READ MESSAGES (Only if explicitly enabled - never by default)
            if (botCfg?.autoRead === true && !kaif_msg.key?.fromMe) {
                kaif_sock.readMessages([kaif_msg.key]).catch(() => {});
            }

            // 3. COMMAND HANDLER
            const prefix = '.'; 
            let kaif_cmd_input = '';
            let kaif_args = [];
            const trimmedText = kaif_text.trim();

            if (trimmedText.startsWith(prefix)) {
                const kaif_parts = trimmedText.slice(prefix.length).trim().split(/\s+/);
                kaif_cmd_input = kaif_parts[0].toLowerCase();
                kaif_args = kaif_parts.slice(1);
            } else if (/^\d+$/.test(trimmedText)) {
                // Interactive session numeric selection (pick the most recently active session among cine/rog/vega/movie)
                const candidates = [
                    { cmd: 'cine', plugin: kaif_plugins.get('cine') },
                    { cmd: 'rog', plugin: kaif_plugins.get('rog') },
                    { cmd: 'vega', plugin: kaif_plugins.get('vega') },
                    { cmd: 'movie', plugin: kaif_plugins.get('movie') }
                ];
                let bestCmd = '';
                let bestTs = -1;
                for (const { cmd, plugin } of candidates) {
                    if (plugin && typeof plugin.hasActiveSession === 'function' && plugin.hasActiveSession(kaif_origin)) {
                        const ts = typeof plugin.getSessionTimestamp === 'function' ? plugin.getSessionTimestamp(kaif_origin) : 1;
                        if (ts > bestTs) {
                            bestTs = ts;
                            bestCmd = cmd;
                        }
                    }
                }
                if (bestCmd) {
                    kaif_cmd_input = bestCmd;
                    kaif_args = [trimmedText];
                }
            }

            if (kaif_cmd_input && kaif_plugins.has(kaif_cmd_input)) {
                const plugin = kaif_plugins.get(kaif_cmd_input);
                // Dispatch commands concurrently so a slow .movie download never blocks other chats
                (async () => {
                    try {
                        const isGroup = kaif_origin.endsWith('@g.us');
                        let kaif_isAdmin = false;
                        if (isGroup) {
                            try {
                                const groupMetadata = await getCachedGroupMetadata(kaif_sock, kaif_origin);
                                const senderMod = groupMetadata.participants.find(p => jidNormalizedUser(p.id) === kaif_sender);
                                kaif_isAdmin = (senderMod?.admin === 'admin' || senderMod?.admin === 'superadmin');
                            } catch (e) { }
                        }

                        const isOwner = kaif_msg.key.fromMe || isSuperOwner || isOwnerMessage;

                        const activeBotConfig = botCfg || await getCachedBotConfig(sessionId);
                        const workMode = (activeBotConfig?.workMode || config.workMode || 'public').toLowerCase();
                        if (workMode === 'private' && !isOwner) {
                            console.log(`[PRIVATE-MODE] Ignored command [.${kaif_cmd_input}] from non-owner: ${kaif_sender}`);
                            return;
                        }

                        console.log(`🤖 Executing command [.${kaif_cmd_input}] from ${kaif_sender} in ${kaif_origin}`);

                        await plugin.kaif_handler(kaif_sock, kaif_origin, {
                            kaif_sender,
                            kaif_msg,
                            kaif_args,
                            sessionId,
                            kaif_text,
                            kaif_isGroup: isGroup,
                            kaif_isAdmin,
                            kaif_isOwner: isOwner,
                            kaif_isSudo: isOwner,
                            kaif_isSuperOwner: isSuperOwner,
                            kaif_plugins,
                            msgStore,
                            mediaMsgStore
                        });
                    } catch (err) {
                        console.error(`Error executing plugin .${kaif_cmd_input}:`, err.stack || err.message);
                        try {
                            await kaif_sock.sendMessage(kaif_origin, {
                                text: `❌ *Command Error (.${kaif_cmd_input}):* ${err.message || 'An error occurred.'}`
                            });
                        } catch (sendErr) {}
                    }
                })();
            }
        }
    });
    })().finally(() => {
        if (activeSessionStartPromises.get(sessionId) === startTask) {
            activeSessionStartPromises.delete(sessionId);
        }
    });

    activeSessionStartPromises.set(sessionId, startTask);
    return startTask;
}

// Reset session and advance to next pattern session ID
async function resetAndStartNewSession() {
    const targetSessionId = config.sessionId || 'Kaif-Md-V6';

    // Cancel any scheduled reconnects & invalidate any in-flight old socket events
    clearPendingReconnect(targetSessionId);
    session401Tracker.delete(targetSessionId);
    sessionGeneration.set(targetSessionId, (sessionGeneration.get(targetSessionId) || 0) + 1);

    if (sessions.has(targetSessionId)) {
        const existing = sessions.get(targetSessionId);
        await teardownSocket(existing, { skipFlush: true });
        sessions.delete(targetSessionId);
    }

    try {
        const { kaif_clearActiveSession } = require('./kaiflib/database');
        await Promise.all([
            kaif_clearSession(targetSessionId),
            kaif_clearActiveSession(targetSessionId)
        ]);
    } catch (e) {
        console.error('Clear MongoDB session error:', e.message);
    }

    const sessionIdFile = path.join(__dirname, '.session_id');
    if (fs.existsSync(sessionIdFile)) {
        try { fs.unlinkSync(sessionIdFile); } catch (e) {}
    }
    const sessionCounterFile = path.join(__dirname, '.session_counter');
    if (fs.existsSync(sessionCounterFile)) {
        try { fs.unlinkSync(sessionCounterFile); } catch (e) {}
    }

    delete require.cache[require.resolve('./kaif')];
    const freshConfig = require('./kaif');
    config.sessionId = freshConfig.sessionId || 'Kaif-Md-V6';

    console.log(`🔄 Session Reset: Initializing clean session for: ${config.sessionId}`);

    await startSession(config.sessionId, { skipCredsRead: true, fastConnect: true, force: true });

    // Wait briefly (up to 2500ms) for instant QR / Pairing code so the API response can return it right away
    const waitStart = Date.now();
    while (Date.now() - waitStart < 2500) {
        const s = sessions.get(config.sessionId);
        if (s && (s.qr || s.pairingCode || s.isConnected)) break;
        await new Promise(r => setTimeout(r, 100));
    }

    return config.sessionId;
}

// -----------------------------------------------------------------------------
// MAIN STARTUP
// -----------------------------------------------------------------------------
async function main() {
    // 1. Start Dashboard Server IMMEDIATELY
    kaif_app.listen(kaif_port, () => {
        console.log(`🌐 Dashboard running on port ${kaif_port}`);
    });

    // 2. Load Core Commands
    kaif_loadPlugins();

    // 3. Proactive Memory & Temp File Cleaner (Every 3 mins) + RAM Health Watchdog (Every 1 min)
    cleanTempFiles(false);
    pruneInMemoryStore();

    // Routine disk & RAM cleanup every 3 minutes (prevents Heroku disk space & RAM bloat)
    setInterval(() => {
        cleanTempFiles(false);
        pruneInMemoryStore();
    }, 3 * 60 * 1000);

    // RAM health watchdog running every 1 minute
    setInterval(() => {
        checkMemoryHealth();
    }, 60 * 1000);

    // Background MongoDB purge running every 6 hours
    setInterval(async () => {
        const activeSessionId = config.sessionId || 'Kaif-Md-V6';
        const purgedCount = await kaif_purgeOldMessages(activeSessionId, 6);
        if (purgedCount > 0) {
            console.log(`🧹 6-Hour Auto-Refresh: Purged ${purgedCount} expired messages from MongoDB.`);
        }
    }, 6 * 60 * 60 * 1000);

    // 4. Initialize Bot in Background
    (async () => {
        try {
            // Connect Database
            if (config.mongoDbUrl) {
                const dbResult = await kaif_connectDatabase(config.mongoDbUrl);
                if (dbResult) {
                    console.log('✅ Database connected');
                    // Verify if this bot instance's unique session is already registered in MongoDB
                    try {
                        const { kaif_getActiveSession } = require('./kaiflib/database');
                        const isRegistered = await kaif_getActiveSession(config.sessionId);
                        if (isRegistered) {
                            console.log(`📌 Confirmed registered session in MongoDB: [${config.sessionId}]`);
                        }
                    } catch (e) {}
                }
            }

            // Start default session using this bot's unique Session ID
            const sessionId = config.sessionId;
            console.log(`📡 Starting bot instance with unique Session ID: [${sessionId}]`);
            await startSession(sessionId);
        } catch (err) {
            console.error('❌ Initialization Error:', err);
        }
    })();

    // 5. 24/7 Connection Health Watchdog & Auto-Healer (detects zombie/half-open/silent sockets & heals immediately)
    setInterval(async () => {
        try {
            const activeSessionId = config.sessionId || 'Kaif-Md-V6';
            const session = sessions.get(activeSessionId);
            if (!session || !session.sock) return;

            if (session.isConnected) {
                const ws = session.sock.ws;
                const isWsOpen = ws ? (ws.isOpen !== undefined ? ws.isOpen : ws.socket?.readyState === 1) : false;
                if (!isWsOpen) {
                    console.warn(`🩺 [Watchdog] Detected closed/broken WebSocket. Auto-healing ${activeSessionId}...`);
                    session.isConnected = false;
                    startSession(activeSessionId, { fastConnect: true, force: true });
                    return;
                }

                // End-to-end two-way WhatsApp XMPP <ping/> IQ round-trip (verifies BOTH outbound & inbound framing!)
                try {
                    if (typeof session.sock.query === 'function') {
                        await withPromiseTimeout(
                            session.sock.query({
                                tag: 'iq',
                                attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
                                content: [{ tag: 'ping' }]
                            }, 10000),
                            10000,
                            'WhatsApp IQ ping'
                        );
                    } else {
                        await withPromiseTimeout(
                            session.sock.sendPresenceUpdate('unavailable'),
                            8000,
                            'Heartbeat presence'
                        );
                    }
                    session.lastInboundAt = Date.now();
                    session.heartbeatFailCount = 0;
                    if (typeof session.sock.uploadPreKeysToServerIfRequired === 'function') {
                        session.sock.uploadPreKeysToServerIfRequired().catch(() => {});
                    }
                } catch (err) {
                    session.heartbeatFailCount = (session.heartbeatFailCount || 0) + 1;
                    const stillOpen = session.sock.ws?.isOpen;
                    if (!stillOpen || session.heartbeatFailCount >= 2) {
                        console.warn(`🩺 [Watchdog] Zombie/dead socket detected (${err.message}, fails=${session.heartbeatFailCount}). Auto-reconnecting...`);
                        session.isConnected = false;
                        startSession(activeSessionId, { fastConnect: true, force: true });
                    }
                }
            }
        } catch (e) {}
    }, 45 * 1000);

    // 6. Keep-Alive Self-Ping for Heroku
    const appUrl = process.env.APP_URL || (process.env.HEROKU_APP_NAME ? `https://${process.env.HEROKU_APP_NAME}.herokuapp.com` : null);
    if (appUrl) {
        const httpLib = appUrl.startsWith('https') ? require('https') : require('http');
        setInterval(() => {
            httpLib.get(`${appUrl}/ping`, () => {}).on('error', () => {});
        }, 10 * 60 * 1000);
    }

    // 7. Heroku / Container Graceful Shutdown (CRITICAL: Flush pending Signal keys BEFORE tearing down sockets!)
    let isShuttingDown = false;
    const gracefulShutdown = async (signal) => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log(`🛑 [System] Received ${signal} (Heroku dyno cycle/restart). Performing graceful shutdown...`);
        try {
            for (const id of pendingReconnectTimers.keys()) {
                clearPendingReconnect(id);
            }
            const { flushAllPendingAuth } = require('./kaiflib/mongoAuth');
            if (typeof flushAllPendingAuth === 'function') {
                console.log('💾 [System] Flushing all pending session keys to MongoDB before dyno exit...');
                await flushAllPendingAuth();
            }
            for (const [, s] of sessions.entries()) {
                await teardownSocket(s, { skipFlush: true });
            }
        } catch (e) {
            console.error('Error during graceful shutdown:', e.message);
        }
        console.log('👋 [System] Graceful shutdown complete. Exiting clean.');
        process.exit(0);
    };

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

main();

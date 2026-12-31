/**
 *  ⚡
 * Forward Command (With Reactive Progress & 100% MKV / Document Preservation)
 * Features:
 * - Clock reaction (⏳) during download/relay, tick reaction (✅) upon delivery
 * - Preserves .mkv filename, video/x-matroska mimetype, full mediaKey & SHA256 hashes
 * - Resolves original media keys from mediaMsgStore, RAM msgStore, MongoDB, or last sent movie
 * - Auto-resolves destination JIDs from dashboard when no args are passed (.f alone)
 * - Auto-normalizes local numbers (03... -> 923...) and group IDs
 * Developed by Kaif (ixxkaif) & @KaifxChaudhary-dev
 */

const { processAndCleanMessage, unwrapMessage: cleanerUnwrap, cleanTempFiles } = require('../kaiflib/cleaner');
const { kaif_getMessage, kaif_getGlobalAutoForward } = require('../kaiflib/database');
const path = require('path');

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

function ensureBuffer(val) {
    if (!val) return null;
    if (Buffer.isBuffer(val)) return val;
    if (val.type === 'Buffer' && Array.isArray(val.data)) return Buffer.from(val.data);
    if (val._bsontype === 'Binary' && val.buffer) return Buffer.from(val.buffer);
    if (typeof val === 'string') {
        try { return Buffer.from(val, 'base64'); } catch (e) {}
    }
    try { return Buffer.from(val); } catch (e) { return null; }
}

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

module.exports = {
    name: 'forward',
    aliases: ['f', 'fwd', 'forw', 'send'],
    category: 'Tools',
    desc: 'Forward a replied message/media to multiple JIDs with reaction tracking',
    kaif_handler: async (kaif_sock, kaif_origin, context) => {
        const { kaif_msg, kaif_args, sessionId, msgStore, mediaMsgStore } = context || {};

        // 1. Validate Context & Quoted Message
        const contextInfo = kaif_msg.message?.extendedTextMessage?.contextInfo
            || kaif_msg.message?.imageMessage?.contextInfo
            || kaif_msg.message?.videoMessage?.contextInfo
            || kaif_msg.message?.documentMessage?.contextInfo
            || kaif_msg.message?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo;

        let quoted = contextInfo?.quotedMessage;
        const stanzaId = contextInfo?.stanzaId;
        const participant = contextInfo?.participant;

        if (!quoted) {
            return await kaif_sock.sendMessage(kaif_origin, {
                text: '⚠️ *Please reply to a media file or message you want to forward.*'
            }, { quoted: kaif_msg });
        }

        // Reaction helper (reacts to user command message and quoted media message)
        const reactStatus = async (emoji) => {
            if (!emoji) return;
            try {
                if (kaif_msg?.key) {
                    await kaif_sock.sendMessage(kaif_origin, {
                        react: { text: emoji, key: kaif_msg.key }
                    });
                }
            } catch (e) { }

            if (stanzaId) {
                try {
                    await kaif_sock.sendMessage(kaif_origin, {
                        react: {
                            text: emoji,
                            key: {
                                remoteJid: kaif_origin,
                                id: stanzaId,
                                fromMe: !participant || participant === kaif_sock.user?.id,
                                participant: participant
                            }
                        }
                    });
                } catch (e) { }
            }
        };

        // Immediately react with clock emoji (⏳) to show processing / downloading
        await reactStatus('⏳');

        try {
            // 2. Parse Target JIDs (Support command args or automatic fallback to dashboard targets)
            const inputArgs = (kaif_args || []).join(' ').trim();
            let targetJids = [];

            if (inputArgs) {
                targetJids = inputArgs.split(/[,;\s]+/).map(j => normalizeTargetJid(j)).filter(Boolean);
            } else {
                // If user didn't specify destination, automatically pull configured targets from dashboard
                try {
                    const globalCfg = await kaif_getGlobalAutoForward(sessionId);
                    const rawTargets = (globalCfg?.movieForwardTargets && globalCfg.movieForwardTargets.length)
                        ? globalCfg.movieForwardTargets
                        : (globalCfg?.targetJids || []);
                    const list = Array.isArray(rawTargets) ? rawTargets : String(rawTargets).split(/,|\n/);
                    targetJids = list.map(j => normalizeTargetJid(j)).filter(Boolean);
                } catch (e) { }
            }

            if (targetJids.length === 0) {
                await reactStatus(''); // Clear reaction
                const usage = `⚠️ *No Destination Targets Found*\n\n` +
                    `Please provide destination JIDs, or configure target groups on the web dashboard.\n\n` +
                    `*Examples:*\n` +
                    `• \`.f 1203633849182391@g.us\` (Send to group)\n` +
                    `• \`.f 03453684061\` (Send to phone number)\n` +
                    `• \`.f 120363@newsletter\` (Send to channel)\n` +
                    `• \`.f\` (Automatically forwards to targets configured on Dashboard)\n\n` +
                    `📲 **`;
                return await kaif_sock.sendMessage(kaif_origin, { text: usage }, { quoted: kaif_msg });
            }

            // 3. Inspect In-Memory Media Store, RAM msgStore & MongoDB for Full Original Message
            let originalMsg = null;
            if (stanzaId) {
                if (mediaMsgStore && typeof mediaMsgStore.get === 'function') {
                    originalMsg = mediaMsgStore.get(stanzaId);
                }
                if (!originalMsg && global.mediaMsgStore && typeof global.mediaMsgStore.get === 'function') {
                    originalMsg = global.mediaMsgStore.get(stanzaId);
                }
                if (!originalMsg && msgStore && typeof msgStore.get === 'function') {
                    originalMsg = msgStore.get(stanzaId);
                }
                if (!originalMsg && global.msgStore && typeof global.msgStore.get === 'function') {
                    originalMsg = global.msgStore.get(stanzaId);
                }
                if (!originalMsg) {
                    try {
                        const dbMsg = await kaif_getMessage(sessionId, stanzaId);
                        if (dbMsg && dbMsg.fullMsgData) {
                            originalMsg = dbMsg.fullMsgData;
                        }
                    } catch (e) { }
                }
            }

            // 4. Merge full original media metadata (especially mediaKey, SHA256, directPath)
            if (originalMsg && originalMsg.message) {
                const origReal = unwrapMessage(originalMsg.message);
                const origDoc = origReal?.documentMessage;
                if (origDoc) {
                    if (!quoted.documentMessage && !quoted.documentWithCaptionMessage) {
                        quoted.documentMessage = origDoc;
                    } else {
                        const targetDoc = quoted.documentMessage || quoted.documentWithCaptionMessage?.message?.documentMessage;
                        if (targetDoc) {
                            targetDoc.fileName = targetDoc.fileName || origDoc.fileName;
                            targetDoc.title = targetDoc.title || origDoc.title;
                            targetDoc.mimetype = targetDoc.mimetype || origDoc.mimetype;
                            targetDoc.mediaKey = ensureBuffer(origDoc.mediaKey) || targetDoc.mediaKey;
                            targetDoc.fileSha256 = ensureBuffer(origDoc.fileSha256) || targetDoc.fileSha256;
                            targetDoc.fileEncSha256 = ensureBuffer(origDoc.fileEncSha256) || targetDoc.fileEncSha256;
                            targetDoc.directPath = origDoc.directPath || targetDoc.directPath;
                            targetDoc.url = origDoc.url || targetDoc.url;
                            targetDoc.fileLength = origDoc.fileLength || targetDoc.fileLength;
                        }
                    }
                }
            }

            // 5. Robust Unwrap & Clean Message
            if (quoted.viewOnceMessageV2Extension?.message) quoted = quoted.viewOnceMessageV2Extension.message;
            if (quoted.viewOnceMessageV2?.message) quoted = quoted.viewOnceMessageV2.message;
            if (quoted.viewOnceMessage?.message) quoted = quoted.viewOnceMessage.message;
            if (quoted.ephemeralMessage?.message) quoted = quoted.ephemeralMessage.message;

            quoted = processAndCleanMessage(quoted);

            // 6. Fix .mkv and Document Metadata (Prevent "Unknown" Filename / Extension)
            let doc = quoted.documentMessage || quoted.documentWithCaptionMessage?.message?.documentMessage;
            let fallbackCdnUrl = null;
            let fallbackFileName = null;
            let fallbackMime = null;
            let fallbackCaption = null;

            if (doc) {
                // Ensure buffers are valid Buffer instances (prevent empty buffer serialization bug)
                if (doc.mediaKey) doc.mediaKey = ensureBuffer(doc.mediaKey);
                if (doc.fileSha256) doc.fileSha256 = ensureBuffer(doc.fileSha256);
                if (doc.fileEncSha256) doc.fileEncSha256 = ensureBuffer(doc.fileEncSha256);

                // Restore filename from title or caption if empty
                if (!doc.fileName && doc.title) {
                    doc.fileName = doc.title;
                }
                if (!doc.fileName && doc.caption) {
                    const match = doc.caption.match(/([^\n\r*]+\.mkv)/i) || doc.caption.match(/([^\n\r*]+\.\w{2,4})/i);
                    if (match) {
                        doc.fileName = match[1].trim();
                    }
                }
                if (!doc.fileName) {
                    doc.fileName = 'movie.mkv';
                }

                // Check if it's an MKV file or Matroska container
                const isMkv = (doc.fileName && doc.fileName.toLowerCase().includes('.mkv')) ||
                              (doc.title && doc.title.toLowerCase().includes('.mkv')) ||
                              (doc.caption && doc.caption.toLowerCase().includes('.mkv')) ||
                              (doc.mimetype && doc.mimetype.toLowerCase().includes('matroska'));

                if (isMkv) {
                    if (!doc.fileName.toLowerCase().endsWith('.mkv')) {
                        doc.fileName = doc.fileName.replace(/\.[^.]+$/, '') + '.mkv';
                    }
                    doc.mimetype = 'video/x-matroska';
                } else if (doc.fileName && !path.extname(doc.fileName)) {
                    if (doc.mimetype === 'video/mp4') doc.fileName += '.mp4';
                    else if (doc.mimetype === 'application/pdf') doc.fileName += '.pdf';
                    else if (doc.mimetype === 'application/zip') doc.fileName += '.zip';
                }

                doc.title = doc.fileName;

                // Check if mediaKey is missing: recover via lastMovieSentPerChat or global fallback
                if ((!doc.mediaKey || doc.mediaKey.length === 0) && (global.lastMovieSentPerChat || global.lastMovieSentGlobally)) {
                    const lastMovie = (global.lastMovieSentPerChat && global.lastMovieSentPerChat.get(kaif_origin)) || global.lastMovieSentGlobally;
                    if (lastMovie && lastMovie.downloadUrl) {
                        console.log(`[MANUAL-FORWARD] MediaKey was omitted in quote; recovering via last movie download stream (${lastMovie.baseName})`);
                        fallbackCdnUrl = lastMovie.downloadUrl;
                        fallbackFileName = doc.fileName || lastMovie.docFileName;
                        fallbackMime = isMkv ? 'video/x-matroska' : 'video/mp4';
                        fallbackCaption = doc.caption || lastMovie.docCaption;
                    }
                }

                // Native WhatsApp Multi-Device Document formatting:
                // Direct documentMessage container preserves caption, fileName, and streaming without FutureProofMessage drop
                quoted = {
                    documentMessage: doc
                };
            }

            // 7. Strip "Forwarded" label so message arrives clean as a fresh, direct message
            const mType = Object.keys(quoted).find(k => k.endsWith('Message') || k === 'conversation' || k === 'stickerMessage');
            const innerMsg = quoted[mType];
            if (innerMsg && typeof innerMsg === 'object') {
                if (innerMsg.contextInfo) {
                    delete innerMsg.contextInfo.isForwarded;
                    delete innerMsg.contextInfo.forwardingScore;
                    delete innerMsg.contextInfo.forwardedNewsletterMessageInfo;
                    innerMsg.contextInfo.isForwarded = false;
                    innerMsg.contextInfo.forwardingScore = 0;
                }
            }

            // If it's a document and mediaKey is missing and no CDN fallback, report error clearly
            if (doc && (!doc.mediaKey || doc.mediaKey.length === 0) && !fallbackCdnUrl) {
                await reactStatus('❌');
                const errMsg = `⚠️ *Cannot Forward Document*\n\n` +
                    `WhatsApp mobile intentionally strips decryption keys when quoting a document.\n\n` +
                    `💡 *How to fix:*\n` +
                    `• Please forward right after downloading a movie so keys remain cached in memory.\n` +
                    `• Or use the web dashboard targets for automatic delivery upon download.`;
                return await kaif_sock.sendMessage(kaif_origin, { text: errMsg }, { quoted: kaif_msg });
            }

            // 8. Relay or Stream to Destinations
            let successCount = 0;
            let failCount = 0;
            const failedJids = [];

            for (const target of targetJids) {
                try {
                    if (fallbackCdnUrl) {
                        // High-speed CDN stream delivery when mediaKey was stripped by phone quote
                        await kaif_sock.sendMessage(target, {
                            document: { url: fallbackCdnUrl },
                            fileName: fallbackFileName,
                            mimetype: fallbackMime,
                            caption: fallbackCaption
                        }, {
                            mediaUploadTimeoutMs: 30 * 60 * 1000
                        });
                        console.log(`⚡ [MANUAL-FORWARD] Delivered document via CDN fallback to ${target}`);
                    } else {
                        // Direct multi-device relay
                        await kaif_sock.relayMessage(target, quoted, {
                            messageId: kaif_sock.generateMessageTag()
                        });
                        console.log(`⚡ [MANUAL-FORWARD] Delivered message via relay to ${target}`);
                    }

                    successCount++;
                    await new Promise(r => setTimeout(r, 600));

                } catch (error) {
                    console.error(`[MANUAL-FORWARD] Delivery failed for ${target}:`, error.message);
                    failCount++;
                    failedJids.push(target);
                }
            }

            // 9. Update Reaction: Green Tick (✅) when delivered!
            if (successCount > 0) {
                await reactStatus('✅');
            } else {
                await reactStatus('❌');
            }

            // 10. Report if any destinations failed
            if (failCount > 0) {
                let report = `⚠️ *Forwarding Report*\n\n`;
                report += `✅ *Delivered:* ${successCount}\n`;
                report += `❌ *Failed:* ${failCount}\n\n`;
                report += `*Failed Destinations:*\n${failedJids.map(j => `> ${j}`).join('\n')}\n\n`;
                report += `📲 **`;
                await kaif_sock.sendMessage(kaif_origin, { text: report }, { quoted: kaif_msg });
            }
        } finally {
            // Proactive disk temp cleaner and memory garbage collection
            try { cleanTempFiles(true); } catch (e) {}
            if (global.gc) {
                try { global.gc(); } catch (e) {}
            }
        }
    }
};

/**
 * ⚡ KAIF-MD-V6 VIP ⚡
 * Advanced Cleaner Utility & Text Replacement Engine
 * Developed by Kaif (ixxkaif)
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Escapes literal text for safe regex creation
 */
function escapeRegex(string) {
    if (typeof string !== 'string') return '';
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); 
}

const SMALL_CAPS_MAP = {
    'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h',
    'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p',
    'ꞯ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z'
};
const SMALL_CAPS_REGEX = new RegExp('[' + Object.keys(SMALL_CAPS_MAP).join('') + ']', 'gu');

/**
 * Normalize stylish / fancy unicode fonts (e.g. 𝙺𝙰𝙸𝑭, 𝒦𝒜𝐼𝐹, 𝔎𝔞𝔦𝔣, 🅺🅰🅸🅵, ᴋᴀɪꜰ, ＫＡＩＦ) to standard Latin text
 */
function normalizeFancyFont(str) {
    if (!str || typeof str !== 'string') return str;
    try {
        let normalized = str.normalize('NFKD');

        // 1. Convert small capitals
        normalized = normalized.replace(SMALL_CAPS_REGEX, char => SMALL_CAPS_MAP[char] || char);

        // 2. Convert mathematical alphanumeric symbols & digits (U+1D400 to U+1D7FF)
        normalized = normalized.replace(/[\uD835][\uDC00-\uDFFF]/g, (char) => {
            const cp = char.codePointAt(0);
            // Digits 0-9 (0x1D7CE to 0x1D7FF)
            if (cp >= 0x1D7CE && cp <= 0x1D7FF) return String((cp - 0x1D7CE) % 10);
            // Latin letters A-Z and a-z across various math styles
            if (cp >= 0x1D400 && cp <= 0x1D419) return String.fromCharCode(0x41 + (cp - 0x1D400));
            if (cp >= 0x1D41A && cp <= 0x1D433) return String.fromCharCode(0x61 + (cp - 0x1D41A));
            if (cp >= 0x1D434 && cp <= 0x1D44D) return String.fromCharCode(0x41 + (cp - 0x1D434));
            if (cp >= 0x1D44E && cp <= 0x1D467) return String.fromCharCode(0x61 + (cp - 0x1D44E));
            if (cp >= 0x1D468 && cp <= 0x1D481) return String.fromCharCode(0x41 + (cp - 0x1D468));
            if (cp >= 0x1D482 && cp <= 0x1D49B) return String.fromCharCode(0x61 + (cp - 0x1D482));
            if (cp >= 0x1D49C && cp <= 0x1D4B5) return String.fromCharCode(0x41 + (cp - 0x1D49C));
            if (cp >= 0x1D4B6 && cp <= 0x1D4CF) return String.fromCharCode(0x61 + (cp - 0x1D4B6));
            if (cp >= 0x1D4D0 && cp <= 0x1D4E9) return String.fromCharCode(0x41 + (cp - 0x1D4D0));
            if (cp >= 0x1D4EA && cp <= 0x1D503) return String.fromCharCode(0x61 + (cp - 0x1D4EA));
            if (cp >= 0x1D504 && cp <= 0x1D51D) return String.fromCharCode(0x41 + (cp - 0x1D504));
            if (cp >= 0x1D51E && cp <= 0x1D537) return String.fromCharCode(0x61 + (cp - 0x1D51E));
            if (cp >= 0x1D538 && cp <= 0x1D551) return String.fromCharCode(0x41 + (cp - 0x1D538));
            if (cp >= 0x1D552 && cp <= 0x1D56B) return String.fromCharCode(0x61 + (cp - 0x1D552));
            if (cp >= 0x1D56C && cp <= 0x1D585) return String.fromCharCode(0x41 + (cp - 0x1D56C));
            if (cp >= 0x1D586 && cp <= 0x1D59F) return String.fromCharCode(0x61 + (cp - 0x1D586));
            if (cp >= 0x1D5A0 && cp <= 0x1D5B9) return String.fromCharCode(0x41 + (cp - 0x1D5A0));
            if (cp >= 0x1D5BA && cp <= 0x1D5D3) return String.fromCharCode(0x61 + (cp - 0x1D5BA));
            if (cp >= 0x1D5D4 && cp <= 0x1D5ED) return String.fromCharCode(0x41 + (cp - 0x1D5D4));
            if (cp >= 0x1D5EE && cp <= 0x1D607) return String.fromCharCode(0x61 + (cp - 0x1D5EE));
            if (cp >= 0x1D608 && cp <= 0x1D621) return String.fromCharCode(0x41 + (cp - 0x1D608));
            if (cp >= 0x1D622 && cp <= 0x1D63B) return String.fromCharCode(0x61 + (cp - 0x1D622));
            if (cp >= 0x1D63C && cp <= 0x1D655) return String.fromCharCode(0x41 + (cp - 0x1D63C));
            if (cp >= 0x1D656 && cp <= 0x1D66F) return String.fromCharCode(0x61 + (cp - 0x1D656));
            if (cp >= 0x1D670 && cp <= 0x1D689) return String.fromCharCode(0x41 + (cp - 0x1D670));
            if (cp >= 0x1D68A && cp <= 0x1D6A3) return String.fromCharCode(0x61 + (cp - 0x1D68A));
            return char;
        });

        // 3. Convert Squared, Negative Squared & Regional Emoji Letter Boxes
        normalized = normalized.replace(/[\uD83C][\uDD00-\uDFFF]/g, (char) => {
            const cp = char.codePointAt(0);
            if (cp >= 0x1F130 && cp <= 0x1F149) return String.fromCharCode(0x41 + (cp - 0x1F130)); // Squared A-Z
            if (cp >= 0x1F150 && cp <= 0x1F169) return String.fromCharCode(0x41 + (cp - 0x1F150)); // Negative Circled A-Z
            if (cp >= 0x1F170 && cp <= 0x1F189) return String.fromCharCode(0x41 + (cp - 0x1F170)); // Negative Squared A-Z (🅰, 🅱, 🅺, etc.)
            if (cp >= 0x1F1E6 && cp <= 0x1F1FF) return String.fromCharCode(0x41 + (cp - 0x1F1E6)); // Regional Indicator A-Z
            return char;
        });

        // 4. Convert Circled Letters & Numbers
        normalized = normalized.replace(/[\u2460-\u24EA]/g, (char) => {
            const cp = char.codePointAt(0);
            if (cp >= 0x24B6 && cp <= 0x24CF) return String.fromCharCode(0x41 + (cp - 0x24B6)); // Ⓐ-Ⓩ
            if (cp >= 0x24D0 && cp <= 0x24E9) return String.fromCharCode(0x61 + (cp - 0x24D0)); // ⓐ-ⓩ
            if (cp >= 0x2460 && cp <= 0x2468) return String.fromCharCode(0x31 + (cp - 0x2460)); // ①-⑨
            if (cp === 0x24EA) return '0';
            return char;
        });

        // 5. Convert Fullwidth Latin Letters, Numbers & Space
        normalized = normalized.replace(/[\uFF01-\uFF5E\u3000]/g, (char) => {
            const cp = char.codePointAt(0);
            if (cp === 0x3000) return ' ';
            return String.fromCharCode(cp - 0xFEE0);
        });

        return normalized;
    } catch (e) {
        return str;
    }
}

/**
 * Smart Regex Pattern Compiler with Whitespace, Asterisk & Stylish Text Tolerance
 */
function parsePatterns(input) {
    if (!input) return [];

    let patternList = [];
    if (Array.isArray(input)) {
        patternList = input;
    } else if (typeof input === 'string') {
        patternList = input.split(/,|\n/).map(p => p.trim()).filter(Boolean);
    } else if (input instanceof RegExp) {
        return [input];
    } else {
        return [];
    }

    const compiledList = [];

    patternList.forEach(item => {
        if (!item) return;

        if (item instanceof RegExp) {
            compiledList.push(item);
            return;
        }

        if (typeof item !== 'string') return;
        const trimmed = item.trim();
        if (!trimmed) return;

        // 1. Explicit RegExp format: /pattern/flags
        const slashMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
        if (slashMatch) {
            let flags = slashMatch[2] || '';
            if (!flags.includes('g')) flags += 'g';
            if (!flags.includes('u')) flags += 'u';
            if (!flags.includes('i')) flags += 'i';
            try {
                compiledList.push(new RegExp(slashMatch[1], flags));
                return;
            } catch (e) {
                console.error(`[Cleaner] Invalid slashed regex: ${trimmed}`, e.message);
            }
        }

        // 2. Check for explicit regex syntax tokens (\d, \w, \s, \S, \D, \W, .*, .+, ^, $, (?:, (?=)
        const hasExplicitRegexTokens = /\\[dwsDWS]|\.[\*\+]|^[\^\$]|^\(\?:|^\(\?=/i.test(trimmed);
        if (hasExplicitRegexTokens) {
            try {
                compiledList.push(new RegExp(trimmed, 'gui'));
                return;
            } catch (e) {}
        }

        // 3. Natural / Literal text pattern with smart whitespace & asterisk tolerance
        try {
            const buildPatternRegex = (str) => {
                const core = str.replace(/^[\s\*_~]+|[\s\*_~]+$/g, '');
                if (!core) {
                    return escapeRegex(str).replace(/\s+/g, '\\s+');
                }
                const escapedWords = core.split(/\s+/).map(w => escapeRegex(w)).join('\\s+');
                return `[\\*_~]*${escapedWords}[\\*_~]*`;
            };

            const rawRegex = buildPatternRegex(trimmed);
            compiledList.push(new RegExp(rawRegex, 'gui'));

            // Also compile normalized fancy font variant if pattern had stylish fonts
            const norm = normalizeFancyFont(trimmed);
            if (norm !== trimmed) {
                const normRegex = buildPatternRegex(norm);
                if (normRegex !== rawRegex) {
                    compiledList.push(new RegExp(normRegex, 'gui'));
                }
            }
        } catch (e) {
            console.error(`[Cleaner] Failed to compile regex for: ${trimmed}`, e.message);
        }
    });

    return compiledList;
}

/**
 * Helper to normalize any patterns / rules input into structured pairs: [{ old, new }]
 */
function normalizeRules(patterns = null, newText = null) {
    let rules = [];

    // 1. Explicit array of rule objects [{ old, new }]
    if (Array.isArray(patterns) && patterns.length > 0 && typeof patterns[0] === 'object' && patterns[0] !== null && ('old' in patterns[0] || 'oldText' in patterns[0])) {
        return patterns.map(r => ({
            old: String(r.old || r.oldText || '').trim(),
            new: r.new !== undefined ? String(r.new) : (r.newText !== undefined ? String(r.newText) : '')
        })).filter(r => r.old);
    }

    // 2. String containing multiple pair lines with pipe: e.g. "old1 | new1 \n old2 | new2" or "old1 | new1 ; old2 | new2"
    if (typeof patterns === 'string' && patterns.includes('|') && (patterns.includes('\n') || patterns.includes(';'))) {
        const lines = patterns.split(/[\n;]+/).map(s => s.trim()).filter(Boolean);
        lines.forEach(line => {
            const pipeIdx = line.indexOf('|');
            if (pipeIdx !== -1) {
                const oldPart = line.substring(0, pipeIdx).trim();
                const newPart = line.substring(pipeIdx + 1).replace(/^[\r\n]+|[\r\n]+$/g, '');
                if (oldPart) {
                    rules.push({ old: oldPart, new: newPart });
                }
            } else if (line) {
                rules.push({ old: line, new: newText !== null && newText !== undefined ? String(newText) : '' });
            }
        });
        if (rules.length > 0) return rules;
    }

    // 3. String with single pipe: e.g. "old1, old2 | new"
    if (typeof patterns === 'string' && patterns.includes('|') && (newText === null || newText === undefined)) {
        const pipeIdx = patterns.indexOf('|');
        const oldPart = patterns.substring(0, pipeIdx).trim();
        const newPart = patterns.substring(pipeIdx + 1).replace(/^[\r\n]+|[\r\n]+$/g, '');
        const oldList = oldPart.split(/,|\n/).map(s => s.trim()).filter(Boolean);
        return oldList.map(old => ({ old, new: newPart }));
    }

    // 4. Array of strings or single string pattern with newText
    if (patterns !== null && patterns !== undefined) {
        let patternList = [];
        if (Array.isArray(patterns)) {
            patternList = patterns;
        } else if (typeof patterns === 'string') {
            patternList = patterns.split(/,|\n/).map(p => p.trim()).filter(Boolean);
        } else if (patterns instanceof RegExp) {
            patternList = [patterns];
        }

        const repl = newText !== null && newText !== undefined ? String(newText) : '';
        return patternList.map(p => ({
            old: p instanceof RegExp ? p : String(p).trim(),
            new: repl
        })).filter(r => r.old);
    }

    // 5. Read from environment or cached global config
    if (process.env.REPLACE_RULES_JSON) {
        try {
            const parsed = JSON.parse(process.env.REPLACE_RULES_JSON);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed.map(r => ({
                    old: String(r.old || r.oldText || '').trim(),
                    new: r.new !== undefined ? String(r.new) : (r.newText !== undefined ? String(r.newText) : '')
                })).filter(r => r.old);
            }
        } catch (e) {}
    }

    const rawOld = process.env.OLD_TEXT_REGEX || '';
    const rawNew = process.env.NEW_TEXT !== undefined ? process.env.NEW_TEXT : '';
    const patternList = rawOld.split(/,|\n/).map(p => p.trim()).filter(Boolean);
    return patternList.map(p => ({ old: p, new: rawNew }));
}

/**
 * Dynamic environment regex list & replacement text (legacy helper)
 */
function getEnvConfig() {
    const rules = normalizeRules();
    return {
        regexList: rules.map(r => parsePatterns(r.old)).flat(),
        replacementText: rules[0]?.new || ''
    };
}

// Compiled Regex & Rules LRU Cache (eliminates RegExp recompilation on every message)
const compiledRulesCache = new Map();
const MAX_COMPILED_RULES_CACHE = 100;

function getCompiledRules(patterns = null, newText = null) {
    let cacheKey = '';
    if (patterns === null || patterns === undefined) {
        cacheKey = `env|${process.env.REPLACE_RULES_JSON || ''}|${process.env.OLD_TEXT_REGEX || ''}|${process.env.NEW_TEXT || ''}`;
    } else if (typeof patterns === 'string') {
        cacheKey = `str|${patterns}|${newText ?? ''}`;
    } else if (Array.isArray(patterns)) {
        try {
            cacheKey = `arr|${JSON.stringify(patterns)}|${newText ?? ''}`;
        } catch (e) {
            cacheKey = null;
        }
    } else {
        cacheKey = null;
    }

    if (cacheKey && compiledRulesCache.has(cacheKey)) {
        return compiledRulesCache.get(cacheKey);
    }

    const rules = normalizeRules(patterns, newText);
    const compiled = (rules || [])
        .filter(r => r && r.old)
        .map(r => ({
            activePatterns: parsePatterns(r.old),
            replacement: r.new !== undefined ? String(r.new) : ''
        }))
        .filter(r => r.activePatterns && r.activePatterns.length > 0);

    if (cacheKey) {
        if (compiledRulesCache.size >= MAX_COMPILED_RULES_CACHE) {
            const firstKey = compiledRulesCache.keys().next().value;
            compiledRulesCache.delete(firstKey);
        }
        compiledRulesCache.set(cacheKey, compiled);
    }

    return compiled;
}

/**
 * Perform pair-based and pattern-based text replacement on a single string
 */
function replaceText(text, patterns = null, newText = null) {
    if (!text || typeof text !== 'string') return text;

    const compiledRules = getCompiledRules(patterns, newText);
    if (!compiledRules || !compiledRules.length) return text;

    let result = text;

    for (const rule of compiledRules) {
        const { activePatterns, replacement: currentReplacement } = rule;

        // First pass: replace on raw original text
        for (const regex of activePatterns) {
            if (!regex) continue;
            try {
                regex.lastIndex = 0;
                result = result.replace(regex, currentReplacement);
            } catch (e) {
                console.error('[Cleaner] Replace error:', e.message);
            }
        }

        // Second pass: if fancy fonts exist, match against normalized text
        const normalized = normalizeFancyFont(result);
        if (normalized !== result) {
            let testNormalized = normalized;
            let matchedInNormalized = false;
            for (const regex of activePatterns) {
                if (!regex) continue;
                try {
                    regex.lastIndex = 0;
                    if (regex.test(testNormalized)) {
                        matchedInNormalized = true;
                        regex.lastIndex = 0;
                        testNormalized = testNormalized.replace(regex, currentReplacement);
                    }
                } catch (e) {}
            }
            if (matchedInNormalized) {
                result = testNormalized;
            }
        }
    }

    return result;
}

/**
 * Ultra-fast Buffer-preserving deep cloner for Baileys messages
 * Avoids JSON.stringify serialization freeze on binary image/video buffers
 */
function fastCloneMessage(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Buffer.isBuffer(obj)) return Buffer.from(obj);
    if (obj instanceof Uint8Array) return new Uint8Array(obj);
    if (Array.isArray(obj)) return obj.map(fastCloneMessage);
    const copy = {};
    for (const key of Object.keys(obj)) {
        copy[key] = fastCloneMessage(obj[key]);
    }
    return copy;
}

/**
 * Clean forwarded label, newsletter markers, and perform text replacement
 */
function processAndCleanMessage(message, customRegexList = null, customNewText = null) {
    try {
        if (!message) return message;

        // Fast zero-overhead Buffer-safe clone
        let cleaned = fastCloneMessage(message);

        // Unwrap outer envelopes if present
        if (cleaned.ephemeralMessage?.message) cleaned = cleaned.ephemeralMessage.message;
        if (cleaned.viewOnceMessageV2Extension?.message) cleaned = cleaned.viewOnceMessageV2Extension.message;
        if (cleaned.viewOnceMessageV2?.message) cleaned = cleaned.viewOnceMessageV2.message;
        if (cleaned.viewOnceMessage?.message) cleaned = cleaned.viewOnceMessage.message;
        if (cleaned.documentWithCaptionMessage?.message) cleaned = cleaned.documentWithCaptionMessage.message;
        if (cleaned.templateMessage?.hydratedTemplate) cleaned = cleaned.templateMessage.hydratedTemplate;

        const cleanContextInfo = (ctx) => {
            if (!ctx) return;
            delete ctx.isForwarded;
            delete ctx.forwardingScore;
            delete ctx.forwardedNewsletterMessageInfo;
            delete ctx.externalAdReply;
            delete ctx.newsletterJid;
            delete ctx.newsletterName;
            delete ctx.newsletterServerMessageId;
            ctx.isForwarded = false;
            ctx.forwardingScore = 0;

            if (ctx.quotedMessage) {
                ctx.quotedMessage = processAndCleanMessage(ctx.quotedMessage, customRegexList, customNewText);
            }
        };

        const targetBlocks = [
            'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 
            'documentMessage', 'stickerMessage', 'locationMessage', 'liveLocationMessage',
            'contactMessage', 'contactsArrayMessage', 'groupInviteMessage', 'pollCreationMessage',
            'ptvMessage', 'buttonsMessage', 'listMessage', 'templateMessage'
        ];

        targetBlocks.forEach(block => {
            if (cleaned[block]) {
                if (cleaned[block].contextInfo) {
                    cleanContextInfo(cleaned[block].contextInfo);
                }
                delete cleaned[block].isForwarded;
                delete cleaned[block].forwardingScore;
            }
        });

        if (cleaned.contextInfo) {
            cleanContextInfo(cleaned.contextInfo);
        }

        const applyClean = (txt) => replaceText(txt, customRegexList, customNewText);

        if (typeof cleaned.conversation === 'string') {
            cleaned.conversation = applyClean(cleaned.conversation);
        }
        if (cleaned.extendedTextMessage?.text) {
            cleaned.extendedTextMessage.text = applyClean(cleaned.extendedTextMessage.text);
        }
        if (cleaned.imageMessage) {
            if (cleaned.imageMessage.caption) {
                cleaned.imageMessage.caption = applyClean(cleaned.imageMessage.caption);
            } else if ((!customRegexList || !customRegexList.length) && customNewText) {
                cleaned.imageMessage.caption = customNewText;
            }
        }
        if (cleaned.videoMessage) {
            if (cleaned.videoMessage.caption) {
                cleaned.videoMessage.caption = applyClean(cleaned.videoMessage.caption);
            } else if ((!customRegexList || !customRegexList.length) && customNewText) {
                cleaned.videoMessage.caption = customNewText;
            }
        }
        if (cleaned.ptvMessage) {
            if (cleaned.ptvMessage.caption) {
                cleaned.ptvMessage.caption = applyClean(cleaned.ptvMessage.caption);
            } else if ((!customRegexList || !customRegexList.length) && customNewText) {
                cleaned.ptvMessage.caption = customNewText;
            }
        }
        if (cleaned.documentMessage) {
            if (cleaned.documentMessage.caption) {
                cleaned.documentMessage.caption = applyClean(cleaned.documentMessage.caption);
            } else if ((!customRegexList || !customRegexList.length) && customNewText) {
                cleaned.documentMessage.caption = customNewText;
            }
            if (cleaned.documentMessage.fileName) {
                cleaned.documentMessage.fileName = applyClean(cleaned.documentMessage.fileName);
            }
            if (cleaned.documentMessage.title) {
                cleaned.documentMessage.title = applyClean(cleaned.documentMessage.title);
            }
            if (!cleaned.documentMessage.fileName && cleaned.documentMessage.title) {
                cleaned.documentMessage.fileName = cleaned.documentMessage.title;
            }
            if (cleaned.documentMessage.fileName && !cleaned.documentMessage.title) {
                cleaned.documentMessage.title = cleaned.documentMessage.fileName;
            }
            const isMkv = (cleaned.documentMessage.fileName && cleaned.documentMessage.fileName.toLowerCase().includes('.mkv')) ||
                          (cleaned.documentMessage.title && cleaned.documentMessage.title.toLowerCase().includes('.mkv')) ||
                          (cleaned.documentMessage.mimetype && cleaned.documentMessage.mimetype.toLowerCase().includes('matroska'));
            if (isMkv) {
                if (cleaned.documentMessage.fileName && !cleaned.documentMessage.fileName.toLowerCase().endsWith('.mkv')) {
                    cleaned.documentMessage.fileName = cleaned.documentMessage.fileName.replace(/\.[^.]+$/, '') + '.mkv';
                }
                cleaned.documentMessage.mimetype = 'video/x-matroska';
                cleaned.documentMessage.title = cleaned.documentMessage.fileName;
            }
        }
        if (cleaned.audioMessage?.caption) {
            cleaned.audioMessage.caption = applyClean(cleaned.audioMessage.caption);
        }
        if (cleaned.locationMessage?.comment) {
            cleaned.locationMessage.comment = applyClean(cleaned.locationMessage.comment);
        }
        if (cleaned.liveLocationMessage?.caption) {
            cleaned.liveLocationMessage.caption = applyClean(cleaned.liveLocationMessage.caption);
        }
        if (cleaned.groupInviteMessage?.caption) {
            cleaned.groupInviteMessage.caption = applyClean(cleaned.groupInviteMessage.caption);
        }
        if (cleaned.pollCreationMessage?.name) {
            cleaned.pollCreationMessage.name = applyClean(cleaned.pollCreationMessage.name);
        }

        return cleaned;
    } catch (e) {
        console.error('Cleaning Error:', e.message);
        return message;
    }
}

/**
 * Clean temporary media, cache, and junk files
 * Targets both local bot ./temp and system os.tmpdir() where Baileys buffers encrypted streams.
 * Prevents Heroku disk space exhaustion (ENOSPC).
 */
function cleanTempFiles(forceAll = false) {
    const tempDir = path.join(__dirname, '..', 'temp');
    const systemTmp = os.tmpdir();
    let cleanedCount = 0;
    let cleanedBytes = 0;

    const now = Date.now();
    // 10 seconds TTL on forced sweeps (avoids deleting files mid-write), 3 minutes TTL on standard periodic sweeps
    const maxAge = forceAll ? (10 * 1000) : (3 * 60 * 1000);

    // 1. Clean local project ./temp directory
    if (fs.existsSync(tempDir)) {
        try {
            const files = fs.readdirSync(tempDir);
            files.forEach(file => {
                const filePath = path.join(tempDir, file);
                try {
                    const stats = fs.statSync(filePath);
                    if (stats.isFile() && (now - stats.mtimeMs > maxAge)) {
                        cleanedBytes += stats.size;
                        fs.unlinkSync(filePath);
                        cleanedCount++;
                    }
                } catch (e) {}
            });
        } catch (e) {
            console.error('[Cleaner] Local temp directory scan error:', e.message);
        }
    }

    // 2. Clean Baileys media streams, encryption buffers & download fragments in os.tmpdir()
    if (fs.existsSync(systemTmp)) {
        try {
            const files = fs.readdirSync(systemTmp);
            const baileysPrefix = /^(?:documentMessage|videoMessage|imageMessage|audioMessage|stickerMessage|ptvMessage|baileys|whatsapp|wa-|media-|tmp-|temp-)/i;
            const tempSuffix = /(?:\.tmp|\.part|\.download|\.crdownload|-enc|-original)$/i;
            const mediaExt = /\.(?:mkv|mp4|webm|avi|mov|mp3|ogg|wav|opus|jpg|jpeg|png|webp|bin)$/i;

            files.forEach(file => {
                const isBaileysFile = baileysPrefix.test(file);
                const isTempSuffix = tempSuffix.test(file);
                const isMediaFile = mediaExt.test(file);

                // Match any temporary Baileys file, encryption buffer, or media fragment
                if (isBaileysFile || isTempSuffix || isMediaFile) {
                    const filePath = path.join(systemTmp, file);
                    try {
                        const stats = fs.statSync(filePath);
                        if (stats.isFile() && (now - stats.mtimeMs > maxAge)) {
                            cleanedBytes += stats.size;
                            fs.unlinkSync(filePath);
                            cleanedCount++;
                        }
                    } catch (e) {}
                }
            });
        } catch (e) {
            console.error('[Cleaner] System tmpdir scan error:', e.message);
        }
    }

    // Trigger V8 Garbage Collection only when forced or heap exceeds 240MB (avoids periodic event-loop stalls)
    if (global.gc && (forceAll || (process.memoryUsage().heapUsed / 1024 / 1024) > 240)) {
        try {
            global.gc();
        } catch (e) {}
    }

    if (cleanedCount > 0) {
        const mb = (cleanedBytes / (1024 * 1024)).toFixed(2);
        console.log(`⚡ Auto-Cleaner: Cleaned ${cleanedCount} temporary files (${mb} MB freed).`);
    }

    return {
        success: true,
        cleanedCount,
        cleanedBytesMB: (cleanedBytes / (1024 * 1024)).toFixed(2)
    };
}

/**
 * Unwraps nested message structures (ephemeral, viewOnce, edited, etc.)
 */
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

module.exports = {
    fastCloneMessage,
    processAndCleanMessage,
    replaceText,
    parsePatterns,
    escapeRegex,
    normalizeFancyFont,
    cleanTempFiles,
    unwrapMessage
};

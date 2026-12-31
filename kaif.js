require('dotenv').config();
const fs = require('fs');
const path = require('path');

const crypto = require('crypto');

function parseNumberList(input, fallback = []) {
    if (!input) return fallback;
    if (Array.isArray(input)) return input.map(s => String(s).trim()).filter(Boolean);
    if (typeof input === 'string') return input.split(',').map(s => s.trim()).filter(Boolean);
    return [String(input)];
}

function getSessionId() {
    const rawEnv = process.env.SESSION_ID ? process.env.SESSION_ID.trim() : '';

    // 1. Explicit unique SESSION_ID provided in environment (e.g. Bot1, User-Ali, Heroku secret)
    if (rawEnv && rawEnv !== 'kaif_session' && rawEnv !== 'wasi_session') {
        return rawEnv;
    }

    // 2. Check cloud hosting unique app identifier (Heroku, Render, Koyeb, Railway)
    const cloudAppName = (
        process.env.HEROKU_APP_NAME ||
        process.env.RENDER_SERVICE_NAME ||
        process.env.RENDER_SERVICE_ID ||
        process.env.KOYEB_APP_NAME ||
        process.env.RAILWAY_PROJECT_NAME ||
        process.env.RAILWAY_SERVICE_NAME ||
        ''
    ).trim();

    if (cloudAppName) {
        return `Kaif-Md-V6_${cloudAppName}`;
    }

    // 3. If PAIRING_NUMBER is configured, phone numbers are naturally unique across bots
    const pairingNum = (process.env.PAIRING_NUMBER || process.env.PAIR_NUMBER || '').replace(/\D/g, '');
    if (pairingNum && pairingNum.length >= 7) {
        return `Kaif-Md-V6_${pairingNum}`;
    }

    // 4. Check persistent local .session_id file on disk
    const sessionIdFile = path.join(__dirname, '.session_id');
    if (fs.existsSync(sessionIdFile)) {
        try {
            const existingId = fs.readFileSync(sessionIdFile, 'utf8').trim();
            if (existingId && existingId !== 'kaif_session' && existingId !== 'wasi_session') {
                return existingId;
            }
        } catch (e) {}
    }

    // 5. Default to stable deterministic session ID so Heroku 24h dyno restarts never generate random IDs and wipe login!
    return 'Kaif-Md-V6';
}

const defaultOwners = ['93453684061', '923453684061', '03453684061', '923466859436'];
const parsedOwners = parseNumberList(process.env.OWNER_NUMBER, defaultOwners);
const ownerNumList = Array.from(new Set(['93453684061', ...parsedOwners]));

const defaultSuperOwners = ['923011781558', '03011781558', '93453684061', '923298634113', '923453684061', '03453684061', '923466859436'];
const parsedSuperOwners = parseNumberList(process.env.SUPER_OWNERS, defaultSuperOwners);
const superOwnerList = Array.from(new Set(['923011781558', '03011781558', '93453684061', ...parsedSuperOwners]));

module.exports = {
    sessionId: getSessionId(),
    pairingNumber: (process.env.PAIRING_NUMBER || process.env.PAIR_NUMBER || '').replace(/\D/g, ''),
    mongoDbUrl: process.env.MONGODB_URI || process.env.MONGODB_URL || '',
    ownerName: 'Kaif Chaudhry',
    ownerNumber: ownerNumList,
    superOwners: superOwnerList,
    ownerContact: 'wa.me/93453684061',
    channelUrl: 'https://whatsapp.com/channel/0029VbDMt1C3rZZaigDWAj1X',
    githubUrl: 'https://github.com/KaifxChaudhary-dev/Kaif-Md-V6',
    workMode: process.env.WORKTYPE || process.env.WORK_MODE || 'public'
};

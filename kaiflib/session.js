const {
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    makeWASocket,
    Browsers,
    useMultiFileAuthState
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const config = require('../kaif');
const { useMongoDBAuthState, clearMongoDBAuthState } = require('./mongoAuth');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');

// Cache WA Web version for 6 hours so QR reset / reconnects never stall waiting on web.whatsapp.com
const DEFAULT_WA_VERSION = [2, 3000, 1043857760];
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
let versionFetchInFlight = null;

async function getFastWaWebVersion(preferInstant = false) {
    const now = Date.now();
    const isFresh = cachedWaVersion && (now - cachedWaVersionAt < 6 * 60 * 60 * 1000);
    if (isFresh) return cachedWaVersion;

    // On fast reconnects/QR resets when we already have a working version, return immediately and refresh in background
    if (preferInstant && cachedWaVersion) {
        if (!versionFetchInFlight) {
            versionFetchInFlight = fetchLatestWaWebVersion({ signal: AbortSignal.timeout(3000) })
                .then(v => {
                    if (v?.version && v.isLatest) {
                        cachedWaVersion = v.version;
                        cachedWaVersionAt = Date.now();
                    }
                })
                .catch(() => {})
                .finally(() => { versionFetchInFlight = null; });
        }
        return cachedWaVersion;
    }

    try {
        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 2500));
        const v = await Promise.race([
            fetchLatestWaWebVersion({ signal: AbortSignal.timeout(2500) }).catch(() => null),
            timeoutPromise
        ]);
        if (v && v.version) {
            cachedWaVersion = v.version;
            cachedWaVersionAt = Date.now();
            return cachedWaVersion;
        }
    } catch (e) {}

    return cachedWaVersion || DEFAULT_WA_VERSION;
}

async function kaif_connectSession(usePairingCode = false, customSessionId = null, options = {}) {
    const sessionId = customSessionId || config.sessionId || 'Kaif-Md-V6';
    console.log(`🔌 Connecting to session: ${sessionId}`);

    let state, saveCreds, cleanupAuth, flushAuth;
    let usedMongo = false;

    if (config.mongoDbUrl) {
        if (mongoose.connection.readyState !== 1) {
            let waitCount = 0;
            console.log(`⏳ Waiting up to 10s for MongoDB to connect before loading session auth state...`);
            while (mongoose.connection.readyState !== 1 && waitCount < 40) {
                await new Promise(r => setTimeout(r, 250));
                waitCount++;
            }
        }

        if (mongoose.connection.readyState === 1) {
            console.log(`💾 Using MongoDB session storage for: ${sessionId}`);
            const auth = await useMongoDBAuthState(sessionId, { skipCredsRead: !!options.skipCredsRead });
            state = auth.state;
            saveCreds = auth.saveCreds;
            cleanupAuth = auth.cleanup;
            flushAuth = auth.flushPendingWrites;
            usedMongo = true;
        } else {
            throw new Error(`MongoDB is not connected yet — deferring session [${sessionId}] startup to protect saved credentials.`);
        }
    }

    if (!usedMongo) {
        console.log(`📁 Using local multi-file session storage for: ${sessionId}`);
        const sessionPath = path.join(process.cwd(), sessionId);
        const auth = await useMultiFileAuthState(sessionPath);
        state = auth.state;
        saveCreds = auth.saveCreds;
    }

    const version = await getFastWaWebVersion(!!options.fastConnect);

    const socketOptions = {
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        browser: Browsers.ubuntu('Chrome'),
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        markOnlineOnConnect: false,
        retryRequestDelayMs: 350,
        maxMsgRetryCount: 5,
        keepAliveIntervalMs: 20000,
        connectTimeoutMs: 25000,
        defaultQueryTimeoutMs: 20000,
        ...(typeof options.getMessage === 'function' ? { getMessage: options.getMessage } : {}),
        ...(options.cachedGroupMetadata ? { cachedGroupMetadata: options.cachedGroupMetadata } : {})
    };

    const kaif_sock = makeWASocket(socketOptions);

    return { kaif_sock, saveCreds, cleanupAuth, flushAuth };
}

function kaif_normalizePhone(num) {
    if (!num) return '';
    let cleaned = String(num).replace(/\D/g, '');
    if (!cleaned) return '';
    // If local Pakistan number with leading 0 (03XXXXXXXXX -> 923XXXXXXXXX)
    if (cleaned.startsWith('0') && cleaned.length === 11) {
        cleaned = '92' + cleaned.slice(1);
    }
    // If user typed 9 instead of 92 (e.g. 93XXXXXXXXX with 11 digits where 3X is Pakistani mobile network)
    else if (/^93[0-7]\d{8}$/.test(cleaned)) {
        cleaned = '92' + cleaned.slice(1);
    }
    // If 10 digits without leading 0 or country code (3XXXXXXXXX -> 923XXXXXXXXX)
    else if (cleaned.length === 10 && cleaned.startsWith('3')) {
        cleaned = '92' + cleaned;
    }
    return cleaned;
}

async function kaif_requestPairingCode(kaif_sock, phoneNumber) {
    if (!kaif_sock) throw new Error('No active session socket to request a pairing code from.');
    if (kaif_sock.authState?.creds?.registered) {
        throw new Error('Session is already registered/connected. Pairing code is not needed.');
    }
    const cleanNumber = kaif_normalizePhone(phoneNumber);
    if (!cleanNumber || cleanNumber.length < 6) {
        throw new Error('Please provide a valid phone number with country code (e.g. 923453684061 or 03453684061).');
    }
    const code = await kaif_sock.requestPairingCode(cleanNumber);
    return code;
}

async function kaif_clearSession(customSessionId = null) {
    const sessionId = customSessionId || config.sessionId || 'Kaif-Md-V6';

    if (config.mongoDbUrl && mongoose.connection.readyState === 1) {
        try {
            await clearMongoDBAuthState(sessionId);
            console.log(`🗑️ Session cleared from MongoDB: ${sessionId}`);
        } catch (e) {
            console.error(`MongoDB clearState error: ${e.message}`);
        }
    }

    const sessionPath = path.join(process.cwd(), sessionId);
    if (fs.existsSync(sessionPath)) {
        try {
            fs.rmSync(sessionPath, { recursive: true, force: true });
            console.log(`🗑️ Local session directory cleared: ${sessionPath}`);
        } catch (err) {
            console.error(`Error deleting local session folder: ${err.message}`);
        }
    }
}

module.exports = { kaif_connectSession, kaif_clearSession, kaif_requestPairingCode, kaif_normalizePhone };
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const { BufferJSON, initAuthCreds, proto } = require('@whiskeysockets/baileys');

// Define Schema for Auth with bufferCommands: false to prevent process crash if DB disconnects
const AuthStateSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    sessionId: { type: String, required: true, index: true },
    keyId: { type: String, required: true },
    data: mongoose.Schema.Types.Mixed
}, {
    bufferCommands: false,
    autoCreate: false,
    autoIndex: false
});

let SharedAuthStateModel;
try {
    SharedAuthStateModel = mongoose.model('Kaif_AuthState');
} catch {
    SharedAuthStateModel = mongoose.model('Kaif_AuthState', AuthStateSchema, 'kaif_authstates');
}

// Registry of flush handlers for active sessions (used during Heroku graceful shutdown & socket teardown)
const activeFlushFunctions = new Set();
const activeSessionCleanups = new Map();
// Last known registered creds in RAM + local disk backup so transient MongoDB timeouts NEVER reset a paired session
const lastKnownCredsBySession = new Map();

const MAX_KEY_CACHE_SIZE = 5000;
const DB_OP_TIMEOUT_MS = 10000;
const CREDS_BACKUP_DIR = path.join(process.cwd(), 'data');

function getCredsBackupFile(sessionId) {
    const safeId = String(sessionId || 'Kaif-Md-V6').replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(CREDS_BACKUP_DIR, `auth_creds_${safeId}.json`);
}

function saveCredsBackup(sessionId, creds) {
    if (!sessionId || !creds || !creds.registered) return;
    lastKnownCredsBySession.set(sessionId, creds);
    try {
        if (!fs.existsSync(CREDS_BACKUP_DIR)) {
            fs.mkdirSync(CREDS_BACKUP_DIR, { recursive: true });
        }
        fs.writeFileSync(getCredsBackupFile(sessionId), JSON.stringify(creds, BufferJSON.replacer), 'utf8');
    } catch (e) {}
}

function loadCredsBackup(sessionId) {
    if (!sessionId) return null;
    if (lastKnownCredsBySession.has(sessionId)) {
        return lastKnownCredsBySession.get(sessionId);
    }
    try {
        const file = getCredsBackupFile(sessionId);
        if (fs.existsSync(file)) {
            const raw = fs.readFileSync(file, 'utf8');
            const parsed = JSON.parse(raw, BufferJSON.reviver);
            if (parsed && parsed.registered) {
                lastKnownCredsBySession.set(sessionId, parsed);
                return parsed;
            }
        }
    } catch (e) {}
    return null;
}

function deleteCredsBackup(sessionId) {
    lastKnownCredsBySession.delete(sessionId);
    try {
        const file = getCredsBackupFile(sessionId);
        if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (e) {}
}

async function flushAllPendingAuth() {
    console.log(`💾 [MongoAuth] Flushing pending writes for ${activeFlushFunctions.size} active auth instances...`);
    const promises = [];
    for (const flush of activeFlushFunctions) {
        promises.push(flush().catch(() => {}));
    }
    await Promise.all(promises);
}

async function clearMongoDBAuthState(sessionId = 'Kaif-Md-V6') {
    deleteCredsBackup(sessionId);
    if (activeSessionCleanups.has(sessionId)) {
        try {
            const oldCleanup = activeSessionCleanups.get(sessionId);
            await oldCleanup({ skipFlush: true });
        } catch (e) {}
    }
    try {
        if (mongoose.connection.readyState === 1) {
            await SharedAuthStateModel.deleteMany({ sessionId }).maxTimeMS(DB_OP_TIMEOUT_MS);
        }
    } catch (error) {
        console.error('Error clearing auth state from DB:', error.message);
    }
}

const useMongoDBAuthState = async (sessionId = 'Kaif-Md-V6', options = {}) => {
    // Flush & clean up previous instance if this session is being reinitialized (NEVER drop pending Signal keys!)
    if (activeSessionCleanups.has(sessionId)) {
        try {
            const oldCleanup = activeSessionCleanups.get(sessionId);
            await oldCleanup({ skipFlush: !!options.skipCredsRead });
        } catch (e) {}
    }

    if (options.skipCredsRead) {
        deleteCredsBackup(sessionId);
    }

    // Fast In-Memory Cache for 0ms Auth Key Access (Instance Scoped, bounded LRU)
    const keyCache = new Map();
    const setKeyCache = (key, val) => {
        if (keyCache.has(key)) {
            keyCache.delete(key);
        }
        keyCache.set(key, val);
        if (keyCache.size > MAX_KEY_CACHE_SIZE) {
            for (const oldKey of keyCache.keys()) {
                if (oldKey === 'creds') continue;
                keyCache.delete(oldKey);
                if (keyCache.size <= MAX_KEY_CACHE_SIZE) break;
            }
        }
    };

    // Persistent write-buffer to prevent Signal ratchet key loss during brief MongoDB drops
    const pendingWrites = new Map();
    let credsDirty = false;
    let credsReFlushNeeded = false;
    let credsTimer = null;
    let isWritingCreds = false;
    let activeSessionMarked = false;

    if (mongoose.connection.readyState !== 1) {
        let waitCount = 0;
        while (mongoose.connection.readyState !== 1 && waitCount < 25) {
            await new Promise(resolve => setTimeout(resolve, 250));
            waitCount++;
        }
    }

    const AuthState = SharedAuthStateModel;

    const flushCredsNow = async () => {
        if (!credsDirty && !pendingWrites.has('creds')) return;
        const latestCreds = keyCache.get('creds') || pendingWrites.get('creds') || lastKnownCredsBySession.get(sessionId);
        if (!latestCreds) return;
        if (latestCreds.registered) {
            saveCredsBackup(sessionId, latestCreds);
        }
        if (mongoose.connection.readyState !== 1) {
            pendingWrites.set('creds', latestCreds);
            return;
        }
        if (isWritingCreds) {
            credsReFlushNeeded = true;
            return;
        }
        isWritingCreds = true;
        credsDirty = false;
        try {
            const stringifiedData = JSON.stringify(latestCreds, BufferJSON.replacer);
            const docId = `${sessionId}:creds`;
            await AuthState.updateOne(
                { _id: docId },
                { $set: { _id: docId, sessionId, keyId: 'creds', data: stringifiedData } },
                { upsert: true }
            ).maxTimeMS(DB_OP_TIMEOUT_MS);
            pendingWrites.delete('creds');
        } catch (error) {
            credsDirty = true;
            pendingWrites.set('creds', latestCreds);
            console.error('Error writing auth creds to DB (queued for retry):', error.message);
        } finally {
            isWritingCreds = false;
            if (credsReFlushNeeded) {
                credsReFlushNeeded = false;
                credsDirty = true;
                flushCredsNow().catch(() => {});
            }
        }
    };

    const flushPendingWrites = async () => {
        if (credsTimer) {
            clearTimeout(credsTimer);
            credsTimer = null;
            credsDirty = true;
        }
        if (credsDirty || pendingWrites.has('creds')) {
            await flushCredsNow();
        }
        if (mongoose.connection.readyState !== 1 || pendingWrites.size === 0) return;
        const entries = Array.from(pendingWrites.entries()).filter(([id]) => id !== 'creds');
        if (entries.length === 0) return;
        const bulkOps = [];
        for (const [id, data] of entries) {
            const docId = `${sessionId}:${id}`;
            if (data === null) {
                bulkOps.push({ deleteOne: { filter: { _id: docId } } });
            } else {
                const stringifiedData = JSON.stringify(data, BufferJSON.replacer);
                bulkOps.push({
                    updateOne: {
                        filter: { _id: docId },
                        update: { $set: { _id: docId, sessionId, keyId: id, data: stringifiedData } },
                        upsert: true
                    }
                });
            }
        }
        try {
            if (bulkOps.length > 0) {
                await AuthState.bulkWrite(bulkOps, { ordered: false });
            }
            for (const [id] of entries) {
                pendingWrites.delete(id);
            }
        } catch (e) {
            // Keep in pendingWrites to retry on next cycle
        }
    };

    activeFlushFunctions.add(flushPendingWrites);

    const flushInterval = setInterval(flushPendingWrites, 8000);
    if (flushInterval.unref) flushInterval.unref();

    let isCleanedUp = false;
    const cleanup = async (cleanupOpts = {}) => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        clearInterval(flushInterval);
        if (credsTimer) {
            clearTimeout(credsTimer);
            credsTimer = null;
            credsDirty = true;
        }
        if (!cleanupOpts.skipFlush) {
            try {
                await flushPendingWrites();
            } catch (e) {}
        }
        activeFlushFunctions.delete(flushPendingWrites);
        if (activeSessionCleanups.get(sessionId) === cleanup) {
            activeSessionCleanups.delete(sessionId);
        }
        keyCache.clear();
    };
    activeSessionCleanups.set(sessionId, cleanup);

    const writeData = async (data, id) => {
        setKeyCache(id, data);
        if (id === 'creds') {
            if (data?.registered) {
                saveCredsBackup(sessionId, data);
            }
            // Persist immediately during pairing; coalesce rapid ratchet bursts (800ms) once registered
            if (!data?.registered) {
                credsDirty = true;
                return flushCredsNow();
            }
            credsDirty = true;
            if (!credsTimer) {
                credsTimer = setTimeout(() => {
                    credsTimer = null;
                    flushCredsNow().catch(() => {});
                }, 800);
                if (credsTimer.unref) credsTimer.unref();
            }
            return;
        }
        if (mongoose.connection.readyState !== 1) {
            pendingWrites.set(id, data);
            return;
        }
        try {
            const stringifiedData = JSON.stringify(data, BufferJSON.replacer);
            const docId = `${sessionId}:${id}`;
            await AuthState.updateOne(
                { _id: docId },
                { $set: { _id: docId, sessionId, keyId: id, data: stringifiedData } },
                { upsert: true }
            ).maxTimeMS(DB_OP_TIMEOUT_MS);
            pendingWrites.delete(id);
        } catch (error) {
            pendingWrites.set(id, data);
            console.error('Error writing auth state to DB (queued for retry):', error.message);
        }
    };

    const readDataWithStatus = async (id) => {
        if (keyCache.has(id)) {
            return { found: true, value: keyCache.get(id), dbError: false };
        }
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                if (mongoose.connection.readyState !== 1) {
                    throw new Error('MongoDB connection not ready');
                }
                const docId = `${sessionId}:${id}`;
                const result = await AuthState.findById(docId).maxTimeMS(DB_OP_TIMEOUT_MS).lean();
                if (result && result.data) {
                    const parsed = typeof result.data === 'string'
                        ? JSON.parse(result.data, BufferJSON.reviver)
                        : JSON.parse(JSON.stringify(result.data, BufferJSON.replacer), BufferJSON.reviver);
                    setKeyCache(id, parsed);
                    return { found: true, value: parsed, dbError: false };
                }
                return { found: false, value: null, dbError: false };
            } catch (error) {
                lastErr = error;
                if (attempt < 3) {
                    await new Promise(r => setTimeout(r, attempt * 450));
                }
            }
        }
        console.error(`Error reading auth state [${id}] from DB after 3 attempts:`, lastErr?.message);
        return { found: false, value: null, dbError: true };
    };

    let creds = null;
    if (!options.skipCredsRead) {
        const credsRead = await readDataWithStatus('creds');
        if (credsRead.found && credsRead.value) {
            creds = credsRead.value;
            if (creds.registered) saveCredsBackup(sessionId, creds);
        } else {
            const backupCreds = loadCredsBackup(sessionId);
            if (backupCreds) {
                console.warn(`🛡️ [MongoAuth] Restored registered creds for [${sessionId}] from local backup!`);
                creds = backupCreds;
                credsDirty = true;
                flushCredsNow().catch(() => {});
            } else if (credsRead.dbError) {
                // CRITICAL: Never silently fall back to initAuthCreds() on a transient DB error, or it will unpair the bot!
                await cleanup({ skipFlush: true });
                throw new Error(`MongoDB temporarily unreachable while loading credentials for ${sessionId}`);
            }
        }
    }
    if (!creds) {
        creds = initAuthCreds();
    }
    setKeyCache('creds', creds);

    const clearAllData = async () => {
        deleteCredsBackup(sessionId);
        keyCache.clear();
        pendingWrites.clear();
        credsDirty = false;
        activeSessionMarked = false;
        try {
            if (mongoose.connection.readyState !== 1) return;
            await AuthState.deleteMany({ sessionId }).maxTimeMS(DB_OP_TIMEOUT_MS);
        } catch (error) {
            console.error('Error clearing auth state from DB:', error.message);
        }
    };

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    const missingIds = [];

                    for (const id of ids) {
                        const key = `${type}-${id}`;
                        if (keyCache.has(key)) {
                            let value = keyCache.get(key);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            data[id] = value;
                        } else if (pendingWrites.has(key)) {
                            let value = pendingWrites.get(key);
                            if (value) setKeyCache(key, value);
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            data[id] = value;
                        } else {
                            missingIds.push(id);
                        }
                    }

                    if (missingIds.length > 0) {
                        if (mongoose.connection.readyState === 1) {
                            try {
                                const docIds = missingIds.map(id => `${sessionId}:${type}-${id}`);
                                const docs = await AuthState.find({ _id: { $in: docIds } }).maxTimeMS(DB_OP_TIMEOUT_MS).lean();
                                const docMap = new Map();
                                for (const doc of docs) {
                                    if (doc && doc.keyId && doc.data) {
                                        try {
                                            const parsed = typeof doc.data === 'string'
                                                ? JSON.parse(doc.data, BufferJSON.reviver)
                                                : JSON.parse(JSON.stringify(doc.data, BufferJSON.replacer), BufferJSON.reviver);
                                            docMap.set(doc.keyId, parsed);
                                            setKeyCache(doc.keyId, parsed);
                                        } catch (e) {}
                                    }
                                }

                                for (const id of missingIds) {
                                    const key = `${type}-${id}`;
                                    let value = docMap.get(key) || null;
                                    if (type === 'app-state-sync-key' && value) {
                                        value = proto.Message.AppStateSyncKeyData.fromObject(value);
                                    }
                                    data[id] = value;
                                }
                            } catch (err) {
                                console.error('Error fetching batch keys from MongoDB:', err.message);
                                for (const id of missingIds) {
                                    data[id] = null;
                                }
                            }
                        } else {
                            for (const id of missingIds) {
                                data[id] = null;
                            }
                        }
                    }

                    return data;
                },
                set: async (data) => {
                    const bulkOps = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            const docId = `${sessionId}:${key}`;

                            if (value) {
                                setKeyCache(key, value);
                                pendingWrites.delete(key);
                                const stringifiedData = JSON.stringify(value, BufferJSON.replacer);
                                bulkOps.push({
                                    updateOne: {
                                        filter: { _id: docId },
                                        update: { $set: { _id: docId, sessionId, keyId: key, data: stringifiedData } },
                                        upsert: true
                                    }
                                });
                            } else {
                                keyCache.delete(key);
                                pendingWrites.delete(key);
                                bulkOps.push({
                                    deleteOne: { filter: { _id: docId } }
                                });
                            }
                        }
                    }

                    if (bulkOps.length > 0) {
                        const queueFailedOps = () => {
                            for (const op of bulkOps) {
                                if (op.updateOne) {
                                    const k = op.updateOne.update.$set.keyId;
                                    pendingWrites.set(k, JSON.parse(op.updateOne.update.$set.data, BufferJSON.reviver));
                                } else if (op.deleteOne) {
                                    const k = op.deleteOne.filter._id.replace(`${sessionId}:`, '');
                                    pendingWrites.set(k, null);
                                }
                            }
                        };
                        if (mongoose.connection.readyState === 1) {
                            try {
                                await AuthState.bulkWrite(bulkOps, { ordered: false });
                            } catch (err) {
                                console.error('Error bulk writing auth keys to DB:', err.message);
                                queueFailedOps();
                            }
                        } else {
                            queueFailedOps();
                        }
                    }
                }
            }
        },
        saveCreds: async () => {
            if (creds && creds.registered && !activeSessionMarked) {
                activeSessionMarked = true;
                try {
                    const { kaif_setActiveSession } = require('./database');
                    kaif_setActiveSession(sessionId).catch(() => {});
                } catch (e) {}
            }
            return writeData(creds, 'creds');
        },
        clearState: clearAllData,
        flushPendingWrites,
        cleanup
    };
};

module.exports = { useMongoDBAuthState, flushAllPendingAuth, clearMongoDBAuthState };

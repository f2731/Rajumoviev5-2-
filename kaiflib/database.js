const dns = require('dns');
try { dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1', '1.0.0.1']); } catch (e) {}
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

// SCHEMAS (Shared Collections Architecture)
const kaif_toggleSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    jid: { type: String, required: true },
    command: { type: String, required: true },
    isEnabled: { type: Boolean, default: true }
});
kaif_toggleSchema.index({ sessionId: 1, jid: 1, command: 1 }, { unique: true });

const kaif_userSettingsSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    jid: { type: String, required: true },
    autoStatusSeen: { type: Boolean, default: false },
    autoStatusReact: { type: Boolean, default: false },
    autoStatusMessage: { type: Boolean, default: false },
    autoTyping: { type: Boolean, default: false },
    autoRecording: { type: Boolean, default: false },
    autoViewOnce: { type: Boolean, default: false }
});
kaif_userSettingsSchema.index({ sessionId: 1, jid: 1 }, { unique: true });

const kaif_autoReplySchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    trigger: { type: String, required: true },
    reply: { type: String, required: true }
});

const kaif_rankSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    jid: { type: String, required: true },
    xp: { type: Number, default: 0 },
    level: { type: Number, default: 0 },
    role: { type: String, default: 'Novice' }
});
kaif_rankSchema.index({ sessionId: 1, jid: 1 }, { unique: true });

const kaif_sessionIndexSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, unique: true },
    createdAt: { type: Date, default: Date.now }
});

const kaif_bgmSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    trigger: { type: String, required: true },
    audioUrl: { type: String, required: true },
    mimetype: { type: String, default: 'audio/mp4' }
});

const kaif_bgmConfigSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', unique: true },
    isEnabled: { type: Boolean, default: true }
});

const kaif_mentionSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', index: true },
    type: { type: String, default: 'text' },
    content: { type: String, required: true },
    mimetype: { type: String }
});

const kaif_mentionConfigSchema = new mongoose.Schema({
    sessionId: { type: String, default: 'Kaif-Md-V6', unique: true },
    isEnabled: { type: Boolean, default: true }
});

const kaif_botConfigSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, unique: true, default: 'Kaif-Md-V6' },
    prefix: { type: String, default: '.' },
    menuImage: { type: String, default: '' },
    autoRead: { type: Boolean, default: false },
    autoRejectCall: { type: Boolean, default: false },
    autoWelcome: { type: Boolean, default: false },
    autoGoodbye: { type: Boolean, default: false },
    welcomeMessage: { type: String, default: '' },
    goodbyeMessage: { type: String, default: '' },
    ownerName: { type: String, default: 'Kaif' },
    ownerNumber: { type: String, default: '' },
    ownerJid: { type: String, default: '' },
    sudo: { type: [String], default: [] },
    autoStatusSeen: { type: Boolean, default: false },
    autoStatusReact: { type: Boolean, default: false },
    autoStatusSave: { type: Boolean, default: false },
    antiDelete: { type: Boolean, default: false },
    autoViewOnce: { type: Boolean, default: true },
    antiViewOnce: { type: Boolean, default: true },
    newsletterJid: { type: String, default: '120363419652241844@newsletter' },
    newsletterName: { type: String, default: 'KAIF-MD-V6 VIP' },
    workMode: { type: String, default: 'public' }
});

const kaif_groupSettingsSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, default: 'Kaif-Md-V6' },
    jid: { type: String, required: true },
    antilink: { type: Boolean, default: false },
    antilinkMode: { type: String, default: 'delete' },
    antilinkWarnings: { type: Map, of: Number, default: {} },
    antilinkMaxWarnings: { type: Number, default: 3 },
    antilinkWhitelist: { type: [String], default: [] },
    antidelete: { type: Boolean, default: false },
    antideleteDestination: { type: String, default: 'group' },
    autoForward: { type: Boolean, default: false },
    autoForwardTargets: { type: [String], default: [] },
    autoForwardTimestamp: { type: Boolean, default: false },
    autoForwardCaption: { type: String, default: '' },
    autoForwardReplacements: { type: [{ pattern: String, replacement: String }], default: [] },
    welcome: { type: Boolean, default: false },
    goodbye: { type: Boolean, default: false }
});
kaif_groupSettingsSchema.index({ sessionId: 1, jid: 1 }, { unique: true });

const kaif_globalAutoForwardSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, unique: true, default: 'Kaif-Md-V6' },
    enabled: { type: Boolean, default: false },
    sourceJids: { type: [String], default: [] },
    targetJids: { type: [String], default: [] },
    autoForwardTimestamp: { type: Boolean, default: false },
    forwardPicture: { type: Boolean, default: true },
    forwardVideo: { type: Boolean, default: true },
    forwardAudio: { type: Boolean, default: true },
    forwardDocument: { type: Boolean, default: true },
    forwardSticker: { type: Boolean, default: true },
    forwardText: { type: Boolean, default: true },
    applyTextChanger: { type: Boolean, default: true },
    routingMode: { type: String, default: 'broadcast' },
    movieSenderName: { type: String, default: 'Send By Kaif (03466859436)' },
    movieForwardEnabled: { type: Boolean, default: false },
    movieForwardSources: { type: [String], default: [] },
    movieForwardTargets: { type: [String], default: [] },
    movieForwardPic: { type: Boolean, default: true },
    movieForwardDoc: { type: Boolean, default: true },
    movieForwardTrailer: { type: Boolean, default: true },
    oldTextRegex: { type: [String], default: [] },
    newText: { type: String, default: '' },
    replaceRules: {
        type: [{
            old: { type: String, default: '' },
            new: { type: String, default: '' }
        }],
        default: []
    },
    createdAt: { type: Date, default: Date.now }
});

// Message Store Schema with 6-Hour Strict TTL Expiration (21600 seconds)
const kaif_messageStoreSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, default: 'Kaif-Md-V6', index: true },
    msgId: { type: String, required: true },
    remoteJid: { type: String, required: true },
    sender: { type: String, required: true },
    body: { type: String, default: '' },
    fullMsgData: { type: mongoose.Schema.Types.Mixed },
    createdAt: { type: Date, default: Date.now, expires: 21600 }
});
kaif_messageStoreSchema.index({ sessionId: 1, msgId: 1 }, { unique: true });

// Helper to get or register a singleton model
function getOrRegisterModel(modelName, schema, collectionName) {
    try {
        return mongoose.model(modelName);
    } catch {
        return mongoose.model(modelName, schema, collectionName);
    }
}

// 13 Fixed Static Shared Models
const ToggleModel = getOrRegisterModel('Kaif_Toggle', kaif_toggleSchema, 'kaif_toggles');
const UserSettingsModel = getOrRegisterModel('Kaif_UserSettings', kaif_userSettingsSchema, 'kaif_usersettings');
const AutoReplyModel = getOrRegisterModel('Kaif_AutoReply', kaif_autoReplySchema, 'kaif_autoreplies');
const SessionIndexModel = getOrRegisterModel('Kaif_SessionIndex', kaif_sessionIndexSchema, 'kaif_sessionindices');
const BgmModel = getOrRegisterModel('Kaif_Bgm', kaif_bgmSchema, 'kaif_bgms');
const BgmConfigModel = getOrRegisterModel('Kaif_BgmConfig', kaif_bgmConfigSchema, 'kaif_bgmconfigs');
const MentionModel = getOrRegisterModel('Kaif_Mention', kaif_mentionSchema, 'kaif_mentions');
const MentionConfigModel = getOrRegisterModel('Kaif_MentionConfig', kaif_mentionConfigSchema, 'kaif_mentionconfigs');
const BotConfigModel = getOrRegisterModel('Kaif_BotConfig', kaif_botConfigSchema, 'kaif_botconfigs');
const GroupSettingsModel = getOrRegisterModel('Kaif_GroupSettings', kaif_groupSettingsSchema, 'kaif_groupsettings');
const GlobalAutoForwardModel = getOrRegisterModel('Kaif_GlobalAutoForward', kaif_globalAutoForwardSchema, 'kaif_globalautoforwards');
const RankModel = getOrRegisterModel('Kaif_Rank', kaif_rankSchema, 'kaif_ranks');
const MessageStoreModel = getOrRegisterModel('Kaif_MessageStore', kaif_messageStoreSchema, 'kaif_messagestores');

let isConnected = false;
let activeMongoUrl = '';
let reconnectTimer = null;

const BACKUP_DIR = path.join(process.cwd(), 'data');
const BACKUP_FILE = path.join(BACKUP_DIR, 'kaif_config.json');

function ensureBackupDir() {
    try {
        if (!fs.existsSync(BACKUP_DIR)) {
            fs.mkdirSync(BACKUP_DIR, { recursive: true });
        }
    } catch (e) {}
}

function loadAllLocalBackups() {
    try {
        ensureBackupDir();
        if (fs.existsSync(BACKUP_FILE)) {
            const raw = fs.readFileSync(BACKUP_FILE, 'utf8');
            return JSON.parse(raw) || {};
        }
    } catch (e) {}
    return {};
}

function saveLocalBackup(sessionId, sectionKey, data) {
    if (!sessionId || !data) return;
    try {
        ensureBackupDir();
        const all = loadAllLocalBackups();
        if (!all[sessionId]) all[sessionId] = {};
        all[sessionId][sectionKey] = { ...(all[sessionId][sectionKey] || {}), ...data };
        fs.writeFileSync(BACKUP_FILE, JSON.stringify(all, null, 2), 'utf8');
    } catch (e) {
        console.error('Failed to save local config backup:', e.message);
    }
}

function getLocalBackup(sessionId, sectionKey) {
    if (!sessionId) return null;
    const all = loadAllLocalBackups();
    return all[sessionId]?.[sectionKey] || null;
}

function normalizeMongoUri(uri) {
    if (!uri) return '';
    let clean = uri.trim();
    if (clean.includes('mongodb.net/?') || clean.endsWith('mongodb.net/')) {
        clean = clean.replace(/mongodb\.net\/\??/, 'mongodb.net/kaif_md_v6?');
    }
    if (!clean.includes('retryWrites=')) {
        clean += (clean.includes('?') ? '&' : '?') + 'retryWrites=true&w=majority';
    }
    return clean;
}

async function kaif_syncBackupToMongo() {
    if (!isConnected) return;
    try {
        const all = loadAllLocalBackups();
        for (const [sessId, data] of Object.entries(all)) {
            if (data.botConfig) {
                await BotConfigModel.findOneAndUpdate(
                    { sessionId: sessId },
                    { $set: data.botConfig },
                    { upsert: true }
                );
            }
            if (data.globalForward) {
                await GlobalAutoForwardModel.findOneAndUpdate(
                    { sessionId: sessId },
                    { $set: data.globalForward },
                    { upsert: true }
                );
            }
        }
    } catch (e) {
        console.warn('⚠️ Sync backup to Mongo notice:', e.message);
    }
}

// ⚡ IN-MEMORY CACHES FOR 0MS INSTANT SPEED
const botConfigCache = new Map();
const globalForwardCache = new Map();
const groupSettingsCache = new Map();

function getModel(sessionId, type) {
    const targetType = type || sessionId;
    switch (targetType) {
        case 'Toggle': return ToggleModel;
        case 'UserSettings': return UserSettingsModel;
        case 'AutoReply': return AutoReplyModel;
        case 'SessionIndex': return SessionIndexModel;
        case 'Bgm': return BgmModel;
        case 'BgmConfig': return BgmConfigModel;
        case 'Mention': return MentionModel;
        case 'MentionConfig': return MentionConfigModel;
        case 'BotConfig': return BotConfigModel;
        case 'GroupSettings': return GroupSettingsModel;
        case 'GlobalAutoForward': return GlobalAutoForwardModel;
        case 'Rank': return RankModel;
        case 'MessageStore': return MessageStoreModel;
        default: throw new Error(`Unknown model type: ${targetType}`);
    }
}

async function kaif_cleanupOldCollections() {
    try {
        if (!mongoose.connection || !mongoose.connection.db) return;
        const collections = await mongoose.connection.db.listCollections().toArray();
        const preservedCollections = [
            'kaif_authstates', 'kaif_botconfigs', 'kaif_groupsettings',
            'kaif_globalautoforwards', 'kaif_messagestores', 'kaif_toggles',
            'kaif_usersettings', 'kaif_autoreplies', 'kaif_sessionindices',
            'kaif_bgms', 'kaif_bgmconfigs', 'kaif_mentions', 'kaif_mentionconfigs', 'kaif_ranks'
        ];

        const legacyCollections = collections.filter(c => {
            const name = c.name;
            if (preservedCollections.includes(name)) return false;
            if (name.startsWith('system.')) return false;
            return true;
        });

        if (legacyCollections.length > 0) {
            console.log(`🧹 Cleaning up ${legacyCollections.length} legacy dynamic collections to restore Atlas quota...`);
            let droppedCount = 0;
            for (const col of legacyCollections) {
                try {
                    await mongoose.connection.db.collection(col.name).drop();
                    droppedCount++;
                } catch (err) {}
            }
            console.log(`✅ Successfully removed ${droppedCount} orphaned collections. MongoDB Atlas quota restored!`);
        }
    } catch (e) {
        console.warn('⚠️ Legacy collection cleanup notice:', e.message);
    }
}

let didCleanupLegacyCollections = false;

async function kaif_connectDatabase(mongoDbUrl) {
    if (!mongoDbUrl) return false;
    activeMongoUrl = mongoDbUrl;
    const cleanUrl = normalizeMongoUri(mongoDbUrl);

    try {
        if (mongoose.connection.readyState === 1) {
            isConnected = true;
            return true;
        }

        await mongoose.connect(cleanUrl, {
            serverSelectionTimeoutMS: 8000,
            socketTimeoutMS: 25000,
            connectTimeoutMS: 10000,
            heartbeatFrequencyMS: 10000,
            maxPoolSize: 10
        });
        isConnected = true;
        console.log('✅ Kaif Bot: Connected to MongoDB successfully!');
        
        // Clear startup fallback caches so live MongoDB documents are immediately loaded
        globalForwardCache.clear();
        botConfigCache.clear();
        groupSettingsCache.clear();
        if (typeof global.invalidateConfigCaches === 'function') {
            global.invalidateConfigCaches();
        }

        // Sync local backups and clean legacy collections once on startup (don't block or repeat on reconnects)
        kaif_syncBackupToMongo().catch(() => {});
        if (!didCleanupLegacyCollections) {
            didCleanupLegacyCollections = true;
            kaif_cleanupOldCollections().catch(() => {});
        }
        return true;
    } catch (e) {
        if (e.message && e.message.includes('ENOTFOUND')) {
            console.error(`❌ MongoDB Connection Error: DNS host not found (${e.message}). Check if your cluster is paused or deleted in MongoDB Atlas, or check the URI for typos.`);
        } else {
            console.error('❌ MongoDB Connection Error:', e.message);
        }
        isConnected = false;
        scheduleMongoReconnect();
        return false;
    }
}

mongoose.connection.on('connected', () => {
    isConnected = true;
    reconnectAttempts = 0;
    console.log('🟢 [MongoDB] State: CONNECTED');
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    kaif_syncBackupToMongo();
});

mongoose.connection.on('disconnected', () => {
    isConnected = false;
    console.warn('🟡 [MongoDB] State: DISCONNECTED. Auto-reconnecting in background...');
    scheduleMongoReconnect();
});

mongoose.connection.on('error', (err) => {
    isConnected = false;
    console.warn(`🔴 [MongoDB] State ERROR: ${err.message}. Retrying in background...`);
    scheduleMongoReconnect();
});

let reconnectAttempts = 0;
function scheduleMongoReconnect() {
    if (reconnectTimer || !activeMongoUrl) return;
    reconnectAttempts++;
    const delay = reconnectAttempts <= 2 ? 15000 : 30000;
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (mongoose.connection.readyState !== 1) {
            console.log(`🔄 [MongoDB] Retrying database connection in background (attempt #${reconnectAttempts})...`);
            await kaif_connectDatabase(activeMongoUrl);
        }
    }, delay);
}

function kaif_isDbConnected() {
    return (mongoose.connection && mongoose.connection.readyState === 1);
}

async function kaif_getBotConfig(sessionId) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    if (botConfigCache.has(sessionId)) {
        return botConfigCache.get(sessionId);
    }

    const localBackup = getLocalBackup(sessionId, 'botConfig');
    const defaultCfg = localBackup || { sessionId, antiDelete: false, autoStatusSeen: false, autoStatusReact: false, workMode: 'public' };

    if (!isConnected) {
        botConfigCache.set(sessionId, defaultCfg);
        return defaultCfg;
    }
    try {
        const Model = BotConfigModel;
        let config = await Model.findOne({ sessionId });
        if (!config) {
            config = await Model.create(defaultCfg);
        }
        const plainObj = config.toObject();
        botConfigCache.set(sessionId, plainObj);
        saveLocalBackup(sessionId, 'botConfig', plainObj);
        return plainObj;
    } catch (e) {
        console.error('DB Error getBotConfig:', e);
        return defaultCfg;
    }
}

async function kaif_updateBotConfig(sessionId, updates) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    const current = botConfigCache.get(sessionId) || getLocalBackup(sessionId, 'botConfig') || {};
    const merged = { ...current, ...updates, sessionId };
    botConfigCache.set(sessionId, merged);
    saveLocalBackup(sessionId, 'botConfig', merged);

    if (isConnected) {
        try {
            const Model = BotConfigModel;
            const updated = await Model.findOneAndUpdate(
                { sessionId },
                { $set: merged },
                { upsert: true, new: true }
            );
            if (updated) {
                const plainObj = updated.toObject();
                botConfigCache.set(sessionId, plainObj);
                saveLocalBackup(sessionId, 'botConfig', plainObj);
            }
        } catch (e) {
            console.error('DB Error updateBotConfig:', e);
        }
    }

    if (typeof global.invalidateConfigCaches === 'function') {
        global.invalidateConfigCaches(sessionId);
    }
    if (typeof global.broadcastLog === 'function') {
        global.broadcastLog('config_updated', 'Configuration updated');
    }
    return true;
}

async function kaif_saveMessage(sessionId, msgData) {
    if (!isConnected || !msgData?.msgId) return false;
    sessionId = sessionId || 'Kaif-Md-V6';
    try {
        const Model = MessageStoreModel;
        await Model.updateOne(
            { sessionId, msgId: msgData.msgId },
            { $set: { ...msgData, sessionId, createdAt: new Date() } },
            { upsert: true }
        ).maxTimeMS(5000);
        return true;
    } catch (e) {
        return false;
    }
}

async function kaif_getMessage(sessionId, msgId) {
    if (!isConnected || !msgId) return null;
    sessionId = sessionId || 'Kaif-Md-V6';
    try {
        const Model = MessageStoreModel;
        const msg = await Model.findOne({ sessionId, msgId }).maxTimeMS(5000).lean();
        return msg;
    } catch (e) {
        return null;
    }
}

async function kaif_purgeOldMessages(sessionId, hours = 6) {
    if (!isConnected) return 0;
    sessionId = sessionId || 'Kaif-Md-V6';
    try {
        const Model = MessageStoreModel;
        const cutoff = new Date(Date.now() - (hours * 60 * 60 * 1000));
        const result = await Model.deleteMany({ sessionId, createdAt: { $lt: cutoff } });
        return result.deletedCount || 0;
    } catch (e) {
        console.error('DB Purge Old Messages Error:', e.message);
        return 0;
    }
}

async function kaif_getGroupSettings(sessionId, jid) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    const cacheKey = `${sessionId}_${jid}`;
    if (groupSettingsCache.has(cacheKey)) {
        return groupSettingsCache.get(cacheKey);
    }
    if (!isConnected) return null;
    try {
        const Model = GroupSettingsModel;
        let settings = await Model.findOne({ sessionId, jid });
        if (!settings) {
            settings = await Model.create({ sessionId, jid });
        }
        const plainObj = settings.toObject();
        groupSettingsCache.set(cacheKey, plainObj);
        return plainObj;
    } catch (e) {
        console.error('DB Error getGroupSettings:', e);
        return null;
    }
}

async function kaif_updateGroupSettings(sessionId, jid, updates) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    const cacheKey = `${sessionId}_${jid}`;
    if (groupSettingsCache.has(cacheKey)) {
        const current = groupSettingsCache.get(cacheKey) || {};
        groupSettingsCache.set(cacheKey, { ...current, ...updates, sessionId, jid });
    }
    if (!isConnected) return false;
    try {
        const Model = GroupSettingsModel;
        const updated = await Model.findOneAndUpdate(
            { sessionId, jid },
            { $set: { ...updates, sessionId, jid } },
            { upsert: true, new: true }
        );
        if (updated) groupSettingsCache.set(cacheKey, updated.toObject());
        return true;
    } catch (e) {
        console.error('DB Error updateGroupSettings:', e);
        return false;
    }
}

async function kaif_getGlobalAutoForward(sessionId) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    if (globalForwardCache.has(sessionId)) {
        const cached = globalForwardCache.get(sessionId);
        if (!cached.replaceRules || !cached.replaceRules.length) {
            if (cached.oldTextRegex && cached.oldTextRegex.length) {
                cached.replaceRules = cached.oldTextRegex.map(old => ({ old, new: cached.newText || '' }));
            } else {
                cached.replaceRules = [];
            }
        }
        if (!Array.isArray(cached.movieForwardSources)) cached.movieForwardSources = [];
        return cached;
    }

    // Check local JSON backup for persistence
    const local = getLocalBackup(sessionId, 'globalForward');
    if (local) {
        if (!local.replaceRules || !local.replaceRules.length) {
            if (local.oldTextRegex && local.oldTextRegex.length) {
                local.replaceRules = local.oldTextRegex.map(old => ({ old, new: local.newText || '' }));
            } else {
                local.replaceRules = [];
            }
        }
        if (!Array.isArray(local.movieForwardSources)) local.movieForwardSources = [];
        globalForwardCache.set(sessionId, local);
        if (isConnected) {
            GlobalAutoForwardModel.findOneAndUpdate({ sessionId }, { $set: local }, { upsert: true }).catch(() => {});
        }
        return local;
    }

    if (!isConnected) {
        const oldPatterns = process.env.OLD_TEXT_REGEX ? process.env.OLD_TEXT_REGEX.split(',').map(s => s.trim()).filter(Boolean) : [];
        const newTxt = process.env.NEW_TEXT || "";
        let rules = [];
        if (process.env.REPLACE_RULES_JSON) {
            try { rules = JSON.parse(process.env.REPLACE_RULES_JSON); } catch (e) {}
        }
        if (!rules.length && oldPatterns.length) {
            rules = oldPatterns.map(old => ({ old, new: newTxt }));
        }
        const fallback = {
            sessionId,
            enabled: false,
            sourceJids: [],
            targetJids: [],
            oldTextRegex: oldPatterns,
            newText: newTxt,
            replaceRules: rules,
            movieSenderName: process.env.MOVIE_SENDER_NAME || 'Send By Kaif (03466859436)',
            movieForwardEnabled: false,
            movieForwardSources: [],
            movieForwardTargets: [],
            movieForwardPic: true,
            movieForwardDoc: true
        };
        globalForwardCache.set(sessionId, fallback);
        saveLocalBackup(sessionId, 'globalForward', fallback);
        return fallback;
    }
    try {
        const Model = GlobalAutoForwardModel;
        let config = await Model.findOne({ sessionId });
        if (!config) {
            config = await Model.create({
                sessionId,
                enabled: false,
                sourceJids: [],
                targetJids: [],
                oldTextRegex: process.env.OLD_TEXT_REGEX ? process.env.OLD_TEXT_REGEX.split(',').map(s => s.trim()).filter(Boolean) : [],
                newText: process.env.NEW_TEXT || "",
                replaceRules: [],
                movieSenderName: process.env.MOVIE_SENDER_NAME || 'Send By Kaif (03466859436)',
                movieForwardEnabled: false,
                movieForwardSources: [],
                movieForwardTargets: [],
                movieForwardPic: true,
                movieForwardDoc: true,
                movieForwardTrailer: true
            });
        }
        const plainObj = config.toObject();
        if (!plainObj.replaceRules || !plainObj.replaceRules.length) {
            if (plainObj.oldTextRegex && plainObj.oldTextRegex.length) {
                plainObj.replaceRules = plainObj.oldTextRegex.map(old => ({ old, new: plainObj.newText || '' }));
            } else {
                plainObj.replaceRules = [];
            }
        }
        if (!Array.isArray(plainObj.movieForwardSources)) plainObj.movieForwardSources = [];
        globalForwardCache.set(sessionId, plainObj);
        saveLocalBackup(sessionId, 'globalForward', plainObj);

        if (!process.env.OLD_TEXT_REGEX && plainObj.oldTextRegex && plainObj.oldTextRegex.length) {
            process.env.OLD_TEXT_REGEX = plainObj.oldTextRegex.join(',');
        }
        if (!process.env.NEW_TEXT && plainObj.newText) {
            process.env.NEW_TEXT = plainObj.newText;
        }
        if (plainObj.replaceRules && plainObj.replaceRules.length) {
            process.env.REPLACE_RULES_JSON = JSON.stringify(plainObj.replaceRules);
        }

        return plainObj;
    } catch (e) {
        console.error('DB Error getGlobalAutoForward:', e);
        const diskFallback = getLocalBackup(sessionId, 'globalForward');
        if (diskFallback) {
            globalForwardCache.set(sessionId, diskFallback);
            return diskFallback;
        }
        return null;
    }
}

async function kaif_updateGlobalAutoForward(sessionId, updates) {
    if (!sessionId) sessionId = 'Kaif-Md-V6';
    const current = globalForwardCache.get(sessionId) || getLocalBackup(sessionId, 'globalForward') || {};
    
    // Synchronize replaceRules, oldTextRegex, and newText
    if (updates.replaceRules !== undefined) {
        if (Array.isArray(updates.replaceRules)) {
            updates.replaceRules = updates.replaceRules.filter(r => r && (r.old || r.oldText));
            if (updates.oldTextRegex === undefined) {
                updates.oldTextRegex = updates.replaceRules.map(r => r.old || r.oldText);
            }
            if (updates.newText === undefined) {
                updates.newText = updates.replaceRules[0]?.new !== undefined ? updates.replaceRules[0].new : '';
            }
        }
    } else if (updates.oldTextRegex !== undefined) {
        const oldArr = Array.isArray(updates.oldTextRegex) ? updates.oldTextRegex : String(updates.oldTextRegex).split(/,|\n/).map(s => s.trim()).filter(Boolean);
        const repl = updates.newText !== undefined ? updates.newText : (current.newText || '');
        updates.replaceRules = oldArr.map(old => ({ old, new: repl }));
    }

    const merged = { ...current, ...updates, sessionId };
    globalForwardCache.set(sessionId, merged);
    saveLocalBackup(sessionId, 'globalForward', merged);

    if (merged.oldTextRegex !== undefined) {
        process.env.OLD_TEXT_REGEX = Array.isArray(merged.oldTextRegex)
            ? merged.oldTextRegex.join(',')
            : String(merged.oldTextRegex || '');
    }
    if (merged.newText !== undefined) {
        process.env.NEW_TEXT = String(merged.newText || '');
    }
    if (merged.replaceRules && Array.isArray(merged.replaceRules)) {
        process.env.REPLACE_RULES_JSON = JSON.stringify(merged.replaceRules);
    }
    if (merged.movieSenderName !== undefined) {
        process.env.MOVIE_SENDER_NAME = String(merged.movieSenderName || '');
    }

    if (isConnected) {
        try {
            const Model = GlobalAutoForwardModel;
            const updated = await Model.findOneAndUpdate(
                { sessionId },
                { $set: merged },
                { upsert: true, new: true }
            );
            if (updated) {
                const plainObj = updated.toObject();
                globalForwardCache.set(sessionId, plainObj);
                saveLocalBackup(sessionId, 'globalForward', plainObj);
            }
        } catch (e) {
            console.error('DB Error updateGlobalAutoForward:', e);
        }
    }

    if (typeof global.invalidateConfigCaches === 'function') {
        global.invalidateConfigCaches(sessionId);
    }
    if (typeof global.broadcastLog === 'function') {
        global.broadcastLog('config_updated', 'Configuration updated');
    }
    return true;
}

async function kaif_getActiveSession(sessionId) {
    if (!isConnected) return null;
    try {
        if (sessionId) {
            const doc = await SessionIndexModel.findOne({ sessionId });
            return doc ? doc.sessionId : null;
        }
        return null;
    } catch (e) {
        return null;
    }
}

async function kaif_setActiveSession(sessionId) {
    if (!isConnected || !sessionId) return;
    try {
        await SessionIndexModel.findOneAndUpdate(
            { sessionId },
            { sessionId, createdAt: new Date() },
            { upsert: true, new: true }
        );
    } catch (e) {}
}

async function kaif_clearActiveSession(sessionId) {
    if (!isConnected) return;
    try {
        if (sessionId) {
            await SessionIndexModel.deleteMany({ sessionId });
        } else {
            await SessionIndexModel.deleteMany({});
        }
    } catch (e) {}
}

module.exports = {
    kaif_connectDatabase,
    kaif_cleanupOldCollections,
    kaif_isDbConnected,
    kaif_getBotConfig,
    kaif_updateBotConfig,
    kaif_saveMessage,
    kaif_getMessage,
    kaif_purgeOldMessages,
    kaif_getGroupSettings,
    kaif_updateGroupSettings,
    kaif_getGlobalAutoForward,
    kaif_updateGlobalAutoForward,
    kaif_getActiveSession,
    kaif_setActiveSession,
    kaif_clearActiveSession
};

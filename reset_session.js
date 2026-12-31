/**
 * Kaif-Md-V6 - Reset Session Script
 * Clears current session from MongoDB and local storage
 */
require('dotenv').config();
const { kaif_connectDatabase, kaif_clearActiveSession } = require('./kaiflib/database');
const { kaif_clearSession } = require('./kaiflib/session');
const config = require('./kaif');
const fs = require('fs');
const path = require('path');

async function reset() {
    console.log('🔄 Resetting session for KAIF-MD-V6...');
    const sessionId = config.sessionId || 'Kaif-Md-V6';

    if (config.mongoDbUrl) {
        await kaif_connectDatabase(config.mongoDbUrl);
        await kaif_clearSession(sessionId);
        await kaif_clearActiveSession(sessionId);
        console.log(`✅ MongoDB session state cleared for: ${sessionId}`);
    }

    const sessionIdFile = path.join(__dirname, '.session_id');
    if (fs.existsSync(sessionIdFile)) {
        try { fs.unlinkSync(sessionIdFile); } catch (e) {}
        console.log('✅ Removed local .session_id file');
    }
    const sessionCounterFile = path.join(__dirname, '.session_counter');
    if (fs.existsSync(sessionCounterFile)) {
        try { fs.unlinkSync(sessionCounterFile); } catch (e) {}
        console.log('✅ Removed local .session_counter file');
    }

    console.log('🎉 Reset complete! Restart the bot with `npm start` to generate a fresh QR code.');
    process.exit(0);
}

reset();

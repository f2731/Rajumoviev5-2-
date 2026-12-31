/**
 *  ⚡
 * VIP Global Auto-Forward Plugin (Fast, Reliable & Non-Stopping)
 * Developed by Kaif (ixxkaif) & @KaifxChaudhary-dev
 */
const { kaif_getGlobalAutoForward, kaif_updateGlobalAutoForward } = require('../kaiflib/database');

function sanitizeJid(input, currentFrom = null) {
    if (!input || typeof input !== 'string') return null;
    let str = input.trim().toLowerCase();

    // Support 'this', 'here', 'current', 'chat' for current chat JID
    if (['this', 'here', 'current', 'chat'].includes(str) && currentFrom) {
        return currentFrom;
    }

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
    if (digits.length >= 15) {
        return digits + '@g.us';
    } else if (digits.length >= 7) {
        return digits + '@s.whatsapp.net';
    }
    return null;
}

function parseJids(rawText, currentFrom = null) {
    if (!rawText || typeof rawText !== 'string') return [];
    const items = rawText.split(/[\s,]+/);
    const validJids = [];
    for (const item of items) {
        const cleaned = sanitizeJid(item, currentFrom);
        if (cleaned) validJids.push(cleaned);
    }
    return [...new Set(validJids)];
}

module.exports = {
    name: 'autoforward',
    alias: ['af', 'globalaf', 'autofwd', 'dashboard', 'db', 'status'],
    aliases: ['af', 'globalaf', 'autofwd', 'dashboard', 'db', 'status'],
    desc: 'VIP Fast Global Auto-Forwarding & Text Changer Dashboard',
    category: 'owner',

    kaif_handler: async (sock, from, context) => {
        const { kaif_sender, kaif_msg, kaif_args, sessionId, kaif_isOwner, kaif_isSudo, kaif_isSuperOwner } = context;

        if (!kaif_isOwner && !kaif_isSudo && !kaif_isSuperOwner) {
            return await sock.sendMessage(from, { 
                text: '👑 *AUTO FORWARDER*\n\n⛔ *Owner / Sudo permission required.*',
            }, { quoted: kaif_msg });
        }

        const args = (kaif_args || []).map(a => a.trim().toLowerCase()).filter(Boolean);
        const action = args[0] || '';
        const subAction = args[1] || '';

        const globalCfg = (await kaif_getGlobalAutoForward(sessionId)) || {};

        // 0. INTEGRATED TEXT CHANGER IN AF (.af tc ...)
        if (action === 'tc' || action === 'text' || action === 'textchanger') {
            try {
                const textChanger = require('./textchanger');
                const subArgs = (kaif_args || []).slice(1);
                const rawBody = (context.kaif_text || '').replace(/^\s*[\.\/#!]?\w+\s+(?:tc|text|textchanger)\s*/i, '');
                return await textChanger.kaif_handler(sock, from, {
                    ...context,
                    kaif_args: subArgs,
                    kaif_text: '.tc ' + rawBody
                });
            } catch (err) {
                console.error('[AF-TC] Delegation error:', err.message);
            }
        }

        // 1. ON TOGGLE
        if (action === 'on') {
            await kaif_updateGlobalAutoForward(sessionId, { enabled: true });
            const sources = globalCfg.sourceJids || [];
            const targets = globalCfg.targetJids || [];

            let text = '👑 *AUTO FORWARDER*\n\n🟢 *ACTIVE*  ⚡ *INSTANT DISPATCH*';
            if (sources.length === 0) {
                text += '\n\n⚠️ *Warning: No sources set!*\n_Add source chats using:_ `.af source <jid>`\n_(Auto-forward will never default to all chats)_';
            }
            if (targets.length === 0) {
                text += '\n\n⚠️ *Warning: No targets set!*\n_Add target chats using:_ `.af target <jid>`';
            }

            return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
        }

        // 2. OFF TOGGLE
        if (action === 'off') {
            await kaif_updateGlobalAutoForward(sessionId, { enabled: false });
            return await sock.sendMessage(from, { 
                text: '👑 *AUTO FORWARDER*\n\n🔴 *INACTIVE*  ⚡ *PAUSED*' 
            }, { quoted: kaif_msg });
        }

        // 3. PURGE CONFIG
        if (action === 'clear' && !subAction) {
            await kaif_updateGlobalAutoForward(sessionId, { enabled: false, sourceJids: [], targetJids: [] });
            return await sock.sendMessage(from, { 
                text: '👑 *AUTO FORWARDER*\n\n🧹 *CONFIG PURGED*\nAll sources and targets have been cleared.' 
            }, { quoted: kaif_msg });
        }

        const isSourceKey = (k) => ['source', 'sources', 'src', 'source_jids'].includes(k);
        const isTargetKey = (k) => ['target', 'targets', 'tgt', 'dest', 'target_jids'].includes(k);
        const isAddKey = (k) => ['add', 'set'].includes(k);
        const isDelKey = (k) => ['del', 'delete', 'remove', 'rem'].includes(k);

        // 4. ADD / SET ACTIONS e.g. .af add source this, .af add target 120363xxx@g.us
        if (isAddKey(action)) {
            const rawVal = kaif_args.slice(2).join(' ').trim();
            const newJids = parseJids(rawVal, from);

            if (isSourceKey(subAction)) {
                if (!newJids.length) {
                    return await sock.sendMessage(from, {
                        text: '⚠️ *Usage:* `.af add source <jid or this>`\n💡 *Example:* `.af add source this`'
                    }, { quoted: kaif_msg });
                }
                const current = globalCfg.sourceJids || [];
                const updated = action === 'add' ? [...new Set([...current, ...newJids])] : newJids;
                await kaif_updateGlobalAutoForward(sessionId, { sourceJids: updated, enabled: true });
                
                let listStr = updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n');
                let text = '👑 *AUTO FORWARDER*\n\n📥 *SOURCES UPDATED*\n' + listStr + '\n\n🟢 *Active*';
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }

            if (isTargetKey(subAction)) {
                if (!newJids.length) {
                    return await sock.sendMessage(from, {
                        text: '⚠️ *Usage:* `.af add target <jid or this>`\n💡 *Example:* `.af add target this`'
                    }, { quoted: kaif_msg });
                }
                const current = globalCfg.targetJids || [];
                const updated = action === 'add' ? [...new Set([...current, ...newJids])] : newJids;
                await kaif_updateGlobalAutoForward(sessionId, { targetJids: updated, enabled: true });
                
                let listStr = updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n');
                let text = '👑 *AUTO FORWARDER*\n\n📤 *TARGETS UPDATED*\n' + listStr + '\n\n🟢 *Active*';
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }
        }

        // 5. DELETE / REMOVE ACTIONS e.g. .af del source 1, .af del target this
        if (isDelKey(action)) {
            const rawVal = kaif_args.slice(2).join(' ').trim();

            if (isSourceKey(subAction)) {
                const current = globalCfg.sourceJids || [];
                let updated = [];
                let removedItems = [];

                if (/^\d+$/.test(rawVal)) {
                    const idx = parseInt(rawVal, 10) - 1;
                    if (idx >= 0 && idx < current.length) {
                        removedItems = [current[idx]];
                        updated = current.filter((_, i) => i !== idx);
                    } else {
                        return await sock.sendMessage(from, {
                            text: `⚠️ *Invalid source number!* Range: 1 - ${current.length}`
                        }, { quoted: kaif_msg });
                    }
                } else {
                    const toRemove = parseJids(rawVal, from);
                    removedItems = toRemove;
                    updated = current.filter(j => !toRemove.includes(j));
                }

                await kaif_updateGlobalAutoForward(sessionId, { sourceJids: updated });
                let listStr = updated.length ? updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') : '⚠️ *No Sources Left*';
                let text = '👑 *AUTO FORWARDER*\n\n🗑️ *SOURCE REMOVED:*\n' + (removedItems.length ? `• ${removedItems.join('\n• ')}\n\n` : '') + '📥 *REMAINING SOURCES:*\n' + listStr;
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }

            if (isTargetKey(subAction)) {
                const current = globalCfg.targetJids || [];
                let updated = [];
                let removedItems = [];

                if (/^\d+$/.test(rawVal)) {
                    const idx = parseInt(rawVal, 10) - 1;
                    if (idx >= 0 && idx < current.length) {
                        removedItems = [current[idx]];
                        updated = current.filter((_, i) => i !== idx);
                    } else {
                        return await sock.sendMessage(from, {
                            text: `⚠️ *Invalid target number!* Range: 1 - ${current.length}`
                        }, { quoted: kaif_msg });
                    }
                } else {
                    const toRemove = parseJids(rawVal, from);
                    removedItems = toRemove;
                    updated = current.filter(j => !toRemove.includes(j));
                }

                await kaif_updateGlobalAutoForward(sessionId, { targetJids: updated });
                let listStr = updated.length ? updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') : '⚠️ *No Targets Left*';
                let text = '👑 *AUTO FORWARDER*\n\n🗑️ *TARGET REMOVED:*\n' + (removedItems.length ? `• ${removedItems.join('\n• ')}\n\n` : '') + '📤 *REMAINING TARGETS:*\n' + listStr;
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }
        }

        // 6. DIRECT SOURCE COMMAND (.af source ...)
        if (isSourceKey(action)) {
            const rawVal = kaif_args.slice(1).join(' ').trim();
            const lowerVal = rawVal.toLowerCase();

            // Inspection / List mode
            if (!rawVal || lowerVal === 'list' || lowerVal === 'get' || lowerVal === 'show') {
                const sources = globalCfg.sourceJids || [];
                let listStr = sources.length 
                    ? sources.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') 
                    : '⚠️ *No Sources Set*\n_(Sources are never default all chats)_';
                let text = '👑 *AUTO FORWARDER*\n\n📥 *CURRENT SOURCES*\n' + listStr + '\n\n💡 *Add source:* `.af source this` or `.af add source <jid>`\n💡 *Delete source:* `.af del source <# or jid>`\n💡 *Clear sources:* `.af source clear`';
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }

            // Clear sources
            if (lowerVal === 'clear') {
                await kaif_updateGlobalAutoForward(sessionId, { sourceJids: [] });
                return await sock.sendMessage(from, { 
                    text: '👑 *AUTO FORWARDER*\n\n📥 *SOURCES CLEARED*\n⚠️ *No sources set. Forwarding paused until you add sources.*' 
                }, { quoted: kaif_msg });
            }

            // Subaction: del/remove e.g. .af source del 1
            if (lowerVal.startsWith('del ') || lowerVal.startsWith('remove ') || lowerVal.startsWith('delete ')) {
                const delArg = rawVal.replace(/^\s*(?:del|remove|delete)\s*/i, '').trim();
                const current = globalCfg.sourceJids || [];
                let updated = [];
                let removedItems = [];
                if (/^\d+$/.test(delArg)) {
                    const idx = parseInt(delArg, 10) - 1;
                    if (idx >= 0 && idx < current.length) {
                        removedItems = [current[idx]];
                        updated = current.filter((_, i) => i !== idx);
                    } else {
                        return await sock.sendMessage(from, {
                            text: `⚠️ *Invalid source number!* Range: 1 - ${current.length}`
                        }, { quoted: kaif_msg });
                    }
                } else {
                    const toRemove = parseJids(delArg, from);
                    removedItems = toRemove;
                    updated = current.filter(j => !toRemove.includes(j));
                }
                await kaif_updateGlobalAutoForward(sessionId, { sourceJids: updated });
                let listStr = updated.length ? updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') : '⚠️ *No Sources Left*';
                return await sock.sendMessage(from, {
                    text: '👑 *AUTO FORWARDER*\n\n🗑️ *SOURCE REMOVED:*\n' + (removedItems.length ? `• ${removedItems.join('\n• ')}\n\n` : '') + '📥 *REMAINING SOURCES:*\n' + listStr
                }, { quoted: kaif_msg });
            }

            // Set new sources
            const sources = parseJids(rawVal, from);
            if (!sources.length) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *No valid JIDs found.*\n💡 Example: `.af source this` or `.af source 120363xxx@g.us`'
                }, { quoted: kaif_msg });
            }

            await kaif_updateGlobalAutoForward(sessionId, { sourceJids: sources, enabled: true });
            let listStr = sources.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n');
            let text = '👑 *AUTO FORWARDER*\n\n📥 *SOURCES CONFIGURED*\n' + listStr + '\n\n🟢 *Active*';
            return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
        }

        // 7. DIRECT TARGET COMMAND (.af target ...)
        if (isTargetKey(action)) {
            const rawVal = kaif_args.slice(1).join(' ').trim();
            const lowerVal = rawVal.toLowerCase();

            // Inspection / List mode
            if (!rawVal || lowerVal === 'list' || lowerVal === 'get' || lowerVal === 'show') {
                const targets = globalCfg.targetJids || [];
                let listStr = targets.length 
                    ? targets.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') 
                    : '⚠️ *No Targets Set*';
                let text = '👑 *AUTO FORWARDER*\n\n📤 *CURRENT TARGETS*\n' + listStr + '\n\n💡 *Add target:* `.af target this` or `.af add target <jid>`\n💡 *Delete target:* `.af del target <# or jid>`\n💡 *Clear targets:* `.af target clear`';
                return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
            }

            // Clear targets
            if (lowerVal === 'clear') {
                await kaif_updateGlobalAutoForward(sessionId, { targetJids: [] });
                return await sock.sendMessage(from, { 
                    text: '👑 *AUTO FORWARDER*\n\n📤 *TARGETS CLEARED*\n⚠️ *No targets set.*' 
                }, { quoted: kaif_msg });
            }

            // Subaction: del/remove e.g. .af target del 1
            if (lowerVal.startsWith('del ') || lowerVal.startsWith('remove ') || lowerVal.startsWith('delete ')) {
                const delArg = rawVal.replace(/^\s*(?:del|remove|delete)\s*/i, '').trim();
                const current = globalCfg.targetJids || [];
                let updated = [];
                let removedItems = [];
                if (/^\d+$/.test(delArg)) {
                    const idx = parseInt(delArg, 10) - 1;
                    if (idx >= 0 && idx < current.length) {
                        removedItems = [current[idx]];
                        updated = current.filter((_, i) => i !== idx);
                    } else {
                        return await sock.sendMessage(from, {
                            text: `⚠️ *Invalid target number!* Range: 1 - ${current.length}`
                        }, { quoted: kaif_msg });
                    }
                } else {
                    const toRemove = parseJids(delArg, from);
                    removedItems = toRemove;
                    updated = current.filter(j => !toRemove.includes(j));
                }
                await kaif_updateGlobalAutoForward(sessionId, { targetJids: updated });
                let listStr = updated.length ? updated.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n') : '⚠️ *No Targets Left*';
                return await sock.sendMessage(from, {
                    text: '👑 *AUTO FORWARDER*\n\n🗑️ *TARGET REMOVED:*\n' + (removedItems.length ? `• ${removedItems.join('\n• ')}\n\n` : '') + '📤 *REMAINING TARGETS:*\n' + listStr
                }, { quoted: kaif_msg });
            }

            // Set new targets
            const targets = parseJids(rawVal, from);
            if (!targets.length) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *No valid JIDs found.*\n💡 Example: `.af target this` or `.af target 120363xxx@g.us`'
                }, { quoted: kaif_msg });
            }

            await kaif_updateGlobalAutoForward(sessionId, { targetJids: targets, enabled: true });
            let listStr = targets.map((j, i) => `*${i + 1}.* ${j}`).join('\n');
            let text = '👑 *AUTO FORWARDER*\n\n📤 *TARGETS CONFIGURED*\n' + listStr + '\n\n🟢 *Active*';
            return await sock.sendMessage(from, { text }, { quoted: kaif_msg });
        }

        // 8. MEDIA TYPE TOGGLES
        if (action === 'type' || action === 'types') {
            const typeKey = subAction;
            const toggleState = (args[2] || '').toLowerCase();
            const enable = toggleState === 'on' || toggleState === 'true' || toggleState === '1';

            const typeMap = {
                picture: 'forwardPicture', image: 'forwardPicture', pic: 'forwardPicture',
                video: 'forwardVideo', vid: 'forwardVideo',
                audio: 'forwardAudio', music: 'forwardAudio', voice: 'forwardAudio', ptt: 'forwardAudio',
                doc: 'forwardDocument', document: 'forwardDocument', file: 'forwardDocument',
                sticker: 'forwardSticker',
                text: 'forwardText', msg: 'forwardText',
                tc: 'applyTextChanger'
            };

            const dbField = typeMap[typeKey];
            if (!dbField) {
                return await sock.sendMessage(from, {
                    text: '💡 *Usage:* `.af type [pic|vid|audio|doc|sticker|text|tc] on/off`'
                }, { quoted: kaif_msg });
            }

            const updateObj = { [dbField]: enable };
            if (dbField === 'forwardPicture') {
                updateObj.forwardImage = enable;
            }

            await kaif_updateGlobalAutoForward(sessionId, updateObj);
            return await sock.sendMessage(from, {
                text: '👑 *AUTO FORWARDER*\n\n🎬 *FILTER TOGGLED*  ' + typeKey.toUpperCase() + ' → ' + (enable ? '*ON*' : '*OFF*')
            }, { quoted: kaif_msg });
        }

        // 8.1 ROUTING MODE COMMAND (.af route 1to1 / .af route broadcast)
        if (action === 'route' || action === 'routing') {
            const mode = (args[1] || '').toLowerCase();
            if (mode === '1to1' || mode === '1-to-1' || mode === 'onetoone') {
                await kaif_updateGlobalAutoForward(sessionId, { routingMode: 'oneToOne' });
                return await sock.sendMessage(from, {
                    text: '👑 *AUTO FORWARDER*\n\n🎯 *ROUTING MODE: 1 to 1 , 2 to 2 ACTIVE!*\n_Source 1 forwards to Target 1, Source 2 forwards to Target 2._'
                }, { quoted: kaif_msg });
            } else if (mode === 'broadcast' || mode === 'all') {
                await kaif_updateGlobalAutoForward(sessionId, { routingMode: 'broadcast' });
                return await sock.sendMessage(from, {
                    text: '👑 *AUTO FORWARDER*\n\n📡 *ROUTING MODE: BROADCAST (ALL ➔ ALL) ACTIVE!*\n_Every incoming message from any source is sent to all target chats._'
                }, { quoted: kaif_msg });
            } else {
                return await sock.sendMessage(from, {
                    text: '💡 *Usage:* `.af route 1to1` or `.af route broadcast`'
                }, { quoted: kaif_msg });
            }
        }

        // 9. MAIN VIP STATUS DASHBOARD
        const isEnabled = !!globalCfg.enabled;
        const sources = globalCfg.sourceJids || [];
        const targets = globalCfg.targetJids || [];

        let statusHeaderStr = isEnabled 
            ? '🟢 *ACTIVE*  •  ⚡ *INSTANT DISPATCH (NON-STOP)*' 
            : '🔴 *PAUSED*  •  ⚡ *STANDBY MODE*';

        if (isEnabled && sources.length === 0) {
            statusHeaderStr += '\n⚠️ *Action Needed: Add source chats (.af source this)*';
        }
        if (isEnabled && targets.length === 0) {
            statusHeaderStr += '\n⚠️ *Action Needed: Add target chats (.af target this)*';
        }

        let sourceListStr = sources.length 
            ? sources.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n')
            : '⚠️ *No Sources Configured*\n_(Auto-Forward is strictly explicit. Use .af source this)_';

        let targetListStr = targets.length 
            ? targets.map((j, i) => `*${i + 1}.* \`${j}\``).join('\n')
            : '⚠️ *No Targets Configured*\n_(Use .af target this or .af target <jid>)_';

        // Media Emojis Status with clean badges
        const mText = globalCfg.forwardText !== false ? '✅ Text' : '❌ Text';
        const mPic = (globalCfg.forwardPicture !== false && globalCfg.forwardImage !== false) ? '✅ Pic' : '❌ Pic';
        const mVid = globalCfg.forwardVideo !== false ? '✅ Video' : '❌ Video';
        const mAudio = globalCfg.forwardAudio !== false ? '✅ Audio' : '❌ Audio';
        const mDoc = globalCfg.forwardDocument !== false ? '✅ Doc (2GB)' : '❌ Doc';
        const mSticker = globalCfg.forwardSticker !== false ? '✅ Sticker' : '❌ Sticker';

        const mediaGridStr = 
            `[${mText}]  [${mPic}]  [${mVid}]\n` +
            `[${mAudio}]  [${mDoc}]  [${mSticker}]`;

        // Text Changer (TC) in AF Status (Pair Rules)
        const rules = (globalCfg.replaceRules && globalCfg.replaceRules.length) 
            ? globalCfg.replaceRules 
            : (globalCfg.oldTextRegex || []).map(p => ({ old: p, new: globalCfg.newText || '' }));
        const isTcActive = rules.length > 0;
        const tcStatusStr = isTcActive ? `🟢 *ACTIVE (${rules.length} Pair Rules)*` : '⚪ *NOT CONFIGURED*';

        let tcRulesListStr = '';
        if (rules.length > 0) {
            tcRulesListStr = rules.map((r, i) => `  *${i + 1}.* \`${r.old}\` ➔ ${r.new ? `\`${r.new}\`` : '_[Delete]_'}`).join('\n');
        } else {
            tcRulesListStr = '  • _No watermark rules registered_';
        }

        let vipMenuText = 
            '👑 ═══════════════════════ 👑\n' +
            '       *AUTO FORWARDER DASHBOARD*\n' +
            '👑 ═══════════════════════ 👑\n\n' +
            statusHeaderStr + '\n\n' +
            '📍 *CURRENT CHAT JID:*\n' +
            `\`${from}\`\n` +
            '_(💡 Use `this` as shortcut: `.af source this` or `.af target this`)_\n\n' +
            '───────────────────────────\n' +
            `📥 *SOURCES (${sources.length} Configured)*\n` +
            sourceListStr + '\n\n' +
            `📤 *TARGETS (${targets.length} Configured)*\n` +
            targetListStr + '\n\n' +
            `🎯 *ROUTING MODE:* ${globalCfg.routingMode === 'oneToOne' ? '🎯 1 to 1 , 2 to 2 Mode' : '📡 Broadcast (All ➔ All)'}\n\n` +
            '🎬 *MEDIA FILTERS (TYPES ALLOWED):*\n' +
            mediaGridStr + '\n\n' +
            '───────────────────────────\n' +
            '📝 *TEXT CHANGER (PAIR RULES):*\n' +
            `• Status: ${tcStatusStr}\n` +
            `• Apply in AF: ${globalCfg.applyTextChanger !== false ? '🟢 ON' : '🔴 OFF'}\n` +
            `• Active Rules:\n${tcRulesListStr}\n\n` +
            '───────────────────────────\n' +
            '⚡ *QUICK ACTIONS & COMMANDS:*\n\n' +
            '👉 *Auto-Forward Controls:*\n' +
            '• `.af on` / `.af off` — Enable / pause forwarder\n' +
            '• `.af route 1to1` — 1-to-1 routing (Source 1 ➔ Target 1, Source 2 ➔ Target 2)\n' +
            '• `.af route broadcast` — Broadcast routing (All ➔ All)\n' +
            '• `.af source this` — Set this chat as source\n' +
            '• `.af add source this` / `.af add source <jid>`\n' +
            '• `.af del source <# or jid>` — Remove source by number/jid\n' +
            '• `.af target this` — Set this chat as target\n' +
            '• `.af add target this` / `.af add target <jid>`\n' +
            '• `.af del target <# or jid>` — Remove target by number/jid\n' +
            '• `.af type tc on/off` — Toggle Text Changer filter in AF\n' +
            '• `.af clear` — Purge all forward settings\n\n' +
            '👉 *Text Changer (TC) Pair Controls:*\n' +
            '• `.tc set old1 | new1 ; old2 | new2` — Set multiple pair rules\n' +
            '• `.tc add <old> | <new>` — Add a new pair rule\n' +
            '• `.tc new 1 <new text>` — Change replacement for Rule #1\n' +
            '• `.tc old 1 <pattern>` — Change pattern for Rule #1\n' +
            '• `.tc edit 1 <old> | <new>` — Edit Rule #1\n' +
            '• `.tc del <#>` — Remove rule by number (e.g. `.tc del 1`)\n' +
            '• `.tc test <sample text>` — Test live on sample text\n' +
            '• `.tc clear` — Reset text changer rules\n\n' +
            '👉 *Media Type Toggles:*\n' +
            '• `.af type [doc|vid|pic|audio|text|sticker] on/off`\n' +
            '  _(Example: `.af type doc on` for up to 2GB documents)_\n\n' +
            '👑 ═══════════════════════ 👑\n' +
            '*⚡ FAST • NON-STOPPING • ZERO MEMORY LEAK*';

        return await sock.sendMessage(from, { text: vipMenuText }, { quoted: kaif_msg });
    }
};

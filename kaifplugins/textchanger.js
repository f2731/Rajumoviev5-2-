/**
 *  ⚡
 * VIP Multi-Pair Text Changer Command (Full Spaces, Asterisks & Stylish Font Support)
 * Supports Independent Pair Rules: Rule 1 (Old 1 ➔ New 1), Rule 2 (Old 2 ➔ New 2)...
 * Developed by Kaif (ixxkaif) & @KaifxChaudhary-dev
 */
const {
    kaif_getGlobalAutoForward,
    kaif_updateGlobalAutoForward
} = require('../kaiflib/database');
const { replaceText } = require('../kaiflib/cleaner');

function splitOldNew(str) {
    if (!str || typeof str !== 'string') return null;
    const separatorRegex = /\s+(?:\||=>|->|➔)\s*|\s*(?:\||=>|->|➔)\s+/;
    const match = str.match(separatorRegex);
    if (match) {
        const idx = match.index;
        const oldPart = str.substring(0, idx).trim();
        const newPart = str.substring(idx + match[0].length).replace(/^[\r\n]+|[\r\n]+$/g, '');
        return { old: oldPart, new: newPart };
    }
    const pipeIdx = str.lastIndexOf('|');
    if (pipeIdx !== -1) {
        const oldPart = str.substring(0, pipeIdx).trim();
        const newPart = str.substring(pipeIdx + 1).replace(/^[\r\n]+|[\r\n]+$/g, '');
        return { old: oldPart, new: newPart };
    }
    return null;
}

function getNormalizedRules(cfg) {
    if (cfg && Array.isArray(cfg.replaceRules) && cfg.replaceRules.length > 0) {
        return cfg.replaceRules.filter(r => r && (r.old || r.oldText)).map(r => ({
            old: String(r.old || r.oldText || '').trim(),
            new: r.new !== undefined ? String(r.new) : (r.newText !== undefined ? String(r.newText) : '')
        }));
    }
    const oldArr = cfg && Array.isArray(cfg.oldTextRegex) ? cfg.oldTextRegex : [];
    const newTxt = (cfg && cfg.newText !== undefined) ? String(cfg.newText) : '';
    return oldArr.map(old => ({ old, new: newTxt }));
}

module.exports = {
    name: 'textchanger',
    alias: ['tc', 'textcleaner', 'settext', 'oldtext', 'newtext'],
    aliases: ['tc', 'textcleaner', 'settext', 'oldtext', 'newtext'],
    category: 'Tools',
    desc: 'Configure independent pair watermark rules (Old 1 ➔ New 1, Old 2 ➔ New 2)',
    kaif_handler: async (sock, from, context) => {
        const {
            kaif_msg,
            kaif_args,
            kaif_text,
            kaif_isOwner,
            kaif_isSudo,
            kaif_isSuperOwner,
            sessionId
        } = context;

        if (!kaif_isOwner && !kaif_isSudo && !kaif_isSuperOwner) {
            return await sock.sendMessage(from, { 
                text: '⚡ * TEXT CHANGER*\n\n🚫 *Owner / Sudo permission required.*' 
            }, { quoted: kaif_msg });
        }

        const sessId = sessionId || 'Kaif-Md-V6';
        const globalCfg = (await kaif_getGlobalAutoForward(sessId)) || {};
        let currentRules = getNormalizedRules(globalCfg);

        // Extract raw command body directly from original message text to preserve exact spacing, asterisks, newlines & stylish fonts
        const rawFullText = kaif_text || '';
        const rawBody = rawFullText.replace(/^\s*[\.\/#!]?\w+\s*/i, '');
        const action = (kaif_args && kaif_args[0] ? kaif_args[0] : '').toLowerCase();

        // 1. TEST TEXT REPLACEMENT (Check first to avoid sample text being mistaken for commands)
        if (action === 'test') {
            const sampleText = rawBody.replace(/^\s*test\s*/i, '');
            if (!sampleText) {
                return await sock.sendMessage(from, {
                    text: '⚡ *Usage:* `.tc test <sample message to test replacement>`'
                }, { quoted: kaif_msg });
            }

            const testedText = replaceText(sampleText, currentRules);

            const testResp = 
                `⚡ * TEXT CHANGER TEST*\n\n` +
                `📥 *ORIGINAL INPUT:*\n${sampleText}\n\n` +
                `📤 *AFTER PAIR REPLACEMENT:*\n${testedText}`;

            return await sock.sendMessage(from, { text: testResp }, { quoted: kaif_msg });
        }

        // 1.1 STEP-BY-STEP EXAMPLES (1st Caption Changer, 2nd Document Changer)
        if (action === 'example' || action === 'examples' || action === 'demo') {
            const sampleCaption = 
`منـــت ہر خوشی پانــے کی(S/2)
*||•™𝐀𝐃𝐒🔝*
*ᴄᴏʟᴏᴜʀs ᴛᴠ*
\`🇮🇳ⁱⁿᵈⁱᵃⁿ ᵈʳᵃᵐᵃ\`
> *📺Mannat Har Khushi Pane ki | Season 2 | Full Episode |{15 November 2026 HD Post By ™ADS Paid Drama Group*
• 𝙌𝒖𝒂𝒍𝒊𝒕𝒚 𝟯𝟲𝟬
*𝗔ᵇᵇᵗᵃᵏᵏ 𝗗ʳᵃᵐᵉ  𝗦ᵉʳⁱᵃˡ*`;

            const sampleDocName = `[™ADS_Group]_Mannat_Har_Khushi_S02_EP01_360p_HD.mkv`;
            const sampleDocCaption = `*📺 Mannat Har Khushi Pane ki* | Episode 01 HD by *||•™𝐀𝐃𝐒🔝*`;

            const activeOrFallbackRules = currentRules.length ? currentRules : [
                { old: '*||•™𝐀𝐃𝐒🔝*', new: '*Kaif Group*' },
                { old: '*ᴄᴏʟᴏᴜʀs ᴛᴠ*', new: '*HUM TV*' },
                { old: '™ADS Paid Drama Group', new: 'Kaif Group' },
                { old: '™ADS_Group', new: 'Kaif_Group' },
                { old: '*𝗔ᵇᵇᵗᵃᵏᵏ 𝗗ʳᵃᵐᵉ  𝗦ᵉʳⁱᵃˡ*', new: '*Kaif Drama Serials*' }
            ];

            const cleanedCaption = replaceText(sampleCaption, activeOrFallbackRules);
            const cleanedDocName = replaceText(sampleDocName, activeOrFallbackRules);
            const cleanedDocCaption = replaceText(sampleDocCaption, activeOrFallbackRules);

            const exampleResp = 
                `╔════════════════════════════════════╗\n` +
                `║   👑 VIP TEXT CHANGER EXAMPLES     ║\n` +
                `╚════════════════════════════════════╝\n\n` +
                `*1️⃣ STEP 1: CAPTION CHANGER EXAMPLE*\n` +
                `_(Cleans post description, text, & media captions)_\n` +
                `────────────────────────────────\n` +
                `📥 *ORIGINAL SOURCE CAPTION:*\n` +
                `${sampleCaption}\n\n` +
                `📤 *CLEANED DELIVERED CAPTION:*\n` +
                `${cleanedCaption}\n\n` +
                `════════════════════════════════\n\n` +
                `*2️⃣ STEP 2: DOCUMENT (.MKV) CHANGER EXAMPLE*\n` +
                `_(Cleans document filenames & document captions)_\n` +
                `────────────────────────────────\n` +
                `📄 *ORIGINAL FILE:* \`${sampleDocName}\`\n` +
                `📝 *ORIGINAL DOC CAPTION:* ${sampleDocCaption}\n\n` +
                `📄 *CLEANED FILE:* \`${cleanedDocName}\`\n` +
                `📝 *CLEANED DOC CAPTION:* ${cleanedDocCaption}\n\n` +
                `✨ *Easy & Automatic:* Everything is cleaned in real-time when forwarded!`;

            return await sock.sendMessage(from, { text: exampleResp }, { quoted: kaif_msg });
        }

        // 1.2 DOCUMENT FILENAME TESTER
        if (action === 'doc' || action === 'file') {
            const sampleDoc = rawBody.replace(/^\s*(?:doc|file)\s*/i, '').trim();
            if (!sampleDoc) {
                return await sock.sendMessage(from, {
                    text: '⚡ *Usage:* `.tc doc <filename.mkv>`\n💡 *Example:* `.tc doc [™ADS_Group]_Mannat_S02.mkv`'
                }, { quoted: kaif_msg });
            }

            const cleanedDoc = replaceText(sampleDoc, currentRules);
            const resp = 
                `⚡ * DOCUMENT FILENAME TEST*\n\n` +
                `📄 *ORIGINAL FILE:* \`${sampleDoc}\`\n` +
                `📄 *CLEANED FILE:*  \`${cleanedDoc}\``;

            return await sock.sendMessage(from, { text: resp }, { quoted: kaif_msg });
        }

        // 2. CLEAR / RESET / OFF
        if (action === 'off' || action === 'clear' || action === 'reset') {
            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: [],
                oldTextRegex: [],
                newText: ''
            });

            return await sock.sendMessage(from, {
                text: '⚡ * TEXT CHANGER*\n\n🗑️ *All text changer rules cleared successfully!*'
            }, { quoted: kaif_msg });
        }

        // 3. ADD PAIR RULE e.g. .tc add <old> | <new>
        if (action === 'add') {
            const rawVal = rawBody.replace(/^\s*add\s*/i, '').trim();
            if (!rawVal) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *Usage:* `.tc add <old pattern> | <new replacement>`\n💡 *Example:* `.tc add *ᴄᴏʟᴏᴜʀs ᴛᴠ* | *HUM TV*`'
                }, { quoted: kaif_msg });
            }

            let toAddOld = '';
            let toAddNew = '';
            const splitRes = splitOldNew(rawVal);

            if (splitRes) {
                toAddOld = splitRes.old;
                toAddNew = splitRes.new;
            } else {
                toAddOld = rawVal;
                toAddNew = globalCfg.newText || '';
            }

            if (!toAddOld) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *Old pattern cannot be empty!* Format: `.tc add <old> | <new>`'
                }, { quoted: kaif_msg });
            }

            const updatedRules = [...currentRules, { old: toAddOld, new: toAddNew }];

            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: updatedRules,
                oldTextRegex: updatedRules.map(r => r.old),
                newText: updatedRules[0]?.new || ''
            });

            let rulesListStr = updatedRules.map((r, i) => `*Rule ${i + 1}:* \`${r.old}\`\n   ➔ ${r.new ? `\`${r.new}\`` : '_[Delete Watermark]_'}`).join('\n\n');

            const respText = 
                `⚡ * TEXT CHANGER*\n\n` +
                `➕ *Pair Rule #${updatedRules.length} Added:*\n` +
                `• Old: \`${toAddOld}\`\n` +
                `• New: ${toAddNew ? `\`${toAddNew}\`` : '_[Delete Watermark]_'}\n\n` +
                `📝 *ALL ACTIVE RULES (${updatedRules.length}):*\n${rulesListStr}`;

            return await sock.sendMessage(from, { text: respText }, { quoted: kaif_msg });
        }

        // 4. EDIT RULE BY NUMBER e.g. .tc edit 1 <old> | <new>
        if (action === 'edit') {
            const afterEdit = rawBody.replace(/^\s*edit\s*/i, '').trim();
            const numMatch = afterEdit.match(/^(\d+)\s+(.+)$/s);
            if (!numMatch) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *Usage:* `.tc edit <rule #> <old pattern> | <new replacement>`\n💡 *Example:* `.tc edit 1 *OLD* | *NEW*`'
                }, { quoted: kaif_msg });
            }

            const idx = parseInt(numMatch[1], 10) - 1;
            const content = numMatch[2].trim();
            if (idx < 0 || idx >= currentRules.length) {
                return await sock.sendMessage(from, {
                    text: `⚠️ *Invalid rule number!* Range: 1 - ${currentRules.length}`
                }, { quoted: kaif_msg });
            }

            const splitRes = splitOldNew(content);
            let eOld = '';
            let eNew = '';
            if (splitRes) {
                eOld = splitRes.old;
                eNew = splitRes.new;
            } else {
                eOld = content;
                eNew = currentRules[idx].new;
            }

            currentRules[idx] = { old: eOld, new: eNew };
            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: currentRules,
                oldTextRegex: currentRules.map(r => r.old)
            });

            return await sock.sendMessage(from, {
                text: `⚡ * TEXT CHANGER*\n\n✏️ *Rule #${idx + 1} Updated:*\n• Old: \`${eOld}\`\n• New: ${eNew ? `\`${eNew}\`` : '_[Delete Watermark]_'}`
            }, { quoted: kaif_msg });
        }

        // 5. EDIT SPECIFIC RULE OLD PATTERN e.g. .tc old 1 <pattern>
        if (action === 'old' || action === 'oldtext') {
            const rawVal = rawBody.replace(/^\s*(?:old|oldtext)\s*/i, '').trim();
            const numMatch = rawVal.match(/^(\d+)\s+(.+)$/s);

            if (numMatch) {
                const idx = parseInt(numMatch[1], 10) - 1;
                const newOldPattern = numMatch[2].trim();
                if (idx < 0 || idx >= currentRules.length) {
                    return await sock.sendMessage(from, {
                        text: `⚠️ *Invalid rule number!* Range: 1 - ${currentRules.length}`
                    }, { quoted: kaif_msg });
                }

                currentRules[idx].old = newOldPattern;
                await kaif_updateGlobalAutoForward(sessId, {
                    replaceRules: currentRules,
                    oldTextRegex: currentRules.map(r => r.old)
                });

                return await sock.sendMessage(from, {
                    text: `⚡ * TEXT CHANGER*\n\n✏️ *Rule #${idx + 1} Old Pattern Updated:*\n\`${newOldPattern}\`\n➔ Replacement: \`${currentRules[idx].new}\``
                }, { quoted: kaif_msg });
            }

            if (!rawVal) {
                let rulesListStr = currentRules.length ? currentRules.map((r, i) => `*${i + 1}.* \`${r.old}\` ➔ \`${r.new}\``).join('\n') : '• _None Set_';
                return await sock.sendMessage(from, {
                    text: `⚡ *CURRENT OLD PATTERNS:*\n${rulesListStr}\n\n💡 *Update rule pattern:* \`.tc old <rule #> <new pattern>\``
                }, { quoted: kaif_msg });
            }

            const oldList = rawVal.split(/,|\n/).map(s => s.trim()).filter(Boolean);
            const defaultNew = globalCfg.newText || '';
            const newRules = oldList.map(old => ({ old, new: defaultNew }));
            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: newRules,
                oldTextRegex: oldList
            });

            return await sock.sendMessage(from, {
                text: `⚡ * TEXT CHANGER*\n\n📝 *OLD PATTERNS UPDATED:*\n${oldList.map((p, i) => `*${i + 1}.* \`${p}\``).join('\n')}`
            }, { quoted: kaif_msg });
        }

        // 6. EDIT SPECIFIC RULE NEW REPLACEMENT e.g. .tc new 1 <new text>
        if (action === 'new' || action === 'newtext' || action === 'replace') {
            const rawVal = rawBody.replace(/^\s*(?:new|newtext|replace)\s*/i, '').trim();
            const numMatch = rawVal.match(/^(\d+)\s+(.+)$/s);

            if (numMatch) {
                const idx = parseInt(numMatch[1], 10) - 1;
                const newReplText = numMatch[2].replace(/^[\r\n]+|[\r\n]+$/g, '');
                if (idx < 0 || idx >= currentRules.length) {
                    return await sock.sendMessage(from, {
                        text: `⚠️ *Invalid rule number!* Range: 1 - ${currentRules.length}`
                    }, { quoted: kaif_msg });
                }

                currentRules[idx].new = newReplText;
                await kaif_updateGlobalAutoForward(sessId, {
                    replaceRules: currentRules,
                    newText: currentRules[0]?.new || ''
                });

                return await sock.sendMessage(from, {
                    text: `⚡ * TEXT CHANGER*\n\n🔄 *Rule #${idx + 1} Replacement Text Updated:*\nPattern: \`${currentRules[idx].old}\`\n➔ New: \`${newReplText}\``
                }, { quoted: kaif_msg });
            }

            // Universal replacement update for all rules
            const universalNew = rawVal.replace(/^[\r\n]+|[\r\n]+$/g, '');
            const updatedRules = currentRules.map(r => ({ ...r, new: universalNew }));
            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: updatedRules,
                newText: universalNew
            });

            return await sock.sendMessage(from, {
                text: `⚡ * TEXT CHANGER*\n\n🔄 *REPLACEMENT TEXT UPDATED FOR ALL RULES:*\n\`${universalNew}\``
            }, { quoted: kaif_msg });
        }

        // 7. DELETE RULE BY NUMBER e.g. .tc del 1
        if (action === 'del' || action === 'delete' || action === 'remove') {
            const rawVal = rawBody.replace(/^\s*(?:del|delete|remove)\s*/i, '').trim();
            if (!rawVal) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *Usage:* `.tc del <rule #>`\n💡 *Example:* `.tc del 1` to remove Rule #1'
                }, { quoted: kaif_msg });
            }

            let updatedRules = [];
            let removedDesc = '';

            if (/^\d+$/.test(rawVal)) {
                const idx = parseInt(rawVal, 10) - 1;
                if (idx >= 0 && idx < currentRules.length) {
                    removedDesc = `Rule #${idx + 1}: \`${currentRules[idx].old}\` ➔ \`${currentRules[idx].new}\``;
                    updatedRules = currentRules.filter((_, i) => i !== idx);
                } else {
                    return await sock.sendMessage(from, {
                        text: `⚠️ *Invalid rule number!* Choose between 1 and ${currentRules.length}.`
                    }, { quoted: kaif_msg });
                }
            } else {
                const toDel = rawVal.split(/,|\n/).map(s => s.trim()).filter(Boolean);
                updatedRules = currentRules.filter(r => !toDel.includes(r.old));
                removedDesc = toDel.join(', ');
            }

            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: updatedRules,
                oldTextRegex: updatedRules.map(r => r.old),
                newText: updatedRules[0]?.new || ''
            });

            let rulesListStr = updatedRules.length 
                ? updatedRules.map((r, i) => `*${i + 1}.* \`${r.old}\` ➔ ${r.new ? `\`${r.new}\`` : '_[Delete]_'}`).join('\n') 
                : '• _No Rules Left_';

            return await sock.sendMessage(from, {
                text: `⚡ * TEXT CHANGER*\n\n🗑️ *Rule Removed:*\n${removedDesc}\n\n📝 *REMAINING RULES:*\n${rulesListStr}`
            }, { quoted: kaif_msg });
        }

        // 8. SET PAIR RULES (Multi-pair e.g. .tc set old 1 | new 1 ; old 2 | new 2)
        const hasSeparator = rawBody.includes('|') || rawBody.includes('=>') || rawBody.includes('->') || rawBody.includes('➔');
        if (action === 'set' || hasSeparator) {
            let inputToParse = rawBody;
            if (action === 'set') {
                inputToParse = rawBody.replace(/^\s*set\s+/i, '');
            }

            let newRules = [];

            // Multi-pair detection (semicolon or newline separated with pipes)
            if (inputToParse.includes('\n') || inputToParse.includes(';')) {
                const chunks = inputToParse.split(/[\n;]+/).map(s => s.trim()).filter(Boolean);
                chunks.forEach(chunk => {
                    const splitRes = splitOldNew(chunk);
                    if (splitRes && splitRes.old) {
                        newRules.push({ old: splitRes.old, new: splitRes.new });
                    }
                });
            } else {
                // Single line: old1, old2 | new
                const splitRes = splitOldNew(inputToParse);
                if (splitRes) {
                    const oldList = splitRes.old.split(/,|\n/).map(s => s.trim()).filter(Boolean);
                    newRules = oldList.map(old => ({ old, new: splitRes.new }));
                }
            }

            if (!newRules.length) {
                return await sock.sendMessage(from, {
                    text: '⚠️ *Usage:* `.tc set <old> | <new>`\n' +
                          '💡 *Multi-Pair Example:*\n' +
                          '`.tc set old 1 | new 1 ; old 2 | new 2`\n\n' +
                          '💡 *Multi-Line Example:*\n' +
                          '`.tc set\n*||•™𝐀𝐃𝐒🔝* | *Kaif Group*\n*ᴄᴏʟᴏᴜʀs ᴛᴠ* | *HUM TV*\n*𝗔ᵇᵇᵗᵃᵏᵏ 𝗗ʳᵃᵐᵉ  𝗦ᵉʳⁱᵃˡ* | *Kaif Drama*`'
                }, { quoted: kaif_msg });
            }

            await kaif_updateGlobalAutoForward(sessId, {
                replaceRules: newRules,
                oldTextRegex: newRules.map(r => r.old),
                newText: newRules[0]?.new || ''
            });

            let rulesListStr = newRules.map((r, i) => `*Rule ${i + 1}:*\n• Old: \`${r.old}\`\n• New: ${r.new ? `\`${r.new}\`` : '_[Delete Watermark]_'}`).join('\n\n');

            const respText = 
                `⚡ * TEXT CHANGER*\n\n` +
                `✅ *${newRules.length} Pair Rule(s) Configured Successfully!*\n\n` +
                `📝 *ACTIVE PAIR RULES:*\n${rulesListStr}\n\n` +
                `✨ *Each old pattern is replaced by its own unique replacement!*`;

            return await sock.sendMessage(from, { text: respText }, { quoted: kaif_msg });
        }

        // DEFAULT: DISPLAY CURRENT TEXT CHANGER VIP DASHBOARD
        const isAfActive = !!globalCfg.enabled;
        const sourcesCount = (globalCfg.sourceJids || []).length;
        const targetsCount = (globalCfg.targetJids || []).length;

        let rulesDisplayStr = currentRules.length 
            ? currentRules.map((r, i) => `*Rule ${i + 1}:*\n  • Old: \`${r.old}\`\n  ➔ New: ${r.new ? `\`${r.new}\`` : '_[Delete Watermark]_'}`).join('\n\n') 
            : '• _No Rules Set_';

        const afStatusBadge = isAfActive 
            ? `🟢 *ACTIVE* (${sourcesCount} Sources ➔ ${targetsCount} Targets)` 
            : `🔴 *PAUSED* (${sourcesCount} Sources ➔ ${targetsCount} Targets)`;

        const helpMenuText = 
            `⚡ ═══════════════════════ ⚡\n` +
            `    *MULTI-PAIR TEXT CHANGER*\n` +
            `⚡ ═══════════════════════ ⚡\n\n` +
            `📍 *CURRENT CHAT JID:*\n\`${from}\`\n\n` +
            `🔄 *AUTO-FORWARD STATUS:*\n${afStatusBadge}\n\n` +
            `📝 *ACTIVE PAIR RULES (${currentRules.length}):*\n${rulesDisplayStr}\n\n` +
            `───────────────────────────\n` +
            `💡 *COMMANDS & MULTI-PAIR EXAMPLES:*\n` +
            `• \`.tc example\` — View step-by-step example (1st Caption, then Document)\n` +
            `• \`.tc set old 1 | new 1 ; old 2 | new 2\` — Set multiple pair rules\n` +
            `• \`.tc add <old> | <new>\` — Add a new pair rule\n` +
            `• \`.tc new 1 <new text>\` — Change replacement for Rule #1\n` +
            `• \`.tc old 1 <pattern>\` — Change old pattern for Rule #1\n` +
            `• \`.tc edit 1 <old> | <new>\` — Edit Rule #1\n` +
            `• \`.tc del <#>\` — Delete rule by number (e.g. \`.tc del 1\`)\n` +
            `• \`.tc test <sample caption>\` — Test all rules on drama/movie caption\n` +
            `• \`.tc doc <filename.mkv>\` — Test rule cleaning on document file name\n` +
            `• \`.tc clear\` — Reset and clear all rules\n\n` +
            `👉 *Open Web Dashboard:* Scan QR or connect via index.html\n\n` +
            `✨ *Auto-Applies to BOTH 💬 Captions & 📄 Documents (.mkv, .mp4, etc.)!*`;

        return await sock.sendMessage(from, { text: helpMenuText }, { quoted: kaif_msg });
    }
};
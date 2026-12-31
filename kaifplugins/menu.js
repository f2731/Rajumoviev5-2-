/**
 * 👑 KAIF-MD-V6 VIP 👑
 * Menu Command
 * Developed by Kaif x Chaudhary
 */
module.exports = {
    name: 'menu',
    aliases: ['help', 'h'],
    category: 'Information',
    desc: 'Show all available commands',
    kaif_handler: async (kaif_sock, kaif_origin, context) => {
        const { kaif_plugins, kaif_sender, kaif_msg } = context;
        
        // Group commands by category (avoiding duplicates from aliases)
        const categories = {};
        const handledCommands = new Set();
        
        for (const [key, plugin] of kaif_plugins.entries()) {
            if (handledCommands.has(plugin.name)) continue;
            handledCommands.add(plugin.name);
            
            const category = plugin.category || 'General';
            if (!categories[category]) categories[category] = [];
            categories[category].push(plugin);
        }

        // Build the Menu String
        let menuText = `*BOT MENU*

📌 *Prefix:* .
⚙️ *Commands:* ${handledCommands.size}

`;
        
        for (const category in categories) {
            menuText += `┌───[ *${category.toUpperCase()}* ]───\n`;
            categories[category].forEach(cmd => {
                menuText += `│ • .${cmd.name}\n`;
            });
            menuText += `└─────────────────────\n\n`;
        }
        

        const mentionsList = (kaif_sender && (kaif_sender.endsWith('@s.whatsapp.net') || kaif_sender.endsWith('@lid'))) ? [kaif_sender] : [];

        try {
            await kaif_sock.sendMessage(kaif_origin, { 
                text: menuText,
                mentions: mentionsList
            }, { quoted: kaif_msg });
        } catch (e) {
            await kaif_sock.sendMessage(kaif_origin, { text: menuText });
        }
    }
};

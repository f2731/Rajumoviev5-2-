module.exports = {
    name: 'owner', aliases: ['creator', 'developer', 'dev', 'superowner'],
    category: 'Information', desc: 'Owner information',
    kaif_handler: async (sock, jid, context) =>
        sock.sendMessage(jid, {text: 'Owner contact is not configured.'}, {quoted: context?.kaif_msg})
};

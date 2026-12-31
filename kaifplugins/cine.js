const {
    executeMovieDownload,
    getMovieSenderName,
    cleanMovieTitle,
    fetchUrl,
    fetchImageBuffer,
    searchCinevood,
    getCinevoodDownloadLinks,
    getNexdriveEpisodes,
    findMatchingBatchOption,
    findMatchingEpisodeSourceOption,
    isBatchOrPackOption,
    enrichEpisodeOptions,
    sendEpisodesOneByOne
} = require('./movie');

// Active interactive sessions for Cinevood
const activeCineSessions = new Map();

function hasActiveSession(origin) {
    if (!origin || !activeCineSessions.has(origin)) return false;
    const session = activeCineSessions.get(origin);
    if (!session || !session.timestamp) return false;
    if (Date.now() - session.timestamp > 10 * 60 * 1000) {
        activeCineSessions.delete(origin);
        return false;
    }
    return true;
}

function getSessionTimestamp(origin) {
    if (!hasActiveSession(origin)) return 0;
    return activeCineSessions.get(origin)?.timestamp || 0;
}

// Session auto-cleanup after 10 minutes of inactivity
setInterval(() => {
    const now = Date.now();
    for (const [origin, session] of activeCineSessions.entries()) {
        if (session && session.timestamp && (now - session.timestamp > 10 * 60 * 1000)) {
            activeCineSessions.delete(origin);
        }
    }
}, 3 * 60 * 1000).unref();

module.exports = {
    name: 'cine',
    aliases: ['cinevood', 'cinewood', 'cinevood.college'],
    category: 'Tools',
    desc: 'Search, stream, and download movies & web series from Cinevood (https://cinevood.college/)',
    hasActiveSession,
    getSessionTimestamp,
    searchCinevood,
    getCinevoodDownloadLinks,
    kaif_handler: async (kaif_sock, kaif_origin, context) => {
        const { kaif_args, kaif_text, text, kaif_msg } = context || {};
        let query = '';
        if (kaif_args && Array.isArray(kaif_args) && kaif_args.length > 0) {
            query = kaif_args.join(' ').trim();
        } else if (kaif_text) {
            query = kaif_text.replace(/^\.\w+\s*/, '').trim();
        } else if (text) {
            query = text.replace(/^\.\w+\s*/, '').trim();
        }

        const selectedNum = parseInt(query, 10);
        const actionToken = String(query || '').trim().toLowerCase();
        const isSendAllToken = ['0', 'all', 'sendall', 'send-all', 'send_all', 'onebyone', '1by1'].includes(actionToken);
        const isZipAllToken = ['00', 'zip', 'z', 'batch', 'allzip', 'zipall'].includes(actionToken);
        const hasSelection = !isNaN(selectedNum) && selectedNum > 0;
        const movieSender = await getMovieSenderName(context?.sessionId);

        // ---------------------------------------------------------------------
        // HANDLE NUMERIC SELECTION (Active Sessions)
        // ---------------------------------------------------------------------
        if (hasActiveSession(kaif_origin) && (hasSelection || isSendAllToken || isZipAllToken)) {
            const session = activeCineSessions.get(kaif_origin);
            if (session && session.stage === 'EPISODES' && (isSendAllToken || isZipAllToken)) {
                if (isSendAllToken) {
                    activeCineSessions.delete(kaif_origin);
                    await sendEpisodesOneByOne(kaif_sock, kaif_origin, session, kaif_msg);
                    return;
                }
                const batchOption = findMatchingBatchOption(session.parentOptions || [], session.qualityTitle || session.movieTitle || '');
                if (!batchOption) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: `❌ *No ZIP/Batch option is available for this season.*\n👇 Reply with *.cine 0* to receive all episodes 1 by 1 on WhatsApp.`
                    }, { quoted: kaif_msg });
                }
                activeCineSessions.delete(kaif_origin);
                await executeMovieDownload(
                    kaif_sock,
                    kaif_origin,
                    batchOption,
                    session.movieTitle,
                    session.posterUrl,
                    kaif_msg,
                    session.sessionId || context?.sessionId,
                    session.qualityCaption
                );
                return;
            }
            if (session && session.stage === 'PACK_CHOICE' && (selectedNum === 1 || selectedNum === 2)) {
                activeCineSessions.delete(kaif_origin);
                if (selectedNum === 1) {
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        session.packOption,
                        session.movieTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                } else {
                    await sendEpisodesOneByOne(kaif_sock, kaif_origin, session, kaif_msg);
                }
                return;
            }
            if (session && session.stage === 'SEARCH' && session.results && hasSelection) {
                const selectedMovie = session.results[selectedNum - 1];
                if (selectedMovie) {
                    try {
                        await kaif_sock.sendMessage(kaif_origin, {
                            text: `🔍 *Loading download options from Cinevood for:* "${selectedMovie.title}"...`
                        }, { quoted: kaif_msg });
                    } catch (e) { }

                    try {
                        const movie = await getCinevoodDownloadLinks(selectedMovie.url);
                        if (!movie.links || movie.links.length === 0) {
                            return await kaif_sock.sendMessage(kaif_origin, {
                                text: '❌ No direct download links found for this Cinevood title. Try another result.'
                            }, { quoted: kaif_msg });
                        }

                        let caption = `🎬 *${movie.title}*\n\n`;
                        caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                        movie.links.forEach((dl, idx) => {
                            caption += `*${idx + 1}.* ${dl.text}\n`;
                        });
                        caption += `\n👇 *REPLY WITH .cine 1, .cine 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                        caption += `📲 *${movieSender}*`;

                        activeCineSessions.set(kaif_origin, {
                            stage: 'QUALITIES',
                            movieTitle: movie.title,
                            posterUrl: movie.posterUrl || selectedMovie.posterUrl || null,
                            options: movie.links,
                            qualityCaption: caption,
                            sessionId: context?.sessionId,
                            timestamp: Date.now()
                        });

                        return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
                    } catch (err) {
                        return await kaif_sock.sendMessage(kaif_origin, {
                            text: `❌ *Error loading Cinevood details:* ${err.message}`
                        }, { quoted: kaif_msg });
                    }
                }
            } else if (session && session.stage === 'QUALITIES' && session.options) {
                const selectedOption = session.options[selectedNum - 1];
                if (selectedOption) {
                    if (selectedOption.url && (selectedOption.url.includes('nexdrive') || selectedOption.url.includes('mobilejsr'))) {
                        try {
                            const epCheck = await getNexdriveEpisodes(selectedOption.url, selectedOption.qualityLabel || selectedOption.text);
                            if (epCheck.isSeries && epCheck.episodes.length > 0) {
                                const episodeOptions = await enrichEpisodeOptions(epCheck.episodes, session.options || [], selectedOption);
                                let epCaption = `🎬 *${session.movieTitle}*\n`;
                                epCaption += `📺 *${epCheck.qualityTitle}*\n\n`;
                                epCaption += `✅ *SELECT EPISODE TO RECEIVE DOCUMENT:*\n\n`;
                                episodeOptions.forEach((ep, idx) => {
                                    epCaption += `*${idx + 1}.* ${ep.text}\n`;
                                });
                                epCaption += `\n📦 *SEASON OPTIONS:*\n`;
                                epCaption += `*0.* 📥 Download All — Send 1 by 1 on WhatsApp *(No ZIP)*\n`;
                                const batchOptForSeason = findMatchingBatchOption(session.options || [], epCheck.qualityTitle || selectedOption.qualityLabel || selectedOption.text);
                                if (batchOptForSeason) {
                                    epCaption += `*00.* 📦 Download All — Season ZIP Archive\n`;
                                }
                                epCaption += `\n👇 *REPLY WITH .cine 1, .cine 2, OR JUST 1, 2 FOR ONE EPISODE!*\n`;
                                epCaption += `*REPLY .cine 0 FOR 1-BY-1${batchOptForSeason ? ' OR .cine 00 FOR ZIP' : ''}.*\n\n`;
                                epCaption += `📲 *${movieSender}*`;

                                activeCineSessions.set(kaif_origin, {
                                    stage: 'EPISODES',
                                    movieTitle: session.movieTitle,
                                    posterUrl: session.posterUrl,
                                    options: episodeOptions,
                                    parentOptions: session.options || [],
                                    qualityTitle: epCheck.qualityTitle || selectedOption.qualityLabel || selectedOption.text,
                                    qualityCaption: epCaption,
                                    sessionId: session.sessionId || context?.sessionId,
                                    timestamp: Date.now()
                                });

                                return await kaif_sock.sendMessage(kaif_origin, { text: epCaption }, { quoted: kaif_msg });
                            }
                        } catch (e) {}
                    }

                    // If a Batch/ZIP season pack was selected, offer ZIP vs sequential 1-by-1 delivery
                    if (isBatchOrPackOption(selectedOption) && selectedOption.url && /nexdrive|mobilejsr/i.test(selectedOption.url)) {
                        const sourceOption = findMatchingEpisodeSourceOption(session.options || [], selectedOption);
                        if (sourceOption) {
                            try {
                                const epSource = await getNexdriveEpisodes(sourceOption.url, sourceOption.qualityLabel || sourceOption.text);
                                if (epSource.isSeries && epSource.episodes.length > 0) {
                                    const packEpisodes = await enrichEpisodeOptions(epSource.episodes, session.options || [], sourceOption);
                                    let packCaption = `🎬 *${session.movieTitle}*\n`;
                                    packCaption += `📦 *${selectedOption.text}*\n\n`;
                                    packCaption += `✅ *HOW DO YOU WANT TO RECEIVE THIS SEASON?*\n\n`;
                                    packCaption += `*1.* 📦 Download All as ZIP Archive (single file)\n`;
                                    packCaption += `*2.* 📲 Send All Episodes 1 by 1 on WhatsApp *(No ZIP)*\n\n`;
                                    packCaption += `📺 *Episodes:* ${packEpisodes.length}\n`;
                                    packCaption += `👇 *REPLY WITH .cine 1 FOR ZIP OR .cine 2 FOR 1-BY-1!*\n\n`;
                                    packCaption += `📲 *${movieSender}*`;
                                    activeCineSessions.set(kaif_origin, {
                                        stage: 'PACK_CHOICE',
                                        movieTitle: session.movieTitle,
                                        posterUrl: session.posterUrl,
                                        packOption: selectedOption,
                                        options: packEpisodes,
                                        qualityTitle: epSource.qualityTitle || selectedOption.qualityLabel || selectedOption.text,
                                        qualityCaption: packCaption,
                                        sessionId: session.sessionId || context?.sessionId,
                                        timestamp: Date.now()
                                    });
                                    return await kaif_sock.sendMessage(kaif_origin, { text: packCaption }, { quoted: kaif_msg });
                                }
                            } catch (e) {}
                        }
                    }

                    activeCineSessions.delete(kaif_origin);
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        selectedOption,
                        session.movieTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                    return;
                }
            } else if (session && session.stage === 'EPISODES' && session.options && selectedNum > 0) {
                const selectedEpisode = session.options[selectedNum - 1];
                if (selectedEpisode) {
                    activeCineSessions.delete(kaif_origin);
                    const epTitle = selectedEpisode.episodeLabel
                        ? `${session.movieTitle} - ${selectedEpisode.episodeLabel}`
                        : session.movieTitle;
                    await executeMovieDownload(
                        kaif_sock,
                        kaif_origin,
                        selectedEpisode,
                        epTitle,
                        session.posterUrl,
                        kaif_msg,
                        session.sessionId || context?.sessionId,
                        session.qualityCaption
                    );
                    return;
                }
            }
        }

        // ---------------------------------------------------------------------
        // HELP MESSAGE
        // ---------------------------------------------------------------------
        if (!query) {
            let helpMsg = `*🎬 CINEVOOD DIRECT DOWNLOADER*\n\n`;
            helpMsg += `📌 *Usage Examples:*\n`;
            helpMsg += `• \`.cine Pushpa 2\` or \`.cinevood KGF\` — Search movies & web series on Cinevood\n`;
            helpMsg += `• \`.cine <cinevood_url>\` — View download qualities directly\n`;
            helpMsg += `• \`.cine 1\` or just \`1\` — Reply with number to select quality / episode\n`;
            helpMsg += `• \`.cine 0\` or just \`0\` — Send all web-series episodes 1 by 1 *(No ZIP)*\n`;
            helpMsg += `• \`.cine 00\` or just \`00\` — Download full Season ZIP archive\n\n`;
            helpMsg += `⚡ High-speed direct streaming via Cloudflare R2 / Direct CDN up to 2GB supported!\n\n`;
            helpMsg += `📲 *${movieSender}*`;
            return await kaif_sock.sendMessage(kaif_origin, { text: helpMsg }, { quoted: kaif_msg });
        }

        // ---------------------------------------------------------------------
        // DIRECT CINEVOOD POST LINK INPUT
        // ---------------------------------------------------------------------
        if (/https?:\/\/[^\s/]*cinevood[^\s/]*/i.test(query)) {
            try {
                await kaif_sock.sendMessage(kaif_origin, {
                    text: '🔍 *Fetching qualities from Cinevood post...*'
                }, { quoted: kaif_msg });
            } catch (e) { }

            try {
                const movie = await getCinevoodDownloadLinks(query);
                if (!movie.links || movie.links.length === 0) {
                    return await kaif_sock.sendMessage(kaif_origin, {
                        text: '❌ No download links found on this Cinevood page.'
                    }, { quoted: kaif_msg });
                }

                let caption = `🎬 *${movie.title}*\n\n`;
                caption += `✅ *SELECT QUALITY OPTION TO RECEIVE DOCUMENT:*\n\n`;
                movie.links.forEach((dl, idx) => {
                    caption += `*${idx + 1}.* ${dl.text}\n`;
                });
                caption += `\n👇 *REPLY WITH .cine 1, .cine 2, OR JUST 1, 2 TO RECEIVE DOCUMENT!*\n\n`;
                caption += `📲 *${movieSender}*`;

                activeCineSessions.set(kaif_origin, {
                    stage: 'QUALITIES',
                    movieTitle: movie.title,
                    posterUrl: movie.posterUrl || null,
                    options: movie.links,
                    qualityCaption: caption,
                    sessionId: context?.sessionId,
                    timestamp: Date.now()
                });

                return await kaif_sock.sendMessage(kaif_origin, { text: caption }, { quoted: kaif_msg });
            } catch (err) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *Error loading Cinevood page:* ${err.message}`
                }, { quoted: kaif_msg });
            }
        }

        // ---------------------------------------------------------------------
        // KEYWORD SEARCH ON CINEVOOD
        // ---------------------------------------------------------------------
        try {
            await kaif_sock.sendMessage(kaif_origin, {
                text: `🔎 *Searching Cinevood for:* "${query}"...`
            }, { quoted: kaif_msg });
        } catch (e) { }

        try {
            const searchResults = await searchCinevood(query);
            if (!searchResults || searchResults.length === 0) {
                return await kaif_sock.sendMessage(kaif_origin, {
                    text: `❌ *No movies found on Cinevood for:* "${query}"\n\nPlease check spelling or try another keyword.`
                }, { quoted: kaif_msg });
            }

            const topResults = searchResults.slice(0, 8);
            activeCineSessions.set(kaif_origin, {
                stage: 'SEARCH',
                query: query,
                results: topResults,
                timestamp: Date.now()
            });

            let responseText = `🔎 *CINEVOOD SEARCH RESULTS FOR:* "${query}"\n\n`;
            topResults.forEach((res, idx) => {
                responseText += `*${idx + 1}.* ${res.title}\n`;
            });
            responseText += `\n👇 *REPLY WITH .cine 1, .cine 2, OR JUST 1, 2 TO SELECT MOVIE!*\n\n`;
            responseText += `📲 *${movieSender}*`;

            return await kaif_sock.sendMessage(kaif_origin, { text: responseText }, { quoted: kaif_msg });
        } catch (error) {
            console.error('[CINE] Search error:', error);
            return await kaif_sock.sendMessage(kaif_origin, {
                text: `❌ *Cinevood Search Error:* ${error.message}`
            }, { quoted: kaif_msg });
        }
    }
};

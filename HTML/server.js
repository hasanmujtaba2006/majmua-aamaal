const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

process.on('uncaughtException', (err) => {
    console.error('CRITICAL ERROR:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

const SESSIONS_FILE = path.join(__dirname, 'sessions.json');

function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            const data = fs.readFileSync(SESSIONS_FILE, 'utf8');
            const loaded = JSON.parse(data);
            for (const id in loaded) {
                loaded[id].users = [];
                loaded[id].adminId = null;
                loaded[id].khatmType = loaded[id].khatmType === 'khwajgan' ? 'khwajgan' : 'qadirya';
                // Set a timeout to clean up the session if no admin rejoins in 10 minutes
                loaded[id].timeout = setTimeout(() => {
                    if (sessions && sessions[id] && !sessions[id].adminId) {
                        if (pendingBroadcasts[id]) {
                            clearTimeout(pendingBroadcasts[id]);
                            delete pendingBroadcasts[id];
                        }
                        delete sessions[id];
                        saveSessions();
                        io.emit('sessionList', getPublicSessionList());
                        broadcastOnlineStats();
                        console.log(`Session ${id} cleaned up due to startup inactivity.`);
                    }
                }, 10 * 60 * 1000);
            }
            console.log(`Loaded ${Object.keys(loaded).length} persistent sessions.`);
            return loaded;
        }
    } catch (err) {
        console.error("Error loading sessions:", err);
    }
    return {};
}

function saveSessions() {
    try {
        const toSave = {};
        for (const id in sessions) {
            const s = sessions[id];
            toSave[id] = {
                id: s.id,
                name: s.name,
                password: s.password,
                adminToken: s.adminToken,
                khatmType: s.khatmType || 'qadirya',
                currentZikrIndex: s.currentZikrIndex,
                currentCount: s.currentCount,
                users: [],
                adminId: null
            };
        }
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(toSave, null, 2), 'utf8');
    } catch (err) {
        console.error("Error saving sessions:", err);
    }
}

const app = express();
const server = http.createServer(app);

// Kills the cache and unregisters Service Workers automatically (skip API routes)
app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        return next();
    }
    res.setHeader('Clear-Site-Data', '"cache", "executionContexts"'); 
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
});

const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    transports: ['websocket', 'polling']
});

const possiblePaths = [
    path.join(__dirname, 'public'),
    path.join(__dirname, '')
];

let staticPath = null;
for (const p of possiblePaths) {
    if (fs.existsSync(path.join(p, 'index.html'))) {
        staticPath = p;
        break;
    }
}
if (staticPath) app.use(express.static(staticPath));

let sessions = loadSessions(); 

let pendingBroadcasts = {};

// --- LIVE VISITOR / ACTIVE USER TRACKING ---
const activeClients = new Map(); // socket.id -> { clientId, platform, connectedAt }
let statsDateKey = new Date().toISOString().slice(0, 10);
let peakOnlineToday = 0;
let totalVisitsToday = 0;
const seenVisitorsToday = new Set();

function ensureStatsDate() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== statsDateKey) {
        statsDateKey = today;
        peakOnlineToday = 0;
        totalVisitsToday = 0;
        seenVisitorsToday.clear();
    }
}

function getOnlineStats() {
    ensureStatsDate();
    const uniqueAll = new Set();
    const uniqueWeb = new Set();
    const uniqueApp = new Set();

    for (const [socketId, info] of activeClients.entries()) {
        const key = (info && info.clientId) ? info.clientId : socketId;
        uniqueAll.add(key);
        if (info && info.platform === 'app') {
            uniqueApp.add(key);
        } else {
            uniqueWeb.add(key);
        }
    }

    const onlineCount = uniqueAll.size;
    if (onlineCount > peakOnlineToday) peakOnlineToday = onlineCount;

    return {
        onlineCount,
        webCount: uniqueWeb.size,
        appCount: uniqueApp.size,
        connections: activeClients.size,
        activeSessions: Object.keys(sessions).length,
        peakToday: peakOnlineToday,
        visitsToday: totalVisitsToday,
        date: statsDateKey,
        timestamp: new Date().toISOString()
    };
}

function broadcastOnlineStats() {
    const stats = getOnlineStats();
    io.emit('updateUserCount', stats.onlineCount);
    io.emit('updateOnlineStats', stats);
}

app.get('/api/stats', (req, res) => {
    res.json({
        ...getOnlineStats(),
        uptimeSeconds: Math.floor(process.uptime())
    });
});

function broadcastSessionState(sessionId) {
    if (pendingBroadcasts[sessionId]) {
        clearTimeout(pendingBroadcasts[sessionId]);
        delete pendingBroadcasts[sessionId];
    }
    const session = sessions[sessionId];
    if (session) {
        io.to(sessionId).emit('updateState', getSessionState(sessionId));
        saveSessions();
    }
} 

// --- TEXT CONTENT (Indo-Pak Mushaf Verified) ---
const bismillahText = `بِسْمِ اللّٰهِ الرَّحْمٰنِ الرَّحِيْمِ`;

const surahFatihaText = `${bismillahText}
اَلْحَمْدُ لِلّٰهِ رَبِّ الْعٰلَمِیْنَۙ (1) الرَّحْمٰنِ الرَّحِیْمِۙ (2) مٰلِكِ یَوْمِ الدِّیْنِﭤ(3) اِیَّاكَ نَعْبُدُ وَ اِیَّاكَ نَسْتَعِیْنُﭤ(4) اِهْدِنَا الصِّرَاطَ الْمُسْتَقِیْمَۙ (5) صِرَاطَ الَّذِیْنَ اَنْعَمْتَ عَلَیْهِمْ ﴰ غَیْرِ الْمَغْضُوْبِ عَلَیْهِمْ وَ لَا الضَّآلِّیْنَ۠ (7)`;

const surahSharhText = `${bismillahText}
اَلَمْ نَشْرَحْ لَكَ صَدْرَكَۙ۝١ وَ وَضَعْنَا عَنْكَ وِزْرَكَۙ۝٢ الَّذِیْۤ اَنْقَضَ ظَهْرَكَۙ۝٣ وَ رَفَعْنَا لَكَ ذِكْرَكَ ؕ۝٤ فَاِنَّ مَعَ الْعُسْرِ یُسْرًاۙ۝٥ اِنَّ مَعَ الْعُسْرِ یُسْرًا ؕ۝٦ فَاِذَا فَرَغْتَ فَانْصَبْۙ۝٧ وَ اِلٰى رَبِّكَ فَارْغَبْ۝٨`;

const surahIkhlasText = `${bismillahText}
قُلْ هُوَ اللّٰهُ اَحَدٌۚ (1) اَللّٰهُ الصَّمَدُۚ (2) لَمْ یَلِدْ ﳔ وَ لَمْ یُوْلَدْۙ (3) وَ لَمْ یَكُنْ لَّهٗ كُفُوًا اَحَدٌ۠ (4)`;

const surahYaseenText = `${bismillahText}
یٰسٓۚ (1) وَ الْقُرْاٰنِ الْحَكِیْمِۙ (2) اِنَّكَ لَمِنَ الْمُرْسَلِیْنَۙ (3) عَلٰى صِرَاطٍ مُّسْتَقِیْمٍﭤ(4) تَنْزِیْلَ الْعَزِیْزِ الرَّحِیْمِۙ (5) لِتُنْذِرَ قَوْمًا مَّاۤ اُنْذِرَ اٰبَآؤُهُمْ فَهُمْ غٰفِلُوْنَ(6) لَقَدْ حَقَّ الْقَوْلُ عَلٰۤى اَكْثَرِهِمْ فَهُمْ لَا یُؤْمِنُوْنَ(7) اِنَّا جَعَلْنَا فِیْۤ اَعْنَاقِهِمْ اَغْلٰلًا فَهِیَ اِلَى الْاَذْقَانِ فَهُمْ مُّقْمَحُوْنَ(8) وَ جَعَلْنَا مِنْۢ بَیْنِ اَیْدِیْهِمْ سَدًّا وَّ مِنْ خَلْفِهِمْ سَدًّا فَاَغْشَیْنٰهُمْ فَهُمْ لَا یُبْصِرُوْنَ(9) وَ سَوَآءٌ عَلَیْهِمْ ءَاَنْذَرْتَهُمْ اَمْ لَمْ تُنْذِرْهُمْ لَا یُؤْمِنُوْنَ(10) اِنَّمَا تُنْذِرُ مَنِ اتَّبَعَ الذِّكْرَ وَ خَشِیَ الرَّحْمٰنَ بِالْغَیْبِۚ-فَبَشِّرْهُ بِمَغْفِرَةٍ وَّ اَجْرٍ كَرِیْمٍ(11) اِنَّا نَحْنُ نُحْیِ الْمَوْتٰى وَ نَكْتُبُ مَا قَدَّمُوْا وَ اٰثَارَهُمْۣؕ-وَ كُلَّ شَیْءٍ اَحْصَیْنٰهُ فِیْۤ اِمَامٍ مُّبِیْنٍ۠ (12)
۩ رُكُوْع ١ ۩

وَ اضْرِبْ لَهُمْ مَّثَلًا اَصْحٰبَ الْقَرْیَةِۘ-اِذْ جَآءَهَا الْمُرْسَلُوْنَۚ (13) اِذْ اَرْسَلْنَاۤ اِلَیْهِمُ اثْنَیْنِ فَكَذَّبُوْهُمَا فَعَزَّزْنَا بِثَالِثٍ فَقَالُوْۤا اِنَّاۤ اِلَیْكُمْ مُّرْسَلُوْنَ(14) قَالُوْا مَاۤ اَنْتُمْ اِلَّا بَشَرٌ مِّثْلُنَاۙ-وَ مَاۤ اَنْزَلَ الرَّحْمٰنُ مِنْ شَیْءٍۙ-اِنْ اَنْتُمْ اِلَّا تَكْذِبُوْنَ(15) قَالُوْا رَبُّنَا یَعْلَمُ اِنَّاۤ اِلَیْكُمْ لَمُرْسَلُوْنَ(16) وَ مَا عَلَیْنَاۤ اِلَّا الْبَلٰغُ الْمُبِیْنُ(17) قَالُوْۤا اِنَّا تَطَیَّرْنَا بِكُمْۚ-لَىٕنْ لَّمْ تَنْتَهُوْا لَنَرْجُمَنَّكُمْ وَ لَیَمَسَّنَّكُمْ مِّنَّا عَذَابٌ اَلِیْمٌ(18) قَالُوْا طَآىٕرُكُمْ مَّعَكُمْؕ-اَىٕنْ ذُكِّرْتُمْؕ-بَلْ اَنْتُمْ قَوْمٌ مُّسْرِفُوْنَ(19) وَ جَآءَ مِنْ اَقْصَا الْمَدِیْنَةِ رَجُلٌ یَّسْعٰى قَالَ یٰقَوْمِ اتَّبِعُوا الْمُرْسَلِیْنَۙ (20) اتَّبِعُوْا مَنْ لَّا یَسْــٴَـلُكُمْ اَجْرًا وَّ هُمْ مُّهْتَدُوْنَ(21) وَ مَا لِیَ لَاۤ اَعْبُدُ الَّذِیْ فَطَرَنِیْ وَ اِلَیْهِ تُرْجَعُوْنَ(22) ءَاَتَّخِذُ مِنْ دُوْنِهٖۤ اٰلِهَةً اِنْ یُّرِدْنِ الرَّحْمٰنُ بِضُرٍّ لَّا تُغْنِ عَنِّیْ شَفَاعَتُهُمْ شَیْــٴًـا وَّ لَا یُنْقِذُوْنِۚ (23) اِنِّیْۤ اِذًا لَّفِیْ ضَلٰلٍ مُّبِیْنٍ(24) اِنِّیْۤ اٰمَنْتُ بِرَبِّكُمْ فَاسْمَعُوْنِﭤ(25) قِیْلَ ادْخُلِ الْجَنَّةَؕ-قَالَ یٰلَیْتَ قَوْمِیْ یَعْلَمُوْنَۙ (26) بِمَا غَفَرَ لِیْ رَبِّیْ وَ جَعَلَنِیْ مِنَ الْمُكْرَمِیْنَ(27) وَ مَاۤ اَنْزَلْنَا عَلٰى قَوْمِهٖ مِنْۢ بَعْدِهٖ مِنْ جُنْدٍ مِّنَ السَّمَآءِ وَ مَا كُنَّا مُنْزِلِیْنَ(28) اِنْ كَانَتْ اِلَّا صَیْحَةً وَّاحِدَةً فَاِذَا هُمْ خٰمِدُوْنَ(29) یٰحَسْرَةً عَلَى الْعِبَادِۣۚ-مَا یَاْتِیْهِمْ مِّنْ رَّسُوْلٍ اِلَّا كَانُوْا بِهٖ یَسْتَهْزِءُوْنَ(30) اَلَمْ یَرَوْا كَمْ اَهْلَكْنَا قَبْلَهُمْ مِّنَ الْقُرُوْنِ اَنَّهُمْ اِلَیْهِمْ لَا یَرْجِعُوْنَﭤ(31) وَ اِنْ كُلٌّ لَّمَّا جَمِیْعٌ لَّدَیْنَا مُحْضَرُوْنَ۠ (32)
۩ رُكُوْع ٢ ۩

وَ اٰیَةٌ لَّهُمُ الْاَرْضُ الْمَیْتَةُ ۚۖ-اَحْیَیْنٰهَا وَ اَخْرَجْنَا مِنْهَا حَبًّا فَمِنْهُ یَاْكُلُوْنَ(33) وَ جَعَلْنَا فِیْهَا جَنّٰتٍ مِّنْ نَّخِیْلٍ وَّ اَعْنَابٍ وَّ فَجَّرْنَا فِیْهَا مِنَ الْعُیُوْنِۙ (34) لِیَاْكُلُوْا مِنْ ثَمَرِهٖۙ-وَ مَا عَمِلَتْهُ اَیْدِیْهِمْؕ-اَفَلَا یَشْكُرُوْنَ(35) سُبْحٰنَ الَّذِیْ خَلَقَ الْاَزْوَاجَ كُلَّهَا مِمَّا تُنْۢبِتُ الْاَرْضُ وَ مِنْ اَنْفُسِهِمْ وَ مِمَّا لَا یَعْلَمُوْنَ(36) وَ اٰیَةٌ لَّهُمُ الَّیْلُ ۚۖ-نَسْلَخُ مِنْهُ النَّهَارَ فَاِذَا هُمْ مُّظْلِمُوْنَۙ (37) وَ الشَّمْسُ تَجْرِیْ لِمُسْتَقَرٍّ لَّهَاؕ-ذٰلِكَ تَقْدِیْرُ الْعَزِیْزِ الْعَلِیْمِﭤ(38) وَ الْقَمَرَ قَدَّرْنٰهُ مَنَازِلَ حَتّٰى عَادَ كَالْعُرْجُوْنِ الْقَدِیْمِ(39) لَا الشَّمْسُ یَنْۢبَغِیْ لَهَاۤ اَنْ تُدْرِكَ الْقَمَرَ وَ لَا الَّیْلُ سَابِقُ النَّهَارِؕ-وَ كُلٌّ فِیْ فَلَكٍ یَّسْبَحُوْنَ(40) وَ اٰیَةٌ لَّهُمْ اَنَّا حَمَلْنَا ذُرِّیَّتَهُمْ فِی الْفُلْكِ الْمَشْحُوْنِۙ (41) وَ خَلَقْنَا لَهُمْ مِّنْ مِّثْلِهٖ مَا یَرْكَبُوْنَ(42) وَ اِنْ نَّشَاْ نُغْرِقْهُمْ فَلَا صَرِیْخَ لَهُمْ وَ لَا هُمْ یُنْقَذُوْنَۙ (43) اِلَّا رَحْمَةً مِّنَّا وَ مَتَاعًا اِلٰى حِیْنٍ(44) وَ اِذَا قِیْلَ لَهُمُ اتَّقُوْا مَا بَیْنَ اَیْدِیْكُمْ وَ مَا خَلْفَكُمْ لَعَلَّكُمْ تُرْحَمُوْنَ(45) وَ مَا تَاْتِیْهِمْ مِّنْ اٰیَةٍ مِّنْ اٰیٰتِ رَبِّهِمْ اِلَّا كَانُوْا عَنْهَا مُعْرِضِیْنَ(46) وَ اِذَا قِیْلَ لَهُمْ اَنْفِقُوْا مِمَّا رَزَقَكُمُ اللّٰهُۙ-قَالَ الَّذِیْنَ كَفَرُوْا لِلَّذِیْنَ اٰمَنُوْۤا اَنُطْعِمُ مَنْ لَّوْ یَشَآءُ اللّٰهُ اَطْعَمَهٗۤ ﳓ اِنْ اَنْتُمْ اِلَّا فِیْ ضَلٰلٍ مُّبِیْنٍ(47) وَ یَقُوْلُوْنَ مَتٰى هٰذَا الْوَعْدُ اِنْ كُنْتُمْ صٰدِقِیْنَ(48) مَا یَنْظُرُوْنَ اِلَّا صَیْحَةً وَّاحِدَةً تَاْخُذُهُمْ وَ هُمْ یَخِصِّمُوْنَ(49) فَلَا یَسْتَطِیْعُوْنَ تَوْصِیَةً وَّ لَاۤ اِلٰۤى اَهْلِهِمْ یَرْجِعُوْنَ۠ (50)
۩ رُكُوْع ٣ ۩

وَ نُفِخَ فِی الصُّوْرِ فَاِذَا هُمْ مِّنَ الْاَجْدَاثِ اِلٰى رَبِّهِمْ یَنْسِلُوْنَ(51) قَالُوْا یٰوَیْلَنَا مَنْۢ بَعَثَنَا مِنْ مَّرْقَدِنَاﱃ هٰذَا مَا وَعَدَ الرَّحْمٰنُ وَ صَدَقَ الْمُرْسَلُوْنَ(52) اِنْ كَانَتْ اِلَّا صَیْحَةً وَّاحِدَةً فَاِذَا هُمْ جَمِیْعٌ لَّدَیْنَا مُحْضَرُوْنَ(53) فَالْیَوْمَ لَا تُظْلَمُ نَفْسٌ شَیْــٴًـا وَّ لَا تُجْزَوْنَ اِلَّا مَا كُنْتُمْ تَعْمَلُوْنَ(54) اِنَّ اَصْحٰبَ الْجَنَّةِ الْیَوْمَ فِیْ شُغُلٍ فٰكِهُوْنَۚ (55) هُمْ وَ اَزْوَاجُهُمْ فِیْ ظِلٰلٍ عَلَى الْاَرَآىٕكِ مُتَّكِــٴُـوْنَ (56) لَهُمْ فِیْهَا فَاكِهَةٌ وَّ لَهُمْ مَّا یَدَّعُوْنَﭕ(57) سَلٰمٌ- قَوْلًا مِّنْ رَّبٍّ رَّحِیْمٍ(58) وَ امْتَازُوا الْیَوْمَ اَیُّهَا الْمُجْرِمُوْنَ(59) اَلَمْ اَعْهَدْ اِلَیْكُمْ یٰبَنِیْۤ اٰدَمَ اَنْ لَّا تَعْبُدُوا الشَّیْطٰنَۚ-اِنَّهٗ لَكُمْ عَدُوٌّ مُّبِیْنٌۙ (60) وَّ اَنِ اعْبُدُوْنِیْﳳ-هٰذَا صِرَاطٌ مُّسْتَقِیْمٌ(61) وَ لَقَدْ اَضَلَّ مِنْكُمْ جِبِلًّا كَثِیْرًاؕ-اَفَلَمْ تَكُوْنُوْا تَعْقِلُوْنَ(62) هٰذِهٖ جَهَنَّمُ الَّتِیْ كُنْتُمْ تُوْعَدُوْنَ(63) اِصْلَوْهَا الْیَوْمَ بِمَا كُنْتُمْ تَكْفُرُوْنَ(64) اَلْیَوْمَ نَخْتِمُ عَلٰۤى اَفْوَاهِهِمْ وَ تُكَلِّمُنَاۤ اَیْدِیْهِمْ وَ تَشْهَدُ اَرْجُلُهُمْ بِمَا كَانُوْا یَكْسِبُوْنَ(65) وَ لَوْ نَشَآءُ لَطَمَسْنَا عَلٰۤى اَعْیُنِهِمْ فَاسْتَبَقُوا الصِّرَاطَ فَاَنّٰى یُبْصِرُوْنَ(66) وَ لَوْ نَشَآءُ لَمَسَخْنٰهُمْ عَلٰى مَكَانَتِهِمْ فَمَا اسْتَطَاعُوْا مُضِیًّا وَّ لَا یَرْجِعُوْنَ۠ (67)
۩ رُكُوْع ٤ ۩

وَ مَنْ نُّعَمِّرْهُ نُنَكِّسْهُ فِی الْخَلْقِؕ-اَفَلَا یَعْقِلُوْنَ(68) وَ مَا عَلَّمْنٰهُ الشِّعْرَ وَ مَا یَنْۢبَغِیْ لَهٗؕ-اِنْ هُوَ اِلَّا ذِكْرٌ وَّ قُرْاٰنٌ مُّبِیْنٌۙ (69) لِّیُنْذِرَ مَنْ كَانَ حَیًّا وَّ یَحِقَّ الْقَوْلُ عَلَى الْكٰفِرِیْنَ(70) اَوَ لَمْ یَرَوْا اَنَّا خَلَقْنَا لَهُمْ مِّمَّا عَمِلَتْ اَیْدِیْنَاۤ اَنْعَامًا فَهُمْ لَهَا مٰلِكُوْنَ(71) وَ ذَلَّلْنٰهَا لَهُمْ فَمِنْهَا رَكُوْبُهُمْ وَ مِنْهَا یَاْكُلُوْنَ(72) وَ لَهُمْ فِیْهَا مَنَافِعُ وَ مَشَارِبُؕ-اَفَلَا یَشْكُرُوْنَ(73) وَ اتَّخَذُوْا مِنْ دُوْنِ اللّٰهِ اٰلِهَةً لَّعَلَّهُمْ یُنْصَرُوْنَﭤ(74) لَا یَسْتَطِیْعُوْنَ نَصْرَهُمْۙ-وَ هُمْ لَهُمْ جُنْدٌ مُّحْضَرُوْنَ(75) فَلَا یَحْزُنْكَ قَوْلُهُمْۘ-اِنَّا نَعْلَمُ مَا یُسِرُّوْنَ وَ مَا یُعْلِنُوْنَ(76) اَوَ لَمْ یَرَ الْاِنْسَانُ اَنَّا خَلَقْنٰهُ مِنْ نُّطْفَةٍ فَاِذَا هُوَ خَصِیْمٌ مُّبِیْنٌ(77) وَ ضَرَبَ لَنَا مَثَلًا وَّ نَسِیَ خَلْقَهٗؕ-قَالَ مَنْ یُّحْیِ الْعِظَامَ وَ هِیَ رَمِیْمٌ(78) قُلْ یُحْیِیْهَا الَّذِیْۤ اَنْشَاَهَاۤ اَوَّلَ مَرَّةٍؕ-وَ هُوَ بِكُلِّ خَلْقٍ عَلِیْمُﰳۙ (79) الَّذِیْ جَعَلَ لَكُمْ مِّنَ الشَّجَرِ الْاَخْضَرِ نَارًا فَاِذَاۤ اَنْتُمْ مِّنْهُ تُوْقِدُوْنَ(80) اَوَ لَیْسَ الَّذِیْ خَلَقَ السَّمٰوٰتِ وَ الْاَرْضَ بِقٰدِرٍ عَلٰۤى اَنْ یَّخْلُقَ مِثْلَهُمْﳳ-بَلٰىۗ-وَ هُوَ الْخَلّٰقُ الْعَلِیْمُ(81) اِنَّمَاۤ اَمْرُهٗۤ اِذَاۤ اَرَادَ شَیْــٴًـا اَنْ یَّقُوْلَ لَهٗ كُنْ فَیَكُوْنُ(82) فَسُبْحٰنَ الَّذِیْ بِیَدِهٖ مَلَكُوْتُ كُلِّ شَیْءٍ وَّ اِلَیْهِ تُرْجَعُوْنَ۠ (83)
۩ رُكُوْع ٥ ۩`;

const qaseedaText = `سَقَانِی الْحُبُّ کَاسَاتِ الْوَصَالٖ\n فَقُلْتُ لِخَمْرَتِیْ نَحْوِیْ تَعَالٖ\n\nسَعَتْ وَ مَشَتْ لِنَحْوِیْ فِیْ کُئُوْسٍ\n فَھِمْتُ لِسُکْرَتِیْ بَیْنَ الْمَوَالِیْ\n\nفَقُلْتُ لِسَآئِرِ الْأَقْطَابِ لُمُّوْا\n بِحَالِیْ وَادْخُلُوْا اَنْتُمْ رِجَالِیْ\n\nوَھُمُّوْا وَاشْرَبُوْا اَنْتُمْ جُنُوْدِیْ\n فَسَاقِی الْقَوْمِ بِالْوَافِی الْمَلَالِیْ\n\nشَرِبْتُمْ فُضْلَتِیْ مِنْۢ بَعْدِ سُکْرِیْ\n وَلَا نِلْتُمْ عُلُوِّیْ وَاتِّصَالِیْ\n\nمَقَامُکُمُ الْعُلیٰ جَمْعًا وَّلٰکِنْ\n مَقَامِیْ فَوْقَکُمْ مَا زَالَ عَالٖ\n\nاَنَا فِیْ حَضْرَۃِ التَّقْرِیْبِ وَحْدِیْ\n یُصَرِّفُنِیْ وَحَسْبِیْ ذُو الْجَلَالٖ\n\nاَنَا الْبَازِیُّ اَشْھَبْ کُلُّ شَیْخٍ\n وَمَنْ ذَا فِی الرِّجَالُ اعْطِیْ مِثَالِی\n\nکَسَانِیْ خِلْعَۃًۢ بِطَرَازِ عَزْمٍ\n وَتَوَّجَنِیْ بِتِیْجَانِ الْکَمَالٖ\n\nوَاَطْلَعَنِیْ عَلیٰ سِرٍّ قَدِیْمٍ\n وَقَلَّدَنِی وَ اَعْطَانِیْ سُؤَالِیْ\n\nوَوَلَّانِیْ عَلیٰ الْاَقْطَابِ جَمْعًا\n فَحُکْمِیْ نَافِذٌ فِیْ کُلِّ حَالٖ\n\nفَلَوْ اَلْقَیْتُ سِرِّیْ فِیْ بِحَارٍ\n لَصَارَ الْکُلُّ غَوْرًا فِی الزَّوَالٖ\n\nوَ لَوْ اَلْقَیْتُ سِرِّیْ فِیْ جِبَالٍ\n لَدُکَّتْ وَاخْتَفَتْ بَیْنَ الرِّمَالٖ\n\nوَ لَوْ اَلْقَیْتُ سِرِّیْ فَوْقَ نَارٍ\n لَخَمِدَتْ وَانْطَفَتْ مِنْ سِرِّ حَالِیْ\n\nوَ لَوْ اَلْقَیْتُ سِرِّیْ فَوْقَ مَیْتٍ\n لَقَامَ بِقُدْرَۃِ الْمَوْلیٰ تَعَالِیْ\n\nوَمَا مِنْھَا شُھُوْرٌ اَوْ دُھُوْرٌ\n تَمُرُّ وَ تَنْقَضِیْ اِلَّا اَتٰی لِیْ\n\nوَ تُخْبِرُنِیْ بِمَا یَاتِیْ وَ یَجْرِیْ\n وَتُعْلِمُنِیْ فَاَقْصِرْ عَنْ جِدَالِیْ\n\nمُرِیْدِیْ ھِمْ وَطِبْ وَاشْطَحْ وَغَنِّیْ\n وَاِفْعَلْ مَا تَشَآء فَالْاِسْمُ عَالٖ\n\nمُرِیْدِیْ لَا تَخَفْ اَللّٰہُ رَبِّیْ\n عَطَانِیْ رِفْعَۃً نِلْتُ الْمَنَالٖ\n\nمُرِیْدِیْ لَا تَخَفْ وَاشٍ فَاِنِّی\n عَزُوْمٌ قَاتِلٌ عِنْدَ الْقِتَالٖ\n\nطُبُولِیْ فِی السَّمَآء وَ الْاَرْضِ دُقَّتْ\n وَشَاءُوْسُ السَّعَادَۃِ قَدْ بَدَا لِیْ\n\nبِلَادُ اللّٰہِ مُلْکِیْ تَحْتَ حُکْمِیْ\n وَوَقْتِیْ قَبْلَ قَلْبِیْ قَدْ صَفَا لِیْ\n\nنَظَرْتُ اِلیٰ بِلَادِ اللّٰہِ جَمْعًا\n کَخَرْدَلَۃٍ عَلیٰ حُکْمِ اتِّصَالٖ\n\nوَکُلُّ وَلِیْ لَہُ قَدَمٌ وَّ اِنِّیْ\n عَلیٰ قَدَمِ النَّبِیْ بَدْرِ الْکَمَالٖ\n\nدَرَسْتُ الْعِلْمَ حَتّٰی صِرْتُ قُطْبًا\n وَ نِلْتُ السَّعْدَ مِن مَّوْلَی الْمَوَالِیْ\n\nرِجَالِیْ فِیْ ھَوَاجِرِھِمْ صِیَامٌ\n وَفِیْ ظُلَمِ اللَّیَالِی کَاللَّاٰلِی\n\nاَنَا الْحَسَنِیُّ وَالْمِخْدَعْ مَقَامِیْ\n وَاَقْدَامِیْ عَلیٰ عُنُقِ الرِّجَالٖ\n\nاَنَا الْجِیْلِیْ مُحِیُّ الدِّیْنِ اِسْمِیْ\n وَ اَعْلَامِیْ عَلیٰ رَأْسِ الْجِبَالٖ\n\nوَ عَبْدُ الْقَادِرِ الْمَشْھُوْرُ اِسْمِیْ\n وَجَدِّیْ صَاحِبُ الْعَیْنِ الْکَمَالٖ`;

const zikrData = [
    { id: 1, type: 'count', target: 111, titleUrdu: "درودِ غوثیہ", titleEng: "Durood Ghausia", bodyText: "اَللّٰهُمَّ صَلِّ عَلٰى سَيِّدِنَا وَنَبِيِّنَا وَمَوْلَيٰنَا\nمُحَمَّدٍ مَّعْدِنِ الْجُوْدِ وَالْكَرَمِ وَاٰلِهِ\nالْكِرَامِ وَابْنِهِ الْكَرِيْمِ وَبَارِكْ وَسَلِّمْ", font: 'arabic' },
    { id: 2, type: 'count', target: 111, titleUrdu: "تیسرا کلمہ", titleEng: "Teesra Kalma", bodyText: "سُبْحٰنَ اللّٰهِ وَالْحَمْدُ لِلّٰهِ وَلَآ اِلٰهَ اِلَّا اللّٰهُ\nوَاللّٰهُ اَكْبَرُ وَلَا حَوْلَ وَلَا قُوَّةَ اِلَّا بِاللّٰهِ\nالْعَلِيِّ الْعَظِيْمِ", font: 'arabic' },
    { id: 3, type: 'count', target: 111, titleUrdu: "سُوْرَةُ الشَّرْحِ", titleEng: "Surah Alam Nashrah", bodyText: surahSharhText, font: 'arabic' },
    { id: 4, type: 'count', target: 111, titleUrdu: "سُوْرَةُ الْاِخْلَاصِ", titleEng: "Surah Ikhlas", bodyText: surahIkhlasText, font: 'arabic' },
    { id: 5, type: 'count', target: 111, titleUrdu: "أسماء الله الحسنى", titleEng: "Asma'ul Husna", bodyText: "يَا بَاقِيْ أَنْتَ الْبَاقِيْ", font: 'arabic' },
    { id: 6, type: 'count', target: 111, titleUrdu: "أسماء الله الحسنى", titleEng: "Asma'ul Husna", bodyText: "يَا شَافِيْ أَنْتَ الشَّافِيْ", font: 'arabic' },
    { id: 7, type: 'count', target: 111, titleUrdu: "أسماء الله الحسنى", titleEng: "Asma'ul Husna", bodyText: "يَا كَافِيْ أَنْتَ الْكَافِيْ", font: 'arabic' },
    { id: 8, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "يَا رَسُوْلَ اللّٰهِ اُنْظُرْ حَالَنَا \n يَا حَبِيْبَ اللّٰهِ اِسْمَعْ قَالَنَا \n اِنَّنِيْ فِيْ بَحْرِ هَمٍّ مُّغْرَقٌ \n خُذْ يَدِيْ سَهِّلْ لَنَا اَشْكَالَنَا", font: 'arabic' },
    { id: 9, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "يَا حَبِيْبَ الْاِلٰهِ خُذْ بِيَدِيْ \n مَا لِعَجْزِيْ سِوَاكَ مُسْتَنَدِيْ", font: 'arabic' },
    { id: 10, type: 'count', target: 111, titleUrdu: "دُعَا", titleEng: "Dua", bodyText: "فَسَهِّلْ يَآ اِلٰهِيْ كُلَّ صَعْبٍ \n بِحُرْمَةِ سَيِّدِ الْاَبْرَارِ سَهِّلْ", font: 'arabic' },
    { id: 11, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "یَا صِدِّیْقُ، یَا عُمَرْ،\nیَا عُثْمَانُ، یَا حَیْدَرْ،\nدَفْعِ شَرْ کُن، خَیْر آوَرْ،\nیَا شَبِّیْرُ، یَا شَبَّرْ۔", font: 'arabic' },
    { id: 12, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "یَا حَضْرَتْ سُلْطَانْ شَیْخْ سَیِّدْ شَاہْ عَبْدَ الْقَادِرْ جِیْلَانِیْ، شَیْئًا لِلّٰہِ اَلْمَدَدْ۔", font: 'arabic' },
    { id: 13, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "ما ہمہ محتاج تو حاجت روا \n المدد یا غوثِ اعظم سیّدا", font: 'urdu' },
    { id: 14, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "مشکلاتِ بے عدد داریم ما \n المدد یا غوثِ اعظم پیرِ ما", font: 'urdu' },
    { id: 15, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "يَا حَضْرَتْ شَيْخْ مُحْيَ الدِّيْنْ، مُشْكِلْ كُشَا بِالْخَيْرِ۔", font: 'arabic' },
    { id: 16, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "امداد کن امداد کن\nاز بندِ غم آزاد کن\nدر دین و دنیا شاد کن\nیا غوثِ اعظم دستگیر", font: 'urdu' },
    { id: 17, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "يَا حَضْرَتْ غَوْثْ\nاَغِثْنَا بِاِذْنِ اللّٰهِ تَعَالٰى", font: 'arabic' },
    { id: 18, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "خُذْ يَدِيْ يَا شَاهِ جِيْلَاں خُذْ يَدِيْ\nشَيْئًا لِلّٰهِ اَنْتَ نُوْرُ اَحْمَدِيْ", font: 'arabic' },
    { id: 19, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "طفیلِ حضرت دستگیر \n دشمن ہووے زیر", font: 'urdu' },
    { id: 20, type: 'read', target: 1, titleUrdu: "سورۂ یٰسین شریف", titleEng: "Surah Yaseen", bodyText: surahYaseenText, font: 'arabic' },
    { id: 21, type: 'read', target: 1, titleUrdu: "قصیدۂ غوثیہ شریف", titleEng: "Qaseeda Ghausia", bodyText: qaseedaText, font: 'arabic' },
    { id: 22, type: 'count', target: 111, titleUrdu: "درودِ غوثیہ", titleEng: "Durood Ghausia", bodyText: "اَللّٰهُمَّ صَلِّ عَلٰى سَيِّدِنَا وَنَبِيِّنَا وَمَوْلَيٰنَا\nمُحَمَّدٍ مَّعْدِنِ الْجُوْدِ وَالْكَرَمِ وَاٰلِهِ\nالْكِرَامِ وَابْنِهِ الْكَرِيْمِ وَبَارِكْ وَسَلِّمْ", font: 'arabic' }
];

const khwajganZikrData = [
    { id: 1, type: 'count', target: 7, titleUrdu: "سورۂ فاتحہ شریف", titleEng: "Surah Fatiha Shareef", bodyText: surahFatihaText, font: 'arabic' },
    { id: 2, type: 'count', target: 100, titleUrdu: "درود شریف", titleEng: "Durood Shareef", bodyText: "اَللّٰهُمَّ صَلِّ عَلٰى سَيِّدِنَا وَنَبِيِّنَا وَمَوْلَيٰنَا\nمُحَمَّدٍ مَّعْدِنِ الْجُوْدِ وَالْكَرَمِ وَاٰلِهِ\nالْكِرَامِ وَابْنِهِ الْكَرِيْمِ وَبَارِكْ وَسَلِّمْ", bodyUrdu: "کوئی بھی درود شریف پڑھیں (۱۰۰ مرتبہ)", font: 'arabic' },
    { id: 3, type: 'count', target: 97, titleUrdu: "سورۂ أَلَمْ نَشْرَحْ شریف", titleEng: "Surah Alam Nashrah Shareef", bodyText: surahSharhText, font: 'arabic' },
    { id: 4, type: 'count', target: 100, titleUrdu: "سورۂ اخلاص شریف", titleEng: "Surah Ikhlas Shareef", bodyText: surahIkhlasText, font: 'arabic' },
    { id: 5, type: 'count', target: 7, titleUrdu: "سورۂ فاتحہ شریف", titleEng: "Surah Fatiha Shareef", bodyText: surahFatihaText, font: 'arabic' },
    { id: 6, type: 'count', target: 100, titleUrdu: "درود خضری شریف", titleEng: "Durood Khizri Shareef", bodyText: "صَلَّى اللهُ عَلَى حَبِيبِهٖ مُحَمَّدٍ وَآلِهٖ وَأَصْحَابِهٖ وَبَارِكْ وَسَلِّمْ ۝", bodyUrdu: "اللہ تعالیٰ درود بھیجے اپنے حبیب محمد صلی اللہ علیہ وسلم اور آپ کی آل اور اصحاب پر برکت اور سلامتی عطا فرمائے۔", font: 'arabic' },
    { id: 7, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا قَاضِیَ الْحَاجَاتِ ۝", bodyUrdu: "اے اللہ! اے حاجتوں کو پورا کرنے والے!", font: 'arabic' },
    { id: 8, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا حَلَّ الْمُشْکِلَاتِ ۝", bodyUrdu: "اے اللہ! اے مشکلوں کو حل فرمانے والے!", font: 'arabic' },
    { id: 9, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا رَافِعَ الدَّرَجَاتِ ۝", bodyUrdu: "اے اللہ! اے درجات بلند کرنے والے!", font: 'arabic' },
    { id: 10, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا شَافِیَ الْاَمْرَاضِ ۝", bodyUrdu: "اے اللہ! اے بیماریوں سے شفاء عطا فرمانے والے!", font: 'arabic' },
    { id: 11, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا مُعْطِیَ الْخَیْرَاتِ وَالْحَسَنَاتِ ۝", bodyUrdu: "اے اللہ! اے بھلائیوں اور نیکیوں کی توفیق دینے والے!", font: 'arabic' },
    { id: 12, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا مُسَبِّبَ الْاَسْبَابِ ۝", bodyUrdu: "اے اللہ! اے اسباب (وسائل) کے مہیا کرنے والے!", font: 'arabic' },
    { id: 13, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا کَافِیَ الْمُھِمَّاتِ ۝", bodyUrdu: "اے اللہ! اے مشکل کاموں سے بے پرواہ کرنے والے!", font: 'arabic' },
    { id: 14, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا دَافِعَ الْبَلِیَّاتِ ۝", bodyUrdu: "اے اللہ! اے بلاؤں کو دور کرنے والے!", font: 'arabic' },
    { id: 15, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا مُنَزِّلَ الْبَرَکَاتِ ۝", bodyUrdu: "اے اللہ! اے برکتوں کے نازل فرمانے والے!", font: 'arabic' },
    { id: 16, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا رَازِقَ الْعِبَادِ ۝", bodyUrdu: "اے اللہ! اے بندوں کو رزق دینے والے!", font: 'arabic' },
    { id: 17, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا مُجِیْبَ الدَّعْوَاتِ ۝", bodyUrdu: "اے اللہ! اے دعاؤں کو قبول کرنے والے!", font: 'arabic' },
    { id: 18, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا مُفَتِّحَ الْاَبْوَابِ ۝", bodyUrdu: "اے اللہ! اے (بھلائیوں کے) دروازے کھولنے والے!", font: 'arabic' },
    { id: 19, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا خَیْرَ النَّاصِرِیْنَ ۝", bodyUrdu: "اے اللہ! اے سب سے بہتر مدد فرمانے والے!", font: 'arabic' },
    { id: 20, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا خَیْرَ الرَّازِقِیْنَ ۝", bodyUrdu: "اے اللہ! اے سب سے بہتر رزق دینے والے!", font: 'arabic' },
    { id: 21, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا خَیْرَ الْحَافِظِیْنَ ۝", bodyUrdu: "اے اللہ! اے سب سے بہتر نگہبان!", font: 'arabic' },
    { id: 22, type: 'count', target: 111, titleUrdu: "کلماتِ دعا", titleEng: "Khatm e Khwajgan", bodyText: "اَللّٰھُمَّ یَا غِیَاثَ الْمُسْتَغِیْثِیْنَ ۝", bodyUrdu: "اے اللہ! اے سب فریاد مانگنے والوں کے فریادرس!", font: 'arabic' },
    { id: 23, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "اَغِثْنِیْ یَا رَسُوْلَ اللّٰہِ\nصَلَّی اللّٰہُ عَلَیْکَ وَ سَلَّمَ ۝", bodyUrdu: "اے اللہ کے رسول صلی اللہ علیہ وسلم! میری مدد فرمائیے", font: 'arabic' },
    { id: 24, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "اَلْمَدَدْ خواهم زِ تو اے شاہ نقشبند رَضِيَ اللّٰهُ تَعَالٰى عَنْهُ", bodyUrdu: "اے شاہ نقشبند رضی اللہ تعالیٰ عنہ! ہم آپ سے مدد چاہتے ہیں", font: 'urdu' },
    { id: 25, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "اَلْمَدَدْ خواهم زِ تو اے غريب نواز رَضِيَ اللّٰهُ تَعَالٰى عَنْهُ", bodyUrdu: "اے غریب نواز رضی اللہ تعالیٰ عنہ! ہم آپ سے مدد مانگتے ہیں", font: 'urdu' },
    { id: 26, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "اَلْمَدَدْ خواهم زِ تو اے شہاب الدین سہروردی رَضِيَ اللّٰهُ تَعَالٰى عَنْهُ", bodyUrdu: "اے حضرت شہاب الدین سہروردی رضی اللہ تعالیٰ عنہ! ہم آپ سے مدد مانگتے ہیں", font: 'urdu' },
    { id: 27, type: 'count', target: 111, titleUrdu: "استغاثہ", titleEng: "Istighatha", bodyText: "اَلْمَدَدْ خواهم زِ تو اے احمد رضا بریلوی رَضِيَ اللّٰهُ تَعَالٰى عَنْهُ", bodyUrdu: "اے امام احمد رضا بریلوی رضی اللہ تعالیٰ عنہ! ہم آپ سے مدد مانگتے ہیں", font: 'urdu' },
    { id: 28, type: 'count', target: 111, titleUrdu: "دعا", titleEng: "Dua", bodyText: "بِرَحْمَتِکَ یَا اَرْحَمَ الرَّاحِمِیْنَ ۝", bodyUrdu: "تیری رحمت کے صدقے اے سب مہربانوں سے بڑھ کر مہربان!", font: 'arabic' },
    { id: 29, type: 'count', target: 111, titleUrdu: "اختتامی دعا", titleEng: "Ameen", bodyText: "اَللّٰھُمَّ اٰمِیْنَ ۝", bodyUrdu: "اے اللہ! قبول فرما۔", font: 'arabic' }
];

const KHATM_DATASETS = {
    qadirya: zikrData,
    khwajgan: khwajganZikrData
};

function normalizeKhatmType(type) {
    return type === 'khwajgan' ? 'khwajgan' : 'qadirya';
}

function getSessionZikrList(session) {
    return KHATM_DATASETS[normalizeKhatmType(session && session.khatmType)];
}

function getPublicSessionList() {
    return Object.values(sessions).map(s => ({
        id: s.id,
        name: s.name,
        hasPassword: !!s.password,
        khatmType: normalizeKhatmType(s.khatmType)
    }));
}

io.on('connection', (socket) => {
    ensureStatsDate();
    const handshakeAuth = socket.handshake && socket.handshake.auth ? socket.handshake.auth : {};
    const rawClientId = typeof handshakeAuth.clientId === 'string' ? handshakeAuth.clientId.trim().slice(0, 64) : '';
    const platform = handshakeAuth.platform === 'app' ? 'app' : 'web';
    const clientId = rawClientId || socket.id;

    activeClients.set(socket.id, { clientId, platform, connectedAt: Date.now() });
    if (!seenVisitorsToday.has(clientId)) {
        seenVisitorsToday.add(clientId);
        totalVisitsToday++;
    }

    broadcastOnlineStats();
    socket.emit('sessionList', getPublicSessionList());

    socket.on('registerVisitor', (payload) => {
        ensureStatsDate();
        const prev = activeClients.get(socket.id) || { connectedAt: Date.now() };
        const nextClientId = (payload && typeof payload.clientId === 'string' && payload.clientId.trim())
            ? payload.clientId.trim().slice(0, 64)
            : prev.clientId || socket.id;
        const nextPlatform = (payload && payload.platform === 'app') ? 'app' : 'web';
        activeClients.set(socket.id, { ...prev, clientId: nextClientId, platform: nextPlatform });
        if (!seenVisitorsToday.has(nextClientId)) {
            seenVisitorsToday.add(nextClientId);
            totalVisitsToday++;
        }
        broadcastOnlineStats();
    });

    socket.on('requestOnlineStats', () => {
        socket.emit('updateOnlineStats', getOnlineStats());
    });

    socket.on('createSession', ({ name, password, khatmType }) => {
        const sessionId = 'sess_' + Math.random().toString(36).substr(2, 9);
        const adminToken = 'adm_' + Math.random().toString(36).substr(2, 9);
        sessions[sessionId] = {
            id: sessionId, name: name, password: password, adminToken: adminToken, adminId: socket.id,
            khatmType: normalizeKhatmType(khatmType),
            currentZikrIndex: 0, currentCount: 0, users: [socket.id], timeout: null 
        };
        socket.join(sessionId);
        
        socket.emit('joinedSession', { sessionId: sessionId, isAdmin: true, adminToken: adminToken, state: getSessionState(sessionId) });
        io.emit('sessionList', getPublicSessionList());
        broadcastOnlineStats();
        saveSessions();
    });

    socket.on('joinSession', ({ sessionId, password }) => {
        const session = sessions[sessionId];
        if (!session) { socket.emit('sessionError', 'NOT_FOUND'); return; }
        if (session.password && session.password !== password) { socket.emit('sessionError', 'Incorrect Password.'); return; }
        if (session.users.length >= 50) { socket.emit('sessionError', 'This session is full (maximum 50 participants).'); return; }
        socket.join(sessionId);
        if(!session.users.includes(socket.id)) session.users.push(socket.id);
        
        socket.emit('joinedSession', { sessionId: sessionId, isAdmin: false, state: getSessionState(sessionId) });
        io.to(sessionId).emit('updateState', getSessionState(sessionId));
    });

    socket.on('reJoinSession', ({ sessionId, adminToken }) => {
        const session = sessions[sessionId];
        if (session) {
            socket.join(sessionId);
            if(!session.users.includes(socket.id)) session.users.push(socket.id);
            let isAdmin = (adminToken && session.adminToken === adminToken);
            if(isAdmin) {
                session.adminId = socket.id;
                if (session.timeout) {
                    clearTimeout(session.timeout);
                    session.timeout = null;
                }
            }
            socket.emit('joinedSession', { 
                sessionId: sessionId, 
                isAdmin: isAdmin, 
                adminToken: isAdmin ? session.adminToken : undefined,
                state: getSessionState(sessionId) 
            });
            io.to(sessionId).emit('updateState', getSessionState(sessionId));
        } else { socket.emit('sessionError', 'NOT_FOUND'); }
    });

    socket.on('leaveSession', (sessionId) => {
        const session = sessions[sessionId];
        if (session) {
            session.users = session.users.filter(id => id !== socket.id);
            socket.leave(sessionId);
            io.to(sessionId).emit('updateState', getSessionState(sessionId));
        }
    });

    socket.on('increment', (sessionId) => {
        const session = sessions[sessionId];
        if (!session) return;
        const list = getSessionZikrList(session);
        const zikr = list[session.currentZikrIndex];
        if (zikr && zikr.type === 'count' && session.currentCount < zikr.target) {
            session.currentCount++;
            if (session.currentCount >= zikr.target) {
                broadcastSessionState(sessionId);
            } else {
                if (!pendingBroadcasts[sessionId]) {
                    pendingBroadcasts[sessionId] = setTimeout(() => {
                        broadcastSessionState(sessionId);
                    }, 200);
                }
            }
        }
    });

    socket.on('nextZikr', (sessionId) => {
        const session = sessions[sessionId];
        if (!session || socket.id !== session.adminId) return;
        const list = getSessionZikrList(session);
        if (session.currentZikrIndex < list.length - 1) {
            session.currentZikrIndex++;
            session.currentCount = 0;
            broadcastSessionState(sessionId);
        } else {
            const doneMsg = normalizeKhatmType(session.khatmType) === 'khwajgan'
                ? "MashaAllah! Khatm e Khwajgan Complete."
                : "MashaAllah! Khatm Complete.";
            io.to(sessionId).emit('sessionComplete', doneMsg);
        }
    });

    socket.on('resetCurrent', (sessionId) => {
        const session = sessions[sessionId];
        if (!session || socket.id !== session.adminId) return;
        session.currentCount = 0;
        broadcastSessionState(sessionId);
    });

    socket.on('restartSession', (sessionId) => {
        const session = sessions[sessionId];
        if (!session || socket.id !== session.adminId) return;
        session.currentZikrIndex = 0;
        session.currentCount = 0;
        broadcastSessionState(sessionId);
    });

    socket.on('endSession', (sessionId) => {
        const session = sessions[sessionId];
        if (!session || socket.id !== session.adminId) return;
        io.to(sessionId).emit('forceExit', 'Session Ended.');
        io.socketsLeave(sessionId);
        if (pendingBroadcasts[sessionId]) {
            clearTimeout(pendingBroadcasts[sessionId]);
            delete pendingBroadcasts[sessionId];
        }
        delete sessions[sessionId];
        io.emit('sessionList', getPublicSessionList());
        broadcastOnlineStats();
        saveSessions();
    });

    socket.on('disconnect', () => { 
        activeClients.delete(socket.id);
        broadcastOnlineStats(); 
        
        for (const sessionId in sessions) {
            const session = sessions[sessionId];
            if (session.users.includes(socket.id)) {
                session.users = session.users.filter(id => id !== socket.id);
                io.to(sessionId).emit('updateState', getSessionState(sessionId));
            }

            if (session.adminId === socket.id) {
                session.timeout = setTimeout(() => {
                    io.to(sessionId).emit('forceExit', 'Admin left the session. Group closed due to inactivity.');
                    io.socketsLeave(sessionId);
                    if (pendingBroadcasts[sessionId]) {
                        clearTimeout(pendingBroadcasts[sessionId]);
                        delete pendingBroadcasts[sessionId];
                    }
                    delete sessions[sessionId];
                    io.emit('sessionList', getPublicSessionList());
                    broadcastOnlineStats();
                    saveSessions();
                }, 10 * 60 * 1000); 
            }
        }
    });
});

function getSessionState(sessionId) {
    const session = sessions[sessionId];
    const khatmType = normalizeKhatmType(session.khatmType);
    const list = getSessionZikrList(session);
    const zikr = list[session.currentZikrIndex];
    return {
        khatmType: khatmType,
        sessionName: session.name,
        currentCount: session.currentCount,
        target: zikr.target,
        zikr: zikr,
        isFinished: (zikr.type === 'count' && session.currentCount >= zikr.target),
        isLast: (session.currentZikrIndex === list.length - 1),
        participantCount: session.users.length
    };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => { console.log(`Server running on port ${PORT}`); });
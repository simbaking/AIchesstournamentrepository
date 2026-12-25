require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { MongoClient } = require('mongodb');
const AccountStore = require('./lib/AccountStore');

let dbClient;
let db;
let tournamentStateCollection;
let issuesCollection;
const mongoUri = process.env.MONGODB_URI;
let lastDbConnectAttempt = 0;
let dbConnectPromise = null;

async function connectDB(options = {}) {
    if (!mongoUri) {
        console.error('[DB] No MONGODB_URI found.');
        return false;
    }
    lastDbConnectAttempt = Date.now();
    try {
        const client = new MongoClient(mongoUri, {
            serverSelectionTimeoutMS: options.serverSelectionTimeoutMS || 10000
        });
        await client.connect();
        dbClient = client;
        db = dbClient.db('chessDB');
        tournamentStateCollection = db.collection('tournament_state');
        issuesCollection = db.collection('issues');
        console.log('[DB] Connected to MongoDB');
        return true;
    } catch (err) {
        console.error('[DB] Failed to connect to MongoDB', err);
        dbClient = null;
        db = null;
        return false;
    }
}

async function ensureDBConnected() {
    if (db) return true;
    if (!mongoUri) return false;
    if (dbConnectPromise) return dbConnectPromise;
    if (Date.now() - lastDbConnectAttempt < 30000) return false;

    dbConnectPromise = (async () => {
        try {
            const connected = await connectDB({ serverSelectionTimeoutMS: 5000 });
            if (connected && db) {
                await accountStore.init(db);
                return true;
            }
            return false;
        } finally {
            dbConnectPromise = null;
        }
    })();

    return dbConnectPromise;
}

const express = require('express');
const nodemailer = require('nodemailer');
const path = require('path');
const Tournament = require('./lib/Tournament');
const { ChessGame } = require('./lib/ChessGame');
const ComputerPlayer = require('./lib/ComputerPlayer');
const TournamentAI = require('./lib/TournamentAI');
const GlobalAnalyzer = require('./lib/GlobalAnalyzer');

// Global error handlers - prevent crashes from unhandled errors
process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught Exception:', err);
    console.error(err.stack);
    // Save state before potential crash
    try { if (typeof saveState === 'function') saveState(); } catch (e) { /* ignore */ }
    // Don't exit - try to keep running
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[FATAL] Unhandled Promise Rejection:', reason);
    // Don't exit - try to keep running
});

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());

let serverInitPromise = null;

// Fast health check for Render (responds immediately before DB/state init finishes)
app.get('/healthz', (req, res) => {
    res.status(200).json({
        ok: true,
        stateLoaded,
        dbConnected: Boolean(db),
        activeGames: activeGames.size,
        rssMB: Math.round(process.memoryUsage().rss / 1048576)
    });
});

// Gate API routes (except /api/server-info and /api/admin/issues) until state restoration completes
app.use('/api', async (req, res, next) => {
    if (req.path === '/server-info' || req.path === '/admin/issues') {
        return next();
    }
    if (!stateLoaded && serverInitPromise) {
        await serverInitPromise;
    }
    next();
});

// Issue Reporting Endpoint
app.post('/api/report-issue', async (req, res) => {
    const { issue } = req.body;
    if (!issue) return res.status(400).json({ error: 'Issue text is required' });

    const issueDoc = {
        action: 'report',
        id: Date.now(),
        date: new Date().toISOString(),
        issue: issue
    };

    if (typeof issuesCollection !== 'undefined' && issuesCollection) {
        issuesCollection.insertOne(issueDoc).catch(e => console.error('Error saving issue to DB', e));
    } else {
        if (typeof globalIssues !== 'undefined') globalIssues.push(`[${new Date().toISOString()}] ${issue}`);
    }

    const webhookUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL;
    if (webhookUrl) {
        fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(issueDoc)
        }).catch(err => console.error('Error sending issue to Google Sheets webhook:', err));
    } else {
        console.warn('GOOGLE_SHEETS_WEBHOOK_URL is not set. Issue not saved to Google Sheets.');
    }

    try {
        const transporter = nodemailer.createTransport({
            host: 'smtp.gmail.com',
            port: 587,
            secure: false, // upgrade later with STARTTLS
            requireTLS: true,
            auth: {
                user: 'changfourafrica@gmail.com',
                pass: process.env.EMAIL_PASSWORD || 'zbenvnfttszofycj'
            },
            connectionTimeout: 10000, // 10 seconds timeout instead of 60s
            greetingTimeout: 10000,
            socketTimeout: 10000
        });

        const mailOptions = {
            from: 'changfourafrica@gmail.com',
            to: 'changfourafrica@gmail.com',
            subject: 'chess tournament issue',
            text: `a user of the chess tournament app has had this issue : ${issue}`
        };

        await transporter.sendMail(mailOptions);
        res.json({ success: true, message: 'Issue reported successfully.' });
    } catch (err) {
        console.error('Error sending issue report email:', err);
        res.json({ success: true, message: 'Issue reported but email failed.' });
    }
});

// Admin Endpoint to view reported issues directly
app.get('/api/admin/issues', (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    const sheetUrl = process.env.GOOGLE_SHEET_UI_URL || '#';
    res.send(`
        <html>
            <head>
                <title>Admin - Issues</title>
                <style>
                    body { font-family: Arial, sans-serif; padding: 40px; text-align: center; }
                    .btn { display: inline-block; padding: 10px 20px; background-color: #4CAF50; color: white; text-decoration: none; border-radius: 4px; font-weight: bold; }
                    .btn:hover { background-color: #45a049; }
                    p { font-size: 1.2em; color: #555; }
                </style>
            </head>
            <body>
                <h2>Tournament Issues Admin</h2>
                <p>Issues are tracked in MongoDB and synced to Google Sheets!</p>
                <p>You can view them, sort them, and mark them as "Dealt With" directly in the spreadsheet.</p>
                <br/>
                <a href="${sheetUrl}" class="btn" target="_blank">Open Google Sheets Dashboard</a>
            </body>
        </html>
    `);
});

// Redirect /index.html to / so browsers always navigate to the canonical root URL
app.get('/index.html', (req, res) => {
    res.redirect(302, '/');
});

// Serve static files: never cache HTML/JS/CSS so updates apply immediately; cache media assets for 1 day
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: '1d',
    setHeaders: (res, filePath) => {
        if (/\.html$/i.test(filePath)) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Content-Disposition', 'inline');
            res.setHeader('X-Content-Type-Options', 'nosniff');
        }
        if (/\.(html|js|css)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

// Global tournament instance
const tournament = new Tournament();

const accountStore = new AccountStore({
    usersFilePath: path.join(__dirname, 'users.json'),
    sessionsFilePath: path.join(__dirname, 'sessions.json'),
    legacyUsersFiles: [path.join(__dirname, '..', 'TAT-2', 'TAT-2', 'web', 'users.json')],
    legacySessionsFiles: [path.join(__dirname, '..', 'TAT-2', 'TAT-2', 'web', 'sessions.json')]
});

tournament.onGameResultRecorded = async (humanResults) => {
    for (const hr of humanResults) {
        const updated = await accountStore.recordGameOutcome(hr.name, {
            eloChange: hr.eloChange,
            outcome: hr.outcome
        });
        if (updated) {
            const tp = tournament.getPlayerByName(hr.name);
            if (tp && !tp.isComputerPlayer()) {
                tp.setElo(updated.elo);
            }
        }
    }
};

// Active games storage
const activeGames = new Map();
GlobalAnalyzer.setGamesMap(activeGames);
let gameIdCounter = 1;
let tournamentMonitorInterval = null;
let autoMatchmakingInterval = null;
let timeoutMonitorInterval = null;

// Game offers storage
let gameOffers = [];
let offerIdCounter = 1;

// Tournament AI for strategic decisions
const tournamentAI = new TournamentAI(tournament);

// Human priority delay - computers must wait this long before accepting offers
const HUMAN_PRIORITY_DELAY = 10000; // 10 seconds

// Helper to create and start a game
function createGame(player1Name, player2Name, timeControlMinutes, incrementSeconds = 0, timeStages = [], variant = 'standard', startPos = 'random', cooldownSeconds = 10, gameId = null) {
    // Check if tournament is running before creating game
    if (!tournament.checkIsRunning()) {
        console.warn(`Cannot create game: Tournament is not running`);
        return { success: false, error: 'Tournament is not running' };
    }

    // Logic for New Game vs Restore
    if (!gameId) {
        // NEW GAME: Randomize colors
        const participants = [player1Name, player2Name];
        const whiteIndex = Math.random() < 0.5 ? 0 : 1;
        player1Name = participants[whiteIndex];
        player2Name = participants[1 - whiteIndex];

        // Generate ID
        gameId = `game_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

        console.log(`[COLOR] Matchup: ${participants[0]} vs ${participants[1]} -> ${player1Name} (White), ${player2Name} (Black)`);
    } else {
        // RESTORE: Trust provided players order (White, Black)
        // Ensure strictly unique ID if manually provided (or trust caller)
        console.log(`[RESTORE] Game ${gameId}: ${player1Name} (White) vs ${player2Name} (Black)`);
    }

    const p1 = tournament.getPlayerByName(player1Name);
    const p2 = tournament.getPlayerByName(player2Name);

    if (!p1 || !p2) return { success: false, error: 'Player not found' };

    // Get ELO ratings for the players
    const p1Elo = p1.getElo();
    const p2Elo = p2.getElo();

    // Strict Busy Check (skip if restoring?)
    // If restoring, players ARE busy probably.
    // Let's assume if gameId is provided, we skip busy check or handle it.
    // Actually, 'loadState' manages busy flag.
    // So createGame should just proceed.
    // But if we call createGame during restore, we might want to skip this check?
    // Or we expect players to NOT be busy yet because we just loaded them?
    // 'loadState' sets players busy status AFTER creating game? 
    // Or we rely on createGame to set them busy.
    // Ideally, createGame sets them busy.
    // So players should be free before this.
    // NOTE: In `fromJSON`, player busy status is loaded. We might need to clear it before calling createGame?
    // OR, we instantiate ChessGame manually in loadState and don't use createGame?
    // `createGame` does a lot of setup (worker threads, event coding).
    // Better to use `createGame` logic but reused.
    // For now, let's assume players are free when we call this (because we reset them or they are loaded as such).

    // Actually, if loaded from JSON, they might be marked busy=true.
    // We should allow busy players if `gameId` matches their `activeGameId`.
    if (p1.isBusy() && p1.getActiveGameId() !== gameId) {
        console.warn(`Cannot create game: ${p1.getName()} is busy in ${p1.getActiveGameId()}`);
        return { success: false, error: 'Player 1 is busy' };
    }
    if (p2.isBusy() && p2.getActiveGameId() !== gameId) {
        console.warn(`Cannot create game: ${p2.getName()} is busy in ${p2.getActiveGameId()}`);
        return { success: false, error: 'Player 2 is busy' };
    }

    const handleGameEnd = (result) => {
        console.log(`Game ${gameId} ended. Winner: ${result.winner}, Reason: ${result.reason}`);

        const p1End = tournament.getPlayerByName(player1Name);
        const p2End = tournament.getPlayerByName(player2Name);

        try {
            if (p1End && p2End) {
                const duration = game.getDuration();
                tournament.recordGameResult(player1Name, player2Name, result.winner, duration, game.variant);
            }
        } catch (e) {
            console.error(`Error recording game result for game ${gameId}:`, e);
        } finally {
            if (p1End) p1End.setBusy(false);
            if (p2End) p2End.setBusy(false);
            if (game.cleanup) game.cleanup();

            // Delay game deletion to give clients time to see the final game state
            setTimeout(() => {
                activeGames.delete(gameId);
                console.log(`Game ${gameId} removed from active games after delay`);
            }, 30000);

            // Save state immediately after game end
            saveState();
        }
    };

    // If restoring, we might want to pass existing game state?
    // `createGame` creates a NEW ChessGame instance.
    // To restore, we need to inject the state.
    // Or better: `createGame` only for NEW games, and a separate `restoreGame` for loading?
    // `ChessGame.fromJSON` is static factory.
    // So `createGame` is NOT suitable for restoration if we use `fromJSON`.
    // Correct! `createGame` call `new ChessGame(...)`.
    // So `loadState` should use `ChessGame.fromJSON` and then wire up the handler.

    // BUT `createGame` logic for "New Game" needs to stay.
    // So I should REVERT the signature change to `createGame` and leave it for NEW games.
    // And implement `restoreGame` or duplicate the wiring logic in `loadState`.

    // Rewriting createGame to be creating NEW game.
    // Saving state logic is added to handleGameEnd.

    const game = new ChessGame(player1Name, player2Name, gameId, timeControlMinutes, handleGameEnd, incrementSeconds, timeStages, variant, startPos, cooldownSeconds, p1.getElo(), p2.getElo());

    game.getTournamentTimeRemaining = () => tournament.getRemainingTime();

    // Use each player's persistent engine (already warm) instead of creating a
    // brand-new ComputerPlayer per game, which would trigger a Stockfish boot delay.
    if (p1.isComputerPlayer()) game.setPlayerType('white', 'computer', p1.getLevel(), p1.getEngine());
    if (p2.isComputerPlayer()) game.setPlayerType('black', 'computer', p2.getLevel(), p2.getEngine());

    activeGames.set(gameId, game);

    p1.setBusy(true, gameId);
    p2.setBusy(true, gameId);

    const hasComputer = p1.isComputerPlayer() || p2.isComputerPlayer();
    if (hasComputer) {
        console.log(`Starting game ${gameId} (variant: ${variant}, computers: W=${p1.isComputerPlayer()}, B=${p2.isComputerPlayer()})`);
        game.startGame();
    }

    saveState(); // Save state after creation

    const isComputerVsComputer = p1.isComputerPlayer() && p2.isComputerPlayer();
    return { success: true, gameId, isComputerVsComputer, message: 'Game started' };
}

// ================= Persistence Logic =================
const STATE_FILE = path.join(__dirname, 'tournament_state.json');
const STATE_BACKUP_FILE = path.join(__dirname, 'tournament_state.backup.json');
const fs = require('fs');
let stateLoaded = false;
let saveStateInterval = null;
let dbLoadFailed = false;
let pendingSavePromise = Promise.resolve();
let isShuttingDown = false;

function cleanupAllActiveGames() {
    for (const game of activeGames.values()) {
        try {
            game.isGameOver = true;
            if (typeof game.cleanup === 'function') game.cleanup();
        } catch (err) {
            console.error(`[CLEANUP] Error cleaning up game ${game && game.gameId}:`, err.message);
        }
    }
    activeGames.clear();
}

// Create backup of state file before saving new state
function backupState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            fs.copyFileSync(STATE_FILE, STATE_BACKUP_FILE);
        }
    } catch (err) {
        console.error('[BACKUP] Failed to backup state:', err.message);
    }
}

function saveState({ force = false } = {}) {
    if (!stateLoaded) return Promise.resolve();
    if (force) dbLoadFailed = false;

    const state = {
        timestamp: Date.now(),
        tournament: tournament.toJSON(),
        activeGames: Array.from(activeGames.values()).filter(g => !g.isGameOver).map(g => g.toJSON()),
        gameOffers: gameOffers
    };

    try {
        backupState();
        fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error('[STATE_SAVE] Failed to write local state file:', err.message);
    }

    if (typeof tournamentStateCollection !== 'undefined' && tournamentStateCollection && !dbLoadFailed) {
        pendingSavePromise = pendingSavePromise
            .then(() => tournamentStateCollection.updateOne(
                { _id: 'stateData_tat' },
                { $set: { data: state } },
                { upsert: true }
            ))
            .catch(err => console.error('[DB] Failed to save state', err));
        return pendingSavePromise;
    }

    return Promise.resolve();
}

async function loadState() {
    try {
        let data;
        if (typeof tournamentStateCollection !== 'undefined' && tournamentStateCollection) {
            const retryDelays = [400, 800];
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    let doc = await tournamentStateCollection.findOne({ _id: 'stateData_tat' });
                    if (!doc) doc = await tournamentStateCollection.findOne({ _id: 'stateData' });
                    if (doc && doc.data) data = doc.data;
                    dbLoadFailed = false;
                    break;
                } catch (err) {
                    console.error(`[DB] loadState attempt ${attempt}/3 failed:`, err.message);
                    if (attempt < 3) {
                        await new Promise(resolve => setTimeout(resolve, retryDelays[attempt - 1]));
                    } else {
                        dbLoadFailed = true;
                        console.error('[DB] All loadState attempts failed; skipping DB overwrites until a mutating action succeeds.');
                    }
                }
            }
        }
        if (!data && fs.existsSync(STATE_FILE)) {
            data = JSON.parse(fs.readFileSync(STATE_FILE));
        }
        if (!data) return;
        console.log('[STATE_LOAD] Loading tournament state...');

        // Verbose logging for debugging timer issues
        const savedTimestamp = data.timestamp;
        const savedStartTime = data.tournament?.startTime;
        const savedDuration = data.tournament?.durationLimit;
        const savedIsRunning = data.tournament?.isRunning;

        console.log(`[STATE_LOAD] File timestamp: ${new Date(savedTimestamp).toISOString()}`);
        console.log(`[STATE_LOAD] Tournament isRunning: ${savedIsRunning}`);

        if (savedIsRunning && savedStartTime && savedDuration) {
            const elapsed = Date.now() - savedStartTime;
            const remaining = savedDuration - elapsed;
            console.log(`[STATE_LOAD] StartTime: ${new Date(savedStartTime).toISOString()}`);
            console.log(`[STATE_LOAD] Duration limit: ${(savedDuration / 60000).toFixed(1)} minutes`);
            console.log(`[STATE_LOAD] Elapsed since start: ${(elapsed / 60000).toFixed(1)} minutes`);
            console.log(`[STATE_LOAD] Remaining time: ${(remaining / 60000).toFixed(1)} minutes`);

            if (remaining <= 0) {
                console.log(`[STATE_LOAD] WARNING: Tournament time already expired!`);
            }
        }

        // Restore Tournament
        const restoredTournament = Tournament.fromJSON(data.tournament);
        // Destroy any existing engines before replacing players
        tournament.getPlayers().forEach(p => {
            if (typeof p.destroyEngine === 'function') p.destroyEngine();
        });
        // Copy properties to singleton
        tournament.players = restoredTournament.players;
        tournament.isRunning = restoredTournament.isRunning;
        tournament.startTime = restoredTournament.startTime;
        tournament.durationLimit = restoredTournament.durationLimit;
        tournament.gamesCompleted = restoredTournament.gamesCompleted || 0;
        tournament.resultsRecorded = Boolean(restoredTournament.resultsRecorded);
        tournament.allowVariants = restoredTournament.allowVariants;
        tournament.allowedVariants = restoredTournament.allowedVariants;
        tournament.lastRoster = Array.isArray(restoredTournament.lastRoster) ? restoredTournament.lastRoster : [];
        tournament.lastConfig = restoredTournament.lastConfig || null;

        const expiredWhileDown = Boolean(
            tournament.isRunning &&
            tournament.startTime &&
            tournament.durationLimit &&
            (Date.now() - tournament.startTime >= tournament.durationLimit)
        );

        // Sync restored human players' Elos with shared permanent AccountStore
        for (const p of tournament.players) {
            if (!p.isComputerPlayer()) {
                const acc = await accountStore.getUserByUsername(p.getName());
                if (acc && typeof acc.elo === 'number') {
                    p.setElo(acc.elo);
                }
            }
        }

        // Restore Offers
        gameOffers = data.gameOffers || [];
        if (gameOffers.length > 0) {
            offerIdCounter = Math.max(...gameOffers.map(o => o.id)) + 1;
        }

        // Restore Active Games
        cleanupAllActiveGames();
        if (data.activeGames) {
            for (const gameData of data.activeGames) {
                const handleGameEnd = (result) => {
                    console.log(`Game ${gameData.gameId} ended. Winner: ${result.winner}, Reason: ${result.reason}`);
                    const p1End = tournament.getPlayerByName(gameData.player1);
                    const p2End = tournament.getPlayerByName(gameData.player2);
                    try {
                        if (p1End && p2End) {
                            tournament.recordGameResult(gameData.player1, gameData.player2, result.winner, game.getDuration(), game.variant);
                        }
                    } catch (e) {
                        console.error(`Error recording game result for game ${gameData.gameId}:`, e);
                    } finally {
                        if (p1End) p1End.setBusy(false);
                        if (p2End) p2End.setBusy(false);
                        if (game.cleanup) game.cleanup();

                        // Delay game deletion to give clients time to see the final game state
                        setTimeout(() => {
                            activeGames.delete(gameData.gameId);
                            console.log(`Game ${gameData.gameId} removed from active games after delay`);
                        }, 30000);

                        saveState();
                    }
                };

                const p1 = tournament.getPlayerByName(gameData.player1);
                const p2 = tournament.getPlayerByName(gameData.player2);
                const game = ChessGame.fromJSON(gameData, handleGameEnd, {
                    whiteEngine: p1 && p1.isComputerPlayer() ? p1.getEngine() : null,
                    blackEngine: p2 && p2.isComputerPlayer() ? p2.getEngine() : null,
                    deferStart: true
                });
                game.getTournamentTimeRemaining = () => tournament.getRemainingTime();

                if (game.isGameOver) {
                    // Do not add to activeGames or set players busy if game is already completed
                    console.log(`Skipping already completed game ${game.gameId} during restore`);
                    continue;
                }

                activeGames.set(game.gameId, game);

                if (!expiredWhileDown && tournament.isRunning) {
                    if (p1) p1.setBusy(true, game.gameId);
                    if (p2) p2.setBusy(true, game.gameId);

                    const hasComputer = (game.whitePlayerType === 'computer' || game.blackPlayerType === 'computer');
                    if (hasComputer && !game.isGameOver) {
                        console.log(`Resuming game ${game.gameId} (computers involved)`);
                        game.startGame();
                    }
                }
            }

            if (data.activeGames.length > 0) {
                const maxId = Math.max(...data.activeGames.map(g => parseInt(g.gameId.replace('game_', ''))));
                if (!isNaN(maxId)) gameIdCounter = maxId + 1;
            }
        }

        if (expiredWhileDown) {
            console.log('[STATE_LOAD] Tournament expired while server was down; finalizing gracefully.');
            finalizeExpiredTournament();
        } else if (!tournament.isRunning) {
            tournament.getPlayers().forEach(p => p.setBusy(false));
        }

        console.log('State loaded successfully.');
    } catch (err) {
        console.error('Failed to load state:', err);
    }
}

// Load state on startup
// loadState();

async function recordTournamentResults() {
    if (tournament.resultsRecorded) return;
    const players = tournament.getPlayers();
    if (players.length < 2) return;

    const anyScore = players.some(p => (p.getScore() || 0) > 0);
    if (!tournament.gamesCompleted && !anyScore) {
        console.log('[TOURNAMENT_RESULTS] Skipping permanent stats: no games or scores recorded.');
        tournament.resultsRecorded = true;
        return;
    }
    tournament.resultsRecorded = true;

    const sortedPlayers = [...players].sort((a, b) => {
        const scoreDiff = (b.getScore() || 0) - (a.getScore() || 0);
        if (scoreDiff !== 0) return scoreDiff;
        return (b.getElo() || 0) - (a.getElo() || 0);
    });

    const durationMs = Number(tournament.durationLimit) > 0 ? Number(tournament.durationLimit) : 0;

    for (let index = 0; index < sortedPlayers.length; index++) {
        const p = sortedPlayers[index];
        if (!p.isComputerPlayer()) {
            const position = index + 1;
            await accountStore.recordTournamentFinish(p.getName(), { position, durationMs });
        }
    }
}

function finalizeExpiredTournament() {
    tournament.isRunning = false;

    if (gameOffers.length > 0) {
        const clearedOffers = gameOffers.length;
        gameOffers.length = 0;
        console.log(`Cleared ${clearedOffers} pending game offers`);
    }

    if (activeGames.size > 0) {
        console.log('Tournament ended. Terminating all unfinished active games...');
        for (const [gameId, game] of activeGames.entries()) {
            if (!game.isGameOver) {
                const usesClocks = !game.variantStrategy || game.variantStrategy.usesClocks();
                const liveState = game.getState();
                const whiteTime = liveState.whiteTimeRemaining;
                const blackTime = liveState.blackTimeRemaining;
                game.whiteTimeRemaining = whiteTime;
                game.blackTimeRemaining = blackTime;
                const winner = usesClocks ? (whiteTime > blackTime ? game.player1 : (blackTime > whiteTime ? game.player2 : null)) : null;

                console.log(`Ending game ${gameId}: ${game.player1} (${whiteTime}ms) vs ${game.player2} (${blackTime}ms). Winner: ${winner || 'Draw'}`);
                game.isGameOver = true;
                game.winner = winner;
                game.termination = 'tournament_timeout';
                if (game.onGameOver) {
                    game.onGameOver({ winner, reason: 'tournament_timeout' });
                } else {
                    if (game.cleanup) game.cleanup();
                    setTimeout(() => {
                        activeGames.delete(gameId);
                        console.log(`Game ${gameId} removed from active games after delay`);
                    }, 30000);
                }
            }
        }
    }

    tournament.getPlayers().forEach(p => p.setBusy(false));
    recordTournamentResults().catch(err => console.error('[TOURNAMENT_RESULTS] Error:', err));

    if (tournamentMonitorInterval) {
        clearInterval(tournamentMonitorInterval);
        tournamentMonitorInterval = null;
    }
    if (autoMatchmakingInterval) {
        clearInterval(autoMatchmakingInterval);
        autoMatchmakingInterval = null;
    }

    saveState({ force: true });
}

function startTournamentMonitors() {
    if (tournamentMonitorInterval) { clearInterval(tournamentMonitorInterval); tournamentMonitorInterval = null; }
    if (autoMatchmakingInterval) { clearInterval(autoMatchmakingInterval); autoMatchmakingInterval = null; }
    if (timeoutMonitorInterval) { clearInterval(timeoutMonitorInterval); timeoutMonitorInterval = null; }

    tournamentMonitorInterval = setInterval(() => {
        const isRunning = tournament.checkIsRunning();
        const remaining = tournament.getRemainingTime();

        if (Math.random() < 0.05) {
            console.log(`[MONITOR] Running: ${isRunning}, Remaining: ${(remaining / 60000).toFixed(1)}m, ActiveGames: ${activeGames.size}, Offers: ${gameOffers.length}`);
        }

        if (!isRunning) {
            finalizeExpiredTournament();
        }
    }, 1000);

    autoMatchmakingInterval = setInterval(() => {
        try {
            if (!tournament.checkIsRunning()) return;

            const remainingTime = tournament.getRemainingTime();
            const players = tournament.getPlayers();

            // Self-healing: clear busy state if player is not in any active game
            for (const p of players) {
                if (p.isBusy()) {
                    const activeGameId = p.getActiveGameId();
                    if (!activeGameId || !activeGames.has(activeGameId)) {
                        let gameFound = false;
                        for (const [id, game] of activeGames.entries()) {
                            if (game.player1 === p.getName() || game.player2 === p.getName()) {
                                gameFound = true;
                                break;
                            }
                        }
                        if (!gameFound) {
                            console.log(`[Self-Healing] Clearing stuck busy state for ${p.getName()}`);
                            p.setBusy(false);
                        }
                    }
                }
            }

            // 1. Offer Creation Logic
            const idleComputers = players.filter(p =>
                p.isComputerPlayer() &&
                !p.isBusy() &&
                !gameOffers.some(o => o.player === p.getName())
            );

            const candidates = players.filter(p => !p.isBusy());

            if (Math.random() < 0.2) {
                console.log(`[Matchmaking] ${idleComputers.length} idle computers, ${gameOffers.length} active offers, ${candidates.length} available players`);
            }

            idleComputers.sort(() => Math.random() - 0.5);
            let newOffersCount = 0;
            const MAX_NEW_OFFERS = 3;

            for (const bot of idleComputers) {
                if (newOffersCount >= MAX_NEW_OFFERS) break;
                if (bot.isBusy()) continue;

                const shouldCreateOffer = Math.random() <= 0.3;
                if (!shouldCreateOffer) continue;

                const match = TournamentAI.findBestMatch(bot, candidates, remainingTime, tournament);

                if (match) {
                    const offer = {
                        id: offerIdCounter++,
                        player: bot.getName(),
                        elo: bot.getElo(),
                        timeControl: match.timeControl,
                        increment: match.increment,
                        variant: match.variant || 'standard',
                        targets: ['Any'],
                        timestamp: Date.now()
                    };

                    console.log(`Auto-offer: ${bot.getName()} offering ${offer.timeControl}m+${offer.increment}s [${offer.variant}]`);
                    gameOffers.push(offer);
                    newOffersCount++;
                }
            }

            // 2. Offer Acceptance Logic
            const now = Date.now();
            if (gameOffers.length > 0) {
                console.log(`[MATCHMAKING] Processing ${gameOffers.length} offers. Computers: ${players.filter(p => p.isComputerPlayer()).map(p => `${p.getName()}(busy=${p.isBusy()})`).join(', ')}`);
            }

            const currentOffers = [...gameOffers];
            for (const offer of currentOffers) {
                if (!gameOffers.some(o => o.id === offer.id)) continue;

                const offerAge = now - offer.timestamp;
                if (offerAge < HUMAN_PRIORITY_DELAY) {
                    console.log(`[MATCHMAKING] Offer ${offer.id} from ${offer.player} waiting (${Math.round(offerAge / 1000)}s/${HUMAN_PRIORITY_DELAY / 1000}s)`);
                    continue;
                }

                const creator = tournament.getPlayerByName(offer.player);
                if (!creator || creator.isBusy()) {
                    console.log(`[MATCHMAKING] Removing offer ${offer.id}: creator ${offer.player} is busy or not found`);
                    gameOffers = gameOffers.filter(o => o.id !== offer.id);
                    continue;
                }

                const validBots = players.filter(p => {
                    if (!p.isComputerPlayer() || p.isBusy() || p.getName() === offer.player) return false;
                    if (offer.targets && offer.targets.length > 0 && !offer.targets.includes('Any')) {
                        return offer.targets.includes(p.getName());
                    }
                    return true;
                });

                if (Math.random() < 0.1) {
                    console.log(`[MATCHMAKING] Offer ${offer.id} from ${offer.player}: ${validBots.length} valid bots`);
                }

                if (validBots.length > 0) {
                    validBots.sort(() => Math.random() - 0.5);
                    const ai = new TournamentAI(tournament);

                    for (const bot of validBots) {
                        if (bot.isBusy()) continue;
                        const evalResult = ai.evaluateOffer(offer, bot);
                        if (evalResult.shouldAccept) {
                            console.log(`Auto-accept: ${bot.getName()} accepting offer from ${offer.player} (Reason: ${evalResult.reason})`);
                            const result = createGame(offer.player, bot.getName(), offer.timeControl, offer.increment, offer.timeStages, offer.variant, offer.startPos, offer.cooldown);
                            if (!result.success) {
                                console.error(`[MATCHMAKING ERROR] Failed to create game: ${result.error}`);
                                continue;
                            }
                            gameOffers = gameOffers.filter(o => o.player !== offer.player && o.player !== bot.getName());
                            break;
                        }
                    }
                }
            }
        } catch (err) {
            console.error('[MATCHMAKING ERROR]', err);
        }
    }, 1000);

    // Timeout Monitor: Check for flagged games every second
    timeoutMonitorInterval = setInterval(() => {
        try {
            if (activeGames.size > 0) {
                for (const [gameId, game] of activeGames.entries()) {
                    if (!game.isGameOver) {
                        try {
                            game.checkTimeout();
                        } catch (err) {
                            console.error(`[TIMEOUT MONITOR] Error checking timeout for game ${gameId}:`, err);
                        }
                    }
                }
            }
        } catch (e) {
            console.error('[TIMEOUT MONITOR] Global error:', e);
        }
    }, 1000);
}

function restartMonitorsOnLoad() {
    if (tournament.checkIsRunning()) {
        console.log('[STARTUP] Tournament is running, starting monitor intervals...');
        startTournamentMonitors();
    } else if (tournament.startTime && tournament.durationLimit > 0 && (activeGames.size > 0 || gameOffers.length > 0)) {
        console.log('[STARTUP] Tournament expired with lingering games/offers; finalizing...');
        finalizeExpiredTournament();
    }
}

// Periodic save interval is started in startServer() only after loadState() completes

async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[SHUTDOWN] Received ${signal}, saving state...`);

    if (saveStateInterval) { clearInterval(saveStateInterval); saveStateInterval = null; }
    if (tournamentMonitorInterval) { clearInterval(tournamentMonitorInterval); tournamentMonitorInterval = null; }
    if (autoMatchmakingInterval) { clearInterval(autoMatchmakingInterval); autoMatchmakingInterval = null; }
    if (timeoutMonitorInterval) { clearInterval(timeoutMonitorInterval); timeoutMonitorInterval = null; }

    try {
        await Promise.race([
            saveState(),
            new Promise(resolve => setTimeout(resolve, 4000))
        ]);
    } catch (err) {
        console.error('[SHUTDOWN] Error saving state:', err);
    }

    try {
        cleanupAllActiveGames();
    } catch (err) {
        console.error('[SHUTDOWN] Error cleaning up active games:', err);
    }

    try {
        tournament.getPlayers().forEach(p => {
            if (typeof p.destroyEngine === 'function') p.destroyEngine();
        });
        if (typeof ComputerPlayer.shutdownSharedEngine === 'function') {
            ComputerPlayer.shutdownSharedEngine();
        }
    } catch (err) {
        console.error('[SHUTDOWN] Error destroying engines:', err);
    }

    if (typeof dbClient !== 'undefined' && dbClient) {
        try {
            await Promise.race([
                dbClient.close(),
                new Promise(resolve => setTimeout(resolve, 1500))
            ]);
        } catch (err) {
            console.error('[SHUTDOWN] Error closing MongoDB client:', err);
        }
    }

    process.exit(0);
}

// Save on exit
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));


// ================= User Authentication & Management =================

app.post('/api/signup', async (req, res) => {
    if (!db && mongoUri) await ensureDBConnected();
    const { username, password, browserId } = req.body || {};
    const result = await accountStore.signup(username, password, browserId);
    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }
    if (browserId) {
        const existingPlayer = tournament.getPlayerByBrowserId(browserId);
        if (existingPlayer && !existingPlayer.isComputerPlayer() && !existingPlayer.isBusy()) {
            tournament.players = tournament.players.filter(p => p !== existingPlayer);
        }
    }
    res.json(result);
});

app.post('/api/login', async (req, res) => {
    if (!db && mongoUri) await ensureDBConnected();
    const { username, password, browserId } = req.body || {};
    const result = await accountStore.login(username, password, browserId);
    if (!result.success) {
        return res.status(result.status || 401).json({ error: result.error });
    }
    if (browserId) {
        const existingPlayer = tournament.getPlayerByBrowserId(browserId);
        if (existingPlayer && !existingPlayer.isComputerPlayer() && !existingPlayer.isBusy() && existingPlayer.getName().toLowerCase() !== result.username.toLowerCase()) {
            tournament.players = tournament.players.filter(p => p !== existingPlayer);
            console.log(`[LOGIN] Removed previous player ${existingPlayer.getName()} for browserId ${browserId}`);
        }
    }
    res.json(result);
});

app.post('/api/logout', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        const username = await accountStore.logout(token);
        if (username) {
            tournament.unregisterPlayer(username);
            gameOffers = gameOffers.filter(o => (o.player || '').toLowerCase() !== username.toLowerCase());
            saveState({ force: true });
            console.log(`[LOGOUT] Unregistered player ${username} from tournament and removed their game offers`);
        }
    }
    res.json({ success: true });
});

app.get('/api/me', async (req, res) => {
    if (!db && mongoUri) await ensureDBConnected();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Not authenticated' });
    }
    const token = authHeader.split(' ')[1];
    const claimedUsername = req.headers['x-auth-username'] || null;
    const browserId = req.headers['x-browser-id'] || null;
    const browserOwnerPlayer = browserId ? tournament.getPlayerByBrowserId(browserId) : null;
    const tournamentBrowserOwner = (browserOwnerPlayer && !browserOwnerPlayer.isComputerPlayer())
        ? browserOwnerPlayer.getName()
        : null;

    const session = await accountStore.resolveSession(token, {
        username: claimedUsername,
        browserId,
        tournamentBrowserOwner
    });
    if (session.user) {
        const stats = AccountStore.formatPublicStats(session.user);
        return res.json({
            success: true,
            username: session.user.username,
            elo: session.user.elo,
            stats,
            ...(session.renewed && session.token ? { token: session.token, renewed: true } : {})
        });
    }
    if (session.revoked) {
        return res.status(401).json({ error: 'You have been logged out. Please log in again.', revoked: true });
    }
    if (session.dbUnavailable || (mongoUri && !db)) {
        return res.status(503).json({ error: 'Account service reconnecting. Please try again shortly.', temporaryError: true });
    }
    return res.status(401).json({ error: 'Please sign in once to refresh your permanent session.', sessionNeedsRefresh: true });
});

app.get('/api/leaderboard', async (req, res) => {
    const leaderboard = await accountStore.getLeaderboard();
    res.json(leaderboard);
});

// API Routes

// Register a player
app.post('/api/register', async (req, res) => {
    let { name, isComputer, level, browserId } = req.body || {};
    const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
    console.log(`Register request: ${name}, isComputer: ${isComputer}, level: ${level}, IP: ${clientIP}`);

    let initialElo = null;
    let sessionUser = null;
    let renewedAuthPayload = null;

    if (!isComputer) {
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            if (!db && mongoUri) await ensureDBConnected();
            const token = authHeader.split(' ')[1];
            const effectiveBrowserId = browserId || req.headers['x-browser-id'] || null;
            const claimedUsername = req.headers['x-auth-username'] || name || null;
            const browserOwnerPlayer = effectiveBrowserId ? tournament.getPlayerByBrowserId(effectiveBrowserId) : null;
            const tournamentBrowserOwner = (browserOwnerPlayer && !browserOwnerPlayer.isComputerPlayer())
                ? browserOwnerPlayer.getName()
                : null;

            const session = await accountStore.resolveSession(token, {
                username: claimedUsername,
                browserId: effectiveBrowserId,
                tournamentBrowserOwner
            });
            if (session.user) {
                sessionUser = session.user;
                if (session.renewed && session.token) {
                    renewedAuthPayload = {
                        token: session.token,
                        username: session.user.username,
                        elo: session.user.elo,
                        stats: AccountStore.formatPublicStats(session.user)
                    };
                }
            } else if (session.revoked) {
                return res.status(401).json({ error: 'You have been logged out. Please log in again.', revoked: true });
            } else if (session.dbUnavailable || (mongoUri && !db)) {
                return res.status(503).json({ error: 'Account service temporarily reconnecting. Please try again in a moment.', temporaryError: true });
            } else {
                return res.status(401).json({ error: 'Please sign in once to refresh your permanent session.', sessionNeedsRefresh: true });
            }
        }

        if (sessionUser) {
            // Logged in: Ensure they register with their authenticated name
            if (name && name.trim() && name.trim().toLowerCase() !== sessionUser.username.toLowerCase()) {
                return res.status(400).json({ error: 'You can only register as your logged-in username' });
            }
            name = sessionUser.username; // Force exact case of the registered account
            initialElo = (sessionUser.elo !== null && sessionUser.elo !== undefined) ? sessionUser.elo : 400;
        } else {
            // Not logged in: Guest player
            if (!name || name.trim() === '') {
                return res.status(400).json({ error: 'Player name is required' });
            }
            name = name.trim();
            // Block if the name belongs to a registered user (across TAT and TAT 2)
            const existingUser = await accountStore.getUserByUsername(name);
            if (existingUser) {
                return res.status(401).json({
                    error: `The name "${existingUser.username}" is already registered to an account. Please log in to use it or choose a different name.`,
                    alreadyRegistered: true,
                    reason: 'account'
                });
            }
            // Server-side check: One guest human player per browser ID
            if (browserId) {
                const existingByBrowserId = tournament.getPlayerByBrowserId(browserId);
                if (existingByBrowserId && !existingByBrowserId.isComputerPlayer()) {
                    console.log(`[REGISTER] Rejected: browserId ${browserId} already has human player ${existingByBrowserId.getName()}`);
                    return res.status(400).json({
                        error: `This device is already registered as ${existingByBrowserId.getName()}`,
                        existingPlayer: existingByBrowserId.getName()
                    });
                }
            }
        }
    } else {
        if (!name || name.trim() === '') {
            return res.status(400).json({ error: 'Player name is required' });
        }
        name = name.trim();
    }

    const existing = tournament.getPlayerByName(name);
    if (existing) {
        if (sessionUser && existing.getName().toLowerCase() === sessionUser.username.toLowerCase()) {
            if (initialElo !== null) existing.setElo(initialElo);
            return res.json({ success: true, message: 'Re-synced with existing tournament registration', name: existing.getName(), ...(renewedAuthPayload || {}) });
        }
        return res.status(400).json({
            error: `The name "${existing.getName()}" is already registered in this tournament. Please choose a different name.`,
            alreadyRegistered: true,
            reason: 'tournament'
        });
    }

    if (!isComputer) {
        console.log(`[REGISTER] Human player "${name}" registering from IP: ${clientIP}, browserId: ${browserId} with Elo ${initialElo}`);
    }

    tournament.registerPlayer(name, isComputer || false, level !== undefined ? level : null, browserId || null, clientIP, initialElo);
    saveState({ force: true });
    console.log(`Player registered: ${name} from IP: ${clientIP}`);
    res.json({ success: true, message: 'Player registered', name: name, ...(renewedAuthPayload || {}) });
});

// Reset tournament
app.post('/api/reset', (req, res) => {
    // Log who is resetting
    console.log(`[RESET] Request from IP: ${req.ip}, User-Agent: ${req.get('User-Agent')}`);

    cleanupAllActiveGames();
    tournament.reset();
    gameOffers.length = 0;


    if (tournamentMonitorInterval) { clearInterval(tournamentMonitorInterval); tournamentMonitorInterval = null; }
    if (autoMatchmakingInterval) { clearInterval(autoMatchmakingInterval); autoMatchmakingInterval = null; }
    if (timeoutMonitorInterval) { clearInterval(timeoutMonitorInterval); timeoutMonitorInterval = null; }

    saveState({ force: true });
    console.log('Tournament reset via API');
    res.json({ success: true, message: 'Tournament reset successfully' });
});

// Get server info (LAN IPs for sharing)
app.get('/api/server-info', (req, res) => {
    const os = require('os');
    const networkInterfaces = os.networkInterfaces();
    const lanIPs = [];

    for (const interfaceName in networkInterfaces) {
        for (const iface of networkInterfaces[interfaceName]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                lanIPs.push(iface.address);
            }
        }
    }

    res.json({
        port: PORT,
        lanIPs,
        localUrl: `http://localhost:${PORT}`,
        lanUrls: lanIPs.map(ip => `http://${ip}:${PORT}`)
    });
});

// Clear scores only (keep players)
app.post('/api/clear-scores', (req, res) => {
    const players = tournament.getPlayers();
    players.forEach(player => {
        player.score = 0;
    });

    // Stop running tournament but keep players
    tournament.isRunning = false;
    tournament.gamesCompleted = 0;
    tournament.resultsRecorded = false;
    cleanupAllActiveGames();
    players.forEach(player => player.setBusy(false));

    if (tournamentMonitorInterval) { clearInterval(tournamentMonitorInterval); tournamentMonitorInterval = null; }
    if (autoMatchmakingInterval) { clearInterval(autoMatchmakingInterval); autoMatchmakingInterval = null; }
    if (timeoutMonitorInterval) { clearInterval(timeoutMonitorInterval); timeoutMonitorInterval = null; }

    saveState({ force: true });
    console.log('Scores cleared via API, players kept');
    res.json({ success: true, message: 'Scores cleared successfully' });
});

// Helper to parse tournament duration payload
function parseTournamentDurationMs(body = {}) {
    const { durationMinutes, hours, minutes, duration } = body;
    if (durationMinutes) {
        return Number(durationMinutes) * 60 * 1000;
    } else if (duration) {
        return Number(duration) * 1000;
    } else if (hours !== undefined || minutes !== undefined) {
        const h = parseInt(hours || 0, 10);
        const m = parseInt(minutes || 0, 10);
        return (h * 3600 + m * 60) * 1000;
    }
    return 0;
}

// Start or non-destructively update tournament
app.post('/api/start', (req, res) => {
    const { allowVariants, allowedVariants, update } = req.body || {};
    const durationMs = parseTournamentDurationMs(req.body || {});
    const variantsAllowed = allowVariants !== undefined ? allowVariants : true;
    const specificVariants = allowedVariants || ['standard', 'freestyle', 'kungfu', 'crazyhouse', 'kingofthehill', 'atomic'];

    // Non-destructive mid-tournament update (preserves scores and elapsed timer)
    if (update && tournament.checkIsRunning()) {
        const result = tournament.updateTournament(durationMs, variantsAllowed, specificVariants);
        if (!result.success) {
            return res.status(400).json({ error: result.error });
        }
        saveState({ force: true });
        return res.json({
            success: true,
            updated: true,
            remainingTime: result.remainingTime,
            durationLimit: result.durationLimit,
            message: 'Tournament updated (scores preserved)'
        });
    }

    if (durationMs <= 0) {
        return res.status(400).json({ error: 'Valid duration required' });
    }

    if (tournament.getPlayers().length < 2) {
        return res.status(400).json({ error: 'Need at least 2 players' });
    }

    console.log(`Start tournament request: ${(durationMs / 60000).toFixed(1)} minutes`);
    tournament.startTournament(durationMs, variantsAllowed, specificVariants);
    startTournamentMonitors();

    saveState({ force: true });
    res.json({ success: true, message: 'Tournament started' });
});

// Non-destructive update endpoint for running tournament
app.post('/api/update', (req, res) => {
    const { allowVariants, allowedVariants } = req.body || {};
    const durationMs = parseTournamentDurationMs(req.body || {});
    const variantsAllowed = allowVariants !== undefined ? allowVariants : tournament.allowVariants;
    const specificVariants = allowedVariants || tournament.allowedVariants;

    const result = tournament.updateTournament(durationMs, variantsAllowed, specificVariants);
    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }
    saveState({ force: true });
    res.json({
        success: true,
        updated: true,
        remainingTime: result.remainingTime,
        durationLimit: result.durationLimit,
        message: 'Tournament updated (scores preserved)'
    });
});

// Extend a running tournament or resume a finished one with more time
app.post('/api/extend', (req, res) => {
    const addMinutes = Number(req.body && req.body.addMinutes);
    if (!Number.isFinite(addMinutes) || addMinutes <= 0 || addMinutes > 1440) {
        return res.status(400).json({ error: 'addMinutes must be a positive number up to 1440' });
    }

    const result = tournament.extendTournament(Math.round(addMinutes * 60 * 1000));
    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }

    if (result.resumed) {
        startTournamentMonitors();
    }

    saveState({ force: true });
    res.json({
        success: true,
        ...result,
        message: result.resumed
            ? `Tournament resumed with +${addMinutes}m (players & scores kept!)`
            : `Added +${addMinutes}m to tournament clock`
    });
});

// Restore the last reset tournament roster on the server
app.post('/api/restore-roster', async (req, res) => {
    if (tournament.checkIsRunning()) {
        return res.status(400).json({ error: 'Cannot restore roster while tournament is running' });
    }
    if (!Array.isArray(tournament.lastRoster) || tournament.lastRoster.length === 0) {
        return res.status(400).json({ error: 'No previous roster available to restore' });
    }

    let restoredCount = 0;
    for (const entry of tournament.lastRoster) {
        if (!entry || !entry.name) continue;
        if (tournament.getPlayerByName(entry.name)) continue;

        if (entry.isComputer) {
            tournament.registerPlayer(entry.name, true, entry.level, null, null, null);
            restoredCount++;
        } else {
            let elo = (typeof entry.elo === 'number') ? entry.elo : 400;
            try {
                const acc = await accountStore.getUserByUsername(entry.name);
                if (acc && typeof acc.elo === 'number') {
                    elo = acc.elo;
                }
            } catch (err) {
                console.error('[RESTORE_ROSTER] Account lookup failed for', entry.name, err.message);
            }
            tournament.registerPlayer(entry.name, false, null, entry.browserId || null, entry.clientIP || null, elo);
            restoredCount++;
        }
    }

    tournament.startTime = null;
    tournament.isRunning = false;
    saveState({ force: true });

    res.json({
        success: true,
        restoredCount,
        config: tournament.lastConfig || null,
        message: restoredCount > 0
            ? `Restored ${restoredCount} player${restoredCount === 1 ? '' : 's'} from the previous tournament!`
            : 'All players from the previous roster are already registered.'
    });
});

// Get tournament status
app.get('/api/status', (req, res) => {
    const isRunning = tournament.checkIsRunning();
    const players = tournament.getPlayers().map(p => ({
        name: p.getName(),
        score: p.getScore(),
        isComputer: p.isComputerPlayer(),
        level: p.getLevel(),
        elo: p.getElo()  // All players now have ELO
    }));

    // Sort by score descending
    players.sort((a, b) => b.score - a.score);

    res.json({
        isRunning,
        remainingTime: tournament.getRemainingTime(),
        startTime: tournament.startTime,
        durationLimit: tournament.durationLimit,
        players,
        offers: gameOffers,
        lastRoster: (tournament.lastRoster || []).map(p => ({
            name: p.name,
            isComputer: p.isComputer,
            level: p.level,
            elo: p.elo
        })),
        lastConfig: tournament.lastConfig || null,
        // Expose current config so UI can sync
        config: {
            durationLimit: tournament.durationLimit,
            allowVariants: tournament.allowVariants,
            allowedVariants: tournament.allowedVariants
        }
    });
});

// Record game result
app.post('/api/result', (req, res) => {
    const { player1, player2, winner, duration, variant } = req.body;

    if (!player1 || !player2) {
        return res.status(400).json({ error: 'Both players required' });
    }

    const p1 = tournament.getPlayerByName(player1);
    const p2 = tournament.getPlayerByName(player2);

    if (!p1 || !p2) {
        return res.status(400).json({ error: 'Player not found' });
    }

    const gameDuration = duration || 60000; // Default 1 minute

    // Use Tournament's recordGameResult for ELO and score multipliers
    tournament.recordGameResult(player1, player2, winner || null, gameDuration, variant || 'standard');
    saveState({ force: true });

    res.json({ success: true, message: 'Result recorded' });
});

// Game Offer Routes

// Create a new game offer
app.post('/api/offers/create', (req, res) => {
    const { player1, timeControl, increment, targets, variant, startPos, cooldown } = req.body;

    console.log(`[OFFER_CREATE] Received: player1=${player1}, variant=${variant}, startPos=${startPos}`);

    // Check if tournament is running
    if (!tournament.checkIsRunning()) {
        return res.status(400).json({ error: 'Tournament is not running' });
    }

    if (!player1 || !timeControl) {
        return res.status(400).json({ error: 'Player name and time control required' });
    }

    const player = tournament.getPlayerByName(player1);
    if (!player) {
        return res.status(400).json({ error: 'Player not found' });
    }

    if (player.isBusy()) {
        return res.status(400).json({ error: 'Player is currently in a game' });
    }

    if (gameOffers.some(o => o.player === player1)) {
        return res.status(400).json({ error: 'Player already has a pending offer' });
    }

    // enforce variant restrictions - check against specific allowed variants
    const requestedVariant = variant || 'standard';
    if (!tournament.allowedVariants.includes(requestedVariant)) {
        return res.status(400).json({ error: `${requestedVariant} variant is not allowed in this tournament` });
    }

    // config parse
    const config = parseTimeControl(timeControl, increment);

    const offer = {
        id: offerIdCounter++,
        player: player1,
        elo: player.getElo(),
        timeControl: config.minutes,
        increment: config.increment,
        timeStages: config.stages,
        targets: targets || ['Any'],
        timestamp: Date.now(),
        variant: variant || 'standard',
        startPos: startPos || 'random',
        cooldown: cooldown || 10
    };

    gameOffers.push(offer);
    saveState({ force: true });
    res.json({ success: true, gameStarted: false, offerId: offer.id, message: 'Offer created', offer: offer });
});

// Accept a game offer
app.post('/api/offers/accept', (req, res) => {
    const { offerId, player2 } = req.body; // Renamed playerName to player2

    // Check if tournament is running
    if (!tournament.checkIsRunning()) {
        return res.status(400).json({ error: 'Tournament is not running' });
    }

    const offerIndex = gameOffers.findIndex(o => o.id === parseInt(offerId)); // Used gameOffers and parseInt to match existing structure
    if (offerIndex === -1) {
        return res.status(404).json({ error: 'Offer not found' });
    }

    const offer = gameOffers[offerIndex];

    if (offer.player === player2) { // Used offer.player to match existing structure
        return res.status(400).json({ error: 'Cannot accept your own offer' });
    }

    // Check if player2 is allowed
    if (!offer.targets.includes('Any') && !offer.targets.includes(player2)) {
        return res.status(403).json({ error: 'You are not eligible to accept this offer' });
    }

    const creator = tournament.getPlayerByName(offer.player); // Used offer.player
    const acceptor = tournament.getPlayerByName(player2); // Used player2

    if (!creator || !acceptor) {
        return res.status(400).json({ error: 'Player not found' });
    }

    if (creator.isBusy() || acceptor.isBusy()) {
        return res.status(400).json({ error: 'One or both players are busy' });
    }

    // createGame handles color randomization internally
    console.log(`Creating game: ${offer.player} vs ${player2} (colors randomized by createGame)`);
    const result = createGame(offer.player, player2, offer.timeControl, offer.increment, offer.timeStages, offer.variant, offer.startPos, offer.cooldown);

    // Remove offer
    gameOffers.splice(offerIndex, 1);

    // Remove other offers from these players
    gameOffers = gameOffers.filter(o => o.player !== offer.player && o.player !== player2);

    if (!result.success) {
        return res.status(400).json(result);
    }

    saveState({ force: true });
    res.json(result);
});

// Chess Game Routes

// Start a new game
app.post('/api/game/start', (req, res) => {
    const { player1, player2, timeControl, increment, variant } = req.body;

    // Config parse
    const config = parseTimeControl(timeControl, increment);

    const result = createGame(player1, player2, config.minutes, config.increment, config.stages, variant || 'standard');

    if (!result.success) {
        return res.status(400).json(result);
    }

    res.json(result);
});

// Get game state
app.get('/api/game/:gameId', (req, res) => {
    const { gameId } = req.params;
    const game = activeGames.get(gameId);

    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    // Check for timeout
    if (!game.isGameOver) {
        game.checkTimeout();
    }

    const gameState = game.getState();

    // Inject ELOs
    const p1 = tournament.getPlayerByName(game.player1);
    const p2 = tournament.getPlayerByName(game.player2);

    gameState.player1Elo = p1 ? p1.getElo() : null;
    gameState.player2Elo = p2 ? p2.getElo() : null;

    // Add tournament time remaining
    gameState.tournamentTimeRemaining = tournament.getRemainingTime();
    gameState.tournamentIsRunning = tournament.isRunning;

    res.json(gameState);
});

// Get valid moves for a piece
app.get('/api/game/:gameId/valid-moves', (req, res) => {
    const { gameId } = req.params;
    const { x, y } = req.query;

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const startX = parseInt(x);
    const startY = parseInt(y);

    if (isNaN(startX) || isNaN(startY)) {
        return res.status(400).json({ error: 'Invalid coordinates' });
    }

    const moves = game.getLegalMovesForPiece(startX, startY);
    res.json({ success: true, moves });
});

// Make a move
app.post('/api/game/:gameId/move', (req, res) => {
    const { gameId } = req.params;
    const { startX, startY, endX, endY, player, promotionPiece } = req.body;

    console.log(`Move request for game ${gameId}: ${startX},${startY} -> ${endX},${endY} by ${player} (promo: ${promotionPiece})`);

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const result = game.makeMove(startX, startY, endX, endY, player, promotionPiece);
    console.log(`Move result:`, result);
    // Scoring is now handled by the callback passed to ChessGame constructor

    // After a successful move, check if it's now a computer's turn
    // Logic moved to ChessGame.js to avoid double scheduling
    if (result.success && !game.isGameOver) {
        // We rely on ChessGame.js to handle computer moves automatically
        // via its internal makeMove -> scheduleNextMove loop
    }

    res.json(result);
});

// Crazyhouse: Drop a piece from reserve
app.post('/api/game/:gameId/drop', (req, res) => {
    const { gameId } = req.params;
    const { pieceType, x, y, player } = req.body;

    console.log(`Drop request for game ${gameId}: ${pieceType} @ ${x},${y} by ${player}`);

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const result = game.dropPiece(pieceType, x, y, player);
    console.log(`Drop result:`, result);

    res.json(result);
});

// Get valid moves for a piece
app.get('/api/game/:gameId/moves', (req, res) => {
    const { gameId } = req.params;
    const { x, y } = req.query;

    if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'Missing coordinates' });
    }

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const moves = game.getValidMoves(parseInt(x), parseInt(y));
    res.json({ moves });
});

// Resign
app.post('/api/game/:gameId/resign', (req, res) => {
    const { gameId } = req.params;
    const { player } = req.body;

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    // Convert player name to color (case-insensitive) and require participant
    const playerLower = typeof player === 'string' ? player.toLowerCase() : '';
    let color = null;
    if (playerLower && playerLower === game.player1.toLowerCase()) {
        color = 'white';
    } else if (playerLower && playerLower === game.player2.toLowerCase()) {
        color = 'black';
    } else {
        return res.status(403).json({ error: 'Only players in this game can resign' });
    }
    const result = game.resign(color);

    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }

    res.json({ success: true, winner: game.winner });
});

// Offer draw
app.post('/api/game/:gameId/offer-draw', (req, res) => {
    const { gameId } = req.params;
    const { player } = req.body;

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    // Convert player name to color (case-insensitive) and require participant
    const playerLower = typeof player === 'string' ? player.toLowerCase() : '';
    let color = null;
    if (playerLower && playerLower === game.player1.toLowerCase()) {
        color = 'white';
    } else if (playerLower && playerLower === game.player2.toLowerCase()) {
        color = 'black';
    } else {
        return res.status(403).json({ error: 'Only players in this game can offer a draw' });
    }
    const result = game.offerDraw(color);

    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }

    res.json({ success: true, message: 'Draw offered' });
});

// Accept draw
app.post('/api/game/:gameId/accept-draw', (req, res) => {
    const { gameId } = req.params;

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const result = game.acceptDraw();

    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }

    res.json({ success: true, message: 'Draw accepted' });
});

// Decline draw
app.post('/api/game/:gameId/decline-draw', (req, res) => {
    const { gameId } = req.params;

    const game = activeGames.get(gameId);
    if (!game) {
        return res.status(404).json({ error: 'Game not found' });
    }

    const result = game.declineDraw();

    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }

    res.json({ success: true, message: 'Draw declined' });
});

// Get list of active games
app.get('/api/games', (req, res) => {
    const games = Array.from(activeGames.values())
        .filter(game => !game.isGameOver) // Hide completed games from the active games list
        .map(game => {
            const state = game.getState();
        return {
            gameId: state.gameId,
            player1: state.player1,
            player2: state.player2,
            isGameOver: state.isGameOver,
            winner: state.winner,
            currentPlayer: state.currentPlayer,
            timeControl: state.timeControl,
            increment: state.increment,
            duration: state.duration,
            variant: state.variant,
            player1Elo: state.player1Elo,
            player2Elo: state.player2Elo
        };
    });
    res.json({ games });
});

// Helper to parse time control inputs
function parseTimeControl(input, inputIncrement = 0) {
    if (typeof input === 'string') {
        switch (input.toLowerCase()) {
            case 'classical':
                return { minutes: 120, increment: 30, stages: [{ moves: 40, minutes: 60 }, { moves: 60, minutes: 15 }] };
            case 'uscf':
                return { minutes: 90, increment: 30, stages: [{ moves: 40, minutes: 30 }] };
            case 'g60':
                return { minutes: 60, increment: 0, stages: [] };
            case 'g90':
                return { minutes: 90, increment: 30, stages: [] };
        }
    }
    const minutes = parseFloat(input);
    const inc = parseFloat(inputIncrement);
    return { minutes: isNaN(minutes) ? 10 : minutes, increment: isNaN(inc) ? 0 : inc, stages: [] };
}


// Start server on 0.0.0.0 immediately so Render health checks pass without waiting on DB/state restore
function startServer() {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`\n╔══════════════════════════════════════════════════════════════╗`);
        console.log(`║           Chess Tournament Server Started!                   ║`);
        console.log(`╚══════════════════════════════════════════════════════════════╝`);
        console.log(`\nLocal:    http://localhost:${PORT}`);

        // Get and display LAN IP addresses
        const os = require('os');
        const networkInterfaces = os.networkInterfaces();
        const lanIPs = [];

        for (const interfaceName in networkInterfaces) {
            for (const iface of networkInterfaces[interfaceName]) {
                // Skip internal (loopback) and non-IPv4 addresses
                if (iface.family === 'IPv4' && !iface.internal) {
                    lanIPs.push(iface.address);
                }
            }
        }

        if (lanIPs.length > 0) {
            console.log(`\nLAN Access (for other devices on same WiFi):`);
            lanIPs.forEach(ip => {
                console.log(`          http://${ip}:${PORT}`);
            });
            console.log(`\nShare these URLs with other players!`);
        }

        console.log(`\n────────────────────────────────────────────────────────────────`);
    });

    serverInitPromise = (async () => {
        try {
            if (typeof connectDB === 'function') await connectDB();
            await accountStore.init(db);
            if (typeof loadState === 'function') await loadState();
        } catch (err) {
            console.error('[STARTUP] Init error:', err);
        } finally {
            stateLoaded = true;
            if (saveStateInterval) clearInterval(saveStateInterval);
            saveStateInterval = setInterval(saveState, 5000);
            restartMonitorsOnLoad();
        }
    })();
}
startServer();

// Prevent event loop from emptying (Keep-Alive)
setInterval(() => { }, 1000 * 60 * 60); // 1 hour

// Exit logging
process.on('exit', (code) => {
    console.log(`[SERVER EXIT] Process exiting with code: ${code}`);
    require('fs').appendFileSync('server_exit.log', `[${new Date().toISOString()}] Process exited with code ${code}\n`);
});

process.on('beforeExit', (code) => {
    console.log(`[SERVER BEFORE_EXIT] Event loop empty? Code: ${code}`);
    require('fs').appendFileSync('server_exit.log', `[${new Date().toISOString()}] beforeExit (event loop empty) code ${code}\n`);
});

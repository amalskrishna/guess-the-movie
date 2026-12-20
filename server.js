const express = require("express");
const { chromium } = require("playwright");
const crypto = require("crypto");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");
require("dotenv").config();
const { GoogleGenAI } = require("@google/genai");
const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY_TEST
});

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = 3000;
const ROUND_DURATION_SECONDS = 30;
const REVEAL_DURATION_SECONDS = 10;
const SELECT_DURATION_SECONDS = 30;

const FINISHED_ROOM_TTL_MS = 10 * 60 * 1000;   // 10 minutes
const MAX_ROOM_AGE_MS = 3 * 60 * 60 * 1000;    // 3 hours
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;     // check every 5 minutes
const DISCONNECT_GRACE_MS = 15 * 1000;  // wait 15 seconds before removing a player
const rooms = new Map();

const FRAMES_DIR = path.join(__dirname, "public", "frames");
fs.mkdirSync(FRAMES_DIR, { recursive: true });
// Remove screenshots left over from before the last restart
fs.readdirSync(FRAMES_DIR)
    .filter(file => file.includes("-round"))
    .forEach(file => fs.unlinkSync(path.join(FRAMES_DIR, file)));

app.use(express.json());
app.use(express.static("public"));
app.get("/test", function (request, response) {
    response.send("You are running the correct server.js!");
});

// Convert timestamp into seconds
function timestampToSeconds(timestamp) {
    if(typeof timestamp === "number"){
        return timestamp;
    }
    const parts = timestamp.split(":").map(Number);

    if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
    }

    if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }

    throw new Error("Invalid timestamp format");
}

// One Chrome that is reused for every capture
let sharedBrowser = null;
let browserLaunching = null;

async function getBrowser() {
    // Reuse the browser if it is still open
    if (sharedBrowser && sharedBrowser.isConnected()) {
        return sharedBrowser;
    }

    // If another capture is already starting Chrome, wait for that one
    if (!browserLaunching) {
        console.log("launching n new chrome");
        browserLaunching = chromium.launch({
            channel: "chrome",
            headless: false
        }).then(function (browser) {
            sharedBrowser = browser;

            // If Chrome closes or crashes, forget it so we start a new one
            browser.on("disconnected", function () {
                if (sharedBrowser === browser) {
                    sharedBrowser = null;
                }
            });

            return browser;
        }).finally(function () {
            browserLaunching = null;
        });
    }

    return browserLaunching;
}

// One window (page) that is reused for every capture
let sharedContext = null;
let sharedPage = null;

async function getPage() {
    const browser = await getBrowser();

    if (!sharedContext) {
        sharedContext = await browser.newContext();

        // If it closes, forget it so a new one is made next time
        sharedContext.on("close", function () {
            sharedContext = null;
            sharedPage = null;
        });
    }

    if (!sharedPage || sharedPage.isClosed()) {
        sharedPage = await sharedContext.newPage();
    }

    return sharedPage;
}

// Captures wait in line, because there is only one window
let captureQueue = Promise.resolve();

function captureMovieFrame(query, year, timestamp, fileName) {
    const job = captureQueue.then(function () {
        return doCaptureMovieFrame(query, year, timestamp, fileName);
    });

    // Keep the line moving even if this capture fails
    captureQueue = job.catch(function () {});

    return job;
}

// Reusable function to capture a movie frame
async function doCaptureMovieFrame(query, year, timestamp, fileName = "captured-frame") {
    let page;

    try {
        const seconds = timestampToSeconds(timestamp);

        page = await getPage();

        // Go back to the home page: this clears the old movie and old search
        await page.goto("https://cinejoy.pk/", {
            waitUntil: "domcontentloaded"
        });

        await page.waitForTimeout(2000);

        // Close popup if one appears
        const closeButton = page.locator('button[aria-label="Close"]').first();
        //if (await closeButton.count() > 0) {
            await closeButton.click();
        //}
        await page.waitForTimeout(1000);

        // Open search
        const searchButton = page.locator(
            'button[aria-label*="search" i]'
        );

        await searchButton.first().click();
        await page.waitForTimeout(1000);

        // Search movie
        const searchBox = page.locator(
            'input[placeholder="Search keywords..."]'
        );

        await searchBox.fill(query);
        await page.waitForTimeout(2000);

        // Find movie using title and year
        const movieCard = page.locator("a[aria-label]")
            .filter({ hasText: query })
            .filter({ hasText: String(year) })
            .first();

        if (await movieCard.count() === 0) {
            throw new Error(`Movie not found: ${query} (${year})`);
        }

        await movieCard.locator("img").click();
        await page.waitForTimeout(2000);

        // Click Play
        const playButton = page.getByRole("button", {
            name: "Play",
            exact: true
        });

        await playButton.click();
        await page.waitForTimeout(2000);

        // Get video
        const videoPlayer = page.locator("video");

        await videoPlayer.waitFor({
            state: "visible"
        });

        // Wait until the video knows its own length (give up after 10 seconds)
        await videoPlayer.evaluate(async (video) => {
            if (video.readyState >= 1) {
                return;
            }

            await new Promise((resolve, reject) => {
                video.addEventListener("loadedmetadata", resolve, { once: true });
                video.addEventListener("error", reject, { once: true });
                setTimeout(resolve, 10000);
            });
        });

        // If the chosen time is past the end, use a point 5 seconds before the end
        const duration = await videoPlayer.evaluate(video => video.duration);
        let seekSeconds = seconds;

        if (Number.isFinite(duration)) {
            seekSeconds = Math.min(seconds, Math.max(duration - 5, 0));
        }

        console.log(`Video length: ${duration}s, requested: ${seconds}s, using: ${seekSeconds}s`);

        // Seek to the timestamp
        await videoPlayer.evaluate((video, time) => {
            video.currentTime = time;
        }, seekSeconds);

        console.log(`Video jumping to ${seekSeconds}s...`);

        // Wait until the video finishes seeking and has a frame available
        await videoPlayer.evaluate(async (video) => {
            await new Promise((resolve, reject) => {

                if (!video.seeking && video.readyState >= 2) {
                    resolve();
                    return;
                }

                video.addEventListener("seeked", () => {
                    if (video.readyState >= 2) {
                        resolve();
                    }
                }, { once: true });

                video.addEventListener("error", reject, { once: true });
            });
        });

        console.log(`Video jumped to ${seekSeconds}s!`);


        // Hide player controls
        await page.mouse.move(10, 10);
        await page.waitForTimeout(3000);

        // Capture frame
        await videoPlayer.screenshot({
            path: path.join(__dirname, "public", "frames", `${fileName}.png`)
        });

        console.log("Screenshot captured!");
        console.timeEnd("capture");
        return `/frames/${fileName}.png`;


    }
    catch (error) {
        // After a failure the page may be in a strange state: throw it away
        if (page) {
            await page.close().catch(function () {});
            sharedPage = null;
        }
        throw error;
    }
}

function rotateTimestampSelector(room) {
    // Look at each player after the current one, and take the first connected one
    for (let i = 1; i <= room.players.length; i++) {
        const index = (room.currentSelectorIndex + i) % room.players.length;

        if (room.players[index].connected) {
            room.currentSelectorIndex = index;
            room.currentSelectorId = room.players[index].id;
            return;
        }
    }
}

// Give the current selector a limited time to choose a timestamp
function startSelectTimer(gameCode, room) {
    clearTimeout(room.selectTimer);
    room.selectEndsAt = Date.now() + SELECT_DURATION_SECONDS * 1000;

    const roundAtStart = room.currentMovieIndex;

    room.selectTimer = setTimeout(function () {
        // Ignore if the room is gone or the game already moved on
        if (!rooms.has(gameCode) || room.currentMovieIndex !== roundAtStart) {
            return;
        }
        handleSelectTimeout(gameCode, room);
    }, SELECT_DURATION_SECONDS * 1000);
}

// The selector ran out of time
function handleSelectTimeout(gameCode, room) {
    const frameChosen =
        room.selectedTimestamp !== null &&
        room.selectedTimestamp !== undefined;

    if (room.status !== "playing" || room.roundEnded || room.capturing || frameChosen) {
        return;
    }

    room.selectSkips = (room.selectSkips || 0) + 1;

    // Everyone had a turn and nobody chose: end the game
    if (room.selectSkips >= getConnectedPlayers(room).length) {
        finishGame(gameCode, room);
        console.log(`Nobody chose a timestamp, game finished in room ${gameCode}`);
        return;
    }

    rotateTimestampSelector(room);
    io.to(gameCode).emit("selector-changed", {
        selectorId: room.currentSelectorId
    });
    startSelectTimer(gameCode, room);
    console.log(`Selector timed out in room ${gameCode}, new selector chosen`);
}

// End the game for everyone and stop all timers
function finishGame(gameCode, room) {
    clearTimeout(room.roundTimer);
    clearTimeout(room.revealTimer);
    clearTimeout(room.selectTimer);

    room.roundEnded = true;
    room.status = "finished";
    room.finishedAt = Date.now();

    io.to(gameCode).emit("game-finished");
}

// Move the room to the next round (or finish the game)
function advanceRound(gameCode, room) {

    // Last movie reached: finish the game
    if (room.currentMovieIndex >= room.movies.length - 1) {
        finishGame(gameCode, room);
        return "finished";
    }

    // Move to the next movie and clear the old round's data
    room.currentMovieIndex++;
    room.guesses = [];
    room.selectedTimestamp = null;
    room.roundEnded = false;

    // Rotate the timestamp selector
    rotateTimestampSelector(room);
    room.selectSkips = 0;
    startSelectTimer(gameCode, room);

    // Tell everyone a new round has started
    io.to(gameCode).emit("round-started", {
        round: room.currentMovieIndex + 1,
        selectorId: room.currentSelectorId
    });

    return "next";
}

// Make titles comparable: lowercase, no punctuation, no leading "the"
function normalizeTitle(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^the /, "");
}

function isCorrectGuess(guess, title) {
    return normalizeTitle(guess) === normalizeTitle(title);
}

// End the current round (called when everyone guessed or the timer runs out)
function endRound(gameCode, room) {

    // Make sure a round can only end once
    if (room.roundEnded) {
        return;
    }
    room.roundEnded = true;
    clearTimeout(room.roundTimer);

    console.log(`Round ${room.currentMovieIndex + 1} ended in room ${gameCode}`);

    // Reveal the correct movie and everyone's guesses
    const movie = room.movies[room.currentMovieIndex];

    // Check each guess and award points
    const results = room.guesses.map(g => {
        const player = room.players.find(p => p.id === g.playerId);
        const correct = isCorrectGuess(g.guess, movie.title);

        if (player && correct) {
            player.score += 1;
            player.correctTimeMs += g.timeMs;
            player.correctCount += 1;
        }

        return {
            playerName: player ? player.name : "Unknown",
            guess: g.guess,
            correct: correct
        };
    });

    io.to(gameCode).emit("round-ended", {
        title: movie.title,
        year: movie.year,
        guesses: results,
        scores: room.players.map(p => ({
            id: p.id,
            name: p.name,
            score: p.score,
            connected: p.connected
        })),
        revealSeconds: REVEAL_DURATION_SECONDS
    });

    // After the reveal pause, start the next round automatically
    const roundAtEnd = room.currentMovieIndex;

    room.revealTimer = setTimeout(() => {
        // Ignore if the room is gone or already moved on
        if (!rooms.has(gameCode) || room.currentMovieIndex !== roundAtEnd) {
            return;
        }
        advanceRound(gameCode, room);
    }, REVEAL_DURATION_SECONDS * 1000);
}

// API endpoint
app.post("/api/capture", async function (request, response) {
    const { query, year, timestamp } = request.body;

    try {
        const imageUrl = await captureMovieFrame(
            query,
            year,
            timestamp
        );

        response.json({
            message: "Frame captured successfully!",
            query,
            year,
            timestamp,
            imageUrl
        });
    }
    catch (error) {
        console.error("Automation error:", error);

        response.status(500).json({
            error: error.message
        });
    }
});

app.get("/api/test-gemini", async function (request, response) {
    try {
        const result = await ai.models.generateContent({
            model: "gemini-3.5-flash-lite",
            contents: "Reply with exactly: Gemini API is working!"
        });

        response.json({
            success: true,
            message: result.text
        });

    } catch (error) {
        console.error("Gemini error:", error);

        response.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Ask Gemini for a movie list and check that it is valid
async function generateMovieList(prompt, count) {
    const strategies = [
        "Explore lesser-known but highly relevant movies.",
        "Prioritize movies from different decades.",
        "Focus on critically acclaimed movies.",
        "Include more international cinema where relevant.",
        "Explore different directors and subgenres.",
        "Balance popular hits with hidden gems.",
        "Choose a fresh mix rather than the obvious choices."
    ];

    const variationStrategy = strategies[
        Math.floor(Math.random() * strategies.length)
    ];

    const result = await ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        config: {
            responseMimeType: "application/json"
        },
        contents: `
            Selection strategy for this generation:
            ${variationStrategy}
            Follow this strategy while keeping every movie relevant to the request.
            Generate exactly ${count} movies based on this request:
            "${prompt}"

            MOVIE RULES:
            1. Include only real, officially released theatrical movies.
            2. Do not include TV shows, web series, documentaries, or unreleased movies.
            3. Do not include duplicate movies.
            4. Use the original theatrical release year.
            5. Ensure every movie genuinely matches the requested genre or collection.
            6. For collections such as MCU or DCU, include only movies belonging to that collection.
            7. If the request is broad, select movies from different eras, directors, and subgenres.
            8. If the request is specific, prioritize relevance over variety.

            VARIETY RULES:
            1. Make each generation somewhat different from previous generations.
            2. Avoid repeatedly choosing only the most famous or obvious movies.
            3. Include a mix of popular and less commonly suggested movies when appropriate.
            4. Vary the selection while keeping every movie relevant to the request.
            5. Do not deliberately choose obscure or unrelated movies just to create variety.

            OUTPUT RULES:
            Return exactly ${count} movies.
            Return ONLY valid JSON in this format:
            {
                "movies": [
                    {
                        "title": "Interstellar",
                        "year": 2014
                    }
                ]
            }
            Do not include explanations, comments, or Markdown.
        `
    });

    const movieList = JSON.parse(result.text);

    // Check that the movies property is an array
    if (!movieList.movies || !Array.isArray(movieList.movies)) {
        throw new Error("Invalid movie list format.");
    }

    // Check the requested number of movies
    if (movieList.movies.length !== count) {
        throw new Error(`Expected ${count} movies, but received ${movieList.movies.length}.`);
    }

    // Check each movie's title and release year
    for (const movie of movieList.movies) {
        if (
            typeof movie.title !== "string" ||
            movie.title.trim() === "" ||
            !Number.isInteger(movie.year) ||
            movie.year < 1888 ||
            movie.year > new Date().getFullYear() + 1
        ) {
            throw new Error("A movie has an invalid title or release year.");
        }
    }

    // Check for duplicate movie titles
    const titles = movieList.movies.map(movie =>
        movie.title.trim().toLowerCase()
    );

    if (new Set(titles).size !== titles.length) {
        throw new Error("Gemini returned duplicate movies.");
    }

    // Everything is valid, so now it is safe to shuffle
    for (let i = movieList.movies.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));

        [movieList.movies[i], movieList.movies[j]] =
            [movieList.movies[j], movieList.movies[i]];
    }

    return movieList.movies;
}

// Try up to 3 times before giving up
async function generateMovieListWithRetry(prompt, count, maxAttempts = 3) {
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await generateMovieList(prompt, count);
        } catch (error) {
            lastError = error;
            console.log(`Movie generation attempt ${attempt} failed: ${error.message}`);
        }
    }

    throw lastError;
}

app.post("/api/generate-movies", async function (request, response) {
    try {
        const { hostName, prompt, count } = request.body;
        if (!Number.isInteger(count) || count < 1 || count > 30) {
            return response.status(400).json({
                error: "Movie count must be between 1 and 30."
            });
        }
        const movies = await generateMovieListWithRetry(prompt, count);

        // Generate a unique ID for this movie list
        let gameCode;

        do{
            gameCode = Math.random().toString(36).substring(2,8).toUpperCase(); 
        }
        while (rooms.has(gameCode));

        const hostId = crypto.randomUUID();
        const hostToken = crypto.randomBytes(32).toString("hex");
        // Create a room 
        rooms.set(gameCode, {
            hostId: hostId,
            hostToken: hostToken,
            players: [
                {
                    id: hostId,
                    name: hostName.trim(),
                    isHost: true,
                    score: 0,
                    correctTimeMs: 0,
                    correctCount: 0,
                    connected: true
                }
            ],
            movies: movies,
            guesses: [],
            currentMovieIndex: 0,
            currentSelectorIndex: 0,
            status: "waiting",
            createdAt: Date.now()
        });

        // Send game code to frontend
        response.json({
            success: true,
            message: "Game room generated successfully!",
            gameCode: gameCode,
            hostId: hostId,
            hostToken: hostToken,
            totalMovies: movies.length
        });

    } catch (error) {
        console.error("Movie generation error:", error);

        response.status(500).json({
            success: false,
            error: error.message
        });
    }
});


// Join an existing room
app.post("/api/rooms/:gameCode/join", function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();
    const { playerName } = request.body;

    // Check player name
    if (!playerName || playerName.trim() === "") {
        return response.status(400).json({
            error: "Player name is required."
        });
    }

    // Find the room
    const room = rooms.get(gameCode);

    if (!room) {
        return response.status(404).json({
            error: "Room not found."
        });
    }

    // Only allow joining while waiting
    if (room.status !== "waiting") {
        return response.status(400).json({
            error: "This game has already started."
        });
    }

    // Create a unique player ID
    const playerId = crypto.randomUUID();

    // Add player to the room
    room.players.push({
        id: playerId,
        name: playerName.trim(),
        isHost: false,
        score: 0,
        correctTimeMs: 0,
        correctCount: 0,
        connected: true
    });
    io.to(gameCode).emit("lobby-updated");

    // Send safe room information to the player
    response.json({
        success: true,
        message: "Joined room successfully!",
        gameCode: gameCode,
        playerId: playerId,
        players: room.players.map(player => ({
            id: player.id,
            name: player.name,
            isHost: player.isHost
        }))
    });
});

// Player leaves a room
app.post("/api/rooms/:gameCode/leave", (req, res) => {
    const gameCode = req.params.gameCode.toUpperCase();
    const { playerId } = req.body;

    const room = rooms.get(gameCode);

    if (!room) {
        return res.status(404).json({
            error: "Room not found."
        });
    }

    if (room.status !== "waiting") {
        return res.status(400).json({
            error: "Cannot leave after the game has started."
        });
    }

    if (playerId === room.hostId) {
        return res.status(400).json({
            error: "The host must delete the room instead."
        });
    }

    const playerIndex = room.players.findIndex(
        player => player.id === playerId
    );

    if (playerIndex === -1) {
        return res.status(404).json({
            error: "Player not found in this room."
        });
    }

    room.players.splice(playerIndex, 1);
    io.to(gameCode).emit("lobby-updated");

    res.json({
        success: true,
        message: "You have left the room."
    });
});

// Get room information
app.get("/api/rooms/:gameCode", function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();

    // Find the room
    const room = rooms.get(gameCode);

    // Check whether the room exists
    if (!room) {
        return response.status(404).json({
            error: "Room not found."
        });
    }

    // Send room information without revealing the movies
    response.json({
        success: true,
        gameCode: gameCode,
        status: room.status,
        currentRound: room.currentMovieIndex+1,
        totalRounds: room.movies.length,
        currentSelectorId: room.currentSelectorId,
        currentSelectorName: room.players.find(
            player => player.id === room.currentSelectorId
        )?.name || null,
        selectSecondsLeft:
            room.status === "playing" && room.selectEndsAt
                ? Math.max(0, Math.ceil((room.selectEndsAt - Date.now()) / 1000))
                : null,
        players: room.players.map(player => ({
            id: player.id,
            name: player.name,
            isHost: player.isHost,
            score: player.score,
            connected: player.connected
        }))
    });
});

// Final results (only available once the game has finished)
app.get("/api/rooms/:gameCode/results", function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();
    const room = rooms.get(gameCode);

    if (!room) {
        return response.status(404).json({ error: "Room not found." });
    }

    if (room.status !== "finished") {
        return response.status(400).json({ error: "The game has not finished yet." });
    }

    const scores = room.players
        .map(p => ({
            name: p.name,
            score: p.score,
            avgSeconds: p.correctCount > 0
                ? p.correctTimeMs / p.correctCount / 1000
                : null
        }))
        .sort((a, b) => {
            // Higher score first
            if (b.score !== a.score) {
                return b.score - a.score;
            }
            // Same score: faster average time first (no time goes last)
            return (a.avgSeconds ?? Infinity) - (b.avgSeconds ?? Infinity);
        });

    response.json({ success: true, scores: scores });
});

// Start a game
app.post("/api/rooms/:gameCode/start", function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();
    const authorization = request.headers.authorization;
    const providedToken = authorization
        ? authorization.replace("Bearer ", "")
        : null;
    // Find the room
    const room = rooms.get(gameCode);

    if (!room) {
        return response.status(404).json({
            error: "Room not found."
        });
    }

    // Check whether the requester is the host
    if (providedToken !== room.hostToken) {
        return response.status(403).json({
            error: "Only the host can start the game."
        });
    }
    // Check room status
    if (room.status !== "waiting") {
        return response.status(400).json({
            error: "Game has already started."
        });
    }

    // Require at least 2 players
    if (room.players.length < 2) {
        return response.status(400).json({
            error: "At least 2 players are required."
        });
    }

    // Start the game
    room.status = "playing";
    room.currentMovieIndex = 0;
    room.currentSelectorIndex = 0;
    room.currentSelectorId = room.players[0].id;
    room.selectedTimestamp = null;
    room.selectSkips = 0;
    startSelectTimer(gameCode,room);
    io.to(gameCode).emit("game-started");

    response.json({
        success: true,
        message: "Game started successfully!",
        status: room.status
    });
});

// Host deletes the room
app.delete("/api/rooms/:gameCode", (req, res) => {
    const gameCode = req.params.gameCode.toUpperCase();
    const authorization = req.headers.authorization;

    const room = rooms.get(gameCode);

    if (!room) {
        return res.status(404).json({
            error: "Room not found."
        });
    }

    const token = authorization?.startsWith("Bearer ")
        ? authorization.slice(7)
        : null;

    if (token !== room.hostToken) {
        return res.status(403).json({
            error: "Only the host can delete this room."
        });
    }
    if (room.status !== "waiting") {
        return res.status(400).json({
            error: "The room cannot be deleted after the game has started."
        });
    }
    io.to(gameCode).emit("room-deleted");
    rooms.delete(gameCode);

    res.json({
        success: true,
        message: "Room deleted successfully."
    });
});

app.post("/api/rooms/:gameCode/submit-timestamp", async function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();
    const room = rooms.get(gameCode);

    if (!room) {
        return response.status(404).json({
            error: "Room not found."
        });
    }

    if (room.status !== "playing") {
        return response.status(400).json({
            error: "The game is not currently playing."
        });
    }

    const { playerId, timestamp } = request.body;

    if (playerId !== room.currentSelectorId) {
        return response.status(403).json({
            error: "You are not the current timestamp selector."
        });
    }

    if (!Number.isFinite(timestamp) || timestamp < 0) {
        return response.status(400).json({
            error: "Invalid timestamp."
        });
    }
    // A frame was already chosen for this round
    if (room.selectedTimestamp !== null && room.selectedTimestamp !== undefined) {
        return response.status(400).json({
            error: "A timestamp was already selected for this round."
        });
    }

    // Another capture is already running (the "occupied" sign)
    if (room.capturing) {
        return response.status(400).json({
            error: "A frame is already being captured. Please wait."
        });
    }

    room.capturing = true;
    clearTimeout(room.selectTimer);
    room.selectEndsAt = null;
    const currentMovie = room.movies[room.currentMovieIndex];
    console.log("Current movie:", currentMovie.title, currentMovie.year);

    try {
        const framePath = await captureMovieFrame(
            currentMovie.title,
            currentMovie.year,
            timestamp,
            `${gameCode}-round${room.currentMovieIndex + 1}`
        );
        // The game ended while the frame was being captured
        if (room.status !== "playing") {
            return response.status(400).json({
                error: "The game has ended."
            });
        }
        room.selectedTimestamp = timestamp;
        room.roundStartedAt = Date.now();

        // Start the guessing timer
        const roundAtStart = room.currentMovieIndex;

        clearTimeout(room.roundTimer);
        room.roundTimer = setTimeout(() => {
            // Ignore if the room was deleted or the game already moved on
            if (!rooms.has(gameCode) || room.currentMovieIndex !== roundAtStart) {
                return;
            }
            endRound(gameCode, room);
        }, ROUND_DURATION_SECONDS * 1000);

        io.to(gameCode).emit("timestamp-submitted", {
            timestamp: timestamp,
            framePath: framePath,
            durationSeconds: ROUND_DURATION_SECONDS
        });

        response.json({
            success: true,
            message: "Timestamp submitted."
        });
    }
    catch (error) {
        console.error("Capture error:", error);
        if (room.status === "playing") {
            startSelectTimer(gameCode, room);
        }
        response.status(500).json({
            error: "Could not capture the frame. Try a different timestamp."
        });
    }
    finally{
        room.capturing = false;
    }
});

app.post("/api/rooms/:gameCode/submit-guess", function (request, response) {
    const gameCode = request.params.gameCode.toUpperCase();
    const room = rooms.get(gameCode);

    if (!room) {
        return response.status(404).json({ error: "Room not found." });
    }

    if (room.status !== "playing") {
        return response.status(400).json({ error: "The game is not currently playing." });
    }
    if (room.roundEnded) {
        return response.status(400).json({ error: "This round has already ended." });
    }

    const { playerId, guess } = request.body;

    const player = room.players.find(p => p.id === playerId);

    if (!player) {
        return response.status(403).json({ error: "You are not in this room." });
    }
    if (room.selectedTimestamp === null || room.selectedTimestamp === undefined) {
        return response.status(400).json({ error: "No frame has been selected yet." });
    }
    if (!guess || !guess.trim()) {
        return response.status(400).json({ error: "Please enter a movie guess." });
    }

    if (room.guesses.some(g => g.playerId === playerId)) {
        return response.status(400).json({ error: "You have already submitted your guess." });
    }

    room.guesses.push({
        playerId: playerId,
        guess: guess.trim(),
        timeMs: Date.now() - room.roundStartedAt
    });
    io.to(gameCode).emit("guess-submitted", {
        playerId: playerId
    });

    response.json({
        success: true,
        message: "Guess submitted successfully."
    });
    if (haveAllConnectedPlayersGuessed(room)){
        endRound(gameCode, room);
    }
});

/*
 DISCONNECT RULES DURING A GAME
 1. A guesser leaves: the round does not wait for them. If every
    CONNECTED player has guessed, the round ends.
 2. The selector leaves before choosing a frame: after the grace
    period, skip to the next connected player.
 3. Fewer than 2 connected players: the game ends.
 4. The host leaves: the game continues (the host only matters
    in the lobby).
 5. A player returns within the grace period: nothing changes.
*/
function getConnectedPlayers(room) {
    return room.players.filter(player => player.connected);
}
// True when every connected player has already submitted a guess
function haveAllConnectedPlayersGuessed(room) {
    const connectedPlayers = getConnectedPlayers(room);

    // Nobody is connected, so there is nobody to wait for
    // (other rules will handle this case later)
    if (connectedPlayers.length === 0) {
        return false;
    }

    return connectedPlayers.every(player =>
        room.guesses.some(guess => guess.playerId === player.id)
    );
}

// Runs when a player has been gone for longer than the grace period
function handleDisconnect(gameCode, playerId) {
    const room = rooms.get(gameCode);
    if (!room) {
        return;
    }

    const player = room.players.find(p => p.id === playerId);

    // Player already left, or came back in time
    if (!player || player.connected) {
        return;
    }

    // During a game: the round must not keep waiting for this player
    if (room.status !== "waiting") {
        console.log(`${player.name} is disconnected in room ${gameCode}`);
        // Too few players left to keep playing
        if (room.status === "playing" && getConnectedPlayers(room).length < 2) {
            finishGame(gameCode, room);
            console.log(`Not enough players, game finished in room ${gameCode}`);
            return;
        }
        const frameIsShown =
            room.selectedTimestamp !== null &&
            room.selectedTimestamp !== undefined;
        // The selector left before choosing a frame: hand over to someone else
        const selectorLeftEarly =
            room.status === "playing" &&
            room.currentSelectorId === playerId &&
            !frameIsShown &&
            !room.capturing &&
            !room.roundEnded;

        if (selectorLeftEarly) {
            rotateTimestampSelector(room);
            startSelectTimer(gameCode, room);
            io.to(gameCode).emit("selector-changed", {
                selectorId: room.currentSelectorId
            });
            console.log(`Selector left room ${gameCode}, new selector chosen`);
        }
        if (
            room.status === "playing" &&
            frameIsShown &&
            !room.roundEnded &&
            haveAllConnectedPlayersGuessed(room)
        ) {
            endRound(gameCode, room);
        }
        return;
    }

    if (player.isHost) {
        // Nobody can start the game without the host, so close the room
        io.to(gameCode).emit("room-deleted");
        rooms.delete(gameCode);
        console.log(`Host left, room ${gameCode} deleted`);
        return;
    }

    room.players = room.players.filter(p => p.id !== playerId);
    io.to(gameCode).emit("lobby-updated");
    console.log(`${player.name} removed from room ${gameCode}`);
}

// Handle Socket.IO connections
io.on("connection", (socket) => {
    console.log("A player connected:", socket.id);

    // Player joins a game room
    socket.on("join-game-room", (gameCode, playerId) => {
        const code = String(gameCode).toUpperCase();
        socket.join(code);

        // Remember who this socket belongs to
        const room = rooms.get(code);
        const player = room?.players.find(p => p.id === playerId);

        if (player) {
            player.connected = true;
            player.socketId = socket.id;
            clearTimeout(player.disconnectTimer);
            // Cancel a pending "left" message, or announce the return
            clearTimeout(player.announceTimer);
            if (player.announced) {
                player.announced = false;
                io.to(code).emit("player-status-changed", {
                    playerId: player.id,
                    playerName: player.name,
                    connected: true
                });
            }

            socket.data.gameCode = code;
            socket.data.playerId = playerId;
            io.to(code).emit("players-refresh");
        }

        console.log(`Socket ${socket.id} joined game room ${code}`);
    });

    socket.on("disconnect", () => {
        console.log("A player disconnected:", socket.id);

        const { gameCode, playerId } = socket.data;
        if (!gameCode || !playerId) {
            return;
        }

        const room = rooms.get(gameCode);
        const player = room?.players.find(p => p.id === playerId);
        if (!player) {
            return;
        }

        // The player already has a newer connection (e.g. after a page change)
        if (player.socketId !== socket.id) {
            return;
        }

        player.connected = false;
        clearTimeout(player.disconnectTimer);
        // Announce it only if they are still gone after 3 seconds
        clearTimeout(player.announceTimer);
        player.announceTimer = setTimeout(function () {
            if (!player.connected && room.status === "playing") {
                player.announced = true;
                io.to(gameCode).emit("player-status-changed", {
                    playerId: player.id,
                    playerName: player.name,
                    connected: false
                });
            }
        }, 3000);
        player.disconnectTimer = setTimeout(function () {
            handleDisconnect(gameCode, playerId);
        }, DISCONNECT_GRACE_MS);
    });
});

// Delete the screenshots that belong to one room
function deleteRoomFrames(gameCode) {
    fs.readdir(FRAMES_DIR, (error, files) => {
        if (error) {
            console.error("Could not read frames folder:", error);
            return;
        }

        files
            .filter(file => file.startsWith(`${gameCode}-round`))
            .forEach(file => {
                fs.unlink(path.join(FRAMES_DIR, file), (unlinkError) => {
                    if (unlinkError) {
                        console.error("Could not delete frame:", file, unlinkError);
                    }
                });
            });
    });
}

// Remove finished and abandoned rooms
function cleanupRooms() {
    const now = Date.now();

    for (const [gameCode, room] of rooms) {
        const finishedLongAgo =
            room.status === "finished" &&
            now - room.finishedAt > FINISHED_ROOM_TTL_MS;

        const tooOld = now - room.createdAt > MAX_ROOM_AGE_MS;

        if (finishedLongAgo || tooOld) {
            clearTimeout(room.roundTimer);
            clearTimeout(room.revealTimer);
            clearTimeout(room.selectTimer);
            deleteRoomFrames(gameCode);
            rooms.delete(gameCode);
            console.log(`Cleaned up room ${gameCode}`);
        }
    }
}

setInterval(cleanupRooms, CLEANUP_INTERVAL_MS);

server.listen(PORT, function () {
    console.log(`Server running at http://localhost:${PORT}`);
});

// Close the shared Chrome when you stop the server (Ctrl + C)
process.on("SIGINT", async function () {
    if (sharedBrowser) {
        await sharedBrowser.close().catch(function () {});
    }
    process.exit(0);
});

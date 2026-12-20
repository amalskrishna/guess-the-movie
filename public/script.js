const socket = io();
let gameCode = null;
let hostId = null;
let currentPlayerId = null;
let hostToken = null;
let currentSelectorId = null;
let countdownInterval = null;
let gameIsOver = false;
function saveSession() {
    try {
        sessionStorage.setItem("movieGameSession", JSON.stringify({
            gameCode: gameCode,
            currentPlayerId: currentPlayerId,
            hostId: hostId,
            hostToken: hostToken
        }));
    } catch (error) {
        console.error("Could not save session:", error);
    }
}

function clearSession() {
    try {
        sessionStorage.removeItem("movieGameSession");
    } catch (error) {
        console.error("Could not clear session:", error);
    }
}

function startCountdown(seconds, label) {
    const timerElement = document.getElementById("game-timer");
    if (!timerElement) {
        return;
    }

    clearInterval(countdownInterval);

    let remaining = seconds;
    timerElement.textContent = `${label}: ${remaining}s`;

    countdownInterval = setInterval(() => {
        remaining--;

        if (remaining <= 0) {
            clearInterval(countdownInterval);
            timerElement.textContent = `${label}: 0s`;
            return;
        }

        timerElement.textContent = `${label}: ${remaining}s`;
    }, 1000);
}

function renderPlayerList(players) {
    const list = document.getElementById("game-player-list");
    if (!list) {
        return;
    }

    list.innerHTML = "";

    players.forEach(function (player) {
        const li = document.createElement("li");
        li.textContent = `${player.name}: ${player.score} pts`;

        if (player.id === currentSelectorId) {
            li.textContent += " (Selecting)";
        }
        if (player.connected === false){
            li.textContent += " (Disconnected)";
        }

        list.appendChild(li);
    });
}

const urlParams = new URLSearchParams(window.location.search);
const roomCodeFromUrl = urlParams.get("room");
const playerIdFromUrl = urlParams.get("player");
if(playerIdFromUrl){
    currentPlayerId=playerIdFromUrl;
}
if(roomCodeFromUrl){
    gameCode = roomCodeFromUrl;
}
if (gameCode && document.getElementById("game-round")) {
    socket.emit("join-game-room", gameCode, currentPlayerId);
    loadGameState();
}

socket.on("lobby-updated", ()=>{
    if (gameCode) {
        loadRoomLobby(gameCode);
    }
});
socket.on("game-started", () => {
    window.location.href = `/game.html?room=${gameCode}&player=${currentPlayerId}`;
});
socket.on("room-deleted", () => {
    clearSession();
    alert("The host has deleted this room.");
    window.location.href = "/";
});
socket.on("timestamp-submitted", (data) => {
    if (!document.getElementById("game-round")){
        return;
    }
    console.log("Timestamp selected:", data.timestamp);
    const movieFrame = document.getElementById("movie-frame");
    if(movieFrame){
        movieFrame.src = data.framePath + "?t=" + Date.now();
    }
    const timestampSection = document.getElementById("timestamp-section");
    const guessSection = document.getElementById("guess-section");

    if (timestampSection) {
        timestampSection.classList.add("hidden");
    }

    if (guessSection) {
        guessSection.classList.remove("hidden");
    }
    startCountdown(data.durationSeconds, "Time left");
});

socket.on("guess-submitted", (data)=> {
    console.log("Player submitted a guess:", data.playerId);
});

socket.on("round-ended", (data) => {
    if (!document.getElementById("game-round")) {
        return;
    }

    // Block late guesses
    document.getElementById("submit-guess-button").disabled = true;

    // Show the correct movie
    document.getElementById("correct-movie").textContent =
        `It was: ${data.title} (${data.year})`;

    // Show what everyone guessed
    const guessList = document.getElementById("reveal-guesses");
    guessList.innerHTML = "";

    data.guesses.forEach(function (g) {
        const li = document.createElement("li");
        li.textContent = `${g.playerName}: ${g.guess} ${g.correct ? "✓" : "✗"}`;
        guessList.appendChild(li);
    });

    document.getElementById("round-result").textContent =
        data.guesses.length === 0 ? "Nobody guessed." : "";

    document.getElementById("answer-reveal").classList.remove("hidden");

    renderPlayerList(data.scores);
    // Count down to the next round
    startCountdown(data.revealSeconds, "Next round in");
});

socket.on("game-finished", () => {
    // Only the game page redirects
    if (!document.getElementById("game-round")) {
        return;
    }

    gameIsOver = true;
    clearInterval(countdownInterval);
    window.location.href = `/leaderboard.html?room=${gameCode}&player=${currentPlayerId}`;
});

socket.on("selector-changed", () => {
    // Only the game page needs this
    if (!document.getElementById("game-round")) {
        return;
    }

    // Reload who the selector is, and show or hide the slider
    loadGameState();
});

socket.on("round-started", (data) => {
    console.log("New round started:", data.round);

    // Only the game page has these elements
    if (!document.getElementById("game-round")) {
        return;
    }

    // Hide the guess box and the reveal, and reset the timer text
    document.getElementById("guess-section").classList.add("hidden");
    document.getElementById("answer-reveal").classList.add("hidden");
    clearInterval(countdownInterval);
    document.getElementById("game-timer").textContent = "Waiting for the timestamp...";
    document.getElementById("movie-frame").src = "";

    // Clear the old guess and let the player guess again
    document.getElementById("movie-guess").value = "";
    document.getElementById("submit-guess-button").disabled = false;

    // Reset the timestamp button (use your button's real label here)
    const timestampButton = document.getElementById("submit-timestamp-button");
    timestampButton.disabled = false;
    timestampButton.textContent = "Submit Timestamp";

    // Put the slider back to the start
    if (timestampSlider) {
        timestampSlider.value = 0;
        updateSelectedTimestamp();
    }
    // Reload the round number, selector name, and who sees the slider
    loadGameState();
});

let statusMessageTimeout = null;

socket.on("player-status-changed", async (data) => {
    // Only the game page needs this
    if (!document.getElementById("game-round")) {
        return;
    }

    // Show a short message for 4 seconds
    const message = document.getElementById("player-status-message");
    if (message) {
        message.textContent = data.connected
            ? `${data.playerName} is back.`
            : `${data.playerName} disconnected.`;

        clearTimeout(statusMessageTimeout);
        statusMessageTimeout = setTimeout(function () {
            message.textContent = "";
        }, 4000);
    }

    // Refresh only the player list
    try {
        const response = await fetch(`/api/rooms/${gameCode}`);
        const room = await response.json();

        if (response.ok) {
            currentSelectorId = room.currentSelectorId;
            renderPlayerList(room.players);
        }
    } catch (error) {
        console.error("Could not refresh players:", error);
    }
});

socket.on("players-refresh", async () => {
    // Only the game page needs this
    if (!document.getElementById("game-round") || !gameCode) {
        return;
    }

    try {
        const response = await fetch(`/api/rooms/${gameCode}`);
        const room = await response.json();

        if (response.ok) {
            currentSelectorId = room.currentSelectorId;
            renderPlayerList(room.players);
        }
    } catch (error) {
        console.error("Could not refresh players:", error);
    }
});

const form = document.getElementById("capture-form");

if (form) {
    form.addEventListener("submit", async function (event) {
    event.preventDefault();

    const searchQuery = document.getElementById("search-query").value;
    const timestamp = document.getElementById("timestamp").value;
    const year = document.getElementById("movie-year").value;

    try {
        const response = await fetch("/api/capture", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                query: searchQuery,
                year: year,
                timestamp: timestamp
            })
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.error);
        }

        // Display the captured screenshot
        const screenshot = document.getElementById("screenshot");

        screenshot.src = result.imageUrl + "?t=" + Date.now();

        document.getElementById("result").classList.remove("hidden");

        console.log(result);

    } catch (error) {
        console.error("Error:", error);
        alert(error.message);
    }
});
}

const movieForm = document.getElementById("movie-form");
if (movieForm){
movieForm.addEventListener("submit", async function (event) {
    event.preventDefault();

    const hostName = document.getElementById("host-name").value.trim();
    const prompt = document.getElementById("movie-prompt").value;
    const count = Number(document.getElementById("movie-count").value);

    const results = document.getElementById("movie-results");
    const button = movieForm.querySelector("button");

    button.disabled = true;
    button.textContent = "Generating...";
    results.textContent = "Asking Gemini to generate movies...";

    try {
        const response = await fetch("/api/generate-movies", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                hostName: hostName,
                prompt: prompt,
                count: count
            })
        });

        const data = await response.json();
        console.log(data);

        if (!response.ok) {
            throw new Error(data.error || "Movie generation failed.");
        }

        gameCode = data.gameCode;
        hostId = data.hostId;
        currentPlayerId = hostId;
        hostToken = data.hostToken;
        saveSession();
        socket.emit("join-game-room", gameCode, currentPlayerId);
        loadRoomLobby(gameCode);

        results.textContent =
            `Game created successfully! Game code: ${gameCode}. ${data.totalMovies} rounds are ready.`;

    } catch (error) {
        results.textContent = "Error: " + error.message;
    } finally {
        button.disabled = false;
        button.textContent = "Generate Movies";
    }
});
}

const joinForm = document.getElementById("join-form");
if(joinForm){
joinForm.addEventListener("submit", async function (event) {
    event.preventDefault();

    const playerName = document.getElementById("join-player-name").value.trim();
    gameCode = document.getElementById("join-game-code").value.trim();

    const results = document.getElementById("join-results");
    const button = joinForm.querySelector("button");

    button.disabled = true;
    button.textContent = "Joining...";

    try {
        const response = await fetch(`/api/rooms/${gameCode}/join`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                playerName: playerName
            })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to join game.");
        }

        results.textContent =
            `Successfully joined game ${data.gameCode}! Welcome, ${playerName}.`;

        console.log("Joined room:", data);
        gameCode = data.gameCode;
        currentPlayerId = data.playerId;
        saveSession();
        socket.emit("join-game-room", gameCode, currentPlayerId);
        joinForm.classList.add("hidden");
        document.getElementById("join-lobby").classList.remove("hidden");
        loadRoomLobby(gameCode);

    } catch (error) {
        results.textContent = "Error: " + error.message;

    } finally {
        button.disabled = false;
        button.textContent = "Join Game";
    }
});
}

async function loadGameState() {
    try {
        const response = await fetch(`/api/rooms/${gameCode}`);
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to load game.");
        }

        currentSelectorId = data.currentSelectorId;
        renderPlayerList(data.players);
        document.getElementById("game-round").textContent =
            `Round ${data.currentRound} of ${data.totalRounds}`;
        const selectorElement = document.getElementById("timestamp-section");
        if (data.currentSelectorId === currentPlayerId) {
            selectorElement.classList.remove("hidden");
        } else {
            selectorElement.classList.add("hidden");
        }
        // Show the time left to choose a timestamp
        if (data.selectSecondsLeft !== null && data.selectSecondsLeft !== undefined) {
            startCountdown(data.selectSecondsLeft, "Time to choose");
        }
        const selectorMessage = document.getElementById("selector-message");
        if (data.currentSelectorId === currentPlayerId) {
            selectorMessage.textContent = "You are selecting the timestamp!";
        } else {
            selectorMessage.textContent =
                `Waiting for ${data.currentSelectorName} to select a timestamp...`;
        }
    } catch (error) {
        console.error("Game loading error:", error);
        alert(error.message);
    }
}
const timestampSlider = document.getElementById("timestamp-slider");
const selectedTimestamp = document.getElementById("selected-timestamp");

function updateSelectedTimestamp() {
    const totalSeconds = Number(timestampSlider.value);

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    selectedTimestamp.textContent =
        `${String(hours).padStart(2, "0")}:` +
        `${String(minutes).padStart(2, "0")}:` +
        `${String(seconds).padStart(2, "0")}`;
}

if (timestampSlider && selectedTimestamp) {
    timestampSlider.addEventListener("input", updateSelectedTimestamp);
}

const submitTimestampButton = document.getElementById("submit-timestamp-button");
if (submitTimestampButton) {
    submitTimestampButton.addEventListener("click", async function () {
        const timestampSlider = document.getElementById("timestamp-slider");
        const timestamp = Number(timestampSlider.value);

        console.log("Selected timestamp:", timestamp);
        const originalText = submitTimestampButton.textContent;
        submitTimestampButton.disabled = true;
        submitTimestampButton.textContent = "Capturing frame....(about 20s)";

    try {
        const response = await fetch(
            `/api/rooms/${gameCode}/submit-timestamp`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    playerId: currentPlayerId,
                    timestamp: timestamp
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to submit timestamp.");
        }

        console.log("Timestamp submitted successfully.");

    } catch (error) {
        console.error("Timestamp submission error:", error);
        alert(error.message);
        submitTimestampButton.disabled = false;
        submitTimestampButton.textContent = originalText;
    }
    });
}

const submitGuessButton = document.getElementById("submit-guess-button");
if (submitGuessButton) {
    submitGuessButton.addEventListener("click", async function () {
        const guess = document.getElementById("movie-guess").value.trim();

        try {
            const response = await fetch(
                `/api/rooms/${gameCode}/submit-guess`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        playerId: currentPlayerId,
                        guess: guess
                    })
                }
            );

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || "Unable to submit guess.");
            }

            alert("Guess submitted successfully!");

            submitGuessButton.disabled = true;

        } catch (error) {
            alert(error.message);
        }
    });
}

async function loadRoomLobby(gameCode) {
    try {
        const response = await fetch(`/api/rooms/${gameCode}`);
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to load room.");
        }
        // If the game already started or finished, go to the right page
        if (data.status === "playing") {
            window.location.href = `/game.html?room=${data.gameCode}&player=${currentPlayerId}`;
            return;
        }

        if (data.status === "finished") {
            window.location.href = `/leaderboard.html?room=${data.gameCode}&player=${currentPlayerId}`;
            return;
        }

        // Show the lobby
        // Show the correct lobby
        const isHost = currentPlayerId === hostId && hostId !== null;

        const lobbyElement = document.getElementById(
            isHost ? "host-lobby" : "join-lobby"
        );

        lobbyElement.classList.remove("hidden");

        // Display game code and status
        const gameCodeElement = document.getElementById(
            isHost ? "lobby-game-code" : "join-lobby-game-code"
        );
        gameCodeElement.textContent = data.gameCode;

        const statusElement = document.getElementById(
            isHost ? "lobby-status" : "join-lobby-status"
        );
        statusElement.textContent = `Status: ${data.status}`;

        // Display current round
        if(isHost){
        document.getElementById("lobby-round").textContent =
            data.status === "waiting"
                ? "Round: Waiting to start"
                : `Round: ${data.currentRound}`;
        }

        // Find the timestamp selector
        const selector = data.players.find(function (player) {
            return player.id === data.currentSelectorId;
        });

        // Display selector name
        if(isHost){
        document.getElementById("lobby-selector").textContent =
            selector
                ? `Timestamp Selector: ${selector.name}`
                : "Timestamp Selector: Not assigned";
        }

        // Get the player list element
        const playerList = document.getElementById(
            isHost? "player-list" : "join-player-list"
        );

        // Clear the previous player list
        playerList.innerHTML = "";

        // Display every player
        data.players.forEach(function (player) {
            const listItem = document.createElement("li");

            listItem.textContent = player.name +
                (player.isHost ? " (Host)" : "");

            playerList.appendChild(listItem);
        });

        // Show Start Game button only to the host
        const startButton =
            document.getElementById("start-game-button");

        if (startButton) {
            if (isHost) {
                startButton.classList.remove("hidden");
                startButton.disabled = data.players.length < 2;
            } else {
                startButton.classList.add("hidden");
            }
        }

        } catch (error) {
            console.error("Lobby error:", error);

            if (error.message === "Unable to load room." ||
                error.message === "Room not found.") {
                clearSession();
                alert("The room has been closed by the host.");
                window.location.href = "/";
                return;
            }

            alert(error.message);
        }
}

const startGameButton = document.getElementById("start-game-button");
if(startGameButton){
startGameButton.addEventListener("click", async function () {

    try {
        const response = await fetch(`/api/rooms/${gameCode}/start`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${hostToken}`
            }
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to start game.");
        }

        // Refresh the lobby
        loadRoomLobby(gameCode);

    } catch (error) {
        alert(error.message);
    }
});
}

const exitRoomButton = document.getElementById("exit-room-button");
if (exitRoomButton) {
    exitRoomButton.addEventListener("click", async function () {
        try {
            const response = await fetch(`/api/rooms/${gameCode}/leave`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    playerId: currentPlayerId
                })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || "Unable to leave room.");
            }

            // Reset player information
            currentPlayerId = null;
            gameCode = null;
            clearSession();

            // Return to the join form
            document.getElementById("join-lobby").classList.add("hidden");
            joinForm.classList.remove("hidden");

            alert("You have left the room.");

        } catch (error) {
            alert(error.message);
        }
    });
}

const deleteRoomButton = document.getElementById("delete-room-button");
if (deleteRoomButton) {
    deleteRoomButton.addEventListener("click", async function () {

        const confirmed = confirm(
            "Are you sure you want to delete this room?"
        );

        if (!confirmed) {
            return;
        }

        try {
            const response = await fetch(`/api/rooms/${gameCode}`, {
                method: "DELETE",
                headers: {
                    "Authorization": `Bearer ${hostToken}`
                }
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(
                    data.error || "Unable to delete room."
                );
            }

            alert("Room deleted successfully.");
            clearSession();

            window.location.href = "/";

        } catch (error) {
            alert(error.message);
        }
    });
}


const copyCodeButton = document.getElementById("copy-code-button");
if (copyCodeButton) {
    copyCodeButton.addEventListener("click", async function () {
        try {
            const roomCode = document.getElementById("lobby-game-code").textContent;

            await navigator.clipboard.writeText(roomCode);

            copyCodeButton.textContent = "Copied!";

            setTimeout(() => {
                copyCodeButton.textContent = "Copy Code";
            }, 2000);

        } catch (error) {
            alert("Unable to copy room code.");
        }
    });
}

async function loadResults() {
    try {
        const response = await fetch(`/api/rooms/${gameCode}/results`);
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Unable to load results.");
        }

        // Fill the table
        const body = document.getElementById("leaderboard-body");
        body.innerHTML = "";

        data.scores.forEach(function (player, index) {
            const row = document.createElement("tr");

            const timeText = player.avgSeconds === null
                ? "-"
                : `${player.avgSeconds.toFixed(1)}s`;
            [index + 1, player.name, player.score, timeText].forEach(function (value) {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.appendChild(cell);
            });

            body.appendChild(row);
        });

        // Winner (handles ties)
        const first = data.scores[0];
        const winners = data.scores
            .filter(p => p.score === first.score && p.avgSeconds === first.avgSeconds)
            .map(p => p.name);

        document.getElementById("winner-name").textContent =
            winners.join(" & ");

    } catch (error) {
        console.error("Results error:", error);
        document.getElementById("winner-name").textContent = error.message;
    }
}

if (document.getElementById("leaderboard-body")) {
    loadResults();
}

const returnHomeButton = document.getElementById("return-home-button");
if (returnHomeButton) {
    returnHomeButton.addEventListener("click", function () {
        clearSession();
        window.location.href = "/";
    });
}

// Restore the lobby after a refresh (home page only)
if (document.getElementById("movie-form")) {
    try {
        const saved = JSON.parse(sessionStorage.getItem("movieGameSession"));

        if (saved && saved.gameCode && saved.currentPlayerId) {
            gameCode = saved.gameCode;
            currentPlayerId = saved.currentPlayerId;
            hostId = saved.hostId;
            hostToken = saved.hostToken;

            socket.emit("join-game-room", gameCode, currentPlayerId);

            movieForm.classList.add("hidden");
            joinForm.classList.add("hidden");

            loadRoomLobby(gameCode);
        }
    } catch (error) {
        console.error("Could not restore session:", error);
    }
}

// Warn the player before they leave the game page by accident
window.addEventListener("beforeunload", function (event) {
    // Only the game page needs this
    if (!document.getElementById("game-round")) {
        return;
    }

    // Don't warn once the game is over
    if (gameIsOver) {
        return;
    }

    event.preventDefault();
    event.returnValue = "";
});
# `server.js` Documentation

## 1. Project Overview

This project is a **multiplayer movie-guessing game**. The flow is:

1. A **host** types a prompt (e.g. "90s sci-fi") and a number of movies. **Gemini** generates the movie list.
2. The server creates a **room** with a 6-character game code.
3. Other players **join** with the code.
4. The host **starts** the game. Each round, one player (the *selector*) picks a timestamp.
5. The server opens the movie on a streaming site using **Playwright**, jumps to that timestamp, and **screenshots a frame**.
6. Everyone sees the frame and **guesses** the movie.
7. The game moves to the next round and the selector rotates.

`server.js` is the backend. It is responsible for:

| Responsibility | Technology |
|---|---|
| HTTP API and static file hosting | Express |
| Real-time updates to players | Socket.IO |
| Movie list generation | Google Gemini (`@google/genai`) |
| Capturing a movie frame | Playwright (Chrome) |
| Game state | In-memory `Map` (`rooms`) |

The matching frontend script is documented in `client.md`.

---

## 2. Section Index

1. [Imports and setup](#3-imports-and-setup)
2. [Helper: `timestampToSeconds`](#4-helper-timestamptoseconds)
3. [Helper: `captureMovieFrame`](#5-helper-capturemovieframe)
4. [Helper: `rotateTimestampSelector`](#6-helper-rotatetimestampselector)
5. [Utility routes (`/test`, `/api/capture`, `/api/test-gemini`)](#7-utility-and-test-routes)
6. [Room creation: `/api/generate-movies`](#8-room-creation-apigenerate-movies)
7. [Lobby routes (join, leave, get, start, delete)](#9-lobby-routes)
8. [Gameplay routes (submit-timestamp, submit-guess, next-round)](#10-gameplay-routes)
9. [Socket.IO handlers](#11-socketio-handlers)
10. [Data model](#12-data-model-the-room-object)
11. [Full game flow](#13-how-everything-connects)
12. [Known issues and suggestions](#14-known-issues-and-suggestions)

---

## 3. Imports and Setup

```js
const express = require("express");
const { chromium } = require("playwright");
const crypto = require("crypto");
const http = require("http");
const { Server } = require("socket.io");
require("dotenv").config();
const { GoogleGenAI } = require("@google/genai");
```

| Module | Purpose |
|---|---|
| `express` | Web framework for the REST API |
| `playwright` (`chromium`) | Controls a real Chrome browser to find the movie and take a screenshot |
| `crypto` | Generates secure IDs (`randomUUID`) and host tokens (`randomBytes`) |
| `http` | Wraps Express so Socket.IO can share the same server |
| `socket.io` | Real-time events pushed to players |
| `dotenv` | Loads `GEMINI_API_KEY_TEST` from a `.env` file |
| `@google/genai` | Gemini client |

```js
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY_TEST });
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = 3000;
const rooms = new Map();

app.use(express.json());
app.use(express.static("public"));
```

- `rooms` is the **entire database**: a `Map` of `gameCode -> room object`. Restarting the server wipes all games.
- `express.json()` lets routes read `request.body`.
- `express.static("public")` serves the frontend (HTML/JS/CSS) and also the captured screenshot (`public/captured-frame.png`).

**Connection to the project:** every other section depends on `rooms`, `io`, and `ai` defined here.

---

## 4. Helper: `timestampToSeconds`

```js
function timestampToSeconds(timestamp) { ... }
```

Converts a timestamp into a number of seconds.

| Input | Output |
|---|---|
| `120` (number) | `120` |
| `"2:30"` | `150` |
| `"1:02:03"` | `3723` |
| anything else | throws `Invalid timestamp format` |

**Connection:** used by `captureMovieFrame`. The game UI sends the timestamp as a number (slider value in seconds), while the manual test form at `/api/capture` can send `mm:ss` or `hh:mm:ss` strings.

---

## 5. Helper: `captureMovieFrame`

```js
async function captureMovieFrame(query, year, timestamp) { ... }
```

This is the **core automation function**. It launches a browser, finds the movie on `https://cinejoy.pk/`, seeks the video, and screenshots it.

### Step by step

| # | Step | Code idea |
|---|---|---|
| 1 | Convert timestamp to seconds | `timestampToSeconds(timestamp)` |
| 2 | Launch visible Chrome | `chromium.launch({ channel: "chrome", headless: false })` |
| 3 | Open the site | `page.goto("https://cinejoy.pk/")` |
| 4 | Close popup | click `button[aria-label="Close"]` |
| 5 | Open search and type the title | `button[aria-label*="search" i]` then `input[placeholder="Search keywords..."]` |
| 6 | Find the right card | `a[aria-label]` filtered by title **and** year |
| 7 | Open movie, click **Play** | `getByRole("button", { name: "Play", exact: true })` |
| 8 | Wait for `<video>` | `videoPlayer.waitFor({ state: "visible" })` |
| 9 | Seek | `video.currentTime = seconds` |
| 10 | Wait until seek finishes | waits for `seeked` event and `readyState >= 2` |
| 11 | Hide controls | move mouse to `(10, 10)` and wait 3 seconds |
| 12 | Screenshot the video element | saves to `public/captured-frame.png` |
| 13 | Return `"/captured-frame.png"` | URL the frontend can load |

The `finally` block always calls `browser.close()` so browsers are not leaked, even when an error occurs.

### Connection to the project

- Called by `POST /api/capture` (developer test form).
- Called by `POST /api/rooms/:gameCode/submit-timestamp` (real gameplay).
- It is the **only place that depends on the external streaming website**. If that site changes its layout, this is the function to fix.

### Things to be aware of

- Every call writes to the **same file** (`captured-frame.png`), so two rooms playing at once would overwrite each other's frame.
- Each call launches a full browser, so it is slow (roughly 15 to 25 seconds including the fixed waits).

---

## 6. Helper: `rotateTimestampSelector`

```js
function rotateTimestampSelector(room) {
    room.currentSelectorIndex = (room.currentSelectorIndex + 1) % room.players.length;
    room.currentSelectorId = room.players[room.currentSelectorIndex].id;
}
```

Moves the "selector" role to the next player in the `players` array and wraps back to the first player after the last (the `%` operator).

**Connection:** called by `next-round`. The selector is the only player allowed to call `submit-timestamp`.

---

## 7. Utility and Test Routes

### `GET /test`
Returns a plain text message. Used to confirm the correct `server.js` is running.

### `POST /api/capture`
Body: `{ query, year, timestamp }`

Calls `captureMovieFrame` and returns:

```json
{ "message": "...", "query": "...", "year": "...", "timestamp": "...", "imageUrl": "/captured-frame.png" }
```

On failure returns `500` with `{ error }`.

**Connection:** this is the backend for the `capture-form` on the frontend. It is a **developer tool** for testing the automation without playing a full game.

### `GET /api/test-gemini`
Sends a fixed prompt to Gemini and returns the text. Used to verify the API key and model name work.

---

## 8. Room Creation: `/api/generate-movies`

`POST /api/generate-movies`
Body: `{ hostName, prompt, count }`

This route both **generates the movie list** and **creates the room**.

### 8.1 Variety strategy
One of seven strategy sentences (e.g. "Prioritize movies from different decades.") is picked at random and added to the prompt so repeated requests do not return identical lists.

### 8.2 Validate `count`
Must be an integer from 1 to 30, otherwise `400`.

### 8.3 Call Gemini
The prompt contains:
- the variation strategy,
- the host's request,
- **movie rules** (real theatrical releases only, no duplicates, original release year),
- **variety rules**,
- **output rules** (JSON only, exact format `{ "movies": [{ "title", "year" }] }`).

### 8.4 Parse and shuffle
`JSON.parse(result.text)` then a **Fisher-Yates shuffle** randomizes the order.

### 8.5 Validate Gemini's answer

| Check | Error if it fails |
|---|---|
| `movies` is an array | `Invalid movie list format.` |
| length equals `count` | `Expected N movies...` |
| title is a non-empty string, year is an integer between 1888 and next year | `A movie has an invalid title or release year.` |
| no duplicate titles (case-insensitive) | `Gemini returned duplicate movies.` |

Since AI output is unpredictable, this validation protects the game from bad data.

### 8.6 Create the room
- `gameCode`: 6 random base-36 characters, uppercase. A `do...while` loop regenerates it if the code already exists.
- `hostId`: `crypto.randomUUID()`
- `hostToken`: 32 random bytes as hex. This is the host's **secret** used to authorize start and delete.

The room is stored in `rooms` with status `"waiting"` and the host as the first player.

### 8.7 Response
```json
{ "success": true, "gameCode": "...", "hostId": "...", "hostToken": "...", "totalMovies": 10 }
```

The movie list itself is **never sent** to the client, so players cannot cheat by reading it.

---

## 9. Lobby Routes

### `POST /api/rooms/:gameCode/join`
Body: `{ playerName }`

- Validates name, room existence, and that status is `"waiting"`.
- Creates a `playerId` (UUID) and pushes the player to `room.players`.
- Emits **`lobby-updated`** to everyone in the room so their player lists refresh.
- Returns the new `playerId` (the client stores this as its identity).

### `POST /api/rooms/:gameCode/leave`
Body: `{ playerId }`

- Allowed only while `"waiting"`.
- The host cannot leave (must delete the room).
- Removes the player and emits `lobby-updated`.

### `GET /api/rooms/:gameCode`
Returns **safe** room info: status, current round, total rounds, current selector (id and name), and player list (id, name, isHost). It deliberately **excludes** the movies and the host token.

This is the main "read" endpoint. The frontend calls it from `loadRoomLobby` and `loadGameState`.

### `POST /api/rooms/:gameCode/start`
Header: `Authorization: Bearer <hostToken>`

Checks, in order: room exists, token matches `hostToken`, status is `"waiting"`, at least 2 players. Then:

```js
room.status = "playing";
room.currentMovieIndex = 0;
room.currentSelectorIndex = 0;
room.currentSelectorId = room.players[0].id;
io.to(gameCode).emit("game-started");
```

The host (`players[0]`) is the first selector. `game-started` makes every client redirect to `game.html`.

### `DELETE /api/rooms/:gameCode`
Header: `Authorization: Bearer <hostToken>`

Emits **`room-deleted`** to everyone, then deletes the room from `rooms`.

---

## 10. Gameplay Routes

### `POST /api/rooms/:gameCode/submit-timestamp`
Body: `{ playerId, timestamp }`

1. Room exists and status is `"playing"`.
2. `playerId` must equal `room.currentSelectorId` (otherwise `403`).
3. `timestamp` must be a finite number >= 0.
4. Gets `room.movies[room.currentMovieIndex]`.
5. Runs `captureMovieFrame(title, year, timestamp)`.
6. Saves `room.selectedTimestamp`.
7. Emits **`timestamp-submitted`** with `{ timestamp, framePath }` to the whole room.

When clients receive this event they display the frame and show the guess box.

### `POST /api/rooms/:gameCode/submit-guess`
Body: `{ playerId, guess }`

- Player must be in the room, guess must be non-empty, and each player can guess **once** (checked against `room.guesses`).
- Pushes `{ playerId, guess }` and emits **`guess-submitted`** with only the `playerId` (guesses stay hidden from other players).

### `POST /api/rooms/:gameCode/next-round`

- Requires status `"playing"`.
- If on the last movie, sets status to `"finished"`.
- Otherwise increments `currentMovieIndex` and calls `rotateTimestampSelector`.

---

## 11. Socket.IO Handlers

```js
io.on("connection", (socket) => {
    socket.on("join-game-room", (gameCode) => socket.join(gameCode));
    socket.on("disconnect", ...);
});
```

A client emits `join-game-room` with the game code, and the server puts that socket in a Socket.IO **room** of the same name. After that, `io.to(gameCode).emit(...)` reaches only that game's players.

### Events the server emits

| Event | Triggered by | Payload | Client reaction |
|---|---|---|---|
| `lobby-updated` | join, leave | none | Reload lobby player list |
| `game-started` | start | none | Redirect to `game.html` |
| `room-deleted` | delete | none | Alert and go home |
| `timestamp-submitted` | submit-timestamp | `{ timestamp, framePath }` | Show frame, reveal guess box |
| `guess-submitted` | submit-guess | `{ playerId }` | Log that a player guessed |

---

## 12. Data Model: The Room Object

```js
{
  hostId: "uuid",
  hostToken: "64-char hex secret",
  players: [{ id, name, isHost }],
  movies: [{ title, year }],      // never sent to clients
  guesses: [{ playerId, guess }],
  currentMovieIndex: 0,
  currentSelectorIndex: 0,
  currentSelectorId: "uuid",      // set when the game starts
  selectedTimestamp: 1234,        // set after submit-timestamp
  status: "waiting" | "playing" | "finished"
}
```

### Status lifecycle
`waiting` -> (`/start`) -> `playing` -> (`/next-round` on last movie) -> `finished`

---

## 13. How Everything Connects

```
Host                       Server                          Others
 |-- generate-movies ------>| Gemini -> validate -> create room
 |<-- gameCode, hostToken --|
 |                          |<------- join (gameCode) --------|
 |<------ lobby-updated ----|-------- lobby-updated --------->|
 |-- start (Bearer token) ->|
 |<------ game-started -----|-------- game-started ---------->|
 |                          |
Selector -- submit-timestamp -> Playwright captures frame
 |<--- timestamp-submitted --|--- timestamp-submitted -------->|
 |-- submit-guess --------->|<-------- submit-guess ----------|
 |-- next-round ----------->| rotate selector, next movie
```

Two channels work together:
- **REST** for actions (client asks the server to do something).
- **Socket.IO** for notifications (server tells everyone something changed).

---

## 14. Known Issues and Suggestions

These are things noticed while documenting; none are required for the game to run in the simple case.

| # | Location | Issue | Suggested fix |
|---|---|---|---|
| 1 | `captureMovieFrame` | `console.log(closeButton.count())` is not awaited (logs a Promise), and the commented-out `if` means `click()` waits and fails if no popup appears | Restore `if (await closeButton.count() > 0)` and `await` the log |
| 2 | `submit-timestamp` | `captureMovieFrame` is not in a `try/catch`. If it throws, the request hangs or crashes the handler | Wrap in `try/catch`, return `500` |
| 3 | `submit-timestamp` | Request stays open ~20 seconds while the browser runs | Respond immediately, emit result over the socket |
| 4 | `submit-guess` | `room.guesses` is never cleared, so players cannot guess in round 2 | Reset `room.guesses = []` in `next-round` |
| 5 | `next-round` | No permission check and no socket event, so other players are never told a new round started | Require host/selector and emit e.g. `round-started` |
| 6 | `next-round` | When the game finishes no `game-finished` event is sent | Emit one and include scores |
| 7 | Frame file | One shared `captured-frame.png` for all rooms | Name the file with `gameCode` and round |
| 8 | Scoring | Guesses are stored but never compared to the real movie | Add a reveal step and scoring |
| 9 | Security | `hostToken` is only in client memory; refreshing the page loses it | Store in `sessionStorage` |
| 10 | `captureMovieFrame` | `headless: false` will not work on most servers | Use headless mode when deploying |
| 11 | `/api/generate-movies` | `hostName` is not validated before `hostName.trim()` | Validate it like `playerName` |
| 12 | Rooms | Never cleaned up, so memory grows | Delete finished or old rooms on a timer |
| 13 | Leaving | Players who close the tab are not removed (`disconnect` only logs) | Map `socket.id` to `playerId` and handle disconnects |

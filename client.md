# Frontend Script Documentation (`public/*.js`)

## 1. Overview

This is the **single client-side script** shared by every page of the game. It talks to `server.js` in two ways:

- **REST (`fetch`)**: to perform actions (create room, join, start, submit timestamp, submit guess...).
- **Socket.IO**: to receive live notifications (someone joined, the game started, a frame is ready...).

Because one file is loaded on several pages, almost every block starts with a check such as `if (form) { ... }`. This means the code only attaches listeners to elements that exist on the current page.

> **Assumed pages** (based on the element IDs used): a home page with the create/join forms and lobbies (e.g. `index.html`), and `game.html` for gameplay. The script does not name the files itself, except for the redirect to `/game.html`.

The matching backend is documented in `server.md`.

---

## 2. Section Index

1. [Global state and URL parameters](#3-global-state-and-url-parameters)
2. [Socket.IO listeners](#4-socketio-listeners)
3. [Manual capture form (test tool)](#5-manual-capture-form-test-tool)
4. [Create game form](#6-create-game-form-movie-form)
5. [Join game form](#7-join-game-form)
6. [`loadGameState()`](#8-loadgamestate)
7. [Submit timestamp button](#9-submit-timestamp-button)
8. [Submit guess button](#10-submit-guess-button)
9. [`loadRoomLobby()`](#11-loadroomlobby)
10. [Start game button](#12-start-game-button)
11. [Next round button](#13-next-round-button)
12. [Exit room button](#14-exit-room-button)
13. [Delete room button](#15-delete-room-button)
14. [Copy code button](#16-copy-code-button)
15. [HTML element reference](#17-html-element-reference)
16. [Known issues and suggestions](#18-known-issues-and-suggestions)

---

## 3. Global State and URL Parameters

```js
const socket = io();
let gameCode = null;
let hostId = null;
let currentPlayerId = null;
let hostToken = null;
let currentSelectorId = null;
```

| Variable | Meaning | Set by |
|---|---|---|
| `socket` | Connection to the server (`io()` comes from the Socket.IO client script loaded in the HTML) | on load |
| `gameCode` | The 6-character room code | create form, join form, or URL |
| `hostId` | The host's player ID | create form only |
| `currentPlayerId` | **Who this browser is** | create form, join form, or URL |
| `hostToken` | Host's secret for start and delete | create form only |
| `currentSelectorId` | Player currently picking timestamps | `loadGameState` |

### Reading the URL

```js
const urlParams = new URLSearchParams(window.location.search);
const roomCodeFromUrl = urlParams.get("room");
const playerIdFromUrl = urlParams.get("player");
```

When the game starts, the page changes from the lobby to `game.html?room=ABC123&player=<id>`. Since page navigation wipes JavaScript variables, the room code and player ID are **passed through the URL** and restored here.

### Auto-start on the game page

```js
if (gameCode && document.getElementById("game-round")) {
    socket.emit("join-game-room", gameCode);
    loadGameState();
}
```

If the page has a `#game-round` element (i.e. it is `game.html`), the client re-joins the socket room (a new page means a new socket) and loads the game state.

---

## 4. Socket.IO Listeners

| Event | What the client does |
|---|---|
| `lobby-updated` | Calls `loadRoomLobby(gameCode)` to refresh the player list |
| `game-started` | Redirects to `/game.html?room=...&player=...` |
| `room-deleted` | Alerts the user and returns to `/` |
| `timestamp-submitted` | Shows the captured frame, hides the timestamp picker, shows the guess box |

### `timestamp-submitted` in detail

```js
movieFrame.src = data.framePath;
timestampSection.classList.add("hidden");
guessSection.classList.remove("hidden");
```

All players, including the selector, see the frame. Everyone moves to the guessing stage.

There is also a nested `socket.on("guess-submitted", ...)` that only logs to the console (see [issue 1](#18-known-issues-and-suggestions)).

**Connection:** these listeners are the receiving end of the `io.to(gameCode).emit(...)` calls in `server.js`.

---

## 5. Manual Capture Form (Test Tool)

```js
const form = document.getElementById("capture-form");
```

Reads `#search-query`, `#movie-year`, `#timestamp`, sends them to `POST /api/capture`, then shows `result.imageUrl` in `#screenshot` (with `?t=Date.now()` to bypass browser caching since the file name never changes).

This is a **developer tool** for testing the Playwright automation without starting a game. It is not part of normal gameplay.

---

## 6. Create Game Form (`movie-form`)

Used by the host on the home page.

### Flow

1. Read host name, prompt (`#movie-prompt`), and movie count.
2. Disable the button and show "Generating..." (Gemini can take several seconds).
3. `POST /api/generate-movies`.
4. Store `gameCode`, `hostId`, `hostToken`; set `currentPlayerId = hostId`.
5. `socket.emit("join-game-room", gameCode)` so the host receives lobby events.
6. Call `loadRoomLobby(gameCode)` to display the host lobby.
7. Show "Game created successfully!" in `#movie-results`.
8. `finally`: re-enable the button.

**Connection:** this is the **entry point of the whole game**. The `hostId` / `hostToken` values it stores are what later make the host the only person who can start or delete the room.

---

## 7. Join Game Form

Used by non-host players.

### Flow

1. Read the player name and game code.
2. `POST /api/rooms/:gameCode/join`.
3. On success store `gameCode` and `currentPlayerId` (the new UUID).
4. Join the socket room.
5. Hide the form, show `#join-lobby`, call `loadRoomLobby`.

Errors from the server (room not found, game already started) are shown in `#join-results`.

---

## 8. `loadGameState()`

Runs on `game.html` and fetches `GET /api/rooms/:gameCode`.

It updates the page:

| Part | Behaviour |
|---|---|
| Player list (`#game-player-list`) | Lists names; adds " (Selecting)" next to the current selector |
| Round label (`#game-round`) | "Round X of Y" |
| Timestamp section (`#timestamp-section`) | **Visible only to the selector** |
| Selector message (`#selector-message`) | "You are selecting the timestamp!" or "Waiting for NAME..." |
| Slider (`#timestamp-slider`) | On `input`, converts seconds to `HH:MM:SS` and shows it in `#selected-timestamp` |

This function implements the **role-based UI**: same page, different view depending on whether `currentPlayerId` equals `currentSelectorId`.

> The server also checks this, so even if someone un-hides the section, `submit-timestamp` returns `403`.

---

## 9. Submit Timestamp Button

```js
document.getElementById("submit-timestamp-button")
```

Reads the slider value (seconds), then calls `POST /api/rooms/:gameCode/submit-timestamp` with `{ playerId, timestamp }`.

The server then runs Playwright (takes a while) and broadcasts `timestamp-submitted`. The UI change is driven by that **socket event**, not by this response. The response is only used for error handling.

---

## 10. Submit Guess Button

Reads `#movie-guess`, calls `POST /api/rooms/:gameCode/submit-guess`, shows an alert, and disables the button on success. The server rejects empty guesses and duplicate guesses.

---

## 11. `loadRoomLobby()`

The most reused function: fetches room info and renders the correct lobby.

### Host or guest?

```js
const isHost = currentPlayerId === hostId && hostId !== null;
```

The result decides which element IDs to use:

| UI element | Host ID | Guest ID |
|---|---|---|
| Lobby container | `host-lobby` | `join-lobby` |
| Game code | `lobby-game-code` | `join-lobby-game-code` |
| Status | `lobby-status` | `join-lobby-status` |
| Player list | `player-list` | `join-player-list` |

Host-only extras: round label (`#lobby-round`), selector label (`#lobby-selector`), and the **Start Game** button, which is shown only to the host and **disabled until at least 2 players** have joined.

### Error handling
If the room no longer exists, an alert says it was closed and the user is sent to `/`.

**Connection:** called after creating a room, after joining, after any `lobby-updated` event, and after pressing Start or Next Round.

---

## 12. Start Game Button

Sends `POST /api/rooms/:gameCode/start` with header `Authorization: Bearer <hostToken>`. On success the server emits `game-started`, which redirects everyone (host included) to `game.html`.

---

## 13. Next Round Button

Sends `POST /api/rooms/:gameCode/next-round`, disabling the button and showing "Loading..." while waiting, then calls `loadRoomLobby`.

> See [issue 3](#18-known-issues-and-suggestions): the server does not notify other players and this does not reload the game state.

---

## 14. Exit Room Button

For guests in the lobby. Calls `POST /api/rooms/:gameCode/leave`, clears `currentPlayerId` and `gameCode`, hides the lobby, and shows the join form again. The server then emits `lobby-updated` so others see the player disappear.

---

## 15. Delete Room Button

Host only. Asks for `confirm(...)`, then calls `DELETE /api/rooms/:gameCode` with the bearer token. The server emits `room-deleted` to everyone, and the host is redirected to `/`.

---

## 16. Copy Code Button

Copies `#lobby-game-code` text with `navigator.clipboard.writeText`, changes the button label to "Copied!" for 2 seconds, then restores "Copy Code".

---

## 17. HTML Element Reference

IDs the script expects to exist (any missing one is simply skipped, unless noted).

| Area | IDs |
|---|---|
| Test capture | `capture-form`, `search-query`, `movie-year`, `timestamp`, `screenshot`, `result` |
| Create game | `movie-form`, `host-name`, `movie-prompt`, `movie-count`, `movie-results` |
| Join game | `join-form`, `join-player-name`, `join-game-code`, `join-results` |
| Host lobby | `host-lobby`, `lobby-game-code`, `lobby-status`, `lobby-round`, `lobby-selector`, `player-list`, `start-game-button`, `delete-room-button`, `copy-code-button` |
| Guest lobby | `join-lobby`, `join-lobby-game-code`, `join-lobby-status`, `join-player-list`, `exit-room-button` |
| Game page | `game-round`, `game-player-list`, `timestamp-section`, `selector-message`, `timestamp-slider`, `selected-timestamp`, `submit-timestamp-button`, `movie-frame`, `guess-section`, `movie-guess`, `submit-guess-button`, `next-round-button` |

The CSS class `hidden` must exist to hide/show elements.

---

## 18. Known Issues and Suggestions

| # | Location | Issue | Suggested fix |
|---|---|---|---|
| 1 | `timestamp-submitted` handler | `socket.on("guess-submitted")` is registered **inside** it, adding a new duplicate listener every round | Move it outside the handler |
| 2 | Create form | `loadRoomLobby(gameCode)` runs **before** `if (!response.ok)`, so on failure `gameCode` is `undefined` | Check `response.ok` first |
| 3 | Next round | Server sends no event, so other players never move to the next round; `loadGameState()` is also not called | Add a `round-started` socket event and call `loadGameState()` |
| 4 | Next round | Guess button stays disabled and the old frame stays after a new round | Reset UI on new round |
| 5 | Host refresh | `hostId` and `hostToken` live only in memory, so refreshing loses host powers. On `game.html` the host also has no token | Store both in `sessionStorage` |
| 6 | `isHost` | Only true when `hostId` exists in memory, so a host on `game.html` is treated as a guest | Use `isHost` from the server response |
| 7 | Slider | The slider max is not tied to the movie's length, and the initial `#selected-timestamp` text is not set | Set max and initial label |
| 8 | Submit timestamp | No loading indicator during the ~20-second capture; the button can be clicked repeatedly | Disable button until `timestamp-submitted` arrives |
| 9 | Join form | `gameCode` is not uppercased client-side (server does it, but the socket room uses the original case) | `.toUpperCase()` before using |
| 10 | Exit button | After leaving, the socket stays in the old room | Emit a `leave-game-room` event |
| 11 | Dialogs | Heavy use of `alert()` | Replace with inline messages |
| 12 | Game end | Nothing handles the `finished` status or shows results/scores | Add a results screen |

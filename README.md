# Kulami

Two-player Kulami over a local network. Node + WebSockets, no build step.

## Run

    npm install
    npm run dev

`npm run dev` runs the full offline test suite first, then starts the
server and opens it in your browser — nothing to point at anything, no
deploy step. Open the printed LAN address on both phones. One player hosts
and reads out the 4-letter room code; the other joins.

Skip the pre-flight tests (fast iteration once you trust your branch):

    npm run dev:fast

Server only, no browser (e.g. testing from another device on the LAN):

    node dev.js --no-open

## Scripts

| command              | what it does                                          |
|-----------------------|--------------------------------------------------------|
| `npm run dev`         | run tests, then serve the client + game server, open browser |
| `npm run dev:fast`    | same, skipping the test suite                          |
| `npm start`           | serve the client and run the game server (no tests, no browser) |
| `npm test`            | rules stress test + full networked game test + custom-board test |
| `npm run layouts`     | regenerate `layouts.json` (rectangular boards, not usually needed) |
| `npm run layouts:nonrect` | regenerate `layouts-nonrect.json` (irregular boards)     |
| `npm run sync`        | copy the shared modules into `client/` after editing them at the repo root |

## Layout

    game.js             pure rules + scoring. no I/O. shared by client and server.
    layout-validate.js  validates a custom board against the fixed 17-panel set.
                         shared by the editor (live feedback) and the server (trust boundary).
    rooms.js             room lifecycle and move authority. transport-agnostic.
    server.js            static file serving + WebSocket wiring. the only Node-specific file.
    dev.js               one-command offline dev loop: test suite, then server + browser.
    layouts.json         250 pre-generated rectangular board arrangements
    layouts-nonrect.json 250 pre-generated non-rectangular (irregular) board arrangements
    generate.js           one-off tool that produced layouts.json
    generate_nonrect.js   one-off tool that produced layouts-nonrect.json
    selfplay.js           plays 5000 random games, asserts no rule is ever violated
    nettest.js             drives two real WebSocket clients through a full game
    opttest.js              checks host table settings are honoured
    customboard.test.js     checks a custom board is dealt correctly, and a broken one is rejected
    client/                index.html, main.js, editor.js, style.css

## Board types

Three ways to pick a board, toggled before hosting/starting (the host's
choice governs in networked play):

- **Rectangle** — one of the 250 preloaded rectangular boards (`layouts.json`).
- **Irregular** — one of the 250 preloaded non-rectangular boards
  (`layouts-nonrect.json`), matching the rulebook's "irregular game field"
  option: gaps and a non-rectangular outer silhouette, still the standard
  17-panel set, still fully legal.
- **Custom** — build your own before the game starts, in a drag-and-drop
  editor (`client/editor.js`). Drag any of the 17 standard panels onto a
  blank grid; tap a placed panel to rotate it. Non-rectangular arrangements
  are explicitly allowed here too. The board only becomes selectable once
  all 17 panels are placed legally (no overlaps, in bounds) — validated
  live in the browser and re-validated server-side before a networked room
  deals it, so a tampered or buggy client can't hand the other player a
  broken board.

Custom boards aren't saved between sessions yet — build one, it lasts for
that game/rematch cycle.

## Rules levels

- **Basic** — panels only. A panel scores its area for whoever holds a majority
  of its holes. Ties score for nobody.
- **Level 1** — adds the largest orthogonally-connected single-colour area.
  Diagonals do not connect. The leader scores the difference.
- **Level 2** — adds straight chains of 5+ same-colour marbles.

In-game, Level 1/2 add a highlight bar above the board: four toggles (red
area / black area / red chains / black chains), each independent, so you
can see either side's qualifying groups without the board getting
cluttered by both at once. This is deliberately per-colour rather than
"show the winner" — the score swing is the *difference* between the two,
so both numbers matter while the game is still in progress.

## Notes

Two subtleties that look contradictory but aren't:

- Move legality is a pure row/column index match, because a row continues
  across holes and gaps in the field.
- Chains require contiguity, because a chain is an unbroken line of marbles.

The server re-validates every move with the same `game.js` the client uses,
so a tampered client cannot make an illegal move. The same applies to
custom boards: the server re-validates the full layout with
`layout-validate.js` before dealing it into a room.


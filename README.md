# Kulami

Two-player Kulami over a local network. Node + WebSockets, no build step.

## Run

    npm install
    npm start

Open the printed LAN address on both phones. One player hosts and reads out
the 4-letter room code; the other joins.

## Scripts

| command          | what it does                                  |
|------------------|-----------------------------------------------|
| `npm start`      | serve the client and run the game server      |
| `npm test`       | rules stress test + full networked game test  |
| `npm run layouts`| regenerate `layouts.json` (not usually needed) |

## Layout

    game.js        pure rules + scoring. no I/O. shared by client and server.
    rooms.js       room lifecycle and move authority. transport-agnostic.
    server.js      static file serving + WebSocket wiring. the only Node-specific file.
    layouts.json   250 pre-generated board arrangements
    generate.js    one-off tool that produced layouts.json
    selfplay.js    plays 5000 random games, asserts no rule is ever violated
    nettest.js     drives two real WebSocket clients through a full game
    opttest.js     checks host table settings are honoured
    client/        index.html, main.js, style.css

## Rules levels

- **Basic** — panels only. A panel scores its area for whoever holds a majority
  of its holes. Ties score for nobody.
- **Level 1** — adds the largest orthogonally-connected single-colour area.
  Diagonals do not connect. The leader scores the difference.
- **Level 2** — adds straight chains of 5+ same-colour marbles.

## Notes

Two subtleties that look contradictory but aren't:

- Move legality is a pure row/column index match, because a row continues
  across holes and gaps in the field.
- Chains require contiguity, because a chain is an unbroken line of marbles.

The server re-validates every move with the same `game.js` the client uses,
so a tampered client cannot make an illegal move.

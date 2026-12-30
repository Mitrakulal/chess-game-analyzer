# Chess Game Analyzer

Unlimited Chess.com-style **Game Review** in your browser — no login, no
password, and no one-review-per-day limit.

**▶ Live: https://chessreview567.vercel.app**

Enter a Chess.com username and pick a recent game, paste a Chess.com game
link, or paste any PGN. Stockfish analyzes every position on your own device
and grades each move the way Chess.com does: Brilliant, Great, Best,
Excellent, Good, Book, Inaccuracy, Mistake, Miss and Blunder — with accuracy
scores for both players, an evaluation bar and graph, best-move arrows and
coach-style commentary.

## How to use

1. **Username** — type a Chess.com username (prefilled with the last one you
   used) and click **Get games**. Your recent finished games are listed;
   click one to review it. The board orients to your colour automatically.
2. **Game link** — paste a link like
   `https://www.chess.com/game/live/123456789`.
3. **Paste PGN** — paste a PGN from anywhere (clock comments and variations
   are handled).

Then step through the moves with the controls or arrow keys. Click any move
in the list, any row in the classification summary, or anywhere on the eval
graph to jump around. **Flip** switches sides, **Best** toggles the
best-move arrow, and ▶ autoplays the game.

Finished reviews are saved in your browser (localStorage) so you can reopen
them instantly from **Saved reviews** — nothing is uploaded anywhere.

## How it works

- **Games** come from Chess.com's public Published-Data API
  (`api.chess.com/pub/player/{username}/games/...`) with plain GET requests.
  Only public games are visible, so no account or password is ever needed.
- **Analysis** runs [Stockfish](https://stockfishchess.org) (16, single-
  threaded WebAssembly build; falls back to Stockfish 10) inside a Web
  Worker, so the page never freezes. Single-threaded means it works on
  plain static hosting without COOP/COEP headers. Depth is selectable:
  Fast / Normal / Deep.
- **Move grades** are based on win-percentage loss (the Lichess win% model):
  how much winning chance a move gave away compared with the engine's best
  move. Brilliant = best move with a sound sacrifice, Great = best move with
  a big gap to the second-best move (MultiPV), Miss = a winning position
  thrown away, Book = early opening moves within tolerance.
- **Accuracy** uses the standard win%-loss accuracy curve averaged over each
  player's moves.

> **Note:** Chess.com's exact Game Review accuracy formula and coach
> commentary are proprietary. The numbers here are a close approximation
> from the same engine evaluations, not an identical copy — expect small
> differences from Chess.com's own review.

## Run locally

No build step. Serve the folder with any static server, e.g.:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

(Opening `index.html` directly as a file mostly works too, but a local
server is recommended so the engine worker and API calls behave exactly as
they do when hosted.)

## Hosting

The site is plain static files (`index.html`, `styles.css`, `app.js`) and is
hosted free on **Vercel** at https://chessreview567.vercel.app — every push
to `main` redeploys automatically. Libraries (chess.js, Stockfish, piece
SVGs) load from public CDNs with CORS enabled.

## Credits & licences

- [Stockfish](https://github.com/official-stockfish/Stockfish) — GPLv3,
  loaded from CDN, not bundled.
- [chess.js](https://github.com/jhlywa/chess.js) — BSD-2-Clause, loaded
  from CDN.
- Piece artwork: Colin M.L. Burnett's chess pieces (via the Lichess
  repository), GFDL/BSD-licensed, loaded from CDN.
- Game data: Chess.com public API. This project is **not affiliated with
  Chess.com**; the interface is an original implementation inspired by its
  Game Review layout.

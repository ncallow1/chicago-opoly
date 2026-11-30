# Chicago-opoly — module contract

A Chicago-themed property-trading board game with the same mechanics and rules as
the classic game (40 spaces, colour sets, houses/hotels, transit lines, utilities,
two card decks, jail, auctions, mortgages, trades, bankruptcy). It must NOT use the
Monopoly name, logo, mascot or artwork — original look only.

Target: desktop PC browser (1280×720 up to 2560×1440; must still not break at 1024 wide).
Runs as a hosted static page (claude.ai artifact) from these files:

```
index.html          (UI agent)   loads: css/style.css, js/data.js, js/engine.js, js/ai.js, js/ui.js, js/net.js, js/app.js — in that order, plain <script> tags (no modules), all at end of <body>
css/style.css       (UI agent)
js/data.js          (done)       CHI.DATA — board, rents, cards, tokens. READ IT.
js/engine.js        (engine agent) CHI.Engine — pure rules
js/ai.js            (AI agent)   CHI.AI — computer players
js/ui.js            (UI agent)   CHI.UI — all rendering + input
js/net.js           (net agent)  CHI.Net — online multiplayer transport
js/app.js           (net agent)  controller wiring everything; boots on load
tests/*.js          node tests (each agent may add its own)
```

Every file: `(function(root){ 'use strict'; var CHI = root.CHI = root.CHI || {}; ... CHI.X = {...}; if (typeof module!=='undefined'&&module.exports) module.exports = CHI.X; })(typeof window!=='undefined'?window:globalThis);`
Node tests load with `require('../js/data.js'); require('../js/engine.js'); ...` (globalThis.CHI is shared).
No external network requests except Google Fonts CSS (fonts.googleapis.com / fonts.gstatic.com). No CDNs needed.
Page sandbox: alert/confirm/prompt are blocked — build dialogs in the page. localStorage may throw — wrap in try/catch.

## HOUSE RULES (added after kickoff — all OFF by default = pure classic)
`createGame({ players, seed?, startCash?, rules?: { freeParking: bool, roundLimit: int (0 = none), timeLimitMin: int (0 = none), endsAt: epoch-ms | null } })`
→ `state.options = { startCash, freeParking, roundLimit, timeLimitMin, endsAt }`, plus new top-level fields `state.pot = 0` and `state.round = 1`.
- **Free Parking jackpot** (`freeParking`): money paid TO THE BANK for taxes (Cook County Tax, Parking Ticket), negative-money cards, repairs cards and the $50 jail fine goes into `state.pot` instead of vanishing (also when it was paid via the debt phase). Property purchases, building purchases, unmortgage costs, the 10% trade fee and bankruptcy-to-bank assets do NOT go to the pot. Landing on Free Parking (any move, incl. cards) collects the whole pot: event `{type:'pay', from:null, to:pid, amount, pot:true}`, log "Maya hit the Free Parking jackpot: $350!". With the rule off, `pot` stays 0.
- **Round limit** (`roundLimit` N): `state.round` starts at 1 and increments each time the turn passes from the last seat back around (turn index wraps). When an `endTurn` would begin round N+1, the game ends immediately: phase 'gameOver', winner = highest net worth (ties → most cash), log "Round limit reached." Track `state.round` even when no limit is set.
- **Time limit** (`timeLimitMin`): the APP sets `rules.endsAt = Date.now() + min*60000` when the game starts (engine stays pure; it just stores it). After any successfully applied `endTurn`, app.js (local/host only) checks `Date.now() >= options.endsAt` and if so applies `{type:'endGame', reason:'time'}` for the current player. `endGame` accepts optional `reason: 'time'|'manual'|'rounds'` used in the log line.
- UI: local setup and the host lobby get a "House rules" section (Free Parking jackpot toggle; Round limit: off/20/30/50; Time limit: off/30/60/90 min). In game: show the pot amount on the Free Parking corner and in the sidebar when the rule is on; show "Round 12 / 30" and/or a countdown "41:20 left" in the sidebar header when limits are set. Lobby must show the host's chosen rules to guests.
- `CHI.UI.init` handlers: `onStartLocal({ players, rules })`, `onLobbyCmd({type:'rules', rules})` (host changes rules in lobby; included in lobby data so guests see it), `CHI.UI.showLobby({..., rules, isHost})`.
- Net codec must carry `pot`, `round` and `options`.

## LATE ADDITIONS (user decisions, 21:59)
- **Title is now "Chicago-opoly"** (CHI.DATA.TITLE). Never hard-code a title anywhere else; never write "Monopoly".
- **Idle auto-play (online only, 60 s):** in host (room) mode and server (Vercel) mode, when `Engine.whoMustAct(state)` is a HUMAN seat and no action has been applied for 60 s, the authority (host app / server) applies ONE action for that seat chosen by `CHI.AI.decideIdle(state, pid)` (falls back to the never-stall list), logs nothing extra beyond the engine's log, and the 60 s clock restarts after every applied action. Local mode never auto-plays. Clients get `ctx.autoPlayAt` (epoch ms or null) so the UI can show "Auto-play in 12 s" to the waiting player (and a subtle note to others) once ≤ 20 s remain.
- `CHI.AI.decideIdle(state, pid)` (AI agent): conservative stand-in policy — never proposes trades, always rejects incoming trades, passes in auctions unless the lot completes a set for that player and is ≤ price, buys only if cash stays ≥ reserve, otherwise same as decide(); must always return a legal action when pid must act.
- **Sound (UI agent):** synthesized WebAudio effects (dice rattle, token hop tick, cash in/out, card flip, jail door clank, build hammer, auction gavel, game-over fanfare), one mute toggle in the sidebar + menu (persist 'wct.mute' in localStorage, try/catch), AudioContext created/resumed only from a user gesture, never throws if audio is unavailable, respects reduced-motion? (no — sound is independent), volume modest.
- Computer players: one difficulty level only.

## Ids
- Player ids: strings `"p1".."p6"` assigned by `createGame` in seat order.
- Spaces/properties are referenced by board index 0..39 (`CHI.DATA.SPACES[i]`). Ownable indices: `CHI.DATA.OWNABLE`.

## Game state (plain JSON, structured-clone safe)

```js
state = {
  v: 1,
  seq: 0,                 // increments on every successfully applied action
  rng: 123456789,         // uint32 seed for internal PRNG (mulberry32). Host-only; may be absent in remote views.
  players: [{
    id: 'p1', name: 'Noah', color: '#e4002b', token: 'hotdog', isBot: false,
    cash: 1500, pos: 0,
    inJail: false, jailTurns: 0,        // jailTurns = failed doubles attempts this jail stay (0..2)
    jailCards: [],                      // e.g. ['chance'] or ['chest','chance'] — deck each card came from
    bankrupt: false
  }],
  props: { '1': { owner: null, houses: 0, mortgaged: false }, ... },   // one entry per OWNABLE index (string keys). houses 0..4, 5 = hotel
  bank: { houses: 32, hotels: 12 },
  turn: 0,                // index into players of the player whose turn it is (never a bankrupt player unless gameOver)
  phase: 'preRoll',       // 'preRoll' | 'buy' | 'auction' | 'debt' | 'postRoll' | 'gameOver'
  dice: null,             // [a,b] of the most recent roll, or null
  doublesCount: 0,        // consecutive doubles this turn
  canRollAgain: false,    // in postRoll: true => must roll again (doubles), endTurn not allowed
  pending: null,          // phase 'buy': { idx }
  auction: null,          // phase 'auction': { idx, high: 0, highBidder: null, bidders: ['p1','p2',...], cur: 0 }  (bidders still in, cur = index into bidders of who is to act)
  debt: null,             // phase 'debt': { pid, amount, creditor: 'p2' | null (bank) | 'many', creditors: [{pid, amount}] (when 'many'), reason: 'text', resume: {...engine-private} }
  trade: null,            // pending offer: { id, from, to, give: {cash, props:[idx], jailCards: 0}, get: {cash, props:[idx], jailCards: 0} }
                          //   give = what `from` hands over, get = what `from` receives from `to`
  decks: { chance: { order: ['w3','w9',...], i: 0 }, chest: { order: [...], i: 0 } },   // host-only; may be absent in remote views
  lastCard: null,         // { deck: 'chance'|'chest', id: 'w5', pid, seq }   (text lives in CHI.DATA.CARDS)
  events: [],             // events produced by THE LAST applied action only (UI animates these). See below.
  log: [],                // [{ seq, text }] newest last, engine keeps at most 80
  winner: null,           // pid when phase === 'gameOver'
  options: { startCash: 1500 }
}
```

Events (`state.events`, replaced on every applyAction):
- `{ type: 'dice', pid, d: [a,b] }`
- `{ type: 'move', pid, from, to, path: 'forward'|'back'|'jump' }` ('jump' = teleport to jail)
- `{ type: 'card', pid, deck, id }`
- `{ type: 'pay', from: pid|null, to: pid|null, amount }`   (null = bank)
- `{ type: 'buy', pid, idx, price }`
- `{ type: 'build', pid, idx, houses }` / `{ type: 'sell', pid, idx, houses }`
- `{ type: 'mortgage', pid, idx, on: true|false }`
- `{ type: 'jail', pid, in: true|false }`
- `{ type: 'passGo', pid }`
- `{ type: 'auctionEnd', idx, winner: pid|null, price }`
- `{ type: 'trade', from, to, result: 'proposed'|'accepted'|'rejected'|'cancelled' }`
- `{ type: 'bankrupt', pid, creditor }`
- `{ type: 'gameOver', winner }`

## Actions (`{ type, ...params }`)

| type | who / when | params |
|---|---|---|
| `roll` | current player; phase preRoll, or postRoll with canRollAgain | — |
| `buy` | current player; phase buy; cash ≥ price | — |
| `auction` | current player; phase buy (declines to buy → auction starts) | — |
| `bid` | auction.bidders[auction.cur]; amount > high, ≤ own cash, integer | `amount` |
| `pass` | auction.bidders[auction.cur]; drops out of auction | — |
| `endTurn` | current player; phase postRoll, canRollAgain false, no pending trade | — |
| `payJail` | current player, inJail, phase preRoll, cash ≥ 50 | — |
| `useJailCard` | current player, inJail, phase preRoll, has a card | — |
| `build` | owner; phases preRoll/postRoll/buy (and NOT during debt); rules below | `idx` |
| `sell` | owner; any phase except auction/gameOver (incl. debt) | `idx` (sells one house, or hotel→4 houses) |
| `mortgage` | owner; any phase except auction/gameOver | `idx` |
| `unmortgage` | owner; phases preRoll/postRoll/buy | `idx` |
| `proposeTrade` | current player; phase preRoll or postRoll; no trade pending | `to, give, get` |
| `respondTrade` | trade.to | `accept: bool` |
| `cancelTrade` | trade.from | — |
| `payDebt` | debt.pid; cash ≥ debt.amount | — |
| `bankrupt` | debt.pid; phase debt | — |
| `endGame` | anyone (app restricts to host/local); ends game, richest net worth wins | — |

## CHI.Engine (pure — never mutates its input)

```js
CHI.Engine.createGame({ players: [{name, color, token, isBot}], seed?: uint32, startCash?: 1500 }) -> state
CHI.Engine.applyAction(state, pid, action) -> { ok: true, state: newState } | { ok: false, error: 'human readable' }
CHI.Engine.legal(state, pid) -> array of legal action type strings for pid right now (e.g. ['roll','proposeTrade','build','mortgage'])
                               ('build','sell','mortgage','unmortgage' listed only if at least one idx qualifies)
CHI.Engine.whoMustAct(state) -> pid whose decision the game waits on (trade.to if trade pending; auction bidder; debtor; else current player) or null if gameOver
CHI.Engine.currentPlayer(state) -> player object
CHI.Engine.player(state, pid) -> player object
CHI.Engine.rentFor(state, idx, diceTotal?) -> number   (what a non-owner landing would pay right now; 0 if unowned/mortgaged)
CHI.Engine.ownsGroup(state, pid, group) -> bool
CHI.Engine.canBuild(state, pid, idx) / canSell / canMortgage / canUnmortgage -> { ok: bool, reason?: string }
CHI.Engine.buildCost(idx), CHI.Engine.mortgageValue(idx), CHI.Engine.unmortgageCost(idx)
CHI.Engine.netWorth(state, pid) -> cash + property prices (half if mortgaged) + building costs
CHI.Engine.liquidValue(state, pid) -> cash + what could be raised by selling all buildings and mortgaging everything
CHI.Engine.propsOf(state, pid) -> [idx...] sorted by board index
CHI.Engine.validateTrade(state, offer) -> { ok, reason? }
```

## Rules the engine must implement (classic rules)
- Start $1500 each. Pass or land on GO: +$200 (moving by card "advance" also collects when passing GO; "go back" and going to jail never do).
- Roll 2d6. Doubles → roll again after resolving. Third consecutive double → go straight to jail (no move), turn ends.
- Land on unowned street/transit/utility → phase 'buy': buy at price, or decline → auction among ALL non-bankrupt players (including the decliner), starting at $0, bidding rotates starting with the player after the current player; `pass` drops a bidder out; when only one bidder remains AND there is a high bid → they win at that price; if everyone passes with no bid → stays unowned. If one bidder remains with no bid at all, they may still bid or pass.
- Rent: street base rent; DOUBLE base rent if owner owns the whole colour set and that lot has no houses (even if another lot in the set is mortgaged); houses/hotel per rent table. Transit: 25/50/100/200 by count owned. Utility: 4× dice if 1 owned, 10× if both. Mortgaged property collects nothing. Owner in jail still collects.
- Card "nearest transit line": pay twice the normal transit rent if owned (if unowned, may buy/auction). "Nearest utility": if owned, ROLL NEW DICE and pay 10× (record a dice event).
- Taxes: Cook County Tax $200, Parking Ticket $100 → paid to bank. Free Parking does nothing.
- Go To Jail space / card / 3 doubles → jail, doubles chain ends, turn moves to postRoll with canRollAgain=false.
- In jail at start of turn (preRoll): may payJail ($50) or useJailCard then roll normally; or roll: doubles → leave and move by that roll, NO extra roll; not doubles → stay (jailTurns++); on the 3rd failed attempt must pay $50 (raise via debt phase if needed) then move by that roll. Players in jail can still collect rent, build, trade.
- Building: must own whole colour set, none of the set mortgaged, build evenly (a lot can't exceed the set's minimum +1), hotel requires 4 houses on every lot in the set; house supply 32, hotels 12 (building a hotel returns 4 houses to bank). Selling: half the build cost, evenly (a lot can't go below the set's maximum −1). Selling a hotel converts back to 4 houses if the bank has 4 houses available; if not, the hotel is sold off entirely together with houses to the level the bank can support (credit half cost for every building removed) — keep the "even" rule satisfied by selling down the other lots of the set as needed in that case, or simply refuse with a reason; document what you chose.
- Mortgage: only if no buildings on ANY lot in its colour set; receive price/2. Unmortgage: pay mortgage value + 10% (Math.ceil to whole dollars... use Math.round(mv*1.1)).
- Card effects as described in CHI.DATA.CARDS. Decks shuffled at start; drawn sequentially; reshuffle when exhausted; a held Get Out of Jail Free card is removed from its deck until used (then it goes back to the bottom of that deck's order).
- Paying: whenever a player owes more cash than they have, phase → 'debt' with the amount and creditor. The debtor may sell buildings and mortgage, then `payDebt`, or declare `bankrupt`. "Pay each player $X" with insufficient cash → debt with creditor 'many'. After payDebt the game continues exactly where it left off (e.g. postRoll, or moving out of jail).
- Bankruptcy to a player: all buildings are sold back to the bank at half price (proceeds go to the creditor), then cash, properties (mortgaged ones stay mortgaged) and jail cards go to the creditor. Bankruptcy to the bank or 'many': buildings removed, properties return to the bank unowned & unmortgaged, cash to bank, jail cards back to their decks. Bankrupt players are skipped. When one non-bankrupt player remains → phase 'gameOver', winner set.
- Trades: only current player proposes, during preRoll/postRoll, to any non-bankrupt player. Properties traded must have no buildings in their entire colour set. Each side must own what it offers and have the cash it offers. Jail cards may be traded. Accepting transfers everything; for each mortgaged property received the receiver immediately pays the bank 10% of its mortgage value (if they can't afford it, reject the accept with an error). While a trade is pending, only respondTrade/cancelTrade are legal (plus nothing else for anyone).
- Log: human-readable sentences using player names and property names, e.g. "Noah paid $26 rent to Maya for Navy Pier."

## CHI.AI
```js
CHI.AI.decide(state, pid) -> action | null    // must return a LEGAL action whenever Engine.whoMustAct(state) === pid; may also return null when nothing to do
CHI.AI.reviewTrade(state, offer, pid) -> bool // helper used by decide for respondTrade
```
Personality: sensible, not suicidal — keeps a cash reserve, completes colour sets, builds to 3 houses fast, bids up to roughly price (more for set-completing lots), leaves jail early in early game and stays late game, only accepts trades that are good for it and never hands a human a set-completing lot cheaply. Optionally proposes a fair trade rarely (≤ once per 8 own turns) when it would complete a set for itself. Must never loop: if it proposes and is rejected, don't re-propose the same deal.

## CHI.UI (all DOM; nothing else touches the DOM)
```js
CHI.UI.init(handlers)
  handlers = {
    onAction(pid, action),                    // user clicked something game-related; pid = which seat is acting
    onStartLocal({ players: [{name,color,token,isBot}] }),
    onHostOnline(profile),                    // profile = {name,color,token}
    onJoinOnline(code, profile),
    onLobbyCmd(cmd),                          // host only: {type:'addBot'} | {type:'removeSeat', seat} | {type:'start'}
    onLeave(),                                // back to main menu (leave online game / abandon local)
    onResume(),                               // resume saved local game
    onSay(text)                               // online quick chat line (≤ 80 chars)
  }
CHI.UI.showMenu({ canResume: bool, online: 'available'|'unavailable'|'checking', openGames: [{code, hostName, seats, max}] })
CHI.UI.setOpenGames(openGames)
CHI.UI.setOnlineStatus('available'|'unavailable'|'checking')
CHI.UI.showLobby({ code, isHost, seats: [{seat, name, color, token, bot, you, connected}], canStart, note })
CHI.UI.render(state, ctx)
  ctx = {
    mode: 'local' | 'host' | 'guest',
    controllable: ['p1', ...],     // seats THIS screen may act for (local: all human seats; online: your seat)
    code: 'ABCD' | null,
    connection: 'ok' | 'reconnecting' | 'lost',
    hostGone: bool,
    chat: [{pid, text, at}],       // recent quick-chat lines
    canEndGame: bool               // host/local only
  }
CHI.UI.toast(text, kind?)          // kind: 'info' | 'error' | 'good'
CHI.UI.busy(bool)                  // guest waiting for host ack — disable action buttons
```
UI rules: The UI decides which pid acts: the pid from `Engine.whoMustAct(state)` if it is in ctx.controllable; for manage actions (build/sell/mortgage/unmortgage) the owner of the clicked property if controllable; for proposeTrade the current player if controllable. Never call Engine.applyAction itself. It may call any read-only Engine helper (legal, canBuild, rentFor, netWorth …). It animates token moves from `state.events` (step through each space ~90 ms, jumps instant), shows dice, card reveal, auction panel, trade builder/reviewer, debt panel, property detail cards, manage-property panel, game-over screen. Keyboard: Space/Enter = roll or end turn, B = buy, A = auction, M = manage, T = trade, Esc = close dialog. In local mode with several humans, label clearly whose decision it is ("Maya — your bid").

## CHI.Net (transport only; no game rules)
Built on the artifact `room` capability (see NET_NOTES in net agent prompt). Exposes:
```js
CHI.Net.available() -> Promise<bool>
CHI.Net.watchOpenGames(cb(openGames)) -> unsubscribe
CHI.Net.host(profile, code?) -> Promise<HostSession>
CHI.Net.join(code, profile) -> Promise<GuestSession>
CHI.Net.encodeState(state) -> compact JSON-able value (fits presence budget) ; CHI.Net.decodeState(x) -> state (without rng/decks, log trimmed)
```
App.js owns the session logic (seats, applying actions on host, bots, saving, resume).

# Windy City Tycoon

A Chicago-themed property-trading board game for the PC browser. It plays by the classic rules: buy neighborhoods, complete colour sets, build houses and hotels, ride the transit lines, and bankrupt your friends. You can play at one computer (pass-and-play, with or without computer players) or online with friends on their own PCs.

> Fan-made game, not affiliated with or endorsed by Hasbro. "Monopoly" is a Hasbro trademark. This game uses the public game mechanics with its own names, art and branding.

---

## Quick start

| Mode | How |
|---|---|
| **Local game** | Menu → **New local game** → set 2–6 seats (human or computer), pick tokens → **Start** |
| **Host online** | Menu → **Host online game** → share the 4–5 letter room code → add computer players if you like → **Start** |
| **Join online** | Menu → **Join online game** → pick the game from the open-games list, or type the code |
| **Resume** | Local games autosave after every move. Menu → **Resume saved game** |

### Keyboard (PC)

| Key | Action |
|---|---|
| `Space` / `Enter` | Roll dice, or end turn |
| `B` | Buy the property you landed on |
| `A` | Send it to auction |
| `M` | Manage properties (build, sell, mortgage) |
| `T` | Propose a trade |
| `Esc` | Close dialog |

Click any space on the board to see its card with rents and status.

---

## Rules

These are the classic rules. Nothing is changed unless a house rule is turned on.

**Setup.** Each player starts with $1,500 on GO. The turn order is the seat order.

**Your turn.** Roll two dice and move. If you roll doubles, take your action and roll again. Three doubles in a row sends you straight to Jail.

**GO.** Collect $200 every time you pass or land on GO, including when a card moves you forward past it.

**Unowned property.** If you land on one, you can buy it at the listed price. If you decline, it goes to auction. Every player can bid, including you, and the bidding starts at $0. Passing drops you out of the auction. The last bidder left wins at their bid. If nobody bids, the property stays with the bank.

**Rent.**
- **Streets** charge the rent on their card. If one owner holds the whole colour set, unimproved lots in it charge double. Houses and hotels raise the rent a lot.
- **Transit lines** charge $25, $50, $100 or $200, depending on how many of the four the owner holds.
- **Utilities** charge 4× the dice roll if the owner has one, and 10× if they have both.
- Mortgaged properties charge no rent. Owners still collect rent while they're in Jail.

**Building.**
- You can only build on a colour set you own completely, and only when no lot in the set is mortgaged.
- Build evenly: no lot can be more than one house ahead of the others in its set.
- A hotel needs 4 houses on every lot in the set. When you build it, the 4 houses go back to the bank.
- The bank has only 32 houses and 12 hotels. When they run out, nobody can build until some come back.
- Buildings sell back to the bank at half price, and you have to sell evenly too.

**Mortgages.**
- Mortgaging a property pays you half its price. You can't mortgage a lot while any lot in its set has buildings.
- Lifting a mortgage costs the mortgage amount plus 10%.

**Jail.**
- You go to Jail by landing on Go To Jail, drawing a Go To Jail card, or rolling three doubles in a row.
- To get out, pay $50 before you roll, use a Get Out of Jail Free card, or roll doubles. If you roll doubles, you move by that roll but don't roll again.
- If you fail to roll doubles three times, you pay $50 and move by your last roll.
- Landing on the Jail space by a normal move just means you're visiting.

**Cards.**
- Landing on **Windy City** or **Neighborhood** draws a card from that deck.
- Get Out of Jail Free cards can be kept, traded, or used. Once used, a card goes back to the bottom of its deck.

**Taxes.** Cook County Tax costs $200 and the Parking Ticket costs $100. Both go to the bank. Free Parking does nothing.

**Trading.**
- On your turn, you can offer any mix of properties, cash and Get Out of Jail Free cards to another player.
- Properties can only be traded once their whole colour set has no buildings.
- If you receive a mortgaged property, you pay the bank 10% of its mortgage value right away.

**Debt and bankruptcy.**
- If you owe more than you have in cash, sell buildings and mortgage properties to raise the money.
- If you still can't pay, you're bankrupt.
  - If you owe another player, they get your cash, your properties (mortgaged ones stay mortgaged) and your jail cards. Your buildings are sold to the bank first, and the money goes to that player.
  - If you owe the bank, everything you own goes back to the bank.

**Winning.** The last player who isn't bankrupt wins. The host (or anyone in a local game) can end the game early, and then the player with the highest net worth wins.

---

## House rules (optional)

Turn these on in local setup, or in the lobby if you're hosting online. They're all off by default, so the game plays by the classic rules unless you change them. Guests in an online lobby can see the host's choices.

| Rule | Effect |
|---|---|
| **Free Parking jackpot** | Taxes, card fines, repair bills and $50 jail fines go into a pot in the middle of the board instead of to the bank. Landing on Free Parking takes the whole pot. Property, house and mortgage payments never go into the pot. |
| **Round limit** (20 / 30 / 50) | The game ends when the last round is finished. Highest net worth wins, and ties go to whoever has more cash. |
| **Time limit** (30 / 60 / 90 min) | Once time runs out, the game ends at the next end of turn. Highest net worth wins. A countdown shows in the sidebar. |

Net worth = cash + property prices (half for mortgaged ones) + what was paid for buildings.

---

## The board

| # | Space | Group | Price | Base rent |
|---|---|---|---|---|
| 0 | GO | — | — | collect $200 |
| 1 | Little Village | South Side (brown) | $60 | $2 |
| 2 | Neighborhood card | — | — | — |
| 3 | Pilsen | South Side (brown) | $60 | $4 |
| 4 | Cook County Tax | — | — | pay $200 |
| 5 | Union Station | Transit | $200 | $25+ |
| 6 | Humboldt Park | Northwest Side (light blue) | $100 | $6 |
| 7 | Windy City card | — | — | — |
| 8 | Logan Square | Northwest Side (light blue) | $100 | $6 |
| 9 | Wicker Park | Northwest Side (light blue) | $120 | $8 |
| 10 | Jail / Just Visiting | — | — | — |
| 11 | Andersonville | North Shore (pink) | $140 | $10 |
| 12 | City Electric | Utility | $150 | 4× / 10× dice |
| 13 | Ravenswood | North Shore (pink) | $140 | $10 |
| 14 | Hyde Park | North Shore (pink) | $160 | $12 |
| 15 | Red Line | Transit | $200 | $25+ |
| 16 | Bucktown | North Side (orange) | $180 | $14 |
| 17 | Neighborhood card | — | — | — |
| 18 | Lakeview | North Side (orange) | $180 | $14 |
| 19 | Wrigleyville | North Side (orange) | $200 | $16 |
| 20 | Free Parking | — | — | — |
| 21 | Old Town | Near North (red) | $220 | $18 |
| 22 | Windy City card | — | — | — |
| 23 | West Loop | Near North (red) | $220 | $18 |
| 24 | River North | Near North (red) | $240 | $20 |
| 25 | Blue Line | Transit | $200 | $25+ |
| 26 | Fulton Market | Lakefront (yellow) | $260 | $22 |
| 27 | Lincoln Park | Lakefront (yellow) | $260 | $22 |
| 28 | Lake Water Works | Utility | $150 | 4× / 10× dice |
| 29 | Streeterville | Lakefront (yellow) | $280 | $24 |
| 30 | Go To Jail | — | — | — |
| 31 | Navy Pier | Downtown (green) | $300 | $26 |
| 32 | Millennium Park | Downtown (green) | $300 | $26 |
| 33 | Neighborhood card | — | — | — |
| 34 | The Loop | Downtown (green) | $320 | $28 |
| 35 | Metra | Transit | $200 | $25+ |
| 36 | Windy City card | — | — | — |
| 37 | Gold Coast | Gold Coast (dark blue) | $350 | $35 |
| 38 | Parking Ticket | — | — | pay $100 |
| 39 | Magnificent Mile | Gold Coast (dark blue) | $400 | $50 |

House costs are $50 for brown and light blue, $100 for pink and orange, $150 for red and yellow, and $200 for green and dark blue. Every rent table is in `js/data.js`.

**Tokens:** Hot Dog, Deep Dish, L Train, Skyscraper, Sailboat, City Star, Bike, Gust of Wind.

---

## Online multiplayer

The game is hosted as a Claude artifact page. Its live rooms use that platform's real-time `room` channel.

**Who can join.** People need to be signed in to Claude, and the page owner has to share it with them. Visitors who come through a public link can still play local games, but they can't connect to online rooms.

**How it works.**
- The host's browser runs the game and is the single source of truth.
- Each guest sends one action at a time and waits for the host to confirm it.
- The host's browser also runs any computer players.
- The game state is compressed to fit the channel's 4 KB-per-person limit.

**Reconnects.**
- A guest who reloads gets the same seat back.
- If the host reloads, **Resume** reopens the same room code and everyone picks up where they left off.
- If the host disappears, guests see a "waiting for host" screen and the game continues when the host returns.

**Spectators.** People who join after the game has started can watch.

**Quick chat.** Short messages appear next to each player's name.

---

## Project layout

```
index.html        page shell; loads scripts in order
css/style.css     all styling (light and dark page themes)
js/data.js        board spaces, rents, cards, tokens, rule constants
js/engine.js      pure rules engine: createGame / applyAction / legal / whoMustAct
js/ai.js          computer players: decide(state, pid)
js/ui.js          everything on screen: board, tokens, dice, dialogs, keyboard
js/net.js         online rooms, state codec, lobby listing
js/app.js         controller: local, host and guest modes, bot pacing, autosave
tests/            Node and Playwright tests
CONTRACT.md       interface contract between the modules
```

The engine is deterministic: it uses a seeded PRNG stored in the state and never changes its input. Every action is validated, because online actions come from other people's browsers.

## Running and testing locally

```bash
cd chi
python3 -m http.server 8765        # open http://localhost:8765
node tests/engine.test.js          # rule tests + thousands of simulated games
node tests/ai.test.js              # bot-vs-bot games, AI vs random play
node tests/net-*.test.js           # state codec size + fake-room multiplayer games
```

Browser tests use Playwright with Google Chrome. They simulate the online room with a fake in-browser channel, so a host and several guests can play in separate tabs.

## Status

The game is in active build. This README will be updated with test results and any house-rule options once integration is done.

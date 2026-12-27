# Splitbrain

[![ci](https://github.com/Vkn5712/splitbrain/actions/workflows/ci.yml/badge.svg)](https://github.com/Vkn5712/splitbrain/actions/workflows/ci.yml)

**A replicated key-value database, built on Raft from scratch, that you can try to break in your browser:
[vkn5712.github.io/splitbrain](https://vkn5712.github.io/splitbrain/)**

Kill servers, cut the network, freeze the leader. Every answer is checked against what one perfect
machine would have said. Then switch off one of its eight safety rules, and the page hunts through random
disasters until it finds one that breaks the database, cuts it down to the shortest version, and plays it back.

![A hunt with "Remember your vote" switched off: two servers have been elected leader in the same term](docs/hunt.png)

- **One core, three homes.** The same Raft and database classes run as real server processes, inside a
  deterministic simulator, and in the web page.
- **Correctness is tested, not assumed.** A fuzzer, a linearizability checker, and real processes that get killed.
- **The tests are tested.** Each safety rule can be switched off, and the fuzzer has to notice every time.
- **No runtime dependencies.** TypeScript, run directly by Node.js 24. The page is one 94 kB script.

## Results

**The fuzzer against the database with all its rules on:** nothing found in 101,959 random histories,
which held 5.0 million client operations, 125 million messages, 400,591 elections and 565,134 crashes.

**The fuzzer against each missing rule.** Random histories needed before the failure shows, over nine searches:

| Switched off | What goes wrong | Median | Worst |
|---|---|---|---|
| Wait for a majority | a confirmed write is lost in a network split | 23 | 72 |
| Save before answering | a server forgets what it confirmed | 12 | 37 |
| Remember your vote | two leaders in one term | 109 | 335 |
| Refuse a leader who is behind | the new leader erases confirmed writes | 3 | 10 |
| Only count your own entries (figure 8 of the paper) | a "safe" entry is overwritten | 276 | 2,310 |
| Only erase what conflicts | a late message erases confirmed entries | 1 | 3 |
| Check before you answer a read | a deposed leader answers from old data | 342 | 1,464 |
| Recognise a retry | one command runs twice | 2 | 8 |

**Real processes**, three servers sharing one laptop and its disk (Core i5-1135G7, Windows, `npm run bench`).
Every write is on the disk of at least two servers before it is confirmed.

| | Clients | Per second | Median | 99th percentile |
|---|---|---|---|---|
| Writes | 1 | 104 | 9.1 ms | 19.0 ms |
| Writes | 16 | 467 | 32.0 ms | 68.1 ms |
| Writes | 128 | 2,536 | 48.4 ms | 124.4 ms |
| Reads | 1 | 1,233 | 0.6 ms | 3.0 ms |
| Reads | 128 | 2,584 | 48.0 ms | 75.4 ms |

One client is limited by the disk. With 128, writes that arrive together share one fsync, which is where
the 24 times more throughput comes from. After the leader was killed, writes worked again in 682 ms in the
median of eight tries, and 890 ms at worst.

## Try it

Needs Node.js 24.

```bash
npm ci
node src/cli.ts cluster          # three servers on this machine; prints their process ids
```

In a second terminal:

```bash
node src/cli.ts set city Bengaluru
node src/cli.ts add visits 1
node src/cli.ts status           # who leads; now kill that process and carry on
node src/cli.ts get city
```

Or over HTTP. A server that is not the leader redirects to it, so use `curl -L`:

| Request | Body | |
|---|---|---|
| `GET /kv/<key>` | | read; always up to date |
| `PUT /kv/<key>` | `"text"` or `5` | write |
| `POST /kv/<key>/add` | `{"by": 1}` | add to a number |
| `POST /kv/<key>/cas` | `{"from": 5, "to": 6}` | change only if it still holds `from`; otherwise 409 |
| `DELETE /kv/<key>` | | delete |
| `GET /status` | | role, term, how far it has got |

Send `x-client` (a name) and `x-seq` (1, 2, 3 and so on) to make retries safe: the same number runs once.

## Test it

```bash
npm run build && npx playwright install chromium
npm test                         # everything, about half a minute
npm run hunt                     # look for a bug in the real thing for 20 seconds
npm run hunt commitOwnTerm       # look for the damage with one rule off
npm run preview                  # the page, on http://127.0.0.1:4173
```

| Suite | What it does |
|---|---|
| `raft` | elections, log repair, snapshots and reads, step by step |
| `checker` | the linearizability checker against trying every order, on 20,000 small histories |
| `fuzz` | random histories with every rule on; each rule off; exact replay |
| `storage` | the disk log cut off at every byte, and damaged at every byte before the last record |
| `cluster` | five real processes, killed, cut off and (not on Windows) frozen for 15 seconds under load; then power loss everywhere at once |
| `player` | going back in time, and shared links, including hostile ones |
| `page` | the built page in Chromium: keyboard use, a full hunt, accessibility (axe) in light and dark, on desktop and phone |

CI runs all of it on Linux, fuzzes 10,000 histories that no run has used before, and only then publishes the page.

## Read on

- [How it works, why it is built this way, and what it does not do](docs/DESIGN.md)
- [Put it on your own page](docs/EMBED.md)

## Limits

This is a project for learning and showing how consensus works, not a database to keep real data in. It has
never run in production or across real data centres. The list of servers is fixed when the cluster starts,
all data has to fit in memory, and there is no login or encryption, so keep it on a private network.
[More on this](docs/DESIGN.md#what-it-does-not-do).

## Credits

Raft is by Diego Ongaro and John Ousterhout ([paper](https://raft.github.io/raft.pdf)). Testing by simulation
follows FoundationDB, and checking histories of real clusters follows Jepsen. The font is Instrument Sans (OFL). MIT licence.

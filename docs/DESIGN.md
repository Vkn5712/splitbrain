# Design notes

## The shape of it

```
                 Raft (src/raft)            elections, replication, commit
                 Machine (src/kv)           the data, and which commands have already run
                 Replica (src/replica.ts)   the two together, plus waiting clients
                          |
      +-------------------+--------------------+
  Simulator (src/sim)                     Real server (src/server)
  virtual clock, network, disks           timers, TCP, files with fsync, HTTP
      |            |
  tests, fuzzer   the web page (src/web)
```

`Raft` never reads a clock, opens a socket, touches a disk or asks for a random number. Time comes in through
`tick()`, messages through `receive()`, and what it wants done comes out of `take()`:

1. `take()` returns a batch: what to save, what to send, what has been committed.
2. The host saves it and waits until it is on the disk.
3. The host sends the messages.
4. `finish()` applies what was committed and returns the replies for clients.

The order of 2 and 3 is a safety rule: a server must not promise something that it could forget. Everything
that arrives during step 2 joins the next batch, so many writes share one fsync when it is busy, with nothing to tune.

## Raft, with the parts that the short version leaves out

- **Pre-vote.** A server asks whether it could win before it raises the term. Otherwise one that was cut off
  for a while comes back with a high term and forces out a healthy leader.
- **A leader without a majority steps down**, so that its clients go elsewhere instead of waiting.
- **Log repair by term.** A follower that disagrees names the whole term that conflicts, so 500 wrong
  entries take a couple of round trips, not 500.
- **Pipelining.** The leader sends the next entries without waiting for the last answer.
- **Snapshots.** Old log entries are folded into the current data, and a server that is too far behind gets that.
- **Reads without writing to the log (ReadIndex).** The leader notes how far it has committed, hears from a
  majority that it still leads, and then answers. It does not rely on clocks, so a frozen leader is no danger.
- **Retries run once.** Each client numbers its commands. Every server keeps the last number and answer per
  client, as part of the replicated data, so it survives a change of leader.

## The simulator

A seed and a list of faults decide everything: message delays, disk delays, clock drift, what clients ask.
The same input gives the same run, event for event. That makes three things cheap:

- **Any failure can be looked at again.** A bug report is one number.
- **Going back in time.** The page's time slider starts the run again and stops earlier. It takes milliseconds.
- **Shrinking.** To simplify a failure, remove something, run it again, and keep the change if it still fails.

Each link, disk, server and client has its own stream of random numbers. With a single stream, removing one
fault would shift all later luck, and shrinking would hardly ever work.

**Faults:** power loss (a write that was not yet confirmed may or may not have reached the disk), freezes,
one-way and two-way cuts, splits, lost, late, repeated and reordered messages, and **failpoints**: power loss
right after a vote, right after confirming a write, on winning an election, or right after a commit.

**Checks, during the run:** one leader per term; a leader of a later term has every committed entry; nobody
applies a different command at the same position; logs that share an entry share everything before it.

**Checks, at the end:** everything is repaired, and then every request must get an answer, all servers must hold
the same data, and what clients saw must be linearizable.

### The linearizability checker

Is there one order of all operations, consistent with real time, in which a single map would have given the
same answers? The search is Wing and Gong's with Lowe's memory of dead ends, one key at a time. An operation
that got no answer may have happened at any later time, or never. On 20,000 small histories it gives the same
verdict as trying every order.

## What testing turned up

**The checker was too strict.** With every rule on, the first hunt stopped at history 111: a server had become
leader without a committed entry. Shrunk, it showed a server that froze while winning an election and woke up
later as the leader of an *old* term. Raft allows that; the guarantee is only for later terms. The check was
wrong, not the database.

**The fuzzer was blind.** Six of the eight missing rules were caught at once. Two were not, after 8,700 and
12,600 histories: forgetting a vote, and figure 8. Both need a power cut within a millisecond or two of one
exact moment, which random timing nearly always misses. Failpoints fixed that. Without switching rules off on
purpose, thousands of passing runs would have looked like proof.

**The rare ones needed their own conditions.** Figure 8 took 2,240 histories (median) until leaders that
die at both ends of their reign were combined with sending entries one at a time. Now it takes 276.

**A timing mistake in a unit test.** "A server with an older log cannot win" passed, but only because the voter
still trusted its old leader. The test now also shows that a server with a full log does win.

**The real-cluster test could blame the database for its own faults.** Once, after 15 seconds of chaos, one of the
five servers had not caught up. It never happened again, so I forced the two causes I could think of: the order
that ends a partition got lost, or another program's connection had taken the killed server's port. Each gives
exactly that failure while the other four servers carry on correctly. I cannot say which one it was. The test now
repeats its orders until they are taken, uses ports that the system does not hand out, and reports a server that stops by itself.

## The disk

One append-only file per server. Each record has a length, a checksum of the length, and a checksum of the
content. After a crash, the last record may be incomplete. Nobody was told that it was safe, so it is dropped.
Damage anywhere before that means the disk lost something this server had promised to keep, so it refuses to start.

The length has its own checksum because a damaged length looks exactly like a write that was cut short: without
it, one flipped bit could silently throw away everything after it.

One case cannot be told apart: damage inside the very last record looks like an incomplete write, and is dropped
even if it had been confirmed. The other servers still have it.

## What it does not do

- **Change its members.** The list of servers is fixed. Raft has a protocol for this, and it is the next thing I would add.
- **Forget old clients.** The last answer to every named client is kept for ever. A real system would expire them.
- **Split the data.** Every server holds everything, in memory, and one leader takes all requests.
- **Protect itself from outsiders.** No login, no encryption, no defence against a server that lies.
- **Large snapshots.** A snapshot is sent as one message, and is sent again if a heartbeat finds that it has not arrived.

The simulator has limits too. It never damages data on a disk (the storage tests do), its network has no
bandwidth limit, and passing many random histories is strong evidence, not a proof.

## Where to start reading

1. `src/raft/raft.ts`: `take()`, then `onAppend()`, then `advanceCommit()`, which is where the subtle rule lives.
2. `src/replica.ts`: how a client's request becomes a log entry and then an answer.
3. `src/sim/world.ts`: `drain()` and `crash()`, the disk and power model.
4. `src/sim/fuzz.ts`: `scenarioFor()` makes up a disaster, `shrink()` cuts it down.

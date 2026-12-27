import type { RuleName } from "../raft/types.ts";

/** The eight rules in the words the page uses. */
export const RULES: { name: RuleName; title: string; rule: string; off: string; why: string }[] = [
  {
    name: "majority", title: "Wait for a majority",
    rule: "A write only counts once more than half of the servers have it.",
    off: "Two copies are enough.",
    why: "Any two majorities share at least one server, so whoever leads next is sure to have the write. Two copies out of five can both be on the wrong side of a network split.",
  },
  {
    name: "syncBeforeReply", title: "Save before answering",
    rule: "A server puts a write on its disk before it says that it has it.",
    off: "It answers first and saves a moment later.",
    why: "In that moment the write exists only in memory. If the power goes, the server comes back having forgotten something that others are counting on.",
  },
  {
    name: "rememberVote", title: "Remember your vote",
    rule: "A server saves its vote, so that a restart cannot make it vote again.",
    off: "A restarted server has forgotten whom it voted for.",
    why: "With two votes from one server, two candidates can both reach a majority in the same term. The cluster then has two leaders, each sure that it is the only one.",
  },
  {
    name: "voteForUpToDate", title: "Refuse a leader who is behind",
    rule: "Servers only vote for a candidate whose log is at least as complete as their own.",
    off: "Any candidate can win.",
    why: "The leader's log is the truth: everybody else is made to match it. Elect somebody who missed a write, and that write is erased everywhere.",
  },
  {
    name: "commitOwnTerm", title: "Only count your own entries",
    rule: "A new leader cannot declare an old leader's entry safe just by counting copies.",
    off: "Any entry that a majority has is declared safe.",
    why: "This is the famous figure 8 of the Raft paper. A majority can hold an old entry, and a server without it can still win an election and overwrite it.",
  },
  {
    name: "truncateOnConflict", title: "Only erase what conflicts",
    rule: "A follower cuts its log only where it disagrees with the leader.",
    off: "It cuts everything after the point that the message mentions.",
    why: "Messages can arrive late. An old one that says less than the follower already knows would erase entries that it has confirmed since.",
  },
  {
    name: "confirmReads", title: "Check before you answer a read",
    rule: "Before answering a read, a leader checks with a majority that it still leads.",
    off: "It answers straight from memory.",
    why: "A leader that was frozen or cut off does not know that it has been replaced. It goes on answering, from data that has since changed.",
  },
  {
    name: "dedupeRetries", title: "Recognise a retry",
    rule: "Commands carry a number, so one that is sent twice runs once.",
    off: "Every copy that arrives is run.",
    why: "When a reply gets lost, the client cannot know whether its command ran, so it sends it again. Without the number, one payment becomes two.",
  },
];

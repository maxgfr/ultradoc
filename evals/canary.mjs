// What a failed network case means, and whether this run has something to say.
//
// The weekly run used to be green whatever happened. It hid a real failure for
// two weeks: a repository the cases and the README used had been taken down.
// Going red for every failure would be the other mistake, because an outage at
// GitHub is not a defect here and a gate that cries wolf stops being read. So:
//
//   drift        the case failed twice while the network answered: ranking
//                regressed, or the upstream moved. Red at once.
//   unreachable  nobody answered, or the quota was gone. Held back, printed
//                every time, and red once it has lasted.

/** Consecutive runs a case may go without an answer before it is a finding. The schedule is weekly. */
export const PATIENCE = 4;

// How git, the fetch layer and the providers' own notes say "no answer". A 404,
// and git asking for a username (its reply for a repository that is gone), are
// answers.
const NO_ANSWER =
  /could not resolve host|couldn't connect|failed to connect|connection (was )?(refused|reset)|timed? ?out|ETIMEDOUT|early EOF|RPC failed|unexpected disconnect|returned error: (429|5\d\d)|rate-limited|no answer from the host|\(status (429|5\d\d)\)/i;

/** One case, one verdict: `ok`, `drift` or `unreachable`. `said` is what the engine printed about it. */
export function judge(ok, said = "") {
  if (ok) return "ok";
  return NO_ANSWER.test(said) ? "unreachable" : "drift";
}

/** Fold this run into what the previous one left: how long each case has been silent, and what to go and look at. */
export function fold(previous, results) {
  const missed = {};
  const findings = [];
  for (const { id, verdict, why } of results) {
    if (verdict === "drift") findings.push(`${id}: ${why}`);
    if (verdict !== "unreachable") continue;
    missed[id] = (previous?.missed?.[id] ?? 0) + 1;
    if (missed[id] >= PATIENCE) findings.push(`${id}: no answer for ${missed[id]} runs in a row (${why})`);
  }
  return { version: 1, missed, findings, red: findings.length > 0 };
}

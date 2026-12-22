# How does the retry backoff work, and which HTTP statuses are retried?

**Backoff is exponential with optional jitter.** `computeBackoff` doubles the
delay each attempt (`baseDelayMs * 2 ** attempt`), capped at `maxDelayMs`; when
`jitter` is enabled it randomizes the result into `[delay/2, delay]` to avoid a
thundering herd of clients retrying in lockstep [E1]. The defaults are
`maxRetries: 5`, `baseDelayMs: 200`, `maxDelayMs: 10_000`, `jitter: true` [E1].

**Only transient failures are retried.** The README limits retries to network
errors, HTTP `429` (rate limit), and `5xx` responses; other `4xx` statuses are
considered permanent and are not retried [E6].

<!-- Verified against the indexed `sample-lib` fixture. Every claim above is
grounded in the cited evidence (`ultradoc check --strict` passes). -->


# @alxwlw/plane-kit

Modules the Plane apps (`plane-hooks`, `plane-discord`, `plane-miro`, `plane-graph`, `plane-mcp`) share: `body` (`readBounded`: a request body read up to a limit), `html` (`esc`, `link`, `p`, `utc`, `truncate`, `plainText`), `queue`, `rate`, `record` (`isRecord`: an object that is not null and not an array), `ttl`, `cache` (a TTL cache that loads again when what it holds does not answer), `log`, `service`, `capture`, `locale`, `links` and `comment-id`, plus `testing` (test-only helpers for the apps' guard tests: `findCyrillic`, `findCyrillicOutsideRu`, `expectEnglishOnly` and `CYRILLIC`; no `src/` file imports it).
Each is a subpath export (`@alxwlw/plane-kit/html`, …) that points at its TypeScript source; images copy `src/` as it is, except `plane-mcp`, whose image bundles it with `bun build`.
Not published: a workspace package, used through `"workspace:*"`.
`locale` exports `Locale` (`en`, `ru`), `LOCALES`, `DEFAULT_LOCALE` (`en`: the language of a tenant without `locale`) and `Catalog<T>`.

## `log`

`jsonLog` writes one JSON line per entry and never throws. `failure(error)` gives the fields a line may carry about an
error: `error` (the class), `code` (only a string one) and `at` (the first frame that names a file, when it can be told
apart from the message). The message itself is never a field: it may quote a request.

## `queue`

`retried(job, { delaysMs?, sleep?, onRetry? })` runs `job` again after each delay (1, 5 and 30 s) while its failure is
retryable (`isRetryable`: no answer, 429, 5xx, a timeout), then throws the last one. `SerialQueue` runs its jobs one at
a time and repeats each of them by it; a job that stays failed is dropped with a `job.dropped` entry.

## `service`

The process shell of an app. The app says what it is made of (`App`): `fetch`, `longRequest` (a request that may
outlive the idle timeout), `ticks`, `sources` (make work on their own) and `idle` (resolves when no accepted work is
left). `serve` takes that with `log`, `port`, `tenants`, `idleTimeoutS` and `close`; `runProcess(start)` adds the
signals, the line about a rejection nobody awaited and the exit code.

Start: the port, the `listening` line, the `atStart` ticks, the periodic ticks, the sources. Stop: the ticks are
cancelled, the sources are told to stop and not awaited, the requests in flight finish, the handlers still running
(their sender hung up) end, `idle` resolves, `close` runs, the `stopped` line is written. The requests, the handlers
and `idle` share one limit of 8 s, below the 10 s after which Docker kills a container, so keep `stop_grace_period` at
10 s or more.

- `/healthz` is answered before the app: GET and HEAD give 200 `ok`, any other method 405.
- A request body is up to 8 MiB; a connection that stays idle for `idleTimeoutS` (10 s) is cut. On Bun 1.5.0 that
  reaches a GET, an empty POST, a stalled body and a streamed response that sends nothing, but not a POST whose body
  has arrived and whose handler is still running.
- `stopped` carries `drained: true`; when the limit passed or the wait failed, `level: "warn"` and `drained: false`.
- A step of the stop that fails gets a `stop.failed` line, the other steps still run and `stop()` rejects.
- Exit codes of `runProcess`: 0 after SIGTERM or SIGINT (also before the service is up), 1 when the stop failed, and 1
  with the message on stderr when the start failed.

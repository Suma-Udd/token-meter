# Technical reference

Everything needed to install, configure, debug or change Token Meter without reading the source first. Written for coding agents and for people who edit the code.

- Doing a fresh install for a user? Follow the checklist in [AGENTS.md](../AGENTS.md) and come back here for detail.
- Explaining it to a person? Use the [plain guide](GUIDE.md).

Describes version 1.4.1. Functions are referred to by name, not line number. If this file and the code disagree, the code is right and this file needs a fix.

1. [Facts to hold on to](#1-facts-to-hold-on-to)
2. [Files](#2-files)
3. [Startup](#3-startup)
4. [Configuration](#4-configuration)
5. [Request lifecycle](#5-request-lifecycle)
6. [Accounting](#6-accounting)
7. [Pricing](#7-pricing)
8. [State, storage and the day roll](#8-state-storage-and-the-day-roll)
9. [HTTP API](#9-http-api)
10. [Event stream](#10-event-stream)
11. [The screen](#11-the-screen)
12. [Diagnosing](#12-diagnosing)
13. [Security model](#13-security-model)
14. [Known limits](#14-known-limits)
15. [Changing the code](#15-changing-the-code)
16. [Testing without spending money](#16-testing-without-spending-money)

## 1. Facts to hold on to

- One Node process, no dependencies, no build step. `meter.js` is the server, `ui/index.html` is the screen.
- **The port identifies the agent.** Nothing in the request does. Two agents on one port are one agent.
- One meter has one upstream. Two providers need two copies of the folder, each with its own config and ports.
- **Stored totals come only from the provider's `usage` object.** The live estimate is never stored. No `usage` in the reply means the request is not counted at all.
- Price is fixed by the time the request was **sent**. The day it counts toward is fixed by the time it **finished**.
- Days are UTC everywhere.
- Config is read once, at startup. `ui/index.html` is read on every page load.
- The meter does not store or log API keys, prompts or replies.
- `POST /api/tokens/reset` and `POST /meter/reset` erase today's total with no undo. Do not call them to test something on a user's real meter.
- Restarting the meter drops every request in flight. Check that `inFlight` is `null` in `/api/tokens` first. With several agents this is only a hint, see [known limits](#14-known-limits).

## 2. Files

| Path | Role |
| --- | --- |
| `meter.js` | Config, pricing, proxy, accounting, history, event stream, screen API, boot. |
| `ui/index.html` | The whole screen: markup, styles and script. |
| `setup.js` | Interactive wizard. Writes `meter.config.json`. |
| `meter.config.example.json` | Example config with DeepSeek's price table. |
| `meter.config.json` | The user's config. Gitignored, never commit it. |
| `data/usage-YYYY-MM-DD.json` | One file per UTC day. Gitignored, never commit it. |
| `data/alerts.json` | Which alerts were sent and when. Only exists with alerts on. |
| `install/token-meter.service` | systemd user unit template with placeholder paths. |
| `AGENTS.md` | Install checklist for coding agents. |
| `docs/` | This file, the plain guide and the screenshots. |

Environment variables:

| Variable | Effect |
| --- | --- |
| `TOKEN_METER_CONFIG` | Path to a config file to use instead of `meter.config.json` next to `meter.js`. |
| `TOKEN_METER_API_KEY` | Key for the balance tile only. The name can be changed with `balance.apiKeyEnv`. |

`data/` always sits next to `meter.js`. `TOKEN_METER_CONFIG` does not move it, so two meters started from the same folder write to the same day files and overwrite each other. Use separate folders.

`HTTP_PROXY` and `HTTPS_PROXY` are not used.

`node meter.js --test-alert` sends one alert and exits without opening a port. It is safe to run next to a running meter.

## 3. Startup

1. `loadConfig()` reads and checks the config. Any problem prints one line and exits with code 1.
2. `data/` is created if it is missing.
3. `loadToday()` restores today's totals from today's file.
4. Each agent port opens, then the screen port.
5. Two timers start: save and check for a new day every 10 seconds, send a heartbeat every 15 seconds. With alerts on, a third one checks the alert rules every 5 minutes.

A healthy start looks like this:

```
[meter] upstream is https://api.deepseek.com
[meter] Coding agent proxy on http://127.0.0.1:8123
[meter] Research agent proxy on http://127.0.0.1:8124
[meter] screen on http://127.0.0.1:8125
```

What happens when an address cannot be opened depends on which one it is:

| Listener | On failure |
| --- | --- |
| The screen, or an agent on `127.0.0.1` or `localhost` | Prints the reason and exits. |
| Any other address in `hosts` | Logs `not up yet (<code>), retrying in 30s` and keeps trying forever. This includes a port that is already taken. |

## 4. Configuration

The file is merged key by key over the `DEFAULTS` object in `meter.js`. Two exceptions: **`pricing` replaces the default whole**, and arrays such as `agents` are replaced, not merged.

Leaving a section out therefore means "use the default", not "turn it off":

| Left out | What you get |
| --- | --- |
| `pricing` | DeepSeek's prices and peak hours, whatever the provider is. |
| `balance` | A balance request to `/user/balance`. Set `null` to turn it off. |
| `agents` | Two agents, `agent-a` on 8123 and `agent-b` on 8124. |
| `upstream` | `https://api.deepseek.com`. |

### Keys

| Key | Default | Notes |
| --- | --- | --- |
| `ui.port` | `8125` | Must differ from every agent port. |
| `ui.host` | `"127.0.0.1"` | One address. Anything other than loopback prints a warning. |
| `ui.title` | `"Live Tokens"` | Corner text and browser tab. |
| `upstream.url` | DeepSeek | `http` or `https`. May end in a path such as `/v1`. |
| `pricing` | DeepSeek | See [Pricing](#7-pricing). `null` prices everything at zero. |
| `balance.path` | `"/user/balance"` | Requested relative to `upstream.url`. |
| `balance.apiKeyEnv` | `"TOKEN_METER_API_KEY"` | The **name** of an environment variable, not the key. |
| `alerts` | `null` | See [Alerts](#alerts). Off unless set. |
| `allowHosts` | `[]` | Extra names accepted in the `Host` header. See [Security model](#13-security-model). |
| `maxRequestMB` | `256` | Largest request body. A larger one gets a 413. |
| `agents[].id` | `agent-1`, `agent-2`, ... | Unique. History is stored under it, so treat it as permanent. |
| `agents[].port` | required | Unique, 1 to 65535. |
| `agents[].label` | the id | Display name. Safe to change. |
| `agents[].short` | first two letters of the id, upper case | Short tag, only passed on by `/api/config`. The screen shows `label`. |
| `agents[].color` | from an eight colour palette, repeating | Use a hex value such as `#0a84ff`. The chart cannot read colour names. |
| `agents[].hosts` | `["127.0.0.1"]` | Exact listen addresses. |

Details that catch people out:

- **`hosts` replaces the default.** With `["100.64.0.12"]` alone, the agent on the same machine can no longer connect through `127.0.0.1`. List both.
- `0.0.0.0`, `::`, `*` and an empty string are refused in `hosts`, in every spelling (`0`, `::0` and so on).
- The wizard stops at eight agents. `meter.js` has no limit, but colours repeat after eight.
- The wizard makes each `id` from the agent's name. Two agents with the same name, or two names without any Latin letters or digits, get the same id, and the meter then refuses to start. Edit the `id` values by hand.

### Alerts

`alerts` needs `url`, or `urlEnv` with the name of an environment variable. The other keys are `daysLeft` (3), `balanceBelow` (off), `burst` (4), `burstMin` (0.25) and `body` (none). `null`, `false` or 0 turns a rule off. `url` wins if both are set. A bad address stops the meter at startup, with a message that does not print the address.

- **Balance rule** (`checkBalance()`), every 5 minutes: `daysLeft` from [Pace and forecast](#pace-and-forecast) is under `daysLeft`, or the balance is under `balanceBelow`. A balance that cannot be read changes nothing.
- **Burst rule** (`checkBursts()`), after every counted request: an agent's cost in the last 60 minutes is at least `burstMin` and more than `burst` times `normalHour()`. That is the median cost of the clock hours in which the agent spent anything, over the 14 days before today. With fewer than 10 such hours the rule is silent. The 60 minutes live in memory, so a restart empties them.
- **Repeats** (`raise()`): one message when a rule starts to apply. The next only after it has stopped applying, and not within 24 hours for the balance or 6 hours for a burst. A failed send is tried again after 5 minutes.
- **Format** (`sendAlert()`): a `POST` with the message as plain text and a `Title` header, which is what ntfy expects. With `body`, that object is sent as JSON and `{message}` is filled in wherever it appears. Any 2xx answer counts as sent. Redirects are not followed.

### Changing an agent id

Totals per day are kept, but the old id no longer appears in history or on the chart. If you change it during the day, the next save also drops the old id's share from today's file. To rename without losing the split, stop the meter, replace the key under `totals.byAgent` in every file in `data/`, change the config, then start it again. Copy `data/` first.

## 5. Request lifecycle

```
client --> agent port --> handleProxy() --> forward() --> upstream
                                               |
      streamed chat:      parseSSELine() per line, then finalizeStream()
      non-streamed chat:  finalizeNonStream()
      anything else:      piped through, not counted
                                               |
                               addUsage() --> persist() + broadcast()
```

**Checks.** Before anything else, `blocked()` looks at the `Host` header and `blindPost()` at where a proxied `POST` comes from. A refused request gets a 403 that says why. See [Security model](#13-security-model).

**Routing.** On an agent port, a path starting with `/meter/` is answered by the meter. Every other path goes upstream.

**What counts as chat.** A `POST` whose path ends in `/chat/completions`, with or without a trailing slash. Everything else is passed through uncounted, including `/responses`, `/completions`, `/embeddings` and Anthropic's `/messages`.

**Path.** If `upstream.url` ends in a prefix such as `/v1`, the prefix is added unless the client already sent it. With `https://api.openai.com/v1` as upstream, both `/chat/completions` and `/v1/chat/completions` arrive as `/v1/chat/completions`. If the upstream has no prefix, the path is sent as is.

**Body.** The request is read in full before it is forwarded, up to `maxRequestMB`. It is changed in one case only, a chat request with `"stream": true`: `stream_options.include_usage` is set to `true`, other `stream_options` are kept, and the JSON is written out again. A body that is not valid JSON is forwarded untouched.

**Headers.** All request headers are forwarded, `Authorization` included, except:

- `host` becomes the upstream host
- `content-length` is recalculated
- `accept-encoding` becomes `identity` on chat requests, so the reply can be read

On the way back, `content-length`, `transfer-encoding` and `connection` are removed. The status code passes through.

**What the client notices.** A client that did not ask for usage now gets one extra chunk near the end of the stream, with an empty `choices` array and a `usage` object. Code that reads `choices[0]` without checking can fail on it.

**Errors.** If the upstream cannot be reached, the client gets a 502 with `{"error":{"message":"token meter upstream error: ..."}}`. An error answer from the provider is passed through unchanged, and is not counted because it carries no `usage`. The meter sets no timeout on proxied requests and never retries them.

**Client disconnects.** If the client goes away while a reply is running, the upstream request is cancelled. No usage ever arrives for it, so it is **not counted**, and the log says `stopped by the client, not counted` with the estimate at that point. One exception: if the provider had already sent a `finish_reason`, the text is complete and only the usage is missing, so the meter waits up to 5 seconds for it and counts the reply. Some clients hang up at exactly that moment.

## 6. Accounting

`addUsage()` reads the provider's `usage` object:

```
prompt    = prompt_tokens
output    = completion_tokens
total     = total_tokens, or prompt + output if missing
cacheHit  = prompt_cache_hit_tokens
            or prompt_tokens_details.cached_tokens
            or 0, and never more than prompt
cacheMiss = prompt - cacheHit

cost = cacheHit * cachedRate + cacheMiss * inputRate + output * outputRate
```

It adds the result to four places: `session` and `today`, each overall and per agent.

- `amount()` cleans every number first. Text, negative numbers and anything that is not finite count as 0.
- Reasoning tokens are not split out. They count as output if the provider includes them in `completion_tokens`, which is the usual convention.
- Prices for writing to a cache are not modelled. Those tokens are priced as uncached input.
- For streams, the last chunk with a `usage` object wins.

**Live estimate.** While streaming, the characters in `content`, `reasoning_content` and tool call arguments are added up and multiplied by `EST_PER_CHAR` (0.3). It covers output only. The input is added when the reply ends.

**Log line.** One per counted request. Control characters in the model name are replaced with `?` and the name is cut at 120 characters. `diff` is official output minus the estimate and only appears for streams:

```
[meter] 2026-12-21T12:00:00.000Z coder deepseek-v4-flash prompt=1000000 completion=100000 total=1100000 cacheHit=900000 rate=deepseek-flash/offpeak $0.077700 diff=+99967
```

`rate=` shows `<price used>/<band>`. The price is the matched `models` key, or `pricing.name` when no key matched, or the word `default` when `pricing.name` is empty. The band is `peak`, `offpeak`, or `flat` when no peak hours are set.

## 7. Pricing

Units are dollars per **one million** tokens in the config, and dollars per **single** token in the API.

```json
"pricing": {
  "name": "deepseek-flash",
  "default": { "inputMiss": 0.15, "inputCached": 0.003, "output": 0.60 },
  "models": { "v4-pro": { "inputMiss": 0.66, "inputCached": 0.022, "output": 1.98 } },
  "peak": { "utcHours": [[1, 4], [6, 10]], "days": [1, 2, 3, 4, 5], "multiplier": 2 }
}
```

How `priceFor(model, when)` decides:

1. Compare the request's model name with each key in `models`, ignoring case. A key matches if the model name **contains** it. Longer keys are tried first.
2. If none match, use `default`.
3. If the request was sent in a peak window, multiply all three prices by `multiplier`.

Rules:

- A price missing from a `models` entry is taken from `default`. A price missing from `default` is 0.
- With `peak` set, the written prices are the off peak ones.
- `utcHours` windows include the start and exclude the end. `[1, 4]` covers 01:00 to 03:59 UTC. Fractions work: `[1.5, 4]` starts at 01:30.
- **A window cannot cross midnight.** `[22, 2]` never matches. Write `[[22, 24], [0, 2]]`.
- `days` uses 0 for Sunday, in UTC, and defaults to Monday to Friday. `multiplier` defaults to 2.
- The flat 1.0 shape, `{ "inputMiss": ..., "inputCached": ..., "output": ... }`, is read as `default`.
- Changing prices affects new requests only. Saved costs are never recalculated.

Keys are plain substrings, so keep them specific. `"mini"` would also match a model called `gemini-pro`.

## 8. State, storage and the day roll

`state` lives in memory:

| Field | Meaning |
| --- | --- |
| `session` | Totals since the process started, the last reset or the last midnight, whichever is newest. |
| `today` | Totals for the current UTC day. |
| `todayDate` | `YYYY-MM-DD`. |
| `slots` | Today per quarter hour, see below. |
| `slotsFrom` | Set if the first part of today has no slots, otherwise `null`. |
| `inFlight` | `{ agent, model, estTokens }` while a reply streams, otherwise `null`. |
| `lastReconcile` | The most recently counted request. |
| `rateWindow` | Requests that finished in the last 60 seconds, for tokens per minute. |

**Day file.** `today` is saved after every counted request and every 10 seconds:

```json
{
  "date": "2026-12-21",
  "totals": {
    "tokens": 1100000,
    "cost": 0.0777,
    "requests": 1,
    "breakdown": {
      "cacheHit": 900000, "cacheMiss": 100000, "output": 100000,
      "cacheHitCost": 0.0027, "cacheMissCost": 0.015, "outputCost": 0.06,
      "requests": 1, "tokens": 1100000
    },
    "byAgent": {
      "coder": { "tokens": 1100000, "cost": 0.0777, "requests": 1, "breakdown": { "...": "same shape" } }
    }
  },
  "slots": {
    "12:00": { "tokens": 1100000, "cost": { "coder": 0.0777 } }
  },
  "updated": 1797854400000
}
```

`slots` holds what was counted in each quarter hour, under its UTC start time. Quarter hours without a request are left out. Files from before 1.3 have none. A day that was upgraded halfway also has `slotsFrom`, the quarter hour in which slots began.

`breakdown` has its own `requests` and `tokens` because files from version 1.0 have no breakdown. When those two differ from the totals, the screen says the split covers only part of the day.

**Editing files by hand.** Stop the meter first. Today's file is overwritten from memory within 10 seconds. A file that cannot be read is skipped without a message, and if it is today's, the day starts again from zero.

**History.** `history(n)` scans the day files, caches the scan for 20 seconds, then puts the live `today` on top. `n` counts days **that have a file**, not calendar days. If the meter was off for a week, "last 7 days" reaches further back.

**Same time yesterday.** `yesterdaySoFar()` takes yesterday's total and subtracts the slots after the current time of day, with the running quarter hour counted in proportion. It returns `null` if yesterday has no slots, or if they began later in the day than now.

### Pace and forecast

`spending()` works out both numbers from the day files plus today:

```
perDay   = cost of the last 7 full days and today / (7 + the part of today that has passed)
forecast = cost this month + perDay * days left in the month
daysLeft = balance / perDay
```

- With less than 7 days of history, the days since the first file are used. With no earlier day, `perDay`, `forecast` and `daysLeft` are `null`.
- A day without a file counts as a day without spending.
- `daysLeft` is `null` if the balance is not in dollars, because prices are.
- Months are UTC, like days. A reset removes that day's cost from all three.

**Day roll.** `rollIfNewDay()` runs every 10 seconds, when a request arrives, when one is counted, and when totals or history are read. It saves the finished day, zeroes `today` and `session`, writes the new file and sends `dayroll`.

**Reset.** `doReset()` zeroes `today` and `session` and saves right away, so today's file is overwritten with zeros. Other files are not touched.

## 9. HTTP API

On the screen port:

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/` | The screen. |
| GET | `/api/config` | `{ title, pricingName, hasBalance, agents: [{ id, label, short, color }] }` |
| GET | `/api/tokens` | Full state, plus `balanceUsd`. |
| GET | `/api/tokens/history?days=N` | Rows per day and a summary. `all` or nothing returns everything. |
| GET | `/api/tokens/stream` | The [event stream](#10-event-stream). |
| POST | `/api/tokens/reset` | Zeroes today. **No undo.** |

On every agent port, and on the screen port too: `GET /meter/state`, `GET /meter/history`, `GET /meter/stream`, `POST /meter/reset`. They match the routes above, except that `/meter/state` has no balance and no `daysLeft`.

Both resets answer 403 if the request has an `Origin` header that does not match its `Host`. `curl` sends no `Origin`, so it works as before.

### `GET /api/tokens`

`breakdown` is shortened here. Its full shape is in [section 8](#8-state-storage-and-the-day-roll).

```json
{
  "session": { "tokens": 1100000, "cost": 0.0777, "requests": 1, "breakdown": {}, "byAgent": {} },
  "today": {
    "tokens": 1100000, "cost": 0.0777, "requests": 1, "breakdown": {},
    "byAgent": { "coder": { "tokens": 1100000, "cost": 0.0777, "requests": 1, "breakdown": {} } }
  },
  "todayDate": "2026-12-21",
  "yesterdaySoFar": { "date": "2026-12-20", "tokens": 900000 },
  "perDay": 0.0812,
  "month": { "month": "2026-12", "cost": 1.64, "forecast": 2.49 },
  "inFlight": null,
  "lastReconcile": {
    "agent": "coder", "sign": "+", "delta": 99967,
    "official": {
      "prompt": 1000000, "completion": 100000, "total": 1100000, "cacheHit": 900000,
      "cost": 0.0777, "band": "offpeak", "pricedAs": "deepseek-flash"
    },
    "ts": 1797854400000
  },
  "tokensPerMin": 1100000,
  "pricing": { "name": "deepseek-flash", "band": "offpeak", "hit": 3e-9, "miss": 1.5e-7, "out": 6e-7 },
  "balanceUsd": null,
  "daysLeft": null
}
```

`yesterdaySoFar`, `perDay` and `month.forecast` can be `null`, see [section 8](#8-state-storage-and-the-day-roll).

`pricing` is the **default** price at this moment. It is not the price of the last request. For that, see `lastReconcile.official`.

### `GET /api/tokens/history`

| Field | Meaning |
| --- | --- |
| `todayDate`, `today` | The current day. |
| `yesterday` | The previous row, which may be older than yesterday if days are missing. |
| `days` | Rows, oldest first: `date`, `tokens`, `cost`, `requests`, `breakdown` (`null` for 1.0 files), and `byAgent` with tokens and cost. |
| `totalDays`, `firstDate` | Across all files, whatever `N` is. |
| `summary` | For the rows returned: `tokens`, `cost`, `requests`, `byAgent`, `avgPerDay`, `avgActive`, `activeDays`, `peak`. |

### Balance

`getBalance()` calls `upstream.url` + `balance.path` with the key from the environment. A good answer is cached for 60 seconds, and the call gives up after 6 seconds. It understands these shapes:

| Shape | Used by |
| --- | --- |
| `balance_infos[].total_balance`, USD entry preferred, otherwise the first | DeepSeek |
| `data.total_credits` minus `data.total_usage` | OpenRouter |
| top level `total_balance` or `balance` | generic |

The screen always prints a dollar sign, even if the only balance is in another currency.

## 10. Event stream

Server-sent events, from `/api/tokens/stream` or `/meter/stream`.

| Event | Sent | Data |
| --- | --- | --- |
| `hello` | once, on connect | Full state, without the balance. |
| `tick` | for each piece of streamed text | `{ agent, estTokens, model }` |
| `reconcile` | when a chat reply ends | `{ agent, sign, delta, official, session, today, tokensPerMin }` |
| `heartbeat` | every 15 seconds | `{ t, tokensPerMin, inFlight }` |
| `reset` | after a reset | Full state. |
| `dayroll` | at UTC midnight | Full state. |

Reading `reconcile`:

- `sign` and `delta` compare official output with the estimate.
- `official: null` means a stream ended without usage. Nothing was counted.
- `synthetic: true` marks a reply that was not streamed. It had no estimate, so `delta` is simply its whole output.

Watch it live, which is safe on a real meter:

```bash
curl -N http://127.0.0.1:8125/api/tokens/stream
```

## 11. The screen

On load it reads `/api/config`, builds one series per agent, then opens the event stream. It also fetches `/api/tokens` every 30 seconds and the history every 5 minutes. A hidden tab does neither, and catches up when it is shown again.

- **Big number** = saved total for today + the current estimate. It glides to each new value in 0.4 to 3 seconds: 0.4 plus one second per 25,000 tokens of change.
- **Halo on the number after a correction.** Only when `delta` is at least 500 tokens **and** at least 0.5% of today's total. A long reply that was not streamed can get a green one too, since its `delta` is its whole output.
- **"vs yesterday by now"** uses `yesterdaySoFar`. Without it, it compares with the whole day and says "vs all of yesterday". It shows a percentage, or a multiplier from 10 times upward.
- **Small bars** are compressed (power 0.55). The history chart is linear.
- **Who is working.** `busy` holds one entry per agent with a reply in flight, filled by `tick`, `hello` and `heartbeat` and removed by that agent's `reconcile`. The live number adds up their estimates, the line under it names the agent, and its name in the bottom row turns white.
- **Movement.** `paintCount()` draws the big number as one window per digit. `countTo()` counts every other number to its new value in one shared loop. Both loops stop when they arrive, and the only endless animations (the dot and the agent's name) run while `body` has the class `working`. The build up of the page runs once, and that of the history sheet when it is opened or the range changes. With reduced motion on, `still()` skips all of it. Rule for changes: a movement has to say something, such as a changed value or an agent at work.
- **Cost bar** is split by `cacheHitCost`, `cacheMissCost` and `outputCost`. If all prices are 0, it is split by tokens and its title says so. Open or closed is kept in `localStorage`.
- **Rates in the cost bar** are the default model's. With several models in use, they do not explain the cost above them exactly.
- **Night mode** adds the class `asleep` to `body` as soon as it is turned on with no reply in flight, and otherwise 60 seconds after the last tick, reconcile, heartbeat with a reply in flight, or touch. The setting is in `localStorage`, so it belongs to one browser. If the meter cannot be reached, the word `reconnecting` stays visible.
- **Layout.** `--edge` keeps everything clear of notches, rounded corners and the home bar, and caps the width at 1800px. The big number is sized by width, height and `--ems`, its own width at the current number of digits. `(pointer:coarse)` gives touch screens bigger buttons, 480px and below is an upright phone, and below 500px of height a phone on its side gets two columns.
- **Fullscreen** uses the browser's own full screen. Safari on an iPhone has none, so the button explains Add to Home Screen there. Opened from a Home Screen, the button is hidden.
- **Wake lock** needs a secure context in browsers: `localhost` or https. It does nothing on a phone that opens `http://<lan address>`.

Editing `ui/index.html` only needs a page reload.

## 12. Diagnosing

Start with two read-only calls and the log:

```bash
curl -s http://127.0.0.1:8125/api/config     # is it up, and which agents does it know
curl -s http://127.0.0.1:8125/api/tokens     # did the count move
```

Then follow this order:

1. **No answer on the screen port.** The meter is not running, or uses another port. Start it and read the output.
2. **It answers, but there is no log line after a request.** Four possible causes:
   - The traffic goes around the meter. Check the agent's base URL and restart the agent.
   - The path is not `/chat/completions`. Such requests are proxied but not counted, and not logged.
   - The agent hung up before the reply was done. The log says `stopped by the client`. If nobody pressed stop, look at the agent's timeout.
   - The reply had no `usage`. Watch the event stream: `reconcile` with `"official":null` confirms it.
3. **There is a log line, but the wrong agent moved.** The agents' ports are swapped or shared.
4. **There is a log line, but the cost is wrong.** Read `rate=` in it. It shows which price and band were used.
5. **All of that is right, but the screen is not.** Reload the page and check the browser console.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `port ... is already in use` | Another process, often a second meter. | Find out what it is before stopping it, or change the port. |
| Connection refused from inside a container | `127.0.0.1` there is the container itself. | Add an address the container can reach to `hosts`, next to `127.0.0.1`. |
| Connection refused on the same machine after adding `hosts` | `hosts` replaced the default. | Add `127.0.0.1` to the list. |
| 502 with `token meter upstream error` | The meter could not reach the provider. | Check `upstream.url` and the network. |
| 401 or 403 | Comes from the provider. | Check the key in the agent. The meter does not add one. |
| 404 from the provider | Usually a missing or wrong prefix in `upstream.url`. | Use the exact base URL from the provider's docs. |
| 403 with `token meter refused this: it does not answer to the name` | The meter was opened under a public name. | If the name is the user's own, add it to `allowHosts`. |
| 403 with `a website sent it` or `a reset has to come from` | Another website sent the request. | Nothing, that is the check doing its job. |
| 413 | The body is larger than `maxRequestMB`. | Raise it if the size is intended. |
| `{"error":"not found"}` | Agent traffic was sent to the screen port. | Use the agent's port. |
| `{"error":"not a meter endpoint"}` | Unknown `/meter/` path, or a `GET` on `/meter/reset`. | Check path and method. |
| Costs appear for a provider that is not DeepSeek and nobody set prices | `pricing` was left out. | Add a `pricing` block. |
| Costs are off by the peak multiplier at certain hours | `peak` is set for the wrong provider, or missing. | Fix or remove `pricing.peak`. |
| Peak never applies | The window crosses midnight, or was written in local time. | Split the window. Use UTC. |
| Cached share is always 0% | The provider reports no cached tokens. | Nothing to fix. |
| Balance shows a dash | No key in the environment of the running process, or an unknown shape. | Set it where the service is defined, or set `"balance": null`. |
| `agent ... needs a valid "port"` or `duplicate agent id` | Config mistake. | Fix the entry it names. |
| `not up yet (EADDRNOTAVAIL)`, repeating | The address does not exist on this machine. | Normal while a VPN connects. Otherwise correct it. |
| `[meter] uncaught:` in the log | An unexpected error. The process keeps running. | Report it with the stack trace. |

## 13. Security model

There is no login on any port. Access is controlled by which address each port listens on, plus checks that keep websites out.

| Someone who can reach | Can do |
| --- | --- |
| The screen port | See usage, costs, agent names and balance. Reset today. |
| An agent port | Send requests upstream with their own key. See usage. Reset today. If the upstream needs no key, use it freely. |

- Defaults are loopback only. `ui.host` and `hosts` are the only settings that widen this.
- **Host check**, on every port (`hostAllowed()`). The `Host` header has to be an IP address, a name without a dot, a name ending in `.localhost`, `.local`, `.lan`, `.internal`, `.home.arpa` or `.ts.net`, or a name listed in `ui.host`, `hosts` or `allowHosts`. This stops a website that points its own domain at your machine (DNS rebinding). Never add a name the user does not own.
- **Reset check** (`fromOtherSite()`). A reset with an `Origin` other than the meter's own is refused.
- **Provider check** (`blindPost()`). A `POST` from a public website is only forwarded with an `Authorization` header or as `application/json`, because for those the browser asks the provider for permission first. This matters for providers without a key, such as Ollama. Web apps on a local address are not affected.
- These checks are about browsers. They are not a login, and a program on a network you opened up can simply not send those headers.
- Traffic to the meter is plain http, so the `Authorization` header is readable on the way. Across machines, use an encrypted private network.
- Never forward these ports to the internet.
- Request bodies are limited to `maxRequestMB` each. There is no limit on how many arrive at once.
- A key for the balance tile belongs in the environment. If you put one in a service file, make sure only the user can read that file. `install/token-meter.service` shows how with a separate file.

## 14. Known limits

| Limit | Consequence |
| --- | --- |
| A reply the client stopped is not counted. | The provider reports usage only at the end. It may still bill the part that was done, so the total is slightly too low. |
| `inFlight` holds one request. | With several agents streaming at once, `inFlight` names the newest, and can be `null` while another still runs. The screen keeps its own list from the events, so its live number adds up every agent. Two replies on the **same** port still share one estimate. Final totals are correct. |
| Streams without a usage chunk are not counted. | The total is too low for providers that ignore `include_usage`. |
| Only `/chat/completions` is counted. | No Anthropic Messages API and no OpenAI Responses API. |
| Holidays are not modelled. | DeepSeek treats Chinese public holidays as off peak, so cost is slightly too high on those days. |
| No limit. | The meter measures and can send alerts. It never stops a request. |
| Alerts only know metered traffic. | `daysLeft` is too high if something else uses the same balance. |

## 15. Changing the code

Rules of the project:

- No dependencies and no build step. Node 18 or newer.
- Never store or log keys, prompts or replies.
- Never store an estimate as a total.
- Old configs (flat `pricing`) and old day files (no `breakdown`) must keep working.
- Only ship prices that were checked on the provider's own page.
- Never commit `meter.config.json` or `data/`.
- Update this file, the guide, the README and AGENTS.md when behaviour changes.

Where to go for common changes:

| To change | Look at |
| --- | --- |
| Support another usage format | `addUsage()`, `parseSSELine()`, and `isChat` in `forward()` |
| Support another balance format | `getBalance()` |
| Add a config key | `DEFAULTS`, `loadConfig()`, then `setup.js` and the example file. Add it to `publicConfig()` only if the screen needs it, since anyone who can open the screen can read that. |
| Add an alert rule | `normalizeAlerts()`, then a check that calls `raise()` |
| Add something to the day files | `blankTotals()`, `loadToday()`, `dayRow()`. Give a missing value a default. |
| Add an event | `broadcast()` in the server, `connect()` in the screen |
| Change how the other numbers count | `countTo()` and `COUNT_TIME` in the screen |
| Change how the number moves | `ROLL_MIN`, `ROLL_MAX` and `ROLL_PER` in the screen |

After editing `meter.js`, restart the process. There is no hot reload.

## 16. Testing without spending money

This pretend provider needs no key. Save it **outside the repo** as `fake-provider.js`:

```js
// A pretend provider. Costs nothing, needs no key.
const http = require('http');

const USAGE = {
  prompt_tokens: 1000000, completion_tokens: 100000, total_tokens: 1100000,
  prompt_cache_hit_tokens: 900000,
};

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    console.log(req.method + ' ' + req.url);
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.endsWith('/user/balance')) return json({ balance_infos: [{ currency: 'USD', total_balance: '12.34' }] });
    if (req.url.endsWith('/credits')) return json({ data: { total_credits: 20, total_usage: 7.5 } });
    if (!req.url.endsWith('/chat/completions')) return json({ ok: true });

    const asked = JSON.parse(body);
    if (!asked.stream) return json({ choices: [{ message: { role: 'assistant', content: 'hello' } }], usage: USAGE });

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (n <= 10) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'some words ' } }] }) + '\n\n');
        return;
      }
      clearInterval(timer);
      if (asked.stream_options && asked.stream_options.include_usage) {
        res.write('data: ' + JSON.stringify({ choices: [], usage: USAGE }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
      console.log('stream finished');
    }, 200);
  });
}).listen(9911, '127.0.0.1', () => console.log('fake provider on http://127.0.0.1:9911'));
```

Test on a copy, never in the folder of a meter that is in use, because `data/` sits next to `meter.js`. From the repo folder:

```bash
mkdir /tmp/meter-test
cp -r meter.js ui /tmp/meter-test/
cat > /tmp/meter-test/meter.config.json <<'JSON'
{
  "ui": { "port": 9925 },
  "upstream": { "url": "http://127.0.0.1:9911" },
  "agents": [{ "id": "test", "port": 9923 }]
}
JSON
```

Run `node fake-provider.js` in one terminal and `node /tmp/meter-test/meter.js` in another. Then send one streamed request:

```bash
curl -N http://127.0.0.1:9923/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"test","stream":true,"messages":[]}'
curl -s http://127.0.0.1:9925/api/tokens
```

Expected: `today.tokens` is 1100000 and `today.requests` is 1. This config has no `pricing`, so the built in DeepSeek prices apply. The cost is 0.0777 off peak and 0.1554 at peak.

Worth checking after a change:

- streamed and non-streamed requests give the same totals
- the three breakdown costs add up to `cost`
- a model listed in `models` gets its own price, in any letter case
- a flat 1.0 `pricing` block still works
- a day file without `breakdown` still loads and keeps its totals
- today's total survives a restart
- hanging up in the middle of a stream closes the request at the provider, and `requests` does not go up
- a reset with `-H 'Origin: https://example.com'` gets a 403, and the Reset button still works
- with `/v1` in `upstream.url`, the provider never receives `/v1/v1/`
- with a day file from yesterday, `yesterdaySoFar` matches a hand count of its slots
- with `alerts.url` pointing at a small local server, each alert arrives once, and not again after a restart
- the screen has no console errors and no sideways scrolling at phone width

# AGENTS.md

Instructions for a coding agent setting up Token Meter on a user's machine.

If you are a human, this is still readable. It is the same setup the README describes, written as a checklist instead of prose.

## What this repo is

A metering proxy plus a live screen. It sits between the user's AI agents and any OpenAI-compatible API, counts tokens per agent per day, and serves a dashboard.

Two files matter: `meter.js` is the whole server, `ui/index.html` is the whole screen. No dependencies, no build step. Node 18 or newer.

This file is the setup checklist. For everything behind it (every config key, the request path, the API, a full diagnosis order, how to test without spending money) read `docs/REFERENCE.md`. If the user wants to understand the tool, point them to `docs/GUIDE.md`.

## Rules

Follow these. They are here because getting them wrong is either annoying or unsafe.

1. **Never move, print, or copy the user's API key.** The meter does not need it. Chat traffic carries the caller's own `Authorization` header straight through.
2. **Never set `ui.host` to `0.0.0.0` unless the user asks for it.** That puts the screen and its reset button on the local network with no password. If they ask, say plainly what it means once, then do it.
3. **Never commit `meter.config.json` or anything in `data/`.** Both are gitignored. They hold the user's own settings and usage numbers.
4. **Do not add dependencies.** Zero dependencies is a feature of this project. If you think you need a package, you do not.
5. **Change the base URL, nothing else.** When you edit the user's agent config, the API key, the model, and every other setting stay exactly as they were.
6. **Verify with a real request before you claim it works.** A running process is not proof. A number that moved is.

## Setup

### Step 1. Check the environment

```bash
node --version
```

Needs to be 18 or higher. If it is missing or older, stop and tell the user to install Node, then continue.

### Step 2. Find out what the user is actually running

Do not guess. Look.

Find their agent's configuration and read it. Common places:

- environment variables: `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `ANTHROPIC_BASE_URL`, anything ending in `_BASE_URL`
- `~/.config/<tool>/`, `~/.<tool>/`, `~/.<tool>rc`, `config.yaml`, `config.json`, `settings.json`
- a `.env` in the project they are working in
- the code itself, if they call an SDK directly: look for `base_url`, `baseURL`, `api_base`, `endpoint`

You are looking for two things:

- **the provider base URL**, for example `https://api.deepseek.com` or `https://api.openai.com/v1`
- **how many separate agents** the user wants counted separately

Ask the user only what you genuinely could not find.

### Step 3. Write the config

Either run `node setup.js` interactively, or write `meter.config.json` directly, which is usually cleaner when you already know the answers. Base it on `meter.config.example.json`.

```json
{
  "ui":       { "port": 8125, "host": "127.0.0.1", "title": "Live Tokens" },
  "upstream": { "url": "<the provider base URL you found>" },
  "pricing":  {
    "name": "<model name to show>",
    "default": { "inputMiss": 0.15, "inputCached": 0.003, "output": 0.60 }
  },
  "balance":  { "path": "/user/balance", "apiKeyEnv": "TOKEN_METER_API_KEY" },
  "agents": [
    { "id": "coder", "label": "Coding agent", "short": "CO", "color": "#0a84ff", "port": 8123 }
  ]
}
```

Rules for this file:

- One agent entry per agent. Every `id` unique, every `port` unique, and none of them equal to `ui.port`.
- `pricing` is dollars per **one million** tokens, for the model the user actually runs. Look it up on the provider's own pricing page rather than leaving an example in. It only affects the cost display, but a wrong number here is worse than an honest guess.
  - If the user is on DeepSeek, copy the whole `pricing` block from `meter.config.example.json`. It has the current model table and peak hours.
  - If the user runs more than one model at different prices, add a `models` entry per model. Keys are matched against the model name in the request, case insensitive, longest key first.
  - Only add `peak` if the provider really charges more at certain hours. When it is set, the `default` and `models` prices are the off peak ones.
  - The `pricing` block in the config replaces the built in one whole. It is not merged.
- Set `"balance": null` unless the provider is DeepSeek (`/user/balance`) or OpenRouter (`/credits`). Those are the only two balance shapes the meter reads.
- Leave `alerts` out unless the user asks for phone alerts. If they do, follow "Phone alerts" in the README, let the user choose the service, and run `node meter.js --test-alert`. The address is a secret: do not print it or put it anywhere but the config or the environment.
- Leave `ui.host` at `127.0.0.1`.
- Leave `hosts` out of every agent unless the user wants a second machine counted. If they do, add the exact address the other machine can reach, usually a VPN address. Never a wildcard, the meter refuses `0.0.0.0` there anyway. Tell the user that anyone who can reach that address can see their usage and reset it.

### Step 4. Start it

```bash
node meter.js
```

Startup prints one line per listener. Read them, then confirm the screen answers:

```bash
curl -s http://127.0.0.1:8125/api/config
```

You should get JSON listing the agents you configured. If the port was taken, the meter says so and exits. Pick another port and update the config.

### Step 5. Point the agent at the meter

Edit the config you found in step 2. Replace the provider URL with the agent's meter port:

```
https://api.deepseek.com     ->     http://127.0.0.1:8123
```

One agent per port. If there are two agents, each gets its own.

Leave the key alone. Leave the model alone. Restart whatever needs restarting for the change to take effect, and say which process you restarted.

### Step 6. Prove it works

Send a real chat request through the meter port:

```bash
curl -s http://127.0.0.1:8123/chat/completions \
  -H "Authorization: Bearer $YOUR_EXISTING_KEY_VAR" \
  -H "Content-Type: application/json" \
  -d '{"model":"<a model the user has access to>","messages":[{"role":"user","content":"say hi"}]}' \
  | head -c 400
```

Use a key variable that already exists in the user's environment. Do not paste a literal key into a command.

Then check that it was counted:

```bash
curl -s http://127.0.0.1:8125/api/tokens
```

`today.tokens` must be greater than zero, and `today.byAgent.<id>.tokens` must be greater than zero for the agent you tested. If the request succeeded but the count is still zero, the traffic did not go through the meter. Go back to step 5.

Then check the price was applied the way you meant. The meter's own log line for that request ends in `rate=<key>/<band> $<cost>`. Work out the cost by hand from `today.breakdown` (cached, uncached and output tokens) and your prices. If it does not match, the `pricing` block is wrong, not the meter.

Only after this passes: tell the user the URL, `http://localhost:8125`.

## What you have to build yourself

The repo deliberately ships nothing machine-specific. These are the pieces that depend on the user's setup, and they are your job:

**A background service.** The repo has `install/token-meter.service` as a systemd user unit template, and the paths in it are placeholders. On Linux, copy it to `~/.config/systemd/user/`, fix `WorkingDirectory` and `ExecStart` to the real clone path, then `systemctl --user daemon-reload && systemctl --user enable --now token-meter` and `loginctl enable-linger "$USER"`. On macOS, write a launchd plist in `~/Library/LaunchAgents/`. On Windows, create a shortcut to `node meter.js` in `shell:startup`, or register a scheduled task at logon. Pick the one that matches the machine and actually create the file.

**The edit to the user's own agent config.** Every tool names the setting differently. You read their config in step 2, so you know where it goes.

**A pricing block for their model.** Only DeepSeek's prices ship with the repo. For anything else, find the real numbers for the model they run.

**Counting a second machine, if they ask for it.** Add the other machine's reachable address to that agent's `hosts`, then point the agent on the other machine at `http://<that address>:<port>`. Verify from the other machine with the step 6 request.

**Anything about exposing the screen.** If they want it on a phone, that is `ui.host` plus their firewall plus their local IP, and the security note in the README applies.

Do not invent extra features. The project is small on purpose.

## Diagnosing

| What you see | What it means | What to do |
| --- | --- | --- |
| `port is already in use` | Another process holds it. | Change the port in `meter.config.json`. |
| Agent works, count stays at zero. | Traffic is bypassing the meter. | The base URL did not change, or the process was not restarted. Recheck step 5. |
| Meter logs the request, screen shows nothing. | Browser is on a stale page. | Hard reload `http://localhost:8125`. |
| Non-streamed requests count, streamed ones do not. | Provider stripped `stream_options.include_usage`. | Nothing to fix in this repo. Tell the user their provider does not report streamed usage. |
| Balance tile shows a dash. | No key in the env var, or an unrecognised response shape. | Set the env var, or set `"balance": null`. |
| `alert not sent` in the log | The service in `alerts` refused it or could not be reached. | Run `node meter.js --test-alert` and check the address. |
| The chip says "vs all of yesterday". | Yesterday was counted before the upgrade to 1.3. | Nothing to do. It fixes itself within a day. |
| Cost is off by exactly 2x at some hours. | `peak` is set for a provider without peak hours, or missing for one with them. | Fix `pricing.peak`. |
| Log says `rate=<pricing.name>/...` or `rate=default/...` for a model with its own price. | No `models` key matches that model name. | Add a key that is a substring of the model name. |
| Cache cards say "Share of tracked input". | Part of today was counted before the upgrade to 1.1. | Nothing to do. It is correct from the next day. |
| `not up yet (EADDRNOTAVAIL), retrying in 30s` | An address in `hosts` does not exist on this machine yet. | Normal while a VPN connects. If it never stops, the address is wrong. |
| `lists "0.0.0.0" in hosts` and the meter exits. | A wildcard in `hosts`. | Replace it with the exact address. |
| 403 with `token meter refused this` | The meter was opened under a public name it does not know, or a website sent the request. | If the name is the user's own, add it to `allowHosts`. |
| 413 from a meter port | The request is larger than `maxRequestMB`. | Raise it if the size is intended. |
| Log says `stopped by the client, not counted`. | The agent hung up before the reply was done. | Nothing, if the user pressed stop. Otherwise check the agent's own timeout. |
| `404 not found` from a meter port | You hit the screen path on a proxy port, or the reverse. | Screen is `ui.port`. Agent traffic is an agent port. |
| Upstream 502 in the log | The meter reached the provider and the provider failed. | Not a meter bug. Check the provider and the key. |

## Endpoint reference

Served on `ui.port`:

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/` | The dashboard. |
| GET | `/api/config` | Title, pricing name, agent list with colours, whether a balance is configured. |
| GET | `/api/tokens` | Current session and today totals, each with a `breakdown` of cached input, uncached input and output (tokens and cost), per agent too. Also the in-flight turn, tokens per minute, balance, `daysLeft`, `month` (cost so far and forecast), `yesterdaySoFar`, and `pricing`: the rate in force right now, in dollars per single token. |
| GET | `/api/tokens/history?days=N` | Per day rows plus a summary. Omit `days` or pass `all` for everything. |
| GET | `/api/tokens/stream` | SSE feed. Events: `hello`, `tick`, `reconcile`, `reset`, `dayroll`, `heartbeat`. |
| POST | `/api/tokens/reset` | Zeroes today and the session. Destructive, and there is no undo. Refused when another website sends it. |

Each agent port also answers `/meter/state`, `/meter/history`, `/meter/stream` and `POST /meter/reset`. Everything else on an agent port is proxied upstream.

## Reporting back

When you are done, tell the user, in a few lines:

- the screen URL
- which of their config files you edited, and the exact line you changed
- which port maps to which agent
- how it is set to start on boot, or that it is not
- the result of the step 6 verification, with the actual number you saw

If something is still broken, say which step failed and what the output was. Do not describe the setup as finished when the count never moved.

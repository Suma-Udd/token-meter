# Token Meter

A live token counter for any OpenAI-compatible API.

You point your AI agent at a local port instead of at your provider. The meter passes every request straight through and counts what comes back. A full screen dashboard shows the number growing in real time, what it cost, how today compares to yesterday, and a stacked chart of every day since you started.

One file, no dependencies, no build step, no account, no telemetry. Node 18 or newer is the only requirement.

![The main screen](docs/screenshot.png)

## Why

If you run agents all day, you have no idea what they are actually burning until the bill lands. Provider dashboards are delayed, they lump everything together, and they will not tell you that one background agent has quietly been eating 60 percent of your spend.

This sits in the middle and tells you. Per agent, per day, live.

## Quick start

```bash
git clone https://github.com/Suma-Udd/token-meter.git
cd token-meter
node setup.js
node meter.js
```

`setup.js` asks a few questions and writes `meter.config.json`. Then open **http://localhost:8125** and you have the screen.

Last step, the one that actually connects it. Wherever your agent is configured, change its base URL from your provider to the local port the meter printed on startup:

```
https://api.deepseek.com     ->     http://127.0.0.1:8123
```

Leave the API key exactly as it is. The meter never needs it and never stores it.

That is the whole setup. Send one message to your agent and the number moves.

Prefer to skip the wizard? Copy `meter.config.example.json` to `meter.config.json` and edit it by hand. The wizard writes the same file.

## Pointing your agent at it

The change is always the same: replace the provider URL with the meter port. Only the name of the setting differs.

**Environment variable, works for most SDKs and CLI tools**

```bash
export OPENAI_BASE_URL="http://127.0.0.1:8123"
```

**OpenAI Python or Node SDK**

```python
client = OpenAI(base_url="http://127.0.0.1:8123", api_key=YOUR_KEY)
```

**A YAML or JSON config file**

Look for a key named `baseUrl`, `base_url`, `api_base`, `endpoint`, or `host`, and put the meter port there.

**Two agents, two ports**

Give each agent its own port in `meter.config.json` and they show up as separate colours on the chart. That is the entire point of the split. One agent per port.

If your client insists on appending `/v1` itself, that is fine. Both `http://127.0.0.1:8123` and `http://127.0.0.1:8123/v1` work.

## What you get

**The main screen** is one big number: tokens today. It grows character by character while a response streams, then snaps to the exact official count the moment the provider reports it, flashing green or red for the difference. Under it sits a 14 day strip and a "vs yesterday" chip. Four tiles carry cost today, request count, tokens per minute, and your account balance if your provider exposes one.

**The history sheet**, opened by tapping History or the strip, has 7 day, 30 day and all time views, five summary cards, a stacked bar chart with a tooltip on every day, and a per day list going back to the day you started.

![The history sheet](docs/history.png)

**Reset** takes two taps, so a stray touch cannot wipe your count.

Everything lives in `data/usage-YYYY-MM-DD.json`, one small file per day. Plain JSON, yours, on your disk, going nowhere.

## Configuration

```json
{
  "ui": {
    "port": 8125,
    "host": "127.0.0.1",
    "title": "Live Tokens"
  },
  "upstream": {
    "url": "https://api.deepseek.com"
  },
  "pricing": {
    "inputMiss": 0.28,
    "inputCached": 0.028,
    "output": 0.42
  },
  "balance": {
    "path": "/user/balance",
    "apiKeyEnv": "TOKEN_METER_API_KEY"
  },
  "agents": [
    { "id": "coder",  "label": "Coding agent",   "short": "CO", "color": "#0a84ff", "port": 8123 },
    { "id": "writer", "label": "Research agent", "short": "RE", "color": "#ff9f0a", "port": 8124 }
  ]
}
```

| Key | What it does |
| --- | --- |
| `ui.port` | Where the screen is served. |
| `ui.host` | `127.0.0.1` keeps it on this machine. `0.0.0.0` lets other devices on your network open it. Read the security note first. |
| `ui.title` | The text in the corner and in the browser tab. |
| `upstream.url` | Your provider's base URL, the one you are replacing. A path like `/v1` on the end is fine. |
| `pricing` | Dollars per one million tokens. Only used for the cost figures, so a rough number is fine. Check your provider's pricing page. |
| `balance` | Optional. Set to `null` to hide the balance tile. |
| `agents[]` | One entry per agent. Each needs a unique `id` and a unique `port`. `label` and `color` are what you see. `short` is the two letter tag in the footer. |

Up to eight agents. Colours are assigned automatically if you leave `color` out.

### The balance tile

Only some providers expose an account balance, and none of them agree on the response shape. The meter understands the common ones. To use it, put your API key in an environment variable before starting:

```bash
export TOKEN_METER_API_KEY="your-key-here"
node meter.js
```

This is the only situation in which the meter reads your key, and it is entirely optional. Set `"balance": null` and the tile disappears.

## Keeping it running

**Linux, as a user service**

```bash
mkdir -p ~/.config/systemd/user
cp install/token-meter.service ~/.config/systemd/user/
# open the file and fix the paths if you cloned somewhere other than ~/token-meter
systemctl --user daemon-reload
systemctl --user enable --now token-meter
loginctl enable-linger "$USER"   # so it survives a logout
```

Logs with `journalctl --user -u token-meter -f`.

**macOS**

Same idea with a launchd plist, or just run it in a terminal tab you leave open.

**Windows**

Easiest is a shortcut to `node meter.js` in your Startup folder. Right click the shortcut, set "Run" to minimized.

## Putting the screen on a spare phone

This is what the layout was built for. An old phone on a stand, plugged in, showing the number all day.

1. Set `"host": "0.0.0.0"` in `meter.config.json` and restart.
2. Find your computer's local address, something like `192.168.1.40`.
3. Open `http://192.168.1.40:8125` on the phone and tap Fullscreen.

The page requests a screen wake lock, so it will not dim on browsers that support it. The layout is height aware and has been checked on wide phone screens, tablets in both orientations, and desktop.

## Security

The meter has no authentication of any kind. That is deliberate for something meant to run on your own machine, and it is the one thing to understand before you change a setting.

- The default binding is `127.0.0.1`, which means only your own computer can reach it. Leave it there unless you have a reason not to.
- The agent proxy ports are **always** bound to `127.0.0.1` and cannot be opened up from the config. Only the screen can be exposed.
- Setting `"host": "0.0.0.0"` puts the screen, including the reset button, on your local network with no password. Do that on your home network, not on a cafe network, and never forward the port to the internet.
- The meter does not need your API key for chat traffic. It forwards the caller's own `Authorization` header untouched and never writes it anywhere.
- Nothing leaves your machine except the requests your agent was making anyway.

## How it works

For each configured agent the meter opens a local port. A request arriving there is forwarded to your provider unchanged, with one exception: on a streamed chat completion it merges `stream_options.include_usage` into the body so the provider appends an exact usage chunk at the end.

While the response streams back, the meter tees it. It parses the `data:` lines as they pass, adds up the characters in `content`, `reasoning_content` and tool call arguments, and multiplies by roughly 0.3 to grow a live estimate. That estimate is only there so the number on screen moves while you wait.

When the stream ends, the official usage chunk lands. The meter throws the estimate away, records the exact count, and flashes the difference for about a second. The number you see is never a guess.

Non-streamed responses are simpler: it reads `usage` from the JSON body and records it.

Totals are written to disk every ten seconds and on every completed request, so a crash or a restart costs you nothing. At midnight the day rolls over, yesterday's file becomes a row in history, and every connected screen drops to zero together.

## Does it work with my setup

If your tool talks to a `/chat/completions` endpoint and lets you set a base URL, yes. That covers DeepSeek, OpenAI, OpenRouter, Groq, Together, Fireworks, DeepInfra, Mistral, local vLLM, LM Studio, Ollama, and most agent frameworks built on the OpenAI SDK.

It does not currently understand Anthropic's native Messages API, which uses a different endpoint and a different event shape. Route Claude through an OpenAI-compatible gateway and it works.

Requests that are not chat completions pass straight through, uncounted. Nothing breaks.

## Setting it up with a coding agent

If you use Claude Code, Cursor, Codex, Aider, Copilot or anything similar, the repo ships an `AGENTS.md` written for them rather than for you.

Point your agent at this repository and say:

> Read AGENTS.md and set up Token Meter for me.

It will read your existing agent config, work out which base URL to change, write `meter.config.json` with the right ports and prices, start the meter, verify a real request is counted, and hand you the URL. It will also do the parts this repo cannot ship, because they depend on your machine: the service file for your init system, the edits to your specific agent's config file, and a pricing block that matches the model you actually run.

`AGENTS.md` is a plain markdown file. You can read it yourself and follow it by hand.

## Troubleshooting

**The number never moves.** Your agent is still talking to the provider directly. Check the base URL actually changed, and watch the meter's terminal output. Every counted request prints a line. No lines means no traffic is arriving.

**"port is already in use".** Something else holds that port. Change it in `meter.config.json`, or stop the other process.

**Requests work but nothing is counted.** Your provider may strip `stream_options`, in which case there is no usage chunk to read. Try a non-streamed request. If that counts and streaming does not, that is the cause.

**The cost looks wrong.** The `pricing` block is a plain multiplication and defaults to whatever the setup wizard guessed. Put your model's real prices in and it will be right.

**The screen says "cannot reach the meter".** The page loaded from a stale tab or from a file, not from the meter. Open `http://localhost:8125` directly.

**Nothing shows in history.** History is built from `data/usage-*.json`. It fills in as days pass. On day one you will only see today.

## Contributing

Issues and pull requests are welcome. The whole thing is two files worth reading, `meter.js` and `ui/index.html`, both plain and commented. Keep it dependency free.

## License

MIT. Do what you like with it.

# How Token Meter works

This is the long, plain explanation. You do not need to know how to code to follow it.

If you only want to get it running, the [README](../README.md) is shorter. If you are a coding agent, or you want to change the code, read the [technical reference](REFERENCE.md) instead.

- [The short version](#the-short-version)
- [A few words you will see](#a-few-words-you-will-see)
- [What happens when your agent sends a message](#what-happens-when-your-agent-sends-a-message)
- [Why the number moves before the reply is done](#why-the-number-moves-before-the-reply-is-done)
- [How the cost is worked out](#how-the-cost-is-worked-out)
- [Reading the screen](#reading-the-screen)
- [What counts as a day](#what-counts-as-a-day)
- [Setting it up](#setting-it-up)
- [Setups that come up a lot](#setups-that-come-up-a-lot)
- [Your data and your key](#your-data-and-your-key)
- [Who can see it](#who-can-see-it)
- [What it does not do](#what-it-does-not-do)
- [When something looks wrong](#when-something-looks-wrong)
- [Questions people ask](#questions-people-ask)

## The short version

Your AI agent normally talks straight to a provider such as DeepSeek or OpenAI. Token Meter sits in between, on your own computer:

```mermaid
flowchart LR
    A[Your agent] -->|request| M[Token Meter]
    M -->|same request| P[AI provider]
    P -->|reply| M
    M -->|same reply| A
    M --> S[Live screen]
    M --> D[(One small file per day)]
```

Think of the electricity meter in a house. The power still comes from the power company and still goes to your lights. The meter just sits on the wire and counts what goes past.

Your agent gets the same reply it would have got without the meter. The meter reads how many tokens the provider says it used, works out what that cost, saves it, and shows it on a screen.

## A few words you will see

| Word | What it means here |
| --- | --- |
| **Token** | A small piece of text, often a few characters. AI providers bill by the token. |
| **Provider** | The company or program that runs the AI model. |
| **Agent** | Any program of yours that talks to a model: a coding tool, a chat bot, a script. |
| **Input** | Everything sent to the model. With an agent this usually includes the whole conversation so far, every single time. |
| **Output** | What the model writes back, including its hidden thinking if it has any. |
| **Cache hit** | Input the provider has seen very recently and can reuse. It is much cheaper. |
| **Cache miss** | Input the provider has to read fresh, at the normal price. |
| **Base URL** | The address your agent sends its requests to. This is the one setting you change. |
| **Port** | A numbered door on your computer. Each agent gets its own, such as `8123`. |

## What happens when your agent sends a message

1. **Your agent sends its request to the meter.** You told it to, by changing its base URL to something like `http://127.0.0.1:8123`. That address means "this same computer, door 8123".
2. **The meter knows which agent it was from the door.** Port 8123 is one agent, port 8124 is another. That is why two agents should never share a port. If they do, they are counted as one.
3. **The meter passes the request on to the provider.** Your API key travels along with it, exactly as your agent sent it. The meter makes one small addition: if the reply is going to arrive bit by bit, it asks the provider to say at the end how many tokens were used.
4. **The reply comes back through the meter.** Each piece goes to your agent as it arrives, and the meter reads along.
5. **The provider reports the real token count.** The meter takes that number, works out the cost, adds it to today's total and saves it.
6. **Every open screen updates.**

## Why the number moves before the reply is done

The provider only gives the real count at the very end. A long reply can take a minute, and a frozen screen would be boring and a bit useless.

So while the text is arriving, the meter makes a rough guess from its length, about 0.3 tokens per character, and the big number climbs along with it. When the official count arrives, the guess is thrown away and the real number takes its place.

**The total that gets saved is never a guess.** It always comes from the provider.

The guess only covers the reply, because that is all the meter can see growing. The input is added at the end, and for an agent with a long conversation the input is usually far bigger than the reply. So a jump at the end is normal. It is not a mistake being fixed.

If the reply itself came out quite different from the guess, the number glows for about a second: green for more than guessed, red for less. Red does not mean something broke. Small differences do not glow at all.

## How the cost is worked out

Every request is split into three parts, because providers charge a different price for each:

- input that was **cached** (cheap)
- input that was **not cached** (normal price)
- **output** (usually the most expensive per token)

Each part is multiplied by its own price, and the three are added up.

Here is an example, using the DeepSeek Flash off peak prices that ship with the repo. An agent sends 100,000 tokens of input, 95,000 of them cached, and gets 2,000 tokens back.

| Part | Tokens | Price per 1 million | Cost |
| --- | ---: | ---: | ---: |
| Cached input | 95,000 | $0.003 | $0.000285 |
| Uncached input | 5,000 | $0.15 | $0.000750 |
| Output | 2,000 | $0.60 | $0.001200 |
| **Total** | **102,000** | | **$0.002235** |

The cached part is 93% of the tokens but only about 13% of the cost. That is why a day with a huge token count can still be cheap, and why the screen shows the three parts separately.

Some more things worth knowing:

- **The meter does not know prices by itself.** It uses the ones in your config file. Wrong prices there mean wrong costs on screen. The token counts stay right either way.
- **Different models can have different prices.** You can list them, and the meter picks the right one from the model name in each request.
- **Some providers charge more at busy hours.** DeepSeek does. The meter can handle that, and it uses the price from when the request was **sent**, even if the reply finishes after the price changed.
- **It is a close calculation, not your bill.** Discounts, taxes, holidays and price changes are not included. Your provider's invoice always wins.

## Reading the screen

![The main screen](screenshot.png)

From top to bottom:

- **The dot in the corner** pulses while a reply is streaming.
- **The big number** is all tokens today, input and output, all agents together. Its digits turn like the ones on a real counter.
- **The line under it** says what is going on: `idle`, which agent is streaming, `reconnecting`, `reset` or `new day`.
- **"vs yesterday by now"** compares today with what yesterday had reached at the same time of day. If it says "vs all of yesterday", the meter does not know that yet, because yesterday was counted by an older version. It then compares with the whole day, so in the morning it will nearly always point down.
- **The small bars** are the last 14 days that have data. They are squashed a bit so quiet days stay visible next to huge ones. For true proportions, look at the chart in History.
- **Cost today** and **Requests** are what they say. The small line under the cost is what this month has cost so far, and where it ends up if you keep spending like you did in the last 7 days. One message to an agent can cause many requests, because agents often call the model again after every tool they use.
- **Tokens / min** adds up the requests that finished in the last 60 seconds. It drops back to 0 when nothing finishes for a minute.
- **Balance** is the money left in your account, if your provider offers that and you set it up. Under it is roughly how long it will last at your average of the last 7 days. It is an estimate: one unusually busy day can change it.
- **Where today's money went** splits today's cost into cached input, new input and output. Tap it to see the tokens behind each part and your default model's prices at this moment. The bar is about cost, not tokens: by tokens it would be nearly one colour, because cached input is most of them.
- **The bottom row** shows today's tokens per agent.

**History** opens a second view with 7 days, 30 days or everything, a bar per day coloured by agent, and a list of every day. Hover over a bar or touch it to see its numbers.

**Night** is for a screen that stays on in a dark room. Tap it and everything disappears except the number, and that turns dim. When an agent starts, or you touch the screen, it all comes back, and it goes dark again after a minute with no work and no touch. If an agent is working when you tap it, a short line says so, and it goes dark a minute after that agent is done. The number moves a little every minute so it cannot burn into the display. While night is on the button is white and says **Night on**. Tap it again to turn it off. Every device remembers its own choice.

**Reset** sets today back to zero. It asks you to tap twice. There is no undo, but earlier days are not touched.

**Fullscreen** is for an old phone or tablet on a stand. An iPhone has no full screen for web pages, so there tap **Share**, then **Add to Home Screen**, and open it from the new icon. The page fits phones, tablets and monitors, upright and on their side. The page also asks the device not to go to sleep, but browsers only allow that on `localhost` or over https. On a phone that opens a plain `http://192.168...` address, set the phone's own screen timeout to never instead.

## What counts as a day

A day starts and ends at **midnight UTC**, not at your local midnight. For example:

| Where you are | When the counter goes back to zero |
| --- | --- |
| New York, winter | 19:00 |
| London, winter | 00:00 |
| Berlin, winter | 01:00 |
| Berlin, summer | 02:00 |
| India | 05:30 |
| Tokyo | 09:00 |

At that moment the finished day is saved into history and every open screen drops to zero. A reply that is still running is counted on the new day once it finishes.

If the meter restarts during the day, today's total is still there.

## Setting it up

You need [Node.js](https://nodejs.org) 18 or newer. Nothing else gets installed.

**1. Download it and answer a few questions.**

```bash
git clone https://github.com/Suma-Udd/token-meter.git
cd token-meter
node setup.js
```

The setup asks for your provider, your prices, how many agents you have and what to call them. Give each agent a different name, since the meter will not start with two the same. Press enter to accept a suggestion.

**2. Start it.**

```bash
node meter.js
```

It prints the address of the screen and of each agent's port. Leave this window open. Closing it stops the meter, and **your agents cannot reach their provider through it while it is stopped**. Once you are happy with it, set it to [start by itself](../README.md#keeping-it-running).

**3. Open the screen** at `http://localhost:8125`. It will say 0.

**4. Point your agent at the meter.** Find the base URL in your agent's settings and swap it:

```
before:  https://api.deepseek.com
after:   http://127.0.0.1:8123
```

Leave the API key and the model as they are. Restart the agent if it only reads its settings on startup.

**5. Send your agent one message.** The number should move and a line should appear in the meter's window. If both happen, you are done.

To go back at any time, put the old base URL back. Nothing else was changed.

Want a coding agent to do all this for you? Tell it: *"Read AGENTS.md and set up Token Meter for me."*

## Setups that come up a lot

**Two or more agents.** Give each its own entry and its own port in `meter.config.json`, and point each at its own port. Every agent gets a colour. All of them use the same provider, because one meter talks to one provider.

**Two providers.** Make a second copy of the folder with its own config and different ports, and run both. You get two screens.

**The same agent on two computers.** Run the meter on one of them and let the other reach it over a private network such as Tailscale. See [counting a second machine](../README.md#counting-a-second-machine), and read [who can see it](#who-can-see-it) first.

**An old phone as a display.** See [putting the screen on a spare phone](../README.md#putting-the-screen-on-a-spare-phone).

**A message on your phone when money runs low.** The meter can warn you when your balance is nearly used up, or when an agent suddenly spends much more than it normally does. It is off until you set it up, which takes about two minutes with a free app. See [phone alerts](../README.md#phone-alerts).

**A model running on your own computer.** This works too, for example with Ollama. The setup puts all prices at zero, so you only see tokens.

After any change to `meter.config.json`, restart the meter. It only reads the file when it starts.

## Your data and your key

**What is saved:** token counts, costs and request counts, and how they were spread over the day, one small readable file per day in the `data` folder. If you use alerts, also when the last one was sent.

**What is never saved:** your prompts, the replies and your API key. They pass through the meter's memory on the way and are not written down.

The meter's window also prints one line per counted request, with the time, agent, model name, token counts and cost. If you run it as a background service, your system may keep those lines in a log.

**Your key** goes from your agent, through the meter, to your provider. The one exception is the balance tile. If you want it, you give the meter a key in an environment variable, and it is only used to ask for your balance.

**Nothing goes anywhere else**, unless you turn on alerts. Then the text of each alert, with the agent's name and the amounts, goes to the service you picked. No account, no tracking, and the screen loads nothing from the internet.

To back up your history, copy the `data` folder. To erase it, stop the meter and delete the folder.

## Who can see it

There is no password. With the normal settings only your own computer can connect to the meter, which is why that is fine for most people.

Two settings let other devices in. Know what each one opens before you use it:

- **`ui.host` set to `0.0.0.0`** lets anyone on your network open the screen, see your usage and your balance, and press Reset.
- **`hosts` on an agent** lets anyone who can reach that address send requests through the meter, and also see your usage and reset it. To send requests they need their own API key, unless your provider does not ask for one, as with a local model. Then they can use your model for free.

Also, the connection between your agent and the meter is not encrypted. On one computer that does not matter. Between two computers it does, because your API key travels on it. Use a private network that encrypts traffic, such as Tailscale, and never open these ports to the internet.

Websites you visit are kept out. A page open in your browser cannot reset your count or read your usage, because the meter checks where such a request comes from. It also only answers to local names and addresses. If you open it through a domain name of your own, add that name to `allowHosts` in the config.

## What it does not do

- **It does not limit anything.** It counts spending, and it can warn you. It will not stop an agent that spends too much.
- **It does not see traffic that skips it.** If an agent still uses the provider's own address, the meter knows nothing about it.
- **It does not look backwards.** Counting begins when you start using it.
- **It does not count a reply you stopped.** If you press stop in your agent, the meter hangs up on the provider too, so the rest is not written at your cost. But the provider only reports the token count at the end, so for a stopped reply there is no real number to save. You may still pay for the part that was already done, which makes your bill slightly higher than the meter says.
- **It does not understand Anthropic's own API format.** It needs the OpenAI style that most providers offer. Claude works through a gateway that speaks that style.
- **It only counts chat.** Embeddings, images and so on still work, they are just not counted.

## When something looks wrong

Look at the meter's own window first. Every counted request prints a line there, so it tells you which half of the problem you have.

**No line appears when your agent works.** The agent is not going through the meter. Check that you changed the right setting and restarted the agent.

**A line appears but the screen does not move.** Reload the page.

**Your agent says it cannot connect.** The meter is not running, or the port is wrong. If your agent runs inside a container such as Docker, `127.0.0.1` means the container and not your computer, so it needs a different address.

**Your agent works, but only some requests are counted.** Your provider may not report usage for replies that arrive bit by bit. The meter never makes up a number, so it counts nothing for those.

**You see "token meter refused this".** The message says why. Usually you opened the meter through a domain name it does not know. Add the name to `allowHosts` in `meter.config.json` and restart.

**The cost is wrong.** Compare the prices in `meter.config.json` with your provider's price page. They must be per **one million** tokens. If you left the `pricing` part out completely, the meter is using DeepSeek's prices.

**The count went to zero.** Either it was midnight UTC, or someone pressed Reset. The meter's window says which: `day rolled` or `counters reset`.

**"Port is already in use."** Something else has that door, maybe a second copy of the meter. Close it or pick another number.

There are more in the [README](../README.md#troubleshooting) and in the [technical reference](REFERENCE.md#12-diagnosing).

## Questions people ask

**Does it slow my agent down?**
It is one extra step inside your own computer, and pieces of the reply are passed on as they arrive. Next to the time a model needs to answer, you should not notice it.

**Does it change the answers?**
No. The model gets the same messages and settings, and your agent gets the same reply, plus a small usage note at the end that nearly all tools understand.

**What if the meter crashes?**
Your agents lose their connection until it runs again. Today's total is saved after every counted request, so at most you lose a request that was still running.

**Why does my provider show a different number?**
Usually the time zone, traffic that did not go through the meter, or another computer using the same key.

**Why are there millions of tokens after a few messages?**
Agents send the whole conversation again with every step. Look at the cache hit card. Most of it is probably cheap cached input.

**Can I rename an agent?**
Change `label` whenever you like. Leave `id` alone, because history is stored under it. If you change the `id`, the day totals stay, but the old agent's share no longer shows up under any name.

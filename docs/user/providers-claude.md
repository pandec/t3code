# Claude

T3 Code drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. T3 Code installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. T3 Code never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into T3 Code.
- **Sign-in method**: Choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Do it in a terminal instead**. See [provider setup](./install.md#providers).

## Multiple accounts and presets

Use one shared Claude config directory and a shadow config directory for each additional account. Accounts then share sessions and configuration while each keeps its own login.

Keep the first account in `~/.claude` and log in with that path set explicitly. On macOS, Claude Code keys credentials by the exact `CLAUDE_CONFIG_DIR` value, so an unset variable and an explicit `~/.claude` use different keychain slots:

```bash
CLAUDE_CONFIG_DIR=~/.claude claude auth login
mkdir -p ~/.claude-t3/personal
CLAUDE_CONFIG_DIR=~/.claude-t3/personal claude auth login
```

Use `CLAUDE_CONFIG_DIR` for each login. Changing `HOME` can hide your keychain credentials. In **Settings → Providers**, set **Config folder** on the first instance, then choose **Add provider** for the second.

| Instance        | Config folder | Shadow config dir path  |
| --------------- | ------------- | ----------------------- |
| Claude Work     | `~/.claude`   | Leave empty             |
| Claude Personal | `~/.claude`   | `~/.claude-t3/personal` |

- Both instances must use the same **Config folder**. Choose a separate folder outside it for **Shadow config dir path**. T3 Code sets `CLAUDE_CONFIG_DIR` to that shadow folder and links sessions, skills, agents, commands, global settings, and `CLAUDE.md` back to the shared folder. Each account keeps its own credentials.
- MCP server registrations and per-project prompt history live in each account's `.claude.json`, so `claude mcp add` changes do not carry across accounts.
- Switch between instances with the same **Config folder** to resume the conversation on the other account. For isolated sessions, use a different **Config folder** and leave **Shadow config dir path** empty. Switching to an isolated instance or changing the original config folder continues the thread from a summary.
- Sign in on the environment's machine, even when adding the account from mobile. An empty **Config folder** uses the environment's `CLAUDE_CONFIG_DIR` or, by default, `~/.claude`.
- Put API keys and endpoint overrides for named presets in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Worktree moves

When Claude enters or leaves a worktree during a session, the thread follows it: its branch and workspace switch to that checkout, and later turns, including after a restart, start there. The thread only follows into an existing checkout of the project's repository.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window. The context meter then counts up to the point where Claude compacts, and turns red only past it.
- **One long thread**: In a thread's model options, set **Auto-compact** to **Full 1M** to let that conversation fill a 1M window before Claude compacts it, at about 967k tokens. It overrides **Auto-compact after** for that thread only. New threads and delegated tasks start on **Default**, and a fork keeps the choice. Opus 4.6 and Sonnet 4.6, where you pick the context window yourself, don't have it. Switching the thread to a model without the option and back returns it to **Default**. It doesn't turn compaction back on if you disabled it in Claude's settings.
  - Changing it keeps the conversation. If **Auto-compact after** is empty, going back to **Default** restarts Claude with your next message, so finish or stop its background commands first.
- **Background compaction** in **Settings → Labs** lets T3 prepare a summary on a copy of the conversation. Each summary [counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled), even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's settings to skip background summaries while keeping automatic and manual compaction. While a server the agent started is running, such as a dev server or a database, Claude compacts the conversation in place, because switching to the copy would stop that server.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history; the choice holds for that thread until the message is sent. `Cmd+Enter` (`Ctrl+Enter`) sends once with the chip's other choice. To start every old thread on **Keep**, set **Settings → Chat → Old thread send** to **Full history**.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.
  - **Scheduled tasks**: After a task continues a thread, T3 Code sends `/compact` right away when the next scheduled run in the same conversation comes after the cache expires. Runs started by a webhook do not trigger this. **Never** turns this off.

## Steering, usage limits, and tasks

- **Steering**: When you steer, T3 immediately asks Claude to move eligible shell commands and subagents to the background. Claude can then read your message while the work continues. The thread keeps waiting for the moved work. Other tools may need to finish first. If Claude exits or drops the message, T3 queues it for the next turn.
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses T3 Code's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- T3 Code looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If T3 Code does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
- Turning off **Settings → Browser → Agent browser access** only stops T3 Code from turning it on automatically. Your explicit Claude in Chrome settings still apply. Project settings cannot turn it on.
- Claude acts on sites under your normal Claude permissions. Your permission mode and rules decide when it asks first.

## OpenRouter and local routers

Create a separate Claude instance with an isolated config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) for compatibility requirements.

For a local router, add a separate Claude instance and set **Config folder** to an isolated folder. Run the router where the environment can reach it. For [Claude Code Router](https://github.com/musistudio/claude-code-router), use `~/.claude_router_home` and run these commands on the environment's machine.

```bash
mkdir -p ~/.claude_router_home
ccr start
ccr activate
CLAUDE_CONFIG_DIR=~/.claude_router_home claude auth login
```

Copy the endpoint and credential variables printed by `ccr activate` into the instance's **Environment variables**. Mark credentials sensitive. T3 Code may start without reading your shell startup files.

To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub, change both settings.

1. Add `t3-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites T3 Code's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.

## Show CLIProxyAPI usage

A Claude instance that authenticates to a gateway with a bearer token does not report subscription quota. For CLIProxyAPI, open the instance in **Settings → Providers** on web or desktop. Turn on **Show in Usage**. Under **Usage source**, turn on **Meter usage from a CLIProxyAPI gateway**.

- Leave **Management URL** empty to use the origin of `ANTHROPIC_BASE_URL`, or enter the gateway's management endpoint.
- Enter the gateway's management API key under **Management key**. T3 Code stores it as a server secret. Changing the management URL clears the saved key.

The usage meter then lists pooled Claude and Codex accounts with priority and cooldown state, marking the account serving the thread's session as **current** and the gateway's pick for a new session as **next**. Gateway threads hide direct-account rows, and direct threads hide gateway rows. A rejected management key pauses probes for 10 minutes; CLIProxyAPI bans an IP for 30 minutes after five rejected keys.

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

Always use `CLAUDE_CONFIG_DIR`, not `HOME`. Then add the accounts with **Add provider** in **Settings → Providers**:

| Instance        | CLAUDE_CONFIG_DIR path | Shadow config dir path  |
| --------------- | ---------------------- | ----------------------- |
| Claude Work     | `~/.claude`            | Leave empty             |
| Claude Personal | `~/.claude`            | `~/.claude-t3/personal` |

- Both instances must use the same **CLAUDE_CONFIG_DIR path**. T3 Code prepares the shadow directory so the accounts share sessions, skills, agents, commands, global settings, and `CLAUDE.md` while credentials stay separate.
- MCP server registrations and per-project prompt history live in each account's `.claude.json`, so `claude mcp add` changes do not carry across accounts.
- Existing threads can switch between instances that share their **CLAUDE_CONFIG_DIR path**; the next turn resumes the conversation on the other account. Switching to an isolated instance (different config path, no shadow directory), or switching a conversation that started before you changed its instance's config path, continues the thread from a summary instead.
- On mobile, **Add Claude account** sets only the config folder; add the shadow config directory from web or desktop. The login itself still happens on the environment's machine.
- Put API keys and endpoint overrides for named presets in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Worktree moves

When Claude enters or leaves a worktree during a session, the thread follows it: its branch and workspace switch to that checkout, and later turns, including after a restart, start there. The thread only follows into an existing checkout of the project's repository.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window.
- **Background compaction** in **Settings → Labs** lets T3 prepare a summary on a copy of the conversation. Each summary [counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled), even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's settings to skip background summaries while keeping automatic and manual compaction. While a server the agent started is running, such as a dev server or a database, Claude compacts the conversation in place, because switching to the copy would stop that server.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history; the choice holds for that thread until the message is sent. `Cmd+Enter` (`Ctrl+Enter`) sends once with the chip's other choice. To start every old thread on **Keep**, set **Settings → Chat → Old thread send** to **Full history**.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.
  - **Scheduled tasks**: A task that continues the same thread sends `/compact` right after its run when neither it nor another task continues the thread before the cache expires. **Never** turns this off.

## Steering, usage limits, and tasks

- **Steering**: When you steer, T3 immediately asks Claude to move eligible shell commands and subagents to the background. Claude can then read your message while the work continues. Other tools may need to finish first. If Claude exits or drops the message, T3 queues it for the next turn.
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment → Variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Claude in Chrome

When the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) is installed in a common Chrome, Edge, Brave, or other Chromium browser profile on the machine that runs Claude, new Claude sessions start with Claude in Chrome on. Ask Claude to use your browser when a task needs your signed-in sites. Claude still uses T3 Code's own browser for normal preview work.

- You need a direct Anthropic `/login` plan. The extension must be on and signed in to the same Claude account. Claude Code keeps Chrome off for API keys, `setup-token`, Bedrock/Vertex, WSL, and organizations that block it. The first connection can ask you to restart your browser.
- T3 Code looks for the extension only on the machine that runs Claude. Claude Code picks the browser it connects to.
- If T3 Code does not find your browser profile, add `--chrome` to **Launch arguments**.
- To turn it off, add `--no-chrome` to **Launch arguments**. You can also set `CLAUDE_CODE_ENABLE_CFC=0` in the instance's **Environment → Variables** or in your user or managed Claude settings. Or turn off **Enabled by default** in Claude Code's `/chrome` menu.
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

A local router uses an ordinary Claude instance with an isolated config directory and the router's endpoint and credential variables (marked sensitive) in **Environment variables**. The router must run where the environment can reach it. For [Claude Code Router](https://github.com/musistudio/claude-code-router), authenticate the directory first, then copy the variables that `ccr activate` exports into the instance rather than relying on shell startup files:

```bash
mkdir -p ~/.claude_router_home
ccr start
ccr activate
CLAUDE_CONFIG_DIR=~/.claude_router_home claude auth login
```

## Show CLIProxyAPI usage

A Claude instance that authenticates to a gateway with a bearer token does not report subscription quota. If the gateway is [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), configure **Usage source** on the instance:

- Leave **Management URL** empty to use the origin of `ANTHROPIC_BASE_URL`, or enter the gateway's management endpoint.
- Enter the gateway's management API key under **Management key**. T3 Code stores it as a server secret.

The usage meter then lists pooled Claude and Codex accounts with priority and cooldown state, marking the account serving the thread's session as **current** and the gateway's pick for a new session as **next**. Gateway threads hide direct-account rows, and direct threads hide gateway rows. A rejected management key pauses probes for 10 minutes; CLIProxyAPI bans an IP for 30 minutes after five rejected keys.

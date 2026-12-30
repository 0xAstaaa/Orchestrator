<img src="web/icon.svg" width="96" alt="">

# Orchestrator

[![Tests](https://github.com/0xAstaaa/Orchestrator/actions/workflows/test.yml/badge.svg)](https://github.com/0xAstaaa/Orchestrator/actions/workflows/test.yml)

Give it one coding task. One AI rewrites and splits it, your coding agents work on their parts at the same time while you watch, and you decide whether the result goes into your project.

It works with Claude Code, Codex, DeepSeek, Kimi, OpenCode, Gemini, Qwen Code, and any other agent that runs from the command line. It uses the programs and sign-ins you already have.

![A supervised team working on one task](docs/working.gif)

You need only [Node.js](https://nodejs.org) 22 or newer and [Git](https://git-scm.com), and at least one coding agent.

## Open it

Run it without installing anything:

```
npx github:0xAstaaa/Orchestrator
```

Or clone it, then double-click `Orchestrator.cmd` on Windows, or run this in its folder on any system:

```
node bin/orchestrate.mjs
```

Your browser opens at http://127.0.0.1:4317. Keep the terminal window open; closing it stops the agents.

## Agents

Your agents are listed in a config file, made on first use:

- Windows: `%USERPROFILE%\.orchestrator\config.json`
- macOS and Linux: `~/.orchestrator/config.json`

**Edit config** on the **Agents** page opens it. Changes count as soon as you save. For agents Orchestrator knows, the name is enough. Their programs are found by themselves, in the newest version on your computer:

```json
{
  "agents": {
    "claude": {},
    "codex": {},
    "deepseek": {},
    "kimi": {}
  }
}
```

| Name | Runs | You need |
|---|---|---|
| `claude` | Claude Code | a sign-in |
| `codex` | Codex | a sign-in |
| `deepseek` | DeepSeek's models in Claude Code's program | the program, and `DEEPSEEK_API_KEY` |
| `kimi` | Kimi Code CLI | a sign-in |
| `kimi-api` | Kimi's models in Claude Code's program | the program, and `MOONSHOT_API_KEY` |
| `opencode` | OpenCode, with every service set up in it | OpenCode |
| `gemini` | Gemini CLI | a sign-in |
| `qwen` | Qwen Code | a sign-in |

Keys are read from environment variables. Set one like this, then start Orchestrator again:

```powershell
[Environment]::SetEnvironmentVariable('DEEPSEEK_API_KEY', 'your key', 'User')
```

`node bin/orchestrate.mjs doctor` shows each agent, where its program was found, and what is missing.

### Add any other agent

Describe how its program does one task and exits:

```json
"my-agent": {
  "name": "My Agent",
  "command": "my-agent",
  "args": ["run", "--yes", "--json"],
  "readArgs": ["run", "--read-only", "--json"],
  "modelArgs": ["--model", "{model}"],
  "models": { "command": ["models", "list"] },
  "about": "Good at user interfaces."
}
```

| Setting | Meaning |
|---|---|
| `command` | The program's name, or its full path. Left out, the agent's name is used. |
| `args` | The words that make it do one task without asking questions. The task is sent as input, or put where you write `{prompt}`, or saved to a file whose path replaces `{promptFile}`. |
| `readArgs` | The same, but not allowed to change files. Without it, the agent cannot make plans. |
| `modelArgs`, `effortArgs` | Added when you choose a model or thinking effort. `{model}` and `{effort}` are replaced. |
| `models` | A list of names, or `{ "command": [...] }` for the words that make the program print them. |
| `modelsUrl` | An address that lists the models of a service, instead of `models`. |
| `settings` | The words that make the program print its settings as JSON, so a missing `model` is noticed before a task starts. |
| `login` | The words that start its sign-in, for the **Sign in** button. |
| `about` | What it is good at. The planner reads this when it shares out the work. |
| `env` | Environment variables for it. `${NAME}` is replaced by the value of that variable. |
| `skills` | Extra folders with skills, such as `["~/.my-agent/skills"]`. |
| `permissions` | For Claude and Codex: `safe`, `commands` or `full`. See below. |
| `sandbox` | `true` runs it in a Docker container. See below. |
| `color` | Its colour in the app, such as `"#2f9e6e"`. |
| `preset` | Start from a known agent, for example to have OpenCode twice with different names. |
| `enabled` | `false` keeps the entry but does not use it. |

A service that offers Claude's interface can run in Claude Code's program: use `"engine": "claude"` with `"key": "${YOUR_KEY}"` and `ANTHROPIC_BASE_URL` in `env`. It gets its own settings folder and never sees your Claude sign-in.

### Permissions

A task keeps the permissions it started with. When you change them later, stop the task and press **Continue**: the app asks whether the new ones should count. This can only be done at the computer, not from your phone.

The **Agents** page shows what each agent may do with files, commands and the internet, and lets you change it for every new task. To change it for one task only, open the agent's button on the **New task** page. That choice is not remembered, and follow-ups start without it.

| Level | Claude, and services in its program | Codex |
|---|---|---|
| **Safe** (standard) | Edits its own copy. No commands, no internet. | Edits its own copy and runs commands in its sandbox. On Windows the sandbox stops most programs from using the internet, but not all. |
| **Commands and internet** | Runs any command without asking. Commands can reach every file you can. | The same sandbox, with the internet. On Windows that works for npm, Node and Python, but not for curl, git or PowerShell. |
| **Full access** | Bypasses every permission check. | No sandbox and no checks. |

In the config: `"claude": { "permissions": "full" }`, with `safe`, `commands` or `full`. In the terminal, for one task: `--claude-permissions full`.

Full access means an agent can change or delete anything you can, by mistake or because a file it read told it to. Use it for projects and tasks you trust. Planning and cross-checks can only read, at every level.

Other programs, such as OpenCode and Kimi, follow their own rules and count as full access, unless you run them in a container:

### Run agents in a container

Agents like Kimi, OpenCode, Gemini, Qwen Code and ones you add can run commands with your normal permissions. With `"sandbox": true` they run in a Docker container instead, which sees only a copy of its own part, the skills it uses and the files you attached:

```json
"opencode": { "sandbox": true }
```

You need [Docker](https://www.docker.com), and once, in this folder:

```
docker build -t orchestrator-agents docker
```

The image has OpenCode, Kimi, Gemini and Qwen Code. For another program, make your own image and name it: `"sandbox": { "image": "my-image" }`. Each agent signs in inside its container, with the **Sign in** button, and keeps that sign-in in a Docker volume of its own. It can still use the internet. Claude's program and Codex do not need this: see [Safety limits](#safety-limits).

### Models

Each agent is asked for its own list, so new models appear by themselves once its program is up to date. Choose the model and thinking effort for each agent when you start a task. With **Automatic for each part**, the planner picks a fast model for simple parts and a strong one for hard parts, from the agent's own list. You see its choice in the plan. **Another model** takes a name that is not on the list.

### Change the agent or its model

The arrows next to a part's title open a small window, also while the part is being worked on. Choose who goes on, and with which model. The commits stay, and only the step it was doing starts again. A model counts for that part, or for everything that agent still does in this task. The supervisor and the planner can be changed the same way.

### Accounts and usage

Claude and Codex can have several accounts, each with its own settings folder. **Sign in** opens the official sign-in in a separate window; this app never sees your password. Only add accounts that are your own. The **Agents** page shows how much of each limit is used and when it resets.

When a limit is reached, the task pauses and keeps the work done so far. You can let another agent finish that part, wait for the reset, or stop that part. It does not jump to another account by itself, because OpenAI's terms forbid getting around rate limits.

**When a plan is used up,** another agent of the task goes on by itself from the last commit, also at night. You are asked only when none is left. Switch this off in Options to be asked every time.

### When an agent cannot go on

The same happens for other reasons that stop an agent:

- **Its safety check refuses the work.** Some services flag security work, even when it is yours to do. The part goes to another agent at once, and does not come back to the one that was flagged, also after **Continue**. You can still choose that agent yourself.
- **It goes silent,** 25 minutes without a sign of life. The part goes to another agent at once.
- **It breaks off.** It is started again once from its last commit, because many errors pass. After the second time another agent goes on.

This also counts for the planner, the supervisor and the agents that check the result. When every agent has tried, you are asked, and you see what stopped each one. The next agent gets the same instructions, word for word: nothing is rewritten to get past a safety check, and the rules of each service still count. If a service flags work that you are allowed to do, ask it for access. The message in the task usually says where.

### Which agent is worth it

The **Agents** page counts, for each agent, how many parts it did, how many failed, how often its work passed the first cross-check, how often you picked its version, and the time and tokens it needs for a part. The planner sees these numbers too, once an agent has done three parts, and gives work to the one that does better. Each task shows its own numbers under **Time and tokens**. Not every program reports its tokens.

## What happens in a task

![The plan, which you can change before anything starts](docs/plan.png)

1. You describe the task and choose a folder. Paste, drop or attach pictures and other files that belong to it. Any folder works, even an empty one. You can leave agents out of a task.
2. The planner reads the project. When the task is unclear, it asks you up to three short questions first, or decides itself if you prefer. Then it proposes 1 to 4 parts. You can change any part, give it to another agent, remove parts, or ask for a different plan. The plan also shows the setup, build and test commands it found, which you can change or empty. For web pages it also names the command that starts the project and the page to look at. Nothing is touched until you accept it.
3. Each part starts as soon as the parts it needs are done. If the plan has a build check, it runs first, and an agent gets one try to repair what it finds. Each agent works in its own copy of the project, on its own branch named after the agent and its part, such as `kimi-dark-mode`. After each step it makes a described git commit. You see its messages, files, commands and commits live, and can send it a message. It reads the message at its next commit, or right after it finishes. You can also change who does a part, before it starts or in the middle of it: the arrows next to its title give it to another agent, or to the same agent with [another model](#change-the-agent-or-its-model). The work so far is kept.
4. The parts are combined. When two of them changed the same lines, an agent makes one version of both. If a part stops early, it is started again once from its last commit. If that fails too, another agent goes on. When none is left, you choose: continue it, let another agent finish it, or go on without it. Then the result is tested, and cross-checked by another agent if you asked for that. Problems they find are sent back to be fixed, up to two rounds.
5. You read the result. Not right yet? Click a line, say what should change, and an agent does just that before you are asked again. For web pages you also see pictures of the page on a computer and on a phone.
6. You choose **Merge** or **Keep separate**. The agents' branches stay, so you can look back at each commit. **Delete task** removes them.

![The result: pictures of the page, the tests and every changed line](docs/result.png)

### Big tasks in stages

A task too big for four parts, such as a whole product, is split into stages. The plan shows the first stage in detail and lists the ones after it. When you merge a stage, the next one starts by itself: its planner looks at what now exists, and you see its plan before anything is built. **Stop after this stage** in the plan leaves the later ones out. A stage you keep separate stops there until you merge it.

If you turned on both starting without the plan and merging without asking, the stages follow each other with nobody looking, up to 12 of them. Set a token limit then.

### Change the plan while they work

Write to the **Planner** at the left of the Agents tab, or to the **Supervisor** in a supervised team: "Also add a dark mode", "Leave out the login page", "Tell the one who makes the page to use blue". It reads what is there so far, and then adds new parts, changes or drops parts that have not started, stops a part you do not want any more, or passes your words on to an agent. It answers you, and lists what it changed. New parts start at once when nothing is in their way.

It cannot add commands: setup, build and test commands stay the ones you accepted. Once all parts are done, write a comment on the result instead, or start a follow-up. Each message costs some tokens, because the planner looks at the project again. For a question that should change nothing, use the side chat.

### When the supervisor keeps refusing

A part that was sent back three times and is still not accepted goes to another agent, which looks at it with fresh eyes. This happens by itself once for each part. After that you decide: another agent, the same one again, use it anyway, or leave it out. You can switch this off in Options.

### What all agents have used

The Agents tab shows the tokens of all agents together and of each one. Next to it is what was lost: work done again after the supervisor sent a part back, and parts that failed. Claude and similar programs report while they work, the others when a piece of work ends.

### A second opinion on the plan

Before you see a plan, another agent looks for mistakes in it: something you asked for that no part covers, a wrong idea of the project, parts that will get in each other's way. The planner improves the plan once. The plan shows what was found. This costs one short read and needs two agents. Switch it off in Options.

### Agent duel

Turn on **Agent duel at the end** in Options, and one agent tries to break the finished work. It proves each fault with a test that fails, another agent repairs the cause, and the first one tries again, up to three rounds. The tests stay in your project. The attacker works only in a copy on your computer. It is told never to contact other machines, but an agent that may run commands could, so choose its permissions accordingly.

### Learning from refused work

After a task in which work was refused more than once, one agent looks for what would have prevented it, and suggests up to three notes, rules or skills. You find them under **Project rules**, can change the words, and keep or drop each one. Nothing counts before you keep it. Tasks from a GitHub issue are left out, because a stranger wrote their text.

### Parts that cost too much

When the supervisor looks at a part again, it gets only what changed since its last look. And before a part that has used 10 million tokens is sent back once more, you are asked: another agent, the same one again, use it as it is, or leave it out. Change the number in Options, or empty it.

### Agents that go in circles

When the same command fails five times without a commit in between, ten commands fail in a row, or nothing is committed for 250 steps, the agent is stopped before it uses up your plan. You choose whether another agent tries, or the same one in another way. Its commits are safe. Normal hard work stays far below these limits. A scheduled task gives the part to another agent once. You can switch this off in Options.

### What it will probably use

The plan shows about how many tokens each agent will need, before you start. It is a guess from the parts of your earlier tasks. After a few tasks the app also knows how much of your Claude or Codex plan that is, and warns you when it may reach a limit.

### Token limit

Set **Ask me at this many million tokens** in **Options**, and the task pauses there and asks. You can go on for the same amount again, or stop and continue another day. It counts everything the agents read and write, including text they read again. Claude is stopped at its next commit. Codex, and most other programs, report their tokens only when a part ends, so a task can go over the limit by the size of one part. Each stage of a big task has its own limit.

### Supervised team

Choose **Supervised team** above the task, and the AI that makes the plan also leads the work to the end:

1. It gives out the first parts. You see and accept that plan as usual.
2. When an agent finishes a part, the supervisor runs your build check and tests on it, reads the changes, and accepts them or sends them back with what to change. Nothing is combined before it is accepted.
3. Agents that start later are told what the others did and found.
4. When all parts are in, the supervisor looks at the whole result. It hands out more work, or calls the task finished and writes you a report.

You are asked when a part was sent back three times and is still not accepted, and after five rounds of work. You can write to the supervisor at any time in its column on the **Agents** tab.

It also works for finding things out, such as a code review or a security test of something you are allowed to test. Put the rules and the scope in the task: they are repeated to every agent. The agents write their findings to files, and the supervisor's report tells you which ones are confirmed. Agents need the **Commands and internet** level to reach a website.

The supervisor only reads. It runs no commands except the ones you accepted in the plan, so work that needs trying out goes to an agent. Each check costs tokens, so this mode uses more than splitting the work. A token limit helps. Cross-checks and automatic fixes are off in this mode, because the supervisor does that work.

### Merge finished parts early

While others still work, **Merge finished parts** puts what is ready into your project. You do not have to wait for the slowest part. Work after which the build check failed is held back, and a password or key in it makes the app ask once more. The tests of everything together run at the end. **Undo merge** takes out all of it.

### Quick security check

Before you are asked to merge, the app searches the new code for keys, passwords, well-known unsafe patterns and new packages. That part runs on your computer. One agent also reads the changes for a moment. What is found is listed on the Result tab, and stops a merge without asking. It is a quick look, not a full audit. You can switch it off in Options.

### While you were away

When you come back to a task after five minutes or more, a short list says what happened: parts finished or sent back, limits reached, tests and commits. It is counted from the history, so it uses no tokens.

### Live preview

For web pages, new pictures of the page appear beside the agents after every finished part, on a computer and on a phone. They are made in a copy of their own, so nobody waits for them. They are pictures, so you cannot click in them. The project is started with the command in the plan, and ended again. You can switch this off in Options.

### Pictures of web pages

When the plan names a page, Orchestrator starts the finished project with the command you accepted, opens the page in your Chrome or Edge without showing it, takes two pictures, and ends everything it started. An agent looks at them for broken design, and problems are repaired like failed tests. If another program already uses the page's port, no pictures are taken, because they could show the wrong page. The same goes for projects that start in Docker, because their containers would keep running. Turn this off with **Take pictures of web pages** in **Options**.

### Point at what should change

Click a picture of the page to see it large, then click anything in it: a button, a heading, a picture. Say what should change, and an agent hears exactly which element you mean. While agents build, it goes to the planner. When the result is ready, it becomes a comment. After that it is added to your follow-up.

### Replay as a film

In the menu of a finished task, **Replay as a film** shows the whole task in under a minute: agents start, commits appear, parts are sent back and accepted. **Save as a video** records it in your browser. **Hide titles** leaves out what the task was about, before you share it.

### Night shift

Under **Night shift**, write a list of small jobs, set one budget for all of them, and choose when to start. They are done one after another, without questions. When every agent has reached its limit, it waits up to six hours for the reset. In the morning a report says what is finished, what failed and what waits for you, also in Discord. With a test command you can let a job merge by itself when its tests pass, so the next one builds on it. Otherwise each job waits on its own branch. The computer must stay on and awake.

### Recipes

A recipe is a setup that works, in one file: a task, its settings, your skills it uses, and if you like the rules and notes of a project. Make one from a template under **Recipes**, and send it to somebody. A recipe never holds accounts, permissions, commands or folders. When you open one from somebody else, you see everything in it first. Agents follow what is written there, so use only recipes from people you trust. Its rules can only make yours stricter.

### On your phone

**Phone** in the side bar lets you follow tasks, answer questions, merge and start new tasks from anywhere.

1. Install Cloudflare's free tunnel program once. It needs no account: `winget install --id Cloudflare.cloudflared`, or see [their downloads](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) for other systems.
2. Open **Phone** and choose **Turn on**, then **Show a code**.
3. Scan the code with your phone's camera.

It is off until you turn it on, and off again when Orchestrator closes. Each time, the address is new and every device has to scan again. A code lets one device in, once, and works for five minutes. You can remove devices one by one.

What comes from outside goes through a separate door with its own login. A device can do less than the page on your computer: it cannot type commands, change permissions, settings or accounts, open programs, or use folders that never had a task. But it can start agents, and those can change files and run commands on your computer, with the permissions you set there. So remove a device you lose.

Your computer must stay on and awake. Cloudflare passes the traffic on and could read it, and gives no guarantee that its free tunnel always works.

### Discord

**Discord** in the side bar keeps you up to date in a channel. Each task gets a card that shows how far every part is, the time and the tokens, and that is changed in place. New messages come only when a part is finished, another agent takes over, a task needs you, or it ends. You can also choose only the last two.

There are two ways to connect:

- **A webhook** only sends. In Discord, open the settings of a channel on your own server, then **Integrations**, **Webhooks**, **New Webhook** and **Copy Webhook URL**, and paste it.
- **Your own bot** also has buttons, so you can answer from your phone: Merge, Go on, use another agent. Make an application on the [Discord developer page](https://discord.com/developers/applications), copy the token under **Bot**, and paste it. The app then gives you the invitation and lists the channels.

With a bot, only its owner can press the buttons, and it cannot read what people write. A plan that holds commands, a task from a GitHub issue, and a result that may hold a password are only decided in Orchestrator, because you should see them first.

Use a private channel: the messages have the first line of your task and the titles of its parts. Code, errors, folders and commands are never sent. The address or token is as good as a password. It is kept in `~/.orchestrator/discord.json` on your computer and never shown again. When Discord cannot be reached, the task goes on, and the message is tried again a few times.

### Project rules

**Project rules** in the side bar say what agents may do in a project. They count for every task that starts or continues there, and are kept in `~/.orchestrator/rules.json`, where no agent finds them in its copy.

| Rule | Held how |
|---|---|
| Files and folders nobody may change | Enforced. A change to them is undone before the work is used. `*` stands for any part of a name, `**` for any folders. |
| The most an agent may do | Enforced. Claude and Codex get less here if they have more. Programs that decide for themselves, such as OpenCode, are refused, unless they run in a container. |
| Websites they may contact | Partly. Claude's web tool is held to them, unless Claude has full access. Commands are not: every agent is told, but nothing stops a command. |
| Rules in your own words | Told to every agent and to the supervisor, above everything else. |

For work with a strict scope, such as a bug bounty, choose **Safe only** as well, and test the live target yourself.

### Project notes

Each project has a short list of notes that every agent reads: what a supervisor had to send back and is worth knowing later, comments you ticked with **Remember this**, and notes you write yourself. See, change and delete them under **Project notes**. They are kept in `~/.orchestrator/memory.json`, not in your project.

### Ask a question

Choose **Ask a question** above the task. One agent reads the project and answers, without changing anything or setting up git. It can run while a task works in the same project. From the answer you can ask more, or turn it into a task.

### Explain my project

**Explain this project to me**, under the task box, makes a page about a project: what it is, how to run it, how it works, and what each part does. One agent reads the files, and nothing is changed. You can ask more on the same page.

### Side chat

**Side chat** on a task's page answers questions about that task while it runs or afterwards: how far it is, why something was done, what a file does. You can also type `/btw` and your question in any message box there. The agents do not see it, and their work goes on as if you had not asked. The one who answers can only read, and you choose who it is. Its tokens count towards your plan, but not towards the task's token limit.

### Scheduled tasks

The clock next to the start button makes a task start by itself every hour, day, weekday or week. This works only while Orchestrator is open. A time that passed while it was closed is made up for once.

Nobody is there to answer, so scheduled tasks are careful. A project with unsaved changes is skipped, a part that cannot be finished is left out, and the task stops at its token limit, which you must set. The work waits for you to merge it, unless you typed a test command and turned on **Merge without asking when everything passes**. Commands the planner finds are not used, because nobody saw them. Extra permissions you give a scheduled task count every time it runs, and are shown in the list.

### Compare agents

Choose **Compare agents** above the task to give every agent the whole task. You see their results side by side, with tests, time and tokens, and pick the one to use. The others stay on their own branches.

![Two versions of the same task, side by side](docs/compare.png)

### Templates

Save a task you start often, with its mode, agents, models and options, under **Templates** next to the task box. Choosing it fills in the form, and nothing starts before you say so. The folder, files and extra permissions are never part of a template.

### Speak a task

Press the microphone next to the task box and talk. Your browser turns your voice into text, and most browsers send the sound to their maker for this. It works in Chrome, Edge and Safari. Brave and Firefox do not offer it: there, press the Windows key and H.

### Line up tasks

While a project is busy, **Add to queue** makes the next task wait. It starts when the one before it is done. For tasks that run on their own, turn on **Start without showing me the plan** and **Merge without asking when everything passes**. The second one needs a test command that you typed in, because found commands are not used when you skip the plan. It only merges when the tests pass and nothing is left open.

### Afterwards

You can:

- **Plan follow-up:** type what should change or come next. Choose next to it which agent plans. The planner knows what was done before.
- **Continue** a task that was stopped, failed or cut off. It goes on from its last commit.
- **Finish the rest** of a merged task when some parts did not finish. Follow-ups also start with that unfinished work.
- **Merge now:** merge work you kept separate earlier.
- **Undo merge:** take a merged task out of your project again, as one new commit. Your later work stays. If it changed the same lines, nothing is touched and you are told.
- **Try it:** run the result in its own window, before or after merging.
- **Send to GitHub:** send a merged project, or open a pull request for work you kept separate. When your project has no repository yet, you choose whether the new one is private or public. Right after a merge the app asks you by itself. A project that is already on GitHub goes to the same repository, also after a follow-up. This needs the [GitHub CLI](https://cli.github.com), and nothing is sent until you confirm.
- **Fix failed tests on GitHub:** after you send a project, the task shows what GitHub's own tests say. When they fail, **Fix this** fills in the error as the next task. The GitHub button next to the task box finds them too.
- **Start from a GitHub issue:** the button next to the paper clip lists the open issues of your project's repository. You always see the plan of such a task, because anybody can write an issue. Keep the result separate, then **Send to GitHub** opens a pull request that closes the issue.
- Click the bell to get a notification when a task needs you.

## Commits are yours

Every commit is made in your name: the one git uses, or the one in the config:

```json
"commits": { "name": "Your name", "email": "you@example.com" }
```

No agent and no bot appears as author, and "Co-authored-by" or "Generated with" lines that agents add are taken out. If git does not know your name, the task stops and tells you, instead of using another one.

## Skills

A skill is a folder with a `SKILL.md` file: instructions for one kind of work. Orchestrator finds the skills of all your agents (Claude and its plugins, Codex, Kimi, OpenCode, Gemini, Qwen Code, Copilot, Cursor), the shared ones in `~/.agents/skills`, and those in the project you work on. Install one for any agent and every agent can use it.

With **Use all my skills where they fit**, the planner picks from all of them for each part. You can also choose skills that must be used, change them per part in the plan, or write your own on the **Skills** page. Only install skills you trust, since the agents follow them.

## Git is handled for you

- **No git in the folder:** it is set up when you accept the plan, with a first commit of your files. Packages, build output, `.env` files and keys are left out.
- **Unsaved changes:** they are listed, then committed first when you accept the plan.
- **Changes you make while the agents work** are never overwritten.
- Very broad folders, such as your whole user folder or Documents, are refused.

## Updating

When a new version is on GitHub, a notice appears in the side bar, with what has changed. Choose **Update**. The app downloads it, tries whether it can start, and starts again by itself. Tasks that are working stop after the next commit of each agent, or at once if you prefer, and go on by themselves afterwards. If something is wrong with the new version, the old one stays. Phone access turns off.

- Started with `npx` or installed with npm: the new version is kept in `~/.orchestrator/app`, and the same command uses it from then on.
- In a copy made with `git clone`: that copy is updated. If you changed files in it, nothing is overwritten, and you are told.

The app looks for a new version when it starts and every six hours. This only asks GitHub for the newest commit and sends nothing about you or your projects. To switch it off, add `"updates": false` to the config file.

## Safety limits

- With the standard permissions, agents in Claude Code's program can edit files in their copy but cannot run commands, and Codex runs commands in its own sandbox. You can [allow more](#permissions).
- **Other programs** (Kimi, OpenCode, Gemini, Qwen Code and ones you add) run without questions and with your normal permissions. They are started in their own copy of the project, but nothing except their own rules keeps them inside it, unless you run them [in a container](#run-agents-in-a-container).
- **Try it** and the setup, build and test commands also run with your normal permissions, and they run code the agents just wrote. Commands the planner found are shown in the plan and never run before you accept it. Empty them there, or turn off **Find the project’s tests and build check**, if you want to read the changes first.
- Your git hooks do not run on the commits or merges made here.
- The app listens only on this computer and refuses requests from other websites. Only [Phone](#on-your-phone) opens a way in from outside, when you turn it on.
- Every task counts towards your agents' usage limits or costs.

## Use it in the terminal

```
node bin/orchestrate.mjs "your task" --agents claude,kimi --review --fix --test "npm test"
```

`--help` lists all the options.

## Develop

`npm test` uses stand-in agents, so it costs nothing. There are no packages to install.

| File | What it does |
|---|---|
| `src/orchestrate.mjs` | The flow from plan to merge |
| `src/config.mjs` | The config and the known agents |
| `src/find.mjs` | Finds programs |
| `src/agents.mjs` | Starts agents and reads their live output |
| `src/accounts.mjs` | Accounts, usage and models |
| `src/plan.mjs` | What agents are told, and checks on plans |
| `src/commit-tool.mjs`, `src/git-hook.mjs` | How agents commit and get your messages |
| `src/sandbox.mjs`, `docker/` | Agents in containers |
| `src/queue.mjs`, `src/stats.mjs` | Waiting tasks and attached files, and what each agent achieved |
| `src/side.mjs` | The side chat |
| `src/remote.mjs`, `src/qr.mjs` | The way in for your phone |
| `src/discord.mjs`, `src/story.mjs`, `src/gateway.mjs` | Discord: sending, what it says, and the buttons |
| `src/rules.mjs` | Project rules |
| `src/learn.mjs`, `src/night.mjs`, `src/recipe.mjs` | Learning from refused work, the night shift, recipes |
| `web/replay.js` | The film of a task |
| `src/update.mjs` | Starting again with a new version |
| `src/pictures.mjs` | Pictures of the finished page |
| `src/memory.mjs`, `src/schedule.mjs` | Project notes and scheduled tasks |
| `src/skills.mjs`, `src/github.mjs`, `src/git.mjs` | Skills, GitHub, git |
| `src/server.mjs`, `web/` | The local server and the page |

History is kept in `~/.orchestrator`, outside this folder.

The logos of the agents come from [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT). They belong to their owners, and only show which program is meant. This project is not made or approved by them.

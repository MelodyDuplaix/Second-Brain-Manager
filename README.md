# Second Brain Manager

Plan your day from the notes you already have. Second Brain Manager reads the tasks in your vault, writes you a short morning briefing, shows everything on a calendar, and gives you an AI assistant that can work directly on your notes. If you like a little motivation, finished tasks can also earn coins and trophies.

> **A note on how this was made:** I built this plugin for my own vault, and a good part of the code was written with the help of AI tools. I review, test and use every feature daily, but please keep that in mind and report anything that looks off.

**New here?** The [user guide](GUIDE.md) walks through every feature, including the shortcuts that are easy to miss (right-click the filter button to switch presets, Alt+click a tag to exclude it, `/ActionName` in the chat…).

![Morning briefing being generated](docs/images/brief.gif)

## What it does

### Morning briefing

Pick your energy level for the day, optionally a project to focus on, and the plugin builds a realistic plan: one main task, a few that fit your energy, the overdue items worth a decision, and what is coming up next. It looks at how much you actually finish on a typical day instead of handing you a list of twenty things.

Every task in the plan is a live card: you can complete, pause, postpone or open it without leaving the briefing. You can also answer the briefing ("lighten my day", "move everything overdue to tomorrow") and it adjusts. There is a matching evening review, and a recovery mode for when things have piled up (after a week away, or on demand).

![Morning briefing](docs/images/briefing.png)

Optionally, a **day planner**: type `/planning` in the chat, answer a few questions, and get an hour-by-hour plan based on your typical week, your calendar and what you have already noted. Then change it just by talking: "move the shower to 9", "I'm 30 minutes late", "tonight's film will be Dune". You can also prepare tomorrow, and compare the durations you planned with the ones you noted.

In the evening, the review sums up the day, asks whether the morning's priority got done, sorts what is left and looks at tomorrow without overloading it. It can save itself to your daily note.

![Evening review](docs/images/evening-review.png)

### Task calendar

Day, week, month and agenda views for your tasks, with timed entries from your daily notes and, optionally, your Google Calendar events. Drag to reschedule, resize to change a duration, drag on an empty slot to create something. When something runs late, small buttons on each item push everything that follows, or shrink the next item instead. Overdue and undated tasks stay in their own trays so they don't get lost.

![Week view](docs/images/calendar-week.png)

![Month view](docs/images/calendar-month.png)

In a narrow sidebar and on phones, the calendar switches to a compact layout: a week strip that unfolds into the month, then the day's time grid or a list. Double-click a day (or use its **+**) to add a task: the window suggests your notes and tags as you type and has one-click dates.

| Sidebar | New task |
| --- | --- |
| ![Calendar in the sidebar](docs/images/calendar-sidebar.png) | ![New task window](docs/images/new-task.png) |

Click the filter button to switch preset. The filter panel (`F`) narrows the calendar down to what you need right now:

- **what to show**: tasks, completed or cancelled items, daily-note entries, calendar events;
- **text**: searched in task titles, entries, and event titles, locations and notes;
- **tags**: keep only a tag or exclude it (`-tag`), parent tags include their subtags, and the tags of your vault are one click away;
- **Google calendars**: by role in one click (main, secondary, other people's) or one by one, with "show only this one";
- **quadrants**, or **priorities** when quadrants are off;
- **people**: your tasks, the ones you handed to someone, or a given person (when people in tasks is on).

Any combination can be saved as a preset ("Tasks", "To do", "My calendar"…). Presets can be renamed, updated, reordered or restored, and one can be applied every time the calendar opens. The filter button always shows what is applied, and colors are configurable too.

![Filters and presets](docs/images/calendar-filters.png)

### AI chat that knows your vault

Ask questions about your notes, tell it about a meeting so it can create the note and the follow-up tasks, or ask what to focus on. The assistant searches your vault on its own, and anything it wants to change (new note, edited section, moved task, calendar event) is shown as a proposal you accept or reject first.

Type `@` to mention a note: a link goes right into your message, and the assistant reads that note.

![Chat](docs/images/chat.gif)

![Chat answer with task cards](docs/images/chat.png)

Conversations can be saved as regular Markdown notes and reopened later.

### AI actions on notes

Fix spelling, summarize, rephrase, extract tasks from meeting notes, break a task into subtasks… You can edit the built-in actions or write your own: choose what text they work on (selection, paragraph, section, whole note), what extra context they read, and where the result goes. The result is always previewed before it touches your note.

Each action is set up in the settings: the text it reads, the extra context, where the result goes, and when it shows up in the menu (only on a task line, only in a given folder…). Actions can be run from the right-click menu, the command palette or a single "Run an AI action…" command, which is handy in the mobile toolbar.

![AI actions in the settings](docs/images/settings-ai-actions.png)

![AI action preview](docs/images/ai-action.png)

![Extracting tasks from a note](docs/images/extract-tasks.png)

### Dashboard

Your energy level, today's main task, tasks recommended for your current energy, unsorted tasks and the inbox, all in one place, with search.

![Dashboard](docs/images/dashboard.png)

### Rewards (optional)

Checking off a task earns coins: an amount you set on the task, or an automatic scale that rewards important tasks more. Coins can be spent in a shop of rewards you define yourself ("an episode of a show", "a nice coffee"). There are 45 trophies to unlock, a streak counter, and a full history where any accidental check can be undone. The whole thing can be switched off.

| Trophies | Shop | Stats |
| --- | --- | --- |
| ![Trophies](docs/images/trophies.png) | ![Shop](docs/images/shop.png) | ![Stats](docs/images/stats.png) |

### On your phone

Everything works on mobile too, with layouts designed for small screens and touch: tap an item for its menu, long-press to move it.

| Calendar | Month picker | Briefing |
| --- | --- | --- |
| <img src="docs/images/mobile-calendar.png" width="230" alt="Calendar agenda on mobile"> | <img src="docs/images/mobile-calendar-month.png" width="230" alt="Calendar with the month picker open on mobile"> | <img src="docs/images/mobile-briefing.png" width="230" alt="Morning briefing on mobile"> |

| Chat | Dashboard | Rewards |
| --- | --- | --- |
| <img src="docs/images/mobile-chat.png" width="230" alt="Chat on mobile"> | <img src="docs/images/mobile-dashboard.png" width="230" alt="Dashboard on mobile"> | <img src="docs/images/mobile-rewards.png" width="230" alt="Rewards history on mobile"> |

| Trophies | Shop | Stats |
| --- | --- | --- |
| <img src="docs/images/mobile-trophies.png" width="230" alt="Trophies on mobile"> | <img src="docs/images/mobile-shop.png" width="230" alt="Rewards shop on mobile"> | <img src="docs/images/mobile-stats.png" width="230" alt="Coin statistics on mobile"> |

## Use only what you need

Every major part of the plugin can be switched off in *Settings → Second Brain Manager → Features*: the calendar, the AI, the briefings, the rewards, people in tasks. A disabled feature disappears from the ribbon, the command palette, the settings and the AI's instructions. Nothing is deleted, so turning it back on restores everything. You can use the plugin as a plain task calendar with no AI at all, or as an AI assistant without the coins.

![Features settings](docs/images/settings-features.png)

Smaller parts are optional as well: Eisenhower quadrants, Google Calendar, voice dictation, the views opened at startup.

**Voice dictation** in the chat and the briefing runs Whisper locally on your device (downloaded on first use), or uses the system's speech recognition.

![Voice dictation settings](docs/images/settings-voice.png)

## Your tasks stay plain Markdown

The plugin reads and writes the [Tasks](https://github.com/obsidian-tasks-group/obsidian-tasks) format: `📅` due dates, `⏳` scheduled, `🛫` start, `🔁` recurrence, priority emojis, and the custom statuses you defined in the Tasks plugin. If you prefer [Dataview](https://github.com/blacksmithgu/obsidian-dataview) inline fields (`[due:: 2026-12-10]`) or plain tags (`#due/2026-12-10`), choose that format in the settings: all three are read, and the plugin writes in the one you picked. Energy is an ordinary tag (`#energie/3` by default, the prefix is configurable). Nothing is hidden in a database: uninstall the plugin and your notes are still readable.

Also supported, all optional:

- **Eisenhower quadrants** with TaskMatrix-style tags (`#tm/q1`…`#tm/q4`) or your own tags.
- **People in tasks** (`@Sam`): tasks assigned to someone else stay out of your plan.
- **Exclusion rules** by folder, tag, text or status, for the parts of your vault that are not your to-do list.

## Getting started

1. Install **Second Brain Manager** from *Settings → Community plugins*, then enable it.
2. Open *Settings → Second Brain Manager → Artificial intelligence* and choose a provider:
   - **Google Gemini**, **OpenAI**, **OpenRouter** or **Infomaniak AI Services** with your own API key;
   - **Ollama** or **LM Studio** to keep everything on your machine, no key needed;
   - **Unsloth** (Unsloth Studio), also local: create an API key in Unsloth under *Settings → API* and load a model there.

   Step-by-step instructions for each of them, and for models running **on one or several other computers of your network**: [Connecting an AI provider](docs/ai-providers.md).

   API keys are kept in Obsidian's secret storage, not in the plugin's settings file.

   ![AI settings](docs/images/settings-ai.png)
3. Run **Open morning briefing** from the command palette (or the ribbon icon) and start your day.

The calendar, dashboard and rewards work without any AI provider.

**Google Calendar** is optional. Signing in is only available on desktop. Once connected, events show up on mobile too.

The interface follows Obsidian's language. English and French are available.

## Network use and privacy

The plugin has no telemetry and no account of its own. It only connects to the internet for features you turn on:

| Service | When | What is sent |
| --- | --- | --- |
| Your AI provider (Gemini, OpenAI, OpenRouter or Infomaniak) | When you use the chat, a briefing, a review or an AI action | Your request and the parts of your vault needed to answer it (the tasks and notes it reads) |
| Ollama / LM Studio / Unsloth | Same as above | Nothing leaves your computer, or your network if the model runs on another device (unless you pick a remote model you connected to Unsloth yourself) |
| Google Calendar (`googleapis.com`) | Only if you connect a calendar | Reading your events, and creating or editing the ones you ask for |
| `cdn.jsdelivr.net` | The first time you use local Whisper dictation | Download of the speech recognition engine (transformers.js 3.3.3), then cached |
| Hugging Face (`huggingface.co`) | The first time you use local Whisper dictation | Download of the Whisper model, then cached. Your audio is transcribed on your device and never uploaded |

Folders you exclude are left out of what the AI can search. In the chat, you can bring one back temporarily for a single conversation.

## Building from source

```bash
npm install
npm run dev      # watch mode
npm run build    # type check + production build
npm test         # unit tests
npx eslint .
```

Copy `main.js`, `styles.css` and `manifest.json` into `<your vault>/.obsidian/plugins/second-brain-manager/`.

## Full guide

Shortcuts, gestures, every setting and how each view works: see [GUIDE.md](GUIDE.md). To connect Gemini, OpenAI, OpenRouter, Infomaniak, Unsloth, Ollama or LM Studio: see [docs/ai-providers.md](docs/ai-providers.md).

## License

[MIT](LICENSE)

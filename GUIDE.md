# Second Brain Manager: user guide

This guide covers every feature, including the shortcuts and gestures that are easy to miss. For an overview with screenshots, see the [README](README.md).

- [Tasks: the syntax the plugin reads](#tasks-the-syntax-the-plugin-reads)
- [Morning briefing](#morning-briefing)
- [Day planner](#day-planner)
- [Evening review](#evening-review)
- [Calendar](#calendar)
- [AI chat](#ai-chat)
- [AI actions on notes](#ai-actions-on-notes)
- [Dashboard](#dashboard)
- [Rewards](#rewards)
- [Voice dictation](#voice-dictation)
- [Settings](#settings)
- [On mobile](#on-mobile)

---

## Tasks: the syntax the plugin reads

The plugin reads ordinary Markdown tasks anywhere in your vault. Three metadata formats are supported, and you can mix them:

```markdown
- [ ] Draft the homepage copy ⏫ 📅 2026-12-10 #tm/q1 #energie/6 #coins/8
- [ ] Draft the homepage copy [priority:: high] [due:: 2026-12-10] [energy:: 6]
- [ ] Draft the homepage copy #priority/high #due/2026-12-10 #energie/6
```

The first line uses [Tasks plugin](https://github.com/obsidian-tasks-group/obsidian-tasks) emojis, the second [Dataview](https://github.com/blacksmithgu/obsidian-dataview) inline fields, the third plain tags. All three are always read. **Settings → Tasks → Main task metadata format** picks the one the plugin uses when it writes (new tasks, postponed dates, completion), and the AI is told to use it too. Dates can also be written as links (`[[2026-12-10]]`).

| Element | Meaning |
| --- | --- |
| `📅` `⏳` `🛫` `🔁` `➕` `✅` | Due, scheduled, start date, recurrence, created, done (Tasks format; `[due:: ]`, `[scheduled:: ]`, `[start:: ]`, `[created:: ]` in Dataview format) |
| `🔺 ⏫ 🔼 🔽 ⏬` | Priority. You can use tags such as `#priority/high` instead (*Settings → Tasks*) |
| `#energie/1` to `#energie/10` | How much energy the task takes. The prefix is configurable |
| `#coins/N` | Coins earned when the task is checked. Without it, an automatic scale is used |
| `#difficulty/…` | Effort level, used by the automatic coin scale |
| `#tm/q1` … `#tm/q4` | Eisenhower quadrant (optional, see below) |
| `#pause` or a status symbol | Task on hold: hidden from briefings until you resume it |

- **Statuses.** The custom statuses defined in the Tasks plugin (`[/]`, `[-]`, `[>]`…) and its global filter are read directly from the Tasks settings.
- **Tags** can contain accents and non-Latin characters (`#santé`, `#日本`).
- **Eisenhower quadrants** are optional (*Settings → Tasks → Eisenhower matrix*). They work with TaskMatrix tags, Focus First, or your own tags. When they are off, they disappear everywhere: cards, dashboard, AI prompts, coin scale and trophies. Subtasks keep their indentation when a quadrant changes.
- **Pausing** a task (the ⏸ button on any task card) marks it with a tag or a status symbol, your choice in *Settings → Tasks → Pausing*. Paused tasks have their own tab in the dashboard.
- **Exclusions** (*Settings → Tasks → Task exclusions*): tasks ignored everywhere (dashboard, calendar, briefings, AI searches), by tag (subtags and note tags included), word or `/regular expression/`, folder or file (with `*` wildcards) and status. Use **Test the rules** to see what gets excluded. Checking an excluded task earns no coins.
- **People in tasks** (off by default, *Settings → Features*): `@Sam` in a task. In *Settings → Tasks* you choose what a mention means: the task is **assigned** to that person (it leaves your plan, briefings and coins), they **gave** it to you, or it is just **context**. Fill in your own names so tasks that mention you stay yours. `@[[Claire Dupont]]` and `@"Jean Dupont"` also work, the token (`@`, `de:`, `👤`…) can be changed, and a first name alone is linked to the matching contact note when there is only one.

---

## Morning briefing

Command **Open morning briefing**, or the sun icon in the ribbon.

1. **Prepare**: pick your energy (1 to 10), optionally a focus (folders, files or tags) and a priority or instruction for today ("only the website", "I have a dentist at 3pm").
2. **Start the briefing.** The plugin reads your tasks, your calendar and what you usually get done, and lays out **Today's plan**:
   - a **main task**. The other tasks planned for today that fit your energy are folded under *Also on today* (your daily note often lists them already). When nothing is due, the main task is the first "to move forward" action;
   - **to move forward**: one or two undated next actions from a project, one of your goals or today's focus, starting with what has not moved for a while (*Later* sets one aside for a week);
   - **your goal**: when none of your open tasks moves one of your goals forward (matched on the words of the goal in the task, its tags or its note), a card says so. *Define the next step* opens the chat to pick a concrete step and add it as a task; *Later* hides it for a week;
   - **to process** (inbox set to *Process before filing*): your three oldest inbox notes (one on low-energy days), each with a concrete step: watch a video, open a post and copy its text into the note, read a page, finish an idea, or decide whether a month-old note is still worth keeping. *Open the post* (or the video, or the source) opens the link the note came from. *Process…* runs one of your [chains](#ai-actions-on-notes) on the note; without any chain, *Done, file it…* asks for a folder and moves the note there. *Later* sets it aside for a week; **…** files it, leaves it where it is or deletes it. Notes with an excluded tag show up here too, but are never sent to the AI;
   - **to decide**: every overdue item except the main task, plus today's tasks that don't fit, each with a choice (today, postpone, drop);
   - **coming up**: the next seven days, day by day (three tasks shown per day, the rest folded). A task due on Monday stays here even if it is high priority: it never sneaks into today's plan. A day with as many tasks as you usually finish (three at least) is marked *busy*, and each of its tasks gets a *Today* button that plans it for today without touching its deadline.

   Task tags appear as small labels after the title rather than inside it.

   With at least one timed appointment today (in Google Calendar or as a timed line still to come in your daily note), the briefing also finds the **free slots** between them (from now on, within your working hours when set) and suggests one for each task: the main task gets the first slot of 45 minutes or more. The agenda lists them between the appointments.

   The number of tasks follows your real pace (tasks finished per active day over the last 14 days) and your energy, not a fixed list.

   Under the main task, the AI writes a **first step**: the very first two-minute action that gets it going (what to open, write, look up or who to call), starting from its first open subtask if it has some, and smaller still when the task keeps being carried over. It is saved with the plan in your daily note.

   Under the plan, the AI adds **Worth noting** only when it sees something the cards don't show: an appointment that leaves little time, a deadline to start now, a task carried over for days. When there is nothing, it stays silent.
3. **Act on the plan.** Each task fits on one line: tick it to complete it, click its title to open the note, and **…** to postpone it (tomorrow, next work day, next Monday, in a week, in a month), pause it, have the AI split it into small steps, or go to it. Full editing (dates, energy, priority) stays in the dashboard. **Schedule for today** gives the recommended tasks today's date.
4. **Talk to it.** The box at the bottom works like the chat: "lighten my day", "move everything overdue to tomorrow, guilt-free", or the chips above it.

Good to know:

- **Recovery mode**: when things have piled up, the briefing switches to a "recovery" mode. Instead of handing you everything at once, it puts the overdue items in a *To decide* list you go through one card at a time. It turns on by itself after a week away, with 10 or more overdue tasks, or with 12 or more items waiting in the inbox. To start it whenever you want, run **Get back on track after a break**: it opens the briefing in recovery mode for today (click *Normal briefing* to cancel).
- **Continuity**: the briefing reads last night's review, and the evening review compares the day with the morning plan.
- **Nothing is created behind your back**: changes are proposed and you check what to apply. Proposals that duplicate an existing task or appointment are dropped. Accepted tasks go into the note's body (never its properties), at the end of its task section or under the heading set in *Settings → General → New tasks section*.
- **Daily note**: by default, starting the briefing creates today's daily note from your template and opens it (*Settings → General*). On mobile, the briefing panel stays open.
- What the AI receives matches your setup: without Google Calendar, rewards or quadrants, it doesn't mention them. A quiet day gives a short briefing.

---

## Day planner

An option, off by default: *Settings → Features → Day planner*. Type `/planning` in the AI chat (or run **Plan my day**): the AI asks you a few questions, then gives you an hour-by-hour plan for the rest of the day.

1. **Describe your typical week** in a note (*Settings → Day planner → Create or open* writes an example to adapt). One heading per day or group of days (`Monday, Tuesday`, `Monday to Friday`, `Every day except Sunday`), sub-headings if you like (`Morning`), one line per activity:

   ```markdown
   ## Every day
   - 12:30 Lunch (60 min, min 30, essential)
   - 14:00 - 17:00 Projects (min 60, tasks)
   - 17:00 - 19:30 Free time (filler)
   - 23:00 Bedtime
   ```

   | Option | Effect |
   | --- | --- |
   | `45 min`, `min 20` | Duration, and the shortest one accepted |
   | `essential` | Placed first, as close to its time as possible |
   | `fixed` | Never moves |
   | `filler` | Takes the time that is left |
   | `tasks` | Receives the briefing's tasks, main task first |
   | `private` | Name never sent when reading your constraints, nor written to the daily note |
   | `with sport`, `without sport` | Only on days when the activity named in this note takes place, or doesn't: "no sport today" then switches to the other version of the evening |
   | `before 17:00`, `after 10:00`, `between 11:00 and 15:00` | Limits |

   Without options, an activity can move later or get shorter (down to its `min`). A line without a duration is a marker; the last one of the evening is the end of the day.
2. **Type `/planning`**, alone or with what you already know: `/planning meeting from 2 to 3, restaurant tonight, tired`. The AI only asks what changes the plan and that it can't know: have you eaten, is tonight's class on, anything else to do? Answer in your own words.
3. **Get the plan.** The AI passes your answers on; the plugin picks the times. The plan appears under the answer, in the calendar and on the briefing's **Day plan** card.
4. **Change it as you talk**, in any chat conversation, without typing the command again: "move the shower to 9 pm", "I'm done with the housework", "the meeting is at 3 after all", "what about lunch?", "I'm exhausted". Only that change is applied: what is in its way is pushed or shortened just enough, everything else keeps its time, including what you placed by hand. A time of day is enough ("add a shower tonight"). The answer lists exactly what moved, and says so if nothing did, or if what you asked falls on an appointment. "I'm 30 minutes late" or "push everything back by half an hour" shifts what follows, a break in the middle of an activity puts the rest of it after the break, and cancelling an outing gives the evening back its usual times. You can also name an activity for the day: "tonight's film will be [[Dune]]" fills your usual "film or videos" slot instead of adding a second one, and keeps the link in the note. Your typical week isn't changed. "Undo that" or the **Undo** button goes back one step.

Once the day has a plan, `/planning add the laundry` only changes what you ask, like any other message. To start over from your typical week, say so: `/planning redo everything`. What you removed or changed today is then forgotten, what you marked as done isn't.

**Prepare another day**: `/planning tomorrow` (or the command **Plan tomorrow**), "plan Tuesday", "tomorrow I get up at 7". It works like today's plan, up to 60 days ahead, and doesn't touch today's. If you work or have an appointment at breakfast time, your wake-up and morning routine move earlier, unless you gave a wake-up time. When that day comes, its plan is the plan of the day. "Leave the laundry for tomorrow" takes it out of today and keeps it for tomorrow, without planning the whole day until you ask. "Undo that" puts both days back.

**Realistic durations**: "are my durations right?" in the chat, the command **Compare planned and noted durations**, or the button in the settings puts your typical week next to the times in your last four weeks of daily notes. An activity is compared once it has a start and an end time on at least 4 days, and shown when the usual time (the median) is at least 10 minutes and 20% away from the planned one. Lines the plan wrote in your note and you left untouched don't count: only the ones you wrote, corrected, or ended by telling the chat "I'm done". *Change to… min* rewrites the duration in your typical week note, *Keep as is* stops suggesting it. Nothing changes without your click or your yes in the chat, where private activities are left out.

*Settings → Day planner → Instructions for the AI* adds your own rules to every `/planning`: what it should always ask, or what it should know about your days.

The planner uses the time of day: essential routines (brushing your teeth, shower) more than an hour past their time are assumed done, but meals are always asked about. If a routine isn't done, say so.

The plan works around your own Google Calendar appointments and the timed lines of your daily note. An activity you have already logged is not planned again (a restaurant counts as dinner). When the match is only a guess ("Call mum" and "Call the bank"), the plan card says so, and asking for the activity places it. An activity whose usual time is taken goes into a later gap if there is one, and one you ask for in the chat can go anywhere in the rest of the day. What doesn't fit is listed once, with nothing to catch up on.

**Where the plan goes** (*Settings → Day planner*):

- **See-through blocks** (default): dashed blocks in the calendar. Drag one to move it, pull its edge to resize it, or click it to log it in the daily note, remove it, or create something else there; the card can bring removed blocks back. Past days disappear.
- **Lines in the daily note**: written straight into the section read by the calendar, in the note of the day being planned (created from your template if needed). Rearrange the day yourself: change the times of a line, or drag its block in the calendar, and it stays exactly where you put it while the rest of the plan works around it at the next change. You can still move it from the chat. A line you delete doesn't come back that day, one you rename or complete becomes yours, and your own lines are never changed. "I'm done with…" keeps the line and ends it at the current time. Only redoing the whole plan puts moved lines back to their usual time. Private blocks stay see-through. A time after midnight goes below the evening's lines.

While the option is on, every message sent to the chat also gives the AI the whole text of your typical week note, so the rules you write there in your own words count too (private activities are masked), the times already taken without the titles of your appointments, the timed lines already in today's note (unless that note is excluded in the AI privacy settings), the current plan and the briefing's tasks, so that it can change the plan at any time. The typical week is an ordinary note: exclude it in the AI privacy settings and only the names of the usual activities are sent, without the private ones.

---

## Evening review

Command **Open evening review**, or the moon icon.

- The header sums up the day: tasks done, coins earned, tasks left.
- **This morning your priority was "…". Done?** Answer *Done* or *Not yet*. The review takes it into account.
- **Start the evening review** writes a short recap, a triage of what's left (as task cards you can act on), a look at tomorrow (it knows what is already planned, so it won't overload it) and your inbox notes waiting to be filed.
- **Save to my daily note** writes the review into today's note. **Move the remaining tasks to tomorrow** does what it says.
- Chips: *Wrap up my day*, *Move everything to tomorrow*, *Sort my inbox notes*, *Log it in my journal*, *Debrief my day*, or type your own request.

---

## Calendar

Commands **Open calendar in the main area** and **Open calendar (sidebar)**. The calendar shows your dated tasks, the timed lines of your daily notes, and, if connected, your Google Calendar events.

### Views and keyboard shortcuts

Click inside the calendar first so it has focus.

| Key | Action |
| --- | --- |
| `←` `→` | Previous / next day, week or month |
| `T` | Back to today |
| `D` (or `J`) | Day view |
| `W` (or `S`) | Week view |
| `M` | Month view |
| `A` | Agenda (continuous list) |
| `F` | Open the filter panel |
| `/` | Search the calendar |
| `+` `-` or `Ctrl` + mouse wheel | Zoom the time grid in and out |
| `Esc` | Leave the search, cancel a drag |

In a narrow sidebar and on phones, the calendar switches to a compact layout. From top to bottom:

- the **day**, with its energy gauge. Click it to unfold the whole month, which takes the place of the week strip; its own arrows browse the months without changing the day. The arrows on the right (and `←` `→`) move one day at a time.
- the **week strip**. Tap a day to jump to it, scroll to see further days.
- the **toolbar**: current filter, **time grid** or **list**, search, refresh and options (`⋯`).
- the **Overdue** and **No date** trays, on one line. Tap one to open its list.

Today's grid shows the current time in the margin, and how long the current item still has to run. In the list, the moments of today that are already over are folded into one line; click it to see them.

### Creating

- **Drag on an empty slot** of the day or week grid to pick a time range, then choose what to create: a daily-note entry, a timed task or a Google event.
- **No empty slot left?** Click or drag in the **hours margin** on the left: it works the same way, even over existing items. In the week grid, the slot starts on today (or the selected day when today isn't shown); move sideways while dragging to pick another day.
- **Double-click a day** (month view) to open the **New task** window.
- The **+** button on each day header does the same.
- In the **New task** window: the text field autocompletes `[[notes]]` (and their aliases) and `#tags`. Pick the day with the shortcuts (*Today*, *Tomorrow*, *In 2 days*… *In 1 month*), choose between a due date and a scheduled date, and set a priority. The task gets its creation date `➕` and goes into the "new tasks" section of today's daily note.

### Moving and editing

- **Drag** a task, entry or event to another day or time. **Drag its top or bottom edge** to change the start or end.
- In the sidebar's day grid, drop a timed entry or event **on a day of the week strip** to move it to that day: its times and duration stay the same. Hold it near the strip's left or right edge to scroll to further days.
- The small **chevron buttons** on a block **push** every block they run into, without changing how long those blocks last: up arrow changes the start and pushes the blocks above, down arrow changes the end and pushes the blocks below, the middle one moves the whole block and pushes what is above or below it. Blocks side by side with it stay where they are. While you drag, every block shows the times it would get if you let go. To **shrink** the neighbouring block instead, tap the up or down arrow (without dragging): its icon changes, and it stays in that mode until you tap it again. On a computer, holding **Shift** while dragging switches just for that drag.
- Drag a task from the **All day** strip into the grid to give it a time (it joins the daily note). Drag it back to make it an all-day task again. A one-day Google event can be dragged from the strip into the grid too; to make a timed event last all day, open it and tick **All-day event**.
- **Click** an item for its details. **Ctrl+click** (Cmd+click on Mac) opens its note in a new tab.
- **Right-click** an item for every action: complete, reschedule, change priority or quadrant, assign to someone, delete… On a timed task, the menu combines the entry and task actions.
- Moves snap to the interval set in *Settings → Calendar → Snap* (also used when selecting a slot).

### Daily-note entries

Timed lines in your daily notes appear at their time, checkboxes included:

```markdown
- 11:30 - 12:00 Dentist
- 13:16 [[Website redesign]]
```

The section read, line formats (`{start}`, `{end}`, `{text}`), time format, the template used when writing and where new lines go can all be changed in *Settings → Calendar*, with a test field to check your format. Entries can be added, edited, moved and deleted from the calendar. `Ctrl+Enter` saves an entry.

When you move an entry, or when the day plan changes, the lines of that list are put back in time order in the note. Sub-items follow their line, lines without a time stay where they are, and nothing crosses a heading or a paragraph. To keep your own order, choose something other than *Sorted by time* in *Settings → Calendar → Where new entries go*.

If your day ends after midnight (*Settings → Calendar*, last hour of the grid), everything before that hour belongs to the day that is ending: with a day ending at 3 am, `00:30` in Monday's note is always the night from Monday to Tuesday, wherever the line is, and what you create or drop under midnight in Monday's column is written in Monday's note. After that hour, and up to 5 am, a line below an afternoon or evening line is still read as the end of that day.

### Filters and presets

The filter button shows the preset in use. **Click** it to switch preset, or press its **×** to show everything again. **Edit filters…** in that menu, a **right-click** on the button or `F` opens the full panel:

- **Show**: tasks, completed (or cancelled) items, daily-note entries, Google events.
- **Text and tags**: one field for both. Text is searched in task titles, entries, and event titles, locations and notes. Type `#tag` and press Enter to keep only that tag, or `-tag` to exclude it. A parent tag includes its subtags. Your vault's tags are listed as chips: **click** a chip to keep only that tag, **Alt+click** or **right-click** it to exclude it.
- **Google calendars**: hide them by role in one click (main, secondary, other people's), or one by one with *Only* to keep a single calendar.
- **Quadrants** (or **priorities** when quadrants are off).
- **People** (when people in tasks is on): mine, the ones given to others, or a specific person.

Active filters are summed up in the button's tooltip, and **Show all** resets everything.

**Presets** save a combination of filters:

- **Click the filter button** to switch preset directly, without opening the panel.
- **Save…** stores the current filters as a new preset.
- **Edit** (or **right-click a preset**) to rename, update with the current filters, move left or right, delete, or set it to **apply when the calendar opens**.
- Built-in presets (*All*, *My calendar*, *Tasks*, *Appointments*, *To do*) can be modified, and restored from *Settings → Calendar* if you delete them.

### Trays, colors and more

- **Overdue** and **No date** trays stay pinned at the top of the sidebar calendar, and can be collapsed. While you drag a task, their line becomes a drop area that **removes its date**.
- **Colors** (*Settings → Calendar*): tasks by quadrant or priority, uncategorised tasks, daily-note entries, today, your main calendar, other people's calendars, and a color per Google calendar (or Google's own colors).
- **Display rules** move items up, down or hide them in the lists (all-day strip, no date, overdue, month cells and agenda). The time grid always stays chronological.
- The **energy gauge** under each day compares its load (tasks by ⚡, events and entries by duration; a task without ⚡ counts as 3) with your daily capacity. The solid part is done, the light part is still ahead, and it turns orange around 80% and red past capacity. Toggle it from the calendar's ⋯ menu. With **Adjust today to my energy level**, today's capacity follows the energy you set (5/10 = normal, 10/10 = double).
- When the calendar refreshes (task checked, sync), it stays on the day you were looking at.

### Google Calendar

Optional, in *Settings → Google Calendar*. Signing in is only available on desktop; once connected, events also appear on mobile. Choose which calendars are read and the role of each one (main, secondary, other person). Events present in several calendars are shown once. **Import calendar events as tasks into the daily note** turns today's events into tasks.

---

## AI chat

Command **Open AI chat**, or the robot icon.

- **Suggestions** at the top start common requests: *Make sense of this note*, *Contacts & meetings*, *Today's focus*.
- **Mention a note**: type `@` (or `[[`) in the message and the first letters of its name, then pick it: a link is written right there, as in "summarize [[Garden project]] and compare it with [[Budget]]". The AI reads the notes linked in the message you send. Folders are in the list too: they are attached above the message.
- **Add context**: the **+ Add context** button attaches notes or folders without writing them in the message. **+ Active note** attaches the note you are on.
- **Excluded folders**: folders excluded in the settings are invisible to the AI. A note with an excluded tag is never sent either; its tasks still show up in the briefings, unless a task carries the tag itself. **+ Excluded folder** (or `/include`, or the command *Temporarily include an excluded folder in the chat*) opens one up for the current conversation. Click ✕ on it to take access back.
- **Slash commands**: type `/` to see them. With the [day planner](#day-planner) on, `/planning` prepares your day with you. `/ActionName some text` runs one of your [AI actions](#ai-actions-on-notes) on that text, `/ActionName` alone runs it on the active note. The result shows up in the conversation with a button to apply it.
- `Enter` sends, `Shift+Enter` adds a new line. The model button under the input opens the model picker: choose a provider at the top, then one of its models. Your recent models come first (`Enter` goes back to the previous one), the search covers every provider you have set up, and a name that is not listed can be typed in. It applies to the next messages. For a local provider, the address shown with a pencil can point to another device of your network, and *Add another Unsloth* adds a second computer with its own name, address and key. The microphone starts [dictation](#voice-dictation).
- **Proposals**: when the assistant wants to change something (create a note or a task, edit a section, move or link notes, update a task, create a calendar event), it shows a **suggested plan** instead of doing it. Each line has its own buttons (*Apply*, *Tomorrow*, *Today*, *No date*, quadrant, *Edit*) and a checkbox. **Apply selected changes** applies the checked ones. Updates show the old value next to the new one.
- **Messages**: copy, regenerate or delete any answer, edit your own messages. The view doesn't force-scroll while you read further up; a button brings you back down.
- **Saving**: the save icon writes the conversation as a readable Markdown note (in the folder set in the settings) and keeps it updated on later saves. The history icon reopens a saved conversation. The trash icon starts a new one.

---

## AI actions on notes

Fix spelling, summarize, rephrase, extract tasks, break down a task, plus any action you create. Run them from:

- the **right-click menu** in the editor;
- the **command palette** (each action is a command, so it can get a hotkey or a mobile toolbar button);
- the **Run an AI action…** command, which lists only the actions that apply where you are, with their real destination. Handy in the mobile toolbar;
- the chat, with `/ActionName`.

**The preview window** opens before anything is written (as a bottom sheet on mobile). You can change the text processed or the context, edit the result, and pick another destination with the ▾ arrow (`Ctrl+Shift+Enter`). Drag the window to move it, double-click its header to recenter it. The original text is found again at the moment you apply: if the selection changed in the meantime, it is never overwritten, and `Ctrl+Z` undoes the whole change in one step.

**Direct mode** (per action) applies the result without the window and shows an *Undo* button in the notification.

**Creating or editing an action** (*Settings → Artificial intelligence → Custom AI prompts & actions*, or **New AI action**):

- **Text processed**: selection, line, paragraph, section or whole note, with a fallback ("the selection, otherwise the note").
- **Extra context**, read but never modified: title, properties, open notes, links, backlinks, today's note, clipboard, or a question asked when you run it.
- **Destination**: replace, insert before or after, at the cursor, top or end of the note, under a heading, into one or several properties (and the title, in one call), as the note's title, a new note, today's note, the clipboard or the chat.
- **Instruction variables**: `{{text}}` (the text processed), `{{title}}`, `{{date}}`, `{{input}}` (what you type when running it), `{{prop.name}}` for a property. Without `{{text}}`, the text is sent after the instruction.
- **Conditions**: offer the action only when text is selected, when the cursor is on a task, or in a given folder or tag.
- Built-in actions can be edited, disabled, or restored to their default.

**Chains** (same settings page, *Chains*) run several steps on a note in one go, for example *Reformat note → Create a description → Generate a title → a QuickAdd macro → file in a folder*:

- **Steps**: an AI action, any command from the command palette (Obsidian or another plugin), or filing the note in a folder (fixed, or asked each time). Reorder them with the arrows.
- **Running**: right-click in the note or on it in the file explorer (*Second Brain: name of the chain*), the command palette (a hotkey works too), or *To process* in the morning briefing. Each step waits for the previous one; an action in preview mode waits for you to apply it.
- **Stopping**: closing a preview without applying, or not choosing a folder, stops the chain. The steps already done are kept.
- A QuickAdd choice can be a step once its command is turned on in QuickAdd (lightning icon).

---

## Dashboard

Command **Open dashboard**.

- **Energy** (1 to 10): sets the mode, *Low-energy* or *Full-power*, which changes the tasks recommended. Also available from the command **Set my energy level**.
- **Wallet**: balance, coins earned today, coins per category and the last 7 days. *View coin history* opens the rewards view (handy to undo a misclick).
- **Counters**: tasks found, active, paused, with a due date, with an energy level. Click *paused* to see only those.
- **Search** by title, tag or note, and **tabs** *Active*, *Paused*, *All*.
- **Sections**: main task, secondary tasks, deadlines and urgent items, tasks to sort (no tag or due date), all active tasks. Each card has the same actions as everywhere else, plus a popover to change the priority.

---

## Rewards

Optional (*Settings → Features → Gamification*).

- **Coins**: checking a task earns the amount in its `#coins/N` tag, or an automatic amount that rewards important tasks more. This also works for tasks checked in Tasks plugin queries. Tasks that were already checked before (with a past ✅ date) are never counted again.
- **Streak**: complete at least one task a day to keep the flame going. Your best streak is kept.
- **History**: every task and purchase, with search and a *Cancel* button to refund a misclick.
- **Trophies**: 45, grouped by family (regularity, volume, time of day, effort, variety, matrix, shop…). They are computed from your history, so past work counts.
- **Shop**: rewards you define yourself, each with a price. Redeem with two clicks; a purchase can be undone. Manage the catalog with *Manage rewards* or in the settings.
- **Stats**: earnings over 14 days, coins by category, activity over the last 7 days.
- **Reset** archives your progress (balance, streak, tasks) into a note and starts over.

---

## Voice dictation

The microphone in the chat and the briefing turns speech into text. In *Settings → Voice dictation*:

- **Local Whisper**: transcription runs on your device, nothing is uploaded. The first use downloads the engine and the model you pick (*Tiny*, *Base*, *Small*…; *Base*, about 73 MB, is a good balance), then they are cached.
- **System speech recognition**: uses the browser engine instead, with no download. It is not available everywhere.
- **Language**, and **Send automatically after dictation** to send the message as soon as you stop recording.

---

## Settings

- **Search settings** finds any setting, sub-pages included.
- **Features**: turn whole parts of the plugin on or off (calendar, AI, briefings, gamification, people in tasks, day planner). A feature that is off disappears from the ribbon, the command palette, the settings and the AI's instructions. Nothing is deleted.
- **General**: density (*Comfortable*, *Compact*, *Very compact*) for every view, views opened at startup, folders (journal, inbox, projects, people, templates…), daily note template, new tasks section.
- **Tasks**: syntax and prefixes, priorities, statuses, pausing, Eisenhower matrix, exclusions, people.
- **Calendar**: time grid, daily-note entries, colors, display rules, filter presets.
- **Google Calendar**: connection, calendars read, role and color of each one.
- **Energy**: the daily energy gauge and your capacity.
- **Artificial intelligence**: API keys (stored in Obsidian's secret storage), provider and model, context window and answer length, AI actions, privacy. [Connecting an AI provider](docs/ai-providers.md) has the steps for each one.
- **Briefings & reviews**: your profile and goals, working days, tone and sections of the briefing and the review.
- **Day planner** (when the feature is on): typical week note, see-through blocks or lines in the daily note, instructions for the AI.
- **Voice dictation** and **Gamification & shop**.

**Any vault layout works.** The assistant is told the folders you actually have. Project notes and notes about people are recognized by the name of their folder (*Projects*, *People*, *Contacts*…, in several languages) or by a property such as `type: project` or `type: person`, never by their title. If yours are elsewhere, choose *Project folders* and *People folders* in the settings.

The interface follows Obsidian's language (English or French). Built-in names you haven't changed (actions, presets) follow it too.

---

## On mobile

- Everything works on phones and tablets. The calendar uses the compact layout, and the AI action preview opens as a bottom sheet.
- In the calendar, **tap** an item for its menu and **long-press** (finger still) to move it. **Long-press an empty slot, then drag** to select a time range. When the day is full, do the same on the **hours** on the left. Swiping to close the sidebar never moves anything by accident. Once tapped, an item also shows its handles: drag its edges to resize it, or its small arrow buttons to push the items around it (tap the up or down arrow to switch between **pushing** and **shrinking**).
- Add **Run an AI action…** to the mobile toolbar (*Settings → Mobile*) to reach your actions in one tap.
- Google Calendar sign-in is done on desktop; events then show up on mobile too.

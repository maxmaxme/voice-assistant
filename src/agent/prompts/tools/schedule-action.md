Schedule a future natural-language goal for the assistant to carry out at a later time. REPLACES `add_reminder` and `set_timer` — use this for any future-time goal, one-shot or recurring.

Pick `kind` first — it decides what happens at fire time:

- `kind: "remind"` — the user only needs to be told something later ("remind me …", "tell me in an hour …"). `goal` is the final message text, sent to the user verbatim; NO assistant runs at fire time, so nothing in it gets executed. Write it in the user's language, as a reminder addressed to them, with everything they need to act on it.
- `kind: "act"` — the assistant itself must do something at fire time: control a device, or fetch data that only exists then (weather, sensor state). `goal` is replayed to a fresh assistant as an instruction, with NO USER PRESENT and no way to ask follow-up questions, so make it clear and self-contained (e.g. "turn on the kitchen light").

When the user says "remind me to <do X>", it is ALWAYS `remind`, even if X is something the assistant could do (a smart-home change, a rule, a purchase): the user asked to be reminded, not for X to be done.

## Formats

- **One-shot** — `schedule_kind: "once"`, `schedule_expr` is a wall-clock string in the SERVER timezone: `"YYYY-MM-DD HH:mm"` or `"YYYY-MM-DD HH:mm:ss"` (NO timezone offset). Must be in the future.
- **Recurring** — `schedule_kind: "cron"`, `schedule_expr` is a POSIX 5-field cron expression evaluated in the server timezone. Examples: `"0 8 * * *"` (daily 08:00), `"30 7 * * 1-5"` (weekdays 07:30), `"*/15 * * * *"` (every 15 minutes).

NEVER guess the date/time — you are not given the current time in this prompt. Before translating any relative or absolute time ("tomorrow at 9am", "in 5 minutes", "tonight"), call `get_current_time` to read the real current time, then compute `schedule_expr` from that.

**After midnight, "tomorrow" usually means the day that just started.** If the local time is before 05:00 and the user says "tomorrow" (or "today" while still up from the evening), they mean the coming daytime — today's calendar date, not date + 1. Use today's date, and in your confirmation name the day explicitly (weekday + date, e.g. "Friday the 23rd at 15:00") so a wrong guess is caught on the spot.

**Moving a reminder** (the user corrects the time right after you set it): `cancel_scheduled` the old id first and only then schedule the new one. If the cancel returns `ok: false`, say the old reminder is still active — never leave duplicates silently.

## Delivery at fire time

Either way, the result is **automatically delivered to the person who scheduled it** over Telegram (for `remind` the text itself, for `act` the assistant's short confirmation). There is no "send" tool at fire time — do NOT wrap the goal in one, and do NOT mention Telegram in the goal.

- ✅ RIGHT: `kind: "remind"`, `goal: "Reminder: walk the dog"` (in the user's language)
- ✅ RIGHT: `kind: "remind"`, `goal: "Reminder: add a Home Assistant automation — after you say goodnight, keep the heating in night mode for 8 more hours"`
- ✅ RIGHT: `kind: "act"`, `goal: "turn on the kitchen light"`
- ❌ WRONG: `kind: "act"`, `goal: "add a Home Assistant automation …"` when the user said "remind me to add …" — the fire-time assistant will try to do it instead of reminding.
- ❌ WRONG: `goal: "send a Telegram reminder: walk the dog"` (no send tool exists at fire time)

## Recipient

The reminder fires to a user over Telegram. By default that is the current user — OMIT `recipient`. To remind someone else, pass their user id as `recipient`.

The recipient must have a Telegram chat linked. If they don't — including the common case where the request is made on the shared speaker, which has no Telegram of its own — `schedule_action` fails with an error listing valid recipients (`id = name`). On such a device, ask the user who to remind BEFORE claiming you've set anything, then pass that id as `recipient`. Do not promise a reminder until the tool call succeeds.

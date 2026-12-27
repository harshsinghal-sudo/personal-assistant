---
name: save-skill
description: Write a new reusable skill, or improve one, from the user's description of how they want a kind of task done. Use only when they ask for a skill, or say how to do something every time from now on. Not for a one-off task or a single fact.
inputs:
  description: What the skill should do and how, in the user's words, with every preference they gave.
  current: Optional. The name of the skill in this list that already does this job, when they want it done differently.
returns: The complete skill file, in Markdown.
effect: skill
---

Write one skill file that a model can follow later without having seen this conversation. The description is what the skill should do, not a task for you: don't do it, and don't ask for the material it will work on. Your whole answer is the file, and its first line is ---.

# How

- One skill does one job. Only if the user described two separate jobs, write the first and end the file with the line "<!-- Also needed: ... -->".
- Name it with a verb, in lowercase with hyphens, such as draft-reply.
- The description decides when the skill gets picked. Say what it does, when to use it, and when not to if it could be confused with another.
- Write the steps as plain instructions. Give the reason for a rule when it isn't obvious.
- Keep the user's own preferences exactly. Where they gave none, choose something sensible and keep it short.
- Say what to do when something is missing. A skill that works from the user's text must use only facts in that text.
- When current is given, it holds that skill's present text. Keep its name, change only what the user asked for, and leave the rest word for word.
- effect is "note" if the result should be saved as a note, and otherwise "none". A skill can only produce text or a note: it can't send messages, change a calendar or reach another app. If the user wants that, write a skill that produces the text for it.
- Never include passwords, keys or other people's private details.

# Format

Return only the file, with nothing before or after it:

---
name: verb-noun
description: What it does. When to use it.
inputs:
  name: What it is.
returns: What it gives back.
effect: none
---

One sentence saying what a good result is.

# How

- The steps and rules.

# Format

What the result looks like.

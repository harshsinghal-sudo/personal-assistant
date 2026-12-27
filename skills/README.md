# Skills

One Markdown file per skill. The planner prompt, [`prompts/extract-actions.md`](../prompts/extract-actions.md), picks which to use, and [`src/main/skills/`](../src/main/skills/) runs them.

1. **Plan (one LLM call).** In a chat, the model calls `use_skills`. The planner gets the user's message and each skill's name, description and inputs, and answers with the steps as JSON.
2. **Check (code).** A step that names a skill or a result that doesn't exist is sent back once, then refused. If the planner has a question, the user is asked first.
3. **Run (usually one LLM call per step).** The skill's text below its header is the system prompt. `$material` (what was pasted), `$last` (the last reply) and `$a1` (an earlier step's result) are replaced by the real text. If a step fails, the ones that need it don't run.
4. **Act (code).** `effect` in the header decides:
   - `none`: the result is shown.
   - `note`: it's saved as a note, with Undo.
   - `skill`: it's saved as a skill once the user approves it. Only `save-skill` has this.

To add a skill for everyone, copy a file here and change it; the file name must match `name`. Skills added or changed in the app are kept in the user's data folder and win over these.

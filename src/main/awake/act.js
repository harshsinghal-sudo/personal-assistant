// Go (PRD Phase 2, Awake mode → 4): runs a brief's action after the user presses Go.
// The target comes from the brief's ref, which code set from where the item came
// from; only the text is the model's (and the user's, who may have edited it) (D20).
// Every Go is written to the actions log.

const { parseSlackSearch } = require("./sources");

const HOUR = 60 * 60 * 1000;
/** After a message that asks something, check for an answer this much later. */
const REPLY_CHECK_AFTER_MS = 4 * HOUR;
/** A reply that doesn't settle the item brings it back this much later. */
const NOT_SETTLED_SNOOZE_MS = 3 * HOUR;
const MAX_TEXT_CHARS = 4_000;

const SLACK_LINK = /https:\/\/[a-z0-9.-]+\.slack\.com\/archives\/[A-Z0-9]+\/p\d+[^\s"')\]]*/i;
const MISSING_SCOPE = /missing_scope|not_allowed_token_type|no_permission|not_authed|invalid_auth|scope/i;

/** "Re: Re: Plan" stays one Re:. */
function replySubject(subject) {
  const text = String(subject ?? "").trim();
  return /^re:/i.test(text) ? text : `Re: ${text}`;
}

/** Where a Slack reply goes: the thread it came from, a new thread under a channel message, or the DM. */
function slackTarget(ref) {
  const target = { channel_id: ref.channel };
  const thread = ref.threadTs ?? (ref.isDm ? null : ref.ts);
  if (thread) target.thread_ts = thread;
  return target;
}

/** Whether the Slack sign-in may post (has chat:write and the send tool is offered). */
function slackCanSend(toolbox, account = "slack") {
  if (!toolbox.has(account, "slack_send_message")) return false;
  const scopes = toolbox.grantedScopes(account);
  return scopes === null || scopes.includes("chat:write");
}

/**
 * @param {{
 *   brief: object,
 *   text?: string,            the user's edited text, if they changed it
 *   toolbox: import("./toolbox").Toolbox,
 *   store: import("./briefs").BriefStore,
 *   copy: (text: string) => void,
 *   open: (url: string) => void,
 *   now?: () => number,
 * }} options
 * @returns {Promise<{ ok: boolean, outcome?: string, error?: string, mode?: string, link?: string | null }>}
 */
async function goBrief({ brief, text, toolbox, store, copy, open, now = Date.now }) {
  const proposal = brief?.proposal;
  if (!proposal) return { ok: false, error: "This brief has nothing to run." };
  const body = String(text ?? proposal.text ?? "").trim().slice(0, MAX_TEXT_CHARS);

  if (proposal.kind === "open") {
    if (!proposal.url) return { ok: false, error: "There's no link to open." };
    open(proposal.url);
    store.logAction({ briefId: brief.id, kind: "open", target: proposal.url, status: "ok" });
    if (brief.source === "calendar" && brief.ref?.joinUrl && proposal.url === brief.ref.joinUrl) {
      store.finish(brief.id, "Joined");
    }
    return { ok: true, mode: "opened", outcome: "Opened" };
  }

  if (!body) return { ok: false, error: "Write the message first." };

  if (proposal.kind === "reply") {
    const ref = brief.ref ?? {};
    if (!ref.channel) return { ok: false, error: "This brief doesn't say where to reply." };
    const account = ref.account ?? "slack";
    const target = slackTarget(ref);
    await toolbox.refresh();
    if (slackCanSend(toolbox, account)) {
      const result = await toolbox.call(account, "slack_send_message", { ...target, message: body });
      if (result.ok && !result.isError) {
        const link = result.text?.match(SLACK_LINK)?.[0] ?? null;
        store.logAction({ briefId: brief.id, kind: "slack_reply", target: JSON.stringify(target), text: body, status: "ok", detail: link });
        afterReply({ brief, store, proposal, ref, target, now, outcome: "Replied in Slack" });
        return { ok: true, mode: "sent", outcome: "Replied in Slack", link };
      }
      const reason = result.ok ? String(result.text ?? "") : String(result.error ?? "");
      store.logAction({ briefId: brief.id, kind: "slack_reply", target: JSON.stringify(target), text: body, status: "failed", detail: reason.slice(0, 300) });
      if (!MISSING_SCOPE.test(reason)) return { ok: false, error: `Slack didn't send it: ${reason.slice(0, 160) || "no answer"}` };
      // Not allowed to post: fall through to copy and open.
    }
    copy(body);
    if (ref.permalink) open(ref.permalink);
    store.logAction({ briefId: brief.id, kind: "slack_reply_copied", target: JSON.stringify(target), text: body, status: "ok" });
    const outcome = "Reply copied and Slack opened: paste it to send";
    afterReply({ brief, store, proposal, ref, target, now, outcome, sent: false });
    return { ok: true, mode: "copied", outcome, link: ref.permalink ?? null };
  }

  if (proposal.kind === "email_draft") {
    const ref = brief.ref ?? {};
    if (!ref.messageId || !ref.from) return { ok: false, error: "This brief doesn't say which email to answer." };
    const account = ref.account ?? "gmail";
    await toolbox.refresh();
    const args = { to: [ref.from], subject: replySubject(ref.subject), body, replyToMessageId: ref.messageId };
    const result = await toolbox.call(account, "create_draft", args, { maxChars: 4_000 });
    if (!result.ok || result.isError) {
      const reason = String(result.ok ? result.text : result.error).slice(0, 200);
      store.logAction({ briefId: brief.id, kind: "email_draft", target: ref.from, text: body, status: "failed", detail: reason });
      return { ok: false, error: `Gmail didn't save the draft: ${reason || "no answer"}` };
    }
    store.logAction({ briefId: brief.id, kind: "email_draft", target: ref.from, text: body, status: "ok", detail: result.structured?.id ?? null });
    const link = ref.viewUrl ?? "https://mail.google.com/mail/#drafts";
    open(link);
    const outcome = "Draft saved in Gmail: check it and press Send";
    store.finish(brief.id, outcome);
    store.cancelFollowupsFor(brief.id);
    return { ok: true, mode: "drafted", outcome, link };
  }

  return { ok: false, error: "This brief has nothing to run." };
}

/** After a Slack reply: close or snooze the brief, and check for an answer later. */
function afterReply({ brief, store, proposal, ref, target, now, outcome, sent = true }) {
  store.cancelFollowupsFor(brief.id);
  if (proposal.settles === false) {
    store.update(brief.id, { outcome: `${outcome}. Back in 3 hours: ${brief.why || "you still have this to do"}` });
    store.snooze(brief.id, now() + NOT_SETTLED_SNOOZE_MS);
  } else {
    store.finish(brief.id, outcome);
  }
  if (sent && proposal.expectReply) {
    store.addFollowup({
      kind: "reply_check",
      briefId: brief.id,
      what: `Did ${brief.who ?? "they"} answer?`,
      dueAt: now() + REPLY_CHECK_AFTER_MS,
      ref: {
        account: ref.account ?? "slack",
        channel: target.channel_id,
        threadTs: target.thread_ts ?? null,
        isDm: Boolean(ref.isDm),
        afterTs: String(now() / 1000),
        who: brief.who ?? null,
        whoId: ref.whoId ?? null,
        permalink: ref.permalink ?? null,
        title: brief.title,
      },
    });
  }
}

/** YYYY-MM-DD of the day before a Unix time: Slack's date filters are by day. */
function dayBefore(seconds) {
  return new Date((Number(seconds) - 86_400) * 1000).toISOString().slice(0, 10);
}

/**
 * Whether anyone besides the user answered in a conversation or thread since afterTs.
 * @returns {Promise<{ replied: boolean, by?: string } | null>} null when Slack couldn't be asked
 */
async function checkSlackReply({ ref, toolbox, me }) {
  const account = ref.account ?? "slack";
  const args = {
    after: String(Math.floor(Number(ref.afterTs))),
    sort: "timestamp",
    limit: 20,
    response_format: "detailed",
    include_context: false,
    natural_language_query: "",
  };
  if (ref.isDm && !ref.threadTs) {
    Object.assign(args, { filters: `after:${dayBefore(ref.afterTs)}`, channel_types: "im,mpim" });
  } else {
    Object.assign(args, { filters: `in:<#${ref.channel}> after:${dayBefore(ref.afterTs)}` });
  }
  const result = await toolbox.call(account, "slack_search_public_and_private", args);
  if (!result.ok || result.isError) return null;
  const answer = parseSlackSearch(result.text).find(
    (m) =>
      m.channelId === ref.channel &&
      m.fromId !== me &&
      Number(m.ts) > Number(ref.afterTs) &&
      (!ref.threadTs || m.threadTs === ref.threadTs || m.ts === ref.threadTs)
  );
  return answer ? { replied: true, by: answer.fromName } : { replied: false };
}

module.exports = { goBrief, checkSlackReply, slackTarget, slackCanSend, replySubject, REPLY_CHECK_AFTER_MS, NOT_SETTLED_SNOOZE_MS };

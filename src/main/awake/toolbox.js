// Calls tools by server kind and plain name ("slack", "slack_search_public_and_private")
// for awake mode's code, which needs no model to decide what to read.

const LIST_WAIT_MS = 10_000;

class Toolbox {
  /** @param {{ listTools: Function, callTool: Function, grantedScopes?: Function }} manager */
  constructor(manager, { log = () => {} } = {}) {
    this.manager = manager;
    this.log = log;
    this.list = { tools: [], servers: [] };
  }

  /** Reads the current tool list. Returns the servers' states. */
  async refresh() {
    try {
      this.list = (await this.manager.listTools({ waitMs: LIST_WAIT_MS })) ?? { tools: [], servers: [] };
    } catch (error) {
      this.log("Awake: tool list failed", { error: String(error?.message ?? error).slice(0, 200) });
      this.list = { tools: [], servers: [] };
    }
    return this.list.servers ?? [];
  }

  /** The offered tool of this kind of server: the built-in server first, then others. */
  find(preset, tool) {
    const matches = (this.list.tools ?? []).filter((t) => t.tool === tool && (t.preset === preset || t.server === preset));
    return matches.find((t) => t.server === preset) ?? matches[0] ?? null;
  }

  has(preset, tool) {
    return Boolean(this.find(preset, tool));
  }

  /** Every read-only tool, for preparing briefs. */
  readTools() {
    return (this.list.tools ?? []).filter((t) => t.readOnly);
  }

  /** The state of a server kind ("ready", "needs_sign_in", …), or null when it isn't set up. */
  status(preset) {
    const servers = (this.list.servers ?? []).filter((s) => s.name === preset || s.preset === preset);
    return servers[0]?.status ?? null;
  }

  /**
   * @returns {Promise<{ ok: boolean, text?: string, structured?: any, isError?: boolean, error?: string, server?: string }>}
   */
  async call(preset, tool, args, { maxChars = 20_000 } = {}) {
    const info = this.find(preset, tool);
    if (!info) return { ok: false, error: `${tool} isn't available` };
    const result = await this.manager.callTool({ name: info.name, args, maxChars });
    return { ...result, server: info.server };
  }

  grantedScopes(name) {
    try {
      return this.manager.grantedScopes?.(name) ?? null;
    } catch {
      return null;
    }
  }
}

module.exports = { Toolbox };

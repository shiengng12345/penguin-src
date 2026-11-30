export const LOG_INVESTIGATION_TOOL_DEFS = [
  {
    name: "list_sls_targets",
    description: "List the SLS targets: every logstore the owner set for a site × environment in Penguin (Settings › 站点与环境 › SLS 日志; sites_list shows them as slsLogstores), in that order, each with its site, env, project, logstore and region. Its aliases include \"<site> <env>\" (e.g. \"CP QAT\"), so target_ids can name a whole place. Nothing is preset: none set, none listed. Read-only.",
    inputSchema: { type: "object", properties: { include_disabled: { type: "boolean", description: "true also lists disabled targets (a logstore saved without its region); default false" } } },
  },
  {
    name: "plan_log_investigation",
    description: "Plan a bounded read-only SLS investigation. The host calls Aliyun SLS as a sibling MCP using pending text-to-SQL/execute calls, then submits results to capture. No business RPC replay.",
    inputSchema: {
      type: "object", required: ["question", "time_range", "clues"], properties: {
        question: { type: "string", description: "What to find out, in one or two sentences" },
        scope: { type: "string", enum: ["auto", "all", "targets"], description: "auto (default) picks targets from the clues, all queries every enabled target, targets uses target_ids / sls_urls" },
        target_ids: { type: "array", items: { type: "string", description: "Target id from list_sls_targets" }, description: "Target ids from list_sls_targets (scope targets)" },
        sls_urls: { type: "array", items: { type: "string", description: "SLS console URL of one logstore" }, description: "SLS console URLs naming the logstores to query" },
        time_range: { type: "object", required: ["from", "to", "timezone"], description: "Time window to search", properties: { from: { type: "string", description: "Window start, ISO-8601 timestamp (unix seconds also accepted)" }, to: { type: "string", description: "Window end, ISO-8601 timestamp (unix seconds also accepted)" }, timezone: { type: "string", description: "IANA timezone of the window, e.g. Asia/Shanghai" } } },
        clues: { type: "object", description: "At least one non-empty clue list", properties: {
          traceIds: { type: "array", items: { type: "string", description: "One trace id" }, description: "Trace ids to look for" },
          requestIds: { type: "array", items: { type: "string", description: "One request id" }, description: "Request ids to look for" },
          playerIds: { type: "array", items: { type: "string", description: "One player id" }, description: "Player ids to look for" },
          proposalIds: { type: "array", items: { type: "string", description: "One proposal id" }, description: "Proposal ids to look for" },
          routes: { type: "array", items: { type: "string", description: "One route or URL path" }, description: "HTTP routes / URL paths to look for" },
          methods: { type: "array", items: { type: "string", description: "One RPC method name" }, description: "RPC method names to look for" },
          keywords: { type: "array", items: { type: "string", description: "One free-text keyword" }, description: "Free-text keywords to look for" },
        } },
        budgets: { type: "object", description: "Optional limits; omitted fields keep the defaults", properties: {
          maxTargets: { type: "integer", description: "Most targets queried; default 6, max 100" },
          maxRowsPerTarget: { type: "integer", description: "Most log rows per target; default 50, max 10000" },
          maxDurationMs: { type: "integer", description: "Total time budget in ms; default 60000, max 3600000" },
          concurrency: { type: "integer", description: "Targets queried at once; default 3, max 32" },
        } },
      },
    },
  },
  {
    name: "capture_log_investigation",
    description: "Continue a planned sibling-MCP SLS investigation with phase-aware results. Final capture correlates Knowledge/Wiki/SLS and writes one sensitive-allowed target-scoped Markdown evidence note per target. No RPC replay.",
    inputSchema: { type: "object", required: ["continuation", "results"], properties: { continuation: { type: "object", description: "The continuation object returned by plan_log_investigation or the previous capture, passed back unchanged" }, results: { type: "array", description: "One envelope per executed pendingCalls entry: the sibling SLS MCP execute result with its phase and page" } } },
  },
  {
    name: "list_evidence_notes",
    description: "List file-backed SLS evidence notes with target, lifecycle, hashes, observation count, and index status. Read-only.",
    inputSchema: { type: "object", properties: { target_id: { type: "string", description: "Only notes of this target id (from list_sls_targets)" }, status: { type: "string", enum: ["draft", "reviewed", "verified", "resolved", "archived"], description: "Only notes in this lifecycle state" }, limit: { type: "integer", description: "Maximum notes returned; default 100" } } },
  },
  {
    name: "set_evidence_status",
    description: "Advance one evidence note through the safe review lifecycle. Does not rewrite verified facts.",
    inputSchema: { type: "object", required: ["slug", "status"], properties: { slug: { type: "string", description: "Evidence note slug, from list_evidence_notes" }, status: { type: "string", enum: ["reviewed", "verified", "resolved", "archived"], description: "Lifecycle state to move the note to" }, from: { type: "string", description: "Expected current state; the change refuses if the note is not in it" } } },
  },
  {
    name: "evidence_doctor",
    description: "Report evidence Markdown/index integrity, orphan rows, malformed notes, and stale locks. Read-only.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "repair_evidence",
    description: "Reindex valid evidence Markdown and remove only dead stale locks. Does not modify evidence facts.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

const NAMES = new Set<string>(LOG_INVESTIGATION_TOOL_DEFS.map((tool) => tool.name));
export function isLogInvestigationTool(name: string): boolean { return NAMES.has(name); }

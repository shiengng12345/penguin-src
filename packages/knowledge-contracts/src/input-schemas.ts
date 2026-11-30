/** JSON-schema-shaped inputs shared by every surface. The schema is a
 * contract/documentation boundary; handlers still perform strict semantic
 * validation before touching the store. Unknown capability inputs use an
 * intentionally open object until their typed schema is promoted here. */
export type KnowledgeInputSchema = {
  type: "object";
  required?: string[];
  anyOf?: Array<{ required: string[] }>;
  allOf?: Array<Record<string, unknown>>;
  properties?: Record<string, Record<string, unknown>>;
  additionalProperties?: boolean;
};

const object = (properties: KnowledgeInputSchema["properties"] = {}, required: string[] = [], additionalProperties = false): KnowledgeInputSchema => ({ type: "object", properties, ...(required.length ? { required } : {}), additionalProperties });
const string = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const number = (description?: string) => ({ type: "number", ...(description ? { description } : {}) });
const boolean = (description?: string) => ({ type: "boolean", ...(description ? { description } : {}) });

// Shared argument descriptions: the same meaning on every tool that takes them.
const repoArg = () => string("Repo name or id, as index_status lists it; omitted means inferred from the target or every indexed repo");
const branchArg = () => string("Branch name; omitted means the repo's master branch (set_master_branch)");
const commitArg = () => string("Exact commit SHA to read that indexed revision instead of the branch head");
const snapshotArg = () => string("Revision snapshot id from an earlier result's locator; pins the exact indexed snapshot");
const fallbackArg = () => boolean("true lets a branch that is not indexed fall back to the nearest indexed revision instead of failing BRANCH_NOT_INDEXED; default false");
const cursorArg = () => string("Opaque continuation cursor returned by the previous page; omit for the first page");
const limitArg = () => number("Maximum items returned per page; the tool caps it and defaults when omitted");
const depthArg = () => number("Graph traversal depth in hops from the target; small values (1-3) keep answers focused");
const targetArg = () => string("Symbol name, node id, identity key, file path or route to start from");
const nodeAliasArg = () => string("Compatibility alias for target: a stable node id");
const symbolAliasArg = () => string("Compatibility alias for target: a symbol name");
const compactArg = () => boolean("true drops duplicated compatibility fields to shrink the answer");
const contractArg = () => string("Requested major contract version as a string; currently \"2\"");

const ownerRootMutationSchema = (): KnowledgeInputSchema => ({
  ...object({
    root_path: string("Absolute owner-approved repository root; required unless path is provided"),
    path: string("Compatibility alias for root_path; required unless root_path is provided"),
    confirmed: boolean("Must be true; use knowledge.doctor mutation_preflight for read-only validation"),
  }, ["confirmed"]),
  anyOf: [{ required: ["root_path"] }, { required: ["path"] }],
});

const searchRevision = {
  type: "object",
  properties: {
    repoId: string("Repository id to search, as index_status lists it"),
    repoName: string("Repository name; alternative to repoId"),
    branch: string("Branch name inside that repository"),
    snapshotId: string("Exact revision snapshot id to search"),
    commitSha: string("Exact indexed commit SHA to search"),
    workingTree: boolean("true searches the uncommitted working-tree overlay"),
  },
  additionalProperties: false,
};

const searchScope = {
  type: "object",
  properties: {
    workspaceId: string("Workspace id that groups several repositories"),
    revisions: { type: "array", items: searchRevision, description: "Repositories/revisions to search; omitted means every indexed repo" },
    paths: { type: "array", items: string("Repo-relative path or prefix"), description: "Only hits under these repo-relative paths or prefixes" },
    languages: { type: "array", items: string("Language id, e.g. typescript"), description: "Only hits in these languages, e.g. typescript, go" },
    kinds: { type: "array", items: string("Node kind, e.g. function"), description: "Only these node kinds, e.g. function, class, endpoint" },
  },
  additionalProperties: false,
};

const searchOptions = {
  type: "object",
  properties: {
    caseSensitive: boolean("Match letter case exactly; default false"),
    wholeWord: boolean("Match whole words only; default false"),
    includeGenerated: boolean("Include generated files; default false"),
    includeVendor: boolean("Include vendored/third-party files; default false"),
    includeExcludedMetadata: boolean("Also return path metadata for files excluded from indexing; default false"),
    semantic: { type: "string", enum: ["off", "fallback", "blend"], description: "Semantic lane: off, fallback (only when lexical finds little) or blend (always mixed in)" },
    compact: boolean("Return compact hits without duplicated fields"),
    explain: boolean("Add ranking explanations to each hit"),
  },
  additionalProperties: false,
};

const searchPage = {
  type: "object",
  properties: { limit: number("Maximum hits per page; default 50"), cursor: string("nextCursor from the previous page; omit for the first page") },
  additionalProperties: false,
};

const SCHEMAS: Record<string, KnowledgeInputSchema> = {
  "knowledge.repository.register": ownerRootMutationSchema(),
  "knowledge.index": ownerRootMutationSchema(),
  "knowledge.rebuild": ownerRootMutationSchema(),
  "knowledge.capabilities": object({ contract_version: contractArg(), compact: compactArg() }),
  "knowledge.search": object({ query: string("Non-empty deterministic or semantic query"), mode: { type: "string", enum: ["auto", "exact", "phrase", "substring", "path", "regex", "lexical", "structural"], description: "Match mode; auto (default) picks from the query shape" }, scope: { ...searchScope, description: "Where to search: repositories, paths, languages, kinds" }, options: { ...searchOptions, description: "Matching switches; all default false / semantic off" }, page: { ...searchPage, description: "Paging: limit and cursor" } }, ["query"]),
  "knowledge.get_hit": object({ snapshot_id: snapshotArg(), file_path: string("Repo-relative file path of the hit"), start_line: number("1-based first line of the hit"), end_line: number("1-based last line of the hit"), start_byte: number("Byte offset of the hit inside the file"), context_lines: number("Extra source lines to include around the hit"), original_revision_id: string("Snapshot id the hit came from; must equal snapshot_id or the call fails HIT_REVISION_MISMATCH"), caller_workspace_id: string("Workspace id of the caller; the hit must belong to one of its repos") }, ["snapshot_id", "file_path"]),
  "knowledge.graph.query": object({ request: { type: "object", description: "Whole graph query as one object (same fields as the top level); used instead of the top-level fields when given" },
    start: { type: "object", description: "Start nodes; give at least one selector", properties: { nodeIds: { type: "array", items: string("Stable node id"), description: "Stable node ids to start from" }, kinds: { type: "array", items: string("Node kind"), description: "Only start nodes of these kinds" }, name: string("Symbol name or identity key to start from"), filePath: string("Start from symbols in this repo-relative file") } },
    traverse: { type: "array", description: "Traversal steps applied in order", items: { type: "object", required: ["edgeTypes", "direction", "minDepth", "maxDepth", "statuses"], properties: { edgeTypes: { type: "array", items: string("Edge type, e.g. calls"), description: "Edge types to follow, e.g. calls, imports" }, direction: { type: "string", enum: ["out", "in", "both"], description: "Follow edges outgoing, incoming or both" }, minDepth: number("Minimum hops, integer >= 0"), maxDepth: number("Maximum hops, integer 0-12, >= minDepth"), statuses: { type: "array", items: { type: "string", enum: ["verified", "candidate"], description: "Edge status to accept" }, description: "Edge statuses to accept: verified and/or candidate" } } } },
    project: { type: "array", items: { type: "string", enum: ["nodes", "edges", "paths", "source", "provenance"], description: "One projection to return" }, description: "What to return: nodes, edges, paths, source, provenance" },
    limit: number("Maximum edges/paths returned, integer 1-500"),
    scope: { type: "object", description: "Revision scope; omitted means the current indexed state", properties: { repoId: string("Repository id to scope to"), branchId: string("Branch id inside the repository"), snapshotId: string("Exact revision snapshot id"), workspaceId: string("Workspace id grouping repositories"), revisions: { type: "array", description: "Several repo revisions to scope to", items: { type: "object", properties: { repoId: string("Repository id"), branch: string("Branch name"), snapshotId: string("Revision snapshot id") } } } } } }, ["start", "traverse", "project", "limit"]),
  "knowledge.context": object({ target: targetArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), depth: depthArg(), limit: limitArg(), cursor: cursorArg(), allow_fallback: fallbackArg() }, ["target"]),
  "knowledge.get_node": object({ id: string("Stable node id"), identity_key: string("Canonical identity key"), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg() }),
  "knowledge.explore": object({ target: targetArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), depth: depthArg(), limit: limitArg(), allow_fallback: fallbackArg(), include_sources: { type: "boolean", description: "false returns relations only; each omission is named in sourcesOmitted" }, max_source_lines: number("Total source-line budget across returned snippets; default 800, 0 sends none") }, ["target"]),
  "knowledge.explain": object({ target: string("Node id, identity key, or symbol name"), symbol: string("Compatibility alias for target"), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg() }, ["target"]),
  "knowledge.locate": object({ target: targetArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), depth: depthArg(), limit: limitArg(), allow_fallback: fallbackArg() }, ["target"]),
  "knowledge.flow": object({ target: targetArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg(), limit: { type: "number", description: "Maximum returned hops per page; defaults to 20 and is capped at 100" }, cursor: string("Signed continuation cursor returned by the previous flow page"), compact: boolean("Remove duplicate flow projections while retaining canonical hops and evidence") }, ["target"]),
  "knowledge.affected": object({
    target: string("Node target; mutually exclusive with file, files, and path"),
    node: string("Node target; mutually exclusive with file, files, and path"),
    symbol: string("Node target; mutually exclusive with file, files, and path"),
    files: { type: "array", items: string(), description: "Repo-relative file paths; mutually exclusive with target, node, and symbol" },
    file: string("Repo-relative file path; mutually exclusive with target, node, and symbol"),
    path: string("Repo-relative file path; mutually exclusive with target, node, and symbol"),
    repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg(),
  }),
  "knowledge.path": object({ from: string("Start symbol, node id or identity key"), to: string("End symbol, node id or identity key"), source: string("Compatibility alias for from"), target: string("Compatibility alias for to"), depth: depthArg(), limit: limitArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg() }, ["from", "to"]),
  "knowledge.callers": object({ target: targetArg(), node: nodeAliasArg(), symbol: symbolAliasArg(), depth: depthArg(), limit: limitArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg() }),
  "knowledge.callees": object({ target: targetArg(), node: nodeAliasArg(), symbol: symbolAliasArg(), depth: depthArg(), limit: limitArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg() }),
  "knowledge.impact": object({ target: targetArg(), node: nodeAliasArg(), symbol: symbolAliasArg(), depth: depthArg(), limit: limitArg(), repo: repoArg(), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg() }),
  "knowledge.index_status": object({
    mode: { type: "string", enum: ["detailed", "compact"], description: "detailed (default) lists every repo and branch; compact gives a summary" },
    reset_manifest_path: string("Optional immutable reset manifest beside the active knowledge database; returns its read-only owner status projection"),
  }),
  "knowledge.semantic_status": object({ scopeKey: string("Optional repo scope key; omit for the aggregate owner-local status") }),
  "knowledge.semantic_control": {
    ...object({
      action: { type: "string", enum: ["pause", "resume", "retry", "cancel"] },
      scopeKey: string("Required repo scope key"),
      generationId: string("Required for retry and cancel; forbidden for pause and resume"),
      operationToken: { type: "string", minLength: 8, description: "Required caller-generated correlation/idempotency token" },
    }, ["action", "scopeKey", "operationToken"]),
    allOf: [
      {
        if: { properties: { action: { enum: ["retry", "cancel"] } }, required: ["action"] },
        then: { required: ["generationId"] },
      },
      {
        if: { properties: { action: { enum: ["pause", "resume"] } }, required: ["action"] },
        then: { not: { required: ["generationId"] } },
      },
    ],
  },
  "knowledge.set_master_branch": object({ repo: string("Repo name or id, as index_status lists it"), branch: string("Indexed branch to make the repo default (master) branch") }, ["repo", "branch"]),
  "knowledge.note.write": object({ action: string("create_page, append_note or link_pages"), title: string("Page title for create_page / append_note"), identity_key: string("Identity key the note is about (create_page / append_note)"), text: string("Markdown body for create_page / append_note; recorded as an AI draft"), src: string("link_pages: node id of the page to link from (required)"), dst: string("link_pages: node id of the page to link to"), edge_type: string("link_pages: edge type; default wikilink") }, ["action"]),
  "knowledge.note.list": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg(), limit: limitArg(), cursor: cursorArg() }),
  "knowledge.source.register": object({ type: string(), location: string(), config: { type: "object" }, allow_hosts: { type: "array", items: string() } }, ["type", "location"]),
  "knowledge.source.sync": object({ id: string() }, ["id"]),
  "knowledge.source.remove": object({ id: string(), confirmed: boolean() }, ["id"]),
  "knowledge.saved_query.write": object({ name: string(), request: { type: "object" }, confirmed: boolean() }, ["name", "request"]),
  "knowledge.saved_query.run": object({ name: string("Saved query name, from knowledge_saved_query_list"), cursor: cursorArg(), limit: limitArg() }, ["name"]),
  "knowledge.package_dependencies": object({ subject: string("Package name (e.g. @scope/pkg) or workspace package path"), direction: { type: "string", enum: ["dependencies", "dependents", "both"], description: "What it uses (dependencies), what uses it (dependents) or both" }, transitive: boolean("true follows indirect dependencies too; default direct only"), max_depth: number("Maximum dependency hops when transitive"), limit: limitArg() }, ["subject"]),
  "knowledge.dependency_path": object({ from: string("Package the path starts at"), to: string("Package the path must reach"), max_depth: number("Maximum dependency hops searched") }, ["from", "to"]),
  "knowledge.analyze_repository": object({ query: string("Natural-language question about the repository"), repo: repoArg(), focus: string("auto (default), dependency, logging, calls or architecture"), limit: limitArg() }, ["query"]),
  "knowledge.memory.remember": object({ class: string(), repo_id: string(), workspace_id: string(), global: boolean(), subject: string(), body: string(), source: { type: "array" }, confidence: number(), retention: string() }, ["subject", "body"]),
  "knowledge.memory.recall": object({ repo_id: string("Only memories scoped to this repo id"), workspace_id: string("Only memories scoped to this workspace id") }),
  "knowledge.memory.forget": object({ id: string(), confirmed: boolean() }, ["id"]),
  // Declared because they are now implemented: an agent asking for one repo's
  // dead code used to get every repo's, with nothing saying so.
  "knowledge.architecture": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg() }),
  "knowledge.dead_code": object({ limit: limitArg(), cursor: cursorArg(), repo: string("Repo name or id — without it the answer spans every indexed repo"), path: string("Repo-relative path prefix, e.g. apps/promotion/src"), branch: branchArg(), compact: compactArg() }),
  "knowledge.artifact.import": object({ artifact_base64: string(), base_database_base64: string(), capability_hash: string(), confirmed: boolean() }, ["artifact_base64"]),
  "knowledge.coverage": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), path: string("Repo-relative path prefix"), kind: { type: "string", enum: ["excluded", "failed", "stale", "unresolved"], description: "Only coverage gaps of this kind" }, limit: limitArg(), cursor: cursorArg() }),
  "knowledge.endpoints": object({
    repo: string("Repo name or id"),
    branch: branchArg(),
    commit_sha: commitArg(),
    snapshot_id: snapshotArg(),
    protocol: { type: "string", enum: ["grpc", "http", "kafka", "rest", "graphql"], description: "Only endpoints of this protocol" },
    service: string("Exact gRPC service name, package suffix accepted"),
    method: string("Exact endpoint method name, case-insensitive"),
    path: string("Repo-relative endpoint evidence path or prefix"),
    handled_only: boolean("Return only endpoints with a handler in the selected revision"),
    provenance_kind: { type: "string", enum: ["definition", "client", "handler", "test"], description: "Only endpoints with evidence of this kind" },
    limit: limitArg(),
    cursor: cursorArg(),
    compact: boolean("Omit duplicated compatibility mirrors and report the byte reduction"),
  }),
  "knowledge.file_symbols": object({ repo: string("Repo name or id"), branch: string("Branch name"), path: string("Repo-relative file path"), commit_sha: commitArg(), snapshot_id: snapshotArg(), limit: limitArg(), cursor: cursorArg() }, ["path"]),
  "knowledge.service_graph": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), include_direct_neighbours: boolean("Also include services one hop outside the repo"), layout: { type: "string", enum: ["hierarchical", "force"], description: "Graph layout hint for the returned positions" } }),
  "knowledge.local_graph": object({ node: string("Stable node id"), target: string("Compatibility alias for node"), depth: depthArg() }),
  "knowledge.repository_graph": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), allow_fallback: fallbackArg(), limit: { type: "number", description: "Maximum returned nodes; defaults to 50 and is capped at 150" }, edge_limit: { type: "number", description: "Maximum returned edges; defaults to 200 and is capped at 1000" } }, ["repo"]),
  "knowledge.files": object({ repo: string("Repo name or id"), branch: branchArg(), commit_sha: commitArg(), snapshot_id: snapshotArg(), limit: limitArg(), cursor: cursorArg() }, ["repo"]),
  "knowledge.onboarding.generate": object({ repo: string("Repo name or id") }),
  "knowledge.doctor": object({
    deep: boolean("Run the expensive full SQLite integrity and foreign-key scans; false by default"),
    reconcile: {
      type: "object",
      description: "Independently compare checkout source truth with the persisted index for one configured root",
      properties: {
        root_path: string("Absolute configured corpus root; omit to check all registered repositories"),
        path: string("Compatibility alias for root_path"),
        strict: boolean("Return ok=false when any repository is incomplete or has a reconciliation gap"),
      },
      additionalProperties: false,
    },
    mutation_preflight: {
      type: "object",
      description: "Read-only validation for owner-local register/index/rebuild inputs; never performs the mutation",
      required: ["action"],
      anyOf: [{ required: ["root_path"] }, { required: ["path"] }],
      properties: {
        action: { type: "string", enum: ["register", "index", "rebuild"], description: "Owner operation to validate without running it" },
        root_path: string("Absolute owner-approved repository root"),
        path: string("Compatibility alias for root_path"),
      },
      additionalProperties: false,
    },
  }),
};

const OPEN_SCHEMA = object({}, [], true);

export function canonicalInputSchema(capabilityId: string): KnowledgeInputSchema {
  return SCHEMAS[capabilityId] ?? OPEN_SCHEMA;
}

export function listCanonicalInputSchemas(): Readonly<Record<string, KnowledgeInputSchema>> {
  return SCHEMAS;
}

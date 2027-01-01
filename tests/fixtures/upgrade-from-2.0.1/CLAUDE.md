# mine

keep this

<!-- BEGIN PENGUIN KNOWLEDGE (auto-managed) -->
## Penguin Knowledge

Code repos on this machine are indexed by **Penguin Knowledge** (a local code
knowledge graph). Before reading files to understand or change code, query it —
faster and more precise than grep/manual reading:

- Start MCP code-understanding work with `knowledge_explore` (source, flow, tests, trust)
- Use `knowledge_search` for exact symbol discovery and `get_node` for one source
- Use `explore_graph` for narrow traversal; inspect `queryDiagnostics` before trusting empty results
- `penguin context <symbol|route>` — callers, callees, types, routes, tests, notes
- `penguin flow <endpoint|symbol>` — linear execution chain (endpoint→service→db→…)
- `penguin affected <file>…` — blast radius of a change; `penguin search <query>` — find symbols
- `penguin architecture` — repo overview; `penguin services` — cross-service map

The same data is exposed as `penguin` MCP tools when the MCP server is configured.
Re-index after edits with `penguin index`.
<!-- END PENGUIN KNOWLEDGE (auto-managed) -->

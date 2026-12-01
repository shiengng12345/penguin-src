// The Penguin Skill as the MCP server serves it: SKILL.md for the read-only penguin_guide tool, and guide.txt as the
// short `guide` in initialize's instructions. esbuild bundles both as text (guide.txt by its default .txt loader,
// SKILL.md by the import attribute), so nothing is read from disk at run time; the app installs the same SKILL.md
// (src-tauri/src/penguin_skill, include_str!).
import skill from "../skills/penguin/SKILL.md" with { type: "text" };
import guide from "../skills/penguin/guide.txt";

export const PENGUIN_SKILL_MD: string = skill;
export const PENGUIN_GUIDE: string = guide.trim();

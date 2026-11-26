// Embeds skill.md (the single source of truth for the agent guide) into the
// Worker so that GET /guide (HTML) and GET /skill.md (raw Markdown) always
// serve the same content. Run `bun run build:skill` after editing skill.md
// (bun run dev / deploy / typecheck / test already do this).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = readFileSync(join(root, 'skill.md'), 'utf8');

const m = skill.match(/Guide version:\s*([0-9]+\.[0-9]+\.[0-9]+)/);
if (!m) {
  console.error('skill.md must contain a "Guide version: X.Y.Z" line.');
  process.exit(1);
}

const out = `// GENERATED from skill.md — do not edit. Run \`bun run build:skill\`.
export const GUIDE_VERSION = ${JSON.stringify(m[1])};
export const SKILL_MD = ${JSON.stringify(skill)};
`;
writeFileSync(join(root, 'src', 'skill.generated.ts'), out);
console.log(`skill.generated.ts written (guide version ${m[1]}).`);

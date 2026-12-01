#!/usr/bin/env node
/**
 * Repository hygiene, privacy, brand purity, and secret/path leak gate.
 * Ensures zero personal filesystem paths, zero legacy brand references, zero tokens, and valid skill frontmatter.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "__pycache__"]);

const SAFE_DOC_USER_PLACEHOLDERS = new Set([
  "you",
  "user",
  "username",
  "yourname",
  "your-user",
  "alice",
  "bob",
  "example",
  "placeholder",
  "runner",
  "admin",
  "default",
  "public",
  "shared",
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const dynamicPatterns = [];
try {
  const currentUser = userInfo().username?.trim();
  if (currentUser && currentUser.length >= 3 && !SAFE_DOC_USER_PLACEHOLDERS.has(currentUser.toLowerCase())) {
    dynamicPatterns.push(new RegExp(`(?:/Users/|\\\\Users\\\\)${escapeRegExp(currentUser)}\\b`, "i"));
  }
} catch {}

// Build dynamically so this file itself does not contain literal forbidden strings or hardcoded personal usernames
const FORBIDDEN_PATTERNS = [
  ...dynamicPatterns,
  /gho_[A-Za-z0-9_]{20,}/,
  /ghp_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  new RegExp("current_" + "chrome_"),
  new RegExp("z" + "code", "i"),
  new RegExp("macos-computer-use-" + "kit", "i"),
];

const USER_HOME_PATH_RE = /(?:\/Users\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]{2,})/g;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

let violations = 0;
for (const file of walk(rootDir)) {
  const rel = relative(rootDir, file).replace(/\\/g, "/");
  const content = readFileSync(file, "utf-8");
  for (const pat of FORBIDDEN_PATTERNS) {
    if (pat.test(content)) {
      console.error(`[lint:FAIL] Forbidden pattern ${pat} matched in ${rel}`);
      violations++;
    }
  }

  if (rel !== "scripts/lint.mjs") {
    for (const match of content.matchAll(USER_HOME_PATH_RE)) {
      const candidateUser = match[1];
      if (!SAFE_DOC_USER_PLACEHOLDERS.has(candidateUser.toLowerCase())) {
        console.error(`[lint:FAIL] Hardcoded personal home directory path '${match[0]}' in ${rel}`);
        violations++;
      }
    }
  }
}

for (const skillRel of [
  "skills/computer-use-orchestrator/SKILL.md",
  "skills/zov-computer-use/SKILL.md",
]) {
  const text = readFileSync(join(rootDir, skillRel), "utf-8");
  if (!/^---\r?\nname:/.test(text)) {
    console.error(`[lint:FAIL] Missing YAML frontmatter in ${skillRel}`);
    violations++;
  }
}

if (violations > 0) {
  console.error(`[lint] Failed with ${violations} violation(s).`);
  process.exit(1);
}

console.log("[lint] All privacy, brand, secret, and skill frontmatter checks passed.");

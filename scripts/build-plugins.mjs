#!/usr/bin/env node
// Builds the plugins' skill and command texts from one source (spec 2026-12-02 FR-C20, D-C11).
//   node scripts/build-plugins.mjs           write plugins/<client>/… from plugins/_shared
//   node scripts/build-plugins.mjs --check   exit 1 if a built file differs (CI)
// Source: plugins/_shared/<file> with {{VAR}} from targets.json and client blocks
// {{#client a,b}}…{{/client}} (blocks may nest). A block whose opening tag ends its line is a block
// of whole lines.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shared = join(root, "plugins", "_shared");
const targets = JSON.parse(readFileSync(join(shared, "targets.json"), "utf8"));
const clients = new Set(Object.keys(targets));

// innermost blocks first (the body has no opening tag), repeated until none are left
const BLOCK = /\{\{#client ([\w,-]+)\}\}(\n?)((?:(?!\{\{#client)[\s\S])*?)\{\{\/client\}\}(\n?)/g;
const VAR = /\{\{([A-Z_]+)\}\}/g;

/** Renders one source text for `client`; unknown clients and variables are errors. */
export function render(text, client, vars, source = "source") {
  let blocks = text;
  for (let prev = ""; prev !== blocks; ) {
    prev = blocks;
    blocks = blocks.replace(BLOCK, (_, list, open, body, close) => {
      const names = list.split(",");
      for (const n of names) {
        if (!clients.has(n)) throw new Error(`${source}: unknown client "${n}" in a block`);
      }
      const keep = names.includes(client);
      // whole-line block: the newlines after both tags belong to the tags
      if (open) return keep ? body : "";
      return (keep ? body : "") + close;
    });
  }
  const out = blocks.replace(VAR, (_, name) => {
    if (!(name in vars)) throw new Error(`${source}: ${client} has no variable ${name}`);
    return vars[name];
  });
  if (out.includes("{{")) throw new Error(`${source}: unclosed template tag for ${client}`);
  return out;
}

function build() {
  const files = [];
  for (const [client, t] of Object.entries(targets)) {
    for (const [src, dest] of Object.entries(t.files)) {
      const text = readFileSync(join(shared, src), "utf8");
      files.push({
        path: join(root, "plugins", t.dir, dest),
        text: render(text, client, t.vars, `_shared/${src}`),
      });
    }
  }
  return files;
}

const check = process.argv.includes("--check");
const files = build();
const stale = [];
for (const f of files) {
  const current = existsSync(f.path) ? readFileSync(f.path, "utf8") : null;
  if (current === f.text) continue;
  if (check) {
    stale.push(f.path.slice(root.length + 1));
  } else {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.text);
    console.log(`built ${f.path.slice(root.length + 1)}`);
  }
}
if (stale.length) {
  console.error(
    `plugin texts differ from plugins/_shared: ${stale.join(", ")}\n` +
      "edit plugins/_shared and run `pnpm build:plugins`",
  );
  process.exit(1);
}
if (check) console.log(`plugin texts match plugins/_shared (${files.length} files)`);

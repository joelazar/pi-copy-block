import assert from "node:assert/strict";
import test from "node:test";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { extractFencedBlocks, findRecentBlocks } from "../index.ts";

function assistant(...content: unknown[]): SessionEntry {
  return {
    type: "message",
    message: { role: "assistant", content },
  } as unknown as SessionEntry;
}

function user(text: string): SessionEntry {
  return {
    type: "message",
    message: { role: "user", content: text },
  } as unknown as SessionEntry;
}

function fenced(code: string): { type: "text"; text: string } {
  return { type: "text", text: `\`\`\`bash\n${code}\n\`\`\`` };
}

test("searches the ten most recent assistant replies, newest first", () => {
  const branch = Array.from({ length: 11 }, (_, i) => [
    assistant(fenced(`command-${i}`)),
    user(`prompt-${i}`),
  ]).flat();

  const blocks = findRecentBlocks(branch);

  assert.equal(blocks.length, 10);
  assert.deepEqual(blocks[0], { age: 1, lang: "bash", code: "command-10" });
  assert.deepEqual(blocks[9], { age: 10, lang: "bash", code: "command-1" });
});

test("counts age by assistant reply, not by entry", () => {
  const branch = [
    assistant(fenced("old")),
    user("a"),
    user("b"),
    assistant({ type: "text", text: "no block here" }),
    user("c"),
    assistant(fenced("new")),
  ];

  assert.deepEqual(findRecentBlocks(branch), [
    { age: 1, lang: "bash", code: "new" },
    { age: 3, lang: "bash", code: "old" },
  ]);
});

test("lists fenced blocks before bash tool calls", () => {
  const branch = [
    assistant(
      { type: "text", text: "```sh\necho from prose\n```\n\n```\nno lang\n```" },
      { type: "toolCall", name: "bash", arguments: { command: "printf from-tool" } },
      { type: "toolCall", name: "read", arguments: { path: "x" } },
    ),
  ];

  assert.deepEqual(findRecentBlocks(branch), [
    { age: 1, lang: "sh", code: "echo from prose" },
    { age: 1, lang: "", code: "no lang" },
    { age: 1, lang: "bash", code: "printf from-tool" },
  ]);
});

test("puts older fenced blocks ahead of newer bash tool calls", () => {
  const branch = [
    assistant(fenced("old fence")),
    assistant({ type: "toolCall", name: "bash", arguments: { command: "ls" } }),
  ];

  assert.deepEqual(findRecentBlocks(branch), [
    { age: 2, lang: "bash", code: "old fence" },
    { age: 1, lang: "bash", code: "ls" },
  ]);
});

test("handles nested, tilde and symbol-tagged fences", () => {
  const text = "````md\n```bash\nls\n```\n````\n\n~~~c++\nint x;\n~~~";

  assert.deepEqual(extractFencedBlocks(text), [
    { lang: "md", code: "```bash\nls\n```" },
    { lang: "bash", code: "ls" },
    { lang: "c++", code: "int x;" },
  ]);
});

test("dedents fences nested under list items", () => {
  const text = "1. Apply:\n   ```yaml\n   a:\n     b: 1\n   ```";

  assert.deepEqual(extractFencedBlocks(text), [{ lang: "yaml", code: "a:\n  b: 1" }]);
});

test("preserves newlines inside a fenced script", () => {
  const script = "for file in *.txt; do\n  printf '%s\\n' \"$file\"\ndone";

  assert.deepEqual(extractFencedBlocks(`\`\`\`bash\n${script}\n\`\`\`\n`), [
    { lang: "bash", code: script },
  ]);
});

test("returns nothing when no reply has a block", () => {
  const branch = [assistant({ type: "text", text: "There is no command in this reply." })];

  assert.deepEqual(findRecentBlocks(branch), []);
});

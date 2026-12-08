import {
  copyToClipboard,
  highlightCode,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

const COMMAND = "copy-block";
const RECENT_REPLIES = 10;
const PREVIEW_WIDTH = 80;
const PICKER_MIN_ROWS = 8;
const PICKER_LIST_MAX_WIDTH = 52;

export type Fence = {
  lang: string;
  code: string;
};

export type Block = Fence & {
  age: number;
};

const OPENER = /^ *(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;

function dedent(lines: string[]): string {
  const indent = Math.min(
    ...lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length),
  );
  return lines
    .map((line) => line.slice(indent))
    .join("\n")
    .replace(/^\s*\n|\s+$/g, "");
}

export function extractFencedBlocks(text: string): Fence[] {
  const lines = text.split("\n");
  const fences: Fence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPENER.exec(lines[i] as string);
    if (!open) continue;
    const marker = open[1] as string;
    const closer = new RegExp(`^ *${marker[0]}{${marker.length},}\\s*$`);
    let end = i + 1;
    while (end < lines.length && !closer.test(lines[end] as string)) end++;
    const body = lines.slice(i + 1, end);
    const code = dedent(body);
    if (code) fences.push({ lang: open[2] ?? "", code }, ...extractFencedBlocks(body.join("\n")));
    i = end;
  }
  return fences;
}

export function findRecentBlocks(branch: SessionEntry[]): Block[] {
  const fenced: Block[] = [];
  const commands: Block[] = [];
  let age = 0;
  for (let i = branch.length - 1; i >= 0 && age < RECENT_REPLIES; i--) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    age++;
    for (const block of entry.message.content) {
      if (block.type === "text") {
        for (const fence of extractFencedBlocks(block.text)) fenced.push({ ...fence, age });
      } else if (
        block.type === "toolCall" &&
        block.name.toLowerCase() === "bash" &&
        typeof block.arguments.command === "string"
      ) {
        commands.push({ lang: "bash", code: block.arguments.command, age });
      }
    }
  }
  return [...fenced, ...commands];
}

function preview(code: string): string {
  return truncateToWidth(code.split("\n")[0] ?? "", PREVIEW_WIDTH, "…");
}

function pickBlock(ctx: ExtensionContext, blocks: Block[]): Promise<Block | undefined> {
  return ctx.ui.custom<Block | undefined>((tui, theme, kb, done) => {
    const panes = blocks.map(({ lang, code }) => highlightCode(code.replaceAll("\t", "   "), lang));
    const paneLines = Math.max(...panes.map((pane) => pane.length));
    let cursor = 0;
    let listOffset = 0;
    let paneOffset = 0;
    let height = PICKER_MIN_ROWS;

    const move = (delta: number) => {
      cursor = (cursor + delta + blocks.length) % blocks.length;
      paneOffset = 0;
    };

    return {
      render(width: number): string[] {
        const cap = Math.max(PICKER_MIN_ROWS, Math.floor(tui.terminal.rows / 2));
        const listWidth = Math.min(PICKER_LIST_MAX_WIDTH, Math.max(20, Math.floor(width * 0.35)));
        const paneWidth = Math.max(20, width - listWidth - 3);

        const pane = panes[cursor] as string[];
        height = Math.min(cap, Math.max(blocks.length, paneLines));
        if (cursor < listOffset) listOffset = cursor;
        if (cursor >= listOffset + height) listOffset = cursor - height + 1;
        paneOffset = Math.min(paneOffset, Math.max(0, pane.length - height));

        const separator = theme.fg("borderMuted", "│");
        const body: string[] = [];
        for (let i = 0; i < height; i++) {
          const index = listOffset + i;
          const block = blocks[index];
          const left = truncateToWidth(
            block === undefined
              ? ""
              : `${index === cursor ? theme.fg("accent", "❯ ") : "  "}${theme.fg("dim", `R${block.age}`)} ${preview(block.code)}`,
            listWidth,
            "…",
            true,
          );
          const right = truncateToWidth(pane[paneOffset + i] ?? "", paneWidth, "…");
          body.push(`${left} ${separator} ${right}`);
        }

        const scrollHint = pane.length > height ? " • ←→ scroll" : "";
        const footer = theme.fg("dim", `↑↓ move${scrollHint} • enter copy • esc cancel`);
        return [theme.fg("accent", theme.bold("Which block to copy?")), "", ...body, "", footer];
      },
      invalidate() {},
      handleInput(data: string) {
        if (kb.matches(data, "tui.select.up")) move(-1);
        else if (kb.matches(data, "tui.select.down")) move(1);
        else if (matchesKey(data, Key.left)) paneOffset = Math.max(0, paneOffset - Math.floor(height / 2));
        else if (matchesKey(data, Key.right)) paneOffset += Math.floor(height / 2);
        else if (kb.matches(data, "tui.select.confirm")) done(blocks[cursor]);
        else if (kb.matches(data, "tui.select.cancel")) done(undefined);
        tui.requestRender();
      },
    };
  });
}

async function selectBlock(ctx: ExtensionContext, blocks: Block[]): Promise<Block | undefined> {
  const labels = blocks.map((block) => `R${block.age} ${preview(block.code)}`);
  const choice = await ctx.ui.select("Which block to copy?", labels);
  return choice === undefined ? undefined : blocks[labels.indexOf(choice)];
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand(COMMAND, {
    description: `Copy a code block from the last ${RECENT_REPLIES} assistant replies to clipboard`,
    getArgumentCompletions: (prefix) =>
      "last".startsWith(prefix) ? [{ value: "last", label: "last", description: "Copy the newest block without a picker" }] : null,
    handler: async (args, ctx) => {
      const blocks = findRecentBlocks(ctx.sessionManager.getBranch());

      if (blocks.length === 0) {
        ctx.ui.notify(
          `No code blocks in the last ${RECENT_REPLIES} assistant replies`,
          "warning",
        );
        return;
      }

      const block =
        blocks.length === 1 || args.trim() === "last"
          ? (blocks[0] as Block)
          : ctx.mode === "tui"
            ? await pickBlock(ctx, blocks)
            : await selectBlock(ctx, blocks);
      if (block === undefined) return;

      try {
        await copyToClipboard(block.code);
        ctx.ui.notify(
          `Copied from reply ${block.age}: ${preview(block.code)}`,
          "info",
        );
      } catch (err) {
        ctx.ui.notify(`Failed to copy: ${err}`, "error");
      }
    },
  });
}

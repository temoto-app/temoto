/**
 * TODO 1014: Markdown export of a conversation (`exportMarkdown`). Images become only a `[image]` marker, tool_result is not part of the material, and the inside of code blocks is left alone.
 */
import { describe, expect, it } from "vitest";
import { buildExportTurns } from "../src/shared/conversation-export.js";
import {
  exportMarkdown,
  replaceImages,
} from "../src/shared/conversation-export-md.js";
import type { AiosEvent } from "../src/shared/agent.js";

const ev = (
  id: string,
  kind: string,
  payload: unknown,
  extra: object = {},
): AiosEvent =>
  ({ id, ts: 1, kind, payload, ...extra }) as unknown as AiosEvent;

describe("exportMarkdown (TODO 1014)", () => {
  it("messages are quoted, answers stay as is, and a horizontal rule goes between turns; tool_result, thinking and subagents do not appear", () => {
    const turns = buildExportTurns([
      ev("1", "user_text", { text: "Question\n\nsecond line" }),
      ev("2", "thinking", { text: "secret thought" }),
      ev("3", "tool_result", { toolUseId: "x", text: "SECRET_RESULT" }),
      ev("4", "assistant_text", { text: "Answer **bold**" }),
      ev("5", "assistant_text", { text: "sub" }, { actor: "subagent" }),
    ]);
    const md = exportMarkdown({ title: "Ti\ntle", meta: "aios · now", turns });
    expect(md).toBe(
      "# Ti tle\n\naios · now\n\n---\n\n> Question\n>\n> second line\n\nAnswer **bold**\n",
    );
    expect(md).not.toContain("secret");
    expect(md).not.toContain("SECRET_RESULT");
  });

  it("image notation becomes only an [image] marker and shows no URI or path", () => {
    const md = exportMarkdown({
      title: "t",
      meta: "m",
      turns: [
        {
          number: 1,
          question: null,
          answers: [
            'look ![figure](file:///Users/me/a.png) and ![x][r] and <img src="/b.png" alt="">',
          ],
        },
      ],
    });
    expect(md).toContain("look [image] and [image] and [image]");
    expect(md).not.toContain("a.png");
    expect(md).not.toContain("b.png");
  });

  it("does not touch image notation inside a code block; the attachment marker is relabeled to the display language", () => {
    expect(replaceImages("```md\n![a](b.png)\n```\n![a](b.png)")).toBe(
      "```md\n![a](b.png)\n```\n[image]",
    );
    const md = exportMarkdown({
      title: "t",
      meta: "m",
      turns: [
        {
          number: 1,
          question: { id: "1", ts: 1, text: "(Attachment: a.png)" },
          answers: [],
        },
      ],
      relabel: (text) => text.replace("Attachment", "attached"),
    });
    expect(md).toContain("> (attached: a.png)");
  });

  it("reference definition lines, and URLs with parentheses, <…> or a title, are removed too", () => {
    const out = replaceImages(
      "![a][1] and ![b](/Users/alice/a (1).png) and ![c](<my pic.png> \"t\") and ![d](u.png 't') and ![e]\n\n[1]: /Users/alice/Desktop/secret.png\n[e]: x.png\n[ref]: file:///Users/alice/x\n[ok]: https://example.com",
    );
    expect(out).toBe(
      "[image] and [image] and [image] and [image] and [image]\n\n[ok]: https://example.com",
    );
    expect(replaceImages("`![a](b.png)` ![a](b.png)")).toBe(
      "`![a](b.png)` [image]",
    );
    expect(replaceImages("![a](b.png")).toBe("![a](b.png");
  });
});

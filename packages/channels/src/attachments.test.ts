import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { context, tempDir } from "@aliou/pi-durable-testing";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it } from "vitest";
import { inbound, type SetupOptions, setup } from "../test/support";

describe("attachments", () => {
  const files = [
    { name: "cat.png", mimeType: "image/png", url: "https://files.test/cat" },
    {
      name: "../report.pdf",
      mimeType: "application/pdf",
      url: "https://files.test/report",
    },
  ];
  const bytes: Record<string, string> = {
    "https://files.test/cat": "png-bytes",
    "https://files.test/report": "%PDF quarterly numbers",
  };

  function withFiles(options: SetupOptions = {}) {
    const seen: { text: string; images: string[] } = { text: "", images: [] };
    const test = setup({
      ...options,
      respond: (text, last) => {
        const parts =
          typeof last?.content === "string" ? [] : (last?.content ?? []);
        seen.text = text;
        seen.images = parts.flatMap((part) =>
          part.type === "image" ? [part.mimeType] : [],
        );
        return fauxAssistantMessage("got it");
      },
    });
    test.adapter.fetchFile = async (url) => {
      const body = bytes[url];
      if (body === undefined) throw new Error("gone");
      return new TextEncoder().encode(body);
    };
    return { test, seen };
  }

  it("saves files in the conversation's environment and shows images", async () => {
    const cwd = await tempDir();
    const env = new NodeExecutionEnv({ cwd });
    const { test, seen } = withFiles({ env: () => env });
    const { harness, deliver } = await test.open(new MemoryStorage());
    await deliver({ ...inbound("look", "evt-1"), files });
    await harness.waitForIdle(context);
    const lines = seen.text.split("\n");
    expect(lines[0]).toBe("look");
    const paths = lines
      .slice(1)
      .map((line) => /^Attached file (\S+) \(/.exec(line)?.[1]);
    expect(paths.map((path) => path && basename(path))).toEqual([
      "cat.png",
      "report.pdf",
    ]);
    expect(
      paths.every((path) =>
        path?.startsWith(join(cwd, ".channels", "attachments")),
      ),
    ).toBe(true);
    await expect(readFile(paths[1] ?? "", "utf8")).resolves.toBe(
      "%PDF quarterly numbers",
    );
    expect(seen.images).toEqual(["image/png"]);
    await harness.close(context);
  });

  it("keeps files with the same name apart", async () => {
    const env = new NodeExecutionEnv({ cwd: await tempDir() });
    const { test, seen } = withFiles({ env: () => env });
    const { harness, deliver } = await test.open(new MemoryStorage());
    const twins = [
      {
        name: "notes.txt",
        mimeType: "text/plain",
        url: "https://files.test/cat",
      },
      {
        name: "notes.txt",
        mimeType: "text/plain",
        url: "https://files.test/report",
      },
    ];
    await deliver({ ...inbound("look", "evt-1"), files: twins });
    await harness.waitForIdle(context);
    const paths = seen.text
      .split("\n")
      .slice(1)
      .map((line) => /^Attached file (\S+) \(/.exec(line)?.[1] ?? "");
    const contents = await Promise.all(
      paths.map((path) => readFile(path, "utf8")),
    );
    expect(contents).toEqual(["png-bytes", "%PDF quarterly numbers"]);
    await harness.close(context);
  });

  it("names files it cannot download or save", async () => {
    const { test, seen } = withFiles();
    const { harness, deliver } = await test.open(new MemoryStorage());
    const lost = {
      name: "old.txt",
      mimeType: "text/plain",
      url: "https://files.test/old",
    };
    await deliver({ ...inbound("look", "evt-1"), files: [...files, lost] });
    await harness.waitForIdle(context);
    expect(seen.text.split("\n")).toEqual([
      "look",
      "Attached file cat.png (image/png), not saved: no environment",
      "Attached file ../report.pdf (application/pdf), not saved: no environment",
      "Attached file old.txt (text/plain), not downloaded: gone",
    ]);
    expect(seen.images).toEqual(["image/png"]);
    await harness.close(context);
  });
});

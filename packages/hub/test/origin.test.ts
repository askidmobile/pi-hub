import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchProjectByOrigin, normalizeRemote, redactRemote } from "../src/sessions/origin.js";

/** Stage 4 FR-308, plan PD-410: remote addresses of one repository written differently. */
const fixtures = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "remote-urls.json"), "utf8"),
) as {
  same: { key: string; urls: string[] }[];
  different: [string, string][];
  never_in_key: string[];
};

describe("normalizeRemote", () => {
  for (const group of fixtures.same) {
    it(`every form of ${group.key} has the same key`, () => {
      for (const url of group.urls) expect(normalizeRemote(url), url).toBe(group.key);
    });
  }

  it("different repositories have different keys", () => {
    for (const [a, b] of fixtures.different) {
      expect(normalizeRemote(`https://${a}.git`)).toBe(a);
      expect(normalizeRemote(`git@${b.replace("/", ":")}.git`)).toBe(b);
      expect(a).not.toBe(b);
    }
    const keys = fixtures.same.map((g) => g.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("never keeps a user or a password in the key", () => {
    for (const url of fixtures.same.flatMap((g) => g.urls)) {
      const key = normalizeRemote(url) ?? "";
      for (const bad of fixtures.never_in_key) expect(key, url).not.toContain(bad);
    }
  });

  it("garbage is null", () => {
    expect(normalizeRemote("")).toBe(null);
    expect(normalizeRemote("not a url")).toBe(null);
    expect(normalizeRemote("https://")).toBe(null);
  });
});

describe("redactRemote", () => {
  it("removes a password, keeps the rest", () => {
    expect(redactRemote("https://user:secret-token@github.com/a/b.git")).toBe(
      "https://user@github.com/a/b.git",
    );
    expect(redactRemote("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(redactRemote("/srv/git/app.git")).toBe("/srv/git/app.git");
  });
});

describe("matchProjectByOrigin", () => {
  const remotes: Record<string, string | null> = {
    "/box/pi-hub": "https://github.com/askidmobile/pi-hub.git",
    "/box/other": "git@github.com:askidmobile/other.git",
    "/box/no-remote": null,
  };
  const read = async (repo: string) => remotes[repo] ?? null;

  it("finds the one clone with the same repository", async () => {
    expect(
      await matchProjectByOrigin(
        "git@github.com:askidmobile/pi-hub.git",
        Object.keys(remotes),
        read,
      ),
    ).toEqual({ ok: true, repoRoot: "/box/pi-hub" });
  });

  it("no clone: a refusal naming the remote without its password", async () => {
    const r = await matchProjectByOrigin(
      "https://u:secret@github.com/askidmobile/missing.git",
      Object.keys(remotes),
      read,
    );
    expect(r).toMatchObject({ ok: false, reason: "no_project_for_origin" });
    if (!r.ok) {
      expect(r.message).toContain("github.com/askidmobile/missing");
      expect(r.message).not.toContain("secret");
    }
  });

  it("two clones: a refusal listing both", async () => {
    const r = await matchProjectByOrigin(
      "https://github.com/askidmobile/pi-hub",
      ["/box/pi-hub", "/box/pi-hub-2"],
      async () => "git@github.com:askidmobile/pi-hub.git",
    );
    expect(r).toMatchObject({ ok: false, reason: "ambiguous_origin" });
    if (!r.ok) expect(r.message).toContain("/box/pi-hub, /box/pi-hub-2");
  });
});

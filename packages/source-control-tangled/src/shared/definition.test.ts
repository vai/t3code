import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

const registry = makeSourceControlDefinitionRegistry([definition]);

describe("Tangled definition", () => {
  it("recognizes tangled.org and Tangled's knots, in every remote spelling, as one repository", () => {
    const remotes = [
      "vai.noetic.work@tangled.org:noetic.work/cozysky",
      "git@tangled.org:noetic.work/cozysky",
      "git@tangled.org:@noetic.work/cozysky.git",
      "https://tangled.org/@noetic.work/cozysky",
      "https://tangled.org/noetic.work/cozysky",
      "git@knot1.tangled.sh:noetic.work/cozysky",
    ];
    for (const remote of remotes) {
      expect(recognizeRemoteWith(definition, remote), remote).toEqual({
        kind: "tangled",
        name: "Tangled",
        baseUrl: "https://tangled.org",
      });
      expect(registry.repositoryKeyFromRemote(remote), remote).toBe(
        "tangled.org/noetic.work/cozysky",
      );
    }
    for (const remote of [
      "git@github.com:noetic/cozysky.git",
      "https://tangled.org.evil.test/noetic.work/cozysky",
      "git@nottangled.sh:noetic.work/cozysky",
    ])
      expect(recognizeRemoteWith(definition, remote), remote).toBeNull();
  });

  it("reads a pull request URL with or without its round, and builds the canonical one", () => {
    for (const suffix of ["", "/", "/latest", "/1", "/round/2"]) {
      const url = `https://tangled.org/@noetic.work/CozySky/pulls/26${suffix}`;
      expect(definition.parseChangeRequestUrl(new URL(url)), url).toEqual({
        host: "tangled.org",
        repository: "noetic.work/cozysky",
        number: 26,
        repositoryUrl: "https://tangled.org/noetic.work/CozySky",
      });
      expect(parsePullRequestUrl(url), url).toEqual({
        owner: "noetic.work",
        name: "CozySky",
        number: 26,
      });
    }
    expect(definition.isChangeRequestReference("https://github.com/a/b/pulls/2")).toBe(false);
    expect(parsePullRequestUrl("https://tangled.org/noetic.work/cozysky/pulls/0")).toBeNull();
    expect(
      definition.changeRequestUrl({
        host: "tangled.org",
        repository: "@noetic.work/cozysky",
        number: 26,
      }),
    ).toBe("https://tangled.org/noetic.work/cozysky/pulls/26");
    expect(
      definition.parseCommitUrl(
        new URL(`https://tangled.org/noetic.work/cozysky/commit/${"a".repeat(40)}`),
      ),
    ).toEqual({ host: "tangled.org", repository: "noetic.work/cozysky", sha: "a".repeat(40) });
  });

  it("keys a project on a knot of its own by its tangled.org address once placed there", () => {
    const remoteUrl = "git@knot.example.test:noetic.work/cozysky";
    const link = definition.parseChangeRequestUrl(
      new URL("https://tangled.org/noetic.work/cozysky/pulls/26"),
    )!;
    const identity = {
      canonicalKey: registry.repositoryKeyFromRemote(remoteUrl),
      locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl },
      displayName: "noetic.work/cozysky",
    };
    expect(identity.canonicalKey).toBe("knot.example.test/noetic.work/cozysky");
    expect(definition.isChangeRequestInRepository(identity, link)).toBe(false);
    const placed = { ...identity, webUrl: "https://tangled.org/noetic.work/cozysky" };
    expect(definition.isChangeRequestInRepository(placed, link)).toBe(true);
    expect(definition.canReadChangeRequestOnHost(placed, link)).toBe(true);
    expect(
      definition.isChangeRequestInRepository(placed, {
        ...link,
        repository: "noetic.work/other",
      }),
    ).toBe(false);
    expect(registry.changeRequestHost(placed, "tangled")).toBe("tangled.org");
  });
});

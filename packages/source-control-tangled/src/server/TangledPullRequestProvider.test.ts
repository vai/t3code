// oxlint-disable effecttsgo/node-builtin-import -- writes files into a real temp git checkout synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, GitCommandError } from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";
import * as TangledApi from "./TangledApi.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import { REAL_FRAMES } from "./spindleLogFrames.fixture.ts";
import * as SpindleLogs from "./spindleLogs.ts";

const OWNER_DID = "did:plc:5duz24vzmrhqjgdaqki4l4wd";
const USER_DID = "did:plc:ta6ioft6v3uh3vssrvboldcx";
const OTHER_DID = "did:plc:qfpnj4og54vl56wngdriaxug";
const GONE_DID = "did:plc:gonegonegonegonegonegone";
const REPO_DID = "did:plc:pwxdytogaorac7ej5vg3gnxu";
const KNOT = "https://knot1.tangled.sh";
const PDS = "https://pds.example.test";
const HEAD = "650751cbbbf9bde4f198e380d9f54c7063f28471";
const BASE = "5e76b119d4e3974cc1147b495144cbec640765dd";
const FIRST = "87f96b4a80404131f528ea9066af07d6d37b4ffc";
const CHANGE = "d10f2625151f36f3999cd693ad4d530d6c4af323";
const TIP = "56e0484bb29f7179a0ff5a1c3e1b7d2c9a8f0e11";
const ref = { cwd: "/elsewhere", repository: "noetic.work/cozysky", host: "tangled.org" };
const SPINDLE = "building.example.test";

/** queryPipelines as building.noetic.work answered it on 2026-12-23, trimmed and varied. */
const workflow = (name: string, status: string, error?: string) => ({
  id: name,
  name,
  status,
  definition: { id: name, name, triggers: ["org.tangled.event.push"] },
  startedAt: "2026-12-23T13:05:46.820807725+02:00",
  ...(error === undefined ? {} : { error }),
});
const PIPELINES = {
  pipelines: [
    {
      commit: HEAD,
      createdAt: "2026-12-23T13:05:43+02:00",
      id: "3n5dgdavrdy22",
      repo: REPO_DID,
      trigger: { $type: "org.tangled.event.pullRequest", action: "synchronize" },
      workflows: [workflow("check.yml", "success")],
    },
    {
      commit: HEAD,
      createdAt: "2026-12-23T13:05:43+02:00",
      id: "3n5dgdbn2mc22",
      repo: REPO_DID,
      trigger: { $type: "org.tangled.event.push", ref: "refs/heads/op/blood" },
      workflows: [
        workflow("check.yml", "failed", "The step exited with code 128."),
        workflow("dev.yml", "blocked"),
      ],
    },
    {
      commit: HEAD,
      createdAt: "2026-12-22T16:38:00+02:00",
      id: "3n5bbpwtgb722",
      repo: REPO_DID,
      trigger: { $type: "org.tangled.ci.trigger.manual" },
      workflows: [
        workflow("check.yml", "running"),
        workflow("lint.yml", "running"),
        workflow("e2e.yml", "timeout"),
      ],
    },
  ],
  total: 3,
};
const ticket = (number: number) => `at://${REPO_DID}/org.tangled.track.ticket/${number}`;

const diffOf = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\nindex 48eb5ff4b..aab66ee7d 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;

/** As tangled.org served `/pulls/5051/latest.patch` on 2026-12-23, trimmed. */
const message = (sha: string, index: number, total: number, subject: string, diff: string) =>
  [
    `From ${sha} Mon Sep 17 00:00:00 2001`,
    "From: oppiliappan <me@oppi.li>",
    `Date: Wed, 23 Dec 2026 09:20:1${index} +0530`,
    `Subject: [PATCH ${index}/${total}] ${subject}`,
    "",
    "Signed-off-by: oppiliappan <me@oppi.li>",
    "---",
    " a | 2 +-",
    " 1 file changed, 1 insertion(+), 1 deletion(-)",
    "",
    `${diff}-- `,
    "knotmirror 0.0.1",
    "",
    "",
  ].join("\n");
const ONE_COMMIT = message(HEAD, 1, 1, "web: syntax: add blood grammar", diffOf("web/a.ts", "new"));
const TWO_COMMITS =
  message(FIRST, 1, 2, "knot2: detect blood files", diffOf("knot2/langs.rs", "first")) +
  message(HEAD, 2, 2, "web: syntax: add blood grammar", diffOf("web/a.ts", "second"));

/** Shapes as Tangled answered them on 2026-12-23, trimmed. */
const pull = (number: number, state: string, author: string) => ({
  uri: ticket(number),
  cid: "bafyrei",
  author,
  state,
  commentCount: 1,
  value: {
    $type: "org.tangled.track.ticket",
    title: { $type: "org.tangled.markup.markdown#inline", text: `Pull ${number}` },
    state,
    targetBranch: "main",
    createdAt: `2026-12-2${number % 10}T04:42:54Z`,
    "x-tngl-editor": author,
  },
});

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function setup(options: {
  readonly saved?: boolean;
  readonly series?: string;
  readonly oids?: { readonly base: string; readonly head: string };
  readonly conflicted?: boolean;
  readonly mergeCommit?: () => Response;
  readonly markTicket?: () => Response;
  /** The account's server, as its identity names it. */
  readonly pds?: string;
  readonly createSession?: (body: { readonly password?: string }) => Response;
  /** The first access token is said to have expired, once. */
  readonly expireOnce?: boolean;
  /** The repository record's spindle. */
  readonly spindle?: string;
  /** The spindle's pipelines answer, or a failure. */
  readonly pipelines?: (url: URL) => Response;
  /** A log subscription: its frames and how it ends; null never ends. */
  readonly logs?: (url: URL) => {
    readonly frames: ReadonlyArray<Uint8Array>;
    readonly end: SpindleLogs.SpindleSocketEnd | null;
  };
}) {
  const pds = options.pds ?? PDS;
  let expired = false;
  const sent: Array<Sent> = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const oids = options.oids ?? { base: BASE, head: HEAD };
  const respond = (url: URL, authorization: string | undefined, body: unknown): Response => {
    const at = `${url.origin}${url.pathname}`;
    const param = (name: string) => url.searchParams.get(name);
    switch (at) {
      case "https://api.tangled.org/xrpc/blue.microcosm.identity.resolveMiniDoc": {
        const known: Record<string, unknown> = {
          "noetic.work": { did: OWNER_DID, handle: "noetic.work", pds: "https://org.tngl.sh/" },
          [USER_DID]: { did: USER_DID, handle: "vai.noetic.work", pds: `${pds}/` },
          "vai.noetic.work": { did: USER_DID, handle: "vai.noetic.work", pds: `${pds}/` },
          [OTHER_DID]: { did: OTHER_DID, handle: "oppi.li", pds: "https://pds.oppi.li/" },
        };
        const found = known[param("identifier") ?? ""];
        return found === undefined
          ? json({ error: "NotFound", message: "identity not found" }, 404)
          : json(found);
      }
      case "https://api.tangled.org/xrpc/org.tangled.temp.repo.getRepoByName":
        return json({
          uri: `at://${REPO_DID}/org.tangled.repo.manifest/self`,
          knot: "knot1.tangled.sh",
          ...(options.spindle === undefined ? {} : { value: { spindle: options.spindle } }),
        });
      case "https://building.example.test/xrpc/org.tangled.ci.queryPipelines":
        return options.pipelines?.(url) ?? json({ pipelines: [], total: 0 });
      case "https://api.tangled.org/xrpc/org.tangled.repo.listPulls":
        return param("cursor") === "0006634547565f40"
          ? json({ items: [pull(24, "closed", USER_DID)] })
          : json({
              items: [pull(26, "completed", OTHER_DID), pull(25, "open", GONE_DID)],
              cursor: "0006634547565f40",
              total: 3,
            });
      case "https://api.tangled.org/xrpc/org.tangled.temp.review.listPatches":
        return json({
          items: [
            {
              uri: `at://${REPO_DID}/org.tangled.review.patch/bafyreipatch`,
              value: {
                $type: "org.tangled.review.patch",
                base: { $type: "org.tangled.git.oid", oid: oids.base },
                head: { $type: "org.tangled.git.oid", oid: oids.head },
                createdAt: "2026-12-26T04:42:55Z",
                ticket: param("ticket")?.split("/").at(-1),
                source: { branch: "op/blood", repo: REPO_DID },
              },
            },
          ],
          total: 1,
        });
      case "https://api.tangled.org/xrpc/org.tangled.track.getTicketView":
        return json({
          author: { did: OTHER_DID, handle: "oppi.li" },
          body: { $type: "org.tangled.markup.markdown", text: "Adds the grammar." },
          cid: "bafyreiticket",
          createdAt: "2026-12-23T04:42:54Z",
          state: "open",
          targetBranch: "main",
          title: { $type: "org.tangled.markup.markdown#inline", text: "web: add blood" },
          uri: param("uri"),
        });
      case "https://api.tangled.org/xrpc/org.tangled.feed.listComments":
        return json({
          items: [
            {
              uri: `at://${REPO_DID}/org.tangled.feed.comment/3n5csnsemfhpe`,
              cid: "bafyreicomment",
              body: { $type: "org.tangled.markup.markdown", text: "lgtm" },
              createdAt: "2026-12-23T05:13:42Z",
              editor: OTHER_DID,
              subject: { uri: param("subject"), cid: "bafyreiticket" },
            },
          ],
          total: 1,
        });
      case "https://tangled.org/noetic.work/cozysky/pulls/26/latest.patch":
        return new Response(options.series ?? ONE_COMMIT, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      case `${KNOT}/xrpc/org.tangled.git.getDiff`:
        return json({ stats: { insertions: 316, deletions: 2, filesChanged: 6 }, diffs: [] });
      case `${KNOT}/xrpc/com.atproto.repo.getRecord`:
        return json({
          uri: ticket(26),
          cid: "bafyreiknot",
          value: {
            $type: "org.tangled.track.ticket",
            title: { $type: "org.tangled.markup.markdown#inline", text: "web: add blood" },
            state: "open",
            targetBranch: "main",
            createdAt: "2026-12-23T04:42:54Z",
            "x-tngl-editor": OTHER_DID,
          },
        });
      case `${KNOT}/xrpc/com.atproto.repo.putRecord`:
        return (
          options.markTicket?.() ??
          json({ uri: ticket(26), cid: "bafyreiclosed", "x-tngl-change": CHANGE })
        );
      case "https://api.tangled.org/xrpc/org.tangled.temp.git.getRef":
        return param("ref") === "refs/heads/main"
          ? json({ name: "refs/heads/main", oid: TIP, message: "m", totalCommits: 9 })
          : json({ error: "RefNotFound", message: "git reference not found" }, 404);
      case "https://api.tangled.org/xrpc/org.tangled.temp.git.mergeCheck":
        // Commit ids only: a branch name is refused.
        return param("target") === TIP && param("source") === oids.head
          ? json(
              options.conflicted
                ? {
                    isConflicted: true,
                    conflicts: [{ filename: "web/a.ts", reason: "content" }],
                  }
                : { conflicts: [], isConflicted: false },
            )
          : json({ error: "InvalidRequest", message: "bad revision" }, 400);
      case "https://api.tangled.org/xrpc/org.tangled.temp.git.mergeCommit":
        return options.mergeCommit?.() ?? new Response(null, { status: 200 });
      case `${KNOT}/xrpc/com.atproto.repo.createRecord`:
        return json({
          uri: `at://${REPO_DID}/org.tangled.feed.comment/3n5cxyz`,
          cid: "bafyreinew",
          "x-tngl-change": CHANGE,
        });
      case `${pds}/xrpc/com.atproto.server.createSession`:
        return (
          options.createSession?.(body as { readonly password?: string }) ??
          json({
            accessJwt: "access-jwt",
            refreshJwt: "refresh-jwt",
            did: USER_DID,
            handle: "vai.noetic.work",
          })
        );
      case `${pds}/xrpc/com.atproto.server.refreshSession`:
        return authorization === "Bearer refresh-jwt"
          ? json({
              accessJwt: "access-jwt-2",
              refreshJwt: "refresh-jwt-2",
              did: USER_DID,
              handle: "vai.noetic.work",
            })
          : json({ error: "ExpiredToken", message: "Token has expired" }, 400);
      case `${pds}/xrpc/com.atproto.server.getServiceAuth`:
        if (options.expireOnce && !expired && authorization === "Bearer access-jwt") {
          expired = true;
          return json({ error: "ExpiredToken", message: "Token has expired" }, 400);
        }
        return json({ token: `service-${param("lxm")}` });
      case `${pds}/xrpc/com.atproto.repo.putRecord`:
        return json({ uri: `at://${USER_DID}/org.tangled.graph.attestation/x`, cid: "bafyrei" });
    }
    return json({ error: "MethodNotImplemented", message: at }, 501);
  };
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      sent.push({
        method: request.method,
        url,
        authorization: request.headers.authorization,
        body: text === "" ? undefined : JSON.parse(text),
      });
      return HttpClientResponse.fromWeb(
        request,
        respond(url, request.headers.authorization, text === "" ? undefined : JSON.parse(text)),
      );
    }),
  );
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    sourceControlHosts: options.saved
      ? { tangled: { handle: "vai.noetic.work", appPassword: "app-pass-word" } }
      : {},
  };
  const api = TangledApi.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)));
  // A project that is not a git checkout, as one read without a checkout may be.
  const notGit = (operation: string) =>
    Effect.fail(
      new GitCommandError({ operation, command: "git", cwd: ref.cwd, detail: "not a repository" }),
    );
  const sockets: Array<URL> = [];
  const socket = Layer.succeed(
    SpindleLogs.SpindleSocket,
    SpindleLogs.SpindleSocket.of({
      read: (address, onFrame) =>
        Effect.suspend(() => {
          const url = new URL(address);
          sockets.push(url);
          const answer = options.logs?.(url) ?? {
            frames: [],
            end: { code: 1006, opened: false, stopped: false },
          };
          for (const frame of answer.frames)
            if (!onFrame(frame)) return Effect.succeed({ code: 1000, opened: true, stopped: true });
          return answer.end === null ? Effect.never : Effect.succeed(answer.end);
        }),
    }),
  );
  const layer = Layer.mergeAll(
    api,
    socket,
    TestSourceControlHost.layer({
      settings,
      git: {
        execute: (input) => notGit(input.operation),
        resolvePrimaryRemoteName: () => notGit("resolvePrimaryRemoteName"),
      },
    }),
  );
  const writes = () =>
    sent.filter((request) => request.method === "POST" || request.authorization !== undefined);
  return { sent, writes, layer, api: Layer.merge(api, socket), sockets };
}

const provider = TangledPullRequestProvider.make;
const pathOf = (request: Sent | undefined) =>
  request === undefined ? undefined : `${request.url.origin}${request.url.pathname}`;

describe("TangledPullRequestProvider", () => {
  it.effect("reads the newest run of each workflow on the round's head as its checks", () => {
    const { sent, layer } = setup({
      spindle: `did:web:${SPINDLE}`,
      pipelines: () => Response.json(PIPELINES),
    });
    const spindleCalls = () =>
      sent.filter((request) => request.url.hostname === SPINDLE).map((request) => request.url);
    return Effect.gen(function* () {
      const tangled = yield* provider;
      const detail = yield* tangled.getChangeRequest({ ...ref, number: 26 });
      assert.deepStrictEqual(
        detail.checks.map((check) => [check.name, check.status, check.description]),
        [
          // At the same second the later pipeline stands: the push's failure, not the pull's pass.
          ["check.yml", "failure", "The step exited with code 128."],
          ["e2e.yml", "failure", "Timed out."],
          ["dev.yml", "pending", "Waiting for approval on Tangled."],
          ["lint.yml", "pending", "Running."],
        ],
      );
      assert.strictEqual(
        detail.checks[0]?.url,
        "https://tangled.org/noetic.work/cozysky/pipelines/3n5dgdbn2mc22/workflow/check.yml",
      );
      assert.strictEqual(detail.checksState, "failing");
      const checks = yield* tangled.getChangeRequestChecks!({ ...ref, number: 26 });
      assert.deepStrictEqual(checks, { state: "open", checks: detail.checks });
      // Still running: kept a moment, so the two reads asked once.
      const [asked] = spindleCalls();
      assert.deepStrictEqual(
        [
          spindleCalls().length,
          asked?.searchParams.get("repo"),
          asked?.searchParams.getAll("commits"),
        ],
        [1, REPO_DID, [HEAD]],
      );
      // A refresh of another repository keeps them; one of this repository asks again.
      yield* tangled.forgetChangeRequestReads!({ repository: "someone.else/project" });
      yield* tangled.getChangeRequestChecks!({ ...ref, number: 26 });
      assert.strictEqual(spindleCalls().length, 1);
      yield* tangled.forgetChangeRequestReads!({ repository: "@noetic.work/CozySky", number: 26 });
      yield* tangled.getChangeRequestChecks!({ ...ref, number: 26 });
      assert.strictEqual(spindleCalls().length, 2);

      // A listing asks once for the whole page's heads.
      yield* tangled.forgetChangeRequestReads!();
      const listed = yield* tangled.listChangeRequests({
        ...ref,
        state: "all",
        involvement: "all",
        viewer: "vai.noetic.work",
        limit: 2,
      });
      assert.deepStrictEqual(
        listed.items.map((item) => [item.number, item.checksState]),
        [
          [26, "failing"],
          [25, "failing"],
        ],
      );
      assert.strictEqual(spindleCalls().length, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows no checks, and still the pull request, when the spindle is absent or down", () =>
    Effect.gen(function* () {
      const read = (options: Parameters<typeof setup>[0]) => {
        const { sent, layer } = setup(options);
        return provider.pipe(
          Effect.flatMap((tangled) => tangled.getChangeRequest({ ...ref, number: 26 })),
          Effect.map((detail) => ({
            checks: detail.checks,
            state: detail.checksState,
            asked: sent.filter((request) => request.url.hostname === SPINDLE).length,
          })),
          Effect.provide(layer),
        );
      };
      assert.deepStrictEqual(yield* read({}), { checks: [], state: null, asked: 0 });
      // Only a public `did:web` names a spindle T3 Code asks.
      assert.deepStrictEqual(yield* read({ spindle: "did:web:localhost" }), {
        checks: [],
        state: null,
        asked: 0,
      });
      assert.deepStrictEqual(
        yield* read({
          spindle: `did:web:${SPINDLE}`,
          pipelines: () => new Response("Bad Gateway", { status: 502 }),
        }),
        { checks: [], state: undefined, asked: 1 },
      );
    }),
  );

  it.effect("tails a workflow's log in steps, and only from the repository's own spindle", () => {
    const { sockets, layer } = setup({
      spindle: `did:web:${SPINDLE}`,
      pipelines: () => Response.json(PIPELINES),
      logs: (url) =>
        url.searchParams.get("workflows") === "lint.yml"
          ? { frames: REAL_FRAMES.slice(0, 2), end: null }
          : { frames: REAL_FRAMES, end: { code: 1000, opened: true, stopped: false } },
    });
    return Effect.gen(function* () {
      const tangled = yield* provider;
      const { checks } = yield* tangled.getChangeRequestChecks!({ ...ref, number: 26 });
      const named = (name: string) => checks.find((check) => check.name === name)!;
      const forged = {
        name: "check.yml",
        url: null,
        nativeId: named("check.yml").nativeId!.replace(SPINDLE, "evil.example.test"),
      };
      const reading = yield* tangled.getCheckLogs!({
        ...ref,
        checks: [
          named("check.yml"),
          named("dev.yml"),
          named("lint.yml"),
          forged,
          { name: "other", url: null, nativeId: "12/34" },
        ],
        tailLines: 3,
      }).pipe(Effect.forkChild);
      // A running workflow's log never closes: what arrived is read once the wait is over.
      yield* TestClock.adjust("11 seconds");
      const logs = yield* Fiber.join(reading);
      assert.deepStrictEqual(
        logs.map((log) => [log.name, log.log, log.truncated, log.detail]),
        [
          [
            "check.yml",
            "==> import\nl10n-drafts: ar, ja\nERROR: Error loading GDExtension configuration file: 'res://addons/zatproto/zatproto.gdextension'.",
            true,
            null,
          ],
          [
            "dev.yml",
            null,
            false,
            "The workflow is waiting for approval on Tangled, so it has no log yet.",
          ],
          [
            "lint.yml",
            "==> microVM setup\nstarting microVM image nixos",
            false,
            "The workflow is still running; this is its log so far.",
          ],
          ["check.yml", null, false, "This check is not one of noetic.work/cozysky's pipelines."],
          ["other", null, false, "This check is not a Tangled pipeline's workflow."],
        ],
      );
      assert.deepStrictEqual(
        sockets.map((url) => [
          url.origin,
          url.pathname,
          url.searchParams.get("repo"),
          url.searchParams.get("pipeline"),
          url.searchParams.get("workflows"),
        ]),
        [
          [
            "wss://building.example.test",
            "/xrpc/org.tangled.ci.subscribePipelineLogs",
            REPO_DID,
            "3n5dgdbn2mc22",
            "check.yml",
          ],
          [
            "wss://building.example.test",
            "/xrpc/org.tangled.ci.subscribePipelineLogs",
            REPO_DID,
            "3n5bbpwtgb722",
            "lint.yml",
          ],
        ],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists pull requests page by page, merged as Tangled's completed", () => {
    const { sent, layer } = setup({});
    return Effect.gen(function* () {
      const tangled = yield* provider;
      const input = {
        ...ref,
        state: "all",
        involvement: "all",
        viewer: "vai.noetic.work",
      } as const;
      const first = yield* tangled.listChangeRequests({ ...input, limit: 2 });
      assert.deepStrictEqual(
        first.items.map((item) => [item.number, item.state, item.author?.login, item.headBranch]),
        [
          [26, "merged", "oppi.li", "op/blood"],
          // A DID that no longer resolves is shown as itself.
          [25, "open", GONE_DID, "op/blood"],
        ],
      );
      assert.strictEqual(first.items[0]?.url, "https://tangled.org/noetic.work/cozysky/pulls/26");
      // The newest round is newer than the ticket, so it is when the pull request last moved.
      assert.strictEqual(first.items[0]?.updatedAt, "2026-12-26T04:42:55.000Z");
      assert.deepStrictEqual(
        [first.truncated, first.continues, first.resumeAfter],
        [true, true, "0006634547565f40"],
      );

      const second = yield* tangled.listChangeRequests({
        ...input,
        limit: 2,
        cursor: {
          updatedBefore: first.items[1]!.updatedAt,
          delivered: 2,
          resumeAfter: "0006634547565f40",
        },
      });
      assert.deepStrictEqual(
        second.items.map((item) => [item.number, item.state]),
        [[24, "closed"]],
      );
      assert.strictEqual(second.continues, false);
      const listings = sent.filter((request) => request.url.pathname.endsWith(".listPulls"));
      assert.deepStrictEqual(
        listings.map((request) => request.url.searchParams.get("cursor")),
        [null, "0006634547565f40"],
      );

      // The index ignores `author`, so the viewer's own are picked out here.
      const mine = yield* tangled.listChangeRequests({
        ...input,
        involvement: "authored",
        limit: 2,
      });
      assert.deepStrictEqual(mine.items, []);
      const asked = sent.filter((request) => request.url.pathname.endsWith(".listPulls")).at(-1);
      assert.strictEqual(asked?.url.searchParams.get("author"), USER_DID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads a pull request's detail, and what the viewer may do with it", () => {
    const signedOut = setup({});
    const signedIn = setup({ saved: true });
    const read = Effect.gen(function* () {
      return yield* (yield* provider).getChangeRequest({ ...ref, number: 26 });
    });
    return Effect.gen(function* () {
      const detail = yield* read.pipe(Effect.provide(signedOut.layer));
      assert.deepStrictEqual(
        [detail.title, detail.body, detail.author?.login, detail.state, detail.baseBranch],
        ["web: add blood", "Adds the grammar.", "oppi.li", "open", "main"],
      );
      assert.deepStrictEqual(
        [
          detail.headBranch,
          detail.headSha,
          detail.additions,
          detail.deletions,
          detail.changedFiles,
        ],
        ["op/blood", HEAD, 316, 2, 6],
      );
      assert.strictEqual(detail.mergeability, "mergeable");
      assert.deepStrictEqual(detail.mergeCapabilities, {
        merge: true,
        squash: true,
        rebase: true,
      });
      assert.deepStrictEqual(
        [detail.viewerPermissions.actions, detail.viewerPermissions.comment],
        [[], false],
      );
      const stats = signedOut.sent.find((request) => request.url.pathname.endsWith(".getDiff"));
      assert.deepStrictEqual(
        [stats?.url.searchParams.get("base"), stats?.url.searchParams.get("head")],
        [BASE, HEAD],
      );

      const mine = yield* read.pipe(Effect.provide(signedIn.layer));
      assert.deepStrictEqual(
        [mine.viewerPermissions.actions, mine.viewerPermissions.comment],
        [["merge", "close"], true],
      );

      const conflicted = setup({ conflicted: true });
      const clash = yield* read.pipe(Effect.provide(conflicted.layer));
      assert.strictEqual(clash.mergeability, "conflicting");
      const check = conflicted.sent.find((request) => request.url.pathname.endsWith(".mergeCheck"));
      assert.deepStrictEqual(
        [check?.url.searchParams.getAll("repos"), check?.url.searchParams.get("target")],
        [[REPO_DID], TIP],
      );
    });
  });

  it.effect("reads the conversation and the round's commits from its patch series", () => {
    const { layer } = setup({ series: TWO_COMMITS });
    return Effect.gen(function* () {
      const activity = yield* (yield* provider).getChangeRequestActivity({ ...ref, number: 26 });
      assert.deepStrictEqual(
        activity.comments.map((comment) => [
          comment.author?.login,
          comment.body,
          comment.createdAt,
        ]),
        [["oppi.li", "lgtm", "2026-12-23T05:13:42.000Z"]],
      );
      assert.strictEqual(activity.commentCount, 1);
      assert.deepStrictEqual(
        activity.commits.map((commit) => [
          commit.oid,
          commit.messageHeadline,
          commit.committedDate,
        ]),
        [
          [FIRST, "knot2: detect blood files", "2026-12-23T03:50:11.000Z"],
          [HEAD, "web: syntax: add blood grammar", "2026-12-23T03:50:12.000Z"],
        ],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "without the commits at hand, shows a one-commit round and refuses to stitch several",
    () =>
      Effect.gen(function* () {
        const one = setup({ series: ONE_COMMIT });
        const diff = yield* provider.pipe(
          Effect.flatMap((tangled) => tangled.getDiff({ ...ref, number: 26 })),
          Effect.provide(one.layer),
        );
        assert.strictEqual(diff.patch, diffOf("web/a.ts", "new"));
        assert.strictEqual(diff.truncated, false);

        const two = setup({ series: TWO_COMMITS });
        const tangled = yield* provider.pipe(Effect.provide(two.layer));
        const whole = yield* tangled
          .getDiff({ ...ref, number: 26 })
          .pipe(Effect.flip, Effect.provide(two.layer));
        assert.strictEqual(
          whole.detail,
          "Open the repository in T3 Code to see this pull request's whole diff.",
        );
        const commit = yield* tangled
          .getDiff({ ...ref, number: 26, commit: FIRST.slice(0, 12) })
          .pipe(Effect.provide(two.layer));
        assert.strictEqual(commit.patch, diffOf("knot2/langs.rs", "first"));
      }),
  );

  it.effect("diffs the round in the checkout when it holds both commits", () =>
    Effect.gen(function* () {
      const host = yield* SourceControlHost.SourceControlHost;
      const cwd = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tangled-diff-"))),
        (directory) =>
          Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        host.git
          .execute({ operation: "TangledPullRequestProvider.test", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const commit = (path: string, contents: string) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
          yield* git("add", "-A");
          yield* git("commit", "-m", `Write ${path}`);
          return yield* git("rev-parse", "HEAD");
        });
      yield* git("init", "--initial-branch=main");
      yield* git("config", "user.email", "test@example.com");
      yield* git("config", "user.name", "Test User");
      const base = yield* commit("a.txt", "one\n");
      yield* commit("a.txt", "two\n");
      const head = yield* commit("b.txt", "three\n");

      // The real-git host is the caller's; only Tangled is faked.
      const { sent, api } = setup({ oids: { base, head }, series: TWO_COMMITS });
      const diff = yield* provider.pipe(
        Effect.flatMap((tangled) => tangled.getDiff({ ...ref, cwd, number: 26 })),
        Effect.provide(api),
      );
      assert.include(diff.patch, "diff --git a/a.txt b/a.txt");
      assert.include(diff.patch, "+two");
      assert.include(diff.patch, "diff --git a/b.txt b/b.txt");
      assert.isFalse(sent.some((request) => request.url.pathname.endsWith(".patch")));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        TestSourceControlHost.layerWithRealGit({
          git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
        }),
      ),
    ),
  );

  it.effect("comments and closes as Tangled's SDK does: the knot's record, then its claim", () => {
    const { writes, layer } = setup({ saved: true });
    return Effect.gen(function* () {
      const tangled = yield* provider;
      yield* tangled.comment({ ...ref, number: 26, body: "Looks right." });
      yield* tangled.runAction({ ...ref, number: 26, action: "close" });
      assert.deepStrictEqual(
        writes().map((request) => [request.method, pathOf(request), request.authorization]),
        [
          ["POST", `${PDS}/xrpc/com.atproto.server.createSession`, undefined],
          ["GET", `${PDS}/xrpc/com.atproto.server.getServiceAuth`, "Bearer access-jwt"],
          [
            "POST",
            `${KNOT}/xrpc/com.atproto.repo.createRecord`,
            "Bearer service-com.atproto.repo.createRecord",
          ],
          ["POST", `${PDS}/xrpc/com.atproto.repo.putRecord`, "Bearer access-jwt"],
          ["GET", `${PDS}/xrpc/com.atproto.server.getServiceAuth`, "Bearer access-jwt"],
          [
            "POST",
            `${KNOT}/xrpc/com.atproto.repo.putRecord`,
            "Bearer service-com.atproto.repo.putRecord",
          ],
          ["POST", `${PDS}/xrpc/com.atproto.repo.putRecord`, "Bearer access-jwt"],
        ],
      );
      const [, mint, comment, commentClaim, , close, closeClaim] = writes();
      assert.strictEqual(mint?.url.searchParams.get("aud"), REPO_DID);
      assert.deepStrictEqual(comment?.body, {
        repo: REPO_DID,
        collection: "org.tangled.feed.comment",
        record: {
          $type: "org.tangled.feed.comment",
          subject: { $type: "com.atproto.repo.strongRef", uri: ticket(26), cid: "bafyreiticket" },
          body: { $type: "org.tangled.markup.markdown", text: "Looks right." },
          createdAt: "1970-01-01T00:00:00.000Z",
        },
      });
      assert.deepStrictEqual((commentClaim?.body as { record: unknown } | undefined)?.record, {
        $type: "org.tangled.graph.attestation",
        subject: { uri: `at://${REPO_DID}/org.tangled.feed.comment/3n5cxyz`, cid: "bafyreinew" },
        change: CHANGE,
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      // The knot's own copy, its editor field dropped, put back over the version read.
      assert.deepStrictEqual(close?.body, {
        repo: REPO_DID,
        collection: "org.tangled.track.ticket",
        rkey: "26",
        swapRecord: "bafyreiknot",
        record: {
          $type: "org.tangled.track.ticket",
          title: { $type: "org.tangled.markup.markdown#inline", text: "web: add blood" },
          state: "closed",
          targetBranch: "main",
          createdAt: "2026-12-23T04:42:54Z",
        },
      });
      assert.deepStrictEqual(
        (closeClaim?.body as { record: { subject: unknown } } | undefined)?.record.subject,
        {
          uri: ticket(26),
          cid: "bafyreiclosed",
        },
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    [
      "merge",
      {
        $type: "org.tangled.temp.git.mergeCommit#mergeStyleMerge",
        commit: { message: "Merge pull request #26\n\nweb: add blood" },
      },
    ],
    [
      "squash",
      {
        $type: "org.tangled.temp.git.mergeCommit#mergeStyleSquash",
        commit: { message: "Merge pull request #26\n\nweb: add blood" },
      },
    ],
    ["rebase", { $type: "org.tangled.temp.git.mergeCommit#mergeStyleRebase" }],
  ] as const)(
    "merges with %s as Tangled's Rust SDK does: the tip, the merge, then the ticket",
    ([mergeMethod, style]) => {
      const { writes, sent, layer } = setup({ saved: true });
      return Effect.gen(function* () {
        yield* (yield* provider).runAction({
          ...ref,
          number: 26,
          action: "merge",
          mergeMethod,
          expectedHeadSha: HEAD,
        });
        const steps = sent
          .filter(
            (request) => request.url.pathname.endsWith(".getRef") || writes().includes(request),
          )
          .map((request) => [request.method, pathOf(request)]);
        assert.deepStrictEqual(steps, [
          ["GET", "https://api.tangled.org/xrpc/org.tangled.temp.git.getRef"],
          ["POST", `${PDS}/xrpc/com.atproto.server.createSession`],
          ["GET", `${PDS}/xrpc/com.atproto.server.getServiceAuth`],
          ["POST", "https://api.tangled.org/xrpc/org.tangled.temp.git.mergeCommit"],
          ["GET", `${PDS}/xrpc/com.atproto.server.getServiceAuth`],
          ["POST", `${KNOT}/xrpc/com.atproto.repo.putRecord`],
          ["POST", `${PDS}/xrpc/com.atproto.repo.putRecord`],
        ]);
        const [, mint, merge, , mark] = writes();
        // The merge is a push to the knot: a token for the knot's DID, granting receivePack.
        assert.deepStrictEqual(
          [mint?.url.searchParams.get("aud"), mint?.url.searchParams.get("lxm")],
          ["did:web:knot1.tangled.sh", "org.tangled.git.receivePack"],
        );
        assert.strictEqual(merge?.authorization, "Bearer service-org.tangled.git.receivePack");
        assert.deepStrictEqual(merge?.body, {
          target: { repo: REPO_DID, branch: "main", commit: TIP },
          source: { repo: REPO_DID, commit: HEAD },
          style,
        });
        assert.deepStrictEqual(
          (mark?.body as { swapRecord: string; record: { state: string } } | undefined)?.record
            .state,
          "completed",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a refused merge says why and leaves the ticket alone", () => {
    const { writes, layer } = setup({
      saved: true,
      mergeCommit: () =>
        Response.json({ error: "MergeConflict", message: "conflict" }, { status: 409 }),
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* provider)
        .runAction({ ...ref, number: 26, action: "merge", mergeMethod: "squash" })
        .pipe(Effect.flip);
      assert.strictEqual(
        failure.detail,
        "Pull request #26 conflicts with main. Resolve the conflicts and push again.",
      );
      assert.isFalse(writes().some((request) => request.url.origin === KNOT));
    }).pipe(Effect.provide(layer));
  });

  it.effect("a merge the ticket does not show says so, and is not sent again", () => {
    const { writes, layer } = setup({
      saved: true,
      markTicket: () => Response.json({ error: "InternalServerError" }, { status: 500 }),
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* provider)
        .runAction({ ...ref, number: 26, action: "merge", mergeMethod: "rebase" })
        .pipe(Effect.flip);
      assert.strictEqual(
        failure.detail,
        "The pull request was merged, but Tangled still shows it open. Mark it merged on tangled.org.",
      );
      assert.strictEqual(
        writes().filter((request) => request.url.pathname.endsWith(".mergeCommit")).length,
        1,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for an account before writing anything", () => {
    const { writes, layer } = setup({});
    return Effect.gen(function* () {
      const tangled = yield* provider;
      for (const write of [
        tangled.comment({ ...ref, number: 26, body: "Looks right." }),
        tangled.runAction({ ...ref, number: 26, action: "close" }),
        tangled.runAction({ ...ref, number: 26, action: "merge", mergeMethod: "merge" }),
      ]) {
        const failure = yield* Effect.flip(write);
        assert.strictEqual(failure.reason, "unauthenticated");
        assert.include(failure.detail, "Settings → Source control & issues → Tangled");
      }
      const viewer = yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.strictEqual(viewer.reason, "unauthenticated");
      assert.deepStrictEqual(writes(), []);
    }).pipe(Effect.provide(layer));
  });
});

describe("signing in to the account's server", () => {
  const BSKY = "https://lionsmane.us-east.host.bsky.network";
  const refused = () =>
    Response.json(
      { error: "AuthenticationRequired", message: "Invalid identifier or password" },
      { status: 401 },
    );
  const signIns = (sent: ReadonlyArray<Sent>) =>
    sent.filter((request) => request.url.pathname.endsWith(".createSession"));

  it.effect("asks once about a refused password, and again only once it changes", () => {
    const { sent, writes, layer } = setup({
      saved: true,
      pds: BSKY,
      createSession: (body) =>
        body.password === "app-pass-word"
          ? refused()
          : Response.json({
              accessJwt: "access-jwt",
              refreshJwt: "refresh-jwt",
              did: USER_DID,
              handle: "vai.noetic.work",
            }),
    });
    return Effect.gen(function* () {
      const tangled = yield* provider;
      const discovery = yield* TangledSourceControlProvider.makeDiscovery;
      const viewer = yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.strictEqual(viewer.reason, "unauthenticated");
      assert.strictEqual(
        viewer.detail,
        "lionsmane.us-east.host.bsky.network did not accept the app password for vai.noetic.work. For a Bluesky account, make an app password in Bluesky's settings (Tangled itself signs in without one). Check Settings → Source control & issues → Tangled.",
      );
      for (let poll = 0; poll < 5; poll++) {
        yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
        // Writes are not offered, and the reads still work.
        const permissions = yield* tangled.getViewerPermissions({ ...ref, number: 26 });
        assert.deepStrictEqual([permissions.actions, permissions.comment], [[], false]);
      }
      const merge = yield* Effect.flip(
        tangled.runAction({ ...ref, number: 26, action: "merge", mergeMethod: "merge" }),
      );
      assert.strictEqual(merge.detail, viewer.detail);
      const probe = yield* discovery.probeAuth;
      assert.strictEqual(Option.getOrUndefined(probe.detail), viewer.detail);
      assert.strictEqual(signIns(sent).length, 1);
      assert.isFalse(writes().some((request) => request.url.origin === KNOT));

      // A changed password is a new sign-in at once.
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      yield* settings.update({
        sourceControlHosts: { tangled: { handle: "vai.noetic.work", appPassword: "fixed-one" } },
      });
      assert.strictEqual(yield* tangled.getViewer({ cwd: ref.cwd }), "vai.noetic.work");
      assert.strictEqual(signIns(sent).length, 2);

      // The refused one is asked about again only once its hold is over.
      yield* settings.update({
        sourceControlHosts: {
          tangled: { handle: "vai.noetic.work", appPassword: "app-pass-word" },
        },
      });
      yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.strictEqual(signIns(sent).length, 2);
      yield* TestClock.adjust("16 minutes");
      yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.strictEqual(signIns(sent).length, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("names the server without Bluesky's advice when it is not Bluesky's", () => {
    const { layer } = setup({ saved: true, createSession: refused });
    return Effect.gen(function* () {
      const viewer = yield* Effect.flip((yield* provider).getViewer({ cwd: ref.cwd }));
      assert.strictEqual(
        viewer.detail,
        "pds.example.test did not accept the app password for vai.noetic.work. Check Settings → Source control & issues → Tangled.",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a good session, and refreshes it when the server says it expired", () => {
    const { sent, layer } = setup({ saved: true, expireOnce: true });
    return Effect.gen(function* () {
      const tangled = yield* provider;
      for (let poll = 0; poll < 3; poll++) yield* tangled.getViewer({ cwd: ref.cwd });
      yield* TestClock.adjust("1 day");
      yield* tangled.comment({ ...ref, number: 26, body: "Looks right." });
      yield* tangled.runAction({ ...ref, number: 26, action: "close" });
      assert.strictEqual(signIns(sent).length, 1);
      const refreshes = sent.filter((request) => request.url.pathname.endsWith(".refreshSession"));
      assert.deepStrictEqual(
        refreshes.map((request) => [request.method, request.authorization]),
        [["POST", "Bearer refresh-jwt"]],
      );
      const tokens = sent
        .filter((request) => request.url.pathname.endsWith(".getServiceAuth"))
        .map((request) => request.authorization);
      assert.deepStrictEqual(tokens, [
        "Bearer access-jwt",
        "Bearer access-jwt-2",
        "Bearer access-jwt-2",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits out a limited sign-in, and says until when", () => {
    const reset = 20 * 60; // epoch seconds; the test clock starts at 0
    const { sent, layer } = setup({
      saved: true,
      pds: BSKY,
      createSession: () =>
        Response.json(
          { error: "RateLimitExceeded", message: "Rate Limit Exceeded" },
          { status: 429, headers: { "ratelimit-reset": String(reset) } },
        ),
    });
    return Effect.gen(function* () {
      const tangled = yield* provider;
      const viewer = yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.deepStrictEqual(
        [viewer.reason, viewer.retryAt, viewer.rateLimitResource, viewer.detail],
        [
          "rate-limited",
          reset * 1_000,
          "sign-in at lionsmane.us-east.host.bsky.network",
          "lionsmane.us-east.host.bsky.network is limiting sign-ins for vai.noetic.work until 1970-01-01T00:20:00.000Z.",
        ],
      );
      yield* TestClock.adjust("19 minutes");
      yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      const merge = yield* Effect.flip(
        tangled.runAction({ ...ref, number: 26, action: "merge", mergeMethod: "merge" }),
      );
      assert.strictEqual(merge.reason, "rate-limited");
      assert.strictEqual(signIns(sent).length, 1);
      yield* TestClock.adjust("2 minutes");
      yield* Effect.flip(tangled.getViewer({ cwd: ref.cwd }));
      assert.strictEqual(signIns(sent).length, 2);
    }).pipe(Effect.provide(layer));
  });
});

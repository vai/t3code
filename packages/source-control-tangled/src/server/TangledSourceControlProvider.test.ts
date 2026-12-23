import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as TangledApi from "./TangledApi.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

const REMOTE = "vai.noetic.work@tangled.org:noetic.work/cozysky";
const OWNER_DID = "did:plc:5duz24vzmrhqjgdaqki4l4wd";
const USER_DID = "did:plc:ta6ioft6v3uh3vssrvboldcx";
const REPO_DID = "did:plc:pwxdytogaorac7ej5vg3gnxu";
const KNOT = "https://knot1.tangled.sh";
const PDS = "https://pds.example.test";
const HEAD = "8a3db37e7706e97502e0417808bbfa922d0a70be";
const BASE = "a45ac59ad87500a1cb1106e10692dfe99d93296e";
const CHANGE = "d10f2625151f36f3999cd693ad4d530d6c4af323";
const ticket = (number: number | string) => `at://${REPO_DID}/org.tangled.track.ticket/${number}`;

/** Shapes as Tangled answered them on 2026-12-23, trimmed. */
const pull = (number: number | string, state: string, targetBranch?: string) => ({
  uri: ticket(number),
  cid: "bafyrei",
  author: USER_DID,
  state,
  commentCount: 0,
  value: {
    $type: "org.tangled.track.ticket",
    title: { $type: "org.tangled.markup.markdown#inline", text: `Pull ${number}` },
    body: { $type: "org.tangled.markup.markdown", text: "" },
    state,
    ...(targetBranch === undefined ? {} : { targetBranch }),
    createdAt: "2026-12-23T10:52:30Z",
  },
});
const patch = (branch: string) => ({
  items: [
    {
      uri: `at://${REPO_DID}/org.tangled.review.patch/bafyrei`,
      value: {
        $type: "org.tangled.review.patch",
        base: { oid: BASE },
        head: { oid: HEAD },
        createdAt: "2026-12-23T11:05:41Z",
        ticket: "26",
        source: { branch, repo: REPO_DID },
      },
    },
  ],
  total: 1,
});

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function setup(options: {
  readonly saved?: boolean;
  readonly submitPatch?: () => Response;
  readonly attest?: () => Response;
}) {
  const sent: Array<Sent> = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const respond = (method: string, url: URL): Response => {
    const at = `${url.origin}${url.pathname}`;
    const param = (name: string) => url.searchParams.get(name);
    switch (at) {
      case "https://api.tangled.org/xrpc/blue.microcosm.identity.resolveMiniDoc":
        return param("identifier") === "noetic.work"
          ? json({ did: OWNER_DID, handle: "noetic.work", pds: "https://org.tngl.sh/" })
          : json({ did: USER_DID, handle: "vai.noetic.work", pds: `${PDS}/` });
      case "https://api.tangled.org/xrpc/org.tangled.temp.repo.getRepoByName":
        return param("owner") === OWNER_DID && param("name") === "cozysky"
          ? json({
              uri: `at://${REPO_DID}/org.tangled.repo.manifest/self`,
              knot: "knot1.tangled.sh",
              value: { declaration: { owner: OWNER_DID, name: "cozysky" } },
            })
          : json({ error: "RecordNotFound", message: "record not found" }, 404);
      case "https://api.tangled.org/xrpc/org.tangled.repo.listPulls":
        return json({
          items: [
            pull(26, "completed", "main"),
            pull(25, "completed", "main"),
            pull("3kabc", "completed", "main"),
            pull(24, "completed"),
          ],
          cursor: "0006634b",
        });
      case "https://api.tangled.org/xrpc/org.tangled.temp.review.listPatches":
        return json(patch(param("ticket") === ticket(26) ? "feature" : "other"));
      case "https://api.tangled.org/xrpc/org.tangled.track.getTicketView":
        return param("uri") === ticket(26)
          ? json({
              author: { did: USER_DID, handle: "vai.noetic.work" },
              title: { $type: "org.tangled.markup.markdown#inline", text: "Tell us" },
              body: { $type: "org.tangled.markup.markdown", text: "" },
              state: "open",
              targetBranch: "main",
              createdAt: "2026-12-23T10:52:30Z",
              uri: ticket(26),
              cid: "bafyreiticket",
            })
          : json({ error: "RecordNotFound", message: "record not found" }, 404);
      case `${KNOT}/xrpc/org.tangled.git.getBranch`:
        return param("name") === "feature"
          ? json({ name: "feature", hash: HEAD })
          : json({ error: "BranchNotFound", message: "branch not found" }, 404);
      case `${PDS}/xrpc/com.atproto.server.createSession`:
        return json({
          accessJwt: "access-jwt",
          refreshJwt: "refresh-jwt",
          did: USER_DID,
          handle: "vai.noetic.work",
        });
      case `${PDS}/xrpc/com.atproto.server.getServiceAuth`:
        return json({ token: `service-${param("lxm")}` });
      case `${KNOT}/xrpc/com.atproto.repo.createRecord`:
        return json({ uri: ticket(27), cid: "bafyreiticket", "x-tngl-change": CHANGE });
      case `${KNOT}/xrpc/org.tangled.review.submitPatch`:
        return (
          options.submitPatch?.() ??
          json({
            uri: `at://${REPO_DID}/org.tangled.review.patch/bafyreipatch`,
            cid: "bafyreipatch",
            "x-tngl-change": CHANGE,
          })
        );
      case `${PDS}/xrpc/com.atproto.repo.putRecord`:
        return (
          options.attest?.() ??
          json({ uri: `at://${USER_DID}/org.tangled.graph.attestation/x`, cid: "bafyrei" })
        );
      case `${KNOT}/xrpc/com.atproto.repo.deleteRecord`:
        return json({});
    }
    return json({ error: "MethodNotImplemented", message: `${method} ${at}` }, 501);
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
      return HttpClientResponse.fromWeb(request, respond(request.method, url));
    }),
  );
  const host = TestSourceControlHost.layer({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlHosts: options.saved
        ? { tangled: { handle: "@vai.noetic.work", appPassword: "app-pass-word" } }
        : {},
    },
    git: {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      readConfigValue: (_cwd, key) => Effect.succeed(key === "remote.origin.url" ? REMOTE : null),
      execute: (input) =>
        Effect.succeed(
          TestSourceControlHost.processOutput(
            input.args.join(" ") === `merge-base ${HEAD} refs/remotes/origin/main`
              ? `${BASE}\n`
              : "",
          ),
        ),
    },
  });
  const layer = TangledApi.layer.pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provideMerge(host),
    Layer.provideMerge(
      FileSystem.layerNoop({ readFileString: () => Effect.succeed("What it does.") }),
    ),
  );
  const provider = TangledSourceControlProvider.make;
  const writes = () =>
    sent.filter((request) => request.method === "POST" || request.authorization !== undefined);
  return { sent, writes, layer, provider };
}

const createInput = {
  cwd: "/repo",
  baseRefName: "main",
  headSelector: "feature",
  title: "Tell us",
  bodyFile: "/tmp/body.md",
};

describe("TangledSourceControlProvider", () => {
  it.effect("lists a branch's pull requests, reading merged as Tangled's completed", () => {
    const { sent, layer, provider } = setup({});
    return Effect.gen(function* () {
      const pulls = yield* (yield* provider).listChangeRequests({
        cwd: "/repo",
        headSelector: "feature",
        state: "merged",
      });
      assert.deepStrictEqual(
        pulls.map((entry) => [entry.number, entry.state, entry.headRefName, entry.url]),
        [[26, "merged", "feature", "https://tangled.org/noetic.work/cozysky/pulls/26"]],
      );
      assert.strictEqual(pulls[0]?.headSha, HEAD);
      assert.strictEqual(pulls[0]?.isCrossRepository, false);
      const listing = sent.find((request) => request.url.pathname.endsWith(".listPulls"));
      assert.strictEqual(listing?.url.searchParams.get("status"), "completed");
      assert.strictEqual(listing?.url.searchParams.get("subject"), REPO_DID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("gets a pull request by its URL and by its number", () => {
    const { layer, provider } = setup({});
    return Effect.gen(function* () {
      const tangled = yield* provider;
      for (const reference of [
        "https://tangled.org/@noetic.work/cozysky/pulls/26/latest",
        "#26",
        "26",
      ]) {
        const found = yield* tangled.getChangeRequest({ cwd: "/repo", reference });
        assert.deepStrictEqual(
          [found.number, found.title, found.state, found.baseRefName, found.headRefName],
          [26, "Tell us", "open", "main", "feature"],
          reference,
        );
      }
      const missing = yield* tangled
        .getChangeRequest({ cwd: "/repo", reference: "9999" })
        .pipe(Effect.flip);
      assert.strictEqual(missing.reason, "not-found");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "opens a pull request: the ticket, then its patch, each claimed on the account's server",
    () => {
      const { writes, layer, provider } = setup({ saved: true });
      return Effect.gen(function* () {
        const created = yield* (yield* provider).createChangeRequest(createInput);
        assert.deepStrictEqual(
          writes().map((request) => [
            request.method,
            `${request.url.origin}${request.url.pathname}`,
            request.authorization,
          ]),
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
              `${KNOT}/xrpc/org.tangled.review.submitPatch`,
              "Bearer service-org.tangled.review.submitPatch",
            ],
            ["POST", `${PDS}/xrpc/com.atproto.repo.putRecord`, "Bearer access-jwt"],
          ],
        );
        const [signIn, auth, record, claim, , submit, patchClaim] = writes();
        assert.deepStrictEqual(signIn?.body, {
          identifier: "vai.noetic.work",
          password: "app-pass-word",
        });
        assert.strictEqual(auth?.url.searchParams.get("aud"), REPO_DID);
        assert.strictEqual(auth?.url.searchParams.get("lxm"), "com.atproto.repo.createRecord");
        assert.deepStrictEqual(record?.body, {
          repo: REPO_DID,
          collection: "org.tangled.track.ticket",
          record: {
            $type: "org.tangled.track.ticket",
            title: { $type: "org.tangled.markup.markdown#inline", text: "Tell us" },
            body: { $type: "org.tangled.markup.markdown", text: "What it does." },
            state: "open",
            targetBranch: "main",
            // The test clock starts at the epoch.
            createdAt: "1970-01-01T00:00:00.000Z",
          },
        });
        // As Tangled's SDK claims a knot write: on the writer's own repository, keyed by a TID.
        assert.deepStrictEqual(claim?.body, {
          repo: USER_DID,
          collection: "org.tangled.graph.attestation",
          rkey: (claim?.body as { rkey: string } | undefined)?.rkey,
          record: {
            $type: "org.tangled.graph.attestation",
            subject: { uri: ticket(27), cid: "bafyreiticket" },
            change: CHANGE,
            createdAt: "1970-01-01T00:00:00.000Z",
          },
        });
        assert.match((claim?.body as { rkey: string } | undefined)?.rkey ?? "", /^[2-7a-z]{13}$/u);
        assert.deepStrictEqual(
          (patchClaim?.body as { record: { subject: unknown } } | undefined)?.record.subject,
          {
            uri: `at://${REPO_DID}/org.tangled.review.patch/bafyreipatch`,
            cid: "bafyreipatch",
          },
        );
        assert.deepStrictEqual(submit?.body, {
          repo: REPO_DID,
          patch: {
            ticket: "27",
            base: { oid: BASE },
            head: { oid: HEAD },
            sourceRepo: REPO_DID,
            sourceBranch: "feature",
          },
        });
        assert.strictEqual(created?.url, "https://tangled.org/noetic.work/cozysky/pulls/27");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("asks for an account before writing anything", () => {
    const { writes, layer, provider } = setup({});
    return Effect.gen(function* () {
      const failure = yield* (yield* provider).createChangeRequest(createInput).pipe(Effect.flip);
      assert.strictEqual(failure.reason, "unauthenticated");
      assert.include(failure.detail, "Settings → Source control & issues → Tangled");
      assert.deepStrictEqual(writes(), []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes the ticket back when the knot refuses its patch", () => {
    const { writes, layer, provider } = setup({
      saved: true,
      submitPatch: () =>
        Response.json(
          { error: "InvalidRequest", message: "head\u0007 not found" },
          { status: 400 },
        ),
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* provider).createChangeRequest(createInput).pipe(Effect.flip);
      assert.strictEqual(failure.reason, "invalid");
      assert.strictEqual(
        failure.detail,
        "Tangled did not take the branch's changes: knot1.tangled.sh answered InvalidRequest.",
      );
      const deleted = writes().at(-1);
      assert.strictEqual(deleted?.url.pathname, "/xrpc/com.atproto.repo.deleteRecord");
      assert.deepStrictEqual(deleted?.body, {
        repo: REPO_DID,
        collection: "org.tangled.track.ticket",
        rkey: "27",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes the ticket back when the account's server will not claim it", () => {
    const { writes, layer, provider } = setup({
      saved: true,
      attest: () => Response.json({ error: "InternalServerError" }, { status: 500 }),
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* provider).createChangeRequest(createInput).pipe(Effect.flip);
      assert.include(failure.detail, "did not record that you opened it, so it was taken back");
      assert.deepStrictEqual(
        writes()
          .filter((request) => request.url.origin === KNOT)
          .map((request) => [request.url.pathname, request.body]),
        [
          ["/xrpc/com.atproto.repo.createRecord", writes()[2]?.body],
          [
            "/xrpc/com.atproto.repo.deleteRecord",
            {
              repo: REPO_DID,
              collection: "org.tangled.track.ticket",
              rkey: "27",
              swapRecord: "bafyreiticket",
            },
          ],
        ],
      );
    }).pipe(Effect.provide(layer));
  });
});

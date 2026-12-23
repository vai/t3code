import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestMergeMethod,
  PullRequestState,
  PullRequestViewerPermissions,
} from "@t3tools/contracts";
import { diffFileSection } from "@t3tools/source-control-core/server/diffFileRevisions";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderDiffSlice,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as Tangled from "../shared/definition.ts";
import * as TangledApi from "./TangledApi.ts";
import {
  repositoryFromRemoteUrl,
  savedCredential,
  SETTINGS_PATH,
} from "./TangledSourceControlProvider.ts";
import { parsePatchSeries } from "./tangledPatchSeries.ts";

const KIND = Tangled.definition.kind;
const TICKET = "org.tangled.track.ticket";
const COMMENT = "org.tangled.feed.comment";
const EDITOR_FIELD = "x-tngl-editor";
const MAX_LIST_PAGE = 100;
const COMMENT_PAGE = 100;
/** Past this a diff is cut at a file boundary and marked truncated. */
const DIFF_MAX_BYTES = 8 * 1024 * 1024;

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...Tangled.definition.changeRequestActions],
  // Tangled's styles; it has no fast-forward. Marking merged without merging has no method here.
  mergeMethods: ["merge", "squash", "rebase"],
  search: false,
  reactions: false,
  labels: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: false, comment: false },
};
const NO_MERGE = { merge: false, squash: false, rebase: false } as const;
const ALL_MERGES = { merge: true, squash: true, rebase: true } as const;
const MERGE_STYLE = "org.tangled.temp.git.mergeCommit";

const STATE_FROM_TANGLED: Readonly<Record<string, PullRequestState>> = {
  open: "open",
  closed: "closed",
  completed: "merged",
};
const STATUS_FOR: Readonly<Record<PullRequestState, "open" | "closed" | "completed">> = {
  open: "open",
  closed: "closed",
  merged: "completed",
};

const SIGN_IN = `Save a Tangled handle and app password in ${SETTINGS_PATH}.`;

type PullRef = ProviderRepositoryRef & { readonly number: number };

const actor = (login: string): PullRequestActor => ({ login, name: null, avatarUrl: null });

export const make = Effect.gen(function* () {
  const api = yield* TangledApi.TangledApi;
  const host = yield* SourceControlHost.SourceControlHost;

  const failure = (
    operation: string,
    detail: string,
    reason: PullRequestProviderError["reason"] = "failed",
    cause?: unknown,
    limit: { readonly retryAt?: number; readonly rateLimitResource?: string } = {},
  ) =>
    new PullRequestProviderError({
      provider: KIND,
      operation,
      reason,
      detail,
      ...limit,
      ...(cause === undefined ? {} : { cause }),
    });

  const fromApi =
    (operation: string, detail?: (cause: TangledApi.TangledApiError) => string) =>
    (cause: TangledApi.TangledApiError) =>
      failure(
        operation,
        detail?.(cause) ?? cause.detail,
        cause.reason === "unauthenticated" ||
          cause.reason === "forbidden" ||
          cause.reason === "rate-limited" ||
          cause.reason === "not-found"
          ? cause.reason
          : "failed",
        cause,
        cause.reason === "rate-limited"
          ? {
              ...(cause.retryAt === undefined ? {} : { retryAt: cause.retryAt }),
              ...(cause.rateLimitResource === undefined
                ? {}
                : { rateLimitResource: cause.rateLimitResource }),
            }
          : {},
      );

  const repositoryOf = (operation: string, input: ProviderRepositoryRef) => {
    const [owner = "", name = ""] = Tangled.withoutOwnerMark(input.repository.trim()).split("/");
    return owner === "" || name === ""
      ? Effect.fail(failure(operation, "A Tangled repository is named owner/repo.", "not-found"))
      : api.repository(owner, name).pipe(Effect.mapError(fromApi(operation)));
  };

  const savedFor = (operation: string) =>
    savedCredential(host).pipe(
      Effect.mapError((cause) =>
        failure(
          operation,
          cause._tag === "SettingsSecretUnresolvedError"
            ? cause.message
            : "Could not read the Tangled settings.",
          "unauthenticated",
          cause,
        ),
      ),
    );

  const credentialFor = (operation: string) =>
    savedFor(operation).pipe(
      Effect.filterOrFail(
        (credential): credential is TangledApi.TangledCredential => credential !== null,
        () =>
          failure(operation, `Writing to Tangled needs an account. ${SIGN_IN}`, "unauthenticated"),
      ),
    );

  /** A DID's handle, or the DID when it cannot be resolved; null for nobody named. */
  const loginOf = (did: string | undefined): Effect.Effect<string | null> =>
    did === undefined
      ? Effect.succeed(null)
      : api.identity(did).pipe(
          Effect.map((identity) => identity.handle),
          Effect.orElseSucceed(() => did),
        );

  const readPull = Effect.fn("TangledPullRequestProvider.readPull")(function* (
    operation: string,
    input: PullRef,
  ) {
    const repository = yield* repositoryOf(operation, input);
    const notFound = `Pull request #${input.number} was not found on Tangled.`;
    const ticket = yield* api
      .ticket(repository.repoDid, input.number)
      .pipe(
        Effect.mapError(
          fromApi(operation, (cause) => (cause.reason === "not-found" ? notFound : cause.detail)),
        ),
      );
    const state = STATE_FROM_TANGLED[ticket.state];
    // A ticket without a target branch is an issue, which shares the numbering.
    if (ticket.targetBranch === undefined || state === undefined)
      return yield* failure(operation, notFound, "not-found");
    const patch = yield* api
      .latestPatch(repository.repoDid, input.number, state !== "open")
      .pipe(Effect.mapError(fromApi(operation)));
    return { repository, ticket, state, targetBranch: ticket.targetBranch, patch };
  });

  const toChangeRequest = (
    repository: TangledApi.TangledRepository,
    fields: {
      readonly number: number;
      readonly title: string;
      readonly state: PullRequestState;
      readonly targetBranch: string;
      readonly createdAt: string;
      readonly author: string | null;
      readonly patch: Option.Option<TangledApi.TangledPatch>;
    },
  ): ProviderChangeRequest | null => {
    const patch = Option.getOrUndefined(fields.patch);
    const branch = patch?.source?.branch?.trim();
    // A pull request uploaded as a patch names no branch to show or follow.
    if (patch === undefined || !branch) return null;
    const nameWithOwner = `${repository.owner}/${repository.name}`;
    const sourceRepo = patch.source?.repo;
    const createdAt = toIsoUtc(fields.createdAt);
    const roundAt = toIsoUtc(patch.createdAt);
    const title = fields.title.trim();
    return {
      number: fields.number,
      title: title === "" ? `Pull request #${fields.number}` : title,
      url: Tangled.pullRequestUrl(nameWithOwner, fields.number),
      author: fields.author === null ? null : actor(fields.author),
      headBranch: branch,
      // A fork is named by its DID alone; its owner and name would cost a lookup.
      headRepositoryNameWithOwner:
        sourceRepo === undefined || sourceRepo === repository.repoDid ? nameWithOwner : null,
      baseBranch: fields.targetBranch,
      state: fields.state,
      isDraft: false,
      mergeability: "unknown",
      additions: 0,
      deletions: 0,
      createdAt,
      updatedAt: roundAt > createdAt ? roundAt : createdAt,
      reviewRequestLogins: [],
      labels: [],
    };
  };

  const permissionsOf = (
    state: PullRequestState,
    signedIn: boolean,
  ): PullRequestViewerPermissions => ({
    // Only the author or a maintainer may; who is one is the knot's to say when asked.
    actions: !signedIn
      ? []
      : state === "open"
        ? ["merge", "close"]
        : state === "closed"
          ? ["reopen"]
          : [],
    comment: signedIn,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
    labels: false,
    editChangeRequest: false,
  });

  // Writes are offered only with a session in hand; a refused or limited sign-in is remembered,
  // so asking here costs no sign-in.
  const signedIn = savedCredential(host).pipe(
    Effect.flatMap((credential) =>
      credential === null ? Effect.succeed(false) : api.session(credential).pipe(Effect.as(true)),
    ),
    Effect.orElseSucceed(() => false),
  );

  // A round's patch text is fixed by its head, so it is read once per head.
  const patchTexts = yield* Cache.makeWith(
    (key: string) => {
      const { repository, number } = JSON.parse(key) as {
        readonly repository: TangledApi.TangledRepository;
        readonly number: number;
      };
      return api.latestPatchText(repository, number);
    },
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    },
  );
  const seriesOf = (repository: TangledApi.TangledRepository, number: number, head: string) =>
    Cache.get(patchTexts, JSON.stringify({ repository, number, head })).pipe(
      Effect.map(parsePatchSeries),
    );

  const matchingRemote = (cwd: string, repository: TangledApi.TangledRepository) =>
    host.git.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remote) =>
        host.git
          .readConfigValue(cwd, `remote.${remote}.url`)
          .pipe(
            Effect.map((url) =>
              url !== null &&
              recognizeRemoteWith(Tangled.definition, url) !== null &&
              repositoryFromRemoteUrl(url)?.toLowerCase() ===
                `${repository.owner}/${repository.name}`.toLowerCase()
                ? remote
                : null,
            ),
          ),
      ),
      Effect.orElseSucceed(() => null),
    );

  /** Git in the project's checkout, when it holds the commits; a project may be another repository. */
  const localDiff = Effect.fn("TangledPullRequestProvider.localDiff")(function* (input: {
    readonly cwd: string;
    readonly repository: TangledApi.TangledRepository;
    readonly base: string;
    readonly head: string;
    readonly commit: string | undefined;
    readonly fetch: { readonly branch: string } | null;
  }) {
    const git = (args: ReadonlyArray<string>, maxOutputBytes?: number) =>
      host.git.execute({
        operation: "TangledPullRequestProvider.getDiff",
        cwd: input.cwd,
        args,
        ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
      });
    const has = (oid: string) =>
      git(["cat-file", "-e", `${oid}^{commit}`]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    const wanted = input.commit === undefined ? [input.base, input.head] : [input.commit];
    const present = () => Effect.forEach(wanted, has).pipe(Effect.map((all) => all.every(Boolean)));
    if (!(yield* present())) {
      // Fetched only from a remote that is this very repository.
      const remote =
        input.fetch === null ? null : yield* matchingRemote(input.cwd, input.repository);
      if (remote === null || input.fetch === null) return null;
      yield* host.git
        .fetchRemoteTrackingBranch({
          cwd: input.cwd,
          remoteName: remote,
          remoteBranch: input.fetch.branch,
        })
        .pipe(Effect.ignore);
      if (!(yield* present())) return null;
    }
    const output = yield* git(
      input.commit === undefined
        ? ["diff", "--no-color", "--no-ext-diff", `${input.base}..${input.head}`]
        : ["show", "--no-color", "--no-ext-diff", "--format=", input.commit],
      DIFF_MAX_BYTES,
    ).pipe(Effect.option);
    return Option.isNone(output)
      ? null
      : { patch: output.value.stdout, truncated: output.value.stdoutTruncated };
  });

  /** Cut at the last whole file under the cap, so a file is shown whole or not at all. */
  const capped = (patch: string, truncated: boolean): ProviderDiffSlice => {
    if (!truncated && patch.length <= DIFF_MAX_BYTES)
      return { patch, truncated: false, nextCursor: null };
    const end = patch.lastIndexOf("\ndiff --git ", DIFF_MAX_BYTES);
    return { patch: end === -1 ? "" : patch.slice(0, end + 1), truncated: true, nextCursor: null };
  };

  /** Without the commits at hand: Tangled serves a round as one message per commit, not one diff. */
  const fromSeries = Effect.fn("TangledPullRequestProvider.fromSeries")(function* (
    repository: TangledApi.TangledRepository,
    input: PullRef & { readonly commit?: string | undefined },
    head: string,
  ) {
    const operation = "getDiff";
    const series = yield* seriesOf(repository, input.number, head).pipe(
      Effect.mapError(fromApi(operation)),
    );
    if (input.commit !== undefined) {
      const wanted = input.commit.toLowerCase();
      const commit = series.find((entry) => entry.sha.startsWith(wanted));
      if (commit === undefined)
        return yield* failure(
          operation,
          `Commit ${input.commit} is not in pull request #${input.number}.`,
          "not-found",
        );
      return { patch: commit.diff, truncated: false };
    }
    if (series.length !== 1)
      return yield* failure(
        operation,
        "Open the repository in T3 Code to see this pull request's whole diff.",
      );
    return { patch: series[0]!.diff, truncated: false };
  });

  /** Whether the newest round merges cleanly onto the target branch's tip, as Tangled checks it. */
  const mergeabilityOf = (
    repository: TangledApi.TangledRepository,
    branch: string,
    patch: TangledApi.TangledPatch,
  ) =>
    api.branchTip(repository.repoDid, branch).pipe(
      Effect.flatMap((tip) =>
        api.mergeCheck({
          // A fork's commits are read from the fork.
          repos: [repository.repoDid, patch.source?.repo ?? repository.repoDid],
          target: tip,
          source: patch.head.oid,
        }),
      ),
      Effect.map(
        (check) =>
          (check.isConflicted ? "conflicting" : "mergeable") as "conflicting" | "mergeable",
      ),
      Effect.orElseSucceed(() => "unknown" as const),
    );

  interface TicketOnKnot {
    readonly repository: TangledApi.TangledRepository;
    readonly number: number;
    readonly current: TangledApi.TangledRecord;
    readonly stored: Readonly<Record<string, unknown>>;
  }

  const putState = (
    operation: string,
    credential: TangledApi.TangledCredential,
    ticket: TicketOnKnot,
    state: "open" | "closed" | "completed",
  ) =>
    api.writeRecord({
      operation,
      credential,
      repository: ticket.repository,
      nsid: "com.atproto.repo.putRecord",
      body: {
        repo: ticket.repository.repoDid,
        collection: TICKET,
        rkey: String(ticket.number),
        swapRecord: ticket.current.cid,
        record: { ...ticket.stored, state },
      },
    });

  /** As Tangled's Rust SDK merges (`MergePull::run`): the target's tip, the merge, then the ticket. */
  const merge = Effect.fn("TangledPullRequestProvider.merge")(function* (
    credential: TangledApi.TangledCredential,
    ticket: TicketOnKnot,
    branch: string,
    input: {
      readonly mergeMethod?: PullRequestMergeMethod | undefined;
      readonly expectedHeadSha?: string | undefined;
    },
  ) {
    const operation = "merge";
    const { repository, number } = ticket;
    const method = input.mergeMethod ?? "merge";
    if (method === "fast-forward") return yield* unsupported(operation, "A fast-forward merge");
    const patch = Option.getOrUndefined(
      yield* api.latestPatch(repository.repoDid, number).pipe(Effect.mapError(fromApi(operation))),
    );
    if (patch === undefined)
      return yield* failure(operation, `Pull request #${number} has no changes to merge.`);
    if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== patch.head.oid)
      return yield* failure(
        operation,
        `Pull request #${number} has changes newer than the ones shown. Refresh and try again.`,
      );
    const title = (ticket.stored.title as { readonly text?: unknown } | undefined)?.text;
    // The `tangled` CLI's message, for the styles that make a commit.
    const message =
      typeof title === "string" && title.trim() !== ""
        ? `Merge pull request #${number}\n\n${title.trim()}`
        : `Merge pull request #${number}`;
    const style =
      method === "rebase"
        ? { $type: `${MERGE_STYLE}#mergeStyleRebase` }
        : {
            $type: `${MERGE_STYLE}#${method === "squash" ? "mergeStyleSquash" : "mergeStyleMerge"}`,
            commit: { message },
          };
    const tip = yield* api
      .branchTip(repository.repoDid, branch)
      .pipe(
        Effect.mapError(
          fromApi(operation, (cause) =>
            cause.reason === "not-found" ? `${branch} was not found on Tangled.` : cause.detail,
          ),
        ),
      );
    yield* api
      .mergeCommit({
        credential,
        repository,
        body: {
          target: { repo: repository.repoDid, branch, commit: tip },
          source: { repo: patch.source?.repo ?? repository.repoDid, commit: patch.head.oid },
          style,
        },
      })
      .pipe(Effect.mapError((cause) => mergeRefusal(cause, number, branch, repository)));
    // The code is on the target branch now; the merge is never sent again.
    yield* putState(operation, credential, ticket, "completed").pipe(
      Effect.catchIf(
        (cause) => cause.operation === "attest",
        (cause) =>
          Effect.logWarning("Tangled pull request marked merged without attestation", {
            detail: cause.detail,
          }),
      ),
      Effect.mapError((cause) =>
        failure(
          operation,
          "The pull request was merged, but Tangled still shows it open. Mark it merged on tangled.org.",
          "failed",
          cause,
        ),
      ),
    );
  });

  const mergeRefusal = (
    cause: TangledApi.TangledApiError,
    number: number,
    branch: string,
    repository: TangledApi.TangledRepository,
  ) => {
    const said = (detail: string, reason: PullRequestProviderError["reason"] = "failed") =>
      failure("merge", detail, reason, cause);
    if (cause.error === "MergeConflict")
      return said(
        `Pull request #${number} conflicts with ${branch}. Resolve the conflicts and push again.`,
      );
    if (cause.error === "PushRejected")
      return said(`${branch} moved while merging. Refresh and try again.`);
    if (cause.operation === "createSession") return fromApi("merge")(cause);
    if (cause.reason === "forbidden")
      return said(
        `Tangled did not let this account merge into ${repository.owner}/${repository.name}.`,
        "forbidden",
      );
    // Past the server, a failure cannot say whether the merge happened (the SDK's MaybeWritten).
    if (cause.status === null || cause.status >= 500)
      return said(
        "Tangled did not confirm the merge, and it may have gone through. Refresh before trying again.",
      );
    return fromApi("merge")(cause);
  };

  const unsupported = (operation: string, what: string) =>
    Effect.fail(failure(operation, `${what} is not supported on Tangled yet.`));

  const provider: PullRequestProviderApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    unavailableRequirement: {
      missing: `Tangled pull requests are listed for an account. ${SIGN_IN}`,
    },
    // Pull requests are read from Tangled's public index by repository; a whole diff of several
    // commits still needs the repository's checkout.
    readsPublicHostWithoutCheckout: true,

    getViewer: Effect.fn("TangledPullRequestProvider.getViewer")(function* () {
      const credential = yield* savedFor("getViewer");
      if (credential === null)
        return yield* failure(
          "getViewer",
          `Tangled pull requests are listed for an account. ${SIGN_IN}`,
          "unauthenticated",
        );
      const session = yield* api.session(credential).pipe(Effect.mapError(fromApi("getViewer")));
      return session.handle;
    }),

    listChangeRequests: Effect.fn("TangledPullRequestProvider.listChangeRequests")(
      function* (input) {
        const operation = "listChangeRequests";
        // Tangled has no review requests, so nobody is asked to review anything.
        if (input.involvement === "reviewing")
          return { items: [], truncated: false, continues: false };
        const repository = yield* repositoryOf(operation, input);
        const author =
          input.involvement === "authored"
            ? (yield* api.identity(input.viewer).pipe(Effect.mapError(fromApi(operation)))).did
            : undefined;
        const page = yield* api
          .listPulls(repository.repoDid, {
            status: input.state === "all" ? undefined : STATUS_FOR[input.state],
            limit: Math.min(Math.max(input.limit, 1), MAX_LIST_PAGE),
            cursor: input.cursor?.resumeAfter,
            author,
          })
          .pipe(Effect.mapError(fromApi(operation)));
        const rows = page.items.flatMap((item) => {
          const number = TangledApi.ticketNumber(item.uri);
          const state = STATE_FROM_TANGLED[item.state];
          const targetBranch = item.value.targetBranch;
          // The index lists everyone's whatever `author` says, so it is matched here too.
          return number === null ||
            state === undefined ||
            targetBranch === undefined ||
            (author !== undefined && item.author !== author)
            ? []
            : [{ number, state, targetBranch, item }];
        });
        const items = yield* Effect.forEach(
          rows,
          ({ number, state, targetBranch, item }) =>
            Effect.all(
              [api.latestPatch(repository.repoDid, number, state !== "open"), loginOf(item.author)],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([patch, login]) =>
                toChangeRequest(repository, {
                  number,
                  title: item.value.title.text,
                  state,
                  targetBranch,
                  createdAt: item.value.createdAt,
                  author: login,
                  patch,
                }),
              ),
            ),
          { concurrency: 4 },
        ).pipe(Effect.mapError(fromApi(operation)));
        return {
          items: items.filter((item) => item !== null),
          truncated: page.cursor !== null,
          continues: page.cursor !== null,
          ...(page.cursor === null ? {} : { resumeAfter: page.cursor }),
        };
      },
    ),

    getChangeRequest: Effect.fn("TangledPullRequestProvider.getChangeRequest")(function* (input) {
      const operation = "getChangeRequest";
      const pull = yield* readPull(operation, input);
      const summary = toChangeRequest(pull.repository, {
        number: input.number,
        title: pull.ticket.title.text,
        state: pull.state,
        targetBranch: pull.targetBranch,
        createdAt: pull.ticket.createdAt,
        author: pull.ticket.author.handle ?? pull.ticket.author.did,
        patch: pull.patch,
      });
      const patch = Option.getOrUndefined(pull.patch);
      if (summary === null || patch === undefined)
        return yield* failure(
          operation,
          `Pull request #${input.number} was opened from a patch, not a pushed branch, which T3 Code cannot show yet.`,
        );
      // The knot answers only for commits it holds, which a fork's are not.
      const [stats, viewerSignedIn, mergeability] = yield* Effect.all(
        [
          api
            .diffStats(pull.repository, patch.base.oid, patch.head.oid)
            .pipe(Effect.orElseSucceed(() => null)),
          signedIn,
          pull.state === "open"
            ? mergeabilityOf(pull.repository, pull.targetBranch, patch)
            : Effect.succeed("unknown" as const),
        ],
        { concurrency: 3 },
      );
      const detail: ProviderChangeRequestDetail = {
        ...summary,
        additions: stats?.insertions ?? 0,
        deletions: stats?.deletions ?? 0,
        changedFiles: stats?.filesChanged ?? 0,
        headSha: patch.head.oid,
        body: pull.ticket.body?.text ?? "",
        mergedAt: null,
        closedAt: null,
        reviewers: [],
        checks: [],
        mergeability,
        mergeCapabilities: pull.state === "open" ? ALL_MERGES : NO_MERGE,
        viewerPermissions: permissionsOf(pull.state, viewerSignedIn),
      };
      return detail;
    }),

    getChangeRequestActivity: Effect.fn("TangledPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const operation = "getChangeRequestActivity";
        const pull = yield* readPull(operation, input);
        const patch = Option.getOrUndefined(pull.patch);
        const [listed, series] = yield* Effect.all(
          [
            api.comments(pull.ticket.uri, COMMENT_PAGE).pipe(Effect.mapError(fromApi(operation))),
            patch === undefined
              ? Effect.succeed([])
              : seriesOf(pull.repository, input.number, patch.head.oid).pipe(
                  Effect.orElseSucceed(() => []),
                ),
          ],
          { concurrency: 2 },
        );
        const comments = yield* Effect.forEach(
          listed.items,
          (comment) =>
            loginOf(comment.editor).pipe(
              Effect.map((login) => ({
                id: comment.uri,
                kind: "issue-comment" as const,
                author: login === null ? null : actor(login),
                body: comment.body.text,
                createdAt: toIsoUtc(comment.createdAt),
                url: null,
                path: null,
                reviewState: null,
              })),
            ),
          { concurrency: 4 },
        );
        const fallbackDate = toIsoUtc(patch?.createdAt ?? pull.ticket.createdAt);
        const total = listed.total ?? comments.length;
        return {
          author: actor(pull.ticket.author.handle ?? pull.ticket.author.did),
          comments,
          commentCount: Math.max(total, comments.length),
          commentsTruncated: listed.cursor !== undefined && comments.length < total,
          reviewThreads: [],
          commits: series.map((commit) => ({
            oid: commit.sha,
            messageHeadline: commit.subject,
            committedDate: commit.date ?? fallbackDate,
          })),
        };
      },
    ),

    getViewerPermissions: Effect.fn("TangledPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const pull = yield* readPull("getViewerPermissions", input);
        return {
          ...permissionsOf(pull.state, yield* signedIn),
          headSha: Option.getOrUndefined(pull.patch)?.head.oid ?? null,
        };
      },
    ),

    getDiff: Effect.fn("TangledPullRequestProvider.getDiff")(function* (input) {
      const operation = "getDiff";
      const pull = yield* readPull(operation, input);
      const patch = Option.getOrUndefined(pull.patch);
      if (patch === undefined)
        return yield* failure(operation, `Pull request #${input.number} has no changes yet.`);
      const sourceRepo = patch.source?.repo;
      const ownBranch =
        patch.source?.branch && (sourceRepo === undefined || sourceRepo === pull.repository.repoDid)
          ? { branch: patch.source.branch }
          : null;
      const local = yield* localDiff({
        cwd: input.cwd,
        repository: pull.repository,
        base: patch.base.oid,
        head: patch.head.oid,
        commit: input.commit,
        fetch: ownBranch,
      });
      const whole = local ?? (yield* fromSeries(pull.repository, input, patch.head.oid));
      if (input.path !== undefined)
        return {
          patch: diffFileSection(whole.patch, input.path) ?? "",
          truncated: whole.truncated && diffFileSection(whole.patch, input.path) === null,
          nextCursor: null,
        };
      return capped(whole.patch, whole.truncated);
    }),

    runAction: Effect.fn("TangledPullRequestProvider.runAction")(function* (input) {
      const operation = input.action;
      if (input.action !== "close" && input.action !== "reopen" && input.action !== "merge")
        return yield* unsupported(operation, `The ${input.action} action`);
      const credential = yield* credentialFor(operation);
      const repository = yield* repositoryOf(operation, input);
      // As Tangled's SDK edits a ticket: the knot's own copy, its editor field dropped, put back
      // over the version read.
      const current = yield* api
        .knotRecord(repository, TICKET, String(input.number))
        .pipe(Effect.mapError(fromApi(operation)));
      const { [EDITOR_FIELD]: _editor, ...stored } = current.value;
      if (typeof stored.targetBranch !== "string")
        return yield* failure(
          operation,
          `Pull request #${input.number} was not found on Tangled.`,
          "not-found",
        );
      if (stored.state === "completed")
        return yield* failure(operation, `Pull request #${input.number} is already merged.`);
      const target = { repository, number: input.number, current, stored };
      if (input.action === "merge") {
        if (stored.state !== "open")
          return yield* failure(
            operation,
            `Pull request #${input.number} is closed. Reopen it before merging.`,
          );
        yield* merge(credential, target, stored.targetBranch, input);
      } else {
        const wanted = input.action === "close" ? "closed" : "open";
        if (stored.state === wanted) return;
        yield* putState(operation, credential, target, wanted).pipe(
          Effect.mapError(
            fromApi(operation, (cause) =>
              cause.error === "InvalidSwap"
                ? "The pull request changed on Tangled meanwhile. Refresh and try again."
                : cause.detail,
            ),
          ),
        );
      }
      yield* api.forgetLatestPatch(repository.repoDid, input.number);
    }),

    comment: Effect.fn("TangledPullRequestProvider.comment")(function* (input) {
      const operation = "comment";
      // The knot refuses an empty markdown body.
      if (input.body.trim() === "") return yield* failure(operation, "A comment needs some text.");
      const credential = yield* credentialFor(operation);
      const pull = yield* readPull(operation, input);
      const now = yield* DateTime.now;
      yield* api
        .writeRecord({
          operation,
          credential,
          repository: pull.repository,
          nsid: "com.atproto.repo.createRecord",
          body: {
            repo: pull.repository.repoDid,
            collection: COMMENT,
            record: {
              $type: COMMENT,
              subject: {
                $type: "com.atproto.repo.strongRef",
                uri: pull.ticket.uri,
                cid: pull.ticket.cid,
              },
              body: { $type: "org.tangled.markup.markdown", text: input.body },
              createdAt: DateTime.formatIso(now),
            },
          },
        })
        .pipe(Effect.mapError(fromApi(operation)));
    }),

    submitReview: () => unsupported("submitReview", "Reviewing"),
    // Tangled has no review requests to offer anyone for.
    listReviewerCandidates: () => Effect.succeed({ candidates: [], truncated: false }),
    setReviewerRequest: () => unsupported("setReviewerRequest", "Requesting reviewers"),
    replyToThread: () => unsupported("replyToThread", "Replying to a thread"),
    setReaction: () => unsupported("setReaction", "Reacting"),
    setThreadResolution: () => unsupported("setThreadResolution", "Resolving a thread"),
  };
  return provider;
});

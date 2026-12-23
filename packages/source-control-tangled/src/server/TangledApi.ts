import { SourceControlFailureReason } from "@t3tools/contracts";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { transportSafeSourceControlErrorValue } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Tangled's index (Bobbin): public reads, no account. */
const INDEX_ORIGIN = "https://api.tangled.org";
const WEB_ORIGIN = "https://tangled.org";
const ATTESTATION = "org.tangled.graph.attestation";
const TIMEOUT = Duration.seconds(20);
/** A spindle (Tangled CI) or a would-be knot answers quickly or not at all for a page that waits. */
const SPINDLE_TIMEOUT = Duration.seconds(4);
const KNOT_PROBE_TIMEOUT = Duration.seconds(3);
/** queryPipelines' largest page. */
const PIPELINE_PAGE = 250;
/** A finished commit's pipelines stand until a retry, which a refresh asks about. */
const SETTLED_PIPELINES_TTL = Duration.minutes(5);
const RUNNING_PIPELINES_TTL = Duration.seconds(15);
const PIPELINE_CACHE_CAPACITY = 512;
const NO_REDIRECT: RequestInit = { redirect: "manual" };
/** A password the account's server refused is not offered again for this long. */
const REFUSED_SIGN_IN_HOLD = Duration.minutes(15);
/** How long a limited sign-in waits when the server names no reset. */
const LIMITED_SIGN_IN_HOLD = Duration.minutes(5);
const SERVICE_TOKEN_LIFE_SECONDS = 60;
const TICKET = "org.tangled.track.ticket";

export class TangledApiError extends Schema.TaggedError<TangledApiError>()("TangledApiError", {
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  reason: Schema.optional(SourceControlFailureReason),
  /** XRPC's error name, as `RecordNotFound`. */
  error: Schema.optional(Schema.String),
  /** Plain English, naming the host; from upstream only the error's name, never its text. */
  detail: Schema.String,
  /** When a rate limit lifts, in epoch milliseconds. */
  retryAt: Schema.optional(Schema.Number),
  /** Set when T3 Code keeps this limit itself, so the caller must not pause the whole host. */
  rateLimitResource: Schema.optional(Schema.String),
  /** How long a remembered sign-in failure is served from memory, in milliseconds. */
  holdMs: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    return `Tangled ${this.operation} failed: ${this.detail}`;
  }
}

/** The account that opens pull requests. Never logged, and never put in an error. */
export interface TangledCredential {
  readonly handle: string;
  readonly password: Redacted.Redacted<string>;
}

const Problem = Schema.Struct({
  error: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});
const MiniDoc = Schema.Struct({ did: Schema.String, handle: Schema.String, pds: Schema.String });
const RepoRecord = Schema.Struct({
  uri: Schema.String,
  knot: Schema.String,
  value: Schema.optional(Schema.Struct({ spindle: Schema.optional(Schema.NullOr(Schema.String)) })),
});
const KnotDescription = Schema.Struct({ did: Schema.String });
const Workflow = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
const Pipeline = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  createdAt: Schema.String,
  workflows: Schema.Array(Workflow),
});
const PipelineList = Schema.Struct({
  pipelines: Schema.Array(Pipeline),
  cursor: Schema.optional(Schema.String),
  total: Schema.optional(Schema.Int),
});
const Markup = Schema.Struct({ text: Schema.String });
const PullList = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      state: Schema.String,
      /** The DID that opened it; absent when the index cannot tell. */
      author: Schema.optional(Schema.String),
      value: Schema.Struct({
        title: Markup,
        targetBranch: Schema.optional(Schema.String),
        createdAt: Schema.String,
      }),
    }),
  ),
  cursor: Schema.optional(Schema.String),
});
const TicketView = Schema.Struct({
  uri: Schema.String,
  cid: Schema.String,
  author: Schema.Struct({ did: Schema.String, handle: Schema.optional(Schema.String) }),
  title: Markup,
  body: Schema.optional(Markup),
  state: Schema.String,
  targetBranch: Schema.optional(Schema.String),
  createdAt: Schema.String,
});
const CommentList = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      body: Markup,
      createdAt: Schema.String,
      /** Who wrote it: a knot-hosted comment's uri names the repository, not the writer. */
      editor: Schema.optional(Schema.String),
    }),
  ),
  total: Schema.optional(Schema.Int),
  cursor: Schema.optional(Schema.String),
});
const DiffStats = Schema.Struct({
  stats: Schema.Struct({
    insertions: Schema.Int,
    deletions: Schema.Int,
    filesChanged: Schema.Int,
  }),
});
const KnotRecord = Schema.Struct({
  uri: Schema.String,
  cid: Schema.String,
  value: Schema.Record(Schema.String, Schema.Unknown),
});
const RecordVersions = Schema.Struct({
  versions: Schema.Array(Schema.Struct({ cid: Schema.String, changeId: Schema.String })),
});
const Ref = Schema.Struct({ oid: Schema.String });
const MergeCheck = Schema.Struct({
  isConflicted: Schema.Boolean,
  conflicts: Schema.Array(Schema.Struct({ filename: Schema.String, reason: Schema.String })),
  message: Schema.optional(Schema.String),
});
/** A knot's answer to a write; `x-tngl-change` names the change the attestation claims. */
const Written = Schema.Struct({
  uri: Schema.String,
  cid: Schema.String,
  "x-tngl-change": Schema.optional(Schema.String),
});
const Oid = Schema.Struct({ oid: Schema.String });
const PatchList = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      value: Schema.Struct({
        base: Oid,
        head: Oid,
        createdAt: Schema.String,
        source: Schema.optional(
          Schema.Struct({
            branch: Schema.optional(Schema.String),
            repo: Schema.optional(Schema.String),
          }),
        ),
      }),
    }),
  ),
});
const Branch = Schema.Struct({ name: Schema.String, hash: Schema.String });
const BranchList = Schema.Struct({ defaultBranch: Schema.optional(Schema.String) });
const Session = Schema.Struct({
  accessJwt: Schema.String,
  refreshJwt: Schema.String,
  did: Schema.String,
  handle: Schema.String,
});
const ServiceAuth = Schema.Struct({ token: Schema.String });

export interface TangledRepository {
  /** As the remote or link names it: a handle or a DID, without `@`. */
  readonly owner: string;
  readonly name: string;
  readonly repoDid: string;
  /** The knot that hosts the repository's git, as `knot1.tangled.sh`. */
  readonly knot: string;
  /** The host of the spindle that runs its pipelines, or null when it names none T3 Code reaches. */
  readonly spindle: string | null;
}

export type TangledPullSummary = (typeof PullList.Type)["items"][number];
export type TangledTicket = typeof TicketView.Type;
export type TangledPatch = (typeof PatchList.Type)["items"][number]["value"];
export type TangledSession = typeof Session.Type;
export type TangledComments = typeof CommentList.Type;
export type TangledRecord = typeof KnotRecord.Type;
export type TangledPipeline = typeof Pipeline.Type;

/** A spindle workflow that will not change by itself. */
export const SETTLED_WORKFLOW = new Set(["success", "failed", "timeout", "cancelled"]);

/**
 * A name T3 Code may send a request to when a remote or a record names it: a dotted DNS name, no
 * IP literal, port or user, and none of the names that mean this machine or its network. A public
 * name may still resolve to a private address; that is not checked here.
 */
export function isPublicHostname(host: string): boolean {
  const name = host.toLowerCase();
  return (
    name.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(name) &&
    !/(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa|arpa)$/u.test(name)
  );
}

/** The host a `did:web` names, when it is a plain public one. */
function didWebHost(did: string | null | undefined): string | null {
  const host = /^did:web:([^:%/]+)$/u.exec(did ?? "")?.[1]?.toLowerCase();
  return host !== undefined && isPublicHostname(host) ? host : null;
}

const ticketUri = (repoDid: string, number: number) => `at://${repoDid}/${TICKET}/${number}`;

const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

/** An atproto record key from the time: microseconds, then a 10-bit clock id, in base32-sort. */
function tid(micros: number, clockId: number): string {
  let value = (BigInt(Math.floor(micros)) << 10n) | BigInt(clockId & 1023);
  let key = "";
  for (let at = 0; at < 13; at++) {
    key = TID_ALPHABET[Number(value & 31n)]! + key;
    value >>= 5n;
  }
  return key;
}

/** The pull request number a ticket's at-uri ends in, or null when its record key is not one. */
export function ticketNumber(uri: string): number | null {
  const key = /^at:\/\/[^/]+\/org\.tangled\.track\.ticket\/([1-9]\d*)$/u.exec(uri)?.[1];
  const number = Number(key);
  return key !== undefined && Number.isSafeInteger(number) ? number : null;
}

export class TangledApi extends Context.Service<
  TangledApi,
  {
    readonly repository: (
      owner: string,
      name: string,
    ) => Effect.Effect<TangledRepository, TangledApiError>;
    readonly listPulls: (
      repoDid: string,
      options: {
        readonly status: "open" | "closed" | "completed" | undefined;
        readonly limit: number;
        readonly cursor?: string | undefined;
        /** A DID. The index takes it but, as of 2026-12, still lists everyone's. */
        readonly author?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<TangledPullSummary>; readonly cursor: string | null },
      TangledApiError
    >;
    /** A handle or a DID, resolved to both. */
    readonly identity: (
      identifier: string,
    ) => Effect.Effect<{ readonly did: string; readonly handle: string }, TangledApiError>;
    readonly comments: (
      subject: string,
      limit: number,
    ) => Effect.Effect<TangledComments, TangledApiError>;
    /** Line counts between two commits, from the knot's structural diff. */
    readonly diffStats: (
      repository: TangledRepository,
      base: string,
      head: string,
    ) => Effect.Effect<(typeof DiffStats.Type)["stats"], TangledApiError>;
    /** A pull request's newest round as `git format-patch` writes it: one message per commit. */
    readonly latestPatchText: (
      repository: TangledRepository,
      number: number,
    ) => Effect.Effect<string, TangledApiError>;
    /** A record as the repository's knot holds it now. */
    readonly knotRecord: (
      repository: TangledRepository,
      collection: string,
      rkey: string,
    ) => Effect.Effect<TangledRecord, TangledApiError>;
    /**
     * Writes a record on the knot, then claims it on the account's own server with an
     * `org.tangled.graph.attestation`, as Tangled's SDK does. A failure after the knot took the
     * write has the operation `attest`: the record is there, unclaimed.
     */
    readonly writeRecord: (input: {
      readonly operation: string;
      readonly credential: TangledCredential;
      readonly repository: TangledRepository;
      readonly nsid: string;
      readonly body: unknown;
    }) => Effect.Effect<{ readonly uri: string; readonly cid: string }, TangledApiError>;
    /** The commit a branch points at, from Tangled's index. */
    readonly branchTip: (repoDid: string, branch: string) => Effect.Effect<string, TangledApiError>;
    /** A three-way merge check of `source` onto `target`; `repos` holds both commits. */
    readonly mergeCheck: (input: {
      readonly repos: ReadonlyArray<string>;
      readonly target: string;
      readonly source: string;
    }) => Effect.Effect<typeof MergeCheck.Type, TangledApiError>;
    /**
     * Merges on the repository's knot, through Tangled's index: the index takes the call, with a
     * token for the knot's own DID that grants a push.
     */
    readonly mergeCommit: (input: {
      readonly credential: TangledCredential;
      readonly repository: TangledRepository;
      readonly body: unknown;
    }) => Effect.Effect<void, TangledApiError>;
    /** Drops a kept newest round, once the pull request's state is changed from here. */
    readonly forgetLatestPatch: (repoDid: string, number: number) => Effect.Effect<void>;
    readonly ticket: (
      repoDid: string,
      number: number,
    ) => Effect.Effect<TangledTicket, TangledApiError>;
    /** `settled`: the pull request is merged or closed, so its newest round is kept once read. */
    readonly latestPatch: (
      repoDid: string,
      number: number,
      settled?: boolean,
    ) => Effect.Effect<Option.Option<TangledPatch>, TangledApiError>;
    readonly branch: (
      repository: TangledRepository,
      name: string,
    ) => Effect.Effect<typeof Branch.Type, TangledApiError>;
    readonly defaultBranch: (
      repository: TangledRepository,
    ) => Effect.Effect<string | null, TangledApiError>;
    readonly session: (
      credential: TangledCredential,
    ) => Effect.Effect<TangledSession, TangledApiError>;
    /** Posts `body` to `nsid` on the repository's knot, as the credential's account. */
    readonly write: (input: {
      readonly operation: string;
      readonly credential: TangledCredential;
      readonly repository: TangledRepository;
      readonly nsid: string;
      readonly body: unknown;
    }) => Effect.Effect<string, TangledApiError>;
    readonly createTicket: (input: {
      readonly credential: TangledCredential;
      readonly repository: TangledRepository;
      readonly title: string;
      readonly body: string;
      readonly targetBranch: string;
    }) => Effect.Effect<number, TangledApiError>;
    /**
     * Whether `host` is a knot: it describes itself as `did:web:<host>`. Fails when the host
     * could not say (unreachable, slow, or a server error), which is not a no.
     */
    readonly isKnot: (host: string) => Effect.Effect<boolean, TangledApiError>;
    /**
     * The pipelines the repository's spindle ran for each commit, in one request. A commit is
     * missing from the answer when the spindle's page could not vouch for it.
     */
    readonly pipelines: (
      repository: TangledRepository & { readonly spindle: string },
      commits: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<TangledPipeline>>, TangledApiError>;
    /** Drops kept pipelines (of one `owner/name`, or all), so the next read asks the spindle. */
    readonly forgetPipelines: (repository?: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-tangled/server/TangledApi") {}

const reasonFor = (
  status: number,
  error: string | undefined,
): SourceControlFailureReason | undefined => {
  if (
    status === 401 ||
    error === "AuthenticationRequired" ||
    error === "ExpiredToken" ||
    error === "InvalidToken"
  )
    return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404 || (error !== undefined && /NotFound$/u.test(error))) return "not-found";
  if (status === 429 || error === "RateLimitExceeded") return "rate-limited";
  if (status === 400) return "invalid";
  if (status === 502 || status === 503 || status === 504) return "unreachable";
  return undefined;
};

const decodeProblem = Schema.decodeOption(Schema.fromJsonString(Problem));
const decodeMiniDoc = Schema.decodeEffect(Schema.fromJsonString(MiniDoc));
const decodeRepoRecord = Schema.decodeEffect(Schema.fromJsonString(RepoRecord));
const decodePullList = Schema.decodeEffect(Schema.fromJsonString(PullList));
const decodeTicketView = Schema.decodeEffect(Schema.fromJsonString(TicketView));
const decodePatchList = Schema.decodeEffect(Schema.fromJsonString(PatchList));
const decodeBranch = Schema.decodeEffect(Schema.fromJsonString(Branch));
const decodeBranchList = Schema.decodeEffect(Schema.fromJsonString(BranchList));
const decodeSession = Schema.decodeEffect(Schema.fromJsonString(Session));
const decodeServiceAuth = Schema.decodeEffect(Schema.fromJsonString(ServiceAuth));
const decodeCommentList = Schema.decodeEffect(Schema.fromJsonString(CommentList));
const decodeDiffStats = Schema.decodeEffect(Schema.fromJsonString(DiffStats));
const decodeKnotRecord = Schema.decodeEffect(Schema.fromJsonString(KnotRecord));
const decodeRecordVersions = Schema.decodeEffect(Schema.fromJsonString(RecordVersions));
const decodeWritten = Schema.decodeEffect(Schema.fromJsonString(Written));
const decodeRef = Schema.decodeEffect(Schema.fromJsonString(Ref));
const decodeMergeCheck = Schema.decodeEffect(Schema.fromJsonString(MergeCheck));
const decodeKnotDescription = Schema.decodeOption(Schema.fromJsonString(KnotDescription));
const decodePipelineList = Schema.decodeEffect(Schema.fromJsonString(PipelineList));

/** A knot's `did:web`, its port written `%3A` (Tangled's Rust SDK, `did_web::from_host`). */
const knotDid = (knot: string) =>
  `did:web:${knot
    .replace(/^https?:\/\//u, "")
    .replace(/\/+$/u, "")
    .replace(":", "%3A")}`;

/** The same failure, retold: the host turned the call down, whatever its own words. */
const refused = (cause: TangledApiError, detail: string) =>
  new TangledApiError({
    operation: cause.operation,
    status: cause.status,
    reason: "forbidden",
    ...(cause.error === undefined ? {} : { error: cause.error }),
    detail,
  });

const hostOf = (url: string) => URL.parse(url)?.host ?? "Tangled";

const BLUESKY_HINT =
  " For a Bluesky account, make an app password in Bluesky's settings (Tangled itself signs in without one).";

/** A sign-in failure in the reader's words, held for as long as asking again is pointless. */
function signInFailure(cause: TangledApiError, pds: string, handle: string): TangledApiError {
  const bluesky = pds === "bsky.social" || pds.endsWith(".bsky.network");
  if (cause.reason === "rate-limited") {
    const retryAt = cause.retryAt ?? 0;
    const until = DateTime.make(retryAt).pipe(
      Option.map(DateTime.formatIso),
      Option.getOrElse(() => "later"),
    );
    return new TangledApiError({
      operation: "createSession",
      status: cause.status,
      reason: "rate-limited",
      ...(cause.error === undefined ? {} : { error: cause.error }),
      detail: `${pds} is limiting sign-ins for ${handle} until ${until}.`,
      retryAt,
      rateLimitResource: `sign-in at ${pds}`,
      holdMs: cause.holdMs,
    });
  }
  if (cause.reason === "unauthenticated" || cause.status === 401)
    return new TangledApiError({
      operation: "createSession",
      status: cause.status,
      reason: "unauthenticated",
      ...(cause.error === undefined ? {} : { error: cause.error }),
      detail: `${pds} did not accept the app password for ${handle}.${bluesky ? BLUESKY_HINT : ""} Check Settings → Source control & issues → Tangled.`,
      holdMs: Duration.toMillis(REFUSED_SIGN_IN_HOLD),
    });
  return cause;
}

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const send = Effect.fn("TangledApi.send")(function* (input: {
    readonly operation: string;
    readonly url: string;
    readonly body?: unknown;
    /** A POST with no body, as `refreshSession` is. */
    readonly post?: boolean;
    readonly token?: Redacted.Redacted<string>;
    readonly accept?: string;
    readonly timeout?: Duration.Input;
    /** A request to a host that may not be Tangled's at all: its failures are not warnings. */
    readonly quiet?: boolean;
  }) {
    yield* Effect.annotateCurrentSpan({ "tangled.operation": input.operation });
    const host = hostOf(input.url);
    let request = (
      input.body === undefined && input.post !== true
        ? HttpClientRequest.get
        : HttpClientRequest.post
    )(input.url).pipe(
      HttpClientRequest.setHeaders({
        accept: input.accept ?? "application/json",
        "user-agent": "t3code",
      }),
    );
    if (input.token !== undefined)
      request = HttpClientRequest.bearerToken(request, Redacted.value(input.token));
    if (input.body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, input.body);
    const reply = yield* httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((text) => ({ status: response.status, headers: response.headers, text })),
        ),
      ),
      Effect.timeout(input.timeout ?? TIMEOUT),
      // Client spans expose query strings carrying branch names.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      // fetch would carry the bearer token to any redirect target.
      Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
      // Only the failure's kind is kept: the request carries the password or a token.
      Effect.tapError((failure) =>
        (input.quiet ? Effect.logDebug : Effect.logWarning)("Tangled request failed", {
          operation: input.operation,
          host,
          failure: failure._tag,
        }),
      ),
      Effect.mapError(
        () =>
          new TangledApiError({
            operation: input.operation,
            status: null,
            reason: "unreachable",
            detail: `Could not reach ${host}.`,
          }),
      ),
    );
    if (reply.status >= 200 && reply.status < 300) return reply.text;
    // Only the error's name is kept: its text can quote what was sent.
    const name = Option.getOrUndefined(decodeProblem(reply.text))?.error;
    const error = name === undefined ? undefined : transportSafeSourceControlErrorValue(name);
    const reason = reasonFor(reply.status, name);
    const log = reply.status === 404 || input.quiet ? Effect.logDebug : Effect.logWarning;
    yield* log("Tangled request refused", {
      operation: input.operation,
      host,
      status: reply.status,
      error: error ?? null,
    });
    const now = yield* Clock.currentTimeMillis;
    // `ratelimit-reset` is epoch seconds (atproto's servers); `retry-after` seconds or a date.
    const reset = Number(reply.headers["ratelimit-reset"]);
    const retryAt =
      reason !== "rate-limited"
        ? undefined
        : Number.isSafeInteger(reset) && reset * 1_000 > now
          ? reset * 1_000
          : (retryAtFromHeader(reply.headers["retry-after"], now) ??
            now + Duration.toMillis(LIMITED_SIGN_IN_HOLD));
    return yield* new TangledApiError({
      operation: input.operation,
      status: reply.status,
      ...(reason === undefined ? {} : { reason }),
      ...(error === undefined ? {} : { error }),
      ...(retryAt === undefined ? {} : { retryAt, holdMs: Math.max(0, retryAt - now) }),
      detail: `${host} answered ${error ?? `HTTP ${reply.status}`}.`,
    });
  });

  const call = <A>(
    decode: (text: string) => Effect.Effect<A, Schema.SchemaError>,
    input: Parameters<typeof send>[0],
  ) =>
    send(input).pipe(
      Effect.flatMap((text) =>
        decode(text).pipe(
          // A schema issue can quote the answer, and a session's answer holds its tokens.
          Effect.tapError(() =>
            Effect.logDebug("Tangled answer unreadable", { operation: input.operation }),
          ),
          Effect.mapError(
            () =>
              new TangledApiError({
                operation: input.operation,
                status: null,
                detail: "Tangled returned an answer T3 Code could not read.",
              }),
          ),
        ),
      ),
    );

  const xrpc = (origin: string, nsid: string, params: Record<string, string | undefined>) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) query.set(key, value);
    const url = `${origin.replace(/\/+$/u, "")}/xrpc/${nsid}`;
    return query.size === 0 ? url : `${url}?${query}`;
  };
  const knotOrigin = (repository: TangledRepository) => `https://${repository.knot}`;

  // Handles, DIDs and repositories do not move under a running server; a failure is not kept.
  const cacheOptions = {
    capacity: 256,
    timeToLive: (exit: Exit.Exit<unknown, unknown>) =>
      Exit.isSuccess(exit) ? Duration.hours(1) : Duration.zero,
  };
  const identities = yield* Cache.makeWith(
    (identifier: string) =>
      call(decodeMiniDoc, {
        operation: "resolveIdentity",
        url: xrpc(INDEX_ORIGIN, "blue.microcosm.identity.resolveMiniDoc", { identifier }),
      }),
    cacheOptions,
  );
  const repositories = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const [owner = "", name = ""] = key.split("\n");
        const ownerDid = owner.startsWith("did:")
          ? owner
          : (yield* Cache.get(identities, owner)).did;
        const record = yield* call(decodeRepoRecord, {
          operation: "getRepoByName",
          url: xrpc(INDEX_ORIGIN, "org.tangled.temp.repo.getRepoByName", {
            owner: ownerDid,
            name,
          }),
        });
        const repoDid = /^at:\/\/([^/]+)\//u.exec(record.uri)?.[1];
        if (repoDid === undefined)
          return yield* new TangledApiError({
            operation: "getRepoByName",
            status: null,
            detail: "Tangled returned a repository T3 Code could not read.",
          });
        return {
          owner,
          name,
          repoDid,
          knot: record.knot,
          spindle: didWebHost(record.value?.spindle),
        } satisfies TangledRepository;
      }),
    cacheOptions,
  );

  const readLatestPatch = (repoDid: string, number: number) =>
    call(decodePatchList, {
      operation: "listPatches",
      url: xrpc(INDEX_ORIGIN, "org.tangled.temp.review.listPatches", {
        ticket: ticketUri(repoDid, number),
        limit: "1",
        order: "desc",
      }),
    }).pipe(Effect.map((page) => Option.fromNullishOr(page.items[0]?.value)));
  // A merged or closed pull request takes no more rounds, and a branch's status is asked for
  // often: its newest round is read once, not on every look.
  const settledPatches = yield* Cache.makeWith(
    (key: string) => {
      const [repoDid = "", number = ""] = key.split("\n");
      return readLatestPatch(repoDid, Number(number));
    },
    { ...cacheOptions, capacity: 2048 },
  );

  const sessionKey = (credential: TangledCredential) =>
    `${credential.handle}\n${Redacted.value(credential.password)}`;
  /**
   * One session per handle and password, kept while it is good: an expired one is refreshed,
   * never signed in again on a timer. A refused or limited sign-in is remembered (its `holdMs`)
   * and served from memory, so polling never asks the account's server again until it may.
   */
  const sessions = yield* Cache.makeWith(
    (key: string) =>
      Effect.gen(function* () {
        const split = key.indexOf("\n");
        const handle = key.slice(0, split);
        const identity = yield* Cache.get(identities, handle);
        return yield* call(decodeSession, {
          operation: "createSession",
          url: xrpc(identity.pds, "com.atproto.server.createSession", {}),
          body: { identifier: handle, password: key.slice(split + 1) },
        }).pipe(Effect.mapError((cause) => signInFailure(cause, hostOf(identity.pds), handle)));
      }),
    {
      capacity: 8,
      timeToLive: (exit) =>
        Exit.isSuccess(exit)
          ? Duration.infinity
          : Option.match(Exit.findErrorOption(exit), {
              onNone: () => Duration.zero,
              onSome: (error) =>
                error.holdMs === undefined ? Duration.zero : Duration.millis(error.holdMs),
            }),
    },
  );
  const session = (credential: TangledCredential) => Cache.get(sessions, sessionKey(credential));
  const renewing = yield* Semaphore.make(1);

  /**
   * A session the server says has expired: refreshed with its refresh token, and signed in again
   * with the password only when the refresh is refused. Concurrent callers share one renewal.
   */
  const renew = Effect.fn("TangledApi.renew")(function* (
    credential: TangledCredential,
    pds: string,
    stale: TangledSession,
  ) {
    const key = sessionKey(credential);
    const held = yield* Cache.getOption(sessions, key).pipe(Effect.orElseSucceed(Option.none));
    if (Option.isSome(held) && held.value.accessJwt !== stale.accessJwt) return held.value;
    const refreshed = yield* call(decodeSession, {
      operation: "refreshSession",
      url: xrpc(pds, "com.atproto.server.refreshSession", {}),
      post: true,
      token: Redacted.make(stale.refreshJwt),
    }).pipe(
      // Only a refused refresh falls back to the password; an unreachable server is not asked.
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          error.reason === "unauthenticated" || error.status === 400 || error.status === 401,
        () => Effect.succeed(Option.none<TangledSession>()),
      ),
    );
    if (Option.isSome(refreshed)) {
      yield* Cache.set(sessions, key, refreshed.value);
      return refreshed.value;
    }
    yield* Cache.invalidate(sessions, key);
    return yield* session(credential);
  });

  /** Calls the account's own server; a session it says has expired is renewed, once. */
  const asAccount = Effect.fn("TangledApi.asAccount")(function* <A>(
    credential: TangledCredential,
    use: (
      pds: string,
      signedIn: TangledSession,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<A, TangledApiError>,
  ) {
    const identity = yield* Cache.get(identities, credential.handle);
    const ask = (signedIn: TangledSession) =>
      use(identity.pds, signedIn, Redacted.make(signedIn.accessJwt));
    const current = yield* session(credential);
    return yield* ask(current).pipe(
      Effect.catchIf(
        (error) => error.reason === "unauthenticated",
        () =>
          renewing.withPermit(renew(credential, identity.pds, current)).pipe(Effect.flatMap(ask)),
      ),
    );
  });

  const serviceToken = Effect.fn("TangledApi.serviceToken")(function* (
    credential: TangledCredential,
    audience: string,
    nsid: string,
  ) {
    const granted = yield* asAccount(credential, (pds, _signedIn, token) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          call(decodeServiceAuth, {
            operation: "getServiceAuth",
            url: xrpc(pds, "com.atproto.server.getServiceAuth", {
              aud: audience,
              lxm: nsid,
              exp: String(Math.floor(now / 1_000) + SERVICE_TOKEN_LIFE_SECONDS),
            }),
            token,
          }),
        ),
      ),
    );
    return Redacted.make(granted.token);
  });

  /**
   * `org.tangled.graph.attestation` on the account's own server, naming the record and the change
   * that made it: what ties a knot-held record to its writer. Public repositories only; a private
   * one's goes to Pocket, which T3 Code does not reach.
   */
  const attest = Effect.fn("TangledApi.attest")(function* (
    credential: TangledCredential,
    repository: TangledRepository,
    written: typeof Written.Type,
  ) {
    // Without the knot's change id the SDK asks the knot which version made this cid.
    const change =
      written["x-tngl-change"] ??
      (yield* call(decodeRecordVersions, {
        operation: "listRecordVersions",
        url: xrpc(knotOrigin(repository), "org.tangled.repo.listRecordVersions", {
          uri: written.uri,
          limit: "500",
        }),
      }).pipe(
        Effect.map(
          (listed) =>
            listed.versions.filter((version) => version.cid === written.cid).at(-1)?.changeId,
        ),
        Effect.orElseSucceed(() => undefined),
      ));
    const now = yield* Clock.currentTimeMillis;
    const clockId = yield* Random.nextIntBetween(0, 1023);
    const record = {
      $type: ATTESTATION,
      subject: { uri: written.uri, cid: written.cid },
      ...(change === undefined ? {} : { change }),
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    };
    yield* asAccount(credential, (pds, signedIn, token) =>
      send({
        operation: "attest",
        url: xrpc(pds, "com.atproto.repo.putRecord", {}),
        body: {
          repo: signedIn.did,
          collection: ATTESTATION,
          rkey: tid(now * 1_000, clockId),
          record,
        },
        token,
      }),
    );
  });

  /** A call as the account, by a token for `audience` that grants `lxm`. */
  const authorized = Effect.fn("TangledApi.authorized")(function* (input: {
    readonly operation: string;
    readonly credential: TangledCredential;
    readonly audience: string;
    readonly lxm: string;
    readonly url: string;
    readonly body: unknown;
  }) {
    const token = yield* serviceToken(input.credential, input.audience, input.lxm);
    return yield* send({ operation: input.operation, url: input.url, body: input.body, token });
  });

  /** A repository's writes go to its knot, by a token for the repository's DID. */
  const write = (input: {
    readonly operation: string;
    readonly credential: TangledCredential;
    readonly repository: TangledRepository;
    readonly nsid: string;
    readonly body: unknown;
  }) =>
    authorized({
      operation: input.operation,
      credential: input.credential,
      audience: input.repository.repoDid,
      lxm: input.nsid,
      url: xrpc(knotOrigin(input.repository), input.nsid, {}),
      body: input.body,
    }).pipe(
      // The knot turning down its token is no sign-in problem: the account's session stands.
      Effect.mapError((cause) =>
        cause.operation === input.operation && (cause.status === 401 || cause.status === 403)
          ? refused(cause, `${input.repository.knot} refused the write.`)
          : cause,
      ),
    );

  const unclaimed = (cause: TangledApiError) =>
    new TangledApiError({
      operation: "attest",
      status: null,
      detail: `Tangled saved it, but your account's server did not record that you wrote it: ${cause.detail}`,
    });

  const writeRecord = Effect.fn("TangledApi.writeRecord")(function* (input: {
    readonly operation: string;
    readonly credential: TangledCredential;
    readonly repository: TangledRepository;
    readonly nsid: string;
    readonly body: unknown;
  }) {
    const written = yield* write(input).pipe(
      Effect.flatMap((text) =>
        decodeWritten(text).pipe(
          Effect.tapError(() =>
            Effect.logDebug("Tangled answer unreadable", { operation: input.operation }),
          ),
          Effect.mapError(
            () =>
              new TangledApiError({
                operation: "attest",
                status: null,
                detail: "Tangled saved it but did not say which record it wrote.",
              }),
          ),
        ),
      ),
    );
    yield* attest(input.credential, input.repository, written).pipe(Effect.mapError(unclaimed));
    return { uri: written.uri, cid: written.cid };
  });

  const isKnot = Effect.fn("TangledApi.isKnot")(function* (host: string) {
    if (!isPublicHostname(host)) return false;
    const answer = yield* send({
      operation: "describeKnot",
      url: xrpc(`https://${host}`, "org.tangled.knot.describeKnot", {}),
      timeout: KNOT_PROBE_TIMEOUT,
      quiet: true,
    }).pipe(
      Effect.asSome,
      // A host that answers, but not as a knot does, is not one; a busy one may yet be.
      Effect.catchIf(
        (cause) =>
          cause.status !== null &&
          cause.status >= 400 &&
          cause.status < 500 &&
          cause.status !== 429,
        () => Effect.succeed(Option.none<string>()),
      ),
    );
    return Option.isSome(answer)
      ? Option.exists(
          decodeKnotDescription(answer.value),
          (knot) => knot.did.toLowerCase() === `did:web:${host.toLowerCase()}`,
        )
      : false;
  });

  const keptPipelines = new Map<
    string,
    {
      readonly pipelines: ReadonlyArray<TangledPipeline>;
      readonly until: number;
      readonly repository: string;
    }
  >();
  const pipelines = Effect.fn("TangledApi.pipelines")(function* (
    repository: TangledRepository & { readonly spindle: string },
    commits: ReadonlyArray<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const keyOf = (commit: string) => `${repository.spindle}\n${repository.repoDid}\n${commit}`;
    const found = new Map<string, ReadonlyArray<TangledPipeline>>();
    const asked: Array<string> = [];
    for (const commit of new Set(commits)) {
      const kept = keptPipelines.get(keyOf(commit));
      if (kept !== undefined && kept.until > now) found.set(commit, kept.pipelines);
      else asked.push(commit);
    }
    if (asked.length === 0) return found;
    // `commits` is an array parameter: each commit is its own `commits=`.
    const query = new URLSearchParams({ repo: repository.repoDid, limit: String(PIPELINE_PAGE) });
    for (const commit of asked) query.append("commits", commit);
    const page = yield* call(decodePipelineList, {
      operation: "queryPipelines",
      url: `https://${repository.spindle}/xrpc/org.tangled.ci.queryPipelines?${query}`,
      timeout: SPINDLE_TIMEOUT,
    });
    const byCommit = new Map<string, Array<TangledPipeline>>();
    for (const pipeline of page.pipelines) {
      const list = byCommit.get(pipeline.commit);
      if (list === undefined) byCommit.set(pipeline.commit, [pipeline]);
      else list.push(pipeline);
    }
    // A page cut short vouches for no commit: one may have older pipelines past it.
    if (
      page.total === undefined
        ? page.cursor !== undefined && page.cursor !== ""
        : page.total > page.pipelines.length
    )
      return found;
    for (const commit of asked) {
      const list = byCommit.get(commit) ?? [];
      found.set(commit, list);
      // None yet may be one about to start.
      const settled =
        list.length > 0 &&
        list.every((pipeline) =>
          pipeline.workflows.every((workflow) => SETTLED_WORKFLOW.has(workflow.status)),
        );
      const key = keyOf(commit);
      keptPipelines.delete(key);
      keptPipelines.set(key, {
        repository: `${repository.owner}/${repository.name}`.toLowerCase(),
        pipelines: list,
        until: now + Duration.toMillis(settled ? SETTLED_PIPELINES_TTL : RUNNING_PIPELINES_TTL),
      });
    }
    for (const key of keptPipelines.keys()) {
      if (keptPipelines.size <= PIPELINE_CACHE_CAPACITY) break;
      keptPipelines.delete(key);
    }
    return found;
  });

  return TangledApi.of({
    isKnot,
    pipelines,
    forgetPipelines: Effect.fn("TangledApi.forgetPipelines")((repository?: string) =>
      Effect.sync(() => {
        const named = repository?.replace(/^(?:@|%40)/iu, "").toLowerCase();
        for (const [key, kept] of keptPipelines)
          if (named === undefined || kept.repository === named) keptPipelines.delete(key);
      }),
    ),
    repository: Effect.fn("TangledApi.repository")(function* (owner, name) {
      return yield* Cache.get(repositories, `${owner}\n${name}`);
    }),
    listPulls: Effect.fn("TangledApi.listPulls")(function* (repoDid, options) {
      const page = yield* call(decodePullList, {
        operation: "listPulls",
        url: xrpc(INDEX_ORIGIN, "org.tangled.repo.listPulls", {
          subject: repoDid,
          status: options.status,
          limit: String(options.limit),
          order: "desc",
          cursor: options.cursor,
          author: options.author,
        }),
      });
      return { items: page.items, cursor: page.cursor ?? null };
    }),
    identity: Effect.fn("TangledApi.identity")(function* (identifier) {
      const found = yield* Cache.get(identities, identifier);
      return { did: found.did, handle: found.handle };
    }),
    comments: Effect.fn("TangledApi.comments")(function* (subject, limit) {
      return yield* call(decodeCommentList, {
        operation: "listComments",
        url: xrpc(INDEX_ORIGIN, "org.tangled.feed.listComments", {
          subject,
          limit: String(limit),
          order: "asc",
        }),
      });
    }),
    diffStats: Effect.fn("TangledApi.diffStats")(function* (repository, base, head) {
      const diff = yield* call(decodeDiffStats, {
        operation: "getDiff",
        url: xrpc(knotOrigin(repository), "org.tangled.git.getDiff", {
          repo: repository.repoDid,
          base,
          head,
        }),
      });
      return diff.stats;
    }),
    latestPatchText: Effect.fn("TangledApi.latestPatchText")(function* (repository, number) {
      const path = [repository.owner, repository.name].map(encodeURIComponent).join("/");
      return yield* send({
        operation: "latestPatch",
        url: `${WEB_ORIGIN}/${path}/pulls/${number}/latest.patch`,
        accept: "text/plain",
      });
    }),
    knotRecord: Effect.fn("TangledApi.knotRecord")(function* (repository, collection, rkey) {
      return yield* call(decodeKnotRecord, {
        operation: "getRecord",
        url: xrpc(knotOrigin(repository), "com.atproto.repo.getRecord", {
          repo: repository.repoDid,
          collection,
          rkey,
        }),
      });
    }),
    writeRecord,
    branchTip: Effect.fn("TangledApi.branchTip")(function* (repoDid, branch) {
      const ref = yield* call(decodeRef, {
        operation: "getRef",
        url: xrpc(INDEX_ORIGIN, "org.tangled.temp.git.getRef", {
          repo: repoDid,
          ref: `refs/heads/${branch}`,
        }),
      });
      return ref.oid;
    }),
    mergeCheck: Effect.fn("TangledApi.mergeCheck")(function* (input) {
      // `repos` is an array parameter: each DID is its own `repos=`.
      const query = new URLSearchParams();
      for (const repo of new Set(input.repos)) query.append("repos", repo);
      query.set("target", input.target);
      query.set("source", input.source);
      return yield* call(decodeMergeCheck, {
        operation: "mergeCheck",
        url: `${INDEX_ORIGIN}/xrpc/org.tangled.temp.git.mergeCheck?${query}`,
      });
    }),
    mergeCommit: Effect.fn("TangledApi.mergeCommit")(function* (input) {
      // As Tangled's Rust SDK merges (`write::merge_commit`): to the index, as a push to the knot.
      yield* authorized({
        operation: "mergeCommit",
        credential: input.credential,
        audience: knotDid(input.repository.knot),
        lxm: "org.tangled.git.receivePack",
        url: xrpc(INDEX_ORIGIN, "org.tangled.temp.git.mergeCommit", {}),
        body: input.body,
      }).pipe(
        Effect.mapError((cause) =>
          cause.operation === "mergeCommit" && cause.status === 401
            ? refused(cause, "Tangled did not accept the merge token.")
            : cause,
        ),
      );
    }),
    forgetLatestPatch: Effect.fn("TangledApi.forgetLatestPatch")(function* (repoDid, number) {
      yield* Cache.invalidate(settledPatches, `${repoDid}\n${number}`);
    }),
    ticket: Effect.fn("TangledApi.ticket")(function* (repoDid, number) {
      return yield* call(decodeTicketView, {
        operation: "getTicketView",
        url: xrpc(INDEX_ORIGIN, "org.tangled.track.getTicketView", {
          uri: ticketUri(repoDid, number),
        }),
      });
    }),
    latestPatch: Effect.fn("TangledApi.latestPatch")(function* (repoDid, number, settled) {
      return settled
        ? yield* Cache.get(settledPatches, `${repoDid}\n${number}`)
        : yield* readLatestPatch(repoDid, number);
    }),
    branch: Effect.fn("TangledApi.branch")(function* (repository, name) {
      return yield* call(decodeBranch, {
        operation: "getBranch",
        url: xrpc(knotOrigin(repository), "org.tangled.git.getBranch", {
          repo: repository.repoDid,
          name,
        }),
      });
    }),
    defaultBranch: Effect.fn("TangledApi.defaultBranch")(function* (repository) {
      const list = yield* call(decodeBranchList, {
        operation: "listBranches",
        url: xrpc(knotOrigin(repository), "org.tangled.git.listBranches", {
          repo: repository.repoDid,
          limit: "1",
        }),
      });
      return list.defaultBranch ?? null;
    }),
    session,
    write,
    createTicket: Effect.fn("TangledApi.createTicket")(function* (input) {
      const now = yield* DateTime.now;
      const text = yield* write({
        operation: "createRecord",
        credential: input.credential,
        repository: input.repository,
        nsid: "com.atproto.repo.createRecord",
        body: {
          repo: input.repository.repoDid,
          collection: TICKET,
          record: {
            $type: TICKET,
            title: { $type: "org.tangled.markup.markdown#inline", text: input.title },
            // The knot refuses an empty markdown body.
            ...(input.body.trim() === ""
              ? {}
              : { body: { $type: "org.tangled.markup.markdown", text: input.body } }),
            state: "open",
            targetBranch: input.targetBranch,
            createdAt: DateTime.formatIso(now),
          },
        },
      });
      const written = yield* decodeWritten(text).pipe(Effect.option);
      const number = Option.isSome(written) ? ticketNumber(written.value.uri) : null;
      if (Option.isNone(written) || number === null)
        return yield* new TangledApiError({
          operation: "createRecord",
          status: null,
          detail: "Tangled made the pull request but did not say its number.",
        });
      yield* attest(input.credential, input.repository, written.value).pipe(
        // An unclaimed ticket is a pull request nobody opened: it is taken back.
        Effect.tapError(() =>
          write({
            operation: "deleteRecord",
            credential: input.credential,
            repository: input.repository,
            nsid: "com.atproto.repo.deleteRecord",
            body: {
              repo: input.repository.repoDid,
              collection: TICKET,
              rkey: String(number),
              swapRecord: written.value.cid,
            },
          }).pipe(Effect.ignore),
        ),
        Effect.mapError(
          (cause) =>
            new TangledApiError({
              operation: "attest",
              status: null,
              detail: `your account's server did not record that you opened it, so it was taken back: ${cause.detail}`,
            }),
        ),
      );
      return number;
    }),
  });
});

export const layer = Layer.effect(TangledApi, make);

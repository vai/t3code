import { SourceControlFailureReason } from "@t3tools/contracts";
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
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Tangled's index (Bobbin): public reads, no account. */
const INDEX_ORIGIN = "https://api.tangled.org";
const TIMEOUT = Duration.seconds(20);
const NO_REDIRECT: RequestInit = { redirect: "manual" };
const SESSION_LIFE = Duration.minutes(5);
const SERVICE_TOKEN_LIFE_SECONDS = 60;
const TICKET = "org.tangled.track.ticket";

export class TangledApiError extends Schema.TaggedError<TangledApiError>()("TangledApiError", {
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  reason: Schema.optional(SourceControlFailureReason),
  /** XRPC's error name, as `RecordNotFound`. */
  error: Schema.optional(Schema.String),
  /** Plain English. Upstream text in it went through `transportSafeSourceControlErrorValue`. */
  detail: Schema.String,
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
const RepoRecord = Schema.Struct({ uri: Schema.String, knot: Schema.String });
const Markup = Schema.Struct({ text: Schema.String });
const PullList = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      state: Schema.String,
      value: Schema.Struct({ title: Markup, targetBranch: Schema.optional(Schema.String) }),
    }),
  ),
});
const TicketView = Schema.Struct({
  title: Markup,
  state: Schema.String,
  targetBranch: Schema.optional(Schema.String),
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
  did: Schema.String,
  handle: Schema.String,
});
const ServiceAuth = Schema.Struct({ token: Schema.String });
const Created = Schema.Struct({ uri: Schema.String });

export interface TangledRepository {
  /** As the remote or link names it: a handle or a DID, without `@`. */
  readonly owner: string;
  readonly name: string;
  readonly repoDid: string;
  /** The knot that hosts the repository's git, as `knot1.tangled.sh`. */
  readonly knot: string;
}

export type TangledPullSummary = (typeof PullList.Type)["items"][number];
export type TangledTicket = typeof TicketView.Type;
export type TangledPatch = (typeof PatchList.Type)["items"][number]["value"];
export type TangledSession = typeof Session.Type;

const ticketUri = (repoDid: string, number: number) => `at://${repoDid}/${TICKET}/${number}`;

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
      status: "open" | "closed" | "completed" | undefined,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<TangledPullSummary>, TangledApiError>;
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
  if (status === 429) return "rate-limited";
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
const decodeCreated = Schema.decodeEffect(Schema.fromJsonString(Created));

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  const send = Effect.fn("TangledApi.send")(function* (input: {
    readonly operation: string;
    readonly url: string;
    readonly body?: unknown;
    readonly token?: Redacted.Redacted<string>;
  }) {
    yield* Effect.annotateCurrentSpan({ "tangled.operation": input.operation });
    let request = (input.body === undefined ? HttpClientRequest.get : HttpClientRequest.post)(
      input.url,
    ).pipe(HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "t3code" }));
    if (input.token !== undefined)
      request = HttpClientRequest.bearerToken(request, Redacted.value(input.token));
    if (input.body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, input.body);
    const reply = yield* httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
      ),
      Effect.timeout(TIMEOUT),
      // Client spans expose query strings carrying branch names.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      // fetch would carry the bearer token to any redirect target.
      Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
      // Only the failure's kind is kept: the request carries the password or a token.
      Effect.tapError((failure) =>
        Effect.logDebug("Tangled request failed", {
          operation: input.operation,
          failure: failure._tag,
        }),
      ),
      Effect.mapError(
        () =>
          new TangledApiError({
            operation: input.operation,
            status: null,
            reason: "unreachable",
            detail: "Could not reach Tangled.",
          }),
      ),
    );
    if (reply.status >= 200 && reply.status < 300) return reply.text;
    const problem = Option.getOrUndefined(decodeProblem(reply.text));
    const upstream = problem?.message ?? problem?.error;
    const reason = reasonFor(reply.status, problem?.error);
    return yield* new TangledApiError({
      operation: input.operation,
      status: reply.status,
      ...(reason === undefined ? {} : { reason }),
      ...(problem?.error === undefined
        ? {}
        : { error: transportSafeSourceControlErrorValue(problem.error) }),
      detail:
        upstream === undefined || upstream.trim() === ""
          ? `Tangled answered HTTP ${reply.status}.`
          : transportSafeSourceControlErrorValue(upstream),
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
        return { owner, name, repoDid, knot: record.knot } satisfies TangledRepository;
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
        });
      }),
    {
      capacity: 8,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? SESSION_LIFE : Duration.zero),
    },
  );
  const session = (credential: TangledCredential) => Cache.get(sessions, sessionKey(credential));

  const serviceToken = Effect.fn("TangledApi.serviceToken")(function* (
    credential: TangledCredential,
    audience: string,
    nsid: string,
  ) {
    const identity = yield* Cache.get(identities, credential.handle);
    const ask = (signedIn: TangledSession) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          call(decodeServiceAuth, {
            operation: "getServiceAuth",
            url: xrpc(identity.pds, "com.atproto.server.getServiceAuth", {
              aud: audience,
              lxm: nsid,
              exp: String(Math.floor(now / 1_000) + SERVICE_TOKEN_LIFE_SECONDS),
            }),
            token: Redacted.make(signedIn.accessJwt),
          }),
        ),
      );
    // A session the server has since expired is signed in again, once.
    const granted = yield* ask(yield* session(credential)).pipe(
      Effect.catchIf(
        (error) => error.reason === "unauthenticated",
        () =>
          Cache.invalidate(sessions, sessionKey(credential)).pipe(
            Effect.andThen(session(credential)),
            Effect.flatMap(ask),
          ),
      ),
    );
    return Redacted.make(granted.token);
  });

  const write = Effect.fn("TangledApi.write")(function* (input: {
    readonly operation: string;
    readonly credential: TangledCredential;
    readonly repository: TangledRepository;
    readonly nsid: string;
    readonly body: unknown;
  }) {
    const token = yield* serviceToken(input.credential, input.repository.repoDid, input.nsid);
    return yield* send({
      operation: input.operation,
      url: xrpc(knotOrigin(input.repository), input.nsid, {}),
      body: input.body,
      token,
    });
  });

  return TangledApi.of({
    repository: Effect.fn("TangledApi.repository")(function* (owner, name) {
      return yield* Cache.get(repositories, `${owner}\n${name}`);
    }),
    listPulls: Effect.fn("TangledApi.listPulls")(function* (repoDid, status, limit) {
      const page = yield* call(decodePullList, {
        operation: "listPulls",
        url: xrpc(INDEX_ORIGIN, "org.tangled.repo.listPulls", {
          subject: repoDid,
          status,
          limit: String(limit),
          order: "desc",
        }),
      });
      return page.items;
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
            body: { $type: "org.tangled.markup.markdown", text: input.body },
            state: "open",
            targetBranch: input.targetBranch,
            createdAt: DateTime.formatIso(now),
          },
        },
      });
      const created = yield* decodeCreated(text).pipe(Effect.option);
      const number = Option.isSome(created) ? ticketNumber(created.value.uri) : null;
      if (number === null)
        return yield* new TangledApiError({
          operation: "createRecord",
          status: null,
          detail: "Tangled made the pull request but did not say its number.",
        });
      return number;
    }),
  });
});

export const layer = Layer.effect(TangledApi, make);

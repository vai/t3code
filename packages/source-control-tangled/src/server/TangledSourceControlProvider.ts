import {
  requireSettingsSecretLiteral,
  SourceControlProviderError,
  type ChangeRequest,
  type ChangeRequestState,
} from "@t3tools/contracts";
import {
  providerAuth,
  type SourceControlApiDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  parseGitRemoteHost,
  readSourceControlHostSettings,
  recognizeRemoteWith,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as Tangled from "../shared/definition.ts";
import * as TangledApi from "./TangledApi.ts";

const KIND = Tangled.definition.kind;
const HOST = Tangled.TANGLED_HOST;
const LIST_PAGE = 50;
export const SETTINGS_PATH = "Settings → Source control & issues → Tangled";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const INSTALL_HINT =
  "Add a Tangled handle and app password in Settings → Source control & issues to open pull requests.";

const STATE_FROM_TANGLED: Readonly<Record<string, ChangeRequestState>> = {
  open: "open",
  closed: "closed",
  completed: "merged",
};
const STATUS_FOR: Readonly<Record<ChangeRequestState, "open" | "closed" | "completed">> = {
  open: "open",
  closed: "closed",
  merged: "completed",
};

/**
 * `owner/name` from a Tangled remote or page, case kept. The owner is a handle or a DID and may be
 * written `@owner`; the scp form's user may be a dotted handle (`alice.tngl.sh@tangled.org:...`).
 */
export function repositoryFromRemoteUrl(url: string): string | null {
  const web = URL.parse(url.trim());
  if (web !== null && (web.protocol === "https:" || web.protocol === "http:")) {
    const link = Tangled.parsePullRequestUrl(url);
    if (link !== null) return `${link.owner}/${link.name}`;
  }
  const path = SourceControlProvider.repositoryPathFromRemoteUrl(url);
  const segments = path?.replace(/\.git$/iu, "").split("/") ?? [];
  const [owner, name] = segments;
  if (segments.length !== 2 || !owner || !name) return null;
  const bare = Tangled.withoutOwnerMark(owner);
  return bare === "" ? null : `${bare}/${name}`;
}

/**
 * The host to ask whether a remote is served by a knot of its own: an https or ssh remote with no
 * port, no credentials in an https one, and a public DNS name (`TangledApi.isPublicHostname`), so a
 * remote cannot point the probe at this machine or its network by name.
 */
export function knotProbeHost(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  let host: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    const url = URL.parse(trimmed);
    if (url === null || (url.protocol !== "https:" && url.protocol !== "ssh:") || url.port !== "")
      return null;
    if (url.protocol === "https:" && (url.username !== "" || url.password !== "")) return null;
    host = url.hostname;
  } else host = /^(?:[^@/:\s]+@)?([^@/:\s[\]]+):[^\s]/u.exec(trimmed)?.[1];
  return host !== undefined && TangledApi.isPublicHostname(host) ? host.toLowerCase() : null;
}

/** A remote placed on Tangled: one of its own hosts, or a knot discovery claimed. */
const isTangledRemote = (
  remoteUrl: string,
  context: SourceControlProvider.SourceControlProviderContext | undefined,
) =>
  recognizeRemoteWith(Tangled.definition, remoteUrl) !== null ||
  (context?.remoteUrl === remoteUrl && context.provider.kind === KIND);

/** The saved handle and app password, or null when either is missing. */
export const savedCredential = (host: SourceControlHost.SourceControlHost["Service"]) =>
  host.settings.getWithSecrets(KIND).pipe(
    Effect.flatMap((current) => {
      const saved = readSourceControlHostSettings(
        Tangled.settings,
        current.sourceControlHosts[KIND],
      );
      return requireSettingsSecretLiteral(saved.appPassword, current.secretProviders).pipe(
        Effect.map((password): TangledApi.TangledCredential | null => {
          const handle = saved.handle.replace(/^@/u, "").trim();
          return handle === "" || password.trim() === ""
            ? null
            : { handle, password: Redacted.make(password.trim()) };
        }),
      );
    }),
  );

// A knot's own host says nothing of Tangled; once discovery places it, the project is Tangled's
// and its pages are on tangled.org.
const refineRepositoryIdentity: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["refineRepositoryIdentity"]
> = Effect.fn("TangledSourceControlProvider.refineRepositoryIdentity")(function* ({
  identity,
  resolveContext,
}) {
  if (!identity.rootPath || (identity.provider !== undefined && identity.provider !== "unknown"))
    return identity;
  const remote = parseGitRemoteHost(identity.locator.remoteUrl);
  if (remote === null || knotProbeHost(identity.locator.remoteUrl) === null) return identity;
  const context = yield* resolveContext({
    cwd: identity.rootPath,
    context: {
      provider: unknownRemoteProvider(remote),
      remoteName: identity.locator.remoteName,
      remoteUrl: identity.locator.remoteUrl,
    },
  });
  if (context?.provider.kind !== KIND) return identity;
  const repository = repositoryFromRemoteUrl(identity.locator.remoteUrl);
  return {
    ...identity,
    provider: KIND,
    ...(repository === null ? {} : { webUrl: `https://${HOST}/${repository}` }),
  };
});

export const makeDiscovery = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const api = yield* TangledApi.TangledApi;

  const probeAuth = Effect.gen(function* () {
    const saved = yield* Effect.result(savedCredential(host));
    if (Result.isFailure(saved))
      return providerAuth({
        status:
          saved.failure._tag === "SettingsSecretUnresolvedError" ? "unauthenticated" : "unknown",
        host: HOST,
        detail:
          saved.failure._tag === "SettingsSecretUnresolvedError"
            ? saved.failure.message
            : "Could not read the Tangled settings.",
      });
    if (saved.success === null)
      return providerAuth({
        status: "unauthenticated",
        host: HOST,
        detail: "Pull requests can be read without an account.",
      });
    const session = yield* Effect.result(api.session(saved.success));
    if (Result.isSuccess(session))
      return providerAuth({ status: "authenticated", host: HOST, account: session.success.handle });
    // The remembered sign-in: a refused or limited one is not asked of the server again here.
    const failed = session.failure;
    return failed.reason === "unauthenticated"
      ? providerAuth({ status: "unauthenticated", host: HOST, detail: failed.detail })
      : failed.reason === "invalid" || failed.reason === "not-found"
        ? providerAuth({
            status: "unauthenticated",
            host: HOST,
            detail: "Tangled could not find the saved handle.",
          })
        : providerAuth({ status: "unknown", host: HOST, detail: failed.detail });
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed(
        providerAuth({ status: "unknown", host: HOST, detail: "Could not check Tangled." }),
      ),
    ),
  );

  // A remote on a self-hosted knot names only the knot's host; the knot says what it is.
  const refineUnknownRemote: NonNullable<SourceControlApiDiscoverySpec["refineUnknownRemote"]> = ({
    context,
  }) => {
    const knot = knotProbeHost(context.remoteUrl);
    return knot === null
      ? Effect.succeed(null)
      : api
          .isKnot(knot)
          .pipe(
            Effect.map((isKnot) =>
              isKnot ? { kind: KIND, name: "Tangled", baseUrl: `https://${HOST}` } : null,
            ),
          );
  };

  return {
    type: "api",
    kind: KIND,
    label: "Tangled",
    installHint: INSTALL_HINT,
    probeAuth,
    refineUnknownRemote,
  } satisfies SourceControlApiDiscoverySpec;
});

export const make = Effect.gen(function* () {
  const api = yield* TangledApi.TangledApi;
  const host = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const error = (
    operation: string,
    cwd: string,
    detail: string,
    extra?: {
      readonly reason?: SourceControlProviderError["reason"];
      readonly reference?: string;
      readonly repository?: string;
      readonly cause?: unknown;
    },
  ) =>
    new SourceControlProviderError({
      provider: KIND,
      operation,
      cwd,
      detail,
      ...(extra?.reason === undefined ? {} : { reason: extra.reason }),
      ...(extra?.reference === undefined
        ? {}
        : {
            reference: SourceControlProvider.transportSafeSourceControlErrorValue(extra.reference),
          }),
      ...(extra?.repository === undefined
        ? {}
        : {
            repository: SourceControlProvider.transportSafeSourceControlErrorValue(
              extra.repository,
            ),
          }),
      ...(extra?.cause === undefined ? {} : { cause: extra.cause }),
    });
  const fromApi =
    (operation: string, cwd: string, detail?: (cause: TangledApi.TangledApiError) => string) =>
    (cause: TangledApi.TangledApiError) =>
      error(operation, cwd, detail?.(cause) ?? cause.detail, {
        ...(cause.reason === undefined ? {} : { reason: cause.reason }),
        cause,
      });

  const remoteRepository = Effect.fn("TangledSourceControlProvider.remoteRepository")(function* (
    operation: string,
    input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
    },
  ) {
    const remoteUrl =
      input.context?.remoteUrl ??
      (yield* host.git.resolvePrimaryRemoteName(input.cwd).pipe(
        Effect.flatMap((remote) => host.git.readConfigValue(input.cwd, `remote.${remote}.url`)),
        Effect.mapError((cause) =>
          error(operation, input.cwd, "Could not read the Tangled remote.", { cause }),
        ),
      ));
    const repository =
      remoteUrl && isTangledRemote(remoteUrl, input.context)
        ? repositoryFromRemoteUrl(remoteUrl)
        : null;
    if (repository === null)
      return yield* error(operation, input.cwd, "No Tangled repository remote was found.", {
        reason: "not-found",
      });
    return repository;
  });

  /** `owner/name`, from `repository` when given, else from the checkout's remote. */
  const resolveTarget = Effect.fn("TangledSourceControlProvider.resolveTarget")(function* (
    operation: string,
    input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly repository?: string;
    },
  ) {
    const named =
      input.repository === undefined
        ? undefined
        : // A DID owner, `did:plc:…/repo`, would read as an scp remote.
          /^@?(?:did:[a-z]+:[^/\s]+|[^/\s:]+)\/[^/\s:]+$/u.test(input.repository.trim())
          ? Tangled.withoutOwnerMark(input.repository.trim())
          : repositoryFromRemoteUrl(input.repository);
    if (named === null)
      return yield* error(
        operation,
        input.cwd,
        "A Tangled repository is named owner/repo or by its tangled.org URL.",
        { reason: "invalid", ...(input.repository ? { repository: input.repository } : {}) },
      );
    const repository = named ?? (yield* remoteRepository(operation, input));
    const [owner = "", name = ""] = repository.split("/");
    return yield* api
      .repository(owner, name)
      .pipe(
        Effect.mapError(
          fromApi(operation, input.cwd, (cause) =>
            cause.reason === "not-found" || cause.reason === "invalid"
              ? SourceControlProvider.repositoryNotFoundDetail(repository)
              : cause.detail,
          ),
        ),
      );
  });

  const toChangeRequest = (
    repository: TangledApi.TangledRepository,
    number: number,
    fields: {
      readonly title: string;
      readonly state: ChangeRequestState;
      readonly targetBranch: string;
      readonly patch: TangledApi.TangledPatch & { readonly source: { readonly branch: string } };
    },
  ): ChangeRequest => {
    const sourceRepo = fields.patch.source.repo;
    const isCrossRepository = sourceRepo !== undefined && sourceRepo !== repository.repoDid;
    const nameWithOwner = `${repository.owner}/${repository.name}`;
    const title = fields.title.trim();
    return {
      provider: KIND,
      number,
      title: title === "" ? `Pull request #${number}` : title,
      url: Tangled.pullRequestUrl(nameWithOwner, number),
      baseRefName: fields.targetBranch,
      headRefName: fields.patch.source.branch,
      ...(fields.patch.head.oid.trim() === "" ? {} : { headSha: fields.patch.head.oid }),
      state: fields.state,
      updatedAt: DateTime.make(fields.patch.createdAt).pipe(Option.map(DateTime.toUtc)),
      isCrossRepository,
      ...(isCrossRepository
        ? {}
        : {
            headRepositoryNameWithOwner: nameWithOwner,
            headRepositoryOwnerLogin: repository.owner,
          }),
    };
  };

  /** A pull's newest round, when it names the branch it came from. */
  const followable = (patch: Option.Option<TangledApi.TangledPatch>) =>
    Option.isSome(patch) && patch.value.source?.branch
      ? { ...patch.value, source: { ...patch.value.source, branch: patch.value.source.branch } }
      : null;

  const getPull = Effect.fn("TangledSourceControlProvider.getPull")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const operation = "getChangeRequest";
    const reference = input.reference.trim();
    const link = Tangled.parsePullRequestUrl(reference);
    const number = link?.number ?? Number(/^#?([1-9]\d*)$/u.exec(reference)?.[1]);
    if (!Number.isSafeInteger(number) || number < 1)
      return yield* error(
        operation,
        input.cwd,
        "A Tangled pull request is a number or a tangled.org pull request URL.",
        { reason: "invalid", reference },
      );
    const repository = yield* resolveTarget(operation, {
      ...input,
      ...(link === null ? {} : { repository: `${link.owner}/${link.name}` }),
    });
    const notFound = `Pull request #${number} was not found on Tangled.`;
    const ticket = yield* api
      .ticket(repository.repoDid, number)
      .pipe(
        Effect.mapError(
          fromApi(operation, input.cwd, (cause) =>
            cause.reason === "not-found" ? notFound : cause.detail,
          ),
        ),
      );
    const state = STATE_FROM_TANGLED[ticket.state];
    // A ticket without a target branch is an issue, which shares the numbering.
    if (ticket.targetBranch === undefined || state === undefined)
      return yield* error(operation, input.cwd, notFound, { reason: "not-found", reference });
    const patch = followable(
      yield* api
        .latestPatch(repository.repoDid, number)
        .pipe(Effect.mapError(fromApi(operation, input.cwd))),
    );
    if (patch === null)
      return yield* error(
        operation,
        input.cwd,
        `Pull request #${number} has no branch T3 Code can follow: it was opened from a patch, not a pushed branch.`,
        { reason: "invalid", reference },
      );
    return {
      repository,
      pull: toChangeRequest(repository, number, {
        title: ticket.title.text,
        state,
        targetBranch: ticket.targetBranch,
        patch,
      }),
    };
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: KIND,
    repositoryNameFromRemoteUrl: repositoryFromRemoteUrl,
    refineRepositoryIdentity,
    // Pull requests are on tangled.org whichever knot serves the git.
    resolveRemoteWebHost: Effect.fn("TangledSourceControlProvider.resolveRemoteWebHost")(
      ({ context }) => Effect.succeed(context.provider.kind === KIND ? HOST : null),
    ),
    getChangeRequest: Effect.fn("TangledSourceControlProvider.getChangeRequest")(function* (input) {
      return (yield* getPull(input)).pull;
    }),
    listChangeRequests: Effect.fn("TangledSourceControlProvider.listChangeRequests")(
      function* (input) {
        const operation = "listChangeRequests";
        const repository = yield* resolveTarget(operation, input);
        const branch = SourceControlProvider.sourceBranch(input);
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const nameWithOwner = `${repository.owner}/${repository.name}`.toLowerCase();
        // Forks are not followed yet, so a head named in another repository matches nothing.
        if (
          (source?.repository !== undefined &&
            Tangled.withoutOwnerMark(source.repository).toLowerCase() !== nameWithOwner) ||
          (source?.owner !== undefined &&
            source.owner.toLowerCase() !== repository.owner.toLowerCase())
        )
          return [];
        const { items } = yield* api
          .listPulls(repository.repoDid, {
            status: input.state === "all" ? undefined : STATUS_FOR[input.state],
            limit: LIST_PAGE,
          })
          .pipe(Effect.mapError(fromApi(operation, input.cwd)));
        // A list row does not name its branch; that is in the pull's newest round.
        const pulls = yield* Effect.forEach(
          items.flatMap((item) => {
            const number = TangledApi.ticketNumber(item.uri);
            const state = STATE_FROM_TANGLED[item.state];
            const targetBranch = item.value.targetBranch;
            return number === null || state === undefined || targetBranch === undefined
              ? []
              : [{ number, state, targetBranch, title: item.value.title.text }];
          }),
          (pull) =>
            api.latestPatch(repository.repoDid, pull.number, pull.state !== "open").pipe(
              Effect.map((patch) => {
                const followed = followable(patch);
                return followed === null ||
                  followed.source.branch !== branch ||
                  (followed.source.repo !== undefined &&
                    followed.source.repo !== repository.repoDid)
                  ? []
                  : [toChangeRequest(repository, pull.number, { ...pull, patch: followed })];
              }),
            ),
          { concurrency: 4 },
        ).pipe(Effect.mapError(fromApi(operation, input.cwd)));
        return pulls.flat().slice(0, input.limit ?? 20);
      },
    ),
    createChangeRequest: Effect.fn("TangledSourceControlProvider.createChangeRequest")(
      function* (input) {
        const operation = "createChangeRequest";
        const repository = yield* resolveTarget(operation, {
          ...input,
          ...(input.target?.repository ? { repository: input.target.repository } : {}),
        });
        const nameWithOwner = `${repository.owner}/${repository.name}`;
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        if (
          (source?.repository !== undefined &&
            Tangled.withoutOwnerMark(source.repository).toLowerCase() !==
              nameWithOwner.toLowerCase()) ||
          (source?.owner !== undefined &&
            source.owner.toLowerCase() !== repository.owner.toLowerCase())
        )
          return yield* error(
            operation,
            input.cwd,
            "T3 Code opens Tangled pull requests from a branch of the same repository. Push the branch there first.",
            { reason: "invalid", reference: input.headSelector },
          );
        const credential = yield* savedCredential(host).pipe(
          Effect.mapError((cause) =>
            error(
              operation,
              input.cwd,
              cause._tag === "SettingsSecretUnresolvedError"
                ? cause.message
                : "Could not read the Tangled settings.",
              { reason: "unauthenticated" },
            ),
          ),
        );
        if (credential === null)
          return yield* error(
            operation,
            input.cwd,
            `Opening a Tangled pull request needs an account. Save a handle and app password in ${SETTINGS_PATH}.`,
            { reason: "unauthenticated" },
          );
        const body = yield* fileSystem.readFileString(input.bodyFile).pipe(
          Effect.mapError((cause) =>
            error(operation, input.cwd, "Could not read the pull request description.", {
              cause,
            }),
          ),
        );
        const branch = SourceControlProvider.sourceBranch(input);
        const baseBranch = input.target?.refName ?? input.baseRefName;
        const head = yield* api
          .branch(repository, branch)
          .pipe(
            Effect.mapError(
              fromApi(operation, input.cwd, (cause) =>
                cause.reason === "not-found"
                  ? `${branch} is not on Tangled yet. Push it first.`
                  : cause.detail,
              ),
            ),
          );
        const remote =
          input.context?.remoteName ??
          (yield* host.git
            .resolvePrimaryRemoteName(input.cwd)
            .pipe(Effect.orElseSucceed(() => null)));
        // The fork point as this checkout sees it; the knot only knows the target branch's tip.
        const mergeBase =
          remote === null
            ? null
            : yield* host.git
                .execute({
                  operation: "TangledSourceControlProvider.createChangeRequest",
                  cwd: input.cwd,
                  args: ["merge-base", head.hash, `refs/remotes/${remote}/${baseBranch}`],
                })
                .pipe(
                  Effect.map((output) => output.stdout.trim().toLowerCase()),
                  Effect.map((sha) => (FULL_SHA.test(sha) ? sha : null)),
                  Effect.orElseSucceed(() => null),
                );
        const base =
          mergeBase ??
          (yield* api.branch(repository, baseBranch).pipe(
            Effect.map((tip) => tip.hash),
            Effect.mapError(
              fromApi(operation, input.cwd, (cause) =>
                cause.reason === "not-found"
                  ? `${baseBranch} was not found on Tangled.`
                  : cause.detail,
              ),
            ),
          ));
        const number = yield* api
          .createTicket({
            credential,
            repository,
            title: input.title,
            body,
            targetBranch: baseBranch,
          })
          .pipe(
            Effect.mapError(
              fromApi(operation, input.cwd, (cause) =>
                cause.operation === "createSession"
                  ? cause.detail
                  : `Tangled did not open the pull request: ${cause.detail}`,
              ),
            ),
          );
        yield* api
          .writeRecord({
            operation: "submitPatch",
            credential,
            repository,
            nsid: "org.tangled.review.submitPatch",
            body: {
              repo: repository.repoDid,
              patch: {
                ticket: String(number),
                base: { oid: base },
                head: { oid: head.hash },
                sourceRepo: repository.repoDid,
                sourceBranch: branch,
              },
            },
          })
          .pipe(
            // As Tangled's SDK does, a round the knot took stands even when its claim was not
            // recorded: the pull request is open either way.
            Effect.catchIf(
              (cause) => cause.operation === "attest",
              (cause) =>
                Effect.logWarning("Tangled pull request round not attested", {
                  detail: cause.detail,
                }),
            ),
            // A pull request without its patch would be an empty one; take it back.
            Effect.tapError(() =>
              api
                .write({
                  operation: "deleteRecord",
                  credential,
                  repository,
                  nsid: "com.atproto.repo.deleteRecord",
                  body: {
                    repo: repository.repoDid,
                    collection: "org.tangled.track.ticket",
                    rkey: String(number),
                  },
                })
                .pipe(Effect.ignore),
            ),
            Effect.mapError(
              fromApi(
                operation,
                input.cwd,
                (cause) => `Tangled did not take the branch's changes: ${cause.detail}`,
              ),
            ),
          );
        return {
          provider: KIND,
          number,
          title: input.title.trim() === "" ? `Pull request #${number}` : input.title.trim(),
          url: Tangled.pullRequestUrl(nameWithOwner, number),
          baseRefName: baseBranch,
          headRefName: branch,
          headSha: head.hash,
          state: "open",
          updatedAt: Option.some(yield* DateTime.now),
          isCrossRepository: false,
          headRepositoryNameWithOwner: nameWithOwner,
          headRepositoryOwnerLogin: repository.owner,
        } satisfies ChangeRequest;
      },
    ),
    getRepositoryCloneUrls: Effect.fn("TangledSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const repository = yield* resolveTarget("getRepositoryCloneUrls", input);
        const nameWithOwner = `${repository.owner}/${repository.name}`;
        return {
          nameWithOwner,
          url: `https://${HOST}/${nameWithOwner}`,
          sshUrl: `git@${HOST}:${nameWithOwner}`,
        };
      },
    ),
    createRepository: Effect.fn("TangledSourceControlProvider.createRepository")(function* (input) {
      return yield* error(
        "createRepository",
        input.cwd,
        "Creating a Tangled repository from T3 Code is not supported yet.",
        { repository: input.repository },
      );
    }),
    getDefaultBranch: Effect.fn("TangledSourceControlProvider.getDefaultBranch")(function* (input) {
      const repository = yield* resolveTarget("getDefaultBranch", input);
      return yield* api
        .defaultBranch(repository)
        .pipe(Effect.mapError(fromApi("getDefaultBranch", input.cwd)));
    }),
    checkoutChangeRequest: Effect.fn("TangledSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const operation = "checkoutChangeRequest";
        const { repository, pull } = yield* getPull(input);
        if (pull.isCrossRepository)
          return yield* error(
            operation,
            input.cwd,
            `Pull request #${pull.number} comes from a fork, which T3 Code cannot check out from Tangled yet.`,
            { reason: "invalid", reference: input.reference },
          );
        const own = yield* remoteRepository(operation, input).pipe(
          Effect.orElseSucceed(() => null),
        );
        const nameWithOwner = `${repository.owner}/${repository.name}`;
        const git = host.git;
        yield* Effect.gen(function* () {
          const remoteName =
            own !== null && own.toLowerCase() === nameWithOwner.toLowerCase()
              ? (input.context?.remoteName ?? (yield* git.resolvePrimaryRemoteName(input.cwd)))
              : yield* git.ensureRemote({
                  cwd: input.cwd,
                  preferredName: "tangled",
                  url: `https://${HOST}/${nameWithOwner}`,
                });
          const localBranch = pull.headRefName;
          const remoteBranch = { cwd: input.cwd, remoteName, remoteBranch: localBranch };
          const branches = yield* git.listLocalBranchNames(input.cwd);
          if (input.force !== true && !branches.includes(localBranch))
            yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch });
          else yield* git.fetchRemoteTrackingBranch(remoteBranch);
          if (input.force === true)
            yield* git.execute({
              operation: "TangledSourceControlProvider.checkoutChangeRequest",
              cwd: input.cwd,
              // The upstream is recorded next, through the host's serialized config write.
              args: [
                "checkout",
                "--no-track",
                "-B",
                localBranch,
                `refs/remotes/${remoteName}/${localBranch}`,
                "--",
              ],
            });
          yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
          yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
        }).pipe(
          Effect.mapError((cause) =>
            error(operation, input.cwd, "Could not check out the Tangled pull request.", {
              cause,
            }),
          ),
        );
      },
    ),
  });
});

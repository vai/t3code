import {
  makeProviderSettingsSchema,
  SettingsSecretValue,
  SourceControlProviderKind,
  TrimmedString,
} from "@t3tools/contracts";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import {
  buildCommitUrl,
  defineSourceControl,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const TANGLED_HOST = "tangled.org";

/** The owner is a handle or a DID; pages may spell it `@owner`, and some clients send `%40owner`. */
const CHANGE_REQUEST_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/pulls\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/(?:@|%40)?([^/@%]+\/[^/]+)\/commit\/([0-9a-f]+)\/?$/iu;
const REPOSITORY_PAGE_PATH =
  /^\/(@?[^/@%]+\/[^/]+)\/(?:tree|blob|pulls|issues|commit|commits)\/[^/]/u;

const KIND = SourceControlProviderKind.make("tangled");

const isTangledWebHost = (hostname: string) => hostname.toLowerCase() === TANGLED_HOST;

/**
 * Tangled's own knots live under `tangled.sh` (`knot1.tangled.sh`). A self-hosted knot on another
 * name says nothing in its remote; discovery asks the host itself (`refineUnknownRemote`).
 */
const isTangledRemoteHost = (hostname: string) => {
  const host = hostname.toLowerCase();
  return host === TANGLED_HOST || host === "tangled.sh" || host.endsWith(".tangled.sh");
};

/** `owner/name` as the API names it, without the web's `@` on the owner. */
export const withoutOwnerMark = (repository: string) => repository.replace(/^(?:@|%40)/iu, "");

/** One key for `@owner/repo`, `owner/repo` and a clone from one of Tangled's knots. */
function canonicalRepositoryKey(key: string): string | null {
  const slash = key.indexOf("/");
  return slash > 0 && isTangledRemoteHost(key.slice(0, slash))
    ? `${TANGLED_HOST}/${withoutOwnerMark(key.slice(slash + 1))}`
    : null;
}

function repositoryKeyFromRemote(key: string): string | null {
  return canonicalRepositoryKey(key)?.replace(/\.git$/u, "") ?? null;
}

function sameRepository(left: string, right: string): boolean {
  const key = (value: string) => {
    const path = canonicalRepositoryPath(value);
    return canonicalRepositoryKey(path) ?? path;
  };
  return key(left) === key(right);
}

/**
 * The project's repository as tangled.org names it. A remote on a knot of its own is keyed by the
 * knot's host; once placed on Tangled its identity carries the tangled.org address instead.
 */
function projectRepositoryKey(identity: {
  readonly canonicalKey: string;
  readonly webUrl?: string | undefined;
}) {
  const web = identity.webUrl === undefined ? null : URL.parse(identity.webUrl);
  return web !== null && isTangledWebHost(web.hostname)
    ? `${TANGLED_HOST}${web.pathname.replace(/\/+$/u, "")}`
    : identity.canonicalKey;
}

function parseChangeRequestUrl(url: URL) {
  if (!isTangledWebHost(url.hostname)) return null;
  const link = parseChangeRequestPath(url, CHANGE_REQUEST_PATH);
  return link === null
    ? null
    : {
        ...link,
        repositoryUrl: `https://${TANGLED_HOST}/${CHANGE_REQUEST_PATH.exec(url.pathname)![1]!}`,
      };
}

/**
 * A tangled.org pull request URL as written: `owner` and `name` keep their case, since the API
 * looks repositories up by their exact name.
 */
export function parsePullRequestUrl(
  value: string,
): { readonly owner: string; readonly name: string; readonly number: number } | null {
  const url = URL.parse(value.trim());
  if (url === null || parseChangeRequestUrl(url) === null) return null;
  const [, repository = "", number] = CHANGE_REQUEST_PATH.exec(url.pathname) ?? [];
  const [owner, name] = repository.split("/");
  return owner && name ? { owner, name, number: Number(number) } : null;
}

export const pullRequestUrl = (repository: string, number: number) =>
  `https://${TANGLED_HOST}/${withoutOwnerMark(repository)}/pulls/${number}`;

const text = (annotations: Schema.Annotations.Key<string>) =>
  TrimmedString.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey(annotations),
  );

const secret = (annotations: Schema.Annotations.Key<SettingsSecretValue>) =>
  SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      ...annotations,
      providerSettingsForm: { ...annotations.providerSettingsForm, control: "password" },
    }),
  );

export const settings = makeProviderSettingsSchema(
  {
    handle: text({
      title: "Handle",
      description: "Your atproto handle, e.g. alice.tngl.sh.",
      providerSettingsForm: { placeholder: "alice.tngl.sh" },
    }),
    appPassword: secret({
      title: "App password",
      description:
        "An app password from your account's server. Used to open, comment on, merge and close pull requests.",
    }),
  },
  { order: ["handle", "appPassword"] },
);
export type TangledSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "Tangled",
  pickerLabel: "Tangled",
  icon: null,
  searchKeywords: ["atproto", "knot", "tngl"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "owner/repo",
  publicHost: TANGLED_HOST,
  publishDescription: TANGLED_HOST,
  publishHost: () => TANGLED_HOST,
  newRepositoryOwner: () => null,
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ repository, number }) =>
    Number.isSafeInteger(number) && number > 0 ? pullRequestUrl(repository, number) : null,
  parseChangeRequestUrl,
  commitUrl: (input) =>
    buildCommitUrl(
      {
        ...input,
        webUrl: input.webUrl ?? `https://${TANGLED_HOST}/${withoutOwnerMark(input.repository)}`,
      },
      "commit",
    ),
  parseCommitUrl: (url) => {
    const link = isTangledWebHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null;
    return link === null ? null : { ...link, repository: withoutOwnerMark(link.repository) };
  },
  repositoryUrlFromPage: (url) => {
    if (!isTangledWebHost(url.hostname)) return null;
    const page = new URL(url);
    page.pathname = page.pathname.replace(/^\/%40/iu, "/@");
    return repositoryUrlFromPagePath(page, REPOSITORY_PAGE_PATH);
  },
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(["merge", "close", "reopen"] as const),
  checkoutCommand: () => null,
  authorProfileUrl: ({ login }) =>
    login.trim() === "" ? null : `https://${TANGLED_HOST}/${encodeURIComponent(login)}`,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (reference) => parsePullRequestUrl(reference) !== null,
  checkoutChangeRequestHost: () => null,
  repositoryKeyFromRemote,
  canonicalRepositoryKey,
  recognizeRemote: ({ hostname }) =>
    isTangledRemoteHost(hostname)
      ? { kind: KIND, name: "Tangled", baseUrl: `https://${TANGLED_HOST}` }
      : null,
  // Pull requests live on tangled.org, whichever knot holds the git.
  changeRequestHost: () => TANGLED_HOST,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestOnProjectHost(TANGLED_HOST, identity, link) &&
    sameRepository(projectRepositoryKey(identity), `${link.host}/${link.repository}`),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(TANGLED_HOST, identity, link),
  settings,
});

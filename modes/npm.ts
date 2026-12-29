import {env} from "node:process";
import {parse, satisfies, valid, validRange} from "../utils/semver.ts";
import rc from "../utils/rc.ts";
import {getOrSet, tryOrNull} from "../utils/utils.ts";
import {type PnpmAuth, nativeNpmRegistryConfig, parsePnpmAuth, pnpmGlobalConfig} from "../utils/workspace.ts";
import {
  type Config, type CheckResult, type Dep, type Deps, type ModeContext, type PackageInfo, type PackageRepository,
  normalizeUrl, getFetchOpts, fieldSep, fetchForgeEtag, selectTag, fetchWithEtag, fetchImmutable, dedupe,
  coerceToVersion, hashRe, fetchForgeTags, throwFetchError, fetchWithRetry, defaultApiUrls, parseCommitDate,
  passesCooldown, reduceJson, stripv,
} from "./shared.ts";
import {fetchActionTagDate} from "./actions.ts";

type AuthAndRegistry = {auth: {token: string, type: string} | undefined, registry: string};

const npmVersionRe = /[0-9]+(\.[0-9]+)?(\.[0-9]+)?/g;

export const selectorTypes: Set<string> = new Set<string>(["resolutions", "overrides", "pnpm-workspace.overrides"]);

export function resolutionsBasePackage(name: string): string {
  const target = name.replace(/^.*?[^ |@]>/, "").trim();
  return /(?:^|\/)((?:@[^/]+\/)?[^/@:]+)(?:[@:][^/]*)?$/.exec(target)?.[1] ?? (target || name);
}

const defaultRegistry = defaultApiUrls.registry;
const npmrcCache = new Map<string, Record<string, any>>();
const pnpmAuthCache = new Map<string, PnpmAuth>();

const replaceEnvVar = (value: string): string =>
  value.replace(/^\$\{?([^}]*)\}?$|\$\{([^}]*)\}/g, (_match, envVar, bracedEnvVar) => env[envVar || bracedEnvVar] || "");

function registryAuthKeys(registryUrl: string): string[] {
  const parsed = new URL(registryUrl.startsWith("//") ? `http:${registryUrl}` : registryUrl);
  const keys: string[] = [];
  let pathname: string | undefined;
  while (pathname !== "/" && parsed.pathname !== pathname) {
    pathname = parsed.pathname || "/";
    keys.push(`//${parsed.host}${pathname.replace(/\/$/, "")}`);
    parsed.pathname = new URL("..", new URL(pathname.endsWith("/") ? pathname : `${pathname}/`, "http://x")).pathname;
  }
  return keys;
}

function getRegistryAuthToken(registryUrl: string, config: Record<string, any>, scope: string): AuthAndRegistry["auth"] {
  const keys = registryAuthKeys(registryUrl);
  const get = (regUrl: string, key: string) => config[`${regUrl}:${key}`] || config[`${regUrl}/:${key}`];
  const scopedToken = scope && keys.map(regUrl => get(regUrl, `${scope}:_authToken`)).find(Boolean);
  if (scopedToken) return {token: replaceEnvVar(scopedToken), type: "Bearer"};
  for (const regUrl of keys) {
    const bearerToken = get(regUrl, "_authToken");
    if (bearerToken) return {token: replaceEnvVar(bearerToken), type: "Bearer"};
    const username = get(regUrl, "username");
    const password = get(regUrl, "_password");
    if (username && password) {
      const pass = Buffer.from(replaceEnvVar(password), "base64").toString("utf8");
      return {token: Buffer.from(`${replaceEnvVar(username)}:${pass}`).toString("base64"), type: "Basic"};
    }
    const legacyToken = get(regUrl, "_auth");
    if (legacyToken) return {token: replaceEnvVar(legacyToken), type: "Basic"};
  }
  if (registryUrl === defaultRegistry && config._auth) return {token: replaceEnvVar(config._auth), type: "Basic"};
  return undefined;
}

function resolveNpmRegistry(name: string, config: Config, dir: string | undefined): AuthAndRegistry {
  const npmrcConfig = getOrSet(npmrcCache, dir ?? "", () => rc("npm", {registry: defaultRegistry}, dir));
  const rawEnvAuth = env.pnpm_config__auth || env.PNPM_CONFIG__AUTH || undefined;
  const envAuth = getOrSet(pnpmAuthCache, rawEnvAuth ?? "", () => parsePnpmAuth(rawEnvAuth, "pnpm_config__auth"));
  const global = pnpmGlobalConfig();
  const workspace = dir ? nativeNpmRegistryConfig(dir) : {registries: {}};
  const scope = name.startsWith("@") ? name.split("/")[0] : "";
  const registry = normalizeUrl(replaceEnvVar( // pnpm's order: CLI > pnpm_config__auth > workspace yaml > global yaml > global _auth > .npmrc
    (scope && (envAuth.registries[scope] || workspace.registries[scope] || global.registries[scope] ||
      global.auth.registries[scope] || npmrcConfig[`${scope}:registry`])) ||
    config.registry || envAuth.registries.default || workspace.registries.default || workspace.registry ||
    global.registries.default || global.registry || global.auth.registries.default || npmrcConfig.registry || defaultRegistry));
  return {auth: getRegistryAuthToken(registry, {...npmrcConfig, ...global.auth.tokens, ...envAuth.tokens}, scope), registry};
}

const npmPackageUrl = (registry: string, name: string): string => `${registry}/${name.replace(/\//g, "%2f")}`;

const npmDataByCtx = new WeakMap<ModeContext, Map<string, Promise<Record<string, any>>>>();
const npmVersionInfoByCtx = new WeakMap<ModeContext, Map<string, Promise<NpmVersionInfo>>>();
const npmFullDataByCtx = new WeakMap<ModeContext, Map<string, Promise<Record<string, any> | null>>>();
const jsrDataByCtx = new WeakMap<ModeContext, Map<string, Promise<Record<string, any>>>>();

const docCacheKey = (url: string, needsDates: boolean) => `${url}${fieldSep}v2${needsDates ? "-dates" : ""}`;

function reduceNpmDoc(data: Record<string, any>): Record<string, any> {
  const versions: Record<string, {deprecated?: true}> = Object.create(null);
  for (const version of Object.keys(data.versions ?? {})) versions[version] = data.versions[version]?.deprecated ? {deprecated: true} : {};
  return {name: data.name, "dist-tags": data["dist-tags"], versions, time: data.time, error: data.error};
}

export async function fetchNpmInfo(name: string, type: string, config: Config, args: Record<string, any>, ctx: ModeContext, dir?: string, version = ""): Promise<PackageInfo> {
  const packageName = selectorTypes.has(type) ? resolutionsBasePackage(name) :
    ["packageManager", "engines", "volta"].includes(type) && name === "yarn" && (parse(coerceToVersion(version))?.major ?? 0) > 1 ? "@yarnpkg/cli" : name;
  const {auth, registry} = resolveNpmRegistry(packageName, config, dir);
  const url = npmPackageUrl(registry, packageName);

  const cacheKey = docCacheKey(url, Boolean(args.needsDates));
  const data = await dedupe(npmDataByCtx, ctx, cacheKey, async () => {
    const opts = getFetchOpts(auth?.type, auth?.token);
    if (!args.needsDates) opts.headers = {...(opts.headers as Record<string, string>), "accept": "application/vnd.npm.install-v1+json"};
    const result = await fetchWithEtag(url, ctx, opts, reduceJson(reduceNpmDoc), cacheKey);
    if (!("body" in result)) throwFetchError(result.res, url, name, registry);
    return JSON.parse(result.body);
  });
  return [data, registry];
}

type NpmVersionInfo = {repository?: PackageRepository, homepage?: string, date?: string, integrity?: string};

export async function fetchNpmVersionInfo(name: string, version: string, config: Config, args: Record<string, any>, ctx: ModeContext, dir?: string): Promise<NpmVersionInfo> {
  const {auth, registry} = resolveNpmRegistry(name, config, dir);
  const fullUrl = npmPackageUrl(registry, name);
  const url = `${fullUrl}/${version}`;

  return dedupe(npmVersionInfoByCtx, ctx, url, async () => {
    try {
      const fetchOpts = getFetchOpts(auth?.type, auth?.token);
      const result = await fetchImmutable(url, ctx, fetchOpts, reduceJson(data => ({
        repository: data.repository,
        homepage: data.homepage,
        dist: {integrity: data.dist?.integrity},
        _npmOperationalInternal: data._npmOperationalInternal?.tmp ? {tmp: data._npmOperationalInternal.tmp} : undefined,
      })), `${url}#integrity`);
      if (!("body" in result)) return {};
      const data = JSON.parse(result.body);
      const match = /(\d{13})/.exec(data?._npmOperationalInternal?.tmp ?? "");
      let date = match ? new Date(Number(match[1])).toISOString() : "";
      if (!date && args.needsDates) {
        const time = (await npmDataByCtx.get(ctx)?.get(docCacheKey(fullUrl, true)))?.time;
        if (time && Object.hasOwn(time, version)) date = time[version] || "";
      }
      if (!date) {
        const fullData = await tryOrNull(dedupe(npmFullDataByCtx, ctx, fullUrl, async () => {
          const res = await fetchWithRetry(ctx, fullUrl, fetchOpts);
          return res.ok ? await res.json() : null;
        }));
        const time = fullData?.time;
        date = time && Object.hasOwn(time, version) ? time[version] || "" : "";
      }
      return {repository: data.repository, homepage: data.homepage, date, integrity: data.dist?.integrity};
    } catch {
      return {};
    }
  });
}

export const isJsr = (value: string): boolean => value.startsWith("npm:@jsr/") || value.startsWith("jsr:");
export const isLocalDep = (value: string): boolean => value.startsWith("link:") || value.startsWith("file:");
export const isCatalogRef = (value: string): boolean => value.startsWith("catalog:");

const npmAliasRe = /^npm:((?:@[^/@]+\/)?[^@/][^@]*)@(.+)$/;

export function parseNpmAlias(value: string): {name: string, range: string} | null {
  const match = npmAliasRe.exec(value.trim());
  return match && validRange(match[2]) ? {name: match[1], range: match[2]} : null;
}

const jsrRefRe = /^(?:npm:@jsr\/([^_]+)__([^@]+)|jsr:@([^/]+)\/([^@]+))@(.+)$/;
const jsrScopedNameRe = /^@([^/]+)\/(.+)$/;

export function parseJsrDependency(value: string, packageName?: string): {scope: string | null, name: string | null, version: string} {
  const ref = jsrRefRe.exec(value);
  if (ref) return {scope: ref[1] || ref[3], name: ref[2] || ref[4], version: ref[5]};
  if (value.startsWith("jsr:") && !value.startsWith("jsr:@")) {
    const match = jsrScopedNameRe.exec(packageName ?? "");
    if (match) return {scope: match[1], name: match[2], version: value.substring(4)};
  }
  return {scope: null, name: null, version: ""};
}

export function npmTargetName(name: string, value: string): string {
  if (!isJsr(value)) return parseNpmAlias(value)?.name ?? name;
  const {scope, name: jsrName} = parseJsrDependency(value, name);
  return scope ? `@${scope}/${jsrName}` : name;
}

export async function fetchJsrInfo(packageName: string, ctx: ModeContext): Promise<PackageInfo> {
  if (!jsrScopedNameRe.test(packageName)) throw new Error(`Invalid JSR package name: ${packageName}`);
  const url = `${ctx.jsrApiUrl}/${packageName}/meta.json`;

  const data = await dedupe(jsrDataByCtx, ctx, url, async () => {
    const result = await fetchWithEtag(url, ctx, {headers: {"accept-encoding": "gzip, deflate, br"}}, reduceJson(data => ({
      latest: data.latest,
      versions: Object.fromEntries(Object.entries((data.versions ?? {}) as Record<string, any>)
        .map(([version, meta]) => [version, {createdAt: meta?.createdAt, yanked: meta?.yanked}])),
    })), `${url}#yanked`);
    if (!("body" in result)) throwFetchError(result.res, url, packageName, "JSR");

    const responseData = JSON.parse(result.body);
    const versionEntries = Object.entries((responseData.versions ?? {}) as Record<string, any>).filter(([_version, meta]) => !meta.yanked);
    return {
      name: packageName, "dist-tags": {latest: responseData.latest},
      versions: Object.fromEntries(versionEntries.map(([version, metadata]) => [version, {version, time: metadata.createdAt}])),
      time: Object.fromEntries(versionEntries.map(([version, metadata]) => [version, metadata.createdAt])),
    };
  });
  return [data, ctx.jsrApiUrl];
}

export function updatePackageJson(pkgStr: string, deps: Deps): string {
  try { JSON.parse(pkgStr); } catch { return pkgStr; }
  const spans = new Map<string, {start: number, end: number, value: string}>();
  let position = 0;
  const whitespace = () => { while (/\s/.test(pkgStr[position] ?? "")) position++; };
  const string = () => {
    const start = position++;
    while (position < pkgStr.length) {
      if (pkgStr[position] === "\\") position += 2;
      else if (pkgStr[position++] === '"') break;
    }
    return {start, end: position, value: JSON.parse(pkgStr.slice(start, position)) as string};
  };
  const value = (path: Array<string | number>) => {
    whitespace();
    if (pkgStr[position] === '"') {
      spans.set(JSON.stringify(path), string());
    } else if (pkgStr[position] === "{" || pkgStr[position] === "[") {
      const close = pkgStr[position++] === "{" ? "}" : "]";
      whitespace();
      for (let index = 0; pkgStr[position] !== close && position < pkgStr.length; index++) {
        let key: string | number = index;
        if (close === "}") {
          key = string().value;
          whitespace();
          if (pkgStr[position++] !== ":") return;
        }
        value([...path, key]);
        whitespace();
        if (pkgStr[position] === ",") { position++; whitespace(); } else break;
      }
      if (pkgStr[position] === close) position++;
    } else {
      while (position < pkgStr.length && !/[,}\]]/.test(pkgStr[position])) position++;
    }
  };
  value([]);
  const edits: Array<{start: number, end: number, value: string}> = [];
  for (const [key, dep] of Object.entries(deps)) {
    const [depType, name, identity] = key.split(fieldSep);
    const direct = spans.get(identity || JSON.stringify([depType, name]));
    const span = direct ?? spans.get(JSON.stringify([depType]));
    const prefix = direct ? "" : `${name}@`;
    if (span?.value === `${prefix}${dep.oldOrig || dep.old}`) edits.push({...span, value: JSON.stringify(`${prefix}${dep.new}`)});
  }
  for (const edit of edits.sort((left, right) => right.start - left.start)) pkgStr = `${pkgStr.slice(0, edit.start)}${edit.value}${pkgStr.slice(edit.end)}`;
  return pkgStr;
}

const operators = String.raw`[<>]=?|~>|[\^~=]`;
const comparatorRe = new RegExp(String.raw`^(${operators})?(\s*)(v?)((?:\d+|[xX*])(?:\.(?:\d+|[xX*]))*)(-[0-9A-Za-z.-]+)?$`);
const operatorRe = new RegExp(`^(?:${operators})$`);
const xPartRe = /^[xX*]$/;
const buildMetaRe = /\+[0-9A-Za-z.-]+/g;
const complexRangeRe = /\|\||[\dxX*]\s+\S/;

function comparators(range: string): Array<string> {
  const out: Array<string> = [];
  for (const token of range.trim().replaceAll("||", " || ").split(/\s+/)) {
    if (out.length && operatorRe.test(out[out.length - 1])) out[out.length - 1] += ` ${token}`;
    else out.push(token);
  }
  return out;
}

function replaceComparator(comparator: string, newVersion: string): string {
  const match = comparatorRe.exec(comparator);
  if (!match) return comparator;
  const [_full, operator = "", space, vPrefix, digits, pre = ""] = match;
  const parts = digits.split(".");

  if (operator === "<" && parts.length <= 3 && !/[xX*]/.test(digits)) {
    const {major, minor, patch} = parse(newVersion)!;
    const bound = parts.length === 1 ? `${major + 1}` :
      parts.length === 2 ? `${major}.${minor + 1}` :
        !pre && digits.endsWith(".0.0") ? `${major + 1}.0.0` :
          !pre && digits.endsWith(".0") ? `${major}.${minor + 1}.0` :
            `${major}.${minor}.${patch + 1}`;
    return `${operator}${space}${bound}`;
  }
  if (operator === ">" || operator === "<") return comparator;

  if (newVersion.includes("-")) return `${operator}${space}${vPrefix}${newVersion}`;
  const newParts = newVersion.split(".");
  return `${operator}${space}${vPrefix}${parts.map((part, i) => xPartRe.test(part) ? part : newParts[i] ?? "0").join(".")}`;
}

function widenRange(range: string, newVersion: string): string {
  if (satisfies(newVersion, range)) return range;
  const parts = comparators(range);
  const last = parts[parts.length - 1];
  if (!last.startsWith("<") && parts[parts.length - 2] !== "-") {
    const branch = replaceComparator(last, newVersion);
    if (parts.length > 1 && last.startsWith(">") || branch === last) return range;
    return `${range} || ${branch}`;
  }
  parts[parts.length - 1] = replaceComparator(last, newVersion);
  return parts.join(" ");
}

export function updateVersionRange(oldRange: string, newVersion: string, oldOrig: string | undefined, depType?: string): string {
  const authored = (oldOrig || oldRange).replace(buildMetaRe, "");
  const updated = depType === "peerDependencies" || complexRangeRe.test(authored) ?
    widenRange(authored, newVersion) : replaceComparator(authored, newVersion);
  return satisfies(newVersion, updated) ? updated : authored;
}

export function normalizeRange(range: string): string {
  if (/[xX*]/.test(range)) return range;
  const versionMatches = range.match(npmVersionRe);
  if (versionMatches?.length !== 1) return range;
  return range.replace(npmVersionRe, () => coerceToVersion(versionMatches[0]));
}

export async function getLatestCommit(user: string, repo: string, ctx: ModeContext): Promise<{hash: string, commit: Record<string, any>}> {
  const url = `${ctx.forgeApiUrl}/repos/${user}/${repo}/commits`;
  const body = await fetchForgeEtag(url, ctx, "commits", async res => {
    const [latest] = JSON.parse(await res.text());
    return JSON.stringify(latest ? [{sha: latest.sha, commit: {committer: latest.commit?.committer, author: latest.commit?.author}}] : []);
  });
  const [latest] = body ? JSON.parse(body) : [];
  return latest ? {hash: latest.sha, commit: latest.commit} : {hash: "", commit: {}};
}

function parseGitHubSpec(value: string): {user: string, repo: string, ref: string, selector: string | null} | null {
  const hash = value.lastIndexOf("#");
  if (hash === value.length - 1) return null;
  let source = value.slice(0, hash === -1 ? value.length : hash).replace(/^git\+/i, "");
  let fragment = hash === -1 ? "" : value.slice(hash + 1);
  const prefixed = /^(?:github:|git@github\.com:|(?:https?|git|ssh):\/\/(?:[^/@]+@)?github\.com[/:])(.+)$/i.exec(source);
  if (prefixed) source = prefixed[1];
  else if (source.includes(":")) return null;
  if (!fragment) {
    const match = /^([^/]+\/[^/]+)\/(?:.*\/)?([0-9a-f]+|v?[0-9]+\.[0-9]+\.[0-9]+)$/i.exec(source);
    if (!match) return null;
    source = match[1];
    fragment = match[2];
  }
  source = source.replace(/\.git$/i, "");
  const parts = source.split("/");
  if (parts.length !== 2 || !/^[a-z\d](?:-?[a-z\d]){0,38}$/i.test(parts[0]) || !/^[a-z\d._-]{1,100}$/i.test(parts[1])) return null;
  const selector = fragment.startsWith("semver:") && validRange(fragment.slice(7)) ? fragment.slice(7) : null;
  if (!selector && !hashRe.test(fragment) && !valid(fragment)) return null;
  return {user: parts[0], repo: parts[1], ref: selector ?? fragment, selector};
}

export async function checkUrlDep(
  key: string, dep: Dep, ctx: ModeContext, {cooldownDays, now}: {cooldownDays?: number, now?: number} = {},
): Promise<CheckResult | null> {
  const parsed = parseGitHubSpec(dep.old);
  if (!parsed) return null;
  const {user, repo, ref: oldRef, selector} = parsed;
  const replaceRef = (ref: string) => {
    const index = dep.old.lastIndexOf(oldRef);
    return `${dep.old.slice(0, index)}${ref}${dep.old.slice(index + oldRef.length)}`;
  };
  if (hashRe.test(oldRef)) {
    const {hash, commit} = await getLatestCommit(user, repo, ctx);
    const newRef = hash.substring(0, oldRef.length);
    if (!hash || oldRef.toLowerCase() === newRef.toLowerCase()) return null;
    return {key, newRange: replaceRef(newRef), user, repo, oldRef, newRef, newDate: parseCommitDate(commit)};
  }
  const entries = await fetchForgeTags(ctx.forgeApiUrl, user, repo, ctx, [oldRef]);
  const tags = new Map(entries.map(entry => [entry.name, entry.commitSha]));
  for (let attempt = 0; attempt < 10; attempt++) { // bounded, each held tag costs a commit-date fetch
    const newTag = selectTag(tags.keys().toArray(), selector ? coerceToVersion(selector) : oldRef);
    if (!newTag) return null;
    const newRef = selector ? updateVersionRange(selector, stripv(newTag), selector) : newTag;
    if (newRef === oldRef) return null;
    const commitSha = tags.get(newTag);
    const date = commitSha ? fetchActionTagDate(ctx.forgeApiUrl, user, repo, commitSha, ctx) : Promise.resolve("");
    const newDate = cooldownDays ? await date : await tryOrNull(date) ?? undefined;
    if (newDate === undefined && cooldownDays) throw new Error(`Unable to fetch the commit date for ${user}/${repo}@${newTag}`);
    if (passesCooldown(newDate, cooldownDays, now)) return {key, newRange: replaceRef(newRef), user, repo, oldRef, newRef, newDate};
    tags.delete(newTag);
  }
  return null;
}

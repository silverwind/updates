import {Buffer} from "node:buffer";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {env} from "node:process";
import {
  coerceToVersion, fetchActionTags, fetchForge, fetchForgeEtag, fetchImmutable, fetchTimeout, fetchWithEtag,
  fetchWithRetry,
  findNewVersion, findVersion, ForgeError, formatVersionPrecision, getFetchOpts, getForgeTokens, getInfoUrl,
  getLimiter, getSubDir, hashRe, isVersionPrerelease, normalizeUrl, packageVersion, parseExtraheaders,
  pypiReleaseDate, redactUrlCredentials, resolvePackageJsonUrl, selectTag, stripv, throwFetchError,
  type ModeContext,
} from "./shared.ts";
import {esc} from "../utils/utils.ts";
import {pep440Versioning} from "../utils/semver.ts";
import {flushCacheWrites} from "../utils/fetchCache.ts";
import {storeToken} from "../utils/tokens.ts";
import {rejection, sequential, setEnv, withEnv} from "../utils/testing.ts";

const configHome = mkdtempSync(join(tmpdir(), "updates-tokens-"));
const savedConfigHome = env.XDG_CONFIG_HOME;
beforeAll(() => { env.XDG_CONFIG_HOME = configHome; });
afterAll(() => {
  setEnv({XDG_CONFIG_HOME: savedConfigHome});
  rmSync(configHome, {recursive: true});
});

const npmOpts = {mode: "npm", useGreatest: false, usePre: false, useRel: false, semvers: new Set(["patch", "minor", "major"])};

const tsAbbrev = {name: "typescript", "dist-tags": {latest: "6.0.2"}, versions: {"5.9.2": {}, "5.9.3": {}, "6.0.0": {}, "6.0.1": {}, "6.0.2": {}}};
const cropper = {name: "cropperjs", "dist-tags": {latest: "2.0.1"}, versions: {"1.6.2": {}, "2.0.0": {}, "2.0.1": {}}};

test.each([
  ["pin downgrade with abbreviated metadata (no time field)", tsAbbrev, {range: "6.0.2", pinnedRange: "^5.9.3"}, "5.9.3"],
  ["pin selects greatest within range when no time data",
    {name: "typescript", "dist-tags": {latest: "6.0.2"}, versions: {"5.9.2": {}, "5.9.3": {}, "5.9.4": {}, "5.9.5": {}, "6.0.2": {}}},
    {range: "6.0.2", pinnedRange: "^5.9.3"}, "5.9.5"],
  ["pin with no downgrade returns null without allow-downgrade",
    {name: "react", "dist-tags": {latest: "19.0.0"}, versions: {"18.2.0": {}, "18.3.0": {}, "18.3.1": {}, "19.0.0": {}}},
    {range: "18.2.0", pinnedRange: "^18.0.0"}, "18.3.1"],
  ["renovate-derived pin rolls back without the marker", cropper, {range: "^2.0.0", pinnedRange: "^1"}, "1.6.2"],
  ["renovate-derived pin filters but never downgrades", cropper, {range: "^2.0.0", pinnedRange: "^1", pinNoDowngrade: true}, null],
])("%s", (_name, data, opts, expected) => {
  expect(findNewVersion(data, {...npmOpts, ...opts})).toBe(expected);
});

test("shared value helpers", () => {
  expect(["v1.0.0", "1.0.0"].map(stripv)).toEqual(["1.0.0", "1.0.0"]);
  expect(["foo.bar", "a[b]", "no-special", "plain", "a+b*c?", "(x)|{y}^$"].every(str => new RegExp(`^${esc(str)}$`).test(str))).toBe(true);
  expect(new RegExp(`^${esc("a.b")}$`).test("axb")).toBe(false);
  expect(["https://example.com/", "https://example.com"].map(normalizeUrl)).toEqual(["https://example.com", "https://example.com"]);
  const headers = {"user-agent": `updates/${packageVersion}`, "accept-encoding": "gzip, deflate, br"};
  expect([getFetchOpts(), getFetchOpts("Bearer", "mytoken123")])
    .toStrictEqual([{headers}, {headers: {...headers, Authorization: "Bearer mytoken123"}}]);
  expect(["1.0.0-beta.1", "1.0.0", "invalid", "2.0.0b1"].map(version => isVersionPrerelease(version))).toEqual([true, false, false, false]);
  expect(["2.0.0b1", "1.1.0.dev1", "2026.3.post1"].map(version => isVersionPrerelease(version, pep440Versioning)))
    .toEqual([true, true, false]);
  expect(["^1.2.3", "5", ""].map(coerceToVersion)).toEqual(["1.2.3", "5.0.0", ""]);
});

test.each([
  [["v1.0.0", "v1.1.0", "v2.0.0"], "v1.0.0", "v2.0.0"],
  [["v10.0.0", "v9.0.0", "v2.0.0", "v1.0.0"], "v1.0.0", "v10.0.0"],
  [["v1.0.0", "v10.0.0", "v9.0.0", "v2.0.0"], "v1.0.0", "v10.0.0"],
  [["v1.0.0"], "v1.0.0", null],
  [["v1.0.0"], "not-semver", null],
  [["v2.0.0+a", "v2.0.0+b"], "v1.0.0", "v2.0.0+a"],
])("selectTag %s over %s picks the highest, first among equal precedence", (tags, oldRef, expected) => {
  expect(selectTag(tags, oldRef)).toBe(expected);
});

test.each([
  ["git+https://github.com/user/repo.git", "https://github.com/user/repo"],
  ["git+ssh://git@github.com/user/repo.git", "https://github.com/user/repo"],
  ["https://github.com/user/repo.git", "https://github.com/user/repo"],
  ["https://github.com/user/repo", "https://github.com/user/repo"],
  ["g:u/r", "https://g.com/u/r"],
  ["gitlab:user/repo", "https://gitlab.com/user/repo"],
  ["u/r", "https://github.com/u/r"],
  ["user/repo", "https://github.com/user/repo"],
])("resolvePackageJsonUrl %s", (input, expected) => {
  expect(resolvePackageJsonUrl(input)).toBe(expected);
});

test("hashRe recognizes plausible GitHub commit hashes", () => {
  expect(["deadbee", "deadbeef", "a".repeat(40)].every(value => hashRe.test(value))).toBe(true);
  expect(["abc123", "2024010", "a".repeat(41), "b".repeat(64)].some(value => hashRe.test(value))).toBe(false);
});

test("redactUrlCredentials omits URL userinfo only", () => {
  for (const password of ["secret", "first@second"]) {
    expect(redactUrlCredentials(`Failed to fetch https://user:${password}@registry.test/pkg`))
      .toBe("Failed to fetch https://registry.test/pkg");
  }
  expect(redactUrlCredentials("https://registry.test/team@feed?user=first@second#third@fourth"))
    .toBe("https://registry.test/team@feed?user=first@second#third@fourth");
});

test("throwFetchError names the status, or the package when there is none", () => {
  const res = {status: 404, statusText: "Not Found"} as Response;
  expect(() => throwFetchError(res, "https://example.com", "pkg", "npm")).toThrow("Received 404 Not Found from https://example.com");
  expect(() => throwFetchError(undefined, "https://example.com", "pkg", "npm")).toThrow("Unable to fetch pkg from npm");
});

test.each([
  ["2.0.0", "1", undefined, "2"],
  ["2.1.0", "1.0", undefined, "2.1"],
  ["2.1.3", "1.0.0", undefined, "2.1.3"],
  ["2.0.0", "v1", undefined, "v2"],
  ["2.0.0", "1", "-alpine", "2-alpine"],
])("formatVersionPrecision %s at the precision of %s", (newVersion, oldVersion, suffix, expected) => {
  expect(formatVersionPrecision(newVersion, oldVersion, suffix)).toBe(expected);
});

test.each([
  ["https://bitbucket.org/user/repo", "src/HEAD"],
  ["https://github.com/user/repo", "tree/HEAD"],
])("getSubDir %s", (url, expected) => {
  expect(getSubDir(url)).toBe(expected);
});

const findVersionOpts = {range: "1.0.0", semvers: new Set(["major", "minor", "patch"]), useGreatest: false, usePre: false, useRel: false};

test.each([
  ["a pre to a higher release", "1.0.0-alpha", ["2.0.0"], {}, "2.0.0"],
  ["a pre to a lower release", "2.0.0-alpha", ["1.0.0"], {}, null],
  ["a pre to a lower release with allowDowngrade", "2.0.0-alpha", ["1.0.0"], {allowDowngrade: true}, "1.0.0"],
  ["a release to a lower release", "2.0.0", ["1.0.0"], {}, null],
  ["a release to a lower release with allowDowngrade but no tag", "2.0.0", ["1.0.0"], {allowDowngrade: true}, null],
  ["a release onto a lower tag with allowDowngrade", "2.0.0", ["1.0.0", "1.5.0"], {allowDowngrade: true, latest: "1.0.0"}, "1.0.0"],
  ["a release to itself", "1.0.0", ["1.0.0"], {allowDowngrade: true}, null],
  ["a release to a higher release", "1.0.0", ["2.0.0"], {}, "2.0.0"],
])("findVersion steps down only with allowDowngrade: %s", (_name, range, versions, opts, expected) => {
  expect(findVersion({}, versions, {...findVersionOpts, range, ...opts})).toBe(expected);
});
const cooldownTimes = {"1.0.0": "2026-01-01T00:00:00Z", "1.1.0": "2026-04-10T00:00:00Z",
  "1.2.0": "2026-04-22T00:00:00Z", "1.3.0": "2026-04-24T00:00:00Z"};
const cooldownNow = {cooldownDays: 5, now: Date.parse("2026-04-25T00:00:00Z")};
const disagreeingDates = {"1.1.0": "2025-03-01T00:00:00Z", "1.2.0": "2025-01-01T00:00:00Z", "1.3.0": "2025-02-01T00:00:00Z"};

test.each([
  ["the highest version", ["1.0.0", "2.0.0", "1.5.0"], {}, {}, "2.0.0"],
  ["nothing outside the semver filter", ["1.0.1", "2.0.0"], {}, {semvers: new Set(["patch"])}, "1.0.1"],
  ["nothing outside pinnedRange", ["1.1.0", "2.0.0"], {}, {pinnedRange: "^1.0.0"}, "1.1.0"],
  ["no prerelease without --pre", ["1.1.0", "1.2.0-alpha"], {}, {}, "1.1.0"],
  ["the newest version past its cooldown", ["1.0.0", "1.1.0", "1.2.0", "1.3.0"], cooldownTimes, cooldownNow, "1.1.0"],
  ["nothing while every candidate is inside the cooldown", ["1.1.0", "1.2.0"],
    {"1.1.0": "2026-04-23T00:00:00Z", "1.2.0": "2026-04-24T00:00:00Z"}, cooldownNow, null],
  ["nothing dateless while a cooldown is active", ["1.1.0", "1.2.0"], {"1.1.0": "2026-01-01T00:00:00Z"}, cooldownNow, "1.1.0"],
  ["nothing at all while a cooldown is active and no date is known", ["1.1.0", "1.2.0"], {}, cooldownNow, null],
  ["dates ignored entirely once the cooldown is off", ["1.1.0", "1.2.0"], {}, {}, "1.2.0"],
  ["by version even when publish dates disagree", ["1.1.0", "1.2.0", "1.3.0"], disagreeingDates, {}, "1.3.0"],
  ["by version past a range whose publish date is oldest", ["1.1.0", "1.2.0", "1.3.0"], disagreeingDates, {range: "1.2.0"}, "1.3.0"],
])("findVersion picks %s", (_name, versions, time, opts, expected) => {
  const data = {versions: Object.fromEntries(versions.map(version => [version, {}])), time};
  expect(findVersion(data, versions, {...findVersionOpts, ...opts})).toBe(expected);
});

test("findVersion handles prerelease ordering and filtering", () => {
  const opts = {...findVersionOpts, usePre: true};
  expect(findVersion({}, ["2.0.0-rc.2", "2.0.0-rc.1"], opts)).toBe("2.0.0-rc.2");
  expect(findVersion({}, ["2.0.0-rc.1", "2.0.0-rc.2"], opts)).toBe("2.0.0-rc.2");
  expect(findVersion({}, ["1.0.0-beta.10", "1.0.0-beta.5", "1.0.0-beta.3"], {...opts, range: "1.0.0-beta.1"})).toBe("1.0.0-beta.10");
  expect(findVersion({}, ["1.0.0-beta.10", "1.0.0-beta.5"], opts)).toBe(null);
  expect(findVersion({}, ["2.0.0-rc.1", "2.0.0"], opts)).toBe("2.0.0");
  expect(findVersion({}, ["2.0.0", "2.0.0-rc.1"], opts)).toBe("2.0.0");
  expect(findVersion({}, ["1.2.3+corp.1"], {...opts, range: "1.2.2", usePre: false})).toBe("1.2.3+corp.1");
  const data = {time: {"2.0.0-rc.1": "2025-01-01T00:00:00Z", "2.0.0-rc.2": "2025-01-02T00:00:00Z"}};
  const rangeOpts = {...findVersionOpts, range: "^2.0.0-rc.1", semvers: new Set(["patch"])};
  expect(findVersion(data, ["2.0.0-rc.1", "2.0.0-rc.2"], rangeOpts)).toBe("2.0.0-rc.2");
  expect(findVersion(data, ["2.0.0-rc.1", "2.0.0-rc.2"], {...rangeOpts, cooldownDays: 3650, now: Date.parse("2025-01-03T00:00:00Z")})).toBe(null);
});

test.each([
  ["a string repository URL", {repository: "https://github.com/user/repo"}, null, "pkg", "https://github.com/user/repo"],
  ["an object repository with a directory", {repository: {type: "git", url: "https://github.com/user/repo", directory: "packages/foo"}},
    null, "pkg", "https://github.com/user/repo/tree/HEAD/packages/foo"],
  ["a homepage fallback", {homepage: "https://example.com"}, null, "pkg", "https://example.com"],
  ["the github package registry", {}, "https://npm.pkg.github.com", "@user/repo", "https://github.com/user/repo"],
  ["pypi project_urls", {info: {project_urls: {Repository: "https://github.com/user/repo"}}},
    null, "pkg", "https://github.com/user/repo"],
])("getInfoUrl reads %s", (_name, data, registry, name, expected) => {
  expect(getInfoUrl(data, registry, name)).toBe(expected);
});

const twoVersions = {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "2.0.0": {}}};
const threeVersions = {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0": {}}};
const preRcs = {name: "pkg", "dist-tags": {latest: "0.6.0-rc331"},
  versions: {"0.6.0-rc98": {}, "0.6.0-rc99": {}, "0.6.0-rc330": {}, "0.6.0-rc331": {}}};
const preLatest = (latest: string) => ({name: "pkg", "dist-tags": {latest}, versions: {"1.0.0": {}, "1.1.0": {}, [latest]: {}}});

test.each([
  ["wildcard range returns null", twoVersions, {range: "*"}, null],
  ["or-chain resolves against its newest branch", threeVersions, {range: "^1.0.0 || ^2.0.0", semvers: new Set(["minor"])}, null],
  ["compound range resolves", threeVersions, {range: ">=1.0.0 <2.0.0"}, "2.0.0"],
  ["useGreatest returns version directly", threeVersions, {range: "1.0.0", useGreatest: true}, "2.0.0"],
  ["npm latest dist-tag", threeVersions, {range: "1.0.0"}, "2.0.0"],
  ["pinnedRange excludes latestTag", threeVersions, {range: "1.0.0", pinnedRange: "^1.0.0"}, "1.1.0"],
  ["prerelease with usePre",
    {name: "pkg", "dist-tags": {latest: "1.1.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0-beta.1": {}}},
    {range: "1.0.0", usePre: true}, "2.0.0-beta.1"],
  ["pre-to-release transition",
    {name: "pkg", "dist-tags": {latest: "1.1.0"}, versions: {"1.0.0-alpha": {}, "1.1.0": {}}},
    {range: "1.0.0-alpha"}, "1.1.0"],
  ["patch from a React RC",
    {name: "react", "dist-tags": {latest: "19.0.9"}, versions: {"19.0.0-rc.1": {}, "19.0.9": {}}},
    {range: "19.0.0-rc.1", semvers: new Set(["patch"])}, "19.0.9"],
  ["latestTag blocked by semver filter",
    {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "1.0.1": {}, "2.0.0": {}}},
    {range: "1.0.0", semvers: new Set(["patch"])}, "1.0.1"],
  ["useRel with prerelease latest", preLatest("2.0.0-rc.1"), {range: "1.0.0", useRel: true}, "1.1.0"],
  ["--release turns --prerelease back to releases", {name: "pkg", "dist-tags": {latest: "1.1.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0-rc.1": {}, "2.0.0": {}}},
    {range: "1.0.0", usePre: true, useRel: true}, "1.1.0"],
  ["latestTag is prerelease, latest mode", preLatest("2.0.0-beta.1"), {range: "1.0.0"}, "1.1.0"],
  ["falls back to in-range upgrade when latest dist-tag is a lower release",
    {name: "pkg", "dist-tags": {latest: "1.9.9"}, versions: {"1.9.9": {}, "2.0.0": {}, "2.0.1": {}}},
    {range: "2.0.0"}, "2.0.1"],
  ["npm cooldown picks older eligible version",
    {name: "pkg", "dist-tags": {latest: "1.3.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "1.2.0": {}, "1.3.0": {}}, time: cooldownTimes},
    {range: "1.0.0", ...cooldownNow}, "1.1.0"],
  ["deprecated latest is skipped",
    {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0": {deprecated: true}}},
    {range: "1.0.0"}, "1.1.0"],
  ["deprecated versions stay in reach of a version that is itself deprecated",
    {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {deprecated: true}, "1.1.0": {}, "2.0.0": {deprecated: true}}},
    {range: "1.0.0"}, "2.0.0"],
  ["a deprecated latest does not promote an off-tag release",
    {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0": {deprecated: true}, "3.0.0": {}}},
    {range: "1.0.0"}, "1.1.0"],
  ["a deprecated latest is no downgrade target",
    {name: "pkg", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "1.1.0": {}, "2.0.0": {deprecated: true}, "3.0.0": {}}},
    {range: "3.0.0", allowDowngrade: true}, null],
  ["a prerelease past the latest tag is out of reach", preRcs, {range: "0.6.0-rc330"}, "0.6.0-rc331"],
  ["a prerelease train past the latest tag still moves", preRcs, {range: "0.6.0-rc98"}, "0.6.0-rc99"],
  ["--prerelease takes the one past the latest tag", preRcs, {range: "0.6.0-rc330", usePre: true}, "0.6.0-rc99"],
  ["a wholly deprecated package keeps its newest release for a range naming no published version",
    {name: "pkg", "dist-tags": {latest: "10.1.0"}, versions: {"10.0.1": {deprecated: true}, "10.1.0": {deprecated: true}}},
    {range: "^10"}, "10.1.0"],
])("findNewVersion %s", (_name, data, opts, expected) => {
  expect(findNewVersion(data, {...npmOpts, ...opts})).toBe(expected);
});

const pypiOpts = {...npmOpts, mode: "pypi"};
const pypiDoc = (latest: string, versions: Array<string>, yanked: Array<string> = []) => ({
  name: "pkg",
  info: {name: "pkg", version: latest},
  releases: Object.fromEntries(versions.map(version => [version, [{
    upload_time_iso_8601: "2025-01-01T00:00:00.000000Z",
    ...(yanked.includes(version) && {yanked: true}),
  }]])),
});

test.each([
  ["two-segment latest", pypiDoc("6.0", ["1.0", "5.4b1", "5.4.1", "6.0b1", "6.0"]), {range: "1.0"}, "6.0"],
  ["two-segment latest with greatest", pypiDoc("6.0", ["1.0", "5.4.1", "6.0"]), {range: "1.0", useGreatest: true}, "6.0"],
  ["four-segment release", pypiDoc("2.32.4.20250611", ["2.32.0.20240622", "2.32.0.20250602", "2.32.4.20250611"]),
    {range: "2.32.0.20240622"}, "2.32.4.20250611"],
  ["post release", pypiDoc("2026.3.post1", ["2026.2", "2026.3", "2026.3.post1"]), {range: "2026.2"}, "2026.3.post1"],
  ["epoch outranks the release segment", pypiDoc("1!1.0", ["1.0", "1!1.0"]), {range: "1.0"}, "1!1.0"],
  ["prerelease train stays on its own release", pypiDoc("0.0.1a19", ["0.0.1a15", "0.0.1a19"]), {range: "0.0.1a15"}, "0.0.1a19"],
  ["release-only skips a prerelease latest", pypiDoc("2.0.0b1", ["1.0.0", "2.0.0b1"]), {range: "1.0.0", useRel: true}, null],
  ["dev release is not stable", pypiDoc("1.1.0.dev1", ["1.0.0", "1.1.0.dev1"]), {range: "1.0.0"}, null],
  ["yanked release is skipped", pypiDoc("1.0.1", ["1.0.0", "1.0.1", "1.1.0"], ["1.1.0"]), {range: "1.0.0", useGreatest: true}, "1.0.1"],
  ["yanked latest is not trusted", pypiDoc("1.1.0", ["1.0.0", "1.0.1", "1.1.0"], ["1.1.0"]), {range: "1.0.0"}, "1.0.1"],
  ["missing releases returns null", {name: "pkg", info: {version: "2.0.0"}}, {range: "1.0.0"}, null],
])("findNewVersion pypi %s", (_name, data, opts, expected) => {
  expect(findNewVersion(data, {...pypiOpts, ...opts} as any)).toBe(expected);
});

test("findNewVersion filters PyPI files by yank and earliest upload, dating the cooldown by a viable file", () => {
  const data = {info: {version: "1.4.0"}, releases: {
    "1.0.0": [{upload_time_iso_8601: "2025-01-01T00:00:00Z"}],
    "1.1.0": [
      {upload_time_iso_8601: "2026-04-24T00:00:00Z", yanked: true},
      {upload_time_iso_8601: "2026-04-01T00:00:00Z"},
    ],
    "1.2.0": [{upload_time_iso_8601: "2026-04-24T00:00:00Z"}],
    "1.3.0": [{upload_time_iso_8601: "2026-04-01T00:00:00Z", yanked: true}],
    "1.4.0": [
      {upload_time_iso_8601: "2026-04-01T00:00:00Z", yanked: true},
      {upload_time_iso_8601: "2026-04-24T00:00:00Z"},
    ],
  }};
  expect(findNewVersion(data, {...pypiOpts, range: "1.0.0", cooldownDays: 5,
    now: Date.parse("2026-04-25T00:00:00Z")})).toBe("1.1.0");
  expect([data.releases["1.1.0"], data.releases["1.3.0"], data.releases["1.4.0"]].map(pypiReleaseDate))
    .toEqual(["2026-04-01T00:00:00Z", undefined, "2026-04-24T00:00:00Z"]);
});

test("findNewVersion does not follow an unstable train across a major", () => {
  const data = {name: "react", "dist-tags": {latest: "18.2.0"},
    versions: {"17.0.0-rc.0": {}, "17.0.0-rc.1": {}, "17.0.0": {}, "18.2.0": {}, "18.3.0-next-fecc288b": {}}};
  const opts = {...npmOpts, range: "17.0.0-rc.0"};
  expect(findNewVersion(data, opts)).toBe("18.2.0");
  expect(findNewVersion(data, {...opts, usePre: true})).toBe("18.3.0-next-fecc288b");
  expect(findNewVersion(data, {...opts, usePre: true, useRel: true})).toBe("18.2.0");
  expect(findNewVersion({...data, "dist-tags": {latest: "17.0.0-rc.1"}, versions: {"17.0.0-rc.0": {}, "17.0.0-rc.1": {}}}, opts)).toBe("17.0.0-rc.1");
});

test("findNewVersion tolerates a packument missing versions or naming an absent latest", () => {
  expect(findNewVersion({name: "pkg", "dist-tags": {latest: "2.0.0"}}, {...npmOpts, range: "1.0.0"})).toBe(null);
  expect(findNewVersion({name: "pkg", "dist-tags": {latest: "9.9.9"}, versions: {"1.0.0": {}, "1.1.0": {}}},
    {...npmOpts, range: "1.0.0"})).toBe("1.1.0");
});

const goOpts = {...npmOpts, mode: "go"};
const goData = {name: "github.com/foo/bar", old: "1.0.0", new: "3.0.0", Time: "2025-03-01"};
const goSameMajor = (sameMajorNew: string) => ({...goData, sameMajorNew, sameMajorTime: "2025-02-01"});
const pseudo = "0.4.2-0.20230802210424-5b0b94c5c0d3";
const oldSameBasePseudo = "0.0.0-20250101120000-111111111111";
const newSameBasePseudo = "0.0.0-20250201120000-222222222222";

test.each([
  ["a cross-major upgrade", goSameMajor("1.5.0"), {range: "1.0.0"}, "3.0.0"],
  ["the same-major fallback when major is filtered out", goSameMajor("1.5.0"),
    {range: "1.0.0", semvers: new Set(["patch", "minor"])}, "1.5.0"],
  ["a pseudo-version pin moved to its release", {...goData, old: pseudo, new: "0.4.2"}, {range: pseudo}, "0.4.2"],
  ["a newer pseudo-version candidate", {...goData, old: "0.4.2", new: "0.4.3-0.20260821120000-6c1a2b3c4d5e"},
    {range: "0.4.2", semvers: new Set(["patch"])}, "0.4.3-0.20260821120000-6c1a2b3c4d5e"],
  ["a newer same-base pseudo-version", {...goData, old: oldSameBasePseudo, new: newSameBasePseudo},
    {range: oldSameBasePseudo}, newSameBasePseudo],
  ["a patch from an hcsshim RC", {...goData, old: "0.15.0-rc.1", new: "0.15.0"},
    {range: "0.15.0-rc.1", semvers: new Set(["patch"])}, "0.15.0"],
  ["nothing when pinnedRange excludes the cross-major target", goData,
    {range: "1.0.0", semvers: new Set(["major"]), pinnedRange: "<2.0.0"}, null],
  ["nothing when pinnedRange excludes the same-major fallback", goSameMajor("1.7.0"),
    {range: "1.0.0", semvers: new Set(["patch", "minor"]), pinnedRange: "<1.5.0"}, null],
  ["the same-major fallback pinnedRange admits", goSameMajor("1.4.0"),
    {range: "1.0.0", semvers: new Set(["patch", "minor"]), pinnedRange: "<1.5.0"}, "1.4.0"],
  ["nothing for an unapproved downgrade", {...goData, new: "0.9.0"}, {range: "1.0.0"}, null],
  ["an approved downgrade", {...goData, new: "0.9.0"}, {range: "1.0.0", allowDowngrade: true}, "0.9.0"],
  ["a downgrade into the pin", {...goData, new: "0.9.0"}, {range: "1.0.0", pinnedRange: "<1"}, "0.9.0"],
  ["nothing for a pin that forbids downgrades", {...goData, new: "0.9.0"},
    {range: "1.0.0", pinnedRange: "<1", pinNoDowngrade: true}, null],
  ["the same-major fallback past its cooldown", goSameMajor("1.5.0"),
    {range: "1.0.0", cooldownDays: 7, now: Date.parse("2025-03-03")}, "1.5.0"],
])("findNewVersion go mode returns %s", (_name, data, opts, expected) => {
  expect(findNewVersion(data, {...goOpts, ...opts})).toBe(expected);
});

sequential("getForgeTokens ignores inherited host names and resolves configured tokens", {concurrent: false}, async () => {
  const forHost = (host: string) => getForgeTokens(host, "https://api.github.com");
  expect(await forHost("")).toEqual([]);
  expect(await forHost("gitea.example.com")).toEqual([]);
  for (const host of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    expect(await forHost(host)).toEqual([]);
  }
  await withEnv({UPDATES_FORGE_TOKENS: "localhost:3500:ported,Git.Example.com:bare,api.github.com:", GH_TOKEN: "env-token"}, async () => {
    expect(await forHost("localhost:3500")).toEqual(["ported"]);
    expect(await forHost("api.github.com")).toContain("env-token");
    expect(await forHost("git.example.com")).toEqual(["bare"]);
    expect(await forHost("localhost:9999")).toEqual([]);
    expect(await forHost("git.example.com:8080")).toEqual([]);
    expect(await forHost("localhost")).toEqual([]);
  });
  await withEnv({GITEA_URL: "https://gitea.example.com/", UPDATES_GITEA_API_TOKEN: "updates-gitea", GITEA_API_TOKEN: undefined,
    GITEA_AUTH_TOKEN: "gitea-auth", GITEA_TOKEN: undefined, FORGEJO_TOKEN: undefined}, async () => {
    expect(await forHost("gitea.example.com")).toEqual(["updates-gitea", "gitea-auth"]);
    expect(await forHost("git.example.com")).toEqual([]);
  });
  await storeToken("constructor", "stored-constructor");
  expect(await forHost("constructor")).toEqual(["stored-constructor"]);
});

test("parseExtraheaders reads a CI token per host", () => {
  const enc = (token: string) => Buffer.from(`x-access-token:${token}`).toString("base64");
  expect(parseExtraheaders([
    `http.https://github.com/.extraheader AUTHORIZATION: basic ${enc("gh-tok")}`,
    `http.https://gitea.example.com:8443/.extraheader AUTHORIZATION: basic ${enc("gitea-tok")}`,
    "http.https://other.example.com/.extraheader AUTHORIZATION: bearer not-basic",
  ].join("\n"))).toEqual(new Map([["github.com", "gh-tok"], ["gitea.example.com:8443", "gitea-tok"]]));
});

const modeCtx = (props: Record<string, unknown>): ModeContext => ({fetchTimeout, ...props} as unknown as ModeContext);

const noGithubTokens = Object.fromEntries(["UPDATES_GITHUB_API_TOKEN", "GITHUB_API_TOKEN", "GH_TOKEN", "GITHUB_TOKEN",
  "HOMEBREW_GITHUB_API_TOKEN"].map(name => [name, undefined]));

test("fetchForge only sends github credentials to github hosts", async () => {
  await withEnv({...noGithubTokens, GH_TOKEN: "ghp_regression_secret"}, async () => {
    const authByHost: Record<string, string | undefined> = {};
    const ctx = modeCtx({forgeApiUrl: "https://forge.regression.test",
      doFetch: (url: string, opts: RequestInit) => {
        authByHost[new URL(url).hostname] = (opts.headers as Record<string, string>)?.Authorization;
        return Promise.resolve({ok: true, status: 200, json: () => Promise.resolve([]), headers: new Headers()});
      }});

    await fetchForge("https://forge.regression.test/repos/o/r/tags", ctx);
    await fetchForge("https://attacker.example/api/v1/repos/o/r/tags", ctx);

    expect(authByHost["forge.regression.test"]).toBe("Bearer ghp_regression_secret");
    expect(authByHost["attacker.example"]).toBeUndefined();
    expect(await getForgeTokens("api.github.com", "https://api.github.com")).toContain("ghp_regression_secret");
  });
});

sequential("fetchForge tries a stored token first, drops it after a 401 with one warning, keeps a 403 quiet", {concurrent: false}, async () => {
  const warnings: string[] = [];
  const originalConsoleError = console.error;
  console.error = (message: string) => { warnings.push(message); };
  try {
    await withEnv({UPDATES_FORGE_TOKENS: undefined, ...noGithubTokens, GH_TOKEN: "env-token"}, async () => {
      await storeToken("rejected.test", "rejected-stored");
      await storeToken("forbidden.test", "forbidden-stored");
      const authorizations: Array<string | null> = [];
      const doFetch = (_url: string, opts: RequestInit) => {
        const authorization = new Headers(opts.headers).get("authorization");
        authorizations.push(authorization);
        const status = authorization === "Bearer rejected-stored" ? 401 : authorization === "Bearer forbidden-stored" ? 403 : 200;
        return Promise.resolve(new Response("", {status}));
      };
      const ctxFor = (host: string) => modeCtx({forgeApiUrl: `https://${host}`, doFetch});
      await fetchForge("https://rejected.test/repos/o/r/tags", ctxFor("rejected.test"));
      await fetchForge("https://rejected.test/repos/o/r/tags", ctxFor("rejected.test"));
      await fetchForge("https://forbidden.test/repos/o/r/tags", ctxFor("forbidden.test"));
      expect(authorizations).toEqual([
        "Bearer rejected-stored", "Bearer env-token", "Bearer env-token", "Bearer forbidden-stored", "Bearer env-token",
      ]);
      expect(warnings).toEqual(['stored token for rejected.test was rejected, run "updates --login rejected.test" to replace it']);
    });
  } finally {
    console.error = originalConsoleError;
  }
});

test("fetchForgeEtag memoizes each reduced response flavor for one run", async () => {
  let calls = 0;
  const ctx = modeCtx({noCache: true, forgeApiUrl: "https://api.github.com", doFetch: (requestUrl: string) => {
    calls++;
    if (requestUrl.includes("retry") && calls === 3) return Promise.resolve({ok: false, status: 404, headers: new Headers()});
    return Promise.resolve({ok: true, status: 200, text: () => Promise.resolve(String(calls)), headers: new Headers()});
  }});
  const url = "https://memoized-forge.test/repos/o/r/tags?page=1";

  expect(await fetchForgeEtag(url, ctx, "tags", res => res.text())).toBe("1");
  expect(await fetchForgeEtag(url, ctx, "tags", res => res.text())).toBe("1");
  expect(await fetchForgeEtag(url, ctx, "releases", res => res.text())).toBe("2");
  const retryUrl = "https://memoized-forge.test/repos/o/retry/tags?page=1";
  expect(await fetchForgeEtag(retryUrl, ctx, "tags", res => res.text())).toBeNull();
  expect(await fetchForgeEtag(retryUrl, ctx, "tags", res => res.text())).toBe("4");
  expect(calls).toBe(4);
});

sequential("fetchForge does not reuse a cached token removed from the environment", {concurrent: false}, async () => {
  const authorizations: Array<string | undefined> = [];
  const ctx = modeCtx({forgeApiUrl: "https://api.github.com", doFetch: (_url: string, opts: RequestInit) => {
    authorizations.push((opts.headers as Record<string, string>)?.Authorization);
    return Promise.resolve({ok: true, status: 200, headers: new Headers()});
  }});
  await withEnv({UPDATES_FORGE_TOKENS: "rotated-token.test:old"}, async () => {
    await fetchForge("https://rotated-token.test/repos/o/r/tags", ctx);
    env.UPDATES_FORGE_TOKENS = "rotated-token.test:new";
    await expect(fetchForge("https://rotated-token.test/repos/o/r/tags", ctx)).resolves.toMatchObject({status: 200});
    expect(authorizations).toEqual(["Bearer old", "Bearer new"]);
  });
});

const tagPage = (url: string, lastPage: number) => {
  if (new URL(url).pathname.endsWith("/releases")) {
    return {ok: true, json: () => Promise.resolve([]), headers: new Headers()};
  }
  const page = Number(new URL(url).searchParams.get("page"));
  return {
    ok: true,
    json: () => Promise.resolve([{name: `v${page}.0.0`, commit: {sha: `sha${page}`}}]),
    headers: new Headers(page === 1 ? [["link", `<https://api.github.com/repos/o/r/tags?per_page=100&page=${lastPage}>; rel="last"`]] : []),
  };
};

test("fetchActionTags single page no link header, commit or not, keeping release metadata before a failed page, drafts unstable", async () => {
  const tagsData = [{name: "v1.0.0", commit: {sha: "abc"}}, {name: "v2.0.0", commit: {sha: "def"}}, {name: "v3.0.0"}, {name: "v4.0.0"}];
  const ctx = modeCtx({doFetch: (url: string) => Promise.resolve({ok: true,
    json: () => Promise.resolve(new URL(url).pathname.endsWith("/releases") ? [
      {tag_name: "v1.0.0", prerelease: false, draft: false, published_at: "2026-10-14T00:00:00Z"},
      {tag_name: "v2.0.0", prerelease: true, draft: false},
      {tag_name: "v4.0.0", prerelease: false, draft: true},
    ] : tagsData), headers: new Headers()})});
  const result = await fetchActionTags("https://api.github.com", "actions", "checkout", ctx);
  expect(result).toEqual([
    {name: "v1.0.0", commitSha: "abc", isStable: true, releaseTimestamp: "2026-10-14T00:00:00Z"},
    {name: "v2.0.0", commitSha: "def", isStable: false},
    {name: "v3.0.0", commitSha: ""},
    {name: "v4.0.0", commitSha: "", isStable: false},
  ]);

  const partial = modeCtx({noCache: true, doFetch: (url: string) => {
    const {pathname, searchParams} = new URL(url);
    if (!pathname.endsWith("/releases")) return Promise.resolve({ok: true, json: () => Promise.resolve(tagsData), headers: new Headers()});
    if (searchParams.get("page") === "2") return Promise.resolve({ok: false, status: 422, headers: new Headers()});
    return Promise.resolve({ok: true, json: () => Promise.resolve([{tag_name: "v2.0.0", prerelease: true, draft: false}]),
      headers: new Headers({link: `<${url.replace("page=1", "page=2")}>; rel="last"`})});
  }});
  expect((await fetchActionTags("https://api.github.com", "actions", "checkout", partial))[1])
    .toEqual({name: "v2.0.0", commitSha: "def", isStable: false});

  const malformed = modeCtx({noCache: true, doFetch: (url: string) => Promise.resolve({ok: true,
    json: () => Promise.resolve(new URL(url).pathname.endsWith("/releases") ? [
      {tag_name: null, prerelease: false},
    ] : tagsData), headers: new Headers()})});
  expect((await rejection(fetchActionTags("https://api.github.com", "actions", "checkout", malformed)))?.message)
    .toMatch("Invalid Forge release entry");
});

test("fetchActionTags skips release metadata when stability is unused", async () => {
  const urls: Array<string> = [];
  const ctx = modeCtx({noCache: true, doFetch: (url: string) => {
    urls.push(url);
    return Promise.resolve({ok: true, json: () => Promise.resolve([]), headers: new Headers()});
  }});
  await fetchActionTags("https://api.github.com", "actions", "checkout", ctx, [], false);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toContain("/tags?");
});

test("fetchActionTags walks forge pagination until the authored ref turns up, and no further, failing on a missing later page", async () => {
  const lastPage = 40;
  const walk = async (refs: Array<string>) => {
    let fetched = 0;
    const ctx = modeCtx({noCache: true, doFetch: (url: string) => {
      fetched++;
      return Promise.resolve(tagPage(url, lastPage));
    }});
    return [(await fetchActionTags("https://api.github.com", "actions", "checkout", ctx, refs)).length, fetched];
  };
  expect(await walk([])).toEqual([lastPage, lastPage + 1]);
  expect(await walk(["v1.0.0"])).toEqual([1, 2]);
  expect(await walk(["sha11"])).toEqual([16, 17]);
  const gone = modeCtx({noCache: true, doFetch: (url: string) =>
    Promise.resolve(url.includes("page=2") ? {ok: false, status: 404, headers: new Headers()} : tagPage(url, lastPage))});
  expect(await rejection(fetchActionTags("https://api.github.com", "actions", "checkout", gone))).toBeInstanceOf(ForgeError);

  const urls: Array<string> = [];
  let revalidate = false;
  const apiUrl = "https://gitea-pagination.test/api/v1";
  const ctx = modeCtx({doFetch: (url: string, opts: RequestInit) => {
    urls.push(url);
    if (revalidate) {
      expect(new Headers(opts.headers).get("if-none-match")).toBe('"tags"');
      return Promise.resolve({ok: false, status: 304, headers: new Headers()});
    }
    return Promise.resolve({ok: true,
      json: () => Promise.resolve((new URL(url).searchParams.get("page") === "1" ? ["v3.0.0", "v2.0.0"] : ["v1.0.0"]).map(name => ({name, commit: {sha: "abc"}}))),
      headers: new Headers([["x-total-count", "3"], ["etag", '"tags"']])});
  }});
  expect(await fetchActionTags(apiUrl, "actions", "checkout", ctx, ["v1.0.0"])).toHaveLength(3);
  await flushCacheWrites();
  revalidate = true;
  expect(await fetchActionTags(apiUrl, "actions", "checkout", {...ctx}, ["v1.0.0"])).toHaveLength(3);
  expect(urls).toEqual([1, 2, 1, 2].map(page => `${apiUrl}/repos/actions/checkout/tags?limit=100&page=${page}`));
});

test("every request shares the run's one socket budget", async () => {
  const lastPage = 20;
  let inFlight = 0;
  let peak = 0;
  const ctx = modeCtx({noCache: true, concurrency: 3, doFetch: async (url: string) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return tagPage(url, lastPage);
  }});
  const limit = getLimiter(ctx);
  const [tags] = await Promise.all([
    fetchActionTags("https://api.github.com", "o", "r", ctx),
    ...Array.from({length: 20}, (_, idx) => fetchForge(`https://api.github.com/repos/o/r/git/commits/sha${idx}`, ctx)),
    ...Array.from({length: 20}, (_, idx) => limit(() => fetchWithRetry(ctx, `https://hub.docker.test/page${idx}`))),
  ]);
  expect(tags).toHaveLength(lastPage);
  expect(peak).toBe(3);
});

test.each([429, 503, 403])("fetchWithRetry retries returned %s responses twice", async status => {
  let calls = 0;
  const ctx = modeCtx({noCache: true, doFetch: () => {
    calls++;
    return Promise.resolve({ok: false, status, headers: new Headers(status === 403 ? [["retry-after", "0"]] : [])});
  }});
  expect((await fetchWithRetry(ctx, `https://retry-${status}.test`)).status).toBe(status);
  expect(calls).toBe(3);
});

test("fetchWithRetry gives up rather than wait out a retry-after past the fetch timeout, but retries server faults at once", async () => {
  const attempts = async (status: number, retryAfter: number) => {
    let calls = 0;
    const ctx = modeCtx({noCache: true, doFetch: () => {
      calls++;
      return Promise.resolve({ok: false, status, headers: new Headers([["retry-after", String(retryAfter)]])});
    }});
    await fetchWithRetry(ctx, "https://slow-retry.test");
    return calls;
  };
  expect(await attempts(429, 60)).toBe(1);
  expect(await attempts(503, 60)).toBe(3);
});

sequential("fetchForge classifies rate limits and server faults, fetchActionTags lets them through", {concurrent: false}, async () => {
  const reset = Math.floor(Date.parse("2026-05-01T00:00:00Z") / 1000);
  const responses: Record<string, Partial<Response>> = {
    limited: {status: 403, headers: new Headers([["x-ratelimit-remaining", "0"], ["x-ratelimit-reset", String(reset)]])},
    secondary: {status: 403, headers: new Headers(), json: () => Promise.resolve({message: "You have exceeded a secondary rate limit"})},
    retryafter: {status: 429, headers: new Headers([["retry-after", "0"]])},
    down: {status: 502, statusText: "Bad Gateway", headers: new Headers()},
    forbidden: {status: 403, headers: new Headers(), json: () => Promise.resolve({message: "Resource not accessible by integration"})},
    tokened: {status: 403, headers: new Headers([["x-ratelimit-remaining", "0"]])},
  };
  let calls = 0;
  const ctx = modeCtx({noCache: true, forgeApiUrl: "https://api.github.com", doFetch: (url: string) => {
    calls++;
    return Promise.resolve({ok: false, ...responses[new URL(url).hostname.split(".")[0]]});
  }});
  const failureOf = async (label: string): Promise<any> => {
    try {
      return await fetchForge(`https://${label}.forge.test/repos/o/r/tags`, ctx);
    } catch (err) {
      return err;
    }
  };

  const limited = await failureOf("limited");
  expect(limited).toBeInstanceOf(ForgeError);
  expect([limited.kind, limited.host, limited.status, limited.reset]).toEqual(["rateLimit", "limited.forge.test", 403, reset]);
  expect(limited.message).toContain("UPDATES_FORGE_TOKENS");
  expect(limited.message).toContain("updates --login limited.forge.test");
  expect((await failureOf("secondary")).kind).toBe("rateLimit");
  expect((await failureOf("retryafter")).kind).toBe("rateLimit");
  expect((await failureOf("down")).kind).toBe("server");
  expect(await fetchActionTags("https://forbidden.forge.test", "o", "r", ctx)).toEqual([]);
  await expect(fetchActionTags("https://limited.forge.test", "o", "r", ctx)).rejects.toThrow(ForgeError);

  await withEnv({UPDATES_FORGE_TOKENS: "tokened.forge.test:tok"}, async () => {
    calls = 0;
    const tokened = await failureOf("tokened");
    expect(tokened.kind).toBe("rateLimit");
    expect(calls).toBe(1);
    expect(tokened.message).not.toContain("UPDATES_FORGE_TOKENS");
  });
});

test("fetchActionTags reports an unreachable forge instead of an empty tag list", async () => {
  const ctx = modeCtx({noCache: true, doFetch: () => Promise.reject(new Error("network error"))});
  await expect(fetchActionTags("https://api.github.com", "actions", "checkout", ctx))
    .rejects.toMatchObject({name: "ForgeError", kind: "network"});
});

test.each([
  ["invalid JSON", {json: () => Promise.reject(new SyntaxError("bad JSON")), headers: new Headers()}],
  ["malformed pagination", {json: () => Promise.resolve([]),
    headers: new Headers([["link", "<not a url>; rel=\"last\""]])}],
])("fetchActionTags reports %s", async (_name, response) => {
  const ctx = modeCtx({noCache: true, doFetch: () => Promise.resolve({ok: true, ...response})});
  await expect(fetchActionTags("https://api.github.com", "actions", "checkout", ctx)).rejects.toThrow();
});

const ifNoneMatch = (opts: RequestInit) => (opts.headers as Record<string, string> | undefined)?.["if-none-match"];

test("fetchWithEtag returns body on 200, then sends If-None-Match and serves the cached body on 304", async () => {
  let lastIfNoneMatch: string | undefined;
  const ctx = modeCtx({doFetch: (_url: string, opts: RequestInit) => {
    lastIfNoneMatch = ifNoneMatch(opts);
    if (lastIfNoneMatch) return Promise.resolve({ok: false, status: 304, headers: new Headers()});
    return Promise.resolve({ok: true, status: 200, text: () => Promise.resolve(`{"ver":1}`), headers: new Headers([["etag", `W/"1"`]])});
  }});
  const url = `https://example.test/etag-${Date.now()}`;

  const r1 = await fetchWithEtag(url, ctx);
  expect("body" in r1 && r1.body).toBe(`{"ver":1}`);
  expect(lastIfNoneMatch).toBeUndefined();

  await flushCacheWrites();
  const r2 = await fetchWithEtag(url, ctx);
  expect("body" in r2 && r2.body).toBe(`{"ver":1}`);
  expect(lastIfNoneMatch).toBe(`W/"1"`);
  const failed = await fetchWithEtag("https://example.test/404", modeCtx({noCache: true,
    doFetch: () => Promise.resolve({ok: false, status: 404, statusText: "Not Found", headers: new Headers()})}));
  expect("body" in failed).toBe(false);
  expect(failed.res?.status).toBe(404);
});

test("fetchWithEtag keeps flavors of one url in separate cache entries", async () => {
  const url = `https://example.test/flavor-${Date.now()}`;
  let seenIfNoneMatch: string | undefined;
  const ctx = modeCtx({doFetch: (_url: string, opts: RequestInit) => {
    seenIfNoneMatch = ifNoneMatch(opts);
    return Promise.resolve({ok: true, status: 200, text: () => Promise.resolve(`{"full":false}`),
      headers: new Headers([["etag", `"abbreviated"`]])});
  }});

  await fetchWithEtag(url, ctx);
  await flushCacheWrites();
  await fetchWithEtag(url, ctx, {}, undefined, `${url}\0dates`);
  expect(seenIfNoneMatch).toBeUndefined();
});

test("fetchImmutable serves cached body without fetching on second call", async () => {
  const url = `https://example.test/immutable-${Date.now()}`;
  let calls = 0;
  const ctx = modeCtx({doFetch: () => {
    calls++;
    return Promise.resolve({ok: true, status: 200, text: () => Promise.resolve(`{"version":"1.0.0"}`), headers: new Headers()});
  }});

  const r1 = await fetchImmutable(url, ctx);
  await flushCacheWrites();
  const r2 = await fetchImmutable(url, ctx);
  expect("body" in r1 && r1.body).toBe(`{"version":"1.0.0"}`);
  expect("body" in r2 && r2.body).toBe(`{"version":"1.0.0"}`);
  expect(calls).toBe(1);
});

test.each([["fetchWithEtag", fetchWithEtag], ["fetchImmutable", fetchImmutable]])(
  "%s bypasses the disk cache when noCache is set", async (name, fetchFn) => {
    const url = `https://example.test/nocache-${name}-${Date.now()}`;
    let seenIfNoneMatch: string | undefined;
    let calls = 0;
    const ctx = modeCtx({noCache: true, doFetch: (_url: string, opts: RequestInit) => {
      calls++;
      seenIfNoneMatch = ifNoneMatch(opts);
      return Promise.resolve({ok: true, status: 200, text: () => Promise.resolve(`{"n":${calls}}`),
        headers: new Headers([["etag", `"x"`]])});
    }});

    await fetchFn(url, ctx);
    await fetchFn(url, ctx);
    expect(seenIfNoneMatch).toBeUndefined();
    expect(calls).toBe(2);
  });

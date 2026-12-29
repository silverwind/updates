import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {updates} from "../api.ts";
import {
  dockerExactFileNames, dockerImageNames, dockerTagVersion, extractDockerRefs, fetchDockerInfo,
  fetchDockerTagDigest, filterStableTags, findDockerVersion, getDockerInfoUrl, isComposeFile, isDockerfile,
  isDockerFileName, parseDockerImageRef, parseDockerTag, updateComposeFile, updateDockerfile, updateWorkflowDockerImages,
} from "./docker.ts";
import {type ModeContext, fetchTimeout, fieldSep} from "./shared.ts";
import {rejection} from "../utils/testing.ts";

const allSemvers = new Set(["patch", "minor", "major"]);
const oldDigest = `sha256:${"a".repeat(64)}`;
const newDigest = `sha256:${"b".repeat(64)}`;
const nodeDep = {old: "18", new: "20"};
const nodeDigestDep = {...nodeDep, oldDigest, newDigest};
const rcDep = {old: "1.0", oldOrig: "1.0-RC1", new: "1.1-RC1"};
const argVersion = "$" + "{VERSION}";

test.each([
  ["simple library image", "node:18", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "node"}],
  ["namespaced image", "myorg/myapp:1.0.0", {registry: null, namespace: "myorg", repo: "myapp", tag: "1.0.0", fullImage: "myorg/myapp"}],
  ["a registry", "ghcr.io/owner/repo:v1.2.3", {registry: "ghcr.io", namespace: "owner", repo: "repo", tag: "v1.2.3", fullImage: "ghcr.io/owner/repo"}],
  ["a docker:// prefix", "docker://node:18", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "node"}],
  ["docker.io", "docker.io/library/node:18", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "docker.io/library/node"}],
  ["index.docker.io", "index.docker.io/myorg/myapp:1.0.0", {registry: null, namespace: "myorg", repo: "myapp", tag: "1.0.0", fullImage: "index.docker.io/myorg/myapp"}],
  ["registry-1.docker.io", "registry-1.docker.io/node:18", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "registry-1.docker.io/node"}],
  ["a registry without a domain suffix", "org/team/image:1.2.3", {registry: "org", namespace: "team", repo: "image", tag: "1.2.3", fullImage: "org/team/image"}],
  ["localhost registry", "localhost/owner/image:1.2.3", {registry: "localhost", namespace: "owner", repo: "image", tag: "1.2.3", fullImage: "localhost/owner/image"}],
  ["a tag with suffix", "node:18-alpine", {registry: null, namespace: "library", repo: "node", tag: "18-alpine", fullImage: "node"}],
  ["a digest", "node@sha256:abc123", {registry: null, namespace: "library", repo: "node", tag: "latest", fullImage: "node", digest: "sha256:abc123", digestOnly: true}],
  ["a tag and digest", "node:18@sha256:abc123", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "node", digest: "sha256:abc123"}],
  ["a non-version tag and digest", "node:latest@sha256:abc123", {registry: null, namespace: "library", repo: "node", tag: "latest", fullImage: "node", digest: "sha256:abc123"}],
  ["no tag", "node", null],
  ["a non-semver tag", "node:latest", null],
  ["a non-semver word tag", "node:bullseye", null],
  ["an unresolved image variable", `\${REGISTRY}/node:18`, null],
])("parseDockerImageRef %s", (_name, ref, expected) => {
  expect(parseDockerImageRef(ref)).toEqual(expected);
});

test("dockerImageNames", () => {
  const hub = ["mysql", "library/mysql", "docker.io/mysql", "docker.io/library/mysql"];
  expect(dockerImageNames("mysql")).toEqual(hub);
  expect(dockerImageNames("docker.io/mysql")).toEqual([
    "docker.io/mysql", ...hub.filter(name => name !== "docker.io/mysql"),
  ]);
  expect(dockerImageNames("index.docker.io/library/mysql")).toEqual(["index.docker.io/library/mysql", ...hub]);
  expect(dockerImageNames("grafana/grafana")).toEqual(["grafana/grafana", "docker.io/grafana/grafana"]);
  expect(dockerImageNames("ghcr.io/foo/bar")).toEqual(["ghcr.io/foo/bar"]);
  expect(dockerImageNames("REGISTRY/team/image")).toEqual(["REGISTRY/team/image"]);
});

test.each([
  ["18", {version: "18", prerelease: "", suffix: ""}],
  ["18.19.1", {version: "18.19.1", prerelease: "", suffix: ""}],
  ["18-alpine", {version: "18", prerelease: "", suffix: "-alpine"}],
  ["v1.2.3", {version: "v1.2.3", prerelease: "", suffix: ""}],
  ["1.2.3.4-alpine", {version: "1.2.3.4", prerelease: "", suffix: "-alpine"}],
  ["1.27-rc", {version: "1.27", prerelease: "", suffix: "-rc"}],
  ["1.27rc3", {version: "1.27", prerelease: "rc3", suffix: ""}],
  ["1.27rc3-alpine", {version: "1.27", prerelease: "rc3", suffix: "-alpine"}],
  ["latest", null],
  ["bullseye", null],
  ["21.0.5_11-jdk-alpine", {version: "21.0.5_11", prerelease: "", suffix: "-jdk-alpine"}],
  ["21_35-jdk", {version: "21_35", prerelease: "", suffix: "-jdk"}],
  ["1_2_3", null],
  ["8f3a2b1", null],
  ["7.0.0RC1", {version: "7.0.0", prerelease: "RC1", suffix: ""}],
  ["V1.2.3", null],
])("parseDockerTag %s", (tag, expected) => {
  expect(parseDockerTag(tag)).toEqual(expected);
});

test.each([
  ["docker-compose.yml", true, false],
  ["docker-compose.yaml", true, false],
  ["docker-stack.yml", true, false],
  ["compose.yaml", true, false],
  ["compose.prod.yaml", true, false],
  ["compose.json", false, false],
  ["Dockerfile", false, true],
  ["Dockerfile.dev", false, true],
  ["Makefile", false, false],
  ["random.yml", false, false],
])("docker file predicates on %s", (name, compose, dockerfile) => {
  expect(isComposeFile(name)).toBe(compose);
  expect(isDockerfile(name)).toBe(dockerfile);
  expect(isDockerFileName(name)).toBe(compose || dockerfile);
});

test("dockerExactFileNames include standard names for ancestor discovery", () => {
  expect(dockerExactFileNames.every(isDockerFileName)).toBe(true);
  expect(dockerExactFileNames).toEqual(expect.arrayContaining([
    "dockerfile", "containerfile", "compose.yaml", "compose.override.yml", "compose.override.yaml",
    "docker-compose.override.yml", "docker-compose.override.yaml",
  ]));
});

test.each([
  ["library image", {registry: null, namespace: "library", repo: "node", tag: "18", fullImage: "node"}, "https://hub.docker.com/_/node"],
  ["user image", {registry: null, namespace: "myorg", repo: "myapp", tag: "1.0", fullImage: "myorg/myapp"}, "https://hub.docker.com/r/myorg/myapp"],
  ["custom registry", {registry: "ghcr.io", namespace: "owner", repo: "repo", tag: "v1", fullImage: "ghcr.io/owner/repo"}, ""],
])("getDockerInfoUrl %s", (_name, ref, expected) => {
  expect(getDockerInfoUrl(ref)).toBe(expected);
});

test("extractDockerRefs", () => {
  const dockerfile = [
    "# syntax=docker/dockerfile:1.7",
    "ARG NODE_VERSION=18",
    `FROM node:\${NODE_VERSION} AS build`,
    "FROM --platform=$BUILDPLATFORM \\",
    "  # comment",
    "  nginx:1.25.3@sha256:abc123",
    "COPY --link --from=docker.io/icinga/icingadb:1.5.1 /schema/pgsql/schema.sql /icingadb-schema.sql",
    "COPY --from=build /app /app",
    "RUN --mount=type=cache,target=/cache \\",
    "  --mount=type=bind,FROM=ghcr.io/owner/repo:1.2,target=/src make",
    `RUN cat <<-'EOF' <<\\BODY << E"N"D > Dockerfile`,
    "FROM alpine:3.18",
    "\tEOF",
    "FROM alpine:3.17",
    "BODY",
    "COPY --from=alpine:3.16 / /",
    "END",
    "ONBUILD COPY --from=alpine:3.20 / /",
    "FROM ubuntu:latest",
    "# syntax=docker/dockerfile:1.6",
    "",
  ].join("\n");
  expect(extractDockerRefs(dockerfile, "dockerfile").map(({ref}) => ref)).toMatchObject([
    {fullImage: "docker/dockerfile", tag: "1.7"}, {repo: "node", tag: "18"}, {repo: "nginx", tag: "1.25.3", digest: "sha256:abc123"},
    {fullImage: "docker.io/icinga/icingadb", tag: "1.5.1"}, {fullImage: "ghcr.io/owner/repo", tag: "1.2"}, {fullImage: "alpine", tag: "3.20"},
  ]);
  expect(extractDockerRefs("# escape=`\nFROM `\n  node:18\nWORKDIR C:\\app\\\nFROM node:20\n", "dockerfile")
    .map(({match}) => match)).toEqual(["node:18", "node:20"]);
  const compose = "services:\n  web:\n    image: node:20.11.1\n  db:\n    image: postgres:16.2\n# Local build\n    build: .\n";
  expect(extractDockerRefs(compose, "compose").map(({match}) => match)).toEqual(["node:20.11.1"]);
  expect(extractDockerRefs(`services:\n  web:\n    image: "\${IMAGE:-node:18}"\n`, "compose").map(({ref}) => ref))
    .toMatchObject([{fullImage: "node", tag: "18"}]);
  expect(extractDockerRefs("\uFEFFFROM node:18\n", "dockerfile").map(({ref}) => ref.tag)).toEqual(["18"]);
  expect(extractDockerRefs("ARG VERSION=18\nARG BASE=node:$VERSION\nFROM $BASE\n", "dockerfile").map(({lines}) => lines))
    .toEqual([[2, 1]]);
});

test("findDockerVersion basic selection", async () => {
  const tagMap = {"18": "2024-01-01", "20": "2024-06-01", "20-alpine": "2024-06-01", "18-alpine": "2024-01-01"};
  expect(await findDockerVersion(tagMap, "18", allSemvers)).toEqual({newTag: "20", date: "2024-06-01"});
  expect(await findDockerVersion({"18": "2024-01-01"}, "18", allSemvers)).toBeNull();
  expect(await findDockerVersion({"20": "2024-01-01"}, "latest", allSemvers)).toBeNull();
});

test("findDockerVersion filters by suffix", async () => {
  const tagMap = {"18-alpine": "2024-01-01", "20": "2024-06-01", "20-alpine": "2024-06-01"};
  expect(await findDockerVersion(tagMap, "18-alpine", allSemvers)).toEqual({newTag: "20-alpine", date: "2024-06-01"});
  expect(await findDockerVersion({"18": "2024-01-01", "20-alpine": "2024-06-01"}, "18", allSemvers)).toBeNull();
  const suffixed = {
    "1.2.3-alpine3.19": "2024-01-01", "1.3.0-alpine": "2024-06-01", "1.3.0-alpine3.20": "2024-06-01",
    "1.3.0-alpine3.19": "2024-06-02", "1.3.0-nanoserver-1809": "2024-06-03",
  };
  expect(await findDockerVersion(suffixed, "1.2.3-alpine3.19", allSemvers)).toEqual({newTag: "1.3.0-alpine3.19", date: "2024-06-02"});
  expect(await findDockerVersion(suffixed, "1.2.3-nanoserver-1809", allSemvers)).toEqual({newTag: "1.3.0-nanoserver-1809", date: "2024-06-03"});
});

test("findDockerVersion keeps the authored precision", async () => {
  const tagMap = {"18": "2024-01-01", "20": "2024-06-01", "20.11": "2024-06-10", "20.11.1": "2024-06-15"};
  expect(await findDockerVersion(tagMap, "18", allSemvers)).toEqual({newTag: "20", date: "2024-06-01"});
  expect(await findDockerVersion(tagMap, "18.19", allSemvers)).toEqual({newTag: "20.11", date: "2024-06-10"});
  expect(await findDockerVersion({"18": "2024-01-01", "20.11.1": "2024-06-15"}, "18", allSemvers)).toBeNull();
  expect(await findDockerVersion({"24.04": "2024-04-01", "26.04": "2026-04-01"}, "24.04", allSemvers))
    .toEqual({newTag: "26.04", date: "2026-04-01"});
  expect(await findDockerVersion({"1.2.3.4-alpine": "2024-01-01", "1.2.3.5-alpine": "2024-06-01"}, "1.2.3.4-alpine", allSemvers))
    .toEqual({newTag: "1.2.3.5-alpine", date: "2024-06-01"});
});

test("findDockerVersion ignores tags from another versioning scheme", async () => {
  const tagMap = {"3": "2026-06-16", "3.24": "2026-06-16", "3.24.1": "2026-06-16", "20260127": "2026-01-28"};
  expect(await findDockerVersion(tagMap, "3.24", allSemvers)).toBeNull();
  expect(await findDockerVersion({"2027": "2026-12-27", "20260127": tagMap["20260127"]}, "2", allSemvers)).toBeNull();
  expect(await findDockerVersion({"2026.6.0": "2026-06-16"}, "10.8.0", allSemvers)).toEqual({newTag: "2026.6.0", date: "2026-06-16"});
  expect(await findDockerVersion(tagMap, "20251224", allSemvers)).toEqual({newTag: "20260127", date: "2026-01-28"});
  expect(await findDockerVersion({...tagMap, "250101": "2025-01-01"}, "240101", allSemvers)).toEqual({newTag: "250101", date: "2025-01-01"});
  expect(await findDockerVersion({"9": "2020-01-01", "10": "2020-06-01"}, "9", allSemvers)).toEqual({newTag: "10", date: "2020-06-01"});
  expect(await findDockerVersion({"20260127": "2026-01-27", "9999999999999999999": "2026-02-01"}, "20260127", allSemvers)).toBeNull();
});

test("findDockerVersion cooldown needs a timestamp on the returned alias too, resolving at most 3 unlisted dates and never overriding a listed one", async () => {
  const now = Date.parse("2024-07-01");
  const tagMap = {"18": "2024-01-01", "20": "2024-06-25", "19": ""};
  expect(await findDockerVersion(tagMap, "18", allSemvers, 30, now)).toBeNull();
  expect(await findDockerVersion(tagMap, "18", allSemvers)).toEqual({newTag: "20", date: "2024-06-25"});
  expect(await findDockerVersion({"1.0.0": "2024-01-01", "1.1.0": "2024-06-29", "v1.1.0": "2024-01-02"}, "1.0.0", allSemvers, 30, now))
    .toEqual({newTag: "v1.1.0", date: "2024-01-02"});
  const resolved: Array<string> = [];
  const resolveDate = (tag: string) => {
    resolved.push(tag);
    return Promise.resolve(({"21": "2024-06-30", "19": "2024-05-01"} as Record<string, string>)[tag] ?? "");
  };
  const listed = {"18": "2024-01-01", "19": "2024-05-01", "20": "", "21": "", "22": ""};
  expect(await findDockerVersion(listed, "18", allSemvers, 30, now, undefined, false, false, resolveDate))
    .toEqual({newTag: "19", date: "2024-05-01"});
  expect(resolved).toEqual(["22", "21", "20"]);
  expect(await findDockerVersion({"18": "2024-01-01", "19": "2024-06-30"}, "18", allSemvers, 30, now, undefined, false, false, resolveDate))
    .toBeNull();
});

test("findDockerVersion respects pinnedRange", async () => {
  expect(await findDockerVersion({"8.0": "2024-01-01", "8.0.41": "2024-06-01", "9.7": "2024-12-01"}, "8.0", allSemvers,
    undefined, undefined, "8.0")).toBeNull();
  expect(await findDockerVersion({"8.0.0": "2024-01-01", "8.0.41": "2024-06-01", "9.7": "2024-12-01"}, "8.0.0", allSemvers,
    undefined, undefined, "8.0")).toEqual({newTag: "8.0.41", date: "2024-06-01"});
  const extended = {"10.4.1.88267": "2024-01-01", "10.5.0.89998": "2024-06-01", "25.1.0.102122": "2024-12-01"};
  expect(await findDockerVersion(extended, "10.4.1.88267", allSemvers, undefined, undefined, "<25"))
    .toEqual({newTag: "10.5.0.89998", date: "2024-06-01"});
  expect(await findDockerVersion(extended, "10.4.1.88267", allSemvers))
    .toEqual({newTag: "25.1.0.102122", date: "2024-12-01"});
});

test("dockerTagVersion matches ranges on the release, with docker's own coercion", () => {
  expect(["1.27rc3", "21_35", "latest"].map(dockerTagVersion)).toEqual(["1.27.0", "21.35.0", ""]);
});

test("findDockerVersion keeps underscore builds verbatim and apart from dotted tags", async () => {
  const tagMap = {
    "21.0.5_11-jdk": "2024-01-01", "21.0.6_9-jdk": "2024-06-01", "21.0.6.9-jdk": "2024-06-02",
    "21_35-jdk": "2024-01-01", "22_36-jdk": "2024-06-01",
  };
  expect(await findDockerVersion(tagMap, "21.0.5_11-jdk", allSemvers)).toEqual({newTag: "21.0.6_9-jdk", date: "2024-06-01"});
  expect(await findDockerVersion(tagMap, "21_35-jdk", allSemvers)).toEqual({newTag: "22_36-jdk", date: "2024-06-01"});
});

test("findDockerVersion applies pinnedRange to prereleases", async () => {
  expect(await findDockerVersion({"1.2.0": "2024-01-01", "1.3.0rc1": "2024-06-01"}, "1.2.0", allSemvers, undefined, undefined, "^1.2.0", true))
    .toBeNull();
});

test.each([
  ["updateDockerfile replaces a lowercase from", updateDockerfile, "from node:18\n", "node", nodeDep, "from node:20\n"],
  ["updateDockerfile replaces a FROM with platform", updateDockerfile,
    "FROM --platform=linux/amd64 nginx:1.25.3\n", "nginx", {old: "1.25.3", new: "1.27.0"}, "FROM --platform=linux/amd64 nginx:1.27.0\n"],
  ["updateDockerfile uses oldOrig when present", updateDockerfile,
    "FROM node:18\n", "node", {old: "18.0.0", new: "20", oldOrig: "18"}, "FROM node:20\n"],
  ["updateComposeFile replaces a quoted image tag", updateComposeFile,
    "services:\n  db:\n    image: 'postgres:16.2'\n", "postgres", {old: "16.2", new: "17.0"}, "services:\n  db:\n    image: 'postgres:17.0'\n"],
  ["updateComposeFile replaces whole image defaults and skips variable compositions", updateComposeFile,
    `services:\n  web:\n    image: "\${IMAGE:-node:18}"\n  custom:\n    image: \${IMAGE:-node:18}-alpine\n  port:\n    image: \${IMAGE:-node:18/app:3}\n`,
    "node", nodeDep,
    `services:\n  web:\n    image: "\${IMAGE:-node:20}"\n  custom:\n    image: \${IMAGE:-node:18}-alpine\n  port:\n    image: \${IMAGE:-node:18/app:3}\n`],
  ["updateDockerfile skips comments and shell text", updateDockerfile,
    "# FROM node:18\nRUN echo FROM node:18\nFROM node:18\n", "node", nodeDep, "# FROM node:18\nRUN echo FROM node:18\nFROM node:20\n"],
  ["updateDockerfile replaces the syntax directive, COPY --from and RUN --mount from", updateDockerfile,
    "# syntax=node:18\nCOPY --link --from=node:18 / /\nONBUILD RUN --mount=type=cache,target=/a \\\n  --mount=from=node:18 true\n", "node", nodeDep,
    "# syntax=node:20\nCOPY --link --from=node:20 / /\nONBUILD RUN --mount=type=cache,target=/a \\\n  --mount=from=node:20 true\n"],
  ["updateComposeFile skips a commented image", updateComposeFile,
    "services:\n  a:\n    # image: node:18\n    image: node:18\n", "node", nodeDep, "services:\n  a:\n    # image: node:18\n    image: node:20\n"],
  ["updateWorkflowDockerImages skips a commented container", updateWorkflowDockerImages,
    "jobs:\n  a:\n    # container: node:18\n    container: node:18\n", "node", nodeDep,
    "jobs:\n  a:\n    # container: node:18\n    container: node:20\n"],
  ["updateComposeFile replaces a flow-style image", updateComposeFile,
    "services:\n  web:\n    image: node:18\n  api: {image: node:18}\n", "node", nodeDep,
    "services:\n  web:\n    image: node:20\n  api: {image: node:20}\n"],
  ["updateComposeFile leaves locally built service images alone", updateComposeFile,
    "services:\n  built:\n    image: node:18\n# Local build\n    build: .\n  pulled:\n    image: node:18\n", "node", nodeDep,
    "services:\n  built:\n    image: node:18\n# Local build\n    build: .\n  pulled:\n    image: node:20\n"],
  ["updateDockerfile replaces an uppercase tag", updateDockerfile, "FROM foo/bar:1.0-RC1\n", "foo/bar", rcDep, "FROM foo/bar:1.1-RC1\n"],
  ["updateComposeFile replaces an uppercase tag", updateComposeFile, "    image: foo/bar:1.0-RC1\n", "foo/bar", rcDep, "    image: foo/bar:1.1-RC1\n"],
  ["updateWorkflowDockerImages replaces an uppercase container tag", updateWorkflowDockerImages,
    "    container: foo/bar:1.0-RC1\n", "foo/bar", rcDep, "    container: foo/bar:1.1-RC1\n"],
  ["updateWorkflowDockerImages replaces an uppercase uses tag", updateWorkflowDockerImages,
    "      - uses: docker://foo/bar:1.0-RC1\n", "foo/bar", rcDep, "      - uses: docker://foo/bar:1.1-RC1\n"],
  ["updateDockerfile rewrites a tag and digest atomically", updateDockerfile, `FROM node:18 AS build\nFROM node:18@${oldDigest}\nFROM node:18+build\n`,
    "node", nodeDigestDep, `FROM node:18 AS build\nFROM node:20@${newDigest}\nFROM node:18+build\n`],
  ["updateDockerfile leaves a digest pin alone on a tag-only update", updateDockerfile,
    `FROM node:18 AS build\nFROM node:18@${oldDigest}\nFROM node:18+build\n`, "node", nodeDep,
    `FROM node:20 AS build\nFROM node:18@${oldDigest}\nFROM node:18+build\n`],
  ["updateComposeFile rewrites a tag and digest atomically", updateComposeFile,
    `services:\n  app:\n    image: node:18@${oldDigest}\n`, "node", nodeDigestDep, `services:\n  app:\n    image: node:20@${newDigest}\n`],
  ["updateWorkflowDockerImages rewrites a tag and digest atomically", updateWorkflowDockerImages,
    `steps:\n  - uses: docker://node:18@${oldDigest}\n`, "node", nodeDigestDep, `steps:\n  - uses: docker://node:20@${newDigest}\n`],
  ["updateWorkflowDockerImages rewrites a digest-only reference", updateWorkflowDockerImages, `steps:\n  - uses: docker://node@${oldDigest}\n`,
    "node", {old: "latest", new: "latest", oldDigest, newDigest, digestOnly: true}, `steps:\n  - uses: docker://node@${newDigest}\n`],
  ["updateDockerfile rewrites the ARG owning a multiline FROM version", updateDockerfile,
    `ARG VERSION=18\nFROM --platform=$BUILDPLATFORM \\\n  node:${argVersion}\n`, "node", nodeDep,
    `ARG VERSION=20\nFROM --platform=$BUILDPLATFORM \\\n  node:${argVersion}\n`],
  ["updateDockerfile rewrites an ARG and digest atomically", updateDockerfile,
    `ARG VERSION=18\nFROM node:${argVersion}@${oldDigest}\n`, "node", nodeDigestDep, `ARG VERSION=20\nFROM node:${argVersion}@${newDigest}\n`],
  ["updateDockerfile rewrites separate tag and digest ARGs", updateDockerfile,
    `ARG VERSION=18\nARG DIGEST=${oldDigest}\nFROM node:${argVersion}@$DIGEST\nFROM node:18@$DIGEST\nARG MINOR=8\nFROM node:1$MINOR@${oldDigest}\n`, "node", nodeDigestDep,
    `ARG VERSION=20\nARG DIGEST=${newDigest}\nFROM node:${argVersion}@$DIGEST\nFROM node:20@$DIGEST\nARG MINOR=8\nFROM node:1$MINOR@${oldDigest}\n`],
  ["updateDockerfile rewrites a literal tag and digest after a registry ARG", updateDockerfile,
    `ARG REGISTRY=docker.io\nFROM \${REGISTRY}/library/node:18@${oldDigest}\n`, "docker.io/library/node", nodeDigestDep,
    `ARG REGISTRY=docker.io\nFROM \${REGISTRY}/library/node:20@${newDigest}\n`],
  ["updateDockerfile prefers rewriting an ARG over literal trailing text", updateDockerfile,
    `ARG VERSION=1\nFROM node:${argVersion}.0\n`, "node", {old: "1.0", new: "10.0"}, `ARG VERSION=10\nFROM node:${argVersion}.0\n`],
  ["updateDockerfile rewrites an ARG after a leading UTF-8 BOM", updateDockerfile,
    `\uFEFFARG VERSION=18\nFROM node:${argVersion}\n`, "node", nodeDep, `\uFEFFARG VERSION=20\nFROM node:${argVersion}\n`],
  ["updateDockerfile rewrites a FROM after a leading UTF-8 BOM", updateDockerfile, "\uFEFFFROM node:18\n", "node", nodeDep, "\uFEFFFROM node:20\n"],
])("%s", (_name, update, content, image, dep, expected) => {
  expect(update(content, {[`docker${fieldSep}${image}`]: dep})).toBe(expected);
});

test("updateDockerfile rewrites one image at several tags without cascading", () => {
  const content = "FROM node:18 AS build\nFROM node:18-alpine\nFROM node:20\n";
  const deps = {
    [`docker${fieldSep}node${fieldSep}18`]: {old: "18", new: "20"},
    [`docker${fieldSep}node${fieldSep}18-alpine`]: {old: "18-alpine", new: "20-alpine"},
    [`docker${fieldSep}node${fieldSep}20`]: {old: "20", new: "22"},
  };
  expect(updateDockerfile(content, deps)).toBe("FROM node:20 AS build\nFROM node:20-alpine\nFROM node:22\n");
});

const hubCtx = (doFetch: (url: string) => Promise<any>, extra: Record<string, unknown> = {}): ModeContext =>
  ({dockerApiUrl: "https://hub.docker.com", fetchTimeout, doFetch, ...extra} as unknown as ModeContext);
const nodeTags = async (ctx: ModeContext) => (await fetchDockerInfo("node", ctx)).tags;
const hubBody = (body: any) => () => Promise.resolve(Response.json(body));

test("fetchDockerInfo prefers push dates and preserves __proto__ tags", async () => {
  const ctx = hubCtx(hubBody({count: 2, results: [
    {name: "18", tag_last_pushed: "2024-01-01", last_updated: "2024-06-01"},
    {name: "__proto__", last_updated: "2024-06-01"},
  ]}));
  expect(await nodeTags(ctx)).toStrictEqual({"18": "2024-01-01", ["__proto__"]: "2024-06-01"});
});

test("fetchDockerInfo walks past pages older than the authored tag", async () => {
  const fetched: Array<string> = [];
  const ctx = hubCtx(url => {
    const page = new URL(url).searchParams.get("page")!;
    fetched.push(page);
    const [name, date] = page === "1" ? ["18", "2026-01-01"] : ["20", "2024-06-01"];
    return hubBody({count: 200, results: [{name, tag_last_pushed: date}]})();
  });
  expect(await findDockerVersion(await nodeTags(ctx), "18", allSemvers)).toEqual({newTag: "20", date: "2024-06-01"});
  expect(fetched).toEqual(["1", "2"]);
});

test("fetchDockerInfo merges registry tags into a truncated Hub list", async () => {
  const fetched = new Set<string>();
  const ctx = hubCtx((url: string) => {
    if (url.startsWith("https://registry-1.docker.io/")) return hubBody({tags: ["18-alpine3.18", "22-alpine3.18"]})();
    const params = new URL(url).searchParams;
    fetched.add(`${params.get("page_size")}:${params.get("page")}`);
    const page = Number(params.get("page"));
    if (page === 7) return Promise.resolve({ok: false, status: 500, statusText: "Internal Server Error"});
    return hubBody({count: 9454, results: page === 1 ?
      [{name: "18-alpine3.18", last_updated: "2025-01-01", digest: oldDigest}] : [{name: String(page)}]})();
  }, {noCache: true});
  expect((await fetchDockerInfo("node", ctx)).truncated).toBe(true);
  expect((await fetchDockerInfo("node", ctx, true)).tags)
    .toEqual({"18-alpine3.18": "2025-01-01", "2": "", "3": "", "4": "", "5": "", "6": "", "22-alpine3.18": ""});
  expect(await fetchDockerTagDigest("node", "18-alpine3.18", ctx)).toBe(oldDigest);
  expect(fetched).toEqual(new Set(Array.from({length: 10}, (_, index) => `100:${index + 1}`)));
  expect((await fetchDockerInfo("node", {...ctx, dockerApiUrl: "https://mirror.test"})).truncated).toBe(false);
});

test("fetchDockerInfo reports registry failures instead of no update", async () => {
  const ctxFor = (res: any) => hubCtx(() => typeof res === "function" ? res() : Promise.resolve(res));
  expect(await nodeTags(ctxFor({ok: false, status: 404, statusText: "Not Found"}))).toEqual({});
  expect(await nodeTags(ctxFor({ok: false, status: 401, statusText: "Unauthorized"}))).toEqual({});
  expect((await rejection(nodeTags(ctxFor({ok: false, status: 429, statusText: "Too Many Requests"}))))?.message)
    .toMatch("Received 429 Too Many Requests");
  expect((await rejection(nodeTags(ctxFor({ok: false, status: 500, statusText: "Internal Server Error"}))))?.message)
    .toMatch("Received 500 Internal Server Error");
  expect((await rejection(nodeTags(ctxFor(() => Promise.reject(new Error("connect ECONNREFUSED"))))))?.message)
    .toMatch("ECONNREFUSED");
});

test("fetchDockerTagDigest returns the registry digest and reports failures", async () => {
  await expect(fetchDockerTagDigest("node", "20", hubCtx(hubBody({digest: newDigest}))))
    .resolves.toBe(newDigest);
  expect((await rejection(fetchDockerTagDigest("node", "20", hubCtx(() => Promise.resolve({
    ok: false, status: 429, statusText: "Too Many Requests",
  })))))?.message).toMatch("Received 429 Too Many Requests");
  expect(await fetchDockerTagDigest("node", "20", hubCtx(hubBody({})))).toBe(null);

  const urls: Array<string> = [];
  const listing = hubCtx((url: string) => {
    urls.push(url);
    return hubBody(url.includes("/tags/") ? {digest: oldDigest} :
      {count: 1, results: [{name: "20", tag_last_pushed: "2024-01-01", digest: newDigest}]})();
  });
  expect(await fetchDockerTagDigest("node", "20", listing)).toBe(newDigest);
  expect(urls.length).toBe(1);
  expect(await fetchDockerTagDigest("node", "22", listing)).toBe(oldDigest);
  expect(urls.at(-1)).toBe("https://hub.docker.com/v2/repositories/library/node/tags/22");
});

test("Docker Hub fallback works alongside a digest error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "updates-docker-digest-error-"));
  const file = join(dir, "Dockerfile");
  await writeFile(file, `FROM broken:1@${oldDigest}\nFROM healthy:1\n`);
  const registryUrl = "https://hub.docker.com";
  const tags = {count: 2, results: [
    {name: "2", tag_last_pushed: "2025-01-02T00:00:00Z"},
    {name: "1", tag_last_pushed: "2025-01-01T00:00:00Z"},
  ]};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.pathname === "/v2/library/healthy/tags/list") return Promise.resolve(Response.json({tags: ["1", "2"]}));
    if (url.pathname.endsWith("/healthy/tags")) return Promise.resolve(Response.json({count: 1001, results: [tags.results[1]]}));
    if (url.pathname.endsWith("/tags")) return Promise.resolve(Response.json(tags));
    if (url.pathname === "/v2/repositories/library/broken/tags/2") {
      return Promise.resolve(new Response(null, {status: 500, statusText: "Internal Server Error"}));
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  };

  try {
    const output = await updates({files: [file], modes: ["docker"], dockerapi: registryUrl, noCache: true});
    const type = Object.keys(output.results.docker)[0];
    expect(output.results.docker[type].healthy).toMatchObject({old: "1", new: "2"});
    expect(output.results.docker[type].broken).toBeUndefined();
    expect(output.errors).toEqual([expect.objectContaining({
      mode: "docker", type, name: "broken",
      error: expect.stringContaining(`${registryUrl}/v2/repositories/library/broken/tags/2`),
    })]);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, {recursive: true});
  }
});

test("filterStableTags drops the ubuntu development series", () => {
  const tags: Record<string, string> = {
    "22.04": "2026-08-04", "24.04": "2026-08-04", "26.04": "2026-08-04",
    "25.04": "2025-10-13", "25.10": "2026-06-19", "26.10": "2026-07-16", "28.04": "2027-11-01",
    latest: "2026-08-04", devel: "2026-07-16",
  };
  const now = Date.UTC(2026, 7, 4);
  expect(Object.keys(filterStableTags("ubuntu", tags, now))).toEqual(["22.04", "24.04", "26.04", "latest", "devel"]);
  expect(filterStableTags("node", tags, now)).toBe(tags);
});

test("fetchDockerInfo retries page size and follows registry pagination", async () => {
  const requests: Array<string> = [];
  const path = "/v2/linuxserver/radarr/tags/list";
  const listUrl = `https://ghcr.io${path}`;
  const ctx = hubCtx((url: string, opts?: RequestInit) => {
    const authorization = new Headers(opts?.headers).get("authorization");
    requests.push(authorization ? `${url} ${authorization}` : url);
    if (url.startsWith("https://ghcr.io/token")) return hubBody({token: "t"})();
    if (!authorization) {
      return Promise.resolve(new Response(null, {status: 401, headers: {"www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:linuxserver/radarr:pull"'}}));
    }
    if (url.endsWith("n=10000")) return Promise.resolve(new Response(null, {status: 400}));
    const page = Number(new URL(url).searchParams.get("last"));
    if (page === 10) return hubBody({tags: ["7.1.2"]})();
    return Promise.resolve(Response.json({tags: page ? [] : ["__proto__"]},
      {headers: {link: `<${path}?last=${page + 1}&n=1000>; rel="next"`}}));
  });
  expect((await fetchDockerInfo("ghcr.io/linuxserver/radarr", ctx)).tags).toStrictEqual({["__proto__"]: "", "7.1.2": ""});
  expect(requests).toEqual([
    `${listUrl}?n=10000`,
    "https://ghcr.io/token?service=ghcr.io&scope=repository%3Alinuxserver%2Fradarr%3Apull",
    `${listUrl}?n=10000 Bearer t`,
    `${listUrl}?n=1000 Bearer t`,
    ...Array.from({length: 10}, (_, index) => `${listUrl}?last=${index + 1}&n=1000 Bearer t`),
  ]);
});

test("fetchDockerInfo preserves __proto__ tags and dates from quay.io", async () => {
  const requests: Array<string> = [];
  const ctx = hubCtx((url: string, opts?: RequestInit) => {
    requests.push(`${url} ${(opts?.headers as Record<string, string>)["x-requested-with"]}`);
    if (url.endsWith("page=1")) return hubBody({tags: [{name: "__proto__", start_ts: 1767225600}], has_additional: true})();
    return hubBody({tags: [{name: "v1"}], has_additional: false})();
  });
  const info = await fetchDockerInfo("quay.io/org/repo", ctx);
  expect(info.tags).toEqual(Object.fromEntries([["__proto__", "2026-01-01T00:00:00.000Z"], ["v1", ""]]));
  expect(Object.getPrototypeOf(info.tags)).toBe(Object.prototype);
  expect(requests).toEqual([
    "https://quay.io/api/v1/repository/org/repo/tag/?limit=100&onlyActiveTags=true&page=1 XMLHttpRequest",
    "https://quay.io/api/v1/repository/org/repo/tag/?limit=100&onlyActiveTags=true&page=2 XMLHttpRequest",
  ]);
});

test("fetchDockerInfo preserves __proto__ tag dates from Google registry manifests", async () => {
  const {tags} = await fetchDockerInfo("gcr.io/org/repo", hubCtx(hubBody({tags: ["1.0"], manifest: {
    "sha256:a": {tag: ["__proto__"], timeUploadedMs: "1767225600000", timeCreatedMs: "-62135596800000"},
    "sha256:b": {tag: ["1.0"], timeCreatedMs: "0"},
  }})));
  expect(tags).toStrictEqual({["__proto__"]: "2026-01-01T00:00:00.000Z", "1.0": ""});
});

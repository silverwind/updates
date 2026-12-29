import {join, relative} from "node:path";
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {
  baseType, filterDepsForMember, resolveWorkspaceMembers, parsePnpmWorkspace, pnpmCatalogEntries, updatePnpmWorkspace,
  parsePnpmRegistryConfig, parsePnpmAuth, parseYamlMap,
} from "./workspace.ts";
import {fieldSep} from "../modes/shared.ts";

const created: Array<string> = [];
const makeWorkspace = (files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "ws-test-"));
  created.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), {recursive: true});
    writeFileSync(full, content);
  }
  return dir;
};

afterAll(() => { for (const dir of created) rmSync(dir, {recursive: true, force: true}); });

test("baseType", () => {
  expect(["dependencies", "dependencies|./app", "dev-dependencies|./crate-a", "workspace.dependencies", "deps|./lib"]
    .map(baseType)).toEqual(["dependencies", "dependencies", "dev-dependencies", "workspace.dependencies", "deps"]);
});

test("filterDepsForMember", () => {
  const allDeps = {
    [`dependencies${fieldSep}serde`]: {old: "1.0", new: "1.1"},
    [`dependencies|./app${fieldSep}tokio`]: {old: "1.0", new: "1.35"},
    [`workspace.dependencies${fieldSep}serde_json`]: {old: "1.0", new: "1.1"},
    [`dev-dependencies|./app${fieldSep}rand`]: {old: "0.8", new: "0.9"},
  };
  expect(filterDepsForMember(allDeps, ".")).toEqual({
    [`dependencies${fieldSep}serde`]: allDeps[`dependencies${fieldSep}serde`],
    [`workspace.dependencies${fieldSep}serde_json`]: allDeps[`workspace.dependencies${fieldSep}serde_json`],
  });
  expect(filterDepsForMember(allDeps, "./app")).toEqual({
    [`dependencies${fieldSep}tokio`]: allDeps[`dependencies|./app${fieldSep}tokio`],
    [`dev-dependencies${fieldSep}rand`]: allDeps[`dev-dependencies|./app${fieldSep}rand`],
  });
});

test("filterDepsForMember preserves dependency identities", () => {
  const directIdentity = JSON.stringify(["overrides", "prismjs"]);
  const nestedIdentity = JSON.stringify(["overrides", "parent|peer", "prismjs"]);
  const allDeps = {
    [`overrides|./app${fieldSep}prismjs${fieldSep}${directIdentity}`]: {old: "1.29.0", new: "1.30.0"},
    [`overrides|./app${fieldSep}prismjs${fieldSep}${nestedIdentity}`]: {old: "1.28.0", new: "1.30.0"},
  };
  expect(filterDepsForMember(allDeps, "./app")).toEqual({
    [`overrides${fieldSep}prismjs${fieldSep}${directIdentity}`]: allDeps[`overrides|./app${fieldSep}prismjs${fieldSep}${directIdentity}`],
    [`overrides${fieldSep}prismjs${fieldSep}${nestedIdentity}`]: allDeps[`overrides|./app${fieldSep}prismjs${fieldSep}${nestedIdentity}`],
  });
});

test("resolveWorkspaceMembers resolves literals, globs and exclusions", async () => {
  const literalDir = makeWorkspace({
    "crate-a/Cargo.toml": "[package]\nname = \"a\"",
    "crate-b/Cargo.toml": "[package]\nname = \"b\"",
  });
  const literalMembers = await resolveWorkspaceMembers(["crate-a", "crate-b"], literalDir, "Cargo.toml");
  expect(literalMembers.map(({memberPath}) => memberPath)).toEqual(["./crate-a", "./crate-b"]);
  expect(literalMembers[0].content).toContain("name = \"a\"");

  const globDir = makeWorkspace({
    "packages/foo/package.json": "{\"name\": \"foo\"}",
    "packages/bar/package.json": "{\"name\": \"bar\"}",
    "packages/README.md": "workspace notes",
  });
  const memberPaths = async (patterns: Array<string>) =>
    (await resolveWorkspaceMembers(patterns, globDir, "package.json")).map(({memberPath}) => memberPath).sort();
  expect(await memberPaths(["packages/*"])).toEqual(["./packages/bar", "./packages/foo"]);
  mkdirSync(join(globDir, "packages/internal"));
  writeFileSync(join(globDir, "packages/internal/package.json"), "{\"name\": \"internal\"}");
  expect(await memberPaths(["packages/*", "!packages/internal"])).toEqual(["./packages/bar", "./packages/foo"]);

  const broadDir = makeWorkspace({
    "packages/foo/package.json": "{\"name\": \"foo\"}",
    "node_modules/eslint/package.json": "{\"name\": \"eslint\"}",
    "bower_components/jquery/package.json": "{\"name\": \"jquery\"}",
  });
  expect((await resolveWorkspaceMembers(["**"], broadDir, "package.json")).map(({memberPath}) => memberPath))
    .toEqual(["./packages/foo"]);
});

test("resolveWorkspaceMembers skips missing and unreadable manifests", async () => {
  const dir = makeWorkspace();
  mkdirSync(join(dir, "member"));
  expect(await resolveWorkspaceMembers(["nonexistent"], dir, "Cargo.toml")).toEqual([]);
  expect(await resolveWorkspaceMembers(["member"], dir, ".")).toEqual([]);
});

test("resolveWorkspaceMembers resolves symlinked glob directories", async () => {
  const dir = makeWorkspace({"internal/app/package.json": "{\"name\": \"app\"}"});
  mkdirSync(join(dir, "packages"));
  symlinkSync("../internal/app", join(dir, "packages/app"), "dir");
  expect((await resolveWorkspaceMembers(["packages/*"], dir, "package.json")).map(({memberPath}) => memberPath))
    .toEqual(["./packages/app"]);
  expect(await resolveWorkspaceMembers(["packages/*", "!packages/*"], dir, "package.json")).toEqual([]);
});

test("resolveWorkspaceMembers rejects traversal and escaping symlinks", async () => {
  const dir = makeWorkspace();
  const outside = makeWorkspace({"package.json": "{\"name\": \"outside\"}"});
  symlinkSync(outside, join(dir, "linked"), "dir");
  mkdirSync(join(dir, "manifest-link"));
  symlinkSync(join(outside, "package.json"), join(dir, "manifest-link", "package.json"));
  expect(await resolveWorkspaceMembers([relative(dir, outside), "linked", "manifest-link"], dir, "package.json")).toEqual([]);
});

test("parsePnpmWorkspace", () => {
  expect([
    "packages:\n  - \"packages/*\"\n  - 'apps/*'\n", "packages:\n  - packages/*\n", "packages: [packages/*, apps/*]\n",
    'packages:\n  - "packages/with space"\n', "", "packages:\n  # comment\n  - libs/*\nnodeLinker: hoisted\n",
    "packages:\n  - \"packages/*\" # app packages\n  - 'libs/*'  # libs\n  - plain/*\n",
  ].map(parsePnpmWorkspace)).toEqual([
    ["packages/*", "apps/*"], ["packages/*"], ["packages/*", "apps/*"], ["packages/with space"], [], ["libs/*"], ["packages/*", "libs/*", "plain/*"],
  ]);
});

test("parse pnpm registry config preserves __proto__ registry keys", () => {
  const config = parsePnpmRegistryConfig("registry: https://pnpm.test\nregistries: {'@foo': https://foo.pnpm.test, default: https://default.pnpm.test, __proto__: https://proto.pnpm.test}\n");
  expect(config).toEqual({
    registry: "https://pnpm.test",
    registries: {"@foo": "https://foo.pnpm.test", "default": "https://default.pnpm.test", ["__proto__"]: "https://proto.pnpm.test"},
  });
  expect(Object.getPrototypeOf(config.registries)).toBe(Object.prototype);
  expect(parsePnpmRegistryConfig("registries:\n  __proto__: https://proto.pnpm.test\n").registries)
    .toEqual({["__proto__"]: "https://proto.pnpm.test"});
});

test("parseYamlMap preserves __proto__ and constructor keys", () => {
  expect(parseYamlMap("__proto__:\n  registry: https://pnpm.test\nconstructor:\n  __proto__: value\n")).toEqual({["__proto__"]: {registry: "https://pnpm.test"}, constructor: {["__proto__"]: "value"}});
});

test("parsePnpmAuth maps registry urls and preserves __proto__ scopes from json and yaml", () => {
  const expected = {
    tokens: {
      "//registry.npmjs.org/:_authToken": "npm-token",
      "//registry.npmjs.org/:@org:_authToken": "org-token",
      "//registry.npmjs.org/:__proto__:_authToken": "proto-token",
      "//npm.test/sub/:@sub:_authToken": "sub-token",
    },
    registries: {
      "default": "https://registry.npmjs.org/", "@org": "https://registry.npmjs.org/", "@sub": "https://npm.test/sub/",
      ["__proto__"]: "https://registry.npmjs.org/",
    },
  };
  expect(parsePnpmAuth(JSON.stringify({
    "https://registry.npmjs.org": {
      "@": {authToken: "npm-token"}, "@org": {authToken: "org-token"}, ["__proto__"]: {authToken: "proto-token"},
    },
    "https://npm.test/sub/": {"@sub": {authToken: "sub-token"}, "@empty": {}, "@list": {authToken: ["nope"]}},
  }), "env")).toEqual(expected);
  expect(parsePnpmAuth(parseYamlMap([
    "_auth: # credentials", "  https://registry.npmjs.org:", '    "@":', "      authToken: npm-token", '    "@org":',
    "      authToken: 'org-token' # comment", "    __proto__:", "      authToken: proto-token", "  https://npm.test/sub/:",
    '    "@sub":', "      authToken: sub-token", "",
  ].join("\n"))._auth, "config.yaml")).toEqual(expected);
  expect(parsePnpmAuth(undefined, "config.yaml")).toEqual({tokens: {}, registries: {}});
  expect(() => parsePnpmAuth("{", "env")).toThrow("Invalid _auth in env");
});

const catalogYaml = `packages:
  - "packages/*"

catalog:
  react: &react ^18.0.0
  'prismjs': "^1.0.0"  # pinned

catalogs:
  tools:
    typescript: ^4.9.5
  legacy:
    react: ^17.0.0
`.replaceAll("\n", "\r\n");

test("pnpmCatalogEntries", () => {
  expect([catalogYaml, "packages:\n  - \"packages/*\"\n", "catalog: {react: ^18, vue: '~3'}\n", "catalogs: {web: {react: ^18}}\n"]
    .map(yaml => Array.from(pnpmCatalogEntries(yaml), ({type, name, value}) => [type, name, value]))).toEqual([
    [["catalog", "react", "^18.0.0"], ["catalog", "prismjs", "^1.0.0"], ["catalogs.tools", "typescript", "^4.9.5"], ["catalogs.legacy", "react", "^17.0.0"]],
    [],
    [["catalog", "react", "^18"], ["catalog", "vue", "~3"]],
    [["catalogs.web", "react", "^18"]],
  ]);
});

test("updatePnpmWorkspace", () => {
  expect(updatePnpmWorkspace(catalogYaml, {
    [`catalog${fieldSep}react`]: {old: "^18.0.0", new: "^19.1.0"},
    [`catalog${fieldSep}prismjs`]: {old: "^1.0.0", new: "^1.30.0"},
    [`catalogs.tools${fieldSep}typescript`]: {old: "^4.9.5", new: "^5.9.2"},
    [`catalogs.legacy${fieldSep}react`]: {old: "^16.0.0", new: "^19.1.0"},
  })).toBe(catalogYaml.replace("&react ^18.0.0", "&react ^19.1.0").replace('"^1.0.0"', '"^1.30.0"').replace("^4.9.5", "^5.9.2"));
  expect(updatePnpmWorkspace(catalogYaml, {})).toBe(catalogYaml);
  expect(updatePnpmWorkspace("catalog: {react: ^18, vue: ~3}\n", {
    [`catalog${fieldSep}react`]: {old: "^18", new: "^19.1.0"},
    [`catalog${fieldSep}vue`]: {old: "~3", new: "~4.2"},
  })).toBe("catalog: {react: ^19.1.0, vue: ~4.2}\n");
});

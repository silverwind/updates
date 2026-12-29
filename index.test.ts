import {execFile} from "node:child_process";
import {AsyncLocalStorage} from "node:async_hooks";
import {createServer, type IncomingMessage} from "node:http";
import {basename, dirname, join, parse, relative} from "node:path";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import {readFile, rm} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {tmpdir} from "node:os";
import {env, platform, versions} from "node:process";
import {gzip, gzipSync, constants} from "node:zlib";
import {format, promisify} from "node:util";
import {Readable} from "node:stream";
import type {AddressInfo} from "node:net";
import {satisfies} from "./utils/semver.ts";
import {forgeDirs, getOrSet} from "./utils/utils.ts";
import {updates} from "./api.ts";
import {parseCliArgs, resolveConfig, runCli} from "./cli.ts";
import type {UpdatesOptions} from "./api.ts";
import {rejection, sequential, withEnv} from "./utils/testing.ts";

const execFileAsync = promisify(execFile);
const cliStderr = new AsyncLocalStorage<(text: string) => void>();
const realConsoleError = console.error;
console.error = (...args) => {
  const write = cliStderr.getStore();
  if (write) write(`${format(...args)}\n`);
  else realConsoleError(...args);
};

const realFetch = globalThis.fetch;

const gzipOptions = {level: constants.Z_BEST_SPEED};
const fixture = (path: string) => join(import.meta.dirname, "fixtures", path);
const read = (...paths: Array<string>) => readFileSync(join(...paths), "utf8");
const lines = (...rows: Array<string>) => `${rows.join("\n")}\n`;
const testFile = fixture("npm-test/package.json");
const emptyFile = fixture("npm-empty/package.json");
const uvFile = fixture("uv/pyproject.toml");
const goFile = fixture("go/go.mod");
const goPreFile = fixture("go-prerelease/go.mod");
const actionsDir = fixture("actions/.github/workflows");
const composeFixture = fixture("docker/docker-compose.yaml");
const dockerActionsDir = fixture("docker-actions/.github/workflows");
const pnpmWorkspaceFile = fixture("pnpm-workspace/pnpm-workspace.yaml");
const testPkg = JSON.parse(read(testFile));
const testDir = mkdtempSync(join(tmpdir(), "updates-"));
const originalXdgConfigHome = env.XDG_CONFIG_HOME;
const sourceScript = join(import.meta.dirname, "index.ts");
const script = join(import.meta.dirname, "dist/index.js");

type RouteHandler = (req: any, res: any) => void;
const routes = new Map<string, RouteHandler>();
const requestedUrls: Array<string> = [];
const mockServer = createServer((req, res) => {
  requestedUrls.push(req.url!);
  (res as any).send = (data: Buffer) => {
    res.setHeader("Content-Encoding", "gzip");
    res.end(data);
  };
  try {
    const handler = routes.get(req.url!.split("?")[0]);
    if (!handler) res.writeHead(404).end();
    else if (handler(req, res) as unknown) throw new Error("route handler returned a promise; it must be synchronous");
  } catch (err) {
    res.statusCode = 500;
    res.end(String(err));
  }
});
await new Promise<void>(resolve => mockServer.listen(0, "127.0.0.1", resolve));
const mockUrl = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;
const [npmUrl, githubUrl, pypiUrl, jsrUrl, goProxyUrl, cargoUrl, dockerUrl] =
  ["npm", "github", "pypi", "jsr", "go", "cargo", "docker"].map(prefix => `${mockUrl}/${prefix}/`);
const apiUrls = {registry: npmUrl, forgeapi: githubUrl, pypiapi: pypiUrl, jsrapi: jsrUrl, goproxy: goProxyUrl, cargoapi: cargoUrl, dockerapi: dockerUrl};
globalThis.fetch = ((input: any, init?: any) => {
  const url = String(input?.url ?? input);
  const mockedUrl = url.replace("https://api.github.com/repos/o/", () => `${githubUrl}repos/o/`)
    .replace("https://code.forgejo.org/", () => `${mockUrl}/forgejo/`)
    .replace("https://[2001:db8::1]:5000/", () => `${mockUrl}/ipv6/`);
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost)[:/]/.test(mockedUrl)) throw new Error(`test attempted a non-mocked network request to ${url}`);
  return realFetch(mockedUrl === url ? input : mockedUrl, init);
}) as typeof fetch;
const apiArgs = ["--no-cache", ...Object.entries(apiUrls).flatMap(([name, url]) => [`--${name}`, url])];
const apiOpts = (options: UpdatesOptions = {}): UpdatesOptions => ({files: [testFile], noCache: true, ...apiUrls, ...options});
const npmUpdates = async (options: UpdatesOptions = {}) => (await updates(apiOpts(options))).results.npm.dependencies;
writeFileSync(join(testDir, ".npmrc"), `registry=${npmUrl}\nsave-exact=false`);
writeFileSync(join(testDir, "package.json"), JSON.stringify(testPkg, null, 2));

function lazyRoute(path: string, body: () => unknown) {
  let gz: Buffer | undefined;
  routes.set(path, (_, res) => res.send(gz ??= gzipSync(JSON.stringify(body()), gzipOptions)));
}

beforeAll(async () => {
  env.XDG_CONFIG_HOME = join(testDir, "xdg");
  const fixtureText = (path: string) => readFile(fixture(path), "utf8");
  await Promise.all(readdirSync(fixture("npm")).map(async file => {
    const urlName = parse(file).name;
    const doc = JSON.parse(await fixtureText(`npm/${file}`));
    const gzips = new Map<string, Buffer>();
    routes.set(`/npm/${urlName}`, (req, res) => {
      const flavor = req.headers.accept?.includes("application/vnd.npm.install-v1+json") ? "abbrev" : "full";
      res.send(getOrSet(gzips, flavor, () => gzipSync(JSON.stringify({...doc, time: flavor === "abbrev" ? undefined : doc.time}), gzipOptions)));
    });
    for (const [version, versionDoc] of Object.entries(doc.versions || {})) {
      lazyRoute(`/npm/${urlName}/${version}`, () => urlName === "noty" && version === "3.1.4" ? versionDoc : {
        ...(versionDoc as object), _npmOperationalInternal: {tmp: `tmp/${urlName}_${version}_${Date.parse(doc.time?.[version] || "2024-01-01") || 0}_0`},
      });
    }
  }));

  const goLatest = (version: string, time: string) => JSON.stringify({Version: version, Time: time});
  const cargoIndex = (name: string, vers: string) => JSON.stringify({name, vers, yanked: false, pubtime: "2025-01-15T12:00:00Z"});
  const dockerTags = (...tags: Array<[string, string]>) =>
    JSON.stringify({count: tags.length, results: tags.map(([name, pushed]) => ({name, tag_last_pushed: pushed}))});
  const staticRoutes: Array<[string, string | Promise<string>]> = [
    ...readdirSync(fixture("pypi")).map((file): [string, Promise<string>] =>
      [`/pypi/pypi/${parse(file).name.toLowerCase().replace(/[-_.]+/g, "-")}/json`, fixtureText(`pypi/${file}`)]),
    ...readdirSync(fixture("jsr")).map((file): [string, Promise<string>] =>
      [`/jsr/${parse(file).name.replace("__", "/")}/meta.json`, fixtureText(`jsr/${file}`)]),
    ["/github/repos/silverwind/updates/commits", fixtureText("github/updates-commits.json")],
    ["/github/repos/actions/checkout/tags", fixtureText("github/actions-checkout-tags.json")],
    ["/github/repos/actions/setup-node/tags", fixtureText("github/actions-setup-node-tags.json")],
    ["/github/repos/actions/checkout/git/commits/cccc000000000000000000000000000000000011", fixtureText("github/actions-checkout-commit-v10.0.1.json")],
    ["/github/repos/actions/setup-node/git/commits/bbbb000000000000000000000000000000000010", fixtureText("github/actions-setup-node-commit-v10.json")],
    ["/github/repos/actions/checkout/branches/main", JSON.stringify({commit: {sha: "aaaa000000000000000000000000000000000001"}})],
    ["/github/repos/actions/checkout/branches/release", JSON.stringify({commit: {sha: "bbbb000000000000000000000000000000000002"}})],
    ["/github/repos/tj-actions/changed-files/tags", "[]"],
    ["/docker/v2/repositories/library/node/tags", fixtureText("docker/node-tags.json")],
    ["/docker/v2/repositories/library/noty/tags", fixtureText("docker/node-tags.json")],
    ["/docker/v2/repositories/library/postgres/tags", fixtureText("docker/postgres-tags.json")],
    ["/docker/v2/repositories/library/redis/tags", fixtureText("docker/redis-tags.json")],
    ["/docker/v2/repositories/koalaman/shellcheck/tags", dockerTags(["v0.11.0", "2025-01-01T00:00:00Z"], ["v0.12.0", "2025-06-01T00:00:00Z"])],
    ["/docker/v2/repositories/koalaman/shellcheck/tags/v0.12.0", JSON.stringify({digest: "sha256:list-new"})],
    ["/docker/v2/repositories/example/image/tags", dockerTags(["1.0", "2025-01-01T00:00:00Z"], ["1.1", "2025-06-01T00:00:00Z"])],
    ["/docker/v2/repositories/example/makeallowed/tags",
      dockerTags(["1.0", "2025-01-01T00:00:00Z"], ["1.1", "2025-03-01T00:00:00Z"], ["2.0", "2025-06-01T00:00:00Z"])],
    ["/cargo/se/rd/serde", fixtureText("cargo/serde-index.ndjson")],
    ["/cargo/to/ki/tokio", cargoIndex("tokio", "1.35.0")],
    ["/cargo/ra/nd/rand", cargoIndex("rand", "0.9.0")],
    ["/cargo/se/rd/serde_json", cargoIndex("serde_json", "1.0.120")],
    ["/go/github.com/google/uuid/@latest", goLatest("v1.6.0", "2024-06-13T02:52:04Z")],
    ["/go/github.com/google/uuid/v2/@latest", goLatest("v2.0.0-20260217135312-8c5a7de9ffa1", "2026-02-17T13:53:12Z")],
    ["/go/github.com/google/go-github/v70/@latest", goLatest("v70.0.0", "2024-11-29T00:00:00Z")],
    ...Array.from({length: 12}, (_, index): [string, string] =>
      [`/go/github.com/google/go-github/v${index + 71}/@latest`, goLatest(`v${index + 71}.0.0`, "2025-01-01T00:00:00Z")]),
    ["/go/github.com/example/testpkg/@latest", goLatest("v1.0.0", "2024-01-01T00:00:00Z")],
    ["/go/github.com/example/testpkg/v2/@latest", goLatest("v2.0.0", "2025-01-01T00:00:00Z")],
    ["/go/github.com/example/prerelpkg/@latest", goLatest("v1.1.0-rc.1", "2025-06-01T00:00:00Z")],
    ["/go/gitea.com/gitea/act/@latest", goLatest("v0.261.7", "2025-06-01T00:00:00Z")],
    ["/go/github.com/example/pseudopkg/@latest", goLatest("v0.4.1", "2023-06-01T00:00:00Z")],
    ["/go/github.com/example/pseudoupd/@latest", goLatest("v1.5.0", "2025-06-01T00:00:00Z")],
    ["/go/github.com/example/makeallowed/@latest", goLatest("v1.1.0", "2025-01-01T00:00:00Z")],
    ["/go/github.com/example/makeallowed/v2/@latest", goLatest("v2.0.0", "2025-06-01T00:00:00Z")],
    ["/go/github.com/example/listonly/@v/list", "v1.0.0\nv1.2.0\nv1.3.0-rc.1\n"],
    ["/go/github.com/example/listonly/@v/v1.2.0.info", goLatest("v1.2.0", "2025-03-01T00:00:00Z")],
    ["/go/github.com/example/listtime/@v/list", "v1.0.0 2024-01-01T00:00:00Z\nv1.1.0 2024-06-01T00:00:00Z\n"],
  ];
  await Promise.all(staticRoutes.map(async ([path, body]) => {
    const gz = await promisify(gzip)(await body, gzipOptions);
    routes.set(path, (_, res) => res.send(gz));
  }));
  routes.set("/docker/v2/repositories/example/broken/tags", (_, res) => { res.writeHead(500).end(); });
  routes.set("/github/user", (req, res) => {
    res.writeHead(req.headers.authorization === "Bearer tok" ? 200 : 401).end(JSON.stringify({login: "someone"}));
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
  if (originalXdgConfigHome === undefined) delete env.XDG_CONFIG_HOME;
  else env.XDG_CONFIG_HOME = originalXdgConfigHome;
  await Promise.all([rm(testDir, {recursive: true}), new Promise(resolve => mockServer.close(resolve))]);
});

async function runCliExec(argv: Array<string>): Promise<Record<string, any>> {
  const {args, positionals} = parseCliArgs(argv);
  const output = await updates({...(await resolveConfig(args, positionals)), noCache: true});
  return {...(output.message ? {message: output.message} : {results: output.results}), ...(output.errors?.length && {errors: output.errors})};
}

async function captureCli(argv: Array<string>, stdin?: Readable, moduleUrl = pathToFileURL(sourceScript).href) {
  let stdout = "";
  let stderr = "";
  const exitCode = await cliStderr.run(text => { stderr += text; }, () =>
    runCli(argv, {stdout: text => { stdout += text; }, stdoutIsTTY: false, stdin, moduleUrl}, false));
  return {stdout, stderr, exitCode};
}

type Row = [mode: string, type: string, name: string, dependency: Record<string, string>];
const dep = (info: string, newVersion: string, old: string) => ({info, new: newVersion, old});

function dependencyRows(results: Record<string, Record<string, Record<string, Record<string, string>>>>): Array<Row> {
  const key = ([mode, type, name]: Row) => `${mode}\0${type}\0${name}`;
  return Object.entries(results).flatMap(([mode, types]) => Object.entries(types).flatMap(([type, dependencies]) =>
    Object.entries(dependencies).map(([name, {age: _age, ...dependency}]): Row => [mode, type, name, dependency])))
    .sort((left, right) => key(left) < key(right) ? -1 : 1);
}

async function makeTest(args: string) {
  const argv = args.split(" ");
  const {results} = await runCliExec([...argv, "-c", ...apiArgs, ...(argv.includes("-f") ? [] : ["-f", join(testDir, "package.json")])]);
  return results && dependencyRows(results);
}

function writeTree(name: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(testDir, `${name}-`));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), {recursive: true});
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function copyFixture(name: string) {
  const dir = mkdtempSync(join(testDir, `${name}-`));
  cpSync(fixture(name), dir, {recursive: true});
  return dir;
}

sequential("login verifies and stores tokens, logout removes them", {concurrent: false}, async () => {
  const path = join(env.XDG_CONFIG_HOME!, "updates", "tokens.json");
  const login = (token: string) => captureCli(["--login", "github.com", "--forgeapi", githubUrl], Readable.from([`${token}\n`]));
  expect(await login("bad")).toEqual({stdout: "token for github.com was rejected\n", stderr: "", exitCode: 1});
  expect(existsSync(path)).toBe(false);
  expect(await login("tok")).toEqual({stdout: "stored token for github.com (someone)\n", stderr: "", exitCode: 0});
  expect(JSON.parse(read(path))).toEqual({"github.com": "tok"});
  expect(statSync(path).mode & 0o777).toBe(platform === "win32" ? 0o666 : 0o600);
  expect(await captureCli(["--logout", "github.com"])).toEqual({stdout: "removed token for github.com\n", stderr: "", exitCode: 0});
  expect(await captureCli(["--logout", "github.com"])).toEqual({stdout: "no stored token for github.com\n", stderr: "", exitCode: 1});
});

test("text output lists every dep, one row per version across sections", async () => {
  const {stdout, stderr} = await captureCli(["-n", ...apiArgs, "-f", testFile]);
  expect(stderr).toEqual("");
  expect(stdout).toContain("prismjs");
  expect(stdout).toContain("https://github.com/silverwind/updates");
  expect(stdout.split("\n").filter(line => line.includes("@babel/preset-env"))).toHaveLength(3);
  expect(stdout).toContain("~6.0.0 || ~7.11.5");
});

test("version info fallback", async () => {
  const {noty} = (await runCliExec(["-j", "-n", ...apiArgs, "-f", testFile, "-i", "noty"])).results.npm.dependencies;
  expect(noty.new).toBe("3.1.4");
  expect(noty.age).toBeTruthy();
});

test("version resolves the source and built package layouts", async () => {
  const dir = writeTree("version-layouts", {
    "package.json": JSON.stringify({version: "wrong"}),
    "updates/package.json": JSON.stringify({version: "1.2.3", type: "module"}),
  });
  for (const entry of [join(dir, "updates", "index.ts"), join(dir, "updates", "dist", "index.ts")]) {
    expect(await captureCli(["--version"], undefined, pathToFileURL(entry).href)).toMatchObject({stdout: "1.2.3\n", stderr: ""});
  }
});

test("empty", async () => {
  const {stdout, stderr} = await captureCli(["-n", ...apiArgs, "-f", emptyFile]);
  expect(stderr).toEqual("");
  expect(stdout).toContain("No dependencies");
});

test("npm alias resolves the aliased package, and a second run is a no-op", async () => {
  const dir = writeTree("npm-alias", {
    "package.json": JSON.stringify({dependencies: {
      "package-matched": "npm:gulp-sourcemaps@^2.0.0",
      "dep-matched": "npm:gulp-sourcemaps@^2.0.0",
      "tagged": "npm:gulp-sourcemaps@latest",
    }}, null, 2),
    "renovate.json": JSON.stringify({packageRules: [
      {matchPackageNames: ["gulp-sourcemaps"], allowedVersions: "<=2.5.2"},
      {matchDepNames: ["dep-matched"], allowedVersions: "<=2.4.1"},
    ]}),
  });
  const run = () => updates({files: [join(dir, "package.json")], registry: npmUrl, update: true, color: false, noCache: true,
    cooldown: "999999d", overrides: [{include: ["gulp-sourcemaps"], cooldown: 0}]});
  const {dependencies} = (await run()).results.npm;
  expect(dependencies["package-matched"]).toMatchObject({old: "npm:gulp-sourcemaps@^2.0.0", new: "npm:gulp-sourcemaps@^2.5.2"});
  expect(dependencies["dep-matched"]).toMatchObject({old: "npm:gulp-sourcemaps@^2.0.0", new: "npm:gulp-sourcemaps@^2.4.1"});
  expect(dependencies.tagged).toBeUndefined();
  const written = read(dir, "package.json");
  expect(JSON.parse(written).dependencies).toMatchObject({
    "package-matched": "npm:gulp-sourcemaps@^2.5.2",
    "dep-matched": "npm:gulp-sourcemaps@^2.4.1",
  });
  await run();
  expect(read(dir, "package.json")).toBe(written);
});

test.each([
  ["@std/semver", "npm:@jsr/std__semver@^0.224.0"],
  ["@std/semver", "jsr:^0.224.0"],
  ["semver", "npm:@jsr/std__semver@^0.224.0"],
])("JSR %s at %s keeps its range operator", async (name, value) => {
  const file = join(writeTree("jsr-range", {"package.json": JSON.stringify({dependencies: {[name]: value}})}), "package.json");
  expect((await updates(apiOpts({files: [file], exclude: ["@std/semver"]}))).results).toEqual({});
  const output = await updates(apiOpts({files: [file], update: true}));
  expect(output.errors).toBeUndefined();
  expect(output.results.npm.dependencies[name]).toMatchObject({old: "^0.224.0", new: "^1.0.8"});
  expect(JSON.parse(read(file)).dependencies[name]).toBe(value.replace("^0.224.0", "^1.0.8"));
});

test("piped output stays colored with -c, on stdout and on -V stderr, and parseable with -u -j", async () => {
  const pkgPath = join(writeTree("stdout-flags", {"package.json": JSON.stringify({dependencies: {prismjs: "1.0.0"}})}), "package.json");
  const {stdout: colored, stderr: verbose} = await captureCli(["-c", "-V", ...apiArgs, "-f", pkgPath]);
  expect(colored).toContain("\u001b[");
  expect(verbose).toContain("\u001b[");
  const {stdout: json} = await captureCli(["-u", "-j", ...apiArgs, "-f", pkgPath]);
  expect(JSON.parse(json).results.npm.dependencies.prismjs.new).toBe("1.17.1");
});

test("npm override paths printing alike share a row", async () => {
  const file = join(writeTree("override-labels", {"package.json": JSON.stringify({overrides: {"a.b": {prismjs: "1.0.0"}, a: {b: {prismjs: "1.0.0"}}}})}),
    "package.json");
  expect(Object.keys((await updates(apiOpts({files: [file]}))).results.npm.overrides)).toEqual(["prismjs:overrides.a.b.prismjs"]);
});

test.skipIf(Boolean(versions.bun))("global", async () => {
  const bin = join(testDir, "global", ...(platform === "win32" ? ["updates.cmd"] : ["bin", "updates"]));
  mkdirSync(dirname(bin), {recursive: true});
  if (platform === "win32") writeFileSync(bin, `@node "${script}" %*\r\n`);
  else symlinkSync(script, bin);
  const {stdout, stderr} = await execFileAsync(bin, ["-n", ...apiArgs, "-f", testFile], {shell: platform === "win32"});
  expect(stderr).toEqual("");
  expect(stdout).toContain("prismjs");
  expect(stdout).toContain("https://github.com/silverwind/updates");
});

const latestRows: Array<Row> = [
  ["npm", "dependencies", "@babel/preset-env", dep("https://github.com/babel/babel/tree/HEAD/packages/babel-preset-env", "7.11.5", "7.0.0")],
  ["npm", "dependencies", "eslint-plugin-storybook", dep("https://github.com/storybookjs/storybook/tree/HEAD/code/lib/eslint-plugin", "10.0.0-beta.6", "10.0.0-beta.5")],
  ["npm", "dependencies", "gulp-sourcemaps", dep("https://github.com/gulp-sourcemaps/gulp-sourcemaps", "2.6.5", "2.0.0")],
  ["npm", "dependencies", "html-webpack-plugin", dep("https://github.com/jantimon/html-webpack-plugin", "4.0.0-beta.11", "4.0.0-alpha.2")],
  ["npm", "dependencies", "jpeg-buffer-orientation", dep("https://github.com/fisker/jpeg-buffer-orientation", "2.0.3", "0.0.0")],
  ["npm", "dependencies", "noty", dep("https://github.com/needim/noty", "3.1.4", "3.1.0")],
  ["npm", "dependencies", "prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "dependencies", "react", dep("https://github.com/facebook/react/tree/HEAD/packages/react", "18.2", "18.0")],
  ["npm", "dependencies", "styled-components", dep("https://github.com/styled-components/styled-components", "4.4.1", "2.5.0-1")],
  ["npm", "dependencies", "updates", dep("https://github.com/silverwind/updates", "537ccb7", "6941e05")],
  ["npm", "overrides", "noty", dep("https://github.com/needim/noty", "3.1.4", "3.1.0")],
  ["npm", "overrides", "prismjs:overrides.@babel/preset-env.prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "overrides", "prismjs:overrides.prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "packageManager", "npm", dep("https://github.com/npm/cli", "11.6.2", "11.6.0")],
  ["npm", "peerDependencies", "@babel/preset-env", dep("https://github.com/babel/babel/tree/HEAD/packages/babel-preset-env", "~6.0.0 || ~7.11.5", "~6.0.0")],
  ["npm", "peerDependencies", "typescript", dep("https://github.com/Microsoft/TypeScript", "^4 || ^5", "^4")],
  ["npm", "resolutions", "versions/updates", dep("https://github.com/silverwind/updates", "^10.0.0", "^1.0.0")],
];

const prereleaseRows: Array<Row> = [
  ["npm", "dependencies", "@babel/preset-env", dep("https://github.com/babel/babel/tree/HEAD/packages/babel-preset-env", "7.11.5", "7.0.0")],
  ["npm", "dependencies", "eslint-plugin-storybook", dep("https://github.com/storybookjs/storybook/tree/HEAD/code/lib/eslint-plugin", "10.0.0-beta.6", "10.0.0-beta.5")],
  ["npm", "dependencies", "gulp-sourcemaps", dep("https://github.com/gulp-sourcemaps/gulp-sourcemaps", "2.6.5", "2.0.0")],
  ["npm", "dependencies", "html-webpack-plugin", dep("https://github.com/jantimon/html-webpack-plugin", "4.0.0-beta.11", "4.0.0-alpha.2")],
  ["npm", "dependencies", "jpeg-buffer-orientation", dep("https://github.com/fisker/jpeg-buffer-orientation", "2.0.3", "0.0.0")],
  ["npm", "dependencies", "noty", dep("https://github.com/needim/noty", "3.2.0-beta", "3.1.0")],
  ["npm", "dependencies", "prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "dependencies", "react", dep("https://github.com/facebook/react/tree/HEAD/packages/react", "18.3.0-next-fecc288b7-20221025", "18.0")],
  ["npm", "dependencies", "styled-components", dep("https://github.com/styled-components/styled-components", "5.0.0-regexrehydrate", "2.5.0-1")],
  ["npm", "dependencies", "updates", dep("https://github.com/silverwind/updates", "537ccb7", "6941e05")],
  ["npm", "overrides", "noty", dep("https://github.com/needim/noty", "3.2.0-beta", "3.1.0")],
  ["npm", "overrides", "prismjs:overrides.@babel/preset-env.prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "overrides", "prismjs:overrides.prismjs", dep("https://github.com/LeaVerou/prism", "1.17.1", "1.0.0")],
  ["npm", "packageManager", "npm", dep("https://github.com/npm/cli", "11.6.2", "11.6.0")],
  ["npm", "peerDependencies", "@babel/preset-env", dep("https://github.com/babel/babel/tree/HEAD/packages/babel-preset-env", "~6.0.0 || ~7.11.5", "~6.0.0")],
  ["npm", "peerDependencies", "noty", dep("https://github.com/needim/noty", ">= 3.1 || >= 3.2.0-beta", ">= 3.1")],
  ["npm", "peerDependencies", "svgstore", dep("https://github.com/svgstore/svgstore", "^1.0.0 || ^2.0.0 || ^3.0.0-2", "^1.0.0 || ^2.0.0")],
  ["npm", "peerDependencies", "typescript", dep("https://github.com/Microsoft/TypeScript", "^4 || ^5.5.0-dev.20240601", "^4")],
  ["npm", "resolutions", "versions/updates", dep("https://github.com/silverwind/updates", "^10.0.0", "^1.0.0")],
];

const pick = (rows: Array<Row>, ...names: Array<string>) => rows.filter(row => names.includes(row[2]));

const goRows: Array<Row> = [
  ["go", "deps", "github.com/example/listonly", dep("https://github.com/example/listonly", "1.2.0", "1.0.0")],
  ["go", "deps", "github.com/example/listtime", dep("https://github.com/example/listtime", "1.1.0", "1.0.0")],
  ["go", "deps", "github.com/google/go-github/v70", dep("https://github.com/google/go-github", "82.0.0", "70.0.0")],
  ["go", "deps", "github.com/google/uuid", dep("https://github.com/google/uuid", "2.0.0-2026021", "1.5.0")],
];

const goPrereleaseRows: Array<Row> = [["go", "deps", "github.com/example/prerelpkg", dep("https://github.com/example/prerelpkg", "1.1.0-rc.1", "1.0.0")]];

test.each([
  ["latest", "-j", latestRows],
  ["prerelease", "-j -g -p", prereleaseRows],
  ["release", "-j -R", latestRows.filter(row => !["eslint-plugin-storybook", "html-webpack-plugin"].includes(row[2]))],
  ["release with allow-downgrade", "-j -R -d -i eslint-plugin-storybook", [
    ["npm", "dependencies", "eslint-plugin-storybook", dep("https://github.com/storybookjs/storybook/tree/HEAD/code/lib/eslint-plugin", "9.1.7", "10.0.0-beta.5")],
  ]],
  ["patch", "-j -P", [
    ["npm", "dependencies", "eslint-plugin-storybook", dep("https://github.com/storybookjs/storybook/tree/HEAD/code/lib/eslint-plugin", "10.0.0-beta.6", "10.0.0-beta.5")],
    ["npm", "dependencies", "gulp-sourcemaps", dep("https://github.com/floridoo/gulp-sourcemaps", "2.0.1", "2.0.0")],
    ["npm", "dependencies", "html-webpack-plugin", dep("https://github.com/jantimon/html-webpack-plugin", "4.0.0-beta.11", "4.0.0-alpha.2")],
    ["npm", "dependencies", "noty", dep("https://github.com/needim/noty", "3.1.4", "3.1.0")],
    ["npm", "dependencies", "updates", dep("https://github.com/silverwind/updates", "537ccb7", "6941e05")],
    ["npm", "overrides", "noty", dep("https://github.com/needim/noty", "3.1.4", "3.1.0")],
    ["npm", "packageManager", "npm", dep("https://github.com/npm/cli", "11.6.2", "11.6.0")],
    ["npm", "resolutions", "versions/updates", dep("https://github.com/silverwind/updates", "^1.0.6", "^1.0.0")],
  ]],
  ["include", "-j -i noty", pick(latestRows, "noty")],
  ["include regex", "-j -i /^noty/", pick(latestRows, "noty")],
  ["cooldown duration", "-j -i noty -C 12h", pick(latestRows, "noty")],
  ["packageManager", "-j -i npm", pick(latestRows, "npm")],
  ["overrides type", "-j -t overrides", latestRows.filter(row => row[1] === "overrides")],
  ["exclude and regex include select only matching packages", "-j -e gulp-sourcemaps -i /react/", pick(latestRows, "react")],
  ["glob include selects matching packages", "-j -i gulp*", pick(latestRows, "gulp-sourcemaps")],
  ["regex include and glob patch select matching packages", "-j -i /^gulp/ -P gulp*", [
    ["npm", "dependencies", "gulp-sourcemaps", dep("https://github.com/floridoo/gulp-sourcemaps", "2.0.1", "2.0.0")],
  ]],
  ["prerelease selection", "-j -i noty -p", pick(prereleaseRows, "noty")],
  ["a /regex/ greatest value applies to the packages it matches alone", "-j -i gulp-sourcemaps,noty -g /^gulp/", pick(latestRows, "gulp-sourcemaps", "noty")],
  ["a /regex/ prerelease value applies to the packages it matches alone", "-j -i gulp-sourcemaps,noty -p /^noty/", pick(prereleaseRows, "gulp-sourcemaps", "noty")],
  ["repeated multi-value flag survives swallowed flag recovery", "-j -i react -i -p", pick(prereleaseRows, "react")],
  ["repeated multi-value flag survives swallowed flag recovery when not last", "-j -i react -i -p -i gulp-sourcemaps", pick(prereleaseRows, "react", "gulp-sourcemaps")],
  ["jsr", `-j -f ${fixture("npm-jsr/package.json")}`, [
    ["npm", "dependencies", "@std/semver", dep("", "1.0.8", "1.0.5")],
    ["npm", "devDependencies", "@std/path", dep("", "1.0.8", "1.0.0")],
  ]],
  ["uv", `-j -f ${uvFile}`, [
    ["pypi", "dependency-groups.dev", "PyYAML", dep("https://github.com/yaml/pyyaml", "6.0", "1.0")],
    ["pypi", "dependency-groups.dev", "types-requests", dep("https://github.com/python/typeshed", "2.32.4.20250611", "2.32.0.20240622")],
    ["pypi", "project.dependencies", "djlint", dep("https://github.com/Riverside-Healthcare/djlint", "1.31.0", "1.30.0")],
    ["pypi", "project.dependencies", "ty", dep("https://github.com/astral-sh/ty", "0.0.1a19", "0.0.1a15")],
  ]],
  ["cargo", `-j -f ${fixture("cargo/Cargo.toml")}`, [
    ["cargo", "dependencies", "tokio", dep("https://crates.io/crates/tokio", "1.35", "1.0")],
    ["cargo", "dev-dependencies", "rand", dep("https://crates.io/crates/rand", "0.9", "0.8")],
    ["cargo", "target.cfg(unix).dependencies", "rand", dep("https://crates.io/crates/rand", "0.9", "0.8")],
  ]],
  ["go", `-j -f ${goFile}`, goRows],
  ["go indirect", `-j -f ${goFile} -I`, [
    ...goRows,
    ["go", "indirect", "github.com/example/testpkg", dep("https://github.com/example/testpkg", "2.0.0", "0.9.0")],
  ]],
  ["go prerelease is excluded by default", `-j -f ${goPreFile}`, undefined],
  ["go prerelease is enabled globally", `-j -f ${goPreFile} -p`, goPrereleaseRows],
  ["go prerelease is enabled per package", `-j -f ${goPreFile} -p github.com/example/prerelpkg`, goPrereleaseRows],
  ["go pseudo-version no downgrade", `-j -f ${fixture("go-pseudo/go.mod")}`, undefined],
])("%s", async (_name, args, expected) => {
  expect(await makeTest(args)).toEqual(expected);
});

test("invalid config", async () => {
  const {stdout, exitCode} = await captureCli(["-j", "-f", fixture("invalid-config/package.json"), "-c", ...apiArgs]);
  expect(exitCode).toBe(1);
  expect(stdout).toContain("updates.config.js");
  expect(stdout).toContain("Unable to parse");
});

test("go @v/list fallback takes a date off the list line when .info is absent", async () => {
  const {results} = await runCliExec(["-j", "-f", goFile, "-c", "--goproxy", goProxyUrl]);
  expect(results.go.deps["github.com/example/listtime"].age).toBeTruthy();
});

test("a fractional timeout does not throw a non-integer AbortSignal delay, a negative one is rejected on the cli and through the api", async () => {
  const {results} = await updates({files: [goFile], goproxy: goProxyUrl, timeout: 9999.4, color: false, noCache: true});
  expect(results?.go?.deps).toBeTruthy();
  expect((await rejection(runCliExec(["-T", "-5", ...apiArgs, "-f", testFile])))?.message).toMatch(/timeout/i);
  expect((await rejection(updates({files: [goFile], goproxy: goProxyUrl, timeout: -1, color: false, noCache: true})))?.message).toMatch(/invalid timeout/i);
});

test.each([
  [["-N", "a/**,{b,c}/**", "-X", "d/**"], {includePaths: ["a/**", "{b,c}/**"], excludePaths: ["d/**"]}],
  [["-n"], {color: false, noColor: true}],
  [["-c"], {color: true, noColor: false}],
  [["-c", "-n"], {color: false, noColor: true}],
])("cli flags %s reach the config", async (argv, expected) => {
  const {args, positionals} = parseCliArgs(argv);
  expect(await resolveConfig(args, positionals)).toMatchObject(expected);
});

test("an = joined value is not taken for a flag", () => {
  expect(parseCliArgs(["-i", "noty", "--exclude=-u"]).args).toEqual({include: ["noty"], exclude: ["-u"]});
});

test("go update", async () => {
  const dir = copyFixture("go-update");
  await runCliExec(["-u", "-f", join(dir, "go.mod"), "-c", "--goproxy", goProxyUrl]);
  const goMod = read(dir, "go.mod");
  expect(goMod.match(/github\.com\/google\/uuid\/v2 v2\.0\.0-20260217135312-8c5a7de9ffa1/g)).toHaveLength(4);
  expect(goMod).not.toContain("uuid v1.5.0");
  expect(goMod).not.toContain("go-github/v70");
  expect(goMod).toMatch(/github\.com\/google\/go-github\/v\d+ v\d+\.\d+\.\d+/);
  const main = read(dir, "main.go");
  expect(main).not.toContain("go-github/v70");
  expect(main).toMatch(/go-github\/v\d+\/github/);
});

test("go update v1 to v2", async () => {
  const dir = copyFixture("go-update-v2");
  await runCliExec(["-u", "-f", join(dir, "go.mod"), "-c", "--goproxy", goProxyUrl]);
  const goMod = read(dir, "go.mod");
  expect(goMod).toContain("github.com/example/testpkg/v2 v2.0.0");
  expect(goMod).not.toContain("testpkg v1.0.0");
  const main = read(dir, "main.go");
  expect(main).toContain(`"github.com/example/testpkg/v2"`);
  expect(main).toContain(`"github.com/example/testpkg/v2/sub"`);
  expect(main).not.toMatch(/"github\.com\/example\/testpkg"(?!\/v2)/);
});

test("go pseudo-version update rewrites the full version", async () => {
  const modPath = join(copyFixture("go-pseudo-update"), "go.mod");
  await updates({files: [modPath], goproxy: goProxyUrl, update: true, indirect: true, color: false, noCache: true});
  const updated = read(modPath);
  expect(updated).toContain("github.com/example/pseudoupd v1.5.0");
  expect(updated).not.toContain("20221128193559");
  expect(updated).not.toContain("754e69321358");
});

test("go mode bumps Makefile go install versions and rewrites paths on major bumps, printing full specs when only the path moves and short pseudo-version hashes in names, keeping its annotated lines", async () => {
  lazyRoute("/go/github.com/example/tool/@latest", () => ({Version: "v2.0.0+incompatible"}));
  lazyRoute("/go/github.com/example/tool/v2/@latest", () => ({Version: "v2.1.0"}));
  const dir = writeTree("make", {Makefile: lines(
    "UUID_PACKAGE ?= github.com/google/uuid@v1.4.0",
    "UUID_PSEUDO ?= github.com/google/uuid@v0.0.0-20221128193559-754e69321358",
    "TESTPKG_PACKAGE := github.com/example/testpkg@v1.0.0  # renovate: datasource=go",
    "TOOL := github.com/example/tool/cmd/tool@v2",
    "# DISABLED := github.com/example/testpkg@v0.5.0",
    "SOURCE := $(wildcard *.go)",
  )});
  const {results} = await updates({files: [join(dir, "Makefile")], goproxy: goProxyUrl, update: true, color: false, noCache: true});
  expect(Object.values(results.go)[0]).toMatchObject({
    "github.com/example/testpkg": {old: "v1.0.0", new: "v2.0.0"},
    "github.com/google/uuid:v0.0.0-20221128193559-754e693": {old: "v0.0.0-2022112", new: "v2.0.0-2026021"},
    "github.com/example/tool/cmd/tool": {old: "github.com/example/tool/cmd/tool@v2", new: "github.com/example/tool/v2/cmd/tool@v2"},
  });
  expect(Object.keys(results)).toEqual(["go"]);
  expect(read(dir, "Makefile")).toBe(lines(
    "UUID_PACKAGE ?= github.com/google/uuid/v2@v2.0.0-20260217135312-8c5a7de9ffa1",
    "UUID_PSEUDO ?= github.com/google/uuid/v2@v2.0.0-20260217135312-8c5a7de9ffa1",
    "TESTPKG_PACKAGE := github.com/example/testpkg/v2@v2.0.0  # renovate: datasource=go",
    "TOOL := github.com/example/tool/v2/cmd/tool@v2",
    "# DISABLED := github.com/example/testpkg@v0.5.0",
    "SOURCE := $(wildcard *.go)",
  ));
});

test("auto-discovery finds a Makefile once on a case-insensitive filesystem", async () => {
  const dir = writeTree("make-discovery", {Makefile: "UUID_PACKAGE ?= github.com/google/uuid@v1.4.0\n"});
  const {results} = await runCliExec(["-j", "-x", "-M", "go", ...apiArgs, "-f", dir]);
  expect(Object.keys(results.go).map(file => basename(file))).toEqual(["Makefile"]);
});

test("auto-discovery finds tracked and untracked files at any depth, skipping gitignored ones unless passed and excluded paths", async () => {
  const makefile = "UUID_PACKAGE ?= github.com/google/uuid@v1.4.0\n";
  const dir = realpathSync.native(writeTree("discovery", {
    "Makefile": makefile, "tools/tools.mk": makefile, "deep/er/Makefile": makefile, "node_modules/pkg/Makefile": makefile,
    "untracked/Makefile": makefile, "gitignored/Makefile": makefile, "svc/app.Dockerfile": "FROM node:18\n", ".gitignore": "gitignored/\n",
  }));
  await execFileAsync("git", ["init", "-q"], {cwd: dir});
  await execFileAsync("git", ["add", ".", ":!untracked"], {cwd: dir});
  const discovered = async (options: UpdatesOptions) => Object.values((await updates(apiOpts({files: [dir], modes: ["go", "docker"], ...options}))).results)
    .flatMap(Object.keys).map(file => relative(dir, file).replaceAll("\\", "/")).sort();
  expect(await discovered({})).toEqual(["Makefile", "deep/er/Makefile", "svc/app.Dockerfile", "tools/tools.mk", "untracked/Makefile"]);
  expect(await discovered({excludePaths: ["deep/**"]})).toEqual([
    "Makefile", "node_modules/pkg/Makefile", "svc/app.Dockerfile", "tools/tools.mk", "untracked/Makefile",
  ]);
  expect(await discovered({includePaths: ["tools/**"]})).toEqual(["tools/tools.mk"]);
  expect(await discovered({files: [join(dir, "gitignored")]})).toEqual(["gitignored/Makefile"]);
  expect(await discovered({files: [join(dir, "gitignored/Makefile")]})).toEqual(["gitignored/Makefile"]);
});

test("docker mode bumps image tags and re-resolves digests in Makefiles", async () => {
  const dir = writeTree("make-docker", {Makefile: lines(
    `SHELLCHECK_IMAGE ?= docker.io/koalaman/shellcheck:v0.11.0@sha256:${"a".repeat(64)}  # renovate: datasource=docker`,
    "PLAIN := koalaman/shellcheck:v0.11.0",
    "TEST_MYSQL_HOST ?= mysql:3306",
  )});
  await updates({files: [join(dir, "Makefile")], dockerapi: dockerUrl, update: true, color: false, noCache: true});
  expect(read(dir, "Makefile")).toBe(lines(
    "SHELLCHECK_IMAGE ?= docker.io/koalaman/shellcheck:v0.12.0@sha256:list-new  # renovate: datasource=docker",
    "PLAIN := koalaman/shellcheck:v0.12.0",
    "TEST_MYSQL_HOST ?= mysql:3306",
  ));
});

test("docker mode bumps a shell script *_IMAGE image and its digest on another registry after its token challenge, under cooldown dated by image metadata, but not a plain variable", async () => {
  const registry = mockUrl.replace("http://", "");
  const [oldDigest, newDigest] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  const challenge = {"www-authenticate": `Bearer realm="${mockUrl}/registry-token",service="test"`};
  const authorized = (req: IncomingMessage) => req.headers.authorization === "Bearer pull-token";
  const registryRoute = (path: string, respond: (req: IncomingMessage, res: any) => void) => routes.set(`/v2/o/tool/${path}`, (req, res) => {
    if (authorized(req)) respond(req, res);
    else res.writeHead(401, challenge).end();
  });
  const json = (body: unknown) => (_req: IncomingMessage, res: any) => { res.end(JSON.stringify(body)); };
  routes.set("/registry-token", (_req, res) => { res.end(JSON.stringify({token: "pull-token"})); });
  registryRoute("tags/list", json({tags: ["1.0.0", "1.1.0", "1.2.0", "latest"]}));
  registryRoute("manifests/1.2.0", json({annotations: {"org.opencontainers.image.created": new Date().toISOString()}}));
  registryRoute("manifests/1.1.0", (req, res) => {
    if (req.method === "HEAD") res.writeHead(200, {"docker-content-digest": newDigest}).end();
    else res.end(JSON.stringify({manifests: [{platform: {os: "unknown"}, digest: "sha256:attestation"}, {platform: {os: "linux"}, digest: "sha256:image"}]}));
  });
  registryRoute("manifests/sha256:image", json({config: {digest: "sha256:config"}}));
  registryRoute("blobs/sha256:config", json({created: "2024-01-01T00:00:00Z"}));
  const dir = writeTree("registry-image", {"build.sh": lines(`TOOL_IMAGE="${registry}/o/tool:1.0.0@${oldDigest}"`, `MIRROR=${registry}/o/tool:1.0.0`)});
  await updates({files: [join(dir, "build.sh")], modes: ["docker"], update: true, color: false, noCache: true, cooldown: "3d"});
  expect(read(dir, "build.sh")).toBe(lines(`TOOL_IMAGE="${registry}/o/tool:1.1.0@${newDigest}"`, `MIRROR=${registry}/o/tool:1.0.0`));
});

test("go and docker modes bump discovered Makefiles and shell scripts alike, leaving current, unresolvable, excluded and failed values untouched", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const tools = [
    "github.com/example/testpkg/v2@v2.0.0", "github.com/example/pseudoupd@v1", "github.com/example/missing@v1.0.0",
    "github.com/example/excluded@v1.0.0",
  ].join(" ");
  const images = `example/makeallowed:1.0@${digest} example/broken:1.0`;
  const dir = writeTree("shell", {
    "Makefile": lines("TOOL ?= github.com/example/testpkg@v1.0.0", "IMAGE := example/image:1.0"),
    "build.sh": lines(
      `TOOL="\${TOOL:-github.com/example/testpkg@v1.0.0}"`,
      "export IMAGE=example/image:1.0",
      `TOOLS=(github.com/example/testpkg@v1.0.0 ${tools})`,
      `IMAGES=(example/image:1.0 ${images})`,
    ),
    "noop.sh": "echo done\n",
  });
  const {results, errors} = await updates({
    files: [dir], modes: ["go", "docker"], exclude: ["github.com/example/excluded"], goproxy: goProxyUrl, dockerapi: dockerUrl,
    update: true, color: false, noCache: true,
  });
  expect(Object.fromEntries(Object.entries(results).map(([mode, files]) => [mode, Object.keys(files).map(file => basename(file)).sort()])))
    .toEqual({go: ["Makefile", "build.sh"], docker: ["Makefile", "build.sh"]});
  expect(Object.values(results.go).flatMap(Object.keys)).not.toContain("github.com/example/pseudoupd");
  expect(errors!.map(({mode, name}) => [mode, name])).toEqual([["docker", "example/broken"]]);
  expect(read(dir, "Makefile")).toBe(lines("TOOL ?= github.com/example/testpkg/v2@v2.0.0", "IMAGE := example/image:1.1"));
  expect(read(dir, "build.sh")).toBe(lines(
    `TOOL="\${TOOL:-github.com/example/testpkg/v2@v2.0.0}"`,
    "export IMAGE=example/image:1.1",
    `TOOLS=(github.com/example/testpkg/v2@v2.0.0 ${tools})`,
    `IMAGES=(example/image:1.1 ${images})`,
  ));
});

test("Makefile allowedVersions falls back to the highest allowed candidate", async () => {
  const dir = writeTree("make-allowed", {
    "Makefile": lines("TOOL := github.com/example/makeallowed/cmd/tool@v1.0.0", "IMAGE := example/makeallowed:1.0"),
    "renovate.json": JSON.stringify({packageRules: [
      {matchPackageNames: ["github.com/example/makeallowed/cmd/tool"], allowedVersions: "<2"},
      {matchPackageNames: ["example/makeallowed"], allowedVersions: "<2"},
    ]}),
  });
  await updates({files: [join(dir, "Makefile")], goproxy: goProxyUrl, dockerapi: dockerUrl, update: true, color: false, noCache: true});
  expect(read(dir, "Makefile")).toBe(lines("TOOL := github.com/example/makeallowed/cmd/tool@v1.1.0", "IMAGE := example/makeallowed:1.1"));
});

test("annotations respect native ownership, lookup identity, versioning, cooldowns and write validation across datasource modes", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const release = (tag: string, prerelease = false) => ({tag_name: tag, prerelease});
  lazyRoute("/github/repos/o/annotated/releases", () => [release("v3-init"), release("v2.0.0-rc.1", true), release("v1.8.0")]);
  lazyRoute("/forgejo/api/v1/repos/o/annotated/releases", () => [release("v9.0.0$(id)"), release("v1.8.0")]);
  lazyRoute("/npm/annotated-newline", () => ({name: "annotated-newline", "dist-tags": {latest: "2.0.0\n"}, versions: {"1.0.0": {}, "2.0.0\n": {}}}));
  const input = {
    ".github/workflows/ci.yml": lines(
      "env:",
      "  PRISM_VERSION: 1.15.0 # renovate: datasource=npm depName=prismjs",
      `  TEST_IMAGE: koalaman/shellcheck:v0.11.0@${digest} # renovate: datasource=docker`,
      "  GH_VERSION: 1.7.0 # renovate: datasource=github-releases depName=o/annotated extractVersion=^v(?<version>.+)$",
      "  RNA_VERSION: v1.7.3 # updates: datasource=forgejo-releases depName=o/annotated registryUrl=https://code.forgejo.org",
      "jobs:",
      "  test:",
      "    container:",
      "      image: koalaman/shellcheck:v0.11.0 # renovate: datasource=docker",
    ),
    "Makefile": lines(
      "SHELLCHECK_IMAGE := koalaman/shellcheck:v0.11.0",
      "# renovate: datasource=docker depName=koalaman/shellcheck",
      "SHELLCHECK_VERSION := v0.11.0",
      "# renovate: datasource=go packageName=github.com/example/testpkg/cmd/tool",
      "TESTPKG_VERSION := v0.9.0",
    ),
    "versions.env": lines(
      "# renovate: datasource=crate lookupName=tokio",
      "TOKIO_VERSION=1.30.0",
      "PRISM_VERSION=1.15.0 # renovate: datasource=npm depName=prismjs allowedVersions=<1.16",
      "HTTP_VERSION=1.7.0 # updates: datasource=github-releases depName=o/annotated registryUrl=http://github.com",
      "SHORT_VERSION=v1.7 # renovate: datasource=github-releases depName=o/annotated",
      "TYPES_VERSION=2.32 # renovate: datasource=pypi depName=types-requests",
      "NEWLINE_VERSION=1.0.0 # renovate: datasource=npm depName=annotated-newline",
      "MISSING_VERSION=1.0.0 # renovate: datasource=github-releases depName=o/missing",
      "SUFFIXED_VERSION=1.0.0-alpine # updates: datasource=github-tags depName=o/annotated versioning=docker",
    ),
  };
  const dir = writeTree("annotations", input);
  const run = (options: UpdatesOptions) => updates({...apiUrls, files: [dir, join(dir, "versions.env")], noCache: true, color: false, ...options});
  expect(Object.keys((await run({modes: ["cargo"]})).results)).toEqual(["cargo"]);
  const {results, errors} = await run({update: true});
  expect(Object.fromEntries(errors!.map(({mode, name, error}) => [name, [mode, error]]))).toEqual({
    "annotated-newline": ["npm", "Refusing to write \"2.0.0\\n\""], "o/missing": ["actions", "No releases found for o/missing"],
  });
  expect(Object.fromEntries(Object.entries(results).map(([mode, files]) =>
    [mode, Object.values(files).flatMap(Object.keys).sort()]))).toEqual({
    actions: ["o/annotated", "o/annotated@1.7.0", "o/annotated@v1.7.3"],
    cargo: ["tokio"],
    docker: ["koalaman/shellcheck:v0.11.0", "koalaman/shellcheck:v0.11.0", "koalaman/shellcheck:v0.11.0@aaaaaaa"],
    go: ["github.com/example/testpkg/cmd/tool"],
    npm: ["prismjs"],
    pypi: ["types-requests"],
  });
  expect(read(dir, ".github/workflows/ci.yml")).toBe(input[".github/workflows/ci.yml"].replace("1.15.0", "1.17.1")
    .replace(`v0.11.0@${digest}`, "v0.12.0@sha256:list-new").replace("1.7.0", "1.8.0").replace("v1.7.3", "v1.8.0").replace("v0.11.0", "v0.12.0"));
  expect(read(dir, "Makefile")).toBe(input.Makefile.replaceAll("v0.11.0", "v0.12.0").replace("v0.9.0", "v1.0.0"));
  expect(read(dir, "versions.env")).toBe(input["versions.env"].replace("1.30.0", "1.35.0").replace("=v1.7 ", "=v1.8.0 ")
    .replace("=2.32 ", "=2.32.4.20250611 "));

  const dockerVersions = ["1.0", "1.1", "1.2"];
  lazyRoute("/docker/v2/repositories/library/review-image/tags", () => ({count: 3,
    results: dockerVersions.map(name => ({name, tag_last_pushed: "2024-01-01", digest: "sha256:new"}))}));
  lazyRoute("/github/repos/o/ownership/tags", () => ["v3.0.0", "v1.0.0"].map(name => ({name, commit: {sha: ""}})));
  lazyRoute("/github/repos/o/ownership/releases", () => [release("v2.0.0")]);
  lazyRoute("/ipv6/v2/o/tool/tags/list", () => ({tags: ["1.0.0", "1.1.0"]}));
  lazyRoute("/go/github.com/example/~tool/@latest", () => ({Version: "v1.1.0", Time: "2024-01-01"}));
  const ownership = writeTree("annotation-ownership", {
    ".github/workflows/ci.yml": lines("jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:",
      "      - uses: o/ownership@v1.0.0 # renovate: datasource=github-releases depName=o/ownership",
      "    container: review-image:1.0",
      "env:", "  VERSION: 1.0 # updates: datasource=docker depName=review-image"),
    "Dockerfile": lines("ARG UNUSED=1.0 # renovate: datasource=docker depName=review-image",
      "ARG USED=1.0 # updates: datasource=docker depName=alias", "ARG NESTED=1.0 # updates: datasource=docker depName=review-image",
      "ARG NESTED_IMAGE=review-image:$NESTED", "FROM review-image:$USED",
      "ENV TEST_IMAGE=review-image:1.0 # updates: datasource=docker", "FROM $NESTED_IMAGE"),
    "compose.yml": lines("services:", "  test:", "    image: review-image:1.0 # updates: datasource=docker",
      "    environment:", "      - TEST_IMAGE=review-image:1.0 # updates: datasource=docker"),
    "Makefile": lines("BASE_IMAGE := review-image:1.0", "V := review-image:1.0 # updates: datasource=docker depName=alias",
      "CHECK_IMAGE := \\", "  review-image:1.0 # updates: datasource=docker depName=alias",
      "IPV6_IMAGE := [2001:db8::1]:5000/o/tool:1.0.0",
      "TOOL := github.com/example/~tool@v1.0.0"),
    "build.sh": lines("BASE_IMAGE=review-image:1.0", "V=review-image:1.0 # updates: datasource=docker depName=alias",
      "IPV6_IMAGE=[2001:db8::1]:5000/o/tool:1.0.0", "TOOL=github.com/example/~tool@v1.0.0"),
    "go.mod": lines("module example.com/main", "", "go 1.23", "", "require github.com/example/testpkg v1.0.0"),
    "main.go": lines("package main", 'import _ "github.com/example/testpkg"; const version = "1.15.0" // updates: datasource=npm depName=prismjs'),
    "digest.env": lines(`IMAGE=review-image:1.2@${digest} # updates: datasource=docker`,
      "MIRROR=example/mirror:1.0 # updates: datasource=docker packageName=review-image"),
  });
  const owned = await updates(apiOpts({files: [ownership, join(ownership, "main.go"), join(ownership, "digest.env")],
    pin: {alias: "1.1"}, update: true}));
  expect(owned.errors).toBeUndefined();
  expect(Object.values(owned.results.actions).flatMap(Object.values).map(({new: value}) => value)).toEqual(["3.0.0"]);
  expect(read(ownership, ".github/workflows/ci.yml")).toContain("o/ownership@v3.0.0");
  expect(read(ownership, ".github/workflows/ci.yml")).toContain("container: review-image:1.2");
  expect(read(ownership, ".github/workflows/ci.yml")).toContain("VERSION: 1.2 # updates:");
  expect(read(ownership, "Dockerfile")).toBe(lines("ARG UNUSED=1.2 # renovate: datasource=docker depName=review-image",
    "ARG USED=1.2 # updates: datasource=docker depName=alias", "ARG NESTED=1.2 # updates: datasource=docker depName=review-image",
    "ARG NESTED_IMAGE=review-image:$NESTED", "FROM review-image:$USED",
    "ENV TEST_IMAGE=review-image:1.2 # updates: datasource=docker", "FROM $NESTED_IMAGE"));
  expect(read(ownership, "compose.yml")).not.toContain("review-image:1.0");
  for (const file of ["Makefile", "build.sh"]) {
    expect(read(ownership, file)).toContain("review-image:1.1 # updates: datasource=docker depName=alias");
    expect(read(ownership, file)).toContain(`BASE_IMAGE${file === "Makefile" ? " := " : "="}review-image:1.2`);
    expect(read(ownership, file)).toContain("[2001:db8::1]:5000/o/tool:1.1.0");
    expect(read(ownership, file)).toContain("github.com/example/~tool@v1.1.0");
  }
  expect(read(ownership, "Makefile")).toContain("  review-image:1.2 # updates: datasource=docker depName=alias");
  expect(read(ownership, "main.go")).toContain('import _ "github.com/example/testpkg/v2"; const version = "1.17.1"');
  expect(read(ownership, "digest.env")).toContain("MIRROR=example/mirror:1.2 # updates:");
  expect(Object.values(owned.results.docker).flatMap(Object.values))
    .toContainEqual(expect.objectContaining({old: "1.2", new: "1.2", oldDigest: "aaaaaaa", newDigest: "new"}));

  for (const [name, latest] of [["review-a", "2.0.0"], ["review-b", "3.0.0"]]) {
    lazyRoute(`/npm/${name}`, () => ({name, "dist-tags": {latest}, versions: {"1.0.0": {}, [latest]: {}}, time: {[latest]: "2024-01-01"}}));
    lazyRoute(`/npm/${name}/${latest}`, () => ({}));
  }
  for (const name of ["review-foo", "review-bar", "review-epoch"]) {
    const latest = name === "review-epoch" ? "1!2.0" : name === "review-foo" ? "2.0.0" : "3.0.0";
    lazyRoute(`/pypi/pypi/${name}/json`, () => ({info: {name, version: latest}, releases: {[latest]: [{}]}}));
  }
  lazyRoute("/npm/review-pre", () => ({name: "review-pre", "dist-tags": {latest: "1.0.0"}, versions: {"1.0.0": {}, "2.0.0-rc.1": {}}}));
  lazyRoute("/npm/review-pre/2.0.0-rc.1", () => ({}));
  lazyRoute("/forgejo/api/v1/repos/o/identity/releases", () => [release("v2.0.0")]);
  lazyRoute("/forgejo/other/api/v1/repos/o/identity/releases", () => [release("v3.0.0")]);
  const identities = writeTree("annotation-identities", {
    "versions.env": lines("A=1.0.0 # updates: datasource=npm depName=tool packageName=review-a",
      "B=1.0.0 # updates: datasource=npm depName=tool packageName=review-b", "PRE=1.0 # updates: datasource=npm depName=review-pre",
      "F=1.0.0 # updates: datasource=forgejo-releases depName=o/identity registryUrl=https://code.forgejo.org",
      "G=1.0.0 # updates: datasource=forgejo-releases depName=o/identity registryUrl=https://code.forgejo.org/other",
      ...["review-foo", "review-bar"].flatMap(depName => ["1.0.0", "1.5.0"].map(value =>
        `V=${value} # updates: datasource=pypi depName=${depName}`)),
      "EPOCH=1!1.0 # updates: datasource=pypi depName=review-epoch"),
  });
  const distinct = await updates(apiOpts({files: [join(identities, "versions.env")],
    overrides: [{include: ["review-pre"], prerelease: true}], update: true}));
  expect(distinct.errors).toBeUndefined();
  expect(read(identities, "versions.env")).toContain("A=2.0.0 # updates:");
  expect(read(identities, "versions.env")).toContain("B=3.0.0 # updates:");
  expect(read(identities, "versions.env")).toContain("PRE=2.0.0-rc.1 # updates:");
  expect(read(identities, "versions.env")).toContain("F=2.0.0 # updates:");
  expect(read(identities, "versions.env")).toContain("G=3.0.0 # updates:");
  expect(Object.values(distinct.results.npm).flatMap(Object.values).map(({new: value}) => value).sort((left, right) => left.localeCompare(right)))
    .toEqual(["2.0.0", "2.0.0-rc.1", "3.0.0"]);
  expect(Object.values(distinct.results.actions).flatMap(Object.values).map(({new: value}) => value).sort((left, right) => left.localeCompare(right))).toEqual(["2.0.0", "3.0.0"]);
  expect(Object.keys(Object.values(distinct.results.pypi)[0]).sort())
    .toEqual(["review-bar==1.0.0", "review-bar==1.5.0", "review-epoch", "review-foo==1.0.0", "review-foo==1.5.0"]);
  expect(read(identities, "versions.env")).toContain("EPOCH=1!2.0 # updates:");

  const oldDate = "2024-01-01T00:00:00Z";
  const recentDate = new Date().toISOString();
  const commitRequests: Array<string> = [];
  lazyRoute("/github/repos/o/annotation-cooldown/tags", () => ["v2.0.0", "v1.1.0", "v1.0.0"].map(name =>
    ({name, commit: {sha: name === "v2.0.0" ? "recent" : "old"}})));
  lazyRoute("/github/repos/o/annotation-cooldown/releases", () => ["v2.0.0", "v1.1.0"].map(tag_name =>
    ({tag_name, prerelease: false, published_at: oldDate})));
  for (const sha of ["recent", "old"]) {
    routes.set(`/github/repos/o/annotation-cooldown/git/commits/${sha}`, (req, res) => {
      commitRequests.push(req.url);
      res.end(JSON.stringify({committer: {date: sha === "recent" ? recentDate : oldDate}}));
    });
  }
  lazyRoute("/npm/review-cooled", () => ({name: "review-cooled", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "2.0.0": {}},
    time: {"2.0.0": oldDate}}));
  lazyRoute("/npm/review-cooled/2.0.0", () => ({_npmOperationalInternal: {tmp: String(Date.now())}}));
  const cooldown = writeTree("annotation-cooldown", {
    ".github/workflows/ci.yml": lines("jobs:", "  test:", "    steps:", "      - uses: o/annotation-cooldown@v1.0.0"),
    "one.env": "V=v1.0.0 # updates: datasource=github-tags depName=o/annotation-cooldown\n",
    "two.env": "V=v1.0.0 # updates: datasource=github-tags depName=o/annotation-cooldown\nN=1.0.0 # updates: datasource=npm depName=review-cooled\n",
  });
  const cooled = await updates(apiOpts({files: [cooldown, join(cooldown, "one.env"), join(cooldown, "two.env")],
    forgeapi: "https://api.github.com", cooldown: 7, update: true}));
  expect(cooled.errors).toBeUndefined();
  expect(cooled.results.npm).toBeUndefined();
  expect(Object.values(cooled.results.actions).flatMap(Object.values).map(({new: value}) => value)).toEqual(["1.1.0", "1.1.0", "1.1.0"]);
  expect(commitRequests.sort()).toEqual(["/github/repos/o/annotation-cooldown/git/commits/old", "/github/repos/o/annotation-cooldown/git/commits/recent"]);
  routes.set("/github/repos/o/short-tags/tags", (_req, res) => {
    res.setHeader("x-total-count", "1000");
    res.end(JSON.stringify(Array.from({length: 100}, (_value, index) => ({name: `v1.${100 - index}.0`, commit: {sha: ""}}))));
  });
  const lookups = [
    {name: "short-tags", datasource: "github-tags", current: "v1.1.0", expected: "v1.100.0", fields: "", options: {}},
    {name: "pre-tags", datasource: "github-tags", current: "v2.0.0-rc.1", expected: "v2.0.0-rc.2", fields: "", options: {}},
    {name: "pre-releases", datasource: "github-releases", current: "v2.0.0-rc.1", expected: "v2.0.0-rc.2", fields: "", options: {}},
    {name: "draft", datasource: "github-releases", current: "v1.0.0", expected: "v2.0.0-rc.2", fields: "", options: {prerelease: true}},
    {name: "pep-beta", datasource: "github-releases", current: "1.0b1", expected: "1.0b2", fields: "versioning=pep440", options: {}},
    {name: "pep-post", datasource: "github-tags", current: "1.0", expected: "1.1.post1", fields: "versioning=pep440", options: {}},
    {name: "four-part", datasource: "github-releases", current: "3.2.3.0", expected: "3.2.3.2", fields: "versioning=loose", options: {}},
    {name: "many-releases", datasource: "github-releases", current: "v1.0.0", expected: "v1.1.0", fields: "", options: {cooldown: 7}},
    {name: "mixed-tags", datasource: "github-tags", current: "v1.0.0", expected: "2.0.0", fields: "", options: {}},
  ];
  lazyRoute("/github/repos/o/pre-tags/tags", () => ["v2.0.0-rc.2", "v2.0.0-rc.1"].map(name => ({name, commit: {sha: ""}})));
  lazyRoute("/github/repos/o/mixed-tags/tags", () => ["2.0.0", "v1.0.0"].map(name => ({name, commit: {sha: ""}})));
  for (const name of ["pre-tags", "pre-releases", "draft"]) {
    lazyRoute(`/github/repos/o/${name}/releases`, () => [{...release("v9.0.0"), draft: true}, release("v2.0.0-rc.2", true)]);
  }
  lazyRoute("/github/repos/o/pep-beta/releases", () => [release("1.0b2", true)]);
  lazyRoute("/github/repos/o/pep-post/tags", () => [{name: "1.1.post1", commit: {sha: ""}}]);
  lazyRoute("/github/repos/o/four-part/releases", () => [release("v3.2.3.2")]);
  lazyRoute("/github/repos/o/many-releases/releases", () => [
    ...Array.from({length: 100}, (_value, index) => ({...release(`v2.0.${index}`), published_at: recentDate})),
    {...release("v1.1.0"), published_at: oldDate},
  ]);
  const tagRequestsBefore = requestedUrls.filter(url => url.startsWith("/github/repos/o/short-tags/tags")).length;
  const target = writeTree("annotation-lookups", Object.fromEntries(lookups.map(({name, datasource, current, fields}) =>
    [`${name}.env`, `V=${current} # updates: datasource=${datasource} depName=o/${name} ${fields}\n`])));
  expect((await updates(apiOpts({files: lookups.map(({name}) => join(target, `${name}.env`)),
    overrides: lookups.map(({name, options}) => ({include: [`o/${name}`], ...options})), update: true}))).errors).toBeUndefined();
  for (const {name, expected} of lookups) expect(read(target, `${name}.env`)).toContain(`V=${expected} # updates:`);
  expect(requestedUrls.filter(url => url.startsWith("/github/repos/o/short-tags/tags"))).toHaveLength(tagRequestsBefore + 1);
});

test("docker image names match with and without the docker.io prefix", async () => {
  const makefile = lines("PREFIXED := docker.io/koalaman/shellcheck:v0.11.0", "PLAIN := koalaman/shellcheck:v0.11.0");
  const dir = writeTree("docker-io-prefix", {Makefile: makefile});
  for (const options of [{pin: {"koalaman/shellcheck": "0.11.x"}}, {exclude: ["docker.io/koalaman/shellcheck"]}]) {
    await updates({files: [join(dir, "Makefile")], dockerapi: dockerUrl, update: true, color: false, noCache: true, ...options});
    expect(read(dir, "Makefile")).toBe(makefile);
  }
  const clashDir = writeTree("docker-npm-name-clash", {"package.json": JSON.stringify({dependencies: {noty: "3.1.0"}}), "Dockerfile": "FROM noty:18\n"});
  const clash = await updates({
    files: [clashDir], registry: npmUrl, forgeapi: githubUrl, dockerapi: dockerUrl, color: false, noCache: true, patch: ["docker.io/library/noty"],
  });
  expect(clash.results.npm.dependencies.noty.new).toBe("3.1.4");
  expect(clash.results.docker).toBeUndefined();
});

test("go replace reports and writes the update", async () => {
  const modPath = join(copyFixture("go-replace"), "go.mod");
  const {results} = await runCliExec(["-j", "-u", "-f", modPath, "-c", "--goproxy", goProxyUrl]);
  expect(dependencyRows(results)).toEqual([["go", "replace", "gitea.com/gitea/act", dep("https://gitea.com/gitea/act", "0.261.7", "0.261.4")]]);
  const updated = read(modPath);
  expect(updated).toContain("gitea.com/gitea/act v0.261.7");
  expect(updated).not.toContain("gitea.com/gitea/act v0.261.4");
  expect(updated).toContain("replace");
});

test("go workspace reports and writes member updates, skipping excluded members", async () => {
  const dir = copyFixture("go-workspace");
  appendFileSync(join(dir, "app", "go.mod"), "require example.com/workspace/lib v1.0.0\n");
  const filtered = await updates({files: [dir], excludePaths: ["lib/**"], goproxy: goProxyUrl, color: false, noCache: true});
  expect(filtered.errors).toBeUndefined();
  expect(filtered.results.go["deps|./lib"]).toBeUndefined();
  expect(filtered.results.go["deps|./app"]["example.com/workspace/lib"]).toBeUndefined();
  expect(filtered.results.go["deps|./app"]["github.com/google/uuid"].old).toBe("1.5.0");
  const {results: {go}, errors} = await updates({files: [dir], goproxy: goProxyUrl, update: true, color: false, noCache: true});
  expect(errors).toBeUndefined();
  expect(go["deps|./app"]["github.com/google/uuid"].old).toBe("1.5.0");
  expect(go["deps|./lib"]["github.com/google/uuid"].old).toBe("1.5.0");
  for (const member of ["app", "lib"]) {
    expect(read(dir, member, "go.mod")).toContain("github.com/google/uuid/v2 v2.0.0-20260217135312-8c5a7de9ffa1");
    expect(read(dir, member, "go.mod")).not.toContain("uuid v1.5.0");
  }
  expect(read(dir, "app", "main.go")).toContain('"github.com/google/uuid/v2"');
});

test("cargo workspace reports and writes root and member updates", async () => {
  const dir = copyFixture("cargo-workspace");
  expect(Object.keys((await updates({
    files: [join(dir, "crate-a", "Cargo.toml"), dir], excludePaths: ["crate-a/**", "crate-b/**"], cargoapi: cargoUrl, color: false, noCache: true,
  })).results.cargo).sort()).toEqual(["dependencies|./crate-a", "workspace.dependencies"]);

  const {cargo} = (await updates({files: [join(dir, "Cargo.toml")], cargoapi: cargoUrl, update: true, color: false, noCache: true})).results;
  expect(cargo).toMatchObject({
    "workspace.dependencies": {serde_json: {old: "1.0.100", new: "1.0.120"}},
    "dependencies|./crate-a": {serde: {old: "1.0.100", new: "1.0.200"}},
    "dependencies|./crate-b": {tokio: {old: "1.34.0", new: "1.35.0"}},
    "dev-dependencies|./crate-b": {rand: {old: "0.8.5", new: "0.9.0"}},
  });
  expect(read(dir, "Cargo.toml")).toContain('serde_json = "1.0.120"');
  expect(read(dir, "crate-a", "Cargo.toml")).toContain('serde = "1.0.200"');
  expect(read(dir, "crate-b", "Cargo.toml")).toContain('version = "1.35.0"');
  expect(read(dir, "crate-b", "Cargo.toml")).toContain('rand = "0.9.0"');
});

test("multiple Cargo workspace roots keep member config identity", async () => {
  const dir = writeTree("cargo-workspaces", Object.fromEntries([["one", "<=1.0.100"], ["two", "<=1.0.200"]].flatMap(([root, allowedVersions]) => [
    [`${root}/Cargo.toml`, '[workspace]\nmembers = ["crates/*"]\n'],
    [`${root}/crates/app/Cargo.toml`, '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1.0.0"\n'],
    [`${root}/renovate.json`, JSON.stringify({packageRules: [{matchPackageNames: ["serde"], allowedVersions}]})],
  ])));
  await updates({
    files: [join(dir, "one", "Cargo.toml"), join(dir, "two", "Cargo.toml")], cargoapi: cargoUrl, modes: ["cargo"], update: true, color: false, noCache: true,
  });
  expect(read(dir, "one", "crates", "app", "Cargo.toml")).toContain('serde = "1.0.100"');
  expect(read(dir, "two", "crates", "app", "Cargo.toml")).toContain('serde = "1.0.200"');
});

test.each([
  ["CLI exclude", {exclude: ["serde"]}, {}],
  ["packageName rule", {}, {enabled: false}],
])("renamed Cargo crates respect a %s", async (_name, options, rule) => {
  const dir = writeTree("cargo-alias", {
    "Cargo.toml": '[dependencies]\nserde1 = { package = "serde", version = "1.0.0" }\n',
    "renovate.json": JSON.stringify({packageRules: [{matchPackageNames: ["serde"], ...rule}]}),
  });
  const output = await updates(apiOpts({files: [join(dir, "Cargo.toml")], ...options}));
  expect(output.errors).toBeUndefined();
  expect(output.results).toEqual({});
});

test("Cargo workspace excludes use their own lockfile", async () => {
  const dir = writeTree("cargo-exclude", {
    "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/standalone"]\n',
    "Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.100"\n',
    "crates/standalone/Cargo.toml": '[dependencies]\nserde = "1.0.0"\n',
    "crates/standalone/Cargo.lock": '[[package]]\nname = "serde"\nversion = "1.0.200"\n',
  });
  const output = await updates(apiOpts({files: [join(dir, "Cargo.toml"), join(dir, "crates/standalone/Cargo.toml")]}));
  expect(output.errors).toBeUndefined();
  expect(output.results).toEqual({});
});

test("pnpm workspace", async () => {
  const options = {registry: npmUrl, forgeapi: githubUrl, color: false, noCache: true};
  const {npm} = (await updates({...options, files: [pnpmWorkspaceFile]})).results;
  expect(npm.devDependencies.typescript.new).toBeTruthy();
  expect(npm["dependencies|./packages/app-a"].prismjs.new).toBeTruthy();
  expect(npm["dependencies|./packages/lib-b"].react.new).toBeTruthy();
  expect(npm["catalog|pnpm-workspace.yaml"].svgstore.new).toBeTruthy();
  expect(npm["catalogs.build|pnpm-workspace.yaml"].typescript.new).toBeTruthy();
  expect(npm["dependencies|./packages/lib-b"].svgstore).toBeUndefined();
  const fromMember = await updates({...options, files: [fixture("pnpm-workspace/packages/app-a/package.json"), pnpmWorkspaceFile]});
  expect(Object.keys(fromMember.results.npm).sort()).toEqual(Object.keys(npm).sort());
  for (const files of [[fixture("pnpm-workspace/package.json")], [fixture("pnpm-workspace/package.json"), pnpmWorkspaceFile]]) {
    expect((await updates({...options, files, excludePaths: ["package.json"]})).results.npm.devDependencies).toEqual(npm.devDependencies);
  }
  const excluded = await updates({...options, files: [dirname(pnpmWorkspaceFile)], excludePaths: ["packages/app-a/**"]});
  expect(excluded.results.npm["dependencies|./packages/app-a"]).toBeUndefined();
  expect(excluded.results.npm["dependencies|./packages/lib-b"].react.new).toBeTruthy();
});

test("pnpm workspace update, and a second run is a no-op", async () => {
  const dir = copyFixture("pnpm-workspace");
  const file = join(dir, "pnpm-workspace.yaml");
  appendFileSync(file, 'overrides: { "react@>=18 <19": "18.0.0" }\n');
  const run = () => runCliExec(["-u", "-f", file, "-c", ...apiArgs]);
  await run();
  expect(read(dir, "package.json")).not.toContain('"^4"');
  expect(read(dir, "packages", "app-a", "package.json")).not.toContain('"1.0.0"');
  expect(read(dir, "packages", "lib-b", "package.json")).not.toContain('"18.0"');
  expect(read(dir, "packages", "lib-b", "package.json")).toContain('"svgstore": "catalog:"');
  const workspace = read(file);
  expect(workspace).toContain('  svgstore: "^2.0.3"  # pinned');
  expect(workspace).toContain("    typescript: ^5\n");
  expect(workspace).toContain('overrides: { "react@>=18 <19": "18.2.0" }\n');
  await run();
  expect(read(file)).toBe(workspace);
});

test("pnpm workspace alongside unrelated package.json", async () => {
  for (const files of [[pnpmWorkspaceFile, testFile], [testFile, pnpmWorkspaceFile]]) {
    const {npm} = (await updates({files, registry: npmUrl, forgeapi: githubUrl, color: false, noCache: true})).results;
    expect(npm.devDependencies.typescript.new).toBeTruthy();
    expect(npm["dependencies|./packages/app-a"].prismjs.new).toBeTruthy();
    expect(npm["dependencies|./packages/lib-b"].react.new).toBeTruthy();
    expect(Object.values(npm).flatMap(group => Object.keys(group))).toContain("gulp-sourcemaps");
  }
});

test("multiple npm workspace roots keep dependency and config identity", async () => {
  const rules = (react: string, noty: string) => JSON.stringify({packageRules: [
    {matchPackageNames: ["react"], allowedVersions: react},
    {matchPackageNames: ["noty"], allowedVersions: noty},
  ]});
  const member = JSON.stringify({dependencies: {noty: "^3.1.0"}});
  const dir = writeTree("multiple-npm-workspaces", {
    "array/package.json": JSON.stringify({workspaces: ["packages/*", "examples/*"], dependencies: {react: "^17.0.0"}}),
    "array/packages/app/package.json": member,
    "array/examples/legacy/package.json": member,
    "array/renovate.json": rules("<=18.2.0", "<=3.1.4"),
    "object/package.json": JSON.stringify({workspaces: {packages: ["packages/*"]}, dependencies: {react: "^17.0.0"}}),
    "object/packages/app/package.json": member,
    "object/renovate.json": rules("<=18.1.0", "<=3.1.3"),
  });
  await execFileAsync("git", ["init", "-q"], {cwd: dir});
  expect(Object.keys((await updates(apiOpts({
    files: [dir], modes: ["npm"], excludePaths: ["object/packages/**"],
  }))).results.npm).filter(key => key.endsWith(":./packages/app"))).toEqual([
    `dependencies|${realpathSync.native(join(dir, "array", "package.json"))}:./packages/app`,
  ]);
  await updates(apiOpts({files: [join(dir, "array", "package.json"), join(dir, "object", "package.json")], modes: ["npm"], update: true}));
  const dependencies = (...path: Array<string>) => JSON.parse(read(dir, ...path, "package.json")).dependencies;
  expect(dependencies("array").react).toBe("^18.2.0");
  expect(dependencies("object").react).toBe("^18.1.0");
  expect(dependencies("array", "packages", "app").noty).toBe("^3.1.4");
  expect(dependencies("object", "packages", "app").noty).toBe("^3.1.3");
  expect(read(dir, "array", "examples", "legacy", "package.json")).toBe(member);
});

test("local npm dependencies are neither requested nor rewritten", async () => {
  const content = `${JSON.stringify({dependencies: {"local-file": "file:../local-file", "local-link": "link:../local-link"}}, null, 2)}\n`;
  const file = join(writeTree("local-npm-dependencies", {"package.json": content}), "package.json");
  await updates(apiOpts({files: [file], modes: ["npm"], update: true}));
  expect(requestedUrls.filter(url => url.startsWith("/npm/local-"))).toEqual([]);
  expect(read(file)).toBe(content);
});

test("npm workspace members are skipped, published or not, the root and an alias are not", async () => {
  const dir = writeTree("internal-workspace-packages", {
    "package.json": JSON.stringify({
      name: "react", workspaces: ["packages/*"], overrides: {"internal-lib": "^1.0.0"}, resolutions: {"react/internal-lib": "^1.0.0"},
    }),
    "packages/noty/package.json": JSON.stringify({name: "noty", version: "3.1.0"}),
    "packages/unpublished/package.json": JSON.stringify({name: "internal-lib"}),
    "packages/app/package.json": JSON.stringify({
      name: "app", dependencies: {"internal-lib": "^1.0.0", noty: "^3.1.0", react: "^17.0.0", aliased: "npm:noty@^3.1.0"},
    }),
  });
  const {errors} = await updates(apiOpts({
    files: [join(dir, "package.json")], modes: ["npm"], excludePaths: ["packages/noty/**"], update: true,
  }));
  expect(errors).toBeUndefined();
  const {dependencies} = JSON.parse(read(dir, "packages", "app", "package.json"));
  expect(dependencies.noty).toBe("^3.1.0");
  expect(dependencies.react).not.toBe("^17.0.0");
  expect(dependencies.aliased).toBe("npm:noty@^3.1.4");
});

test("pins hold ranges and authored precision, packageManager updates preserve integrity", async () => {
  const dependencies = await npmUpdates({pin: {prismjs: "^1.0.0", react: "^18.0.0"}});
  expect(satisfies(dependencies.prismjs.new, "^1.0.0")).toBe(true);
  expect(dependencies.react.new).toBe("18.2");
  const packageManager = "pnpm@8.15.5+sha512.0123";
  const file = join(writeTree("corepack-integrity", {"package.json": JSON.stringify({packageManager})}), "package.json");
  lazyRoute("/npm/pnpm", () => ({name: "pnpm", "dist-tags": {latest: "8.15.6"}, versions: {"8.15.6": {}}}));
  lazyRoute("/npm/pnpm/8.15.6", () => ({dist: {integrity: "sha512-AQID"}, _npmOperationalInternal: {tmp: "1700000000000"}}));
  const output = await updates(apiOpts({files: [file], update: true}));
  expect(JSON.parse(read(file)).packageManager).toBe("pnpm@8.15.6+sha512.010203");
  expect(output.results.npm.packageManager.pnpm).toMatchObject({old: "8.15.5", new: "8.15.6"});
  writeFileSync(file, JSON.stringify({packageManager}));
  lazyRoute("/npm/pnpm/8.15.6", () => ({_npmOperationalInternal: {tmp: "1700000000000"}}));
  const errors = [{mode: "npm", type: "packageManager", name: "pnpm", error: "Unable to fetch sha512 integrity for pnpm@8.15.6"}];
  expect(await updates(apiOpts({files: [file], update: true}))).toMatchObject({results: {}, errors});
  routes.set("/npm/pnpm/8.15.6", (_, res) => { res.writeHead(400).end(); });
  const failed = await captureCli(["-j", "-u", ...apiArgs, "-f", file]);
  expect(failed.exitCode).toBe(1);
  expect(JSON.parse(failed.stdout)).toEqual({errors});
  expect(JSON.parse(read(file)).packageManager).toBe(packageManager);
});

test.each([[false, ""], [true, "v"]])("modern Yarn matches authored rules and pins, preserves cooldown overrides and omits tarball integrity, pin %s, prefix %j", async (pin, prefix) => {
  const file = join(writeTree("corepack-yarn", {
    "package.json": JSON.stringify({packageManager: `yarn@${prefix}4.0.0+sha512.0123`, engines: {yarn: ">=4.0.0"}, volta: {yarn: "4.0.0"}}),
    "renovate.json": JSON.stringify({packageRules: pin ? [] : [{matchPackageNames: ["yarn"], allowedVersions: "<5"}]}),
  }), "package.json");
  lazyRoute("/npm/@yarnpkg%2fcli", () => ({name: "@yarnpkg/cli", "dist-tags": {latest: "5.0.0"},
    versions: {"4.1.0": {}, "5.0.0": {}}}));
  lazyRoute("/npm/@yarnpkg%2fcli/4.1.0", () => ({dist: {integrity: "sha512-AQID"}, _npmOperationalInternal: {tmp: "1700000000000"}}));
  const output = await updates(apiOpts({files: [file], types: ["packageManager", "engines", "volta"], update: true, cooldown: "999999d",
    overrides: [{include: ["yarn"], cooldown: 0}], pin: pin ? {yarn: "<5"} : undefined}));
  expect(output.errors).toBeUndefined();
  expect(JSON.parse(read(file))).toMatchObject({packageManager: `yarn@${prefix}4.1.0`, engines: {yarn: ">=4.1.0"}, volta: {yarn: "4.1.0"}});
  expect(output.results.npm.packageManager.yarn).toMatchObject({old: `${prefix}4.0.0`, new: `${prefix}4.1.0`});
  expect(output.results.npm.engines.yarn.new).toBe(">=4.1.0");
  expect(output.results.npm.volta.yarn.new).toBe("4.1.0");
});

test("a registry-claimed package name does not select version policy", async () => {
  const file = join(writeTree("claimed-name", {"package.json": JSON.stringify({dependencies: {protected: "1.0.0"}})}), "package.json");
  lazyRoute("/npm/protected", () => ({name: "relaxed", "dist-tags": {latest: "2.0.0"}, versions: {"1.0.0": {}, "2.0.0": {}}}));
  expect((await updates(apiOpts({files: [file], pin: {protected: "<2", relaxed: "*"}}))).results).toEqual({});
});

test("a config-file pin and overrides merge with the renovate ones and a sub-day renovate cooldown rather than replacing them", async () => {
  const dir = writeTree("pinmerge", {
    "package.json": JSON.stringify({dependencies: {noty: "3.1.0"}}),
    "renovate.json": JSON.stringify({minimumReleaseAge: "50ms", packageRules: [
      {matchPackageNames: ["noty"], allowedVersions: "<3.1.4"},
      {matchPackageNames: ["esbuild"], minimumReleaseAge: "1 day"},
    ]}),
    "updates.config.js": `module.exports = {inherit: {renovate: {cooldown: true}}, ` +
      `pin: {"gulp-sourcemaps": "^2.0.0"}, overrides: [{include: ["gulp-sourcemaps"], greatest: true}]};\n`,
  });
  expect((await npmUpdates({files: [join(dir, "package.json")]})).noty.new).toBe("3.1.3");
  const {args, positionals} = parseCliArgs(["-f", join(dir, "package.json")]);
  const resolved = await resolveConfig(args, positionals) as UpdatesOptions & {renovateVersionRules: Array<Record<string, any>>};
  expect(resolved.overrides).toEqual([{include: ["gulp-sourcemaps"], greatest: true}]);
  expect(resolved.renovateVersionRules).toContainEqual({matchPackageNames: ["esbuild"], cooldownDays: 1});
});

test.each([
  ["a renovate packageRules cooldown still requests the dated npm document", "7 days", ""],
  ["a config-file cooldown override wins over an inherited renovate packageRule", "999999 days", `, overrides: [{include: ["noty"], cooldown: 0}]`],
])("%s", async (_name, minimumReleaseAge, extraConfig) => {
  const dir = writeTree("renovate-cooldown", {
    "package.json": JSON.stringify({dependencies: {noty: "3.1.0"}}),
    "renovate.json": JSON.stringify({packageRules: [{matchPackageNames: ["noty"], minimumReleaseAge}]}),
    "updates.config.js": `module.exports = {inherit: {renovate: {cooldown: true}}${extraConfig}};\n`,
  });
  expect((await npmUpdates({files: [join(dir, "package.json")]})).noty.new).toBe("3.1.4");
});

const actionsArgs = ["-c", "--forgeapi", githubUrl, "--dockerapi", dockerUrl, "-M", "actions"];
const workflowSteps = (...steps: Array<string>) =>
  lines("name: ci", "on: push", "jobs:", "  ci:", "    runs-on: ubuntu-latest", "    steps:", ...steps.map(step => `      - uses: ${step}`));
test.each([
  ["/^v[0-9]+$/", "c", "v2", true],
  ["!/^v[0-9]+\\./", "c", "v2"],
  ["/^v[0-9]+\\./", "b", "v2.0.0"],
])("actions allowedVersions %s filters aliases for tags and sha pins", async (allowedVersions, fullDigest, newRef, fullConsumer = false) => {
  const name = fullDigest === "b" ? "o/alias-full" : "o/alias";
  const dir = writeTree("actions-alias", {
    ".github/workflows/ci.yml": workflowSteps(`${name}@${"a".repeat(40)} # v1`, `${name}/subpath@v1`),
    "renovate.json": JSON.stringify({packageRules: [{matchPackageNames: [name], allowedVersions}]}),
    ...(fullConsumer && {
      "full/.github/workflows/ci.yml": workflowSteps(`${name}/full@${"a".repeat(40)} # v1`),
      "full/renovate.json": JSON.stringify({packageRules: [{matchPackageNames: [name], allowedVersions: "/^v[0-9]+\\./"}]}),
    }),
  });
  lazyRoute(`/github/repos/${name}/tags`, () => Object.entries({"v2": "b", "v2.0.0": fullDigest, "v1": "a", "v1.0.0": "a"})
    .map(([name, sha]) => ({name, commit: {sha: sha.repeat(40)}})));
  expect((await updates(apiOpts({files: [join(dir, ".github/workflows/ci.yml"),
    ...(fullConsumer ? [join(dir, "full/.github/workflows/ci.yml")] : [])], modes: ["actions"], update: true}))).errors).toBeUndefined();
  expect(read(dir, ".github/workflows/ci.yml")).toBe(workflowSteps(`${name}@${"b".repeat(40)} # ${newRef}`,
    `${name}/subpath@${newRef}`));
  if (fullConsumer) expect(read(dir, "full/.github/workflows/ci.yml")).toBe(workflowSteps(`${name}/full@${fullDigest.repeat(40)} # v2.0.0`));
});

test.each([
  ["datasource regex", "1.4.0", "1.6.0", ["1.4.0", "1.5.0", "1.6.0"], {minor: true}, "1.5.0", "!/^v1\\.6\\.0$/"],
  ["datasource range", "1.4.0", "1.6.0", ["1.4.0", "1.5.0", "1.6.0"], {minor: true}, "1.5.0", "<1.6.0"],
  ["datasource pin", "1.4.0", "1.6.0", ["1.4.0", "1.5.0", "1.6.0"],
    {minor: true, pin: {"github.com/example/limited": "<1.6.0"}}, "1.5.0"],
  ["prerelease pin", "1.0.0-beta.1", "", ["1.0.0-beta.1", "1.0.0-beta.2"], {pin: {"github.com/example/limited": "^1.0.0"}}, "1.0.0-beta.2"],
  ["patch pin", "1.0.0", "1.9.0", ["1.0.1", "1.1.0", "1.9.0"], {patch: true, pin: {"github.com/example/limited": "<1.2.0"}}, "1.0.1"],
  ["minor pin", "1.0.0", "2.0.0", ["1.0.1", "1.1.0", "2.0.0"], {minor: true, pin: {"github.com/example/limited": "<3.0.0"}}, "1.1.0"],
  ["patch", "1.0.0", "1.9.0", ["1.0.1", "1.1.0", "1.9.0"], {patch: true}, "1.0.1"],
  ["minor", "1.0.0", "2.0.0", ["1.0.1", "1.1.0", "2.0.0"], {minor: true}, "1.1.0"],
  ["pseudo patch", "1.0.0-20240101000000-aaaaaaaaaaaa", "1.9.0", ["1.0.0-20240201000000-bbbbbbbbbbbb", "1.9.0"], {patch: true}, "1.0.0-2024020"],
  ["pseudo patch sharing the shortened timestamp", "1.0.0-20240101000000-aaaaaaaaaaaa", "1.9.0",
    ["1.0.0-20240102000000-bbbbbbbbbbbb", "1.9.0"], {patch: true}, "1.0.0-20240102000000-bbbbbbb"],
  ["prerelease patch", "1.0.0-beta.1", "1.9.0", ["1.0.0-beta.2", "1.9.0"], {patch: true}, "1.0.0-beta.2"],
  ["patch current", "1.0.0", "1.0.0", ["1.0.0"], {patch: true}, ""],
  ["downgrade current", "1.2.0", "1.2.0", ["1.1.0", "1.2.0"], {minor: true, allowDowngrade: true}, ""],
  ["prerelease pin current", "1.0.0-beta.1", "1.0.0-beta.1", ["1.0.0-beta.0", "1.0.0-beta.1"],
    {minor: true, pin: {"github.com/example/limited": "^1.0.0"}}, ""],
  ["cooldown on an undated latest", "1.0.0", "1.2.0", ["1.1.0", "1.2.0"], {cooldown: "1d"}, "1.1.0"],
])("go list fallback respects %s constraints", async (label, current, latest, versions, options: UpdatesOptions, expected, allowedVersions = "") => {
  const name = `github.com/example/limited-${label.replaceAll(" ", "-")}`;
  const file = join(writeTree("go-limited", {
    "go.mod": `module example.com/test\nrequire ${name} v${current}\n`,
    ...(allowedVersions && {"renovate.json": JSON.stringify({packageRules: [{matchPackageNames: [name], allowedVersions}]})}),
  }), "go.mod");
  if (latest) lazyRoute(`/go/${name}/@latest`, () => ({Version: `v${latest}`}));
  routes.set(`/go/${name}/@v/list`, (_, res) => {
    res.end(versions.map(version => `v${version} 2024-01-01T00:00:00Z`).join("\n"));
  });
  const output = await updates(apiOpts({files: [file], modes: ["go"], ...options,
    pin: options.pin ? {[name]: options.pin["github.com/example/limited"]} : undefined}));
  expect(output.errors).toBeUndefined();
  if (expected) expect(output).toMatchObject({results: {go: {deps: {[name]: {new: expected}}}}});
  else {
    expect(output.results).toEqual({});
    expect(requestedUrls.filter(url => url.startsWith(`/go/${name}/`))).toEqual([`/go/${name}/@latest`]);
  }
  if (options.patch || options.minor) expect(requestedUrls.some(url => url.startsWith(`/go/${name}/v2/`))).toBe(false);
});

test("branch-only actions and uses lines inside block scalars do not fetch forge metadata", async () => {
  const content = lines("jobs:", "  test:", "    steps:", "      - uses: one/repo@main", "      - run: |",
    "          uses: one/repo@v1", "", "          uses: two/repo@v1", "      - uses: two/repo@develop");
  const dir = writeTree("actions-branches", {".github/workflows/ci.yml": content});
  expect((await updates({files: [join(dir, ".github/workflows/ci.yml")], modes: ["actions"], forgeapi: githubUrl,
    noCache: true, noColor: true, update: true})).message).toContain("up to date");
  expect(read(dir, ".github/workflows/ci.yml")).toBe(content);
  expect(requestedUrls.filter(url => /^\/github\/repos\/(?:one|two)\/repo\//.test(url))).toEqual([]);
});

test("actions scan older tags for configured downgrades and pins, a sub-action pin wins over its repo pin", async () => {
  const dir = writeTree("actions-older", {".github/workflows/ci.yml": lines("jobs:", "  test:", "    steps:", "      - uses: o/down@v10.0.0-alpha", "      - uses: o/pinned/sub@v10.0.0")});
  for (const repo of ["down", "pinned"]) {
    routes.set(`/github/repos/o/${repo}/tags`, (req, res) => {
      const page = Number(new URL(req.url, githubUrl).searchParams.get("page"));
      const names = ["main", "edge", repo === "down" ? "v10.0.0-alpha" : "v10.0.0", "legacy", "v9.0.0"];
      res.setHeader("Link", `<${githubUrl}repos/o/${repo}/tags?per_page=100&page=5>; rel="last"`);
      res.end(JSON.stringify([{name: names[page - 1], commit: {sha: `${repo}${page}`}}]));
    });
  }
  const output = await updates({
    files: [join(dir, ".github/workflows/ci.yml")], modes: ["actions"], forgeapi: githubUrl, noCache: true, noColor: true,
    allowDowngrade: ["o/down"], pin: {"o/pinned": "^10", "o/pinned/sub": "^9"},
  });
  expect(Object.values(output.results.actions)[0]).toMatchObject({"o/down": {new: "9.0.0"}, "o/pinned/sub": {new: "9.0.0"}});
});

const checkoutUpdate = {"actions/checkout": {old: "2", new: "10", info: "https://github.com/actions/checkout"}};
const setupNodeUpdates = {"actions/setup-node@v1.0": {old: "1.0", new: "10.0.0"}, "actions/setup-node@v1.0.0": {old: "1.0.0", new: "10.0.0"}};

test.each([
  ["basic", ["-f", actionsDir], {...checkoutUpdate, ...setupNodeUpdates}],
  ["positional args", [actionsDir], {...checkoutUpdate, ...setupNodeUpdates}],
  ["include filter, with no false upgrade on the same major", ["-f", actionsDir, "-i", "actions/checkout"], checkoutUpdate],
  ["exclude filter", ["-f", actionsDir, "-e", "actions/checkout"], setupNodeUpdates],
])("actions %s", async (_name, args, expected) => {
  const [dependencies] = Object.values<any>((await runCliExec([...actionsArgs, "-j", ...args])).results.actions);
  expect(Object.keys(dependencies)).toEqual(Object.keys(expected));
  expect(dependencies).toMatchObject(expected);
});

test.each(["", ".gitea/workflows/ci.yaml.tmpl"])("actions read Go template workflows matched by renovate managerFilePatterns via -f '%s'", async (file) => {
  const dir = writeTree("actions-templates", {
    "renovate.json": JSON.stringify({"github-actions": {managerFilePatterns: ["**/.gitea/workflows/*.tmpl"]}}),
    ".gitea/workflows/ci.yaml.tmpl": lines("jobs:", "{{- range .Jobs}}", "  {{.Name}}:", "    steps:", "      - uses: actions/checkout@v2", "{{- end}}"),
  });
  const [dependencies] = Object.values<any>((await runCliExec([...actionsArgs, "-j", "-f", join(dir, file)])).results.actions);
  expect(dependencies).toMatchObject(checkoutUpdate);
});

test("actions cooldown uses the later commit or publication date of the selected tag and of a followed commented sha pin", async () => {
  const sha = (version: number) => `c${String(version).padStart(39, "0")}`;
  const dir = writeTree("actions-cooldown", {
    ".github/workflows/ci.yml": workflowSteps("o/cooldown@v1.0.0"),
    ".github/workflows/pin.yml": workflowSteps(`o/cooldown@${sha(1)} # v3.0.0`),
  });
  lazyRoute("/github/repos/o/cooldown/tags", () => [3, 2, 1].map(version => ({name: `v${version}.0.0`, commit: {sha: sha(version)}})));
  lazyRoute("/github/repos/o/cooldown/releases", () => [{tag_name: "v3.0.0", prerelease: false,
    published_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString()}]);
  for (const [version, days] of [[3, 8], [2, 2]]) {
    lazyRoute(`/github/repos/o/cooldown/git/commits/${sha(version)}`, () => ({committer: {date: new Date(Date.now() - days * 24 * 3600 * 1000).toISOString()}}));
  }
  const run = (cooldown: string, path = ".github/workflows") => updates({
    files: [join(dir, path)], modes: ["actions"], forgeapi: "https://api.github.com", noCache: true, color: false, cooldown,
  });
  const byFile = async (cooldown: string) => Object.fromEntries(Object.entries((await run(cooldown)).results.actions)
    .map(([file, deps]) => [basename(file), deps]));
  expect(await byFile("0")).toMatchObject({"ci.yml": {"o/cooldown": {new: "3.0.0", age: "2h"}},
    "pin.yml": {"o/cooldown": {newDigest: "c000000", age: "2h"}}});
  expect(await byFile("1")).toEqual({"ci.yml": {"o/cooldown": expect.objectContaining({new: "2.0.0", age: "2d"})}});
  expect((await run("3")).message).toContain("up to date");
  routes.set(`/github/repos/o/cooldown/git/commits/${sha(3)}`, (_, res) => { res.writeHead(400).end(); });
  expect((await run("1", ".github/workflows/pin.yml")).errors).toMatchObject([
    {mode: "actions", name: "o/cooldown", error: "Unable to fetch the commit date for o/cooldown@v3.0.0"},
  ]);
});

test("actions with prerelease enabled select a tag whose release is marked prerelease", async () => {
  const dir = writeTree("actions-prerelease", {".github/workflows/ci.yml": workflowSteps("o/prerelease@v1.0.0")});
  lazyRoute("/github/repos/o/prerelease/tags", () => [{name: "v2.0.0-rc.1"}]);
  lazyRoute("/github/repos/o/prerelease/releases", () => [{tag_name: "v2.0.0-rc.1", prerelease: true}]);
  const run = (prerelease: boolean) => updates({
    files: [dir], modes: ["actions"], forgeapi: "https://api.github.com", noCache: true, color: false, prerelease,
  });
  expect((await run(false)).message).toContain("up to date");
  expect(Object.values((await run(true)).results.actions)).toMatchObject([{"o/prerelease": {new: "2.0.0-rc.1"}}]);
});

test("a forbidden followed branch prints its status and token hint once across workflow files", async () => {
  const pin = "o/private@dddd000000000000000000000000000000000000 # main";
  const dir = writeTree("actions-forbidden", {".github/workflows/a.yaml": workflowSteps(pin), ".github/workflows/b.yaml": workflowSteps(pin)});
  routes.set("/github/repos/o/private/branches/main", (_, res) => { res.writeHead(403).end(); });
  const {stdout} = await captureCli(["-n", "--forgeapi", githubUrl, "-M", "actions", "-f", join(dir, ".github/workflows")]);
  expect(stdout.match(/^actions o\/private: Received 403 from .*, set a token for .* or run "updates --login .*"$/gm)).toHaveLength(1);
});

test("text output renders several modes with a MODE column", async () => {
  const {stdout, stderr} = await captureCli(["-n", "--forgeapi", githubUrl, "--dockerapi", dockerUrl, "-M", "actions,docker", "-f", actionsDir]);
  expect(stderr).toEqual("");
  expect(stdout).toContain("MODE");
  expect(stdout).toContain("actions/checkout");
  expect(stdout).toContain("actions/setup-node");
  expect(stdout).toContain("https://hub.docker.com/_/node");
});

sequential("actions update rewrites tags, keeps same-sha pin identities distinct and follows self: pins on the GITEA_SERVER_URL instance, erroring without one only where a lookup is needed", {concurrent: false}, async () => {
  lazyRoute("/gitea/api/v1/repos/actions/cache/tags", () => []);
  lazyRoute("/gitea/api/v1/repos/actions/cache/branches/main", () => ({commit: {id: "eeee000000000000000000000000000000000003"}}));
  const dir = writeTree("actions-update", {".github/workflows/ci.yaml": workflowSteps(
    "actions/checkout@v2",
    "actions/setup-node@v1",
    "actions/checkout@10",
    "actions/checkout@dddd000000000000000000000000000000000000 # v4.2.0",
    "actions/checkout@dddd000000000000000000000000000000000000 # main",
    "actions/checkout@dddd000000000000000000000000000000000000 # release",
    "self:actions/cache@dddd000000000000000000000000000000000000 # main",
    "self:actions/cache@main",
  )});
  await promisify(execFile)("git", ["init", "-q", dir]);
  const {results} = await withEnv({GITEA_SERVER_URL: `${mockUrl}/gitea`, GITHUB_SERVER_URL: undefined}, () =>
    runCliExec(["-u", ...actionsArgs, "-f", join(dir, ".github/workflows")]));
  expect(read(dir, ".github/workflows/ci.yaml")).toBe(workflowSteps(
    "actions/checkout@v10",
    "actions/setup-node@v10.0.0",
    "actions/checkout@10",
    "actions/checkout@cccc000000000000000000000000000000000011 # v10.0.1",
    "actions/checkout@aaaa000000000000000000000000000000000001 # main",
    "actions/checkout@bbbb000000000000000000000000000000000002 # release",
    "self:actions/cache@eeee000000000000000000000000000000000003 # main",
    "self:actions/cache@main",
  ));
  expect(dependencyRows(results).find(row => row[2] === "self:actions/cache")![3].info).toBe(`${mockUrl}/gitea/actions/cache`);
  expect((await withEnv({GITEA_SERVER_URL: undefined, GITHUB_SERVER_URL: undefined}, () =>
    runCliExec([...actionsArgs, "-f", join(dir, ".github/workflows")]))).errors).toMatchObject([
    {mode: "actions", name: "self:actions/cache", error: "Unable to resolve the instance of self:actions/cache, set GITEA_SERVER_URL or an origin remote"},
  ]);
});

test("actions hash pin comments keep their precision only for an alias on the selected tag's commit, uncommented pins report the full version, unchanged versions print their short digests", async () => {
  const oldDigest = "dddd000000000000000000000000000000000000";
  lazyRoute("/github/repos/o/precision/tags", () => [["v5", 1], ["v5.1", 2], ["v5.1.0", 2], ["v4.2", 0]].map(([name, sha]) => ({
    name, commit: {sha: `aaaa${String(sha).padStart(36, "0")}`},
  })));
  lazyRoute("/github/repos/o/moved/tags", () => ["v1", "v1.1.0"].map(name => ({name, commit: {sha: `aaaa${"3".padStart(36, "0")}`}})));
  lazyRoute("/github/repos/o/shared/tags", () => ["v2.0.0", "v1.0.0"].map(name => ({name, commit: {sha: oldDigest}})));
  const dir = writeTree("actions-hash", {".github/workflows/ci.yaml": workflowSteps(
    `actions/checkout@${oldDigest} # v4.2.0`,
    `actions/setup-node@${oldDigest} # v10.0.0`,
    `o/precision@${oldDigest} # v4`,
    `o/precision@${oldDigest} # v4.2`,
    `o/moved@${oldDigest} # v1`,
    `o/moved/same@AAAA${"3".padStart(36, "0")} # v1`,
    `actions/setup-node/same@BBBB${"10".padStart(36, "0")} # v10.0.0`,
    `o/shared@${oldDigest} # v1.0.0`,
    "o/shared@v1.0.0",
    `o/shared/same@${oldDigest}`,
  ), ".github/workflows/plain.yaml": workflowSteps(`o/precision@AAAA${"0".repeat(36)}`)});
  expect((await captureCli(["-n", "--forgeapi", githubUrl, "-M", "actions", "-i", "actions/setup-node",
    "-f", join(dir, ".github/workflows/ci.yaml")])).stdout).toMatch(/ dddd000 +bbbb000 /);
  const {results} = await updates({files: [join(dir, ".github/workflows")], modes: ["actions"], forgeapi: githubUrl,
    noCache: true, color: false, update: true, pin: {"o/shared": "^2"}});
  const byFile = (name: string) => Object.entries<any>(results.actions).find(([file]) => file.endsWith(name))![1];
  expect(byFile("ci.yaml")).toMatchObject({
    "actions/checkout": {old: "4.2.0", new: "10.0.1"},
    "actions/setup-node": {old: "v10.0.0", new: "v10.0.0", newDigest: "bbbb000"},
    "o/moved": {old: "v1", new: "v1", oldDigest: "dddd000", newDigest: "aaaa000"},
  });
  expect(read(dir, ".github/workflows/ci.yaml")).toBe(workflowSteps(
    "actions/checkout@cccc000000000000000000000000000000000011 # v10.0.1",
    "actions/setup-node@bbbb000000000000000000000000000000000010 # v10.0.0",
    "o/precision@aaaa000000000000000000000000000000000002 # v5.1.0",
    "o/precision@aaaa000000000000000000000000000000000002 # v5.1",
    "o/moved@aaaa000000000000000000000000000000000003 # v1",
    `o/moved/same@AAAA${"3".padStart(36, "0")} # v1`,
    `actions/setup-node/same@BBBB${"10".padStart(36, "0")} # v10.0.0`,
    `o/shared@${oldDigest} # v2.0.0`,
    "o/shared@v2.0.0",
    `o/shared/same@${oldDigest}`,
  ));
  expect(byFile("plain.yaml")["o/precision"].new).toBe("5.1.0");
  expect(Object.keys(byFile("ci.yaml"))).not.toContain("o/moved/same");
  expect(Object.keys(byFile("ci.yaml"))).not.toContain("actions/setup-node/same");
  expect(Object.keys(byFile("ci.yaml"))).not.toContain("o/shared/same");
  expect(read(dir, ".github/workflows/plain.yaml")).toBe(workflowSteps(`o/precision@aaaa${"2".padStart(36, "0")}`));
});

test("actions composite action discovery", async () => {
  const {results} = await runCliExec([...actionsArgs, "-j", "-f", fixture("actions-composite/.github")]);
  const byFile = (suffix: string) => Object.entries<any>(results.actions).find(([file]) => file.replaceAll("\\", "/").endsWith(suffix))![1];
  expect(byFile("workflows/ci.yml")["actions/checkout"].new).toBe("10");
  expect(byFile("my-action/action.yml")["actions/setup-node"].new).toBe("10.0.0");
  expect(byFile("nested/sub/action.yaml")["actions/checkout"].new).toBe("10");
});

test("actions composite action update, in every forge dir", async () => {
  const dir = writeTree("composite-update", Object.fromEntries(forgeDirs.flatMap(forgeDir => [
    [`${forgeDir}/workflows/ci.yml`, workflowSteps("actions/checkout@v2")],
    [`${forgeDir}/actions/my-action/action.yml`, "name: my-action\nruns:\n  using: composite\n  steps:\n    - uses: actions/setup-node@v1.0\n      shell: bash\n"],
  ])));
  await runCliExec(["-u", ...actionsArgs, "-f", dir]);
  for (const forgeDir of forgeDirs) {
    expect(read(dir, forgeDir, "workflows", "ci.yml")).toContain("actions/checkout@v10");
    expect(read(dir, forgeDir, "actions", "my-action", "action.yml")).toContain("actions/setup-node@v10.0.0");
  }
});

const dockerDeps = async (...args: Array<string>) => (await runCliExec(["-c", "--dockerapi", dockerUrl, "-M", "docker", "-j", ...args])).results.docker;

test.each([
  ["Dockerfile", fixture("docker/Dockerfile"), [], {
    "node:18": {old: "18", new: "22", info: "https://hub.docker.com/_/node"},
    "node:20": {old: "20", new: "22"},
    "postgres": {old: "15-alpine", new: "17-alpine", info: "https://hub.docker.com/_/postgres"},
  }],
  ["compose", composeFixture, [], {node: {old: "18", new: "22"}, postgres: {old: "15-alpine", new: "17-alpine"}, redis: {old: "7", new: "8"}}],
  ["compose include filter", composeFixture, ["-i", "node"], {node: {old: "18", new: "22"}}],
  ["compose exclude filter", composeFixture, ["-e", "node"], {postgres: {old: "15-alpine", new: "17-alpine"}, redis: {old: "7", new: "8"}}],
  ["workflow", dockerActionsDir, [], {node: {old: "18", new: "22"}, postgres: {old: "15", new: "17"}, redis: {old: "7", new: "8"}}],
])("docker %s", async (name, file, args, expected) => {
  const [dependencies] = Object.values<any>(await dockerDeps("-f", file, ...args));
  expect(Object.keys(dependencies)).toEqual(Object.keys(expected));
  expect(dependencies).toMatchObject(expected);
  if (name === "workflow") {
    const crlfFile = join(writeTree("docker-actions-crlf", {".github/workflows/ci.yaml": read(file, "ci.yaml").replaceAll("\n", "\r\n")}), ".github/workflows/ci.yaml");
    expect(Object.values(await dockerDeps("-f", crlfFile))[0]).toEqual(dependencies);
  }
});

test("docker allowedVersions compares floating tags with Docker semantics", async () => {
  const dir = writeTree("docker-allowed", {
    "Dockerfile": "FROM node:18\nFROM ubuntu:22.04\n",
    "renovate.json": JSON.stringify({packageRules: [
      {matchPackageNames: ["node"], allowedVersions: "<22"}, {matchPackageNames: ["ubuntu"], allowedVersions: "24.04"},
    ]}),
  });
  lazyRoute("/docker/v2/repositories/library/ubuntu/tags", () => ({count: 3, results: ["22.04", "24.04", "26.04"].map(name => ({name}))}));
  await updates({files: [join(dir, "Dockerfile")], modes: ["docker"], dockerapi: dockerUrl, update: true, color: false, noCache: true});
  expect(read(dir, "Dockerfile")).toBe("FROM node:20\nFROM ubuntu:24.04\n");
});

test.each([1, 5])("docker digest refresh respects cooldown for a Docker Hub and a registry tag aged %sd, then reports nothing", async days => {
  const oldDigest = `sha256:${"a".repeat(64)}`;
  const newDigest = `sha256:${"b".repeat(64)}`;
  const pushed = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const input = `FROM example/digest-${days}:20@${oldDigest}\nFROM ${mockUrl.replace("http://", "")}/example/digest-${days}:20@${oldDigest}\n`;
  const file = join(writeTree("docker-digest-age", {Dockerfile: input}), "Dockerfile");
  lazyRoute(`/docker/v2/repositories/example/digest-${days}/tags`, () => ({count: 1, results: [{name: "20", tag_last_pushed: pushed, digest: newDigest}]}));
  lazyRoute(`/v2/example/digest-${days}/tags/list`, () => ({tags: ["20"]}));
  routes.set(`/v2/example/digest-${days}/manifests/20`, (req, res) => {
    if (req.method === "HEAD") res.writeHead(200, {"docker-content-digest": newDigest}).end();
    else res.end(JSON.stringify({annotations: {"org.opencontainers.image.created": pushed}}));
  });
  const output = await updates(apiOpts({files: [file], modes: ["docker"], cooldown: "3d", update: true}));
  expect(output.errors).toBeUndefined();
  expect(Boolean(output.results.docker)).toBe(days >= 3);
  expect(read(file)).toBe(days >= 3 ? input.replaceAll(oldDigest, () => newDigest) : input);
  expect((days >= 3 ? await updates(apiOpts({files: [file], modes: ["docker"], cooldown: "3d"})) : output).message).toContain("up to date");
});

test("docker digest pins ignore inherited tag dates for age and cooldown", async () => {
  const oldDigest = `sha256:${"a".repeat(64)}`;
  const newDigest = `sha256:${"b".repeat(64)}`;
  const image = `${mockUrl.replace("http://", "")}/example/inherited-tag`;
  const input = `FROM ${image}:constructor@${oldDigest}\n`;
  const file = join(writeTree("docker-inherited-tag", {Dockerfile: input}), "Dockerfile");
  lazyRoute("/v2/example/inherited-tag/tags/list", () => ({tags: []}));
  routes.set("/v2/example/inherited-tag/manifests/constructor", (req, res) => {
    if (req.method === "HEAD") res.writeHead(200, {"docker-content-digest": newDigest}).end();
    else res.end(JSON.stringify({annotations: {"org.opencontainers.image.created": "2024-01-01T00:00:00Z"}}));
  });
  expect(Object.values((await updates(apiOpts({files: [file], modes: ["docker"]}))).results.docker)[0][image].age).toBeUndefined();
  const output = await updates(apiOpts({files: [file], modes: ["docker"], cooldown: "3d", update: true}));
  expect(output.errors).toBeUndefined();
  expect(Object.values(output.results.docker)[0][image])
    .toMatchObject({old: "constructor", new: "constructor", oldDigest: "aaaaaaa", newDigest: "bbbbbbb"});
  expect(read(file)).toBe(input.replace(oldDigest, () => newDigest));
});

test("actions mode does not include docker from workflows", async () => {
  expect((await runCliExec([...actionsArgs, "-j", "-f", actionsDir, "-f", dockerActionsDir])).results.docker).toBeUndefined();
});

test("docker update rewrites Dockerfiles, compose files and workflows", async () => {
  const workflow = lines(
    "name: ci",
    "on: [push]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    '    container: &node "node:18"',
    "    services:",
    "      db:",
    "        image: postgres:15",
    "    steps:",
    "      - uses: &step docker://node:18",
    "      - run: |",
    "          cat >fragment.yml <<'EOF'",
    "          uses: docker://node:18",
    "          EOF",
    "  test2:",
    "    runs-on: ubuntu-latest",
    "    container:",
    "      image: redis:7",
    "    steps:",
    "      - run: echo test",
  );
  const dir = writeTree("docker-update", {
    "Dockerfile": "FROM node:18\nRUN npm install\n",
    "docker-compose.yaml": "services:\n  web:\n    image: &node node:18\n  db:\n    image: redis:7\n",
    ".github/workflows/ci.yaml": workflow,
    "action.yml": "runs:\n  using: docker\n  image: 'docker://node:18'\n",
  });
  await runCliExec(["-u", "-c", "--dockerapi", dockerUrl, "-M", "docker", "-f", dir]);
  expect(read(dir, "Dockerfile")).toBe("FROM node:22\nRUN npm install\n");
  expect(read(dir, "docker-compose.yaml")).toBe("services:\n  web:\n    image: &node node:22\n  db:\n    image: redis:8\n");
  expect(read(dir, ".github/workflows/ci.yaml")).toBe(workflow
    .replace('container: &node "node:18"', 'container: &node "node:22"')
    .replace("image: postgres:15", "image: postgres:17")
    .replace("- uses: &step docker://node:18", "- uses: &step docker://node:22")
    .replace("image: redis:7", "image: redis:8"));
  expect(read(dir, "action.yml")).toBe("runs:\n  using: docker\n  image: 'docker://node:22'\n");
});

test("docker directory discovery covers every recognized filename", async () => {
  const dockerDir = fixture("docker");
  const byName = Object.fromEntries(Object.entries<any>(await dockerDeps("-f", dockerDir)).map(([file, deps]) => [basename(file), deps]));
  expect(Object.keys(byName).sort()).toEqual(["Dockerfile", "Dockerfile.dev", "compose.yaml", "docker-compose.yaml", "docker-stack.yml"]);
  expect(byName["Dockerfile.dev"].node).toMatchObject({old: "18", new: "22"});
  expect(byName["docker-stack.yml"].node).toMatchObject({old: "18", new: "22"});
  expect(Object.keys(await dockerDeps("-f", fixture("docker/Dockerfile")))).toEqual([join("fixtures", "docker", "Dockerfile")]);

  const linked = join(testDir, "docker-dir-symlink");
  symlinkSync(dockerDir, linked, "junction");
  expect(Object.keys(await dockerDeps("-f", linked))).toHaveLength(5);

  const linkedFile = join(testDir, "docker-file-symlink");
  const target = join(dockerDir, "Dockerfile.dev");
  symlinkSync(target, linkedFile);
  for (const [first, second] of [[linkedFile, target], [target, linkedFile]]) {
    expect(Object.keys(await dockerDeps("-f", first, "-f", second))).toHaveLength(1);
  }
});

test("fetch error includes URL and no stack trace", async () => {
  const url = `${mockUrl}/fetch-error/`;
  const {errors = []} = await updates(apiOpts({registry: url, timeout: 1000}));
  expect(errors.length).toBeGreaterThan(0);
  for (const {error} of errors) {
    expect(error).toContain(url);
    expect(error).not.toContain("    at ");
  }
});

test.each([
  "https://user:secret@registry.test", "https://user:first@second@registry.test",
])("api errors, cli errors and verbose fetch logs redact the credentials of %s", async registry => {
  const dir = writeTree("redacted-registry", {"package.json": '{"dependencies":{"noty":"3.1.0"}}', ".npmrc": `registry=${registry}`});
  let verbose = "";
  const {errors} = await cliStderr.run(text => { verbose += text; }, () =>
    updates(apiOpts({files: [join(dir, "package.json")], registry: undefined, verbose: true, noColor: true})));
  expect(errors).toMatchObject([{error: expect.stringContaining("Failed to fetch https://registry.test/noty")}]);
  expect(verbose).toContain("GET");
  expect(JSON.stringify([errors, verbose])).not.toMatch(/user:|secret|first|second/);
  expect((await rejection(updates({modes: [registry]})))?.message).toMatch("Invalid mode: https://registry.test, expected one of:");
  const cli = await captureCli(["-j", "-M", registry]);
  expect([cli.exitCode, JSON.parse(cli.stdout).error]).toEqual([1, expect.stringContaining("Invalid mode: https://registry.test,")]);
});

function runWithConfig(config: string, args: string) {
  const dir = writeTree("config", {
    "package.json": JSON.stringify(testPkg, null, 2),
    ".npmrc": `registry=${npmUrl}\nsave-exact=false`,
    "updates.config.js": `module.exports = ${config};\n`,
  });
  return captureCli([...args.split(" "), "-c", "--no-cache", "--forgeapi", githubUrl, "--pypiapi", pypiUrl,
    "--jsrapi", jsrUrl, "--goproxy", goProxyUrl, "--cargoapi", cargoUrl, "-f", join(dir, "package.json")]);
}

test.each([
  ["errorOnOutdated", "-j -i noty", "noty"],
  ["errorOnUnchanged", "-j -i svgstore", "All dependencies are up to date."],
])("config %s exits with code 2", async (option, args, output) => {
  const {stdout, exitCode} = await runWithConfig(`{${option}: true}`, args);
  expect(exitCode).toBe(2);
  expect(stdout).toContain(output);
});

test("config cli overrides config", async () => {
  const {stdout} = await runWithConfig("{minor: true}", "-j -i gulp-sourcemaps -P");
  expect(JSON.parse(stdout).results.npm.dependencies["gulp-sourcemaps"].new).toBe("2.0.1");
});

test("config json yields JSON error output without -j flag", async () => {
  const registry = `${mockUrl}/config-fetch-error/`;
  const fetchError = await runWithConfig("{json: true}", `-i noty --registry ${registry} -T 1000`);
  expect(fetchError.exitCode).toBe(1);
  expect(JSON.parse(fetchError.stdout).errors[0].error).toContain(registry);
  const invalidPin = await runWithConfig("{}", "-j -l foo");
  expect(invalidPin.exitCode).toBe(1);
  expect(JSON.parse(invalidPin.stdout).error).toContain("Invalid pin: foo");
});

test("a second api run re-requests rather than answering from the finished run's cache", async () => {
  const dir = writeTree("api-rerun", {"package.json": JSON.stringify({dependencies: {"dynamic-noty": "3.1.0"}})});
  let latest = "3.1.4";
  routes.set("/npm/dynamic-noty", (_, res) => res.send(gzipSync(JSON.stringify({
    name: "dynamic-noty", "dist-tags": {latest}, versions: {"3.1.0": {}, "3.1.4": {}, "3.2.1": {}},
  }), gzipOptions)));
  const run = async () => (await npmUpdates({files: [join(dir, "package.json")], include: ["dynamic-noty"]}))["dynamic-noty"].new;
  expect(await run()).toBe("3.1.4");
  latest = "3.2.1";
  expect(await run()).toBe("3.2.1");
});

test("api messages, filters, undated deps held under cooldown and mode validation", async () => {
  const emptyOutput = await updates(apiOpts({files: [emptyFile]}));
  expect(emptyOutput.message).toBe("No dependencies found, nothing to do.");
  expect(emptyOutput.results).toEqual({});
  expect((await updates(apiOpts({include: ["updates"], cooldown: "999999d"}))).message).toBe("All dependencies are up to date.");
  lazyRoute("/github/repos/o/undated/commits", () => [{sha: "def5678901234", commit: {}}]);
  lazyRoute("/npm/constructor", () => ({name: "constructor", "dist-tags": {latest: "2.0.0"}, versions: {"2.0.0": {}}}));
  const undatedFile = join(writeTree("undated", {"package.json": JSON.stringify({dependencies: {
    undated: "github:o/undated#abc1234", constructor: "1.0.0",
  }, constructor: {constructor: "1.0.0"}})}), "package.json");
  const undated = await npmUpdates({files: [undatedFile]});
  expect(undated.undated).toMatchObject({new: "def5678"});
  expect(undated.constructor).toMatchObject({new: "2.0.0"});
  expect((await updates(apiOpts({files: [undatedFile], types: ["constructor"]}))).results).toMatchObject({npm: {
    constructor: {constructor: {old: "1.0.0", new: "2.0.0"}},
  }});
  expect((await updates(apiOpts({files: [undatedFile], cooldown: "1d"}))).message).toBe("All dependencies are up to date.");
  expect(Object.keys(await npmUpdates({include: [/^noty$/]}))).toEqual(["noty"]);
  expect(Object.keys(await npmUpdates({include: ["noty", "gulp-sourcemaps"], exclude: [/sourcemaps/]}))).toEqual(["noty"]);
  expect((await updates(apiOpts({include: ["noty"], modes: ["pypi"]}))).message).toBe("No dependencies found, nothing to do.");
  expect((await rejection(updates(apiOpts({modes: ["nope"]}))))?.message).toMatch("Invalid mode: nope");
});

test.each([
  ["greatest", {greatest: true}, "2.6.5"],
  ["patch", {patch: true}, "2.0.1"],
  ["minor", {minor: true}, "2.6.5"],
  ["greatest array", {greatest: ["gulp-sourcemaps"]}, "2.6.5"],
  ["greatest regex", {greatest: [/^gulp/]}, "2.6.5"],
  ["overrides target a package", {overrides: [{include: ["gulp-sourcemaps"], greatest: true}]}, "2.6.5"],
  ["overrides exclude within a rule", {overrides: [{exclude: ["noty"], greatest: true}]}, "2.6.5"],
])("api %s", async (_name, options, gulpVersion) => {
  const dependencies = await npmUpdates({include: ["gulp-sourcemaps", "noty"], ...options});
  expect([dependencies["gulp-sourcemaps"].new, dependencies.noty.new]).toEqual([gulpVersion, "3.1.4"]);
});

test("api cooldown overrides apply per package and last match wins", async () => {
  const dependencies = await npmUpdates({include: ["noty", "updates"], cooldown: "999999d", overrides: [{include: ["noty"], cooldown: 0}]});
  expect(dependencies.noty.new).toBe("3.1.4");
  expect(dependencies.updates).toBeUndefined();
  const lastMatch = await npmUpdates({
    include: ["noty"], cooldown: "999999d", overrides: [{include: ["noty"], cooldown: "999999d"}, {include: ["noty"], cooldown: 0}],
  });
  expect(lastMatch.noty.new).toBe("3.1.4");
});

test("pypi dotted groups, build requirements and uv dev-dependencies are collected, declined and unchanged rewrites are not reported, ages use the earliest upload", async () => {
  lazyRoute("/pypi/pypi/requests/json", () => ({info: {name: "requests", version: "2.32.5"}, releases: {"2.32.5": [
    {upload_time_iso_8601: new Date(Date.now() - 24 * 3600 * 1000).toISOString()},
    {upload_time_iso_8601: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString()},
  ]}}));
  const pyproject = lines(
    `[project]`,
    `dependencies = ["djlint>=1.30.0,!=1.31.0", "requests~=2.32", "requests>=2.28.0; sys_platform == 'win32'", "requests>=2.32.5; sys_platform != 'win32'"]`,
    ``,
    `[project.optional-dependencies]`,
    `"extra.one" = ["PyYAML>=1.0", "requests>=2.28.0; sys_platform == 'win32'", "requests>=2.31.0; sys_platform != 'win32'"]`,
    ``,
    `[dependency-groups]`,
    `"test.unit" = ["types-paramiko>=3.4.0.20240423"]`,
    ``,
    `[build-system]`,
    `requires = ["setuptools", "PyYAML==1.0"]`,
    ``,
    `[tool.uv]`,
    `dev-dependencies = ["setuptools", "types-requests==2.32.0.20240622"]`,
  );
  const file = join(writeTree("pypi-groups", {"pyproject.toml": pyproject}), "pyproject.toml");
  const {results: {pypi}, errors} = await updates(apiOpts({files: [file], modes: ["pypi"], update: true, cooldown: "3d"}));
  expect(errors).toBeUndefined();
  expect(pypi["project.optional-dependencies.extra.one"].PyYAML.new).toBe("6.0");
  expect(Object.keys(pypi["project.optional-dependencies.extra.one"])).toEqual(["PyYAML",
    "requests>=2.28.0; sys_platform == 'win32'", "requests>=2.31.0; sys_platform != 'win32'"]);
  expect(pypi["dependency-groups.test.unit"]["types-paramiko"].new).toBe("3.5.0.20250801");
  expect(pypi["build-system.requires"].PyYAML).toMatchObject({old: "1.0", new: "6.0"});
  expect(pypi["tool.uv.dev-dependencies"]["types-requests"]).toMatchObject({old: "2.32.0.20240622", new: "2.32.4.20250611"});
  expect(pypi["project.dependencies"]).toMatchObject({requests: {old: "2.28.0", new: "2.32.5", age: "1w"}});
  expect(read(file)).toBe(pyproject
    .replace("PyYAML>=1.0", "PyYAML>=6.0").replace("types-paramiko>=3.4.0.20240423", "types-paramiko>=3.5.0.20250801")
    .replace("PyYAML==1.0", "PyYAML==6.0").replace("types-requests==2.32.0.20240622", "types-requests==2.32.4.20250611")
    .replaceAll("requests>=2.28.0", "requests>=2.32.5").replace("requests>=2.31.0", "requests>=2.32.5"));
  expect((await captureCli(["-E", ...apiArgs, "-f", file])).exitCode).toBe(0);
});

test.each([
  [{allowedVersions: "~=2.31"}, "2.32.5"], [{allowedVersions: "!=3.0.0"}, "2.32.5"], [{allowedVersions: "^2.31.0"}, "2.32.5"],
  [{matchDepNames: ["allowed_pkg"], allowedVersions: "<=2.31.0"}, "2.31.0"], [{matchDepNames: ["allowed_pkg"], enabled: false}, ""],
])("pypi rules match normalized names and accept allowedVersions %j", async (rule, expected) => {
  const dir = writeTree("pypi-allowed", {
    "pyproject.toml": '[project]\ndependencies = ["allowed_pkg==2.30.0"]\n',
    "renovate.json": JSON.stringify({packageRules: [{matchPackageNames: ["allowed-pkg"], ...rule}]}),
  });
  lazyRoute("/pypi/pypi/allowed-pkg/json", () => ({info: {name: "allowed-pkg", version: "3.0.0"},
    releases: Object.fromEntries(["2.31.0", "2.32.0", "2.32.5", "3.0.0"].map(version => [version, [{}]]))}));
  const output = await updates(apiOpts({files: [join(dir, "pyproject.toml")]}));
  expect(output.errors).toBeUndefined();
  expect(output.results).toEqual(expected ?
    {pypi: {"project.dependencies": {allowed_pkg: expect.objectContaining({new: expected})}}} : {});
});

test("invalid allowedVersions errors for the dependencies it matches", async () => {
  const dir = writeTree("npm-pypi-allowed", {
    "package.json": JSON.stringify({dependencies: {"pypi-range-pkg": "1.0.0"}}),
    "pyproject.toml": '[project]\ndependencies = ["PyYAML==1.0"]\n',
    "renovate.json": JSON.stringify({packageRules: [
      {matchPackageNames: ["pypi-range-pkg"], allowedVersions: "~=1.0"}, {matchPackageNames: ["PyYAML"], allowedVersions: "(,8.0.0)"},
    ]}),
  });
  lazyRoute("/npm/pypi-range-pkg", () => ({name: "pypi-range-pkg", "dist-tags": {latest: "1.1.0"}, versions: {"1.1.0": {}}}));
  expect((await updates(apiOpts({files: [join(dir, "package.json"), join(dir, "pyproject.toml")]}))).errors).toMatchObject([
    {mode: "npm", name: "pypi-range-pkg", error: "Invalid npm allowedVersions: ~=1.0"},
    {mode: "pypi", name: "PyYAML", error: "Invalid pypi allowedVersions: (,8.0.0)"},
  ]);
});

test.each(["PyYAML", "pyyaml"])("a pypi pin holds, keyed by the authored spelling or the normalized one: %s", async key => {
  const {pypi} = (await updates(apiOpts({files: [uvFile], modes: ["pypi"], include: ["PyYAML"], pin: {[key]: "<6.0"}}))).results;
  expect(pypi["dependency-groups.dev"].PyYAML.new).toBe("5.4.1");
});

test("non-workspace manifests keep distinct dependencies and duplicate identities", async () => {
  const manifest = (name: string, version: string) => `${JSON.stringify({dependencies: {[name]: version}}, null, 2)}\n`;
  const dir = writeTree("multi-manifest", {
    "a/package.json": manifest("noty", "3.1.0"),
    "b/package.json": manifest("noty", "3.1.0"),
    "c/package.json": manifest("gulp-sourcemaps", "2.0.0"),
  });
  const files = ["a", "b", "c"].map(subdir => join(dir, subdir, "package.json"));
  const {npm} = (await updates(apiOpts({files, update: true}))).results;
  expect(Object.values(npm).filter(section => "noty" in section)).toHaveLength(2);
  expect(files.map(file => read(file))).toEqual([manifest("noty", "3.1.4"), manifest("noty", "3.1.4"), manifest("gulp-sourcemaps", "2.6.5")]);
});

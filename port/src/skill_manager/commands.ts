/** Confirmation-gated, code-owned subprocess adapters for skill sources.
 *
 * TypeScript port of `src/agent_bus/skill_manager/commands.py`. Public names
 * mirror the Python module 1:1 (snake_case); Python `ValueError` becomes a
 * plain `Error` with the same message, the frozen dataclasses become classes,
 * and keyword-only arguments become a single options object. Subprocesses run
 * via `execFileSync` with an argv array only (never a shell string), under the
 * same allowlisted command IDs (`git-init`, `git-remote`, `git-fetch`,
 * `git-checkout`, `npm-pack`, `skills-add`) and the same isolated environment.
 *
 * Capture semantics note: Python streams stdout/stderr via `selectors` and
 * caps their combined size, and kills the child's whole process group on
 * timeout. `execFileSync` cannot return stderr for a successful process and
 * only signals the direct child, so here stderr is empty on success and the
 * output cap is enforced per stream by Node plus a combined post-check.
 */

import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { devNull, constants as os_constants } from "node:os";
import path from "node:path";

export class CommandPreview {
    readonly command_id: string;
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly environment: readonly (readonly [string, string])[];
    readonly network: boolean;

    constructor(
        command_id: string,
        argv: readonly string[],
        cwd: string,
        environment: readonly (readonly [string, string])[],
        network: boolean,
    ) {
        this.command_id = command_id;
        this.argv = argv;
        this.cwd = cwd;
        this.environment = environment;
        this.network = network;
    }
}

export class CommandResult {
    readonly command_id: string;
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly returncode: number;
    readonly stdout: string;
    readonly stderr: string;

    constructor(command_id: string, argv: readonly string[], cwd: string, returncode: number, stdout: string, stderr: string) {
        this.command_id = command_id;
        this.argv = argv;
        this.cwd = cwd;
        this.returncode = returncode;
        this.stdout = stdout;
        this.stderr = stderr;
    }
}

interface _CommandSpec {
    arguments: readonly string[];
    cwd: string;
    environment: Record<string, string>;
}

export class OperationDeclined extends Error {
    constructor(message: string) {
        super(message);
        this.name = "OperationDeclined";
    }
}

export class CommandUnavailable extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CommandUnavailable";
    }
}

export class CommandFailed extends Error {
    readonly command_id: string;
    readonly returncode: number;

    constructor(command_id: string, returncode: number) {
        super(`${command_id} exited with status ${returncode}`);
        this.name = "CommandFailed";
        this.command_id = command_id;
        this.returncode = returncode;
    }
}

export class CommandTimedOut extends CommandFailed {
    readonly timeout_s: number;

    constructor(command_id: string, timeout_s: number) {
        super(command_id, -1);
        this.name = "CommandTimedOut";
        this.message = `${command_id} exceeded its ${timeout_s}s timeout`;
        this.timeout_s = timeout_s;
    }
}

export class CommandOutputTooLarge extends CommandFailed {
    constructor(command_id: string) {
        super(command_id, -1);
        this.name = "CommandOutputTooLarge";
        this.message = `${command_id} exceeded the output limit`;
    }
}

interface _Command {
    executable: string;
    network: boolean;
    build: (arguments_: readonly string[]) => _CommandSpec;
}

export type Confirm = (preview: CommandPreview) => boolean;

const _PACKAGE_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const _SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;
const _VERSION_RE = /^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const _COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const _TARGET_ARGS: Readonly<Record<string, string>> = { agy: "antigravity", claude: "claude-code", opencode: "opencode", pi: "pi" };
const _MAX_TIMEOUT = 300;
const _MAX_OUTPUT_BYTES = 1024 * 1024;
const _DEFPATH = "/bin:/usr/bin";

function _is_printable_cp(code_point: number): boolean {
    if (code_point < 0x20) return false;
    if (code_point >= 0x7f && code_point <= 0xa0) return false;
    if (code_point === 0xad) return false;
    if (code_point >= 0x2000 && code_point <= 0x200a) return false;
    if (code_point === 0x2028 || code_point === 0x2029 || code_point === 0x202f || code_point === 0x205f || code_point === 0x3000) return false;
    if (code_point >= 0x200b && code_point <= 0x200f) return false;
    if (code_point >= 0x202a && code_point <= 0x202e) return false;
    if (code_point >= 0x2060 && code_point <= 0x2064) return false;
    if (code_point === 0xfeff) return false;
    if (code_point >= 0xfff0 && code_point <= 0xffff) return false;
    return true;
}

function _is_printable(text: string): boolean {
    for (const ch of text) {
        if (!_is_printable_cp(ch.codePointAt(0) ?? 0)) return false;
    }
    return true;
}

function _text(value: string, name: string): string {
    if (typeof value !== "string" || !value || [...value].length > 4096 || !_is_printable(value)) {
        throw new Error(`${name} must be a non-empty printable string`);
    }
    return value;
}

function _https_repository(value: string): string {
    const checked = _text(value, "repository");
    if (!checked.startsWith("https://") || /[@?#\\]/.test(checked)) {
        throw new Error("repository must be an HTTPS URL without credentials, query, or fragment");
    }
    const host_and_path = checked.slice("https://".length);
    const slash = host_and_path.indexOf("/");
    if (slash === -1) {
        throw new Error("repository must have a valid HTTPS host and path");
    }
    const host = host_and_path.slice(0, slash);
    const path_part = host_and_path.slice(slash + 1);
    if (!/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(host)) {
        throw new Error("repository must have a valid HTTPS host and path");
    }
    if (!path_part || path_part.startsWith("-") || path_part.split("/").includes("..")) {
        throw new Error("repository path is invalid");
    }
    return checked;
}

function _is_symlink(p: string): boolean {
    try {
        return lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

function _is_dir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function _staging_root(value: string): string {
    const checked = _text(value, "staging root");
    if (!path.isAbsolute(checked) || checked.split("/").includes("..") || !path.basename(checked).startsWith("skill-manager-")) {
        throw new Error("staging root must be an absolute skill-manager-* directory");
    }
    if (_is_symlink(checked) || !_is_dir(checked)) {
        throw new Error("staging root must be an existing real directory");
    }
    return realpathSync(checked);
}

function _git_environment(root: string): Record<string, string> {
    const home = path.join(root, "home");
    const temp = path.join(root, "tmp");
    const template = path.join(root, "empty-template");
    if (!_is_dir(home) || !_is_dir(temp) || !_is_dir(template)) {
        throw new Error("git staging home, temp, and empty-template directories must exist");
    }
    return {
        HOME: home,
        TMPDIR: temp,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_TERMINAL_PROMPT: "0",
        GIT_LFS_SKIP_SMUDGE: "1",
        GIT_ALLOW_PROTOCOL: "https",
        GIT_TEMPLATE_DIR: template,
    };
}

function _git_repo(root: string): string {
    const repo = path.join(root, "git");
    if (_is_symlink(repo) || !_is_dir(repo)) {
        throw new Error("staged git repository does not exist as a real directory");
    }
    return realpathSync(repo);
}

function _build_git_init(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 1) {
        throw new Error("git-init expects a staging root");
    }
    const root = _staging_root(arguments_[0] as string);
    const repo = path.join(root, "git");
    if (statSync(repo, { throwIfNoEntry: false }) !== undefined || _is_symlink(repo)) {
        throw new Error("git staging destination already exists");
    }
    return { arguments: ["init", "--quiet", repo], cwd: root, environment: _git_environment(root) };
}

export function _build_git_remote(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 2) {
        throw new Error("git-remote expects repository and staging root");
    }
    const repository = _https_repository(arguments_[0] as string);
    const root = _staging_root(arguments_[1] as string);
    const repo = _git_repo(root);
    return {
        arguments: ["-C", repo, "remote", "add", "origin", repository],
        cwd: root,
        environment: _git_environment(root),
    };
}

export function _build_git_fetch(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 2) {
        throw new Error("git-fetch expects a full commit SHA and staging root");
    }
    const ref = _text(arguments_[0] as string, "git-fetch argument");
    const staging_root = _text(arguments_[1] as string, "git-fetch argument");
    if (!_COMMIT_RE.test(ref)) {
        throw new Error("git ref must be a full 40- or 64-character commit SHA");
    }
    const root = _staging_root(staging_root);
    const repo = _git_repo(root);
    return {
        arguments: [
            "-c", "http.followRedirects=false",
            "-c", "protocol.allow=never",
            "-c", "protocol.https.allow=always",
            "-C", repo, "fetch", "--depth=1", "--no-tags", "origin", ref,
        ],
        cwd: root,
        environment: _git_environment(root),
    };
}

function _build_git_checkout(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 1) {
        throw new Error("git-checkout expects a staging root");
    }
    const root = _staging_root(arguments_[0] as string);
    const repo = _git_repo(root);
    return {
        arguments: ["-C", repo, "checkout", "--detach", "--quiet", "FETCH_HEAD"],
        cwd: root,
        environment: _git_environment(root),
    };
}

export function _build_npm_pack(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 3) {
        throw new Error("npm-pack expects package, exact version, and staging root");
    }
    const pkg = _text(arguments_[0] as string, "npm-pack argument");
    const version = _text(arguments_[1] as string, "npm-pack argument");
    const staging_root = _text(arguments_[2] as string, "npm-pack argument");
    if (!_PACKAGE_RE.test(pkg) || pkg.startsWith("-")) {
        throw new Error("npm package name is invalid");
    }
    if (!_VERSION_RE.test(version)) {
        throw new Error("npm version must be an exact semantic version");
    }
    const root = _staging_root(staging_root);
    const destination = path.join(root, "npm");
    if (_is_symlink(destination) || !_is_dir(destination)) {
        throw new Error("npm staging destination must be a real directory");
    }
    const home = path.join(root, "home");
    const temp = path.join(root, "tmp");
    if (!_is_dir(home) || !_is_dir(temp)) {
        throw new Error("npm staging home and temp directories must exist");
    }
    return {
        arguments: ["pack", "--ignore-scripts", "--json", "--pack-destination", destination, `${pkg}@${version}`],
        cwd: root,
        environment: {
            HOME: home,
            TMPDIR: temp,
            npm_config_userconfig: devNull,
            npm_config_globalconfig: devNull,
            npm_config_cache: path.join(root, "npm-cache"),
            npm_config_ignore_scripts: "true",
            npm_config_audit: "false",
            npm_config_fund: "false",
            CI: "1",
        },
    };
}

export function _build_skills_add(arguments_: readonly string[]): _CommandSpec {
    if (arguments_.length !== 4) {
        throw new Error("skills-add expects repository, skill id, harness, and staging root");
    }
    const repository = _https_repository(_text(arguments_[0] as string, "skills-add argument"));
    const skill = _text(arguments_[1] as string, "skills-add argument");
    const harness = _text(arguments_[2] as string, "skills-add argument");
    const staging_root = _text(arguments_[3] as string, "skills-add argument");
    if (!_SKILL_NAME_RE.test(skill)) {
        throw new Error("skills-cli skill name is invalid");
    }
    const target_arg = _TARGET_ARGS[harness];
    if (target_arg === undefined) {
        throw new Error(`unsupported skills-cli harness: ${harness}`);
    }
    const root = _staging_root(staging_root);
    const home = path.join(root, "home");
    const temp = path.join(root, "tmp");
    if (!_is_dir(home) || !_is_dir(temp)) {
        throw new Error("skills-cli staging home and temp directories must exist");
    }
    return {
        arguments: ["add", repository, "--skill", skill, "--agent", target_arg, "--global", "--yes", "--copy"],
        cwd: root,
        environment: {
            HOME: home,
            TMPDIR: temp,
            XDG_CONFIG_HOME: path.join(home, ".config"),
            XDG_DATA_HOME: path.join(home, ".local", "share"),
            XDG_CACHE_HOME: path.join(home, ".cache"),
            XDG_STATE_HOME: path.join(home, ".local", "state"),
            CODEX_HOME: path.join(home, ".codex"),
            CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: devNull,
            GIT_TERMINAL_PROMPT: "0",
            GIT_ALLOW_PROTOCOL: "https",
            DISABLE_TELEMETRY: "1",
            DO_NOT_TRACK: "1",
            CI: "1",
        },
    };
}

export const _COMMANDS: Readonly<Record<string, _Command>> = {
    "git-init": { executable: "git", network: false, build: _build_git_init },
    "git-remote": { executable: "git", network: false, build: _build_git_remote },
    "git-fetch": { executable: "git", network: true, build: _build_git_fetch },
    "git-checkout": { executable: "git", network: false, build: _build_git_checkout },
    "npm-pack": { executable: "npm", network: true, build: _build_npm_pack },
    "skills-add": { executable: "skills", network: true, build: _build_skills_add },
};
export const COMMAND_IDS: ReadonlySet<string> = new Set(Object.keys(_COMMANDS));

function _which_absolute(name: string): string | null {
    const configured = process.env["PATH"] ?? _DEFPATH;
    let paths = configured.split(path.delimiter).filter((entry) => entry !== "" && path.isAbsolute(entry));
    if (paths.length === 0) {
        paths = _DEFPATH.split(path.delimiter).filter((entry) => entry !== "" && path.isAbsolute(entry));
    }
    if (paths.length === 0) return null;
    for (const dir of paths) {
        const candidate = path.join(dir, name);
        try {
            const info = statSync(candidate);
            if (!info.isFile()) continue;
            accessSync(candidate, constants.X_OK);
            return path.isAbsolute(candidate) ? candidate : null;
        } catch {
            continue;
        }
    }
    return null;
}

export function _child_environment(overrides: Readonly<Record<string, string>>, executable: string, command_id: string): Record<string, string> {
    const paths: string[] = [path.dirname(path.resolve(executable))];
    const dependencies = command_id === "skills-add" ? ["node", "git"] : command_id === "npm-pack" ? ["node"] : [];
    for (const name of dependencies) {
        const located = _which_absolute(name);
        if (located !== null) {
            const parent = path.dirname(path.resolve(located));
            if (!paths.includes(parent)) paths.push(parent);
        }
    }
    for (const entry of _DEFPATH.split(path.delimiter)) {
        if (entry !== "" && path.isAbsolute(entry) && !paths.includes(entry)) paths.push(entry);
    }
    const environment: Record<string, string> = { PATH: paths.join(path.delimiter), LANG: "C", LC_ALL: "C" };
    for (const [key, value] of Object.entries(overrides)) {
        environment[key] = value;
    }
    return environment;
}

function _shlex_quote(text: string): string {
    if (text === "") return "''";
    if (/^[a-zA-Z0-9_@%+=:,./-]+$/.test(text)) return text;
    return `'${text.replace(/'/g, `'"'"'`)}'`;
}

export function format_preview(preview: CommandPreview): string {
    /** Render the exact command, working directory, network status, and overrides for approval. */
    const lines: string[] = [
        preview.argv.map(_shlex_quote).join(" "),
        `cwd: ${preview.cwd}`,
        `network: ${preview.network ? "yes" : "no"}`,
    ];
    for (const [key, value] of preview.environment) {
        lines.push(`env ${key}=${value}`);
    }
    return lines.join("\n");
}

interface _ExecErrorInfo {
    code?: unknown;
    status?: unknown;
    signal?: unknown;
    stdout?: unknown;
    stderr?: unknown;
}

function _to_buffer(value: unknown): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.alloc(0);
}

function _capture_process(
    argv: readonly string[],
    cwd: string,
    environment: Record<string, string>,
    timeout_s: number,
    command_id: string,
): [number, string, string] {
    const executable = argv[0];
    if (executable === undefined) {
        throw new Error("empty command argv");
    }
    let stdout_buf: Buffer;
    try {
        const out = execFileSync(executable, [...argv.slice(1)], {
            cwd,
            env: environment,
            timeout: timeout_s * 1000,
            maxBuffer: _MAX_OUTPUT_BYTES,
            encoding: "buffer",
        });
        stdout_buf = out;
        if (stdout_buf.length > _MAX_OUTPUT_BYTES) {
            throw new CommandOutputTooLarge(command_id);
        }
        return [0, stdout_buf.toString("utf8"), ""];
    } catch (exc: unknown) {
        if (exc instanceof CommandOutputTooLarge) throw exc;
        const info = exc instanceof Error ? (exc as Error & _ExecErrorInfo) : null;
        if (info !== null && info.code === "ENOBUFS") {
            throw new CommandOutputTooLarge(command_id);
        }
        if (info !== null && info.code === "ETIMEDOUT") {
            throw new CommandTimedOut(command_id, timeout_s);
        }
        const out = _to_buffer(info?.stdout);
        const err_out = _to_buffer(info?.stderr);
        if (out.length + err_out.length > _MAX_OUTPUT_BYTES) {
            throw new CommandOutputTooLarge(command_id);
        }
        if (info !== null && typeof info.status === "number") {
            return [info.status, out.toString("utf8"), err_out.toString("utf8")];
        }
        if (info !== null && typeof info.signal === "string") {
            const SIGNALS: Readonly<Record<string, number>> = os_constants.signals;
            const signo: number | undefined = SIGNALS[info.signal];
            return [signo === undefined ? -1 : -signo, out.toString("utf8"), err_out.toString("utf8")];
        }
        throw exc;
    }
}

export function run_command(
    command_id: string,
    arguments_: readonly string[],
    opts: { confirm: Confirm; timeout_s?: number },
): CommandResult {
    /** Run one allowlisted operation after displaying its exact argv for approval. */
    const command = _COMMANDS[command_id];
    if (command === undefined) {
        throw new Error(`unknown skill-manager command: ${command_id}`);
    }
    const confirm = opts.confirm;
    if (typeof confirm !== "function") {
        throw new TypeError("confirm must be a callback");
    }
    const timeout_s = opts.timeout_s ?? 60;
    if (!Number.isInteger(timeout_s) || timeout_s < 1 || timeout_s > _MAX_TIMEOUT) {
        throw new Error(`timeout_s must be between 1 and ${_MAX_TIMEOUT}`);
    }

    const spec = command.build(arguments_);
    const located = _which_absolute(command.executable);
    if (located === null) {
        throw new CommandUnavailable(`required executable not found: ${command.executable}`);
    }
    const executable = path.resolve(located);
    let runnable = false;
    try {
        runnable = statSync(executable).isFile();
        if (runnable) accessSync(executable, constants.X_OK);
    } catch {
        runnable = false;
    }
    if (!runnable) {
        throw new CommandUnavailable(`required executable is not runnable: ${command.executable}`);
    }
    const argv: readonly string[] = [executable, ...spec.arguments];
    const environment = _child_environment(spec.environment, executable, command_id);
    const preview_environment: (readonly [string, string])[] = Object.entries(environment)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]): readonly [string, string] => [key, value]);
    const preview = new CommandPreview(command_id, argv, spec.cwd, preview_environment, command.network);
    if (confirm(preview) !== true) {
        throw new OperationDeclined(`user declined ${command_id}`);
    }

    const [returncode, stdout, stderr] = _capture_process(argv, spec.cwd, environment, timeout_s, command_id);
    if (returncode !== 0) {
        throw new CommandFailed(command_id, returncode);
    }
    return new CommandResult(command_id, argv, spec.cwd, returncode, stdout, stderr);
}

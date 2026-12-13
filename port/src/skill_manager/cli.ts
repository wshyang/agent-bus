/** Command-line entry point for skill-manager.
 *
 * TypeScript port of `src/agent_bus/skill_manager/cli.py`. Public names
 * mirror the Python module 1:1; argparse becomes a small hand-written
 * parser producing the same exit codes (2 for usage errors and the
 * non-TTY refusal, 1 for catalog/state/target failures, 0 for success).
 * `--project` reproduces argparse's `nargs="?"` with `const="."`: absent
 * means user scope only, present without a value means `"."`, present
 * with `""` means `"."` (the Python `Path("")` spelling).
 *
 * Deliberate divergences from argparse: `--help` text is close but not
 * byte-identical, unambiguous-prefix abbreviations (`--val`) are not
 * accepted, and all parse runs return the exit code from `main` instead
 * of raising `SystemExit` (the bin wrapper owns `process.exit`).
 */

import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { load_catalog } from "./catalog.ts";
import { StateError } from "./state.ts";
import { TargetError } from "./targets.ts";
import { run_skill_manager_tui } from "./ui.ts";

// Test seam mirroring the Python module attribute that tests patch
// (`skill_manager.cli.run_skill_manager_tui`); production code goes through
// this holder so tests can substitute a fake TUI without a TTY.
export const _tuiHook: { run: typeof run_skill_manager_tui } = { run: run_skill_manager_tui };

const _USAGE = "usage: skill-manager [-h] [--catalog CATALOG] [--project [PROJECT]] [--validate-catalog]";
const _HELP = `${_USAGE}

Select, install, and update skills across coding harnesses.

options:
  -h, --help            show this help message and exit
  --catalog CATALOG     skill definition directory
  --project [PROJECT]   also discover and install in a project under HOME (optional path; default: current directory)
  --validate-catalog    validate and list catalog definitions
`;

function _default_catalog(): string {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(dir, "../../..", "skill-definitions");
}

function _expanduser(p: string): string {
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
    return p;
}

function _arg_error(message: string): number {
    process.stderr.write(`${_USAGE}\nskill-manager: error: ${message}\n`);
    return 2;
}

/** argparse option-like test: leading "-" and length > 1, except negative numbers. */
function _looks_like_option(token: string): boolean {
    return token.length > 1 && token.startsWith("-") && !/^-\d/.test(token);
}

interface _ParsedArgs {
    catalog: string;
    project: string | null;
    validate_catalog: boolean;
}

function _parse_args(argv: readonly string[]): _ParsedArgs | number {
    let catalog = _default_catalog();
    let project: string | null = null;
    let validate_catalog = false;
    const unrecognized: string[] = [];
    let only_positional = false;

    let index = 0;
    while (index < argv.length) {
        const token = argv[index] as string;
        if (!only_positional && token === "--") {
            only_positional = true;
            index += 1;
            continue;
        }
        if (!only_positional && (token === "-h" || token === "--help")) {
            process.stdout.write(_HELP);
            return 0;
        }
        if (!only_positional && token.startsWith("--catalog=")) {
            catalog = token.slice("--catalog=".length);
            index += 1;
            continue;
        }
        if (!only_positional && token === "--catalog") {
            const next = argv[index + 1];
            if (next === undefined || _looks_like_option(next)) {
                return _arg_error("argument --catalog: expected one argument");
            }
            catalog = next;
            index += 2;
            continue;
        }
        if (!only_positional && token.startsWith("--project=")) {
            project = token.slice("--project=".length);
            index += 1;
            continue;
        }
        if (!only_positional && token === "--project") {
            const next = argv[index + 1];
            if (next !== undefined && !_looks_like_option(next)) {
                project = next;
                index += 2;
            } else {
                project = ".";
                index += 1;
            }
            continue;
        }
        if (!only_positional && token.startsWith("--validate-catalog=")) {
            const value = token.slice("--validate-catalog=".length);
            return _arg_error(`argument --validate-catalog: ignored explicit argument '${value}'`);
        }
        if (!only_positional && token === "--validate-catalog") {
            validate_catalog = true;
            index += 1;
            continue;
        }
        unrecognized.push(token);
        index += 1;
    }
    if (unrecognized.length > 0) {
        return _arg_error(`unrecognized arguments: ${unrecognized.join(" ")}`);
    }
    return { catalog, project, validate_catalog };
}

export function main(argv: readonly string[] | null = null): number {
    const args = argv ?? process.argv.slice(2);
    const parsed = _parse_args(args);
    if (typeof parsed === "number") {
        return parsed;
    }

    if (parsed.validate_catalog) {
        const [definitions, issues] = load_catalog(parsed.catalog);
        for (const issue of issues) {
            process.stderr.write(`${issue.path}: ${issue.message}\n`);
        }
        for (const definition of definitions) {
            process.stdout.write(`${definition.id}\t${definition.name}\t${definition.targets.join(", ")}\n`);
        }
        return issues.length > 0 ? 1 : 0;
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stderr.write("skill-manager requires an interactive terminal; use --validate-catalog for a catalog check.\n");
        return 2;
    }
    const [definitions, issues] = load_catalog(parsed.catalog);
    if (issues.length > 0) {
        for (const issue of issues) {
            process.stderr.write(`${issue.path}: ${issue.message}\n`);
        }
        return 1;
    }
    try {
        let project_root: string | null = null;
        if (parsed.project !== null) {
            const expanded = _expanduser(parsed.project);
            project_root = expanded === "" ? "." : expanded;
        }
        return _tuiHook.run(definitions, { project_root });
    } catch (exc: unknown) {
        if (exc instanceof StateError || exc instanceof TargetError || exc instanceof Error) {
            process.stderr.write(`skill-manager: ${exc.message}\n`);
            return 1;
        }
        throw exc;
    }
}

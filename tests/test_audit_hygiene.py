"""Static security/audit hygiene and sandbox-permission checks for agent-bus."""

from __future__ import annotations

import ast
import os
import re
import stat
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
ADAPTERS_DIR = REPO_ROOT / "adapters"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from agent_bus.paths import ensure_root  # noqa: E402
from agent_bus.skill_manager.commands import COMMAND_IDS, _COMMANDS  # noqa: E402

EXPECTED_SKILL_COMMAND_IDS = frozenset(
    {"git-init", "git-remote", "git-fetch", "git-checkout", "npm-pack", "skills-add"}
)

FORBIDDEN_PY_MODULES = {
    "socket",
    "ssl",
    "http",
    "urllib",
    "ftplib",
    "smtplib",
    "poplib",
    "imaplib",
    "xmlrpc",
    "requests",
    "httpx",
    "aiohttp",
    "websockets",
    "paramiko",
}

FORBIDDEN_JS_PATTERNS = (
    re.compile(r"""from\s+["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']"""),
    re.compile(r"""require\(["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']\)"""),
    re.compile(r"\bfetch\s*\("),
    re.compile(r"\bexecSync\s*\("),
    re.compile(r"\bchild_process\b.*\bexec\b(?!File)"),
)


class AuditHygieneTests(unittest.TestCase):
    def _python_files(self) -> list[Path]:
        files = list((SRC_DIR / "agent_bus").rglob("*.py"))
        files.extend(ADAPTERS_DIR.rglob("*.py"))
        files.extend((REPO_ROOT / "bin" / "agent-bus", REPO_ROOT / "bin" / "skill-manager"))
        return files

    def test_zero_network_or_third_party_python_imports(self) -> None:
        stdlib = set(sys.stdlib_module_names) | {"__future__"}
        for path in self._python_files():
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".", 1)[0]
                        self.assertNotIn(top, FORBIDDEN_PY_MODULES, f"Forbidden network import in {path}: {top}")
                        self.assertTrue(
                            top in stdlib or top == "agent_bus",
                            f"Non-stdlib import in {path}: {top}",
                        )
                elif isinstance(node, ast.ImportFrom):
                    if node.level > 0:
                        continue
                    top = (node.module or "").split(".", 1)[0]
                    self.assertNotIn(top, FORBIDDEN_PY_MODULES, f"Forbidden network import in {path}: {top}")
                    self.assertTrue(
                        top in stdlib or top == "agent_bus",
                        f"Non-stdlib import in {path}: {top}",
                    )

    def test_zero_shell_true_or_eval_in_python(self) -> None:
        for path in self._python_files():
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    for kw in node.keywords:
                        if kw.arg == "shell" and not (
                            isinstance(kw.value, ast.Constant) and kw.value.value is False
                        ):
                            self.fail(f"shell must be literal False in {path}:{node.lineno}")
                    if isinstance(node.func, ast.Name) and node.func.id in ("eval", "exec"):
                        self.fail(f"{node.func.id}() forbidden in {path}:{node.lineno}")
                    if isinstance(node.func, ast.Attribute) and node.func.attr in ("system", "popen"):
                        self.fail(f".{node.func.attr}() forbidden in {path}:{node.lineno}")

    def test_skill_manager_subprocesses_are_scoped_and_allowlisted(self) -> None:
        manager_dir = SRC_DIR / "agent_bus" / "skill_manager"
        command_file = manager_dir / "commands.py"
        bus_root = SRC_DIR / "agent_bus"
        self.assertEqual(COMMAND_IDS, EXPECTED_SKILL_COMMAND_IDS)
        self.assertEqual({command.executable for command in _COMMANDS.values()}, {"git", "npm", "skills"})

        def imported_modules(path: Path, node: ast.AST) -> set[str]:
            try:
                package = path.relative_to(SRC_DIR).parts[:-1]
            except ValueError:
                package = ()
            if isinstance(node, ast.Import):
                return {alias.name for alias in node.names}
            if not isinstance(node, ast.ImportFrom):
                return set()
            if node.level:
                base = package[: max(0, len(package) - (node.level - 1))]
                prefix = base + tuple((node.module or "").split("."))
                if node.module:
                    return {".".join(prefix)}
                return {".".join(base + tuple(alias.name.split("."))) for alias in node.names}
            base = tuple((node.module or "").split("."))
            modules = {".".join(base)} if node.module else set()
            modules.update(".".join(base + tuple(alias.name.split("."))) for alias in node.names)
            return modules

        for path in self._python_files():
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                for module in imported_modules(path, node):
                    if manager_dir in path.parents or path == manager_dir / "__init__.py":
                        self.assertFalse(
                            module == "agent_bus" or (module.startswith("agent_bus.") and not module.startswith("agent_bus.skill_manager")),
                            f"skill-manager imports bus-core state: {path}: {module}",
                        )
                    elif bus_root in path.parents or path == bus_root / "__init__.py":
                        self.assertFalse(
                            module == "agent_bus.skill_manager" or module.startswith("agent_bus.skill_manager."),
                            f"bus core depends on skill-manager: {path}: {module}",
                        )

        for path in self._python_files():
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            subprocess_aliases: set[str] = set()
            direct_process_names: set[str] = set()
            os_aliases: set[str] = set()
            pty_aliases: set[str] = set()
            importlib_aliases: set[str] = set()
            import_module_names: set[str] = set()
            forbidden_os_names: set[str] = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name == "subprocess":
                            subprocess_aliases.add(alias.asname or "subprocess")
                        elif alias.name == "os":
                            os_aliases.add(alias.asname or "os")
                        elif alias.name == "pty":
                            pty_aliases.add(alias.asname or "pty")
                        elif alias.name == "importlib":
                            importlib_aliases.add(alias.asname or "importlib")
                elif isinstance(node, ast.ImportFrom):
                    if node.module == "subprocess":
                        direct_process_names.update(alias.asname or alias.name for alias in node.names)
                    elif node.module == "os":
                        forbidden_os_names.update(
                            alias.asname or alias.name for alias in node.names
                            if alias.name.startswith(("exec", "spawn", "posix_spawn")) or alias.name in {"system", "popen", "startfile"}
                        )
                    elif node.module == "pty" and any(alias.name == "spawn" for alias in node.names):
                        forbidden_os_names.update(alias.asname or alias.name for alias in node.names)
                    elif node.module == "importlib":
                        import_module_names.update(
                            alias.asname or alias.name for alias in node.names if alias.name == "import_module"
                        )
            is_manager_file = path == manager_dir / "__init__.py" or manager_dir in path.parents
            if is_manager_file and (subprocess_aliases or direct_process_names):
                self.assertEqual(path, command_file, f"subprocess import escaped adapter boundary: {path}")
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                func = node.func
                if is_manager_file:
                    module_name = None
                    if isinstance(func, ast.Name) and (func.id == "__import__" or func.id in import_module_names):
                        module_name = node.args[0].value if node.args and isinstance(node.args[0], ast.Constant) else None
                    elif (
                        isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name)
                        and func.value.id in importlib_aliases and func.attr == "import_module"
                    ):
                        module_name = node.args[0].value if node.args and isinstance(node.args[0], ast.Constant) else None
                    if isinstance(module_name, str) and module_name.split(".", 1)[0] in {"subprocess", "os", "pty"}:
                        self.fail(f"dynamic process import forbidden in {path}:{node.lineno}")
                    if isinstance(func, ast.Name) and func.id == "getattr" and len(node.args) >= 2:
                        owner, attr = node.args[:2]
                        if (
                            isinstance(owner, ast.Name)
                            and owner.id in subprocess_aliases | os_aliases | pty_aliases
                            and isinstance(attr, ast.Constant)
                            and attr.value in {"Popen", "system", "popen", "startfile", "execv", "execve", "spawn", "posix_spawn"}
                        ):
                            self.fail(f"dynamic process attribute forbidden in {path}:{node.lineno}")
                if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
                    base, attr = func.value.id, func.attr
                    if base in subprocess_aliases and is_manager_file:
                        self.assertEqual(path, command_file, f"subprocess call escaped adapter boundary: {path}:{node.lineno}")
                        self.assertEqual(attr, "Popen", f"only Popen is allowed: {path}:{node.lineno}")
                        shell = next((kw.value for kw in node.keywords if kw.arg == "shell"), None)
                        self.assertIsInstance(shell, ast.Constant)
                        self.assertIs(shell.value, False)
                        self.assertTrue(any(kw.arg == "cwd" for kw in node.keywords))
                        self.assertTrue(any(kw.arg == "env" for kw in node.keywords))
                    if is_manager_file and (
                        (base in os_aliases and (attr.startswith(("exec", "spawn", "posix_spawn")) or attr in {"system", "popen", "startfile"}))
                        or (base in pty_aliases and attr == "spawn")
                    ):
                        self.fail(f"process execution escape forbidden in {path}:{node.lineno}")
                elif isinstance(func, ast.Name):
                    if is_manager_file and (func.id in direct_process_names or func.id in forbidden_os_names):
                        self.fail(f"imported process execution forbidden in {path}:{node.lineno}")


    def test_zero_network_or_shell_exec_in_js_ts_adapters(self) -> None:
        adapter_files = list(ADAPTERS_DIR.rglob("*.ts")) + list(ADAPTERS_DIR.rglob("*.js"))
        self.assertGreaterEqual(len(adapter_files), 2)
        for path in adapter_files:
            text = path.read_text(encoding="utf-8")
            for pat in FORBIDDEN_JS_PATTERNS:
                self.assertIsNone(
                    pat.search(text),
                    f"Forbidden pattern {pat.pattern} found in {path}",
                )

    def test_bus_root_permissions_and_symlink_rejection(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "bus"
            ensured = ensure_root(root)
            self.assertEqual(stat.S_IMODE(ensured.lstat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((ensured / "spools").lstat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((ensured / "artifacts").lstat().st_mode), 0o700)

            link = Path(td) / "evil-link"
            os.symlink(str(root), str(link))
            with self.assertRaises(PermissionError):
                ensure_root(link)


if __name__ == "__main__":
    unittest.main()

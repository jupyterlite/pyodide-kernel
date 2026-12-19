import importlib
import re
import sys
from dataclasses import dataclass
from typing import Any

from IPython.core.error import UsageError
from IPython.core.magic import Magics, cell_magic, magics_class

DEFAULT_PYJS_MAGIC = "%%pyjs"
PYJS_MAGIC_VARIABLE = "PYJS_MAGIC"
_PYJS_ERRORS: dict[str, type["PyjsError"]] = {}


@dataclass(frozen=True)
class PyjsCell:
    args: str
    body: str
    body_start: int
    line_offset: int
    transformed_cell: str


def split_pyjs_cell(code: str, magic: str = DEFAULT_PYJS_MAGIC) -> PyjsCell | None:
    offset = 0
    lines = code.splitlines(keepends=True)
    for index, raw_line in enumerate(lines):
        line = raw_line.rstrip("\r\n")
        if not line.strip():
            offset += len(raw_line)
            continue
        if not line.lstrip(" \t").startswith("%%"):
            return None
        if (
            not isinstance(magic, str)
            or not magic.startswith("%%")
            or len(magic) == 2
            or any(character.isspace() for character in magic)
        ):
            raise ValueError(
                f"{PYJS_MAGIC_VARIABLE} must start with '%%' followed by a "
                "non-whitespace name"
            )
        header_pattern = re.compile(rf"[ \t]*{re.escape(magic)}(?:[ \t]+(.*))?[ \t]*")
        match = header_pattern.fullmatch(line)
        if match is None:
            return None
        args = (match.group(1) or "").strip()
        body_start = offset + len(raw_line)
        body = code[body_start:]
        line_offset = index + 1
        transformed_cell = (
            f"await get_ipython().run_cell_magic('pyjs_internal', {args!r}, {body!r})\n"
        )
        return PyjsCell(
            args=args,
            body=body,
            body_start=body_start,
            line_offset=line_offset,
            transformed_cell=transformed_cell,
        )
    return None


class JsResult:
    def __init__(self, value: Any, mime_bundle: dict[str, Any]):
        self.value = value
        self._mime_bundle = mime_bundle

    def _repr_mimebundle_(self, include=None, exclude=None):
        bundle = self._mime_bundle
        if include is not None:
            bundle = {key: value for key, value in bundle.items() if key in include}
        if exclude is not None:
            bundle = {key: value for key, value in bundle.items() if key not in exclude}
        return bundle


class _PyjsErrorMeta(type):
    def __str__(cls):
        return cls.__name__


class PyjsError(Exception, metaclass=_PyjsErrorMeta):
    def __init__(self, message: str, traceback: list[str]):
        super().__init__(message)
        self.traceback = traceback

    def _render_traceback_(self):
        return self.traceback


def _error_class(name: str) -> type[PyjsError]:
    if name not in _PYJS_ERRORS:
        _PYJS_ERRORS[name] = type(
            name,
            (PyjsError,),
            {"__module__": __name__, "__qualname__": name},
        )
    return _PYJS_ERRORS[name]


def get_runtime(shell):
    runtime = getattr(shell, "_pyjs_runtime", None)
    if runtime is None:
        runtime = importlib.import_module("_pyodide_kernel_pyjs").runtime

        def write(name: str, text: str) -> None:
            stream = sys.stdout if name == "stdout" else sys.stderr
            stream.write(text)

        runtime.init(shell.user_ns, write)
        shell._pyjs_runtime = runtime
    return runtime


@magics_class
class PyjsMagics(Magics):
    @cell_magic("pyjs_internal")
    def pyjs_internal(self, line: str, cell: str):
        magic = self.shell.user_ns.get(PYJS_MAGIC_VARIABLE, DEFAULT_PYJS_MAGIC)
        if line.strip():
            raise UsageError(f"{magic} takes no arguments")
        return self._run(cell)

    @cell_magic
    def pyjs(self, line: str, cell: str):
        magic = self.shell.user_ns.get(PYJS_MAGIC_VARIABLE, DEFAULT_PYJS_MAGIC)
        if magic != DEFAULT_PYJS_MAGIC:
            raise UsageError(f"{DEFAULT_PYJS_MAGIC} is not active; use {magic} instead")
        if line.strip():
            raise UsageError(f"{magic} takes no arguments")
        return self._run(cell)

    async def _run(self, cell: str):
        shell = self.shell
        line_offset = getattr(shell, "pyjs_line_offset", 1)
        shell.pyjs_line_offset = 1
        runtime = get_runtime(shell)
        result = await runtime.execute(
            cell,
            {
                "lineOffset": line_offset,
                "executionCount": shell.execution_count,
            },
        )
        if result.status == "error":
            traceback = result.traceback.to_py()
            error_type = _error_class(result.name)
            raise error_type(result.message, traceback)
        if hasattr(result, "pyproxy"):
            # Accessing a PyProxy from Python already yields the original Python
            # object, so return it as-is to preserve identity and mutation.
            return result.pyproxy
        if hasattr(result, "mime"):
            return JsResult(result.value, result.mime.to_py())
        return None

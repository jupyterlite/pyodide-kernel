# This is our ipykernel mock
import sys
import typing

from IPython.utils.tokenutil import line_at_cursor, token_at_cursor
from pyodide_js import loadPackagesFromImports as _load_packages_from_imports
from traitlets import Any, Instance, default
from traitlets.config import LoggingConfigurable

from .comm import CommManager, get_comm_manager
from .litetransform import LiteTransformerManager
from .pyjs import (
    DEFAULT_PYJS_MAGIC,
    PYJS_MAGIC_VARIABLE,
    get_runtime,
    split_pyjs_cell,
)

if typing.TYPE_CHECKING:
    from .interpreter import Interpreter

try:
    from IPython.core.completer import provisionalcompleter as _provisionalcompleter
    from IPython.core.completer import rectify_completions as _rectify_completions

    _use_experimental_60_completion = True
except ImportError:
    _use_experimental_60_completion = False


_EXPERIMENTAL_KEY_NAME = "_jupyter_types_experimental"


class PyodideKernel(LoggingConfigurable):
    interpreter: "Interpreter" = Instance("pyodide_kernel.interpreter.Interpreter")
    comm_manager: CommManager = Instance(CommManager)
    parent_header: typing.Any = Instance(Any, allow_none=True)
    lite_transform_manager: LiteTransformerManager = Instance(
        LiteTransformerManager, ()
    )

    @default("comm_manager")
    def _default_comm_manager(self):
        return get_comm_manager()

    def get_parent(self):
        # TODO mimic ipykernel's get_parent signature
        # (take a channel parameter)
        return self._parent_header

    def comm_info(self, target_name=""):
        comms = {}

        for comm_id, comm in self.comm_manager.comms.items():
            if target_name == "" or comm.target_name == target_name:
                comms[comm_id] = dict(target_name=comm.target_name)

        return comms

    def inspect(self, code, cursor_pos, detail_level):
        found = False
        name = token_at_cursor(code, cursor_pos)
        data, results = {}, {}
        try:
            data = self.interpreter.object_inspect_mime(name, detail_level)
            found = True
        except Exception:
            pass

        results["data"] = data
        results["metadata"] = {}
        results["found"] = found
        results["status"] = "ok"

        return results

    def is_complete(self, code):
        transformer_manager = getattr(
            self.interpreter, "input_transformer_manager", None
        )
        if transformer_manager is None:
            transformer_manager = self.interpreter.input_splitter
        status, indent_spaces = transformer_manager.check_complete(code)
        results = {"status": status}
        if status == "incomplete":
            results["indent"] = " " * indent_spaces
        return results

    def complete(self, code, cursor_pos):
        pyjs_cell = split_pyjs_cell(
            code,
            self.interpreter.user_ns.get(PYJS_MAGIC_VARIABLE, DEFAULT_PYJS_MAGIC),
        )
        if pyjs_cell is not None:
            if cursor_pos is None:
                cursor_pos = len(code)
            if pyjs_cell.body_start <= cursor_pos <= len(code):
                runtime = get_runtime(self.interpreter)
                result = runtime.complete(
                    pyjs_cell.body, cursor_pos - pyjs_cell.body_start
                )
                return {
                    "matches": result.matches.to_py(),
                    "cursor_end": result.cursor_end + pyjs_cell.body_start,
                    "cursor_start": result.cursor_start + pyjs_cell.body_start,
                    "metadata": {},
                    "status": result.status,
                }
        if _use_experimental_60_completion:
            return self._experimental_do_complete(code, cursor_pos)

        if cursor_pos is None:
            cursor_pos = len(code)
        line, offset = line_at_cursor(code, cursor_pos)
        line_cursor = cursor_pos - offset

        txt, matches = self.interpreter.complete("", line, line_cursor)
        return {
            "matches": matches,
            "cursor_end": cursor_pos,
            "cursor_start": cursor_pos - len(txt),
            "metadata": {},
            "status": "ok",
        }

    async def run(self, code):
        self.interpreter._last_traceback = None

        pyjs_cell = split_pyjs_cell(
            code,
            self.interpreter.user_ns.get(PYJS_MAGIC_VARIABLE, DEFAULT_PYJS_MAGIC),
        )
        if pyjs_cell is not None:
            results = {}
            self.interpreter.pyjs_line_offset = pyjs_cell.line_offset
            await self.interpreter.run_cell_async(
                raw_cell=code,
                transformed_cell=pyjs_cell.transformed_cell,
                store_history=True,
            )
        else:
            preprocessing_exc_tuple = None
            results = {}

            # apply pyodide-specific changes that need to occur before transforming
            try:
                lite_cell = await self.lite_transform_manager.transform_cell(code)
            except Exception:
                lite_cell = code
                preprocessing_exc_tuple = sys.exc_info()

            # load packages from pyodide-lock
            try:
                await _load_packages_from_imports(lite_cell)
            except Exception:
                self.interpreter.showtraceback()
                preprocessing_exc_tuple = sys.exc_info()

            # run upstream transforms
            try:
                transformed_cell = self.interpreter.transform_cell(lite_cell)
            except Exception:
                transformed_cell = lite_cell
                preprocessing_exc_tuple = sys.exc_info()

            if self.interpreter.should_run_async(
                transformed_cell,
                transformed_cell=transformed_cell,
                preprocessing_exc_tuple=preprocessing_exc_tuple,
            ):
                await self.interpreter.run_cell_async(
                    raw_cell=lite_cell,
                    transformed_cell=transformed_cell,
                    preprocessing_exc_tuple=preprocessing_exc_tuple,
                    store_history=True,
                )
            else:
                self.interpreter.run_cell(
                    raw_cell=lite_cell,
                    store_history=True,
                )

        results["payload"] = self.interpreter.payload_manager.read_payload()
        self.interpreter.payload_manager.clear_payload()

        if self.interpreter._last_traceback is None:
            results["status"] = "ok"
        else:
            last_traceback = self.interpreter._last_traceback
            results["status"] = "error"
            results["ename"] = last_traceback["ename"]
            results["evalue"] = last_traceback["evalue"]
            results["traceback"] = last_traceback["traceback"]

        return results

    def _experimental_do_complete(self, code, cursor_pos):
        """
        Experimental completions from IPython, using Jedi.
        """
        if cursor_pos is None:
            cursor_pos = len(code)
        with _provisionalcompleter():
            assert self.interpreter is not None
            raw_completions = self.interpreter.Completer.completions(code, cursor_pos)
            completions = list(_rectify_completions(code, raw_completions))

            comps = []
            for comp in completions:
                comps.append(
                    dict(
                        start=comp.start,
                        end=comp.end,
                        text=comp.text,
                        type=comp.type,
                        signature=comp.signature,
                    )
                )

        if completions:
            s = completions[0].start
            e = completions[0].end
            matches = [c.text for c in completions]
        else:
            s = cursor_pos
            e = cursor_pos
            matches = []

        return {
            "matches": matches,
            "cursor_end": e,
            "cursor_start": s,
            "metadata": {_EXPERIMENTAL_KEY_NAME: comps},
            "status": "ok",
        }

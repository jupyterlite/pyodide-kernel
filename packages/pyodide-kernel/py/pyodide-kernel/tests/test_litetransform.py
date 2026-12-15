"""Tests for ``pyodide_kernel.litetransform``."""

from __future__ import annotations

import ast
import asyncio
import importlib.util
import sys
import types
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Iterator

PY_ROOT = Path(__file__).resolve().parents[2]
LITETRANSFORM_PATH = PY_ROOT / "pyodide-kernel" / "pyodide_kernel" / "litetransform.py"
PIPLITE_PKG_DIR = PY_ROOT / "piplite"


def _load_litetransform(monkeypatch: pytest.MonkeyPatch) -> types.ModuleType:
    """Load ``litetransform.py`` without executing ``pyodide_kernel.__init__``."""
    monkeypatch.syspath_prepend(str(PIPLITE_PKG_DIR))

    try:
        import micropip  # noqa: F401
    except ImportError:
        micropip_mod = types.ModuleType("micropip")
        pkg_index_mod = types.ModuleType("micropip.package_index")
        pkg_index_mod.CompatibilityLayer = object
        pkg_index_mod.ProjectInfo = object
        pkg_index_mod.query_package = lambda *args, **kwargs: None
        micropip_mod.package_index = pkg_index_mod
        monkeypatch.setitem(sys.modules, "micropip", micropip_mod)
        monkeypatch.setitem(sys.modules, "micropip.package_index", pkg_index_mod)

    try:
        import IPython.core.inputtransformer2  # noqa: F401
    except ImportError:
        ipython_mod = types.ModuleType("IPython")
        core_mod = types.ModuleType("IPython.core")
        it2_mod = types.ModuleType("IPython.core.inputtransformer2")

        class _TransformerManager:
            pass

        class _TokenTransformBase:
            @staticmethod
            def sortby(transformer):
                return 0

        it2_mod.TRANSFORM_LOOP_LIMIT = 1000
        it2_mod.TokenTransformBase = _TokenTransformBase
        it2_mod.TransformerManager = _TransformerManager
        it2_mod.make_tokens_by_line = lambda lines: []

        core_mod.inputtransformer2 = it2_mod
        ipython_mod.core = core_mod

        monkeypatch.setitem(sys.modules, "IPython", ipython_mod)
        monkeypatch.setitem(sys.modules, "IPython.core", core_mod)
        monkeypatch.setitem(sys.modules, "IPython.core.inputtransformer2", it2_mod)

    spec = importlib.util.spec_from_file_location(
        "pyodide_kernel.litetransform", LITETRANSFORM_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def litetransform(monkeypatch: pytest.MonkeyPatch) -> Iterator[types.ModuleType]:
    """Provide the ``litetransform`` module with ``piplite`` importable."""
    yield _load_litetransform(monkeypatch)


def _extract_install_kwargs(code: str) -> dict[str, object]:
    """Parse ``await __import__('piplite').install(**{...})`` and return kwargs."""
    tree = ast.parse(code)
    assert len(tree.body) == 1
    expr = tree.body[0]
    assert isinstance(expr, ast.Expr)
    assert isinstance(expr.value, ast.Await)
    call = expr.value.value
    assert isinstance(call, ast.Call)
    assert len(call.keywords) == 1
    kw = call.keywords[0]
    assert kw.arg is None
    result = ast.literal_eval(kw.value)
    assert isinstance(result, dict)
    return result


@pytest.mark.parametrize(
    ("cell", "expected_requirements"),
    [
        (
            "%pip install seaborn  # required to use seaborn in jupyterlite",
            ["seaborn"],
        ),
        (
            "%pip install seaborn#inline-comment",
            ["seaborn"],
        ),
        (
            "%pip install seaborn matplotlib # multiple packages",
            ["seaborn", "matplotlib"],
        ),
        (
            '%pip install "seaborn>=0.12" # quoted spec',
            ["seaborn>=0.12"],
        ),
        (
            '%pip install "https://example.com/pkg-1.0.whl#sha256=abc" # comment',
            ["https://example.com/pkg-1.0.whl#sha256=abc"],
        ),
    ],
)
def test_pip_magic_strips_inline_comments(
    litetransform: types.ModuleType,
    cell: str,
    expected_requirements: list[str],
) -> None:
    manager = litetransform.LiteTransformerManager()
    transformed = asyncio.run(manager.transform_cell(cell))
    kwargs = _extract_install_kwargs(transformed)
    assert kwargs["requirements"] == expected_requirements


@pytest.mark.parametrize(
    "cell",
    [
        "%pip install # only a comment",
        "%pip # only a comment",
    ],
)
def test_pip_magic_comment_only_produces_empty_line(
    litetransform: types.ModuleType,
    cell: str,
) -> None:
    manager = litetransform.LiteTransformerManager()
    transformed = asyncio.run(manager.transform_cell(cell))
    assert transformed == "\n"


def test_pip_magic_preserves_python_comments_and_indentation(
    litetransform: types.ModuleType,
) -> None:
    cell = "    %pip install -q seaborn # install quietly\nx = 1  # python comment\n"
    manager = litetransform.LiteTransformerManager()
    transformed = asyncio.run(manager.transform_cell(cell))
    lines = transformed.splitlines()
    assert len(lines) == 2
    assert lines[0].startswith("    await ")
    kwargs = _extract_install_kwargs(lines[0].lstrip())
    assert kwargs["requirements"] == ["seaborn"]
    assert lines[1] == "x = 1  # python comment"

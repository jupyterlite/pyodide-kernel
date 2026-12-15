"""A configurable Python package backed by Pyodide's micropip"""

from .piplite import install

__version__ = "0.10.0a0"

__all__ = ["__version__", "install"]

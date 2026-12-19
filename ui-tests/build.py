from pathlib import Path
from shutil import copytree
from subprocess import run
from tempfile import TemporaryDirectory

import jupyterlab

ui_tests_dir = Path(__file__).parent.resolve()
extra_labextensions_path = Path(jupyterlab.__file__).parent / "galata"

with TemporaryDirectory() as temp_dir:
    staged_contents = Path(temp_dir) / "files"
    copytree(ui_tests_dir / "files", staged_contents, symlinks=False)

    run(
        [
            "jupyter",
            "lite",
            "build",
            f"--contents={staged_contents}",
            f"--FederatedExtensionAddon.extra_labextensions_path={extra_labextensions_path}",
        ],
        check=True,
        cwd=ui_tests_dir,
    )

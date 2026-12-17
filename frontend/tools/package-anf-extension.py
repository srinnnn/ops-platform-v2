"""Compatibility entry point for the single workstation extension and --check."""
from pathlib import Path
import runpy


if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).with_name("package-review-extension.py")), run_name="__main__")

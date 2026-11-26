"""PyInstaller entry point; keeps package-relative imports in the native host."""

from rituals_audit.native import main


if __name__ == "__main__":
    main()

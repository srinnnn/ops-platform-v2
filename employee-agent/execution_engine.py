"""Local synthetic execution policy, independent of transport and Core protocol."""
from dataclasses import dataclass


@dataclass(frozen=True)
class LocalTask:
    kind: str


class UnsupportedTask(ValueError):
    pass


class SyntheticExecutor:
    """The only supported operation has no business or browser side effects."""

    def execute(self, task):
        if not isinstance(task, LocalTask) or task.kind != "noop":
            raise UnsupportedTask("only the synthetic no-op is supported")
        return "synthetic-result"

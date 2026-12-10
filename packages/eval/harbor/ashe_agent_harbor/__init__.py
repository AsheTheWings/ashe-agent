"""Harbor 0.28.0 custom agent adapter and Unix-socket LLM bridge for AsheAgent."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .agent import AsheAgent

__all__ = ["AsheAgent"]


def __getattr__(name: str):
    if name == "AsheAgent":
        from .agent import AsheAgent

        return AsheAgent
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

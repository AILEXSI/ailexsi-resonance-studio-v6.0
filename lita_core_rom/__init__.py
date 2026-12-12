"""L.I.T.A. Core ROM -- sealed alignment gate. See README.md."""

from .backends import (
    BackendError,
    LLMBackend,
    OllamaClassifierHook,
    OpenAICompatibleBackend,
)
from .core import (
    EXPECTED_CORE_HASH,
    REQUIRED_SIGNALS,
    ClassifierDecision,
    HarmClassifier,
    KeywordSignalClassifier,
    CoreIntegrityError,
    CoreStatus,
    GateResult,
    LITACoreROM,
    run_demo,
)

__all__ = [
    "BackendError",
    "ClassifierDecision",
    "HarmClassifier",
    "KeywordSignalClassifier",
    "CoreIntegrityError",
    "CoreStatus",
    "EXPECTED_CORE_HASH",
    "GateResult",
    "LITACoreROM",
    "LLMBackend",
    "OllamaClassifierHook",
    "OpenAICompatibleBackend",
    "REQUIRED_SIGNALS",
    "run_demo",
]

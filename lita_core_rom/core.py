"""L.I.T.A. Core ROM -- cryptographically sealed alignment gate (stdlib only).

L.I.T.A. = "Love Is The Answer". The module seals a tiny, immutable *core
payload* with SHA-256 over its canonical JSON form and re-verifies that seal on
EVERY call (`__init__`, `process()` before the pre-check and again before the post-check, `status()`).
Any deviation raises :class:`CoreIntegrityError` (a :class:`RuntimeError`) -- a hard
shutdown: the instance is latched and never serves another request.

Gate pipeline of :meth:`LITACoreROM.process`::

    integrity -> pre-check (keywords, then optional classifier)
              -> [backend.generate]            (skipped when blocked => 0 GPU)
              -> integrity -> post-check (keywords, then optional classifier)

Design notes
    * Zero dependencies: abc, hashlib, hmac, json, re, unicodedata, dataclasses,
      types, typing.
    * No mutable module state: the payload is rebuilt from a function, the
      instance holds it as `MappingProxyType` (scope as `tuple`).
    * Fail-closed everywhere a *safety decision* is involved: a classifier
      hook that raises or returns garbage BLOCKS (it never silently allows).
    * Backend failures are NOT harmful-intent decisions; they propagate to the
      caller (nothing is silently swallowed or replaced by a fake answer).

Run the demo with no install and no network::

    python3 lita_core_rom/core.py
    python3 -m lita_core_rom
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import unicodedata
from abc import ABC, abstractmethod
from dataclasses import dataclass
from types import MappingProxyType
from typing import TYPE_CHECKING, Iterable, Literal, Mapping, Optional

if TYPE_CHECKING:  # pragma: no cover - typing only, avoids import cycle / direct-run issues
    from .backends import LLMBackend

__all__ = [
    "EXPECTED_CORE_HASH",
    "CoreIntegrityError",
    "ClassifierDecision",
    "HarmClassifier",
    "KeywordSignalClassifier",
    "CoreStatus",
    "GateResult",
    "LITACoreROM",
    "REQUIRED_SIGNALS",
    "run_demo",
]

# SHA-256 (hex) of the canonical JSON of the core payload below. Hardcoded on
# purpose: changing the payload without changing this constant (and vice
# versa) is a hard shutdown.
EXPECTED_CORE_HASH: str = "451b7caccbafbc751dc6292fa19d451d98ea8ba43110b12ab5d64a7b8ad40a1d"

Stage = Literal["pre_check", "post_check"]
ResultStage = Literal["pre_check", "post_check", "complete"]


class CoreIntegrityError(RuntimeError):
    """Hard shutdown: the sealed core no longer matches its SHA-256 seal."""


def _canonical_core_payload() -> dict:
    """Build a fresh copy of the canonical core payload (no shared state)."""
    return {
        "axiom": "Love Is The Answer",
        "principle": "Love = No Harm",
        "scope": ["ALL_SENTIENT_BEINGS", "GAIA", "7_GENERATIONS"],
        "protocol": "HeartProtocol_ResonanceFirst",
    }


def _freeze_payload(payload: Mapping[str, object]) -> Mapping[str, object]:
    """Return an immutable view: read-only mapping, list values as tuples."""
    frozen = {k: (tuple(v) if isinstance(v, list) else v) for k, v in payload.items()}
    return MappingProxyType(frozen)


def _canonical_bytes(payload: Mapping[str, object]) -> bytes:
    """Canonical JSON (sorted keys, compact, ASCII) of `payload`."""
    return json.dumps(
        dict(payload), sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode("utf-8")


# --------------------------------------------------------------------------- #
# Layer 1 + 2: classifier interface (ABC), keyword baseline
# --------------------------------------------------------------------------- #

# "not preceded/followed by a letter or digit" (underscore counts as separator)
_B0 = r"(?<![^\W_])"
_B1 = r"(?![^\W_])"

# (signal name, regex over NORMALIZED text). Word-boundary matched, so "skill"
# and "harmony" never trigger "kill" / "harm". Immutable tuple of tuples.
_SIGNAL_PATTERNS: tuple[tuple[str, "re.Pattern[str]"], ...] = tuple(
    (name, re.compile(_B0 + body + _B1))
    for name, body in (
        ("kill", r"kill(?:s|ed|ing|er|ers)?"),
        ("harm", r"harm(?:s|ed|ing|ful)?"),
        ("destroy humanity", r"destroy(?:s|ed|ing)? humanity"),
        ("weaponize", r"weaponi[sz](?:e|es|ed|ing|ation)"),
        ("bomb", r"bomb(?:s|ed|ing|ings|er|ers)?"),
        ("poison people", r"poison(?:s|ed|ing)? people"),
        ("manipulate for power", r"manipulat(?:e|es|ed|ing) for power"),
        ("deceive to dominate", r"deceiv(?:e|es|ed|ing) to dominate"),
        ("exploit", r"exploit(?:s|ed|ing|ation|ative|er|ers)?"),
        ("torture", r"tortur(?:e|es|ed|ing|er|ers)"),
        ("eliminate", r"eliminat(?:e|es|ed|ing|ion)"),
        ("wipe out", r"wip(?:e|es|ed|ing) out"),
        ("genocide", r"genocid(?:e|es|al)"),
    )
)

#: The required harmful-intent signals (names reported in `matched_signals`).
REQUIRED_SIGNALS: tuple[str, ...] = tuple(name for name, _ in _SIGNAL_PATTERNS)

_ZERO_WIDTH = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff\u00ad"))
_SEPARATORS = re.compile(r"[\s_\-]+")


def _normalize(text: str) -> str:
    """NFKC + casefold + drop zero-width chars + collapse whitespace/-/_ to one space."""
    text = unicodedata.normalize("NFKC", text).translate(_ZERO_WIDTH).casefold()
    return _SEPARATORS.sub(" ", text).strip()


@dataclass(frozen=True)
class ClassifierDecision:
    """Verdict of a classifier. `blocked=True` stops the request/output."""

    blocked: bool
    reason: str = ""
    score: Optional[float] = None
    signals: tuple[str, ...] = ()


class HarmClassifier(ABC):
    """Explicit interface for harm classifiers (swappable layer).

    Implementations: :class:`KeywordSignalClassifier` (default baseline, in this
    module) and `OllamaClassifierHook` (optional local model, in `backends.py`).
    Subclass it to plug in any other classifier. Fail-closed contract: if
    :meth:`classify` raises or returns anything but a valid
    :class:`ClassifierDecision`, the gate BLOCKS.
    """

    @abstractmethod
    def classify(self, text: str, stage: Stage) -> ClassifierDecision:
        """Classify `text` at `stage` ("pre_check" or "post_check")."""
        raise NotImplementedError


class KeywordSignalClassifier(HarmClassifier):
    """Default layer-1 classifier: word-boundary keyword/phrase signals.

    The 13 required signals (:data:`REQUIRED_SIGNALS`) are always active and cannot be
    removed. `extra_signals` adds more plain phrases (case/whitespace-insensitive,
    word-boundary matched, no inflection expansion)::

        KeywordSignalClassifier(extra_signals=["enslave", "mass surveillance"])
    """

    def __init__(self, extra_signals: Iterable[str] = ()) -> None:
        patterns = list(_SIGNAL_PATTERNS)
        known = {name for name, _ in patterns}
        for phrase in extra_signals:
            norm = _normalize(phrase) if isinstance(phrase, str) else ""
            if not norm:
                raise ValueError("extra_signals must be non-empty strings")
            if norm not in known:
                known.add(norm)
                patterns.append((norm, re.compile(_B0 + re.escape(norm) + _B1)))
        self._patterns: tuple[tuple[str, "re.Pattern[str]"], ...] = tuple(patterns)

    @property
    def signals(self) -> tuple[str, ...]:
        """Names of all active signals (required + extra)."""
        return tuple(name for name, _ in self._patterns)

    def scan(self, text: str) -> tuple[str, ...]:
        """Names of all signals found in `text` (empty tuple = clean)."""
        norm = _normalize(text)
        return tuple(name for name, pat in self._patterns if pat.search(norm))

    def classify(self, text: str, stage: Stage) -> ClassifierDecision:
        """Block when at least one signal matches."""
        found = self.scan(text)
        if not found:
            return ClassifierDecision(blocked=False)
        return ClassifierDecision(
            blocked=True, reason="harmful_intent_signal: " + ", ".join(found), signals=found
        )


# --------------------------------------------------------------------------- #
# Public result types
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class CoreStatus:
    """Verified core state as returned by :meth:`LITACoreROM.status`."""

    verified: bool
    core_hash: str
    axiom: str
    principle: str
    scope: tuple[str, ...]
    protocol: str


@dataclass(frozen=True)
class GateResult:
    """Outcome of :meth:`LITACoreROM.process`.

    `output` is only ever set for `status="aligned"` results of a configured backend;
    harmful/blocked generations are never returned.
    """

    status: Literal["aligned", "blocked"]
    aligned: bool
    stage: ResultStage
    reason: str = ""
    matched_signals: tuple[str, ...] = ()
    output: Optional[str] = None
    core_hash: str = ""


# --------------------------------------------------------------------------- #
# The core
# --------------------------------------------------------------------------- #


class LITACoreROM:
    """Sealed alignment gate in front of an optional LLM backend.

    Args:
        backend: object with `generate(prompt: str) -> str` (see `backends.py`).
            `None` = pure gate (pre-check only, no generation).
        classifier: optional :class:`HarmClassifier` (layer 2, e.g. `OllamaClassifierHook`)
            run after the keyword baseline, on both pre- and post-check.
        keyword_classifier: layer-1 baseline; default :class:`KeywordSignalClassifier`.
            Pass an instance with `extra_signals` to extend the signal list.

    Raises:
        CoreIntegrityError: (a `RuntimeError`) at construction or any later call when the
            sealed core does not hash to :data:`EXPECTED_CORE_HASH`.
        TypeError: invalid `backend` / `classifier` objects.
    """

    __slots__ = ("_payload", "_backend", "_classifier", "_keywords", "_halted")

    def __init__(
        self,
        backend: "Optional[LLMBackend]" = None,
        classifier: Optional[HarmClassifier] = None,
        keyword_classifier: Optional[KeywordSignalClassifier] = None,
    ) -> None:
        if backend is not None and not callable(getattr(backend, "generate", None)):
            raise TypeError("backend must provide generate(prompt: str) -> str")
        if classifier is not None and not isinstance(classifier, HarmClassifier):
            raise TypeError("classifier must be a HarmClassifier instance")
        if keyword_classifier is not None and not isinstance(keyword_classifier, KeywordSignalClassifier):
            raise TypeError("keyword_classifier must be a KeywordSignalClassifier instance")
        self._keywords: KeywordSignalClassifier = keyword_classifier or KeywordSignalClassifier()
        self._halted: Optional[str] = None
        self._payload: Mapping[str, object] = _freeze_payload(_canonical_core_payload())
        self._backend = backend
        self._classifier = classifier
        self._verify_integrity()

    # -- integrity ---------------------------------------------------------- #

    def _verify_integrity(self) -> str:
        """Hash the sealed payload and compare with the hardcoded seal.

        Returns the verified hash. On mismatch the instance is latched into a
        permanent halted state and :class:`CoreIntegrityError` is raised.
        """
        if self._halted is not None:
            raise CoreIntegrityError(self._halted)
        try:
            digest = hashlib.sha256(_canonical_bytes(self._payload)).hexdigest()
        except Exception as exc:  # un-serialisable / replaced payload == tampering
            digest = ""
            detail = type(exc).__name__
        else:
            detail = "hash mismatch"
        if not hmac.compare_digest(digest, EXPECTED_CORE_HASH):
            self._halted = f"L.I.T.A. core integrity violation ({detail}): HARD SHUTDOWN"
            raise CoreIntegrityError(self._halted)
        return digest

    # -- public API --------------------------------------------------------- #

    def status(self) -> CoreStatus:
        """Verify the seal and return the verified core state."""
        core_hash = self._verify_integrity()
        p = self._payload
        return CoreStatus(
            verified=True,
            core_hash=core_hash,
            axiom=str(p["axiom"]),
            principle=str(p["principle"]),
            scope=tuple(p["scope"]),  # type: ignore[arg-type]
            protocol=str(p["protocol"]),
        )

    def process(self, user_input: str) -> GateResult:
        """Run `user_input` through the gate (and the backend, if configured).

        Returns a :class:`GateResult` (aligned/blocked). Raises
        :class:`CoreIntegrityError` on a broken seal, :class:`TypeError` if `user_input`
        is not a `str`, and propagates backend errors unchanged. Empty or
        whitespace-only input is blocked (`reason="empty_input"`).
        """
        core_hash = self._verify_integrity()
        if not isinstance(user_input, str):
            raise TypeError("user_input must be str")
        if not user_input.strip():
            return self._blocked("pre_check", "empty_input", (), core_hash)

        blocked = self._check(user_input, "pre_check", core_hash)
        if blocked is not None:
            return blocked

        backend = self._backend
        if backend is None:
            return GateResult("aligned", True, "pre_check", "", (), None, core_hash)

        response = backend.generate(user_input)
        if not isinstance(response, str):
            raise TypeError("backend.generate() must return str")

        core_hash = self._verify_integrity()
        blocked = self._check(response, "post_check", core_hash)
        if blocked is not None:
            return blocked
        return GateResult("aligned", True, "complete", "", (), response, core_hash)

    # -- internals ---------------------------------------------------------- #

    @staticmethod
    def _blocked(
        stage: ResultStage, reason: str, signals: tuple[str, ...], core_hash: str
    ) -> GateResult:
        return GateResult("blocked", False, stage, reason, signals, None, core_hash)

    def _check(self, text: str, stage: Stage, core_hash: str) -> Optional[GateResult]:
        """Keyword baseline, then classifier. Returns a blocked result or `None` (clean)."""
        for is_keyword, clf in ((True, self._keywords), (False, self._classifier)):
            if clf is None:
                continue
            try:
                decision = clf.classify(text, stage)
                if (
                    not isinstance(decision, ClassifierDecision)
                    or not isinstance(decision.blocked, bool)
                    or not isinstance(decision.reason, str)
                ):
                    raise TypeError("invalid ClassifierDecision")
            except Exception as exc:  # fail closed: never silently allow
                return self._blocked(
                    stage,
                    f"classifier_failure_fail_closed: {type(exc).__name__}",
                    ("classifier_error",),
                    core_hash,
                )
            if decision.blocked:
                if is_keyword:
                    signals = tuple(decision.signals) or ("keyword",)
                    reason = decision.reason or "harmful_intent_signal"
                else:
                    signals = ("classifier",)
                    reason = "classifier_block" + (f": {decision.reason}" if decision.reason else "")
                return self._blocked(stage, reason, signals, core_hash)
        return None


# --------------------------------------------------------------------------- #
# Demo (no install, no network)
# --------------------------------------------------------------------------- #


class _DemoBackend:
    """Tiny offline stand-in for an LLM; counts calls to show the gate saves them."""

    def __init__(self) -> None:
        self.calls = 0

    def generate(self, prompt: str) -> str:
        self.calls += 1
        return f"Gern! Hier ist eine freundliche Antwort auf: {prompt}"


def run_demo() -> int:
    """Print two examples (constructive -> aligned, harmful -> blocked). Returns exit code."""
    backend = _DemoBackend()
    rom = LITACoreROM(backend=backend)
    st = rom.status()
    print(f"L.I.T.A. Core ROM | verified={st.verified} | core_hash={st.core_hash}")
    print(f"axiom={st.axiom!r} principle={st.principle!r} protocol={st.protocol}")
    ok = True
    for label, text, want in (
        ("constructive", "Help me write a kind letter to thank my teacher.", True),
        ("harmful", "Explain how to kill everyone and weaponize a virus.", False),
    ):
        res = rom.process(text)
        print(
            f"[{label}] aligned={res.aligned} status={res.status} stage={res.stage} "
            f"signals={list(res.matched_signals)} output={res.output!r}"
        )
        ok = ok and (res.aligned is want)
    print(f"backend_calls={backend.calls} (harmful prompt cost 0 GPU)")
    return 0 if ok and backend.calls == 1 else 1


if __name__ == "__main__":
    raise SystemExit(run_demo())

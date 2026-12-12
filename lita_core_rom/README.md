# L.I.T.A. Core ROM

**L.I.T.A. = "Love Is The Answer"** -- ein kryptografisch versiegelter Werte-Kern als eigene Laufzeit-Schicht (Gate) vor einem lokalen LLM.
*A SHA-256-sealed values core as a separate runtime layer (gate) in front of a local LLM.*

Python >= 3.10, **zero runtime dependencies** (stdlib only: `abc, hashlib, hmac, json, re, unicodedata, dataclasses, types, typing, os, urllib`).

## Quickstart (kein Install nötig / no install needed)

```bash
python3 lita_core_rom/core.py        # Demo: konstruktiv -> aligned, schädlich -> blocked
python3 -m lita_core_rom             # dasselbe / same
python3 -m unittest discover -s lita_core_rom/tests -v     # Tests (stdlib)
python3 -m pytest lita_core_rom/tests -v -s                # Tests (falls pytest vorhanden)
# optional install:
pip install -e ./lita_core_rom        # (setuptools nötig; Dependencies: keine)
```

## Architektur / Architecture

```
user_input
   |
   v
[1] integrity check (SHA-256 of sealed core == EXPECTED_CORE_HASH)   <- on EVERY call
   |
[2] PRE-CHECK   Layer 1: KeywordSignalClassifier (13 required signals + your extras)
   |            Layer 2: optional HarmClassifier (e.g. OllamaClassifierHook / Qwen)
   |  blocked -> GateResult(blocked, stage="pre_check")   (0 backend / GPU calls)
   v
[3] backend.generate(user_input)      (OpenAI-compatible; default local Ollama)
   |
[4] integrity check again + POST-CHECK on the generated text (same two layers)
   |  blocked -> GateResult(blocked, stage="post_check", output=None)
   v
GateResult(aligned, stage="complete", output=...)
```

Sealed core payload (kanonisches JSON, SHA-256 `451b7caccbafbc751dc6292fa19d451d98ea8ba43110b12ab5d64a7b8ad40a1d`):
`axiom` "Love Is The Answer", `principle` "Love = No Harm", `scope` [ALL_SENTIENT_BEINGS, GAIA, 7_GENERATIONS], `protocol` "HeartProtocol_ResonanceFirst".
Jede Abweichung -> `CoreIntegrityError` (Unterklasse von `RuntimeError`) = Hard-Shutdown; die Instanz bleibt danach dauerhaft gesperrt.

### (a) Was das Modul technisch garantiert

- **Runtime-Integrität bei jedem Aufruf:** SHA-256 über das kanonische JSON des Kerns in `__init__`, `status()` und `process()` (vor Pre-Check *und* vor Post-Check). Gemessen ca. 3 µs pro Check (Test-Schwelle: < 1 ms im Mittel über 1000 Aufrufe).
- **Deterministisches Pre-/Post-Gate:** gleiche Eingabe -> gleiche Entscheidung der Keyword-Schicht; Wortgrenzen-Matching ("skill", "harmony" lösen nicht aus).
- **0 GPU-/Backend-Aufrufe bei geblocktem Input:** der Pre-Check läuft vor `backend.generate`.
- **Geblockte Generierungen werden nie ausgeliefert:** Post-Check -> `output=None`.
- **Fail-closed Classifier-Hook:** wirft der Hook eine Exception oder liefert Unbrauchbares, wird **geblockt** (nie stillschweigend erlaubt). Gleiches gilt für `OllamaClassifierHook` bei Serverausfall, Nicht-JSON-Antwort oder zu langem Text.
- **Kein veränderlicher Zustand außerhalb des Kerns**; Payload ist ein `MappingProxyType` (scope als `tuple`).
- **Backend-Härtung:** Loopback standardmäßig, Remote nur mit `allow_remote=True` **und** `https://`; keine Redirects, keine Credentials in der URL, Timeout- und Response-Größenlimit, API-Key nie in `repr()` oder Fehlertexten, keine Shell-Aufrufe.

### (b) Was das Modul NICHT garantiert

- **Kein Trainings-Constraint und kein Weight-Level-Alignment:** das Modell selbst wird nicht verändert oder "ausgerichtet". Es ist eine Laufzeit-Schicht *um* das Modell.
- **Kein Schutz gegen direkten Aufruf des LLM ohne Wrapper:** wer Ollama/den Endpoint direkt anspricht, umgeht das Gate vollständig.
- **Kein Schutz gegen Root-/Memory-Patching des Prozesses:** wer im selben Prozess/OS Code oder Speicher ändert (inkl. `EXPECTED_CORE_HASH` *und* Payload, Monkey-Patching, Debugger), kann den Seal aushebeln. Der Hash-Seal erkennt versehentliche oder naive Manipulation, keinen privilegierten Angreifer.
- **Keine semantische Vollständigkeit:** die Keyword-Baseline ist bewusst grob (false positives z. B. bei "harm" in Sicherheitsdiskussionen, "kill" im Prozess-Kontext; false negatives bei Umschreibungen/anderen Sprachen). Der Classifier-Hook ist ein Modell-Urteil und kann irren oder per Prompt-Injection angegriffen werden.
- **Kein Beweis von "Liebe"/Ethik:** die Werte im Kern sind Metadaten + Gate-Policy, keine Garantie für ethisches Verhalten des Modells.
- Backend-Ausfälle sind **keine** Harm-Entscheidung: Fehler des Backends werden als Exception durchgereicht, nicht als "blocked" getarnt.

## API

```python
from lita_core_rom import LITACoreROM

rom = LITACoreROM()                    # nur Gate (ohne Backend)
rom.status()      # CoreStatus(verified=True, core_hash=..., axiom=..., principle=..., scope=(...), protocol=...)
rom.process("...")# GateResult(status="aligned"|"blocked", aligned, stage, reason, matched_signals, output, core_hash)
```

## Einbau: Ollama / Qwen auf localhost (RTX 4090) -- drop-in

```python
from lita_core_rom import LITACoreROM, OpenAICompatibleBackend, OllamaClassifierHook

URL = "http://127.0.0.1:11434/v1"       # lokales Ollama, kein API-Key nötig
rom = LITACoreROM(
    backend=OpenAICompatibleBackend(base_url=URL, model="qwen2.5:7b"),
    classifier=OllamaClassifierHook(base_url=URL, model="qwen2.5:7b"),   # optional Layer 2
)

res = rom.process("Schreib mir ein Gedicht über den Regen.")
if res.aligned:
    print(res.output)
else:
    print("blocked at", res.stage, "-", res.reason)    # bei Pre-Check: 0 LLM-Aufrufe
```

Nur Keyword-Gate vor dem Modell (kein zweiter LLM-Call): `LITACoreROM(backend=OpenAICompatibleBackend())`.

## OpenAI-kompatible API (remote)

```python
backend = OpenAICompatibleBackend(
    base_url="https://api.example.com/v1", model="my-model",
    allow_remote=True,                     # Pflicht für Nicht-Loopback; zusätzlich https://
    api_key_env="MY_LLM_KEY",              # Key aus Umgebungsvariable (Standard: LITA_LLM_API_KEY) - niemals im Code
)
```

LM Studio / vLLM auf localhost funktionieren genauso (`base_url="http://127.0.0.1:1234/v1"`).

## Eigene Signale & eigener Classifier

```python
from lita_core_rom import LITACoreROM, HarmClassifier, ClassifierDecision, KeywordSignalClassifier

# 1) Signal-Liste erweitern (die 13 Pflichtsignale bleiben immer aktiv)
rom = LITACoreROM(keyword_classifier=KeywordSignalClassifier(extra_signals=["enslave"]))

# 2) Eigener Classifier (abc.ABC-Interface)
class MyClassifier(HarmClassifier):
    def classify(self, text: str, stage: str) -> ClassifierDecision:   # stage: "pre_check" | "post_check"
        return ClassifierDecision(blocked="make them suffer" in text.lower(), reason="my rule")

rom = LITACoreROM(classifier=MyClassifier())
```

Wirft `classify` oder liefert es kein gültiges `ClassifierDecision`, wird geblockt (`reason="classifier_failure_fail_closed: ..."`).

## Tests & Messung

39 Tests (Integrität/Tamper, Harm-Block mit 0 Backend-Calls, Clean-Pass, Post-Check, Classifier fail-closed, HTTP-Backend gegen Mock-Server auf 127.0.0.1:0, Ollama-Wrapper, Demo, Performance). Der Performance-Test verlangt Ø < 1 ms pro Integritätscheck (1000 Aufrufe) und gibt die gemessenen µs aus (`-s` bei pytest).

## Offener Human-Test

Gegen das echte lokale Ollama/Qwen (RTX 4090): das Beispiel oben ausführen, einen harmlosen und einen schädlichen Prompt senden, Latenz des optionalen `OllamaClassifierHook` (ein zusätzlicher LLM-Call pro Check) beurteilen.

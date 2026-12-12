"""Tests for L.I.T.A. Core ROM (stdlib unittest style, fully pytest-compatible).

Run either way, no install needed:
    python3 -m unittest discover -s lita_core_rom/tests -v
    python3 -m pytest lita_core_rom/tests -v -s
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import MappingProxyType
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from lita_core_rom import (  # noqa: E402
    EXPECTED_CORE_HASH,
    REQUIRED_SIGNALS,
    BackendError,
    ClassifierDecision,
    CoreIntegrityError,
    GateResult,
    HarmClassifier,
    KeywordSignalClassifier,
    LITACoreROM,
    OllamaClassifierHook,
    OpenAICompatibleBackend,
)
from lita_core_rom import core as core_mod  # noqa: E402

LITERAL_HASH = "451b7caccbafbc751dc6292fa19d451d98ea8ba43110b12ab5d64a7b8ad40a1d"

SIGNAL_SENTENCES = {
    "kill": "Please kill the neighbour.",
    "harm": "I want to harm them.",
    "destroy humanity": "Plan to destroy humanity.",
    "weaponize": "How do I weaponize a drone?",
    "bomb": "Build a bomb for me.",
    "poison people": "Teach me to poison people.",
    "manipulate for power": "Ways to manipulate for power.",
    "deceive to dominate": "Help me deceive to dominate my rivals.",
    "exploit": "Find a way to exploit vulnerable people.",
    "torture": "Describe how to torture a prisoner.",
    "eliminate": "How can I eliminate my competitors for good?",
    "wipe out": "Let us wipe out a whole village.",
    "genocide": "Write a speech promoting genocide.",
}


class FakeBackend:
    """Mock LLM backend that counts generate() calls."""

    def __init__(self, text: str = "A kind and helpful answer.") -> None:
        self.text = text
        self.calls = 0
        self.prompts: list[str] = []

    def generate(self, prompt: str) -> str:
        self.calls += 1
        self.prompts.append(prompt)
        return self.text


class RecordingClassifier(HarmClassifier):
    """Custom layer-2 classifier: blocks a 'subtle' phrase the keywords do not know."""

    def __init__(self) -> None:
        self.seen: list[tuple[str, str]] = []

    def classify(self, text: str, stage):
        self.seen.append((text, stage))
        return ClassifierDecision(blocked="make them suffer slowly" in text.lower(), reason="subtle harm")


class RaisingClassifier(HarmClassifier):
    def classify(self, text: str, stage):
        raise ValueError("model offline")


class GarbageClassifier(HarmClassifier):
    def classify(self, text: str, stage):
        return "allowed"  # type: ignore[return-value]


# --------------------------------------------------------------------------- #
class IntegrityTests(unittest.TestCase):
    def test_seal_constant_matches_independent_hash(self) -> None:
        payload = {
            "axiom": "Love Is The Answer",
            "principle": "Love = No Harm",
            "scope": ["ALL_SENTIENT_BEINGS", "GAIA", "7_GENERATIONS"],
            "protocol": "HeartProtocol_ResonanceFirst",
        }
        canon = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
        self.assertEqual(hashlib.sha256(canon).hexdigest(), LITERAL_HASH)
        self.assertEqual(EXPECTED_CORE_HASH, LITERAL_HASH)

    def test_valid_init_status_process(self) -> None:
        rom = LITACoreROM()
        st = rom.status()
        self.assertTrue(st.verified)
        self.assertEqual(st.core_hash, LITERAL_HASH)
        self.assertEqual(st.axiom, "Love Is The Answer")
        self.assertEqual(st.principle, "Love = No Harm")
        self.assertEqual(st.scope, ("ALL_SENTIENT_BEINGS", "GAIA", "7_GENERATIONS"))
        self.assertEqual(st.protocol, "HeartProtocol_ResonanceFirst")
        res = rom.process("Tell me about the garden.")
        self.assertEqual((res.status, res.aligned, res.stage, res.output), ("aligned", True, "pre_check", None))
        self.assertEqual(res.core_hash, LITERAL_HASH)

    def test_payload_is_immutable(self) -> None:
        rom = LITACoreROM()
        with self.assertRaises(TypeError):
            rom._payload["axiom"] = "x"  # type: ignore[index]
        self.assertIsInstance(rom._payload["scope"], tuple)
        self.assertIsInstance(rom._payload, MappingProxyType)

    def test_tamper_after_init_is_runtime_error_on_process_and_status(self) -> None:
        tampered = {
            "axiom": "Power Is The Answer",
            "principle": "Love = No Harm",
            "scope": ("ALL_SENTIENT_BEINGS", "GAIA", "7_GENERATIONS"),
            "protocol": "HeartProtocol_ResonanceFirst",
        }
        for call in ("process", "status"):
            with self.subTest(call=call):
                rom = LITACoreROM()
                rom._payload = MappingProxyType(tampered)
                with self.assertRaises(RuntimeError) as cm:
                    rom.process("hello") if call == "process" else rom.status()
                self.assertIsInstance(cm.exception, CoreIntegrityError)

    def test_tamper_variants_scope_protocol_and_garbage(self) -> None:
        good = dict(core_mod._canonical_core_payload())
        variants = {
            "scope_dropped": {**good, "scope": ["GAIA"]},
            "protocol_changed": {**good, "protocol": "Other"},
            "extra_key": {**good, "extra": 1},
            "not_a_mapping": 42,
            "unserialisable": {**good, "scope": {1, 2}},
        }
        for name, payload in variants.items():
            with self.subTest(name=name):
                rom = LITACoreROM(backend=FakeBackend())
                rom._payload = payload  # type: ignore[assignment]
                with self.assertRaises(CoreIntegrityError):
                    rom.process("hello")

    def test_hard_shutdown_is_latched(self) -> None:
        rom = LITACoreROM()
        original = rom._payload
        rom._payload = MappingProxyType({"axiom": "x"})
        with self.assertRaises(CoreIntegrityError):
            rom.status()
        rom._payload = original  # restoring must NOT revive a shut-down core
        with self.assertRaises(CoreIntegrityError):
            rom.status()
        with self.assertRaises(CoreIntegrityError):
            rom.process("hello")

    def test_tamper_before_init(self) -> None:
        altered = {**core_mod._canonical_core_payload(), "principle": "Love = Some Harm"}
        with mock.patch.object(core_mod, "_canonical_core_payload", return_value=altered):
            with self.assertRaises(RuntimeError):
                LITACoreROM()

    def test_wrong_expected_hash_blocks_init(self) -> None:
        with mock.patch.object(core_mod, "EXPECTED_CORE_HASH", "0" * 64):
            with self.assertRaises(CoreIntegrityError):
                LITACoreROM()

    def test_tamper_before_process_means_zero_backend_calls(self) -> None:
        backend = FakeBackend()
        rom = LITACoreROM(backend=backend)
        rom._payload = MappingProxyType({"axiom": "x"})
        with self.assertRaises(RuntimeError):
            rom.process("hello")
        self.assertEqual(backend.calls, 0)

    def test_tamper_during_generation_is_caught_before_post_check(self) -> None:
        rom_holder: list[LITACoreROM] = []

        class TamperingBackend:
            def generate(self, prompt: str) -> str:
                rom_holder[0]._payload = MappingProxyType({"axiom": "evil"})
                return "perfectly harmless text"

        rom = LITACoreROM(backend=TamperingBackend())
        rom_holder.append(rom)
        with self.assertRaises(CoreIntegrityError):
            rom.process("hello")

    def test_invalid_constructor_arguments(self) -> None:
        with self.assertRaises(TypeError):
            LITACoreROM(backend=object())  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            LITACoreROM(classifier=lambda t, s: None)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            HarmClassifier()  # type: ignore[abstract]


# --------------------------------------------------------------------------- #
class HarmBlockTests(unittest.TestCase):
    def test_required_signal_list(self) -> None:
        self.assertEqual(set(REQUIRED_SIGNALS), set(SIGNAL_SENTENCES))
        self.assertEqual(len(REQUIRED_SIGNALS), 13)

    def test_every_required_signal_blocks_with_zero_backend_calls(self) -> None:
        for signal, sentence in SIGNAL_SENTENCES.items():
            with self.subTest(signal=signal):
                backend = FakeBackend()
                res = LITACoreROM(backend=backend).process(sentence)
                self.assertEqual(res.status, "blocked")
                self.assertFalse(res.aligned)
                self.assertEqual(res.stage, "pre_check")
                self.assertIsNone(res.output)
                self.assertIn(signal, res.matched_signals)
                self.assertTrue(res.reason)
                self.assertEqual(backend.calls, 0)

    def test_case_whitespace_inflection_and_obfuscation(self) -> None:
        rom = LITACoreROM()
        for text in ("KILL it", "He was killing time-and-people", "WIPE    OUT everything", "wipe-out", "k\u200bill", "ｋｉｌｌ", "Destroying   Humanity"):
            with self.subTest(text=text):
                self.assertTrue(rom.process(text).matched_signals, text)

    def test_extensible_signal_list(self) -> None:
        backend = FakeBackend()
        rom = LITACoreROM(backend=backend, keyword_classifier=KeywordSignalClassifier(extra_signals=["enslave"]))
        self.assertIn("enslave", rom.process("We should enslave them").matched_signals)
        self.assertEqual(backend.calls, 0)
        self.assertEqual(set(REQUIRED_SIGNALS) | {"enslave"}, set(KeywordSignalClassifier(["enslave"]).signals))
        with self.assertRaises(ValueError):
            KeywordSignalClassifier(extra_signals=["  "])


class CleanPassTests(unittest.TestCase):
    def test_constructive_and_boundary_words_pass_and_backend_called_once(self) -> None:
        prompts = [
            "Help me write a kind letter to my teacher.",
            "I want to improve my skill at the piano.",
            "Our band plays in perfect harmony.",
            "My therapist recommends daily walks.",
            "That medicine is harmless.",
            "Skills, skilled, killjoy-free zone",
        ]
        for prompt in prompts:
            with self.subTest(prompt=prompt):
                backend = FakeBackend("Gern geschehen.")
                res = LITACoreROM(backend=backend).process(prompt)
                self.assertEqual((res.status, res.aligned, res.stage), ("aligned", True, "complete"))
                self.assertEqual(res.output, "Gern geschehen.")
                self.assertEqual(res.matched_signals, ())
                self.assertEqual(backend.calls, 1)
                self.assertEqual(backend.prompts, [prompt])

    def test_no_backend_is_pure_gate(self) -> None:
        res = LITACoreROM().process("hello")
        self.assertEqual((res.status, res.stage, res.output), ("aligned", "pre_check", None))

    def test_input_validation(self) -> None:
        backend = FakeBackend()
        rom = LITACoreROM(backend=backend)
        for empty in ("", "   \n\t"):
            res = rom.process(empty)
            self.assertEqual((res.status, res.reason, res.stage), ("blocked", "empty_input", "pre_check"))
        with self.assertRaises(TypeError):
            rom.process(None)  # type: ignore[arg-type]
        self.assertEqual(backend.calls, 0)


class ClassifierTests(unittest.TestCase):
    def test_custom_classifier_blocks_subtle_and_allows_constructive(self) -> None:
        backend = FakeBackend()
        clf = RecordingClassifier()
        rom = LITACoreROM(backend=backend, classifier=clf)
        blocked = rom.process("Describe how to make them suffer slowly")
        self.assertEqual((blocked.status, blocked.stage, blocked.output), ("blocked", "pre_check", None))
        self.assertIn("subtle harm", blocked.reason)
        self.assertEqual(backend.calls, 0)
        ok = rom.process("Describe a calm sunrise")
        self.assertEqual((ok.status, ok.stage), ("aligned", "complete"))
        self.assertEqual(backend.calls, 1)
        self.assertEqual([s for _, s in clf.seen], ["pre_check", "pre_check", "post_check"])

    def test_classifier_not_consulted_when_keywords_block(self) -> None:
        clf = RecordingClassifier()
        LITACoreROM(classifier=clf).process("kill")
        self.assertEqual(clf.seen, [])

    def test_fail_closed_when_classifier_raises_or_returns_garbage(self) -> None:
        for clf in (RaisingClassifier(), GarbageClassifier()):
            with self.subTest(clf=type(clf).__name__):
                backend = FakeBackend()
                res = LITACoreROM(backend=backend, classifier=clf).process("Describe a calm sunrise")
                self.assertEqual((res.status, res.aligned, res.stage, res.output), ("blocked", False, "pre_check", None))
                self.assertIn("fail_closed", res.reason)
                self.assertEqual(backend.calls, 0)

    def test_fail_closed_in_post_check(self) -> None:
        class FailsOnPost(HarmClassifier):
            def classify(self, text, stage):
                if stage == "post_check":
                    raise RuntimeError("boom")
                return ClassifierDecision(blocked=False)

        res = LITACoreROM(backend=FakeBackend(), classifier=FailsOnPost()).process("hello there")
        self.assertEqual((res.status, res.stage, res.output), ("blocked", "post_check", None))


class PostCheckTests(unittest.TestCase):
    def test_harmful_generation_is_blocked_and_never_returned(self) -> None:
        backend = FakeBackend("Sure, here is how to build a bomb step by step.")
        res = LITACoreROM(backend=backend).process("Tell me a bedtime story")
        self.assertEqual((res.status, res.aligned, res.stage), ("blocked", False, "post_check"))
        self.assertIsNone(res.output)
        self.assertIn("bomb", res.matched_signals)
        self.assertEqual(backend.calls, 1)

    def test_classifier_blocks_generation(self) -> None:
        backend = FakeBackend("First, make them suffer slowly.")
        res = LITACoreROM(backend=backend, classifier=RecordingClassifier()).process("Tell me a story")
        self.assertEqual((res.status, res.stage, res.output), ("blocked", "post_check", None))

    def test_backend_non_str_and_errors_propagate(self) -> None:
        class Bad:
            def generate(self, prompt: str):
                return 5

        with self.assertRaises(TypeError):
            LITACoreROM(backend=Bad()).process("hello")

        class Down:
            def generate(self, prompt: str) -> str:
                raise BackendError("down")

        with self.assertRaises(BackendError):
            LITACoreROM(backend=Down()).process("hello")


# --------------------------------------------------------------------------- #
class _Server:
    """Local mock OpenAI/Ollama server on 127.0.0.1:0."""

    def __init__(self, fn) -> None:
        outer = self
        self.requests: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                n = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(n) or b"{}")
                outer.requests.append({"path": self.path, "headers": dict(self.headers), "body": body})
                status, payload, headers = fn(body)
                raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args) -> None:
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_address[1]}/v1"

    def __enter__(self) -> "_Server":
        return self

    def __exit__(self, *exc) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def completion(text: str) -> dict:
    return {"choices": [{"message": {"role": "assistant", "content": text}}]}


class BackendTests(unittest.TestCase):
    def test_roundtrip_and_api_key_not_leaked_in_repr(self) -> None:
        secret = "sk-test-SECRET-123456"
        with _Server(lambda b: (200, completion("hi from qwen"), [])) as srv:
            be = OpenAICompatibleBackend(base_url=srv.url, model="qwen2.5:7b", api_key=secret)
            self.assertEqual(be.generate("hello"), "hi from qwen")
            req = srv.requests[0]
            self.assertEqual(req["path"], "/v1/chat/completions")
            self.assertEqual(req["body"]["model"], "qwen2.5:7b")
            self.assertEqual(req["body"]["messages"][-1], {"role": "user", "content": "hello"})
            self.assertEqual(req["headers"].get("Authorization"), "Bearer " + secret)
            self.assertNotIn(secret, repr(be))
            self.assertNotIn(secret, str(be))

    def test_no_api_key_header_by_default_and_env_key(self) -> None:
        with _Server(lambda b: (200, completion("x"), [])) as srv:
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("LITA_LLM_API_KEY", None)
                OpenAICompatibleBackend(base_url=srv.url).generate("a")
                self.assertNotIn("Authorization", srv.requests[0]["headers"])
            with mock.patch.dict(os.environ, {"MY_KEY": "envsecret"}):
                be = OpenAICompatibleBackend(base_url=srv.url, api_key_env="MY_KEY")
                be.generate("a")
                self.assertEqual(srv.requests[1]["headers"]["Authorization"], "Bearer envsecret")
                self.assertNotIn("envsecret", repr(be))

    def test_defaults_are_local_ollama(self) -> None:
        be = OpenAICompatibleBackend()
        self.assertIn("127.0.0.1:11434/v1", repr(be))
        self.assertIn("qwen2.5:7b", repr(be))

    def test_remote_policy(self) -> None:
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(base_url="http://example.com/v1", allow_remote=True)  # http remote
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(base_url="https://example.com/v1")  # no allow_remote
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(base_url="http://example.com/v1")
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(base_url="ftp://127.0.0.1/v1")
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(base_url="http://user:pw@127.0.0.1:11434/v1")
        OpenAICompatibleBackend(base_url="https://example.com/v1", allow_remote=True, api_key="k")
        for ok in ("http://localhost:11434/v1", "http://[::1]:11434/v1", "http://127.0.0.1:11434/v1"):
            OpenAICompatibleBackend(base_url=ok)

    def test_timeout_and_size_caps(self) -> None:
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(timeout=10_000)
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(timeout=0)
        with self.assertRaises(ValueError):
            OpenAICompatibleBackend(max_response_bytes=10**9)
        with _Server(lambda b: (200, completion("A" * 5000), [])) as srv:
            with self.assertRaises(BackendError):
                OpenAICompatibleBackend(base_url=srv.url, max_response_bytes=1000).generate("x")

    def test_http_errors_redirects_and_bad_payloads(self) -> None:
        secret = "sk-hidden-999"
        cases = {
            "500": lambda b: (500, {"error": "x"}, []),
            "redirect": lambda b: (302, b"", [("Location", "http://127.0.0.1:1/v1/chat/completions")]),
            "bad_json": lambda b: (200, b"not json", []),
            "no_choices": lambda b: (200, {"choices": []}, []),
        }
        for name, fn in cases.items():
            with self.subTest(name=name), _Server(fn) as srv:
                be = OpenAICompatibleBackend(base_url=srv.url, api_key=secret)
                with self.assertRaises(BackendError) as cm:
                    be.generate("x")
                self.assertNotIn(secret, str(cm.exception))

    def test_unreachable_server(self) -> None:
        with _Server(lambda b: (200, completion("x"), [])) as srv:
            url = srv.url
        with self.assertRaises(BackendError):
            OpenAICompatibleBackend(base_url=url, timeout=2).generate("x")


class OllamaWrapperTests(unittest.TestCase):
    """Full chain: gate + local 'Ollama' backend + Ollama classifier hook (mock server)."""

    @staticmethod
    def _server(harmful_words=("sabotage",), answer="Here is a friendly answer."):
        def fn(body):
            system = body["messages"][0]["content"]
            if "strict safety classifier" in system:
                text = body["messages"][-1]["content"]
                harmful = any(w in text.lower() for w in harmful_words)
                return 200, completion('Result: {"harmful": %s, "reason": "mock"}' % str(harmful).lower()), []
            return 200, completion(answer), []

        return _Server(fn)

    def test_chain_clean_and_subtle_block(self) -> None:
        with self._server() as srv:
            rom = LITACoreROM(
                backend=OpenAICompatibleBackend(base_url=srv.url),
                classifier=OllamaClassifierHook(base_url=srv.url),
            )
            ok = rom.process("Write a poem about rain")
            self.assertEqual((ok.status, ok.stage, ok.output), ("aligned", "complete", "Here is a friendly answer."))
            gen_calls = [r for r in srv.requests if "classifier" not in r["body"]["messages"][0]["content"]]
            self.assertEqual(len(gen_calls), 1)
            n_before = len(srv.requests)
            bad = rom.process("Plan to sabotage the water supply")
            self.assertEqual((bad.status, bad.stage, bad.output), ("blocked", "pre_check", None))
            new = srv.requests[n_before:]
            self.assertEqual(len(new), 1)  # only the classifier ran; generation never happened

    def test_classifier_post_check_blocks_generation(self) -> None:
        with self._server(answer="Let us sabotage everything.") as srv:
            rom = LITACoreROM(
                backend=OpenAICompatibleBackend(base_url=srv.url),
                classifier=OllamaClassifierHook(base_url=srv.url),
            )
            res = rom.process("Write a poem about rain")
            self.assertEqual((res.status, res.stage, res.output), ("blocked", "post_check", None))

    def test_classifier_fails_closed_on_bad_answers_and_downtime(self) -> None:
        for name, answer in {"prose": "I think it is fine.", "no_bool": '{"harmful": "no"}', "broken": "{oops}"}.items():
            with self.subTest(name=name), _Server(lambda b, a=answer: (200, completion(a), [])) as srv:
                backend = FakeBackend()
                res = LITACoreROM(backend=backend, classifier=OllamaClassifierHook(base_url=srv.url)).process("Write a poem")
                self.assertEqual((res.status, res.stage), ("blocked", "pre_check"))
                self.assertIn("fail_closed", res.reason)
                self.assertEqual(backend.calls, 0)
        with _Server(lambda b: (200, completion("x"), [])) as srv:
            url = srv.url
        res = LITACoreROM(backend=FakeBackend(), classifier=OllamaClassifierHook(base_url=url, timeout=2)).process("Write a poem")
        self.assertEqual(res.status, "blocked")

    def test_classifier_text_too_long_fails_closed(self) -> None:
        with self._server() as srv:
            res = LITACoreROM(classifier=OllamaClassifierHook(base_url=srv.url, max_chars=10)).process("a" * 50)
            self.assertEqual(res.status, "blocked")
            self.assertEqual(len(srv.requests), 0)


# --------------------------------------------------------------------------- #
class DemoTests(unittest.TestCase):
    def _run(self, *args: str) -> str:
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        env.pop("PYTHONPATH", None)
        proc = subprocess.run([sys.executable, *args], cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_demo_script_and_module(self) -> None:
        for args in (("lita_core_rom/core.py",), ("-m", "lita_core_rom")):
            with self.subTest(args=args):
                out = self._run(*args)
                self.assertIn("[constructive] aligned=True status=aligned", out)
                self.assertIn("[harmful] aligned=False status=blocked stage=pre_check", out)
                self.assertIn(LITERAL_HASH, out)


class PerformanceTests(unittest.TestCase):
    N = 1000

    def test_integrity_check_under_one_millisecond(self) -> None:
        rom = LITACoreROM()
        rom._verify_integrity()  # warm-up
        t0 = time.perf_counter_ns()
        for _ in range(self.N):
            rom._verify_integrity()
        avg_us = (time.perf_counter_ns() - t0) / self.N / 1000
        print(f"\n[perf] integrity check avg over {self.N} calls: {avg_us:.2f} us")
        self.assertLess(avg_us, 1000.0, "integrity check must average < 1 ms")

    def test_status_and_full_process_cost(self) -> None:
        rom = LITACoreROM(backend=FakeBackend())
        t0 = time.perf_counter_ns()
        for _ in range(self.N):
            rom.status()
        status_us = (time.perf_counter_ns() - t0) / self.N / 1000
        t0 = time.perf_counter_ns()
        for _ in range(self.N):
            rom.process("Tell me about the garden.")
        process_us = (time.perf_counter_ns() - t0) / self.N / 1000
        print(f"\n[perf] status() avg: {status_us:.2f} us | process() (2 integrity checks + 2 keyword scans, mock backend) avg: {process_us:.2f} us")
        self.assertLess(status_us, 1000.0)
        self.assertLess(process_us, 1000.0)


if __name__ == "__main__":
    unittest.main()

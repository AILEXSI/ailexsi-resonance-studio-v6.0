# Ollama Szenenplaner (nur Vorschlaege)

Stand: gestapelt auf PR #29 (`feat/resonance-stem-beat-sections` @ `a1cf22d`).
Module: `src/ai-video/ollamaScenePlanner.ts` (Planer), `src/ai-video/scenePlannerApply.ts` (Anwenden).
Tests: `tests/ai-video/ollama-scene-planner.test.ts` (nur Mock Transport, kein Netzwerk).

## Regeln

1. **Nur lokal.** OpenAI kompatibel, Standard `http://127.0.0.1:11434/v1`, Modell `qwen2.5:7b`.
   Nur Port 11434 und nach WHATWG Normalisierung Host `127.0.0.1` ( `localhost` und `::1` werden auf
   `127.0.0.1` umgeschrieben, der Request geht nie ueber den Resolver). Pfad genau `/v1`, ohne
   Zugangsdaten, Query oder Hash. Andere Loopback Ports (zum Beispiel 7777, 1421) und alles andere
   geben `NON_LOOPBACK_URL`, bevor eine Anfrage entsteht. Kein API Key, kein Authorization Header,
   keine Secrets, keine Cloud Adapter, `redirect: "error"`, `credentials: "omit"`.
2. **Kein bestehender Provider.** Im Code gibt es keinen lokalen OpenAI kompatiblen Provider (Suche nach 11434,
   openai, chat/completions, ollama). Deshalb ein minimaler `fetch` Transport mit Timeout (Standard 120 s,
   1 bis 600 s) und Abort. Der Transport ist ueber das Interface `PlannerTransport` austauschbar (Tests nutzen einen Mock).
3. **Feature Flag, Standard AUS.** `localStorage["ailexsi.flags.ollamaScenePlanner"] === "1"`
   (`isScenePlannerEnabled`). Ist das Flag aus, ergibt `planScenesWithOllama` den Status `DISABLED` und
   der Transport wird nie aufgerufen. `applySceneProposal` prueft das Flag ebenfalls.
4. **Nur Vorschlaege.** Der Planer aendert nichts. `proposal.applied` ist immer `false`. Nichts wird automatisch angewendet.
5. **Deterministisch** sind Prompt Aufbau, Validierung und Abbildung auf Szenen. Die Anfrage nutzt
   `temperature: 0`, `seed: 42`, `stream: false`, `response_format: json_object`.
6. **Fail closed.** Ungueltige oder unvollstaendige Modellantwort ergibt einen typisierten Fehler und KEINEN Plan.
   Netzwerkfehler und Timeout ergeben `PROVIDER_UNAVAILABLE`. HTTP Status ungleich 200, eine kaputte Antwort
   und ein Body ueber 256 KB ergeben `PROVIDER_ERROR`. Es gibt keinen Ersatztext, der wie Modellausgabe aussieht.
   Der Body wird nicht zuerst mit `text()` gelesen: vorhandene Content-Length wird geprueft, danach
   `res.body.getReader()` mit Byte Zaehler; ueber 256 KB wird abgebrochen, kein Teilplan.

## Ablauf

1. Eingabe: Slicer Ergebnis (OK) und Abschnitts Ergebnis (OK, hoechstens 64 Abschnitte).
2. `buildPlannerPrompt`: System Prompt mit festem Schema und Regeln, User Prompt als JSON (Abschnitte mit Label,
   Zeiten, Takten, Konfidenz, relativer Energie, erwarteter Bewegungsintensitaet, Szenenzahl, optionaler Stil Hinweis,
   bereinigt und auf 300 Zeichen begrenzt).
3. Erwartete Bewegungsintensitaet: `0,6 * Basis(Label) + 0,4 * Energie`, Basis intro 0,25, buildup 0,6,
   breakdown 0,2, drop 0,95, outro 0,3, unknown 0,5.
4. Strenge Validierung der Modellantwort (`validatePlannerOutput`):
   genau die Schluessel `anchors {style, subject, palette}` und `sections`, keine zusaetzlichen Schluessel,
   genau ein Eintrag pro Abschnitt in derselben Reihenfolge mit `sectionIndex`, `prompt` (hoechstens 600 Zeichen),
   `camera` aus der festen Liste, `motionIntensity` 0 bis 1 und hoechstens 0,4 von der Erwartung entfernt,
   `motionText` (hoechstens 200 Zeichen), keine Steuerzeichen, keine C1, Bidi oder Zero Width Zeichen
   (`U+0080` bis `U+009F`, `U+200B` bis `U+200F`, `U+202A` bis `U+202E`, `U+2066` bis `U+2069`, `U+FEFF`).
   Hoechstens ein umgebender ```json Zaun, sonst nur JSON.
5. Konsistenz: Die drei Anker (Stil, Motiv, Palette) gelten fuer alle Abschnitte. Der `composedPrompt` jedes
   Abschnitts wird von uns zusammengesetzt (Motiv, Abschnittsprompt, Stil, Palette), also sind die Anker in jedem
   Prompt enthalten, ohne dass das Modell sie wiederholen muss.
6. Abbildung auf Szenen (`applySectionsToScenes`): jede Szene erbt Prompt, Kamera, Intensitaet und Text ihres Abschnitts.

## Status

`DISABLED`, `INVALID_INPUT`, `NON_LOOPBACK_URL`, `PROVIDER_UNAVAILABLE` (nicht erreichbar oder Timeout),
`PROVIDER_ERROR` (HTTP Status ungleich 200, kaputte oder zu grosse Antwort), `INVALID_OUTPUT` (Schema verletzt), `ABORTED`.

## Anwenden (nur ueber withHistory, rueckgaengig machbar)

`applySceneProposal(session, proposal)` prueft den Vorschlag zuerst erneut mit demselben Validator
(`validateProposalForApply`, inkl. Zeiten, Labels und zusammengesetzter Prompts). Ein gefaelschter oder
ungueltiger Vorschlag aendert Session, Projekt und History nicht und setzt keine Markierungen. Nur ein
gueltiger Vorschlag legt pro Abschnitt eine Markierung an (Zeit = Abschnittsstart,
Label `"<label>: <prompt>"`, hoechstens 120 Zeichen). Das laeuft ueber die neue, rein additive Funktion
`applyMarkerBatch` in `src/app/session.ts`, die genau einmal das bestehende `withHistory` benutzt. Alle
Markierungen sind ein einziger Undo Schritt. Marker sind ein bestehendes Projektfeld: `schemaVersion` bleibt 5.
Der Vorschlag selbst liegt nur im Speicher. Angewandte Marker werden beim Speichern wie jede andere Markierung
mitgeschrieben (bestehendes Feld).

## Nicht gebaut

Anbindung an die Beat-Slicer Testseite (bewusst nicht verdrahtet), Clips anlegen, Rust Import, Cloud Provider.
Der Live Test gegen ein echtes Ollama steht aus (laeuft auf dem Rechner von M.G.M., nicht auf der Box).

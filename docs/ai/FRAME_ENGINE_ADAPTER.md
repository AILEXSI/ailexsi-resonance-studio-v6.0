# Frame Engine Adapter (StemBeatSlicer Szenen auf Frame Engine Zeitbasen)

Stand: gestapelt auf PR #27 (`feat/resonance-stem-beat-testpage`), der auf PR #26 liegt.
Modul: `src/ai-video/frameEngineAdapter.ts`. Tests: `tests/ai-video/frame-engine-adapter.test.ts`.

Der Adapter arbeitet nur von aussen. `src/core/frame-engine/*` und `decoder.ts` sind byte gleich.
Er importiert aus der Frame Engine nur die bestehenden oeffentlichen Funktionen `ticksToUs` und
`mapTimestampIntoTimescale` (Index `src/core/frame-engine`). Er ist rein und deterministisch, wirft
nie, persistiert nichts, legt keine Clips an und aendert kein Projekt (schemaVersion bleibt 5).

## Was die Frame Engine heute ist

Die Frame Engine ist eine Decode Seite fuer den Export: MP4 lesen (`parseIsoBmff`, Sample Tabelle,
CTTS), WebCodecs dekodieren (`AfeVideoDecoder`), Frames zu Zeitpunkten liefern
(`OpenedFrameSource.getFrameAt(timeSec)` und `getFramesAt(timesSec[])`). Ihre Zeitbasen sind:

1. Sekunden als Anfrage (`getFramesAt`), intern `mapTimestampIntoTimescale(timeSec, timescale, editListOffset)`.
2. Media Timescale Ticks pro Sample (`AfeSample.ptsTimescale`).
3. Ganze Mikrosekunden fuer WebCodecs (`ticksToUs`).
4. Auswahl "letztes Sample mit pts <= t" (`sampleIndexAtTime`, `planSampleIndexes`).

Die Frame Engine kennt **keine** Szenen, Segmente, Timeline, Ausgabe fps, Render Jobs oder Clip
Fenster. Das Frame Raster der Ausgabe lebt im Exporter (`src/core/exporter`): Frame i liegt bei
`i / fps` (webcodecs.ts), ein Clip besitzt den Frame, wenn `startMs <= timeMs < endMs` (job.ts), und die
Quellzeit ist `sourceIn + (t - startMs) * rate + halbes Ausgabeframe`, begrenzt auf `sourceOut - 1 ms`
(frame-source.ts `sourceTimeSec`). Der Adapter bildet genau diese Regeln nach und die Tests pruefen das
gegen die echten Exporter und Frame Engine Funktionen.

## Abbildung pro Szene

Eingabe: ein `StemBeatSlicerResult` mit Status OK. Optionen: `outputFps` (Pflicht) und
`timelineOffsetSec` (Clip Start auf der Timeline, Standard 0, wird auf ein Audio Sample quantisiert).
`outputFps` und die Profil fps muessen in (0, 240] liegen (`MAX_ADAPTER_FPS`). 240 reicht fuer alle
dokumentierten Profile (Wan 16, LTX 24/25, generisch 24, Exporter 24/25/30) und fuer 30000/1001.
Mehr als `MAX_ADAPTER_SCENES` (10000) Szenen ergibt `INVALID_INPUT`, bevor ein Plan gebaut wird.
`frameRequestsForScene` prueft `outputFps` genauso und gibt bei ungueltigem Wert `{ ok: false, error }`
zurueck, nie ein unsinniges Array.

| Ausgabe | Bedeutung |
| --- | --- |
| `start.sample`, `end.sample` | Absolute Audio Samples (Offset eingerechnet). Das ist der kanonische Schluessel fuer Grenzen. |
| `start.us`, `end.us` | Ganze Mikrosekunden ueber `ticksToUs(sample, sampleRate)` der Frame Engine. |
| `start.frame`, `end.frame` | Erstes Ausgabeframe mit `frame / fps >= Zeit`, also `ceil`. Ganzzahlig exakt bei ganzzahligen fps. |
| `frameErrorSec` | `frame / fps - Zeit`, immer in [0, 1 / fps). |
| `timelineFrameCount` | `end.frame - start.frame`. |
| `clipWindowMs` | startMs, durationMs, sourceInMs 0, sourceOutMs als reine Daten in Projekt Einheiten. Wird nicht eingefuegt. |
| `model.*` | Profil, fps, zu generierende Frames, Trim in Sekunden, benutzte und abgeschnittene Modellframes. |
| `energy`, `beatPosition`, `barPosition`, `sectionType` | Unveraendert durchgereicht. |

`frameRequestsForScene(scene, fps)` liefert pro Ausgabeframe die Quellzeit im generierten Clip (fuer
`getFramesAt`) und den Modellframe Index, den die Frame Engine waehlen wuerde.

### Kein Drift

Jede Grenze wird aus ihrer absoluten Zeit berechnet, nie aus aufsummierten gerundeten Dauern.
Benachbarte Szenen teilen sich denselben Grenzwert, deshalb kann es auf dem Frame Raster weder Luecken
noch Ueberlappungen geben, und die Summe der Szenenframes ist immer `lastFrame - firstFrame`.

### Musikalischer Schnitt und Trim

Der Schnitt liegt exakt auf der musikalischen Zeit (Sample genau, hoechstens eine halbe Sample Dauer
Abweichung durch die Quantisierung, bei 48 kHz 10,4 us). Sichtbar wird er auf dem ersten Ausgabeframe
ab dieser Zeit. Der generierte Clip (frameCount / profil fps) ist nie kuerzer als die Szene. Er wird am
Ende abgeschnitten, nie gestreckt. 16 fps Modellclips in 24/25/30 fps Timelines wiederholen Frames nach
der Regel "letztes Frame mit pts <= t"; es wird nicht interpoliert.

## Validierung (fail closed, typisiert)

`INVALID_INPUT`, `RESULT_NOT_OK`, `NO_SCENES`, `INVALID_FPS`, `INVALID_OFFSET`, `INVALID_PROFILE`,
`NON_FINITE_TIME`, `INDEX_MISMATCH`, `NON_MONOTONIC`, `GAP`, `OVERLAP` (beide auf Sample Ebene),
`OUT_OF_BOUNDS` (ausserhalb der Audiodauer), `DURATION_MISMATCH`, `FRAME_COUNT_INVALID`,
`PROFILE_MISMATCH`, `FRAME_COVERAGE_SHORT` (Clip muesste gestreckt werden), `SCENE_BELOW_ONE_FRAME`,
`RANGE_OVERFLOW`. Der erste Fehler gewinnt, mit Szenenindex.

## Grenzen und Annahmen

1. Wan 2.1 (16 fps, 4n+1, max 81) und LTX-Video (24/25 fps, 8n+1, max 257) sind weiter Annahmen.
2. Grenzen werden mit `ceil` auf das Ausgaberaster gelegt, damit sie zur Exporter Regel
   `startMs <= timeMs` passen. Der sichtbare Schnitt kommt also bis zu einem Frame (24 fps: 41,7 ms)
   nach der musikalischen Zeit. Eine Rundung zum naechsten Frame (halber Fehler) waere nur mit auf das
   Frame Raster geschobenen Clip Starts moeglich und ist bewusst nicht gebaut.
3. Nicht ganzzahlige fps (zum Beispiel 30000/1001) laufen ueber einen Float Pfad mit 1e-9 Toleranz.
   Der Exporter normalisiert ohnehin auf 24, 25 oder 30.
4. Nicht Teil: Clips anlegen oder importieren, Rust/Tauri, ComfyUI, Persistenz.

## Tests: echter Drum Stem

Der Realtest in `tests/ai-video/frame-engine-adapter.test.ts` liest die WAV aus der Umgebungsvariable
`SBS_DRUMS_WAV`, sonst `/tmp/sbs/martin-drums.wav`. Fehlt die Datei, wird die Suite sauber
uebersprungen (nicht rot, kein stilles Gruen). Die Audiodatei wird nicht committet.

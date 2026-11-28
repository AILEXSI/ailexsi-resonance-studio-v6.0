# StemBeatSlicer, Phase 1

Modul: `src/ai-video/stemBeatSlicer.ts` (Helfer: `src/ai-video/stemBeatDsp.ts`).
CLI: `node scripts/analyze-stem-wav.mjs <datei.wav> [--profile wan-2.1] [--bpm-hint N] [--full] [--out f.json]`.

## Zweck

Lokale, deterministische Analyse eines Drum oder Kick Stems: Onsets, BPM, Beat Grid,
Downbeats und Taktpositionen, daraus Szenen von 3 bis 6 s mit Energie 0..1 und
Frame Anzahl pro Videomodell. Keine Cloud, keine KI, keine neuen Abhaengigkeiten.
Frame Engine, `decoder.ts`, Exporter, CUTTER, Mixer, Director und Visualizer werden
nicht beruehrt. Die spaetere Anbindung erfolgt nur ueber einen externen Adapter.

## Pipeline

1. Mono Mix aller Kanaele.
2. Onset Envelope: log komprimierter, halbwellen gleichgerichteter Spectral Flux
   (Hann, ca. 23 ms Fenster, 5 ms Hop, zentrierte Frames). Zusaetzlich linearer
   Low Band Flux bis 180 Hz (Kick Bereich) und RMS pro Frame.
3. Onsets: lokales Maximum, ueber gleitendem Median plus k mal MAD (k = 1.5,
   Fenster 0.5 s), ueber 5 Prozent des Maximums, nicht unter 10 Prozent des
   staerksten Werts im Umkreis von 0.5 s, Mindestabstand 70 ms. Parabolische
   Sub Frame Zeit. Gemessener systematischer Versatz auf synthetischen Kicks:
   etwa 5 ms zu frueh.
4. BPM: Autokorrelation der Novelty Kurve im Bereich 60 bis 200 BPM, Oktav
   Regel (halbe Lag bevorzugt, wenn Korrelation mindestens 0.5 mal Maximum),
   optional `bpmHint` nur zur Oktavwahl, parabolische Lag Verfeinerung,
   Grid Fit (Periode plus minus 1 Prozent, Phase).
5. Beat Tracking: dynamische Programmierung (Ellis Stil, tightness 100). Folgt
   langsamer Tempodrift. Wo der Pfad die Raender nicht erreicht (z. B. stilles
   Intro), wird mit der globalen Periode extrapoliert. Gemeldete BPM =
   mittleres Tempo der getrackten Beats, `localBpmRange` = Min/Max ueber
   gleitende 16 Beat Fenster.
6. Downbeats: Akzent pro Beat = Low Band Flux (normiert) plus 0.5 mal Full Band
   Flux (normiert). Die Taktphase mit dem hoechsten mittleren Akzent ist Schlag 1.
   Ein Kick ist nicht automatisch ein Downbeat. `downbeatConfidence` = relativer
   Abstand zur zweitbesten Phase.
7. Szenen: dynamische Programmierung ueber sortierte Kandidaten (0, Beats, Ende,
   0.25 s Zeitraster mit hoher Strafe). Jede Szene liegt in [min, max]. Kosten:
   Grenzart (Downbeat 0, halber Takt 0.6, Beat 1.2, Zeitraster 6), Abweichung
   von der Ziellaenge (4 s) und Frame Residual. Damit werden musikalische
   Timecodes und Modell Frames gemeinsam optimiert.
8. Frames: kleinste gueltige Frame Anzahl mit `frameCount / fps >= duration`.
   Der Clip wird also erzeugt und am Ende um `frameResidual` gekuerzt, nie
   gestreckt. Die Szenen Timecodes bleiben musikalisch exakt.
9. Energie: 0.7 mal RMS plus 0.3 mal Onset Flux pro Szene, je ueber die Szenen
   der Datei normiert, danach staerkste Szene = 1.0.

Sortiert wird einmal, gesucht per Binaersuche (`lowerBound`, `upperBound`,
`nearestIndex`). Kein `Math.random`, keine Uhrzeit im Ergebnis.

## Annahmen Videomodelle (nicht gegen lokale Builds verifiziert)

| Profil | fps | Frames | max Frames | max Clip |
| --- | --- | --- | --- | --- |
| `wan-2.1` | 16 | 4n+1 | 81 | 5.0625 s |
| `ltx-video` | 24 | 8n+1 | 257 | 10.7 s |
| `ltx-video-25` | 25 | 8n+1 | 257 | 10.28 s |
| `generic-24` | 24 | beliebig | 100000 | |

Bei Wan begrenzt das Profil die Szenenlaenge auf 5.0625 s (Warnung
`SCENE_MAX_CLAMPED_BY_PROFILE`). Eigene Profile koennen per Option uebergeben werden.

## Status und Warnungen

`OK`, `EMPTY`, `INVALID_INPUT` (z. B. `INVALID_SAMPLE_RATE`, `NON_FINITE_SAMPLES:n`,
`INVALID_PROFILE`), `TOO_SHORT` (kuerzer als minimale Szene, keine Szenen),
`NO_RHYTHM` (keine Szenen, ausser `allowTimeBasedScenes`, dann Warnung
`TIME_BASED_SCENES`). Weitere Warnungen: `BPM_LOW_CONFIDENCE` (unter 0.3),
`DOWNBEAT_LOW_CONFIDENCE` (unter 0.1), `NON_MUSICAL_BOUNDARIES:n`, `SILENT_BUFFER`.

## Bekannte Grenzen Phase 1

1. Taktart fest konfiguriert (Standard 4/4), keine Taktwechsel.
2. Downbeat Erkennung nur ueber Akzente. Bei gleichmaessigen Kicks ist die
   Konfidenz niedrig und wird so gemeldet.
3. `bpmConfidence` = Autokorrelationsspitze mal Anteil der deutlichen Onsets
   auf dem Beat Grid. Dichte Hi Hat Muster (16tel) senken den Wert, auch wenn
   das Tempo stimmt.
4. Abschnittserkennung (Intro, Build up, Breakdown, Drop, Outro) und Ollama
   sind spaetere Phasen. `sectionType` ist immer null.

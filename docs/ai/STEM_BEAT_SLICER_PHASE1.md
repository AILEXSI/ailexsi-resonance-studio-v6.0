# StemBeatSlicer, Phase 1

Modul: `src/ai-video/stemBeatSlicer.ts` (Helfer: `src/ai-video/stemBeatDsp.ts`).
CLI: `node scripts/analyze-stem-wav.mjs <datei.wav> [--profile wan-2.1] [--bpm-hint N] [--full] [--out f.json]`.
Das CLI liest ausschliesslich WAV (PCM 16/24/32 Bit oder IEEE Float 32 Bit).
MP3, FLAC und andere Formate werden nicht dekodiert, es gibt keine Decoder
Abhaengigkeit. Vor der Analyse mit ffmpeg nach WAV wandeln, zum Beispiel:
`ffmpeg -i stem.mp3 -vn -c:a pcm_f32le stem.wav`. So wurden die echten Drum
und Mix Testdateien analysiert. Audiodateien gehoeren nicht ins Repository.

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

Alle Wan und LTX Werte sind ANNAHMEN (oeffentliche Modell Defaults). ComfyUI ist noch nicht
eingerichtet, deshalb wurden sie gegen keinen lokalen Build geprueft.

## Eingabegrenzen

`sampleRate` muss zwischen 8000 und 384000 liegen (einschliesslich). Die
Audiodauer darf hoechstens 20 Minuten (1200 s) betragen. Werte ausserhalb
liefern `INVALID_INPUT` mit `SAMPLE_RATE_OUT_OF_RANGE` bzw.
`DURATION_OUT_OF_RANGE:...s`, und zwar bevor FFT oder andere grosse Puffer
angelegt werden. Konstanten: `MIN_SAMPLE_RATE`, `MAX_SAMPLE_RATE`,
`MAX_DURATION_SEC`.

Der WAV Parser im CLI prueft den fmt Chunk vor jeder Kanalallokation: fmt
Groesse mindestens 16 Byte, Format 1 (PCM) oder 3 (IEEE Float), Kanaele 1 bis
32, Bits 16/24/32 (Float nur 32), sampleRate im Bereich oben, data Groesse ein
Vielfaches der Framegroesse, Dauer hoechstens 20 Minuten. Ungueltige Dateien
werfen einen klaren Fehler, kein RangeError durch falsche Allokation.

## Status und Warnungen

`OK` (Analyse erfolgreich und Szenen geplant), `EMPTY`, `INVALID_INPUT`
(z. B. `INVALID_SAMPLE_RATE`, `SAMPLE_RATE_OUT_OF_RANGE`,
`DURATION_OUT_OF_RANGE:...s`, `NON_FINITE_SAMPLES:n`, `INVALID_PROFILE`),
`TOO_SHORT` (kuerzer als minimale Szene, keine Szenen), `NO_RHYTHM` (keine
Szenen, ausser `allowTimeBasedScenes`, dann Warnung `TIME_BASED_SCENES`),
`SCENE_PLAN_INFEASIBLE` (Tempo oder Zeitraster erkannt, aber keine legale
Partition in [effMin, effMax], Szenen leer). Typischer Fall fuer
`SCENE_PLAN_INFEASIBLE`: Profil Wan 2.1 und Dauer im offenen Intervall
(5.0625 s, 6 s), weil eine Szene laenger als 5.0625 s waere und zwei Szenen
mindestens 6 s brauchen. Konsumenten sollen nicht nur `status === "OK"` als
"Szenen vorhanden" lesen.

Weitere Warnungen: `BPM_LOW_CONFIDENCE` (unter 0.3),
`DOWNBEAT_LOW_CONFIDENCE` (unter 0.1), `NON_MUSICAL_BOUNDARIES:n`,
`SILENT_BUFFER`, `SCENE_PLAN_INFEASIBLE`.

## Bekannte Grenzen Phase 1

1. Taktart fest konfiguriert (Standard 4/4), keine Taktwechsel.
2. Downbeat Erkennung nur ueber Akzente. Bei gleichmaessigen Kicks ist die
   Konfidenz niedrig und wird so gemeldet.
3. `bpmConfidence` = Autokorrelationsspitze mal Anteil der deutlichen Onsets
   auf dem Beat Grid. Dichte Hi Hat Muster (16tel) senken den Wert, auch wenn
   das Tempo stimmt.
4. Abschnittserkennung (Intro, Build up, Breakdown, Drop, Outro) und Ollama
   sind spaetere Phasen. `sectionType` ist immer null.

## BPM Abgleich gegen Projekt BPM 144

Projekt BPM laut M.G.M.: 144. Gemessen: 145.076 (Drum Stem) und 145.356 (Full Mix),
also etwa 0.75 Prozent bzw. 0.94 Prozent hoeher. Ursache zuerst per Messung gesucht,
am Code wurde nichts geaendert (Analyse unveraendert, `STEM_BEAT_SLICER_VERSION` bleibt).

Ergebnis: kein Bug und kein Schaetzer Bias gefunden. Das Audio selbst laeuft im Mittel
bei etwa 145.1 BPM und driftet.

### Buchhaltung (nachgewiesen)

| Pruefpunkt | Befund |
| --- | --- |
| (a) Samplerate | WAV Header 48000 Hz, MP3 Quelle 48000 Hz, ffmpeg `mp3float -> pcm_f32le native`, kein Resample Filter. 18574728 Samples / 48000 = 386.9735 s (Stem), 18574080 / 48000 = 386.960 s (Mix). |
| (b) Hop und Zeit | Hop 240 Samples = 0.005 s, genau 200 Frames pro Sekunde. Frame i ist bei i*hop zentriert. Frames * Hop / sr = 386.975 s (aufgerundet). Kein Off by one. |
| (c) Lag Aufloesung | Ein Lag Schritt bei 144 BPM = 1.76 BPM (Lag 83.3 Frames). Der rohe ACF Kandidat 144.58 ist quantisiert, danach parabolische Verfeinerung und Grid Fit: 145.162 (Stem), 145.163 (Mix). |
| (d) Beat Tracker | Gemeldete BPM = (Beats - 1) / Zeitspanne der getrackten Beats = 145.076 (Stem). Regression ueber alle Beats 145.29, Median der Beat Abstaende 144.58 (5 ms Quantisierung, nur Anzeige). Der Mittelwert ist hier die unverzerrte Wahl. |
| (e) ffmpeg | Keine Zeitdehnung, Dauer identisch zur Quelle. |

### Unabhaengige Messungen am Stem (librosa 1.0.1 in einem /tmp venv, nur Diagnose, nicht im Repo)

* librosa `beat_track` Regression ueber Beat Zeiten: 145.14 BPM. (librosas eigener `tempo()` Wert 144.23 stammt aus seinem Log Normal Prior und der 512er Hop Quantisierung, nicht aus einer Messung des Kick Abstands.)
* Kick Abstand (Tiefpass 120 Hz, 486 Kicks): Median 0.4120 s = 145.63 BPM, Mittel 145.12 BPM. 144.000 BPM waeren 0.4167 s.
* Kick Phasen Kohaerenz ueber den ganzen Track: Maximum bei 145.14 BPM (R 0.68). Bei konstant 144.00 BPM ist die Kohaerenz je Drittel nur 0.16 bis 0.27, bei 144.88 BPM im ersten Drittel 0.94.
* Lokales Tempo (Kick Kohaerenz je Abschnitt): 0 bis 120 s 144.88, 120 bis 250 s 145.26, 250 bis 387 s 145.28 BPM. Der Tracker meldet in den ersten 60 Beats (etwa 25 s) 144.04 BPM, in den lokalen 30 s Fenstern bis 60 s 143.94 und 144.04 BPM.
* Beat Tracker gegen ein festes 144 BPM Raster (verankert an Beat 100): Abweichung 0 s bei Beat 100, -0.70 s bei Beat 400, -1.94 s bei 600, -2.85 s am Ende. Das Raster haette 928 Beats, der Track hat 936. Konstant 144 passt nicht ueber die ganze Laenge.
* Die Tracker Beats liegen in jedem 60 s Fenster mit konstantem Versatz zu den unabhaengigen Kick Onsets (51 bis 55 ms), also kein Phasen Slip.

Full Mix gleiche Befunde: librosa Regression 145.37, Kick Median 145.63, Kohaerenz Maximum 145.14, Tracker gegen 144 Raster -2.97 s am Ende. Die 0.28 BPM Differenz Mix zu Stem kommt vom Intro (Tracker Regression der ersten 60 Beats: Mix 146.39, Stem 144.04); der stabile Teil liegt bei beiden um 145.2.

### Schaetzer Bias Test (synthetisch, 48 kHz, 387 s)

| Signal | wahres Mittel | gemessen | Fehler |
| --- | --- | --- | --- |
| konstant 144.000, nur Kick | 144.000 | 144.001 | 0.001 BPM |
| konstant 144.000, Kick plus 16tel Hats | 144.000 | 144.001 | 0.001 BPM |
| konstant 145.160, Kick plus Hats | 145.160 | 145.160 | 0.000 BPM |
| konstant 120.000, Kick plus Hats | 120.000 | 120.000 | 0.000 BPM |
| Rampe 144 bis 146.4, Kick plus Hats | 145.198 | 145.199 | 0.002 BPM |

Der Schaetzer ist auf exakten Signalen unverzerrt (Fehler unter 0.003 BPM). Der Test
`is unbiased on an exact 144.000 BPM signal at 48 kHz` (Toleranz 0.05 BPM) sichert das ab.

### Bewertung

144 wird NICHT getroffen, und das ist nach aktueller Evidenz kein Fehler der Analyse:
das Audio laeuft im Mittel bei etwa 145.1 BPM (Toleranz der Messung etwa plus minus 0.1 BPM)
mit lokaler Drift zwischen etwa 144.0 (erste Minute) und etwa 146 BPM in der Mitte. Moegliche
Erklaerung (nicht bewiesen): das Suno Audio haelt das Projekt Tempo nicht exakt. Es wurde bewusst
kein Prior, kein Einrasten auf ganze BPM und kein Tuning auf 144 eingebaut. Die Beat Zeiten folgen
den echten Kicks, deshalb stimmen Schnitte auf Beats und Takte mit dem Audio ueberein, nicht mit
einem 144er Raster.

Hinweis: Beat Zeiten liegen am Breitband Transienten (Spectral Flux). Ein unabhaengiger
Tiefpass Detektor (Bass Koerper) liegt konstant etwa 54 ms spaeter. Welche Lage sich beim Schnitt
besser anfuehlt, ist eine Hoerprobe fuer M.G.M.

## Naechster Schritt (nicht gebaut)

Beat Slicer Testseite bzw. Ansicht im Studio: Stem Import, Schnittmarken, Anzeige von Takt 1
und Abspielen. M.G.M. testet die Schnitte erst dort. Das ist ein eigener Auftrag und nicht Teil
von Phase 1.

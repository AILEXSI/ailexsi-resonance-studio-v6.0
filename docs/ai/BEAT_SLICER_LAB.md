# Beat-Slicer Labor (Testseite fuer den StemBeatSlicer)

Stand: gestapelt auf PR #26 (`feat/resonance-stem-beat-slicer`). Die Seite ist ein reines
Testwerkzeug. Sie liest das Ergebnis von `analyzeStemBuffer` und zeigt es an. Die Slicer API ist
unveraendert, das Projekt Schema (schemaVersion 5) ist unberuehrt, nichts wird persistiert.

## Oeffnen

Toolbar Knopf **Beat-Slicer Labor** (eigene Toolbar Gruppe `data-group="lab"`). Die Seite
wird erst beim Oeffnen per `React.lazy` und `Suspense` geladen, damit der Slicer nicht im
Hauptchunk liegt. Sie erscheint als Overlay ueber dem Studio. **Escape** oder **×** schliesst sie.
Escape wird in der Capture Phase auf `window` mit `stopPropagation` gehalten, damit ein offenes
Timeline Overflow- oder VIS Menue nicht gleichzeitig zugeht (Timeline.tsx bleibt unangetastet).
Solange das Labor offen ist, sind die Editor Tastenkuerzel des Studios aus (sonst wuerden z. B. S
oder Leertaste im verdeckten Arrange wirken). Beim Schliessen werden geladene Stems und Analysen
verworfen.

## Ablauf

1. **Song oder Stems importieren**: Browser `<input type=file>` (mehrere Dateien). Dekodiert wird im Webview
   mit `OfflineAudioContext(2, 1, 48000).decodeAudioData`, also immer auf 48 kHz, unabhaengig von der
   Ausgabegeraet Rate. Keine Tauri oder Rust Befehle, keine Clip Verwaltung, keine Dateien auf Disk.
2. **Rolle**: pro Datei Song (Mix), Drums, Bass, Gesang, Musik oder Sonstiges. Vorschlag aus dem
   Dateinamen, nur als ganze Woerter. Ein Wort besteht aus Unicode Buchstaben; Trennzeichen sind
   `_`, `-`, `.`, Ziffern und alle anderen Nichtbuchstaben (Leerzeichen, Klammern). Damit bleiben
   `perc_loop`, `Beat-01`, `kick_02`, `vocals.wav` und `Percussion` Stems, Titel wie PERCEPTION,
   Kickstarter, Mother, Another Day, Melody, `Äbeat`, `beatÜ` und `Überbeat` aber ein Song.
   `SongDrums.wav` bleibt ein Song, weil zwischen Song und Drums kein Trennzeichen steht (Absicht;
   fuer einen Drums Stem `Song_Drums` oder `Song (Drums)` verwenden). Enthaelt der Titel ein
   Rollenwort als eigenes Wort, gilt diese Rolle: **Beat It** wird Drums (gleiche Regel wie
   Beat-01), **Voice of Reason** und **Gesang** werden Gesang, **Kick_01** wird Drums. Die Rolle
   laesst sich im Dropdown aendern. Ein Name ohne Stem Stichwort ist ein **Song (Mix)**. Eine weitere
   solche Datei wird Sonstiges. Quelle der Analyse: genau ein Drums Stem, sonst genau ein Song.
   Ohne beides ist **Analysieren** gesperrt ("Kein Song und kein Drums Stem"), bei mehreren Drums
   oder mehreren Songs ebenfalls.
3. **Profil**: Wan 2.1 (16 fps, 4n+1), LTX-Video (24 fps bzw. 25 fps, 8n+1), Generisch 24 fps.
   Wan und LTX sind mit **(Annahme)** beschriftet, weil ComfyUI lokal nicht eingerichtet ist und die
   Frame Regeln nicht gegen echte Builds geprueft sind. Ein Profilwechsel fuehrt die Analyse fuer
   das neue Profil aus (Ergebnis pro Drums Stem und Profil im Speicher zwischengespeichert).
4. **Analysieren**: nur der Drums Stem geht in den Slicer. Die anderen Stems dienen nur dem
   optionalen Abspielmix (Haken "Im Mix"). Wechselt der Drums Stem von A nach B (auch wenn ein
   anderer Stem als Drums markiert wird und der vorherige automatisch auf Sonstiges faellt),
   wird das angezeigte Ergebnis verworfen.
5. **Anzeige**: BPM, BPM Konfidenz, Downbeat Konfidenz, Status, Anzahl Beats, Downbeats, Szenen,
   Profil und alle Warnungen des Slicers. Wellenform (Min/Max des Drums Stems) mit Markern:
   grau Beat, gelb Downbeat, rot Szenenschnitt, gruen dicke Linie plus Etikett **Takt 1**,
   weiss Abspielposition. Ansicht Gesamt, 60 s, 20 s oder 8 s (folgt der Abspielposition).
   Klick in die Wellenform setzt die Abspielposition.
6. **Abspielen**: Web Audio, Drums plus gewaehlte Mix Stems. Getrennte Schalter **Klick auf
   Schnitte** und **Klick auf Downbeats**. Der Klick ist synthetisch und deterministisch
   (abklingender Sinus, 1760 Hz Schnitt, 1000 Hz Downbeat, 25 ms), keine Audio Assets. Liegen Schnitt
   und Downbeat innerhalb 1 ms, erklingt ein Schnitt Klick.
7. **Szenenliste**: Nummer, Start, Ende, Dauer, Frames, Rest (frameResidual), Energie,
   Takt und Schlag (1 basiert, "Auftakt" vor Takt 1). Klick auf eine Zeile springt mit der
   Abspielposition an den Szenenstart.

## Transient oder Bass-Koerper

Umschalter **Transient** / **Bass-Koerper** mit einstellbarem Versatz, Vorgabe **+54 ms**. Das ist
der in PR #26 gemessene konstante Versatz zwischen den breitbandigen Transienten (Slicer) und dem
tieffrequenten Kick Koerper am echten Drum Stem (51 bis 55 ms, ohne Drift). Im Modus Bass-Koerper
werden **angezeigte** Beat, Downbeat und Schnitt Marker, Klicks und Sprungziele um den Versatz
verschoben (begrenzt auf 0 bis Dauer, Versatz begrenzt auf plus minus 250 ms). Das
Analyseergebnis selbst wird nicht veraendert; die Szenenliste zeigt weiter die Analysezeiten,
Frames und Rest beziehen sich auf die Analyse.

## Grenzen (Hardening)

* Dateigroesse: vor `arrayBuffer()` wird `file.size` gegen **256 MB** (`MAX_STEM_FILE_BYTES`) geprueft. Groessere Dateien werden nicht gelesen, Status "error", Meldung "Datei ist zu gross (maximal 256 MB)."
* Dauer: nach dem Dekodieren, fuer **jeden** Stem (nicht nur Drums), darf `buffer.duration` nicht groesser sein als `MAX_DURATION_SEC` (1200 s, dieselbe Konstante wie der Slicer). Der Buffer wird verworfen, Status "error", Meldung "Audio ist zu lang (maximal 1200 s)."
* Anzahl: hoechstens **8 Stems** (`MAX_STEMS`). Weitere Dateien werden nicht dekodiert; Status "error" und Meldung "Maximal 8 Stems. Diese Datei wurde nicht geladen."
* Dekodieren laeuft **nacheinander**, nicht parallel, damit mehrere grosse Dateien nicht gleichzeitig RAM fuellen.
* `stop()` trennt den Mix `GainNode` (`mixGain.disconnect()`), damit Play/Stop keinen Node Leak erzeugt.

## Rechnen im Hintergrund (Web Worker)

Die Analyse laeuft in einem **Module Web Worker** (`analysis.worker.ts`, von Vite als eigener Chunk gebaut,
`new Worker(new URL("./analysis.worker.ts", import.meta.url), { type: "module" })`). Das Dekodieren
bleibt im Hauptthread (`decodeAudioData` braucht einen AudioContext). Danach werden die Kanaldaten
**einmal** im Hauptthread kopiert (ein AudioBuffer kann nicht abgetrennt werden) und diese Kopie als
Transferable an den Worker uebergeben, ohne zweite Kopie. Der Worker mischt auf Mono und ruft
unveraendert `runLabPipeline` bzw. `analyzeStemBuffer` auf, Ergebnis byte gleich wie im Hauptthread.

* Protokoll (`analysisProtocol.ts`): eine `analyze` Anfrage (Lauf Id, Profil, Samplerate, Kanaele), genau
  eine `result` oder `error` Antwort mit derselben Lauf Id. Die Behandlung ist eine reine Funktion
  (`handleAnalysisRequest`), ohne echten Worker testbar. Fehlerhafte Anfragen und Antworten werden
  abgelehnt (fail closed).
* Abgeloeste Laeufe (`analysisClient.ts`): ein neuer Lauf, Profilwechsel waehrend der Analyse, ein
  Wechsel des Drums Stems, "Abbrechen" oder Schliessen terminieren den Worker. Das stoppt die laufende
  Rechnung wirklich. Der alte Lauf wird mit CANCELLED abgelehnt, spaete Antworten werden verworfen
  (Lauf Id plus abgehaengte Handler). Ein abgeloestes Ergebnis wird weder angezeigt noch gecacht.
* Fehler: Worker Absturz oder `onerror` (z. B. zu wenig Speicher), Nachrichtenfehler, ungueltige Antwort,
  Analysefehler und fehlender Worker ergeben einen typisierten deutschen Fehler in der Oberflaeche,
  kein Teilergebnis, und der Worker wird beendet. Der naechste Lauf bekommt einen frischen Worker.
* **Kein stiller Rueckfall:** gibt es keinen `Worker`, zeigt das Labor "Hintergrundanalyse nicht
  verfuegbar ... Es wird bewusst nicht im Hauptthread gerechnet." Die Analyse laeuft in der App nie im Hauptthread.
* Beim Schliessen oder Unmount des Labors wird der Worker terminiert.
* Die synchrone `runLabPipeline` bleibt nur fuer Tests und die Echtdaten Pruefung (und als Funktion im Worker).

Messung (Box, Node `worker_threads` mit dem gebauten Worker Chunk, echter Drum Stem 387 s): der
Hauptthread war waehrend der Analyse hoechstens etwa 110 ms blockiert (Timer Verzug, Kopie der Kanaele
und Nachrichtenuebergabe), im Hauptthread dagegen 6608 ms am Stueck. Das ist kein Browser Wert; die
Messung im echten Browser bzw. der EXE ist ein Human Test.

## Grenzen vor dem Dekodieren (Security Resthinweise R1 bis R3)

- R1, WAV: Die Dauer wird aus dem Header gelesen, bevor irgendetwas dekodiert wird. Die erste MiB der Datei wird als Kopf gelesen, `readWavHeader` (additiver Export in `stemBeatSlicer.ts`, `parseWav` bleibt unveraendert) prueft Format, Bit Tiefe, Kanaele, Rate und Frame Groesse wie `parseWav`. Die Chunks werden reihenfolgeunabhaengig gelesen (`fmt` darf nach `data` stehen), die Schleife bleibt begrenzt, fehlendes `fmt` im Prefix lehnt ab (fail closed). Ist die Dauer groesser als 1200 s, wird die Datei abgelehnt, ohne dass Samples gelesen oder dekodiert werden. Streaming WAVs mit Groesse 0xFFFFFFFF werden ueber die echte Dateigroesse begrenzt. Ein kaputter Header lehnt den Stem ab (fail closed).
- R1, komprimiert (MP3, OGG, M4A und alles ohne RIFF/WAVE Kennung): eigene Obergrenze von 48 MB pro Datei. WAV bleibt bis 256 MB erlaubt. Erkannt wird am Inhalt, nicht am Dateinamen.
- R2: Summe aller fertigen Stems `length * Kanaele * 4` darf 1,5 GB nicht ueberschreiten. Fuer WAV wird vor dem Dekodieren geschaetzt (48 kHz), nach dem Dekodieren zaehlt der echte Puffer. Der Stem, der das Budget sprengen wuerde, wird mit deutscher Meldung abgelehnt und sein Puffer verworfen, bereits geladene Stems bleiben. Entfernen eines Stems gibt Budget frei. Die Kanal-Kopie der Drums an den Worker zaehlt mit: sie wird vor dem Kopieren reserviert und nach Transfer, Ende oder Abbruch wieder freigegeben. Ein neuer Decode sieht die Reservierung in `remainingDecodedBytes`.
- R3: Stems, die vor dem Dekodieren aus der Liste entfernt wurden, werden nicht mehr dekodiert. Wird ein Stem waehrend des Dekodierens entfernt, wird der Puffer sofort verworfen. Die Quelle der Wahrheit ist `stemsRef`, das synchron ueber `commitStems` aktualisiert wird.
- N3: `parseAnalyzeRequest` verlangt `sampleRate <= MAX_SAMPLE_RATE` (384000) und eine Kanal-Laenge von mindestens 1.
- Bekannt, nicht geaendert: Escape schliesst das Labor auch aus Eingabefeldern darin (es gibt dort keine inneren Dialoge).

### Restrisiko bei komprimierten Dateien (N1, bewusst nicht mit Parsern geschlossen)

Es gibt keine Container Parser fuer Xing, VBRI, Ogg Granule oder MP4 `mvhd`. Die 48 MB Grenze begrenzt die Dateigroesse, nicht die dekodierte Groesse. Ein knapp 48 MB grosses MP3, Opus oder aehnliches mit sehr niedriger Bitrate (etwa 6 bis 8 kbps) kann theoretisch sehr lange und damit viele Gigabyte transient dekodieren, bevor die Pruefung am echten Puffer greift. Das kann im Renderer knapp werden (Selbst-DoS mit einer selbst gewaehlten Datei). Nach dem Dekodieren gilt weiter das 1,5 GB Budget und die 1200 s Grenze, der Stem wird dann typisiert verworfen. WAV ist ueber den Header vor dem Dekodieren geschuetzt. Dieses Restrisiko bleibt dokumentiert, ohne zusaetzliche Parser.

## Ladefehler (Error Boundary)

Schlaegt das Laden des Labor Chunks oder des Worker Chunks fehl (Netz, Cache, Update), oder wirft das Labor beim Rendern, faengt `LabErrorBoundary` (`LabErrorBoundary.tsx`, klein und statisch importiert) den Fehler ab. Die App stuerzt nicht ab. Die UI zeigt nur feste deutsche Texte, nie Fehlerdetails: bei einem Ladefehler "Das Labor konnte nicht geladen werden. Bitte Verbindung pruefen und das Labor erneut oeffnen.", bei einem Renderfehler "Das Labor konnte nicht angezeigt werden. Sie koennen es erneut versuchen oder schliessen." Es gibt "Erneut versuchen" (erzeugt die lazy Komponente neu und setzt die Boundary zurueck, das Labor bleibt offen) und "Schliessen". Die Stile sind inline, weil das Labor CSS im Labor Chunk liegt. `React.lazy` merkt sich einen fehlgeschlagenen Import dauerhaft, darum wird die lazy Komponente bei Retry und beim Schliessen neu erzeugt. Test: `tests/ui/beat-slicer-lab-boundary.test.tsx`.

## Dateien

| Datei | Inhalt |
| --- | --- |
| `src/ui/beat-slicer-lab/labModel.ts` | reine Logik: Rollen, Pruefung, Profile, Pipeline, Cache, Marker Verschiebung, Szenenliste, Klick Planung, Klick Synthese, Wellenform, Ansicht |
| `src/ui/beat-slicer-lab/labAudio.ts` | Web Audio: Dekodieren im Webview, Abspieler mit Klicks |
| `src/ui/beat-slicer-lab/analysisProtocol.ts` | Worker Protokoll, reine Behandlungsfunktion, typisierte Fehler |
| `src/ui/beat-slicer-lab/analysis.worker.ts` | Module Worker Einstieg |
| `src/ui/beat-slicer-lab/analysisClient.ts` | Hauptthread Client: Lauf Id, Abloesen, Terminieren, kein Rueckfall |
| `src/ui/beat-slicer-lab/BeatSlicerLab.tsx` | Overlay Komponente |
| `src/ui/beat-slicer-lab/LabErrorBoundary.tsx` | Error Boundary um den lazy Import, Retry, getrennte Texte |
| `src/ui/beat-slicer-lab/beat-slicer-lab.css` | Stile, alle Klassen mit Praefix `beat-lab-` |
| `src/ui/toolbar/Toolbar.tsx` | optionaler Prop `onOpenBeatLab`, Knopf nur wenn gesetzt |
| `src/app/App.tsx` | Zustand offen/zu, Knopf verdrahtet, Editor Tasten aus solange offen, Overlay gerendert |

## Echte Daten (Pipeline der Seite, ohne UI)

`runLabPipeline` aus `labModel.ts` auf dem echten Drum Stem (`stem-drums-from-martin-2026-11-28.mp3`,
SHA256 108c3dc7...1024, per ffmpeg nach 48 kHz f32 WAV gewandelt, nur in /tmp, nicht im Repo):
Rolle aus Dateiname Drums, Pruefung OK, BPM 145.0756, BPM Konfidenz 0.308, 936 Beats, 234 Downbeats,
Takt 1 bei 0.543 s (Bass-Koerper 0.597 s). Wan 2.1: 101 Szenen, Hash 118c996f...c585. LTX-Video:
107 Szenen, Hash 25bfbc0e...05ca6. Beide Hashes sind identisch mit Phase 1 (PR #26). Das
Ergebnis ist nach dem Bau der Anzeige Marker byte gleich (nicht veraendert).

## Tests

`tests/ui/beat-slicer-lab-model.test.ts` (reine Logik) und `tests/ui/beat-slicer-lab.test.tsx`
(jsdom Komponente mit injiziertem Decoder und AudioContext, plus Einstieg ueber die App Toolbar).
Synthetische Signale aus `tests/ui/beat-slicer-lab-signal.ts`, keine Audio Dateien.

## Offen

Human UI Test durch M.G.M. im EXE Build (Import der echten Stems, Hoeren der Klicks, Lesbarkeit
der Marker, Verhalten waehrend der Analyse). Das MP3 Dekodieren im Webview kann sich minimal von
ffmpeg unterscheiden; die Hash Gleichheit oben gilt fuer das ffmpeg WAV.
Der Projekt BPM Wert 144 bleibt wie in PR #26 dokumentiert (Audio misst im Mittel etwa 145.1).

## Fertiger Song ohne Stems (Standardweg)

Ein fertiger Song als MP3 oder WAV reicht. Stems sind nur ein optionales Extra fuer mehr Genauigkeit.

- **Quelle**: Drums Stem, wenn genau einer geladen ist (bevorzugt, genauerer Raster), sonst der Song.
  Ein Drums Stem, der noch dekodiert oder fehlgeschlagen ist, sperrt die Analyse (kein stilles
  Ausweichen auf den Song). Die Quelle steht in den Werten ("Quelle: ...").
- **Dekodieren** bleibt im Hauptthread (`decodeAudioData`), die Slicer Analyse im Worker. Grenzen
  unveraendert: komprimiert hoechstens 48 MB, WAV hoechstens 256 MB, hoechstens 20 Minuten, 1,5 GB
  fuer alle dekodierten Dateien. Ein MP3 mit 6:27 Laenge (rund 9 MB) liegt weit darunter.
- **Nach der Analyse** laufen im Hauptthread `detectSections` und `adaptScenesToFrameEngine`
  (24 fps). Angezeigt werden Abschnitte (Label, Start, Ende, Takte, Konfidenz), Warnungen und die
  Szenenzahl des Frame Engine Plans. Es wird nur das Audio der Quelle uebergeben (rund 0,5 s fuer
  6:27). Weitere Stems fliessen wegen der Onset Analyse (mehrere Sekunden je Stem) noch nicht in die
  Abschnitte ein, sie bleiben Wiedergabe Zusatz. Die Ableitung laeuft nur, wenn das angezeigte
  Ergebnis zur aktuellen Quelle gehoert (gleiche Stem Id). Bei einem Quellwechsel per Rolle oder
  Import wird das Ergebnis in demselben Schritt verworfen, es gibt keine Zwischenberechnung auf
  dem neuen Puffer.
- Fuenf Labels (intro, buildup, breakdown, drop, outro) plus unknown, unveraendert. Der Planner
  (PR #30) bleibt aus (Flag) und ist nicht eingebunden.
- **Echter Test lokal**: `SBS_MIX_WAV` auf eine WAV des Songs setzen (Standard
  `/tmp/sbs/full-mix.wav`), z. B. mit `ffmpeg -i song.mp3 -ac 2 -ar 48000 /tmp/sbs/full-mix.wav`.
  `tests/ai-video/full-mix-pipeline.test.ts` ueberspringt sich sauber ohne Datei. Optional vergleicht
  er mit `SBS_DRUMS_WAV`. Audio wird nie eingecheckt.

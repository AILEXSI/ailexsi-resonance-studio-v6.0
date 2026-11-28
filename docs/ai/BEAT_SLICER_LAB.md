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

1. **Stems importieren**: Browser `<input type=file>` (mehrere Dateien). Dekodiert wird im Webview
   mit `OfflineAudioContext(2, 1, 48000).decodeAudioData`, also immer auf 48 kHz, unabhaengig von der
   Ausgabegeraet Rate. Keine Tauri oder Rust Befehle, keine Clip Verwaltung, keine Dateien auf Disk.
2. **Rolle**: pro Stem Drums, Bass, Gesang, Musik oder Sonstiges. Vorschlag aus dem Dateinamen
   (drum, kick, perc, schlagzeug, beat ergibt Drums). Genau ein Stem muss Drums sein, sonst ist
   **Analysieren** gesperrt und die Seite meldet "Drums Stem fehlt" bzw. "Mehrere Stems sind als
   Drums markiert".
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

## Rechnen im Hintergrund

Im Repo gibt es kein Web Worker Muster (`new Worker` kommt in `src` nicht vor). Deshalb laeuft die
Analyse **asynchron auf dem Hauptthread**: die Seite zeigt zuerst "Analyse laeuft ...", gibt mit
`setTimeout(0)` einen Frame frei und rechnet dann am Stueck. Auf der Box dauert der echte Drum Stem
(387 s, 48 kHz) etwa 6,2 s pro Profil; in dieser Zeit reagiert die Oberflaeche nicht. Ein Worker
waere ein neues Muster und braucht eine eigene Freigabe.

## Dateien

| Datei | Inhalt |
| --- | --- |
| `src/ui/beat-slicer-lab/labModel.ts` | reine Logik: Rollen, Pruefung, Profile, Pipeline, Cache, Marker Verschiebung, Szenenliste, Klick Planung, Klick Synthese, Wellenform, Ansicht |
| `src/ui/beat-slicer-lab/labAudio.ts` | Web Audio: Dekodieren im Webview, Abspieler mit Klicks |
| `src/ui/beat-slicer-lab/BeatSlicerLab.tsx` | Overlay Komponente |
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

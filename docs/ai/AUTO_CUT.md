# Auto-Cut Planner (PR-A: Schnittplan aus Beat-Raster und Abschnitten)

Modul `src/ai-video/autoCutPlanner.ts`, Tests `tests/ai-video/auto-cut-planner.test.ts`. Gestapelt auf
`feat/resonance-stem-beat-fullmix` (#31). Reine, deterministische Funktion: sie liest nur Beats, Abschnitte
und Szenen-Energie und gibt einen lueckenlosen Schnittplan als einfache Daten zurueck. Sie fasst weder
Session noch Projekt, Datei, Netzwerk, Encoder, Frame Engine, `decoder.ts` noch den Exportpfad an. Das
Anwenden auf die Timeline (ein Undo-Schritt) und der Song auf A1 folgen in PR-B und PR-C.

## API

`planAutoCut(input, options?)` gibt `{ ok: true, plan }` oder `{ ok: false, error: { code, message } }` zurueck.
Es wirft nie. Fehlercodes: `INVALID_INPUT`, `INVALID_OPTIONS`, `INVALID_POOL`, `POOL_EMPTY`, `NO_BEATS`,
`NO_SECTIONS`, `TOO_SHORT`, `TOO_MANY_SHOTS` (mehr als 20 000 Schnitte). `autoCutInputFrom(slicerResult,
sections, pool?)` baut die Eingabe aus den bestehenden Ergebnissen. `autoCutPlanHash(plan)` liefert einen
Hash fuer Determinismus-Pruefungen (Lane a ist FNV-1a, Lane b eine eigene Mischung, nicht kryptografisch).
Grenzen: hoechstens 4096 Szenen, 64 Eintraege pro `sceneIdsByLabel` Override, Pool-Asset-ID hoechstens
256 Zeichen, Asset-Dauer hoechstens 24 h. `section.index` muss eindeutig und nicht negativ sein.

Pool-IDs duerfen keine Zeichen der Unicode Klassen Cc (Steuerzeichen), Cf (Format: Bidi Marken wie U+061C, Joiner,
Soft Hyphen U+00AD, U+2060 bis U+2064, U+206A bis U+206F, U+FFF9 bis U+FFFB, U+180E, Tag Zeichen), Zl und Zp (U+2028, U+2029)
und kein U+034F enthalten (sonst `INVALID_POOL`). Dieselbe Klasse filtert den Ollama Szenen Planer. Die 24 h Grenze gilt fuer
jeden Pool Eintrag, auch fuer Audio und fehlende Assets (Fehler statt stilles Ueberspringen).

Die Auswahl eines Pool Assets pro Schnitt kostet O(log Pool): ein persistenter Segmentbaum ueber der ID Reihenfolge liefert
das k-te passende Asset und den Rang des Vorgaengers, ohne pro Schnitt eine Liste zu bauen. Auswahl und Hashes sind
identisch zur Listen Version (19 900 Schnitte mit 10 000 Pool Assets: Millisekunden statt 1,5 bis 12 Sekunden).

## Regeln

- Jeder innere Schnitt liegt exakt auf einem Beat (vor der Frame-Rundung). Innere Abschnittsgrenzen werden
  zuerst auf den naechsten Beat gelegt. Nur 0 und das Songende sind keine Beats.
- Kein Schnitt kreuzt eine Abschnittsgrenze. Abschnitte unter der Mindestlaenge werden vom Nachbarn
  aufgenommen (Warnung `SECTION_ABSORBED`). Innere Grenzen rasten vorher auf den naechsten Beat ein
  (bei Gleichstand der fruehere). Dadurch kann ein Abschnitt unter 0,4 s auf bis zu einen halben Beat
  aufgeweitet werden, statt absorbiert zu werden. `SECTION_ABSORBED` greift nur, wenn Anfang und Ende
  auf denselben Beat fallen oder die eingerasteten Grenzen naeher als die Mindestlaenge liegen.
- Keine Luecken, keine Ueberlappung: Nachbarn teilen genau einen Grenzwert, jede Grenze wird einmal aus der
  absoluten Zeit gerundet. VIS Events ueberlappen nie (`visualizerEventAt` nimmt den ersten Treffer).
- Mindestlaenge eines Schnitts 0,4 s, geprueft auf den gerundeten Frames.
- Dichte pro Abschnitt: Intro ein Schnitt pro 4 Takte. Build-up erst 2 Takte, dann 1 Takt, in den letzten
  15 Prozent jeden Beat. Breakdown 2 Takte. Drop jeden Takt, und jeden Beat solange die Energie
  mindestens 0,75 ist. Outro bis zu 8 Takte. Unbekannt 2 Takte.
- Kick und Bass werden nicht vermischt: der Planer mischt keine Stems.
- Zufall nur ueber `seedFrom` und `rand01` (zustandslos, Seed 42). Kein `Math.random`, keine Uhr.
- Nur Szenen-IDs aus `core/visualz/scene-catalog.ts`. Unbekannte IDs sind `INVALID_OPTIONS`.

## Optionen (alle aenderbar, Standardwerte in `DEFAULT_AUTO_CUT_OPTIONS`)

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `sourceMode` | `auto` | `vis`: nur eingebaute VIS Szenen. `pool`: nur Medien aus dem Projekt (sonst `POOL_EMPTY`). `auto`: Medien auf V1, wenn brauchbare Video oder Bild Assets da sind, sonst VIS. |
| `rounding` | `nearest` | Frame-Rundung jeder Grenze: `nearest` oder `ceil`. Martins Entscheidung dazu ist offen, beide sind getestet. |
| `fps` | 30 | Frame-Raster der Schnitte. |
| `minShotSec` | 0,4 | Mindestlaenge eines Schnitts. |
| `dropBeatEnergyThreshold` | 0,75 | Ab dieser Energie schneidet der Drop jeden Beat. |
| `introBars`, `buildupStartBars`, `buildupMidBars`, `breakdownBars`, `outroBars`, `unknownBars` | 4, 2, 1, 2, 8, 2 | Takte pro Schnitt. |
| `buildupBeatFrom` | 0,85 | Ab diesem Fortschritt im Build-up wird jeden Beat geschnitten. |
| `seed` | 42 | Seed der Szenen und Asset Wahl. |
| `timelineOffsetMs` | 0 | Startzeit des Songs auf der Timeline (Beginn des A1 Clips). Verschiebt nur die ms Werte. |
| `sceneIdsByLabel` | siehe Code | Szenenlisten pro Abschnittsart. |

## Pool

Brauchbar sind `video` und `image` Assets, die nicht fehlen. Audio Assets (auch der Song) werden ignoriert,
fehlende Assets uebersprungen (Warnung `POOL_ASSET_MISSING`). Ein Video passt nur auf einen Schnitt, wenn es
mindestens so lang ist, sonst springt VIS als Fueller ein (Warnung `VIS_FILLER`). Bilder passen auf jede
Laenge. Das Startfenster im Video kommt aus dem Seed. Dasselbe Asset kommt nicht zweimal direkt hintereinander,
wenn es eine Wahl gibt. Die Reihenfolge der Pool Liste ist egal (Sortierung nach ID).

## Ausgabe

`plan.shots[]` mit Abschnitt, Spur (`V1` oder `VIS`), Rasterzeit in Sekunden, Frames, ms (mit Offset),
Energie und Quelle (`vis` mit `sceneId`, oder `video`/`image` mit `assetId`, `sourceInMs`, `sourceOutMs`).
Dazu `sections[]`, `stats` und `warnings`.

## Hinweis fuer PR-C

Der Song muss auf A1 liegen, damit VIS den echten Analyser Vektor nutzt und nie den 120 BPM Metronom
Fallback (`core/visualizer.ts`). Der Planer legt nichts auf die Timeline.

## Echtlauf

Mit `SBS_MIX_WAV` (Full Mix als WAV, ausserhalb des Repos, zum Beispiel
`ffmpeg -i song.mp3 -ac 2 -ar 48000 /tmp/autocut-wav/mix.wav`) laeuft ein zusaetzlicher Test und gibt die
Schnittzahl pro Abschnitt aus. Ohne die Datei wird er uebersprungen. Es liegt keine Audiodatei im Repo.

### Frame genau fuer den Export

Der Export rendert Frame `i` bei `(i / fps) * 1000` ms und ein Clip gehoert zu allen Frames mit `Zeit >= startMs`. Die Plan Zeit eines
Frames ist deshalb `floor((frame / fps) * 1000)` (`frameToMs`, derselbe Gleitkomma Ausdruck wie im Export). Frame `k` ist dann
immer der erste Frame an oder nach seinem Schnitt. Vorher rundete `Math.round` auf ganze ms, und ein Teil der Schnitte (beim
Echtsong 169 von 480) begann einen Frame zu spaet. Ein Test beweist das fuer jeden Frame bis 24 h bei 24, 25, 30 und 60 fps
(und fuer weitere Raten bis 240 fps eine Stunde lang). Die Schnittstruktur (Anzahl der Schnitte) bleibt gleich, denn die
Mindestlaenge pro Schnitt wird weiter mit gerundeten ms entschieden. Ein Schnitt kann dadurch 1 ms unter `minShotSec` liegen.
Mit `timelineOffsetMs` gilt die Genauigkeit, wenn der Offset selbst auf einem Frame liegt. Die Plan Hashes haben sich damit
absichtlich geaendert (Echtsong, 481 Schnitte): nearest `9d4f4b316f54375c` zu `6246467f608f4596`, ceil `9fac40487413ea4f`
zu `8c7218e6cf6895af`.

Ein Sonderfall: Bei 30 fps liegt der Export Zeitpunkt von Frame 3891 (und 7812) bei `129699.99999999999` ms statt 129700, weil
`(i / fps) * 1000` in Gleitkomma knapp unter der ganzen Zahl landet. Mit gerundeten ms (129700) beginnt der Schnitt dort einen Frame
zu spaet, mit `floor` (129699) nicht. Der Beweis Test deckt 24, 25, 30, 50 und 60 fps fuer jeden Frame bis 24 h ab.

## PR-B: Anwenden auf die Timeline (`applyAutoCut`)

Modul `src/ai-video/autoCutApply.ts` (reine Projekt Umformung, `autoCutProject`) und `applyAutoCut(session, plan, options)`
in `src/app/session.ts`. Genau ein `withHistory` Aufruf, also ein Undo Schritt. Tests `tests/ai-video/auto-cut-apply.test.ts`.
Gestapelt auf PR #32. Keine Schema Aenderung (`schemaVersion` bleibt 5): VIS Events und Clips sind bestehende Felder. Einzige
Aenderung ausserhalb: `sanitizeVisualizerEvent` in `core/project.ts` ist jetzt exportiert (gleiche Regeln wie beim Laden).

### Was geschrieben wird

- VIS Schnitte werden `visualizer.events` (sortiert, ohne Ueberlappung). VIS wird dabei eingeschaltet und nicht stumm.
  Ein altes VIS Fenster oder der Standard Fallback ohne Events fallen ausserhalb des Bereichs weg, sobald Events existieren.
- Medien Schnitte werden Clips auf V1 mit eigenem `sourceInMs`/`sourceOutMs`, Rate 1, harte Schnitte, keine Transitions.
  A Spuren, Transitions, Marker, Playhead und IN/OUT bleiben unberuehrt. Der Song kommt in PR-C auf A1.
- Videos mit eigenem Ton haetten keinen verknuepften A Clip und wuerden neben dem Song mitspielen. Darum wird V1 stumm
  geschaltet (`silenceMediaAudio`, Standard an): das Bild bleibt, nur der Ton der Clips fehlt. Nur wenn wirklich ein Video
  mit Ton gesetzt wird und V1 nicht schon stumm ist. Mit `silenceMediaAudio: false` bleibt V1 wie sie ist.
- IDs sind deterministisch: `ac_ve_<tag>_<i>` und `ac_clip_<tag>_<i>`, `<tag>` ist ein Hash der Schnitte. So sind erzeugte
  Objekte erkennbar (`isAutoCutId`). Ein ID Konflikt bricht ab.
- `updatedAt` bleibt, ausser der Aufrufer gibt `stamp` (ISO Zeit) mit. Im Modul gibt es keine Uhr und keinen Zufall.

### Plan Pruefung und Fehler

Der Plan wird vor dem Schreiben neu geprueft (Version, Index, ganze ms, lueckenlos, Spur passt zur Quelle, Szenen ID im
Katalog, Asset da, nicht fehlend, richtige Art, Fenster im Asset). Bei jedem Fehler bleibt das Projekt gleich, es gibt keinen
History Eintrag, nur `session.error` mit `CODE: Text`. Codes: `AUTOCUT_INVALID_PLAN`, `AUTOCUT_INVALID_OPTIONS`,
`AUTOCUT_ASSET_MISSING`, `AUTOCUT_NO_V1`, `AUTOCUT_TARGET_NOT_EMPTY`, `AUTOCUT_TARGET_LOCKED`, `AUTOCUT_TARGET_LINKED`,
`AUTOCUT_ID_COLLISION`.

### Vorhandener Inhalt im Zielbereich

Zielbereich ist von Beginn des ersten bis Ende des letzten Schnitts. Standard: Abbruch mit `AUTOCUT_TARGET_NOT_EMPTY`, wenn dort
V1 Clips (bei Medien Schnitten) oder VIS Events und VIS Cues (bei VIS Schnitten) liegen. Mit `replaceExisting: true` wird nur
dieser Bereich geleert, im selben Undo Schritt: Clips und Events, die herausragen, werden gekuerzt, ein Clip oder Event ueber
den ganzen Bereich wird geteilt (rechter Teil bekommt die ID `<id>~r`), Cues im Bereich entfallen, Transitions entfernter Clips
entfallen. Gesperrte V1 Clips (`AUTOCUT_TARGET_LOCKED`) und V1 Clips mit verknuepftem A Clip (`AUTOCUT_TARGET_LINKED`) werden
abgelehnt, damit nie eine A Spur angefasst wird.

### Export

Die Export Planung (`jobFromProject`) deckt die ganze Songlaenge ab. Die Tests pruefen an jedem Schnittpunkt (und 1 ms davor
und danach) die Bildquelle und dass kein Frame schwarz ist. Der Export Pfad selbst ist unveraendert.

### Pruefung gegen Zeitbereich und Lade Sanitizer

- Kein Schnitt darf vor 0 oder nach 24 h + 1200 s liegen (Start, Ende, Quellfenster). Sonst `AUTOCUT_INVALID_PLAN`, nichts wird geschrieben.
- Jeder neue V1 Clip geht durch `sanitizeClip` aus `core/project.ts` (exportiert, gleiche Regeln wie beim Laden). Ist das Ergebnis
  nicht identisch mit dem gebauten Clip, bricht Apply mit `AUTOCUT_CLIP_NOT_SANITARY` ab.
- Asset IDs aus dem Plan stehen in Fehlermeldungen nur auf 64 Zeichen gekuerzt, Steuer und Bidi Zeichen werden zu `?`.
- `stamp` muss ISO 8601 sein (`2026-11-28T10:00:00Z`, hoechstens 40 Zeichen) und wird mit `Date.parse` geprueft.

### Song Pruefung (`options.song`)

`applyAutoCut(session, plan, { song: { assetId, durationMs } })`. Mit `song` verweigert Apply einen veralteten Plan mit
`AUTOCUT_SONG_MISMATCH`, wenn das Asset im Projekt fehlt (oder `missing` oder nicht Audio ist), seine Dauer um mehr als einen Frame
von `song.durationMs` abweicht, oder das Plan Ende (gemessen ab dem Start des ersten Schnitts) mehr als einen Frame ueber dem
Songende liegt. Ein Frame ist hier das Laengere von 1000/30 ms und einem Frame der Plan fps (`plan.options.fps`, 24 fps `ceil`
laeuft bis zu 41,7 ms ueber das Songende). Der Plan Start ist `shots[0].startMs` und muss zu `options.timelineOffsetMs` passen,
sonst `AUTOCUT_INVALID_PLAN` (ein erfundener Offset kann die Pruefung nicht umgehen). Ungueltige `options.fps` mit `song` ist
ebenfalls `AUTOCUT_INVALID_PLAN`. Der echte Song laeuft um 7 ms ueber, das bleibt erlaubt. Ohne `song` laeuft Apply wie bisher
und meldet die Warnung `AUTOCUT_SONG_NOT_VERIFIED` (Count 1, damit sie im Status Text erscheint). PR-C reicht den Song durch.

`applyAutoCutDetailed(session, plan, options)` in `app/session.ts` liefert zusaetzlich `{ session, summary, error }` mit der
Summary samt `warnings` (`applyAutoCut` gibt weiter nur die Session zurueck). Die UI zeigt die Warnungen aus der Summary.

### Warnungen (`summary.warnings`, nie eine Ablehnung)

Jede Warnung hat `code`, `count` (Anzahl Clips) und `message`. Die Session zeigt Warnungen mit Anzahl im Status Text.

| Code | Wann |
| --- | --- |
| `AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS` | V1 wird stumm geschaltet und es gibt hoerbare Video Clips mit Ton auf V1 ausserhalb des Bereichs. Gezaehlt werden eigene Clips einzeln (ein geteilter Clip zaehlt einmal, fruehere `ac_` Clips zaehlen nicht) |
| `AUTOCUT_VIS_COVERED_BY_V1` / `_V2` | VIS Schnitte liegen unter eigenen aktiven Clips auf V1 oder V2 (Video gewinnt gegen VIS im Bild) |
| `AUTOCUT_V1_UNDER_V2` | aktive V2 Clips liegen vor neuen V1 Medien Schnitten und verdecken sie |
| `AUTOCUT_SONG_NOT_VERIFIED` | `song` wurde nicht uebergeben (Count 1) |

**Nebenwirkung des Standard Mute:** der Mute gilt fuer die ganze Spur V1, nicht nur fuer den Auto-Cut Bereich. Ein eigener V1 Clip
mit Ton ausserhalb des Bereichs wird im Export stumm. Der Standard bleibt (Entscheidung offen), `silenceMediaAudio: false`
schaltet den Mute ab, und die Warnung nennt die Zahl der betroffenen Clips.

### Transitions an gekuerzten Randclips

Ein gekuerzter Clip behaelt seine ID, also auch seine Transitions. Eine Transition bleibt nur, wenn ihr Fenster nach dem Kuerzen noch
komplett in der Ueberlappung ihrer beiden Clips liegt. Sonst wuerde der Export einen Clip blenden, der an dieser Stelle nicht mehr
im Bild ist. Solche Transitions entfallen im selben Undo Schritt (`summary.transitionsRemoved`, zusammen mit denen entfernter Clips).

### Geteilte IDs (`~r`)

Teilt ein erneutes `replaceExisting` einen schon geteilten Clip, entsteht `X~r~r`, danach `X~r~r~r`. Das bleibt so: die IDs sind
eindeutig, deterministisch und kollisionsgeprueft, und eine andere Schreibweise haette bereits QA geprueftes Verhalten geaendert.

## PR-C: Bedienung im Labor (Song auf A1 und Auto-Cut Knopf)

Im Beat Slicer Labor gibt es unter den Abschnitten den Knopf **Auto-Cut**. Er ist nur aktiv, wenn die Analyse gelungen ist, Abschnitte vorhanden sind und eine Song Datei geladen ist.

Ablauf (`applySongAndAutoCut` in `src/app/autoCutSong.ts`), alles in **einem** Rueckgaengig Schritt:

1. Song Datei lesen. Es gilt immer der fertige Song (Rolle Song/Mix). Ist nur ein Drums Stem geladen, wird dieser genommen und das Ergebnis warnt.
2. Der Song kommt als Audio Medium ins Projekt (vorhandener Import und Blob Speicher) und liegt auf **A1 bei 0**. Doppelte Importe werden erkannt (Name, Groesse, Dauer): derselbe Song wird nur einmal importiert.
3. Ist A1 im Songbereich belegt, bricht der Auto-Cut mit einer deutschen Fehlermeldung ab. Mit **Vorhandenes ersetzen** werden fremde A1 Clips entfernt (gesperrte oder verknuepfte Clips bleiben ein Fehler).
4. Plan mit den Standardwerten (Quelle auto, Rundung `nearest` ist die Voreinstellung, `ceil` ist im Labor waehlbar und Martins Entscheidung dazu ist offen, Drop Schwelle 0,75) aus dem Medienpool des Projekts, danach `applyAutoCut`. Fehler werden vor dem Import geprueft: bei einem Fehler wird nichts importiert und nichts veraendert.
5. Die Laenge der Song Datei muss zur Analyse passen (Toleranz 1 s), sonst Fehler.

Optionen: **Rundung** (Naechster Frame oder Aufrunden) und **Vorhandenes ersetzen**. Ein zweiter Klick ohne Haken scheitert geschlossen, weil der Schnittbereich nicht mehr leer ist.

Warum der Song auf A1 liegen muss: Vorschau und Export bilden das VIS Signal aus dem gemischten Audio der Projektspuren. Ohne Audio Clip laeuft der synthetische 120 BPM Fallback. Mit dem Song auf A1 liest VIS den echten Analyser Vektor (Test `auto-cut-vis-analyser.test.ts`).

Die Planung dauert beim echten Song etwa 1 ms und laeuft deshalb im Hauptthread (kein Worker noetig).

### Song Pruefung, A1 und Aufraeumen im Labor (PR-C Nachbesserung)

- `applyAutoCut` bekommt `song: { assetId, durationMs }` des Songs auf A1, im Probelauf (vor dem Import) und beim echten Anwenden.
  Passt der Plan nicht zur Song Datei (anderes Ende um mehr als einen Frame, Song fehlt), kommt `AUTOCUT_SONG_MISMATCH` mit deutschem Text,
  vor jedem Import.
- Warnungen aus der Apply Summary erscheinen im Labor als deutsche Zeilen unter dem Ergebnis: V1 stumm geschaltet (mit Zahl der betroffenen
  eigenen Clips), Clips ueber VIS Schnitten (V1 oder V2), Clips auf V2 vor neuen V1 Schnitten.
- A1: Mit `Vorhandenes ersetzen` werden fremde A1 Clips im Songbereich wie auf V1 behandelt: Clips ganz im Bereich entfallen, Clips, die
  herausragen, werden gekuerzt und behalten ihre ID (ein Clip ueber den ganzen Bereich wird geteilt, rechter Teil `<id>~r`). Alles im selben
  Rueckgaengig Schritt. Ohne den Haken bricht der Lauf mit `AUTOCUT_A1_BELEGT` ab, auch wenn der Song schon auf A1 liegt. Gesperrte oder
  verknuepfte Clips bleiben `AUTOCUT_A1_GESPERRT` und `AUTOCUT_A1_VERKNUEPFT`.
- Speicherfehler (zum Beispiel Quota) beim Ablegen des Songs: `AUTOCUT_SPEICHER_FEHLER` mit festem deutschem Text, ohne die rohe Meldung. Die
  Object URL wird freigegeben, das Projekt bleibt unveraendert.
- Verwirft die App ein Ergebnis (Projekt wurde waehrend des Laufs geaendert), ruft sie `cleanup()` des Ergebnisses auf: der frisch abgelegte
  Song Blob wird geloescht und die Object URL freigegeben. Ein Ergebnis ohne Projektwechsel wird auf die aktuelle Session angewendet, damit
  Auswahl und andere Ansichtsdaten erhalten bleiben.
- `findExistingSong` laedt weiter die Blobs gleichnamiger Audio Assets, um die Groesse zu vergleichen: Assets tragen keine Groesse als
  Metadaten, der Blob Store hat keine reine Groessen Abfrage (offen).


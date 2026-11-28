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

# Stem Sections (Abschnittserkennung Intro, Build-up, Breakdown, Drop, Outro)

Stand: gestapelt auf PR #28 (`feat/resonance-stem-beat-adapter`, inkl. Merge von #27 @ `748ba26`). Modul `src/ai-video/stemSections.ts`,
Tests `tests/ai-video/stem-sections.test.ts`. Deterministisch, lokal, ohne ML, ohne Cloud, ohne
Persistenz. Reine Funktionen: Eingaben werden nie veraendert, Ergebnisse sind neue Objekte.

## API

1. `detectSections(result, { drums?, bass?, other?, vocals?, mix? }, options?)`: `result` ist ein
   StemBeatSlicer Ergebnis mit Status OK. Jeder Stem ist `{ samples: Float32Array (mono), sampleRate }`
   mit denselben Grenzen wie der Slicer (8000 bis 384000 Hz, hoechstens 1200 s) und hoechstens
   `maxLengthDiffSec` (Standard 1 s) Laengenunterschied zur Analyse. **Quelle ist `drums ?? mix`**:
   Ist ein Drums Stem da, treibt er die Erkennung (bevorzugt, genauer). Ohne Drums genuegt der
   fertige Song als `mix`. Dann steht `stemsUsed: ["mix"]`, die Warnung `MIX_ONLY` ersetzt
   `DRUMS_ONLY` bzw. `OTHERS_FROM_MIX_ONLY`, und die Tabelle ist identisch zu demselben Audio im
   Drums Slot. Bass, Other und Vocals bleiben in beiden Faellen optionale Zusatzstems. Ohne Drums und
   ohne Mix ist das Ergebnis `INVALID_INPUT`. Ein ungueltiger Drums Stem faellt nie still auf den Mix zurueck.
2. `applySectionsToScenes(result, sections)`: neue Szenen mit `sectionType` (Label) und `sectionIndex`,
   dazu `links` und `crossingCount`. Die Szene gehoert zu dem Abschnitt, in dem sie beginnt.
   `crossesBoundary` ist wahr, wenn sie nach dem Abschnittsende endet.

Status: `OK`, `INVALID_INPUT`, `RESULT_NOT_OK`, `NO_BARS` (weniger als 2 Downbeats), `TOO_SHORT`
(weniger als 2 * minSectionBars Takte). Mehr als `MAX_SECTION_BARS` (4096) Takte ergibt `INVALID_INPUT`.
Fehler kommen mit Text in `error`, nie als Exception. `Math.max`/`Math.min` ueber Spreads auf Arrays
werden nicht verwendet (Schleifen, kein RangeError).

## Ablauf

1. **Takte** aus `result.downbeats`: Takt k ist [Downbeat k, Downbeat k+1). Der letzte Takt endet nach
   einer Median Taktlaenge (nur wenn mehr als ein halber Takt Audio uebrig ist). Audio vor dem ersten
   Downbeat (Auftakt) gehoert zum ersten Abschnitt, Audio nach dem letzten Takt zum letzten.
   Beat Zeiten aus `result.beats` werden null sicher gelesen (`b?.time`), auf endliche Werte gefiltert, sortiert und dedupliziert (exakt oder naeher als 1e-9 s). Ein null Element wirft nicht.
2. **Merkmale pro Takt und Stem**: RMS, Tiefband RMS (One Pole Tiefpass 200 Hz), Hochband RMS (Signal minus
   One Pole Tiefpass 3 kHz), Onset Dichte (Onsets pro Beat; Drums aus `result.onsets`, andere Stems ueber
   `computeOnsetEnvelope` und `detectOnsets` des Slicers). Normiert pro Stem auf das 95. Perzentil der
   Takt Werte, begrenzt auf 0..1.
3. **Aktiv** ist ein Stem in einem Takt, wenn Takt RMS >= max(0,001 (minus 60 dBFS), 0,1 * p95 RMS des Stems
   (minus 20 dB)).
4. **Energie pro Takt**: Pegel des Full Mix, wenn vorhanden, sonst gewichtetes Mittel (Drums 1, Bass 1,
   Other 1, Vocals 0,5).
5. **Novelty**: Abstand der mittleren Merkmalsvektoren links und rechts einer Taktgrenze, gemittelt ueber
   Fenster von 4 und 8 Takten.
6. **Grenzen**: gierig nach Score = Novelty mal Phrasengewicht (1,0 auf 8 Takt Grenzen, 0,9 auf 4 Takt
   Grenzen, 0,6 sonst, gezaehlt ab dem ersten Downbeat). Mindestlaenge `minSectionBars` (Standard 8),
   Schwelle max(`minNovelty` 0,08, `relNovelty` 0,3 * staerkste Novelty). Gleichstand: kleinerer Takt gewinnt.
7. **Labels** aus transparenten Regel Scores 0..1 (erel = Abschnittsenergie / lautester Abschnitt):
   1. intro: nur erster Abschnitt. max((0,75 minus erel) / 0,35, duenne Drums (0,5 minus Dichte) / 0,4), 0 wenn er der lauteste ist.
      Ein einzelner Abschnitt ist immer der lauteste (erel 1). Ohne Kontrast zu einem spaeteren Abschnitt
      gibt es keine Evidenz fuer intro (Stille, konstantes Rauschen, konstanter Ton werden nicht intro 1,0).
   2. outro: nur letzter Abschnitt. max((0,8 minus erel) / 0,4, fallend: minus Steigung / 0,3).
      Ein kurzer Resttakt nach dem letzten Downbeat (kuerzer als 0,75 der Median Taktlaenge) zaehlt nicht
      als fallende Evidenz. Ohne Kontrast und ohne echte Abnahme im Koerper des Abschnitts gibt es kein outro.
   3. breakdown: mittlere Abschnitte. Drums leise ((0,45 minus Drums Pegel) / 0,3) mal andere Stems aktiv
      (Anteil aktiver Takte von Other/Vocals, sonst aktiver Mix). Nur Drums: mal 0,6, weil andere Stems unbekannt.
   4. drop: nicht der erste. (erel minus 0,6) / 0,3 mal Drums aktiv mal Bass aktiv (nur wenn Bass Stem da)
      mal (0,5 + 0,5 * Anstieg zum vorigen Abschnitt).
   5. buildup: nicht der letzte. steigende Energie oder Drum Dichte (Steigung / 0,3) mal (0,5 + 0,5 * naechster lauter).
   Bester Score gewinnt (Reihenfolge bei exaktem Gleichstand: intro, outro, breakdown, drop, buildup).
   Unter 0,35 (nicht einschliesslich) wird das Label `unknown` mit niedriger Konfidenz, statt etwas zu erzwingen.
   Genau 0,35 behaelt das Regel Label.
8. **Evidenz** je Abschnitt: erel, Steigungen, Drums Pegel und Aktivanteil, Bass und Others Aktivanteil
   (null wenn Stem fehlt), Nachbar Energien, alle Regel Scores und Klartext Regeln.

## Warnungen

`NO_BASS_STEM`, `DRUMS_ONLY`, `OTHERS_FROM_MIX_ONLY`, `SINGLE_SECTION`,
`DOWNBEAT_LOW_CONFIDENCE_PHRASE_GRID_UNCERTAIN` (Downbeat Konfidenz unter 0,1: das 4/8 Takt Raster kann
um Takte verschoben sein).

## Naechster Schritt (nicht gebaut)

Anzeige der Abschnitte auf der Beat-Slicer Testseite (Farbbaender ueber der Wellenform, Label und
Konfidenz in der Szenenliste). Die Testseite ist nicht verdrahtet.

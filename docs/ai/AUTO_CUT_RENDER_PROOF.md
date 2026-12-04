# Auto-Cut Render Proof (PR-D)

Beweis, dass die Kette Song rein, autonomer Schnitt, gerendertes Video raus mit dem echten Exportpfad funktioniert. Nichts im Exporter, Decoder, Encoder oder in der Frame Engine wird geaendert. Die Skripte sind ausdruecklich opt-in (`AUTOCUT_RENDER=1`) und nicht Teil von vitest.

* `scripts/autocut-render-proof.ts`: laeuft in headless Chrome. Song laden, Labor Analyse (Decode, Beat Raster, Abschnitte), `applySongAndAutoCut`, `jobFromProject`, echter `exportWithWebCodecs`. Nur der dokumentierte Testhaken `ExportHooks.audio` ersetzt AAC (headless Chrome hat keinen AAC Encoder).
* `scripts/autocut-render-proof-run.mjs`: bundelt mit esbuild (schon vorhanden), startet Server und Chrome, schreibt MP4, Plan und Ergebnis nach `ARTIFACT_DIR`.
* `scripts/autocut-render-verify.mjs`: misst mit ffprobe und ffmpeg (Laenge, Frames, schwarze Frames, Schnittpunkte gegen den Plan, VIS gegen Stille), mischt den echten Song per ffmpeg dazu und legt Standbilder und eine kleine Vorschau an.

Aufruf (Medien liegen ausserhalb des Repos in `MEDIA_DIR`, Standard `/workspace/artifacts/autocut-render/media`):

```
AUTOCUT_RENDER=1 AUDIO=mix.wav VARIANT=vis TAG=full-vis node scripts/autocut-render-proof-run.mjs
AUTOCUT_RENDER=1 TAG=full-vis AUDIO=mix.wav node scripts/autocut-render-verify.mjs
```

Varianten: `VARIANT=pool POOL=a.mp4,b.mp4,c.png POOL_META='{...}'` (synthetischer Medienpool, zur Laufzeit mit ffmpeg erzeugt), `EXPORT_AUDIO=silent.wav` (gleicher Plan, anderes Audio beim Export, Vergleich mit `COMPARE_TAG`), `SILENT_FROM`/`SILENT_TO` (Stille im Song). Es werden keine Audio oder Videodateien eingecheckt.

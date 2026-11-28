# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kansudo/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kansudo/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeezes 1280x720 RGBA screenshots into the smallest lossless PNG. A single-file Node program (`main.ts`, built-ins only) that decodes each input PNG, picks the smallest lossless layout (palette with a luminance-sorted palette, grey, grey+alpha, RGB or RGBA, with tRNS when the palette needs it), tries six filter strategies per image (per-row by entropy, per-row by signed-sum, and fixed none/sub/up/paeth), ranks them with a fast deflate, and writes the winner deflated at level 9. Deterministic, no network, about 10 seconds for a set of 8 on one CPU.

On the kit's practice set it scores 695,256, against the house baseline fixed-paeth 1.0.0 at 420,399.

## Run it

```sh
node main.ts
```

It reads every instance under `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).

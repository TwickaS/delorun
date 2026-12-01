# Maintained checks

The c04, c05 and p02 checks as updated on 2026-10-22, the first point where the originals broke: c04 and c05 no longer import the removed `src/network.ts`, and p02 loads `dsh-tool-executor-native` and calls the batch `ctx.tools.execute`. With these, the carried changes pass at 10-22 and at the end. They are reference copies for the note, kept as `.txt` so no gate or runner treats them as code.

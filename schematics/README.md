# Exact building plans

The bot reads WorldEdit **Sponge `.schem` v2/v3** through PrismarineJS. Put files here, then ask it to list schematics and inspect one at explicit coordinates. The schematic's minimum corner is the origin; embedded paste offsets are deliberately normalized to zero. Preview and build share one immutable `planId`; reuse it to resume. Plans expire when the process restarts.

`starter-cabin.schem` is an original 7×9×7 cabin shell with oak walls, a cobblestone floor, glass windows and a stepped spruce roof. Its source is `scripts/create-starter-schematic.js`. It has an open doorway and no lighting or furniture. It is not a complete mob-proof home. This sample uses only ordinary full blocks so survival placement does not need orientation control.

Example request: “Inspect starter-cabin.schem at X, Y, Z on this empty flat site. Gather the listed missing materials, then build that same plan.” Replace X/Y/Z with the intended minimum corner; Y is the floor level. The entire footprint needs supporting ground beneath it.

The bot refuses occupied air spaces, wrong blocks, unloaded cells, missing materials, unsupported orientations, falling blocks and entity/NBT data before starting. It never demolishes conflicts or substitutes materials. Directional/multipart designs can be inspected but need WorldEdit to paste faithfully; `.litematic` and legacy `.schematic` are not accepted directly. Export those to Sponge format first.

The damaged existing house cannot be reconstructed from a screenshot or bounding box. Use its original schematic or a world backup for restoration. Do not tell the bot to fill the scan bounds or mass-clear “debris.” Small confirmed patches still use individual coordinates.

Sources: [PrismarineJS schematic library](https://github.com/PrismarineJS/prismarine-schematic), [Sponge v3 specification](https://github.com/SpongePowered/Schematic-Specification/blob/master/versions/schematic-3.md), [WorldEdit clipboard documentation](https://worldedit.enginehub.org/en/latest/usage/clipboard/).

# Bloub module

Generic avatar layer over [bloub-react](https://github.com/ShunquanWang/bloub-react)
(MIT, © 2026 Shunquan Wang), itself a React port of
[bloub](https://github.com/jeremy-prt/bloub) (MIT, © 2026 Jérémy Perret).
The library is used through its public API only (`BloubBot`, catalogs, cycle
helpers); no library file is copied or modified. Its licence ships with the
package in `node_modules/bloub-react/LICENSE.md`.

- `types.ts` — `BloubConfig` (versioned, serialisable) and the activity vocabulary.
- `config.ts` — strict validation against the library catalogs, defaults.
- `presets.ts` — deterministic appearance from a 128-bit seed.
- `state-mapping.ts` — activity → `BloubBot` props (closed eyes, busy eyes).
- `morph.ts` — free Bloub geometry for the loader: catalog radii morphed sample by sample, the
  library's fitted eye positions (checked against bloub-react by tests/bloub-loader.test.tsx).
- `choreography.ts` — the loader's seeded travel and morph machines, pure apart from the RNG.
  Its stage is a rectangle that `setStage` can move at any time without resetting the Bloub
  (the auth shell widens it to the whole screen while a form waits).
- `src/components/bloub/` — avatar, editor preview, studio-style editor and `BloubLoader`.

Nothing here imports Ξ code: the host decides the activity and stores the
configuration. `bloub-react` is pinned to an exact version because the closed
eyes frame depends on the engine's blink schedule (checked by tests/bloub-avatar.test.tsx).

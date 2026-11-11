# Sky Atmosphere Cooked Assets

`cooked/` is the immutable Offline Asset Release V2 closure loaded by this example.
It contains the geometry products, query pages, material product, offline ground
texture product, scene directory, and instance data.

Do not edit files under `cooked/` by hand. Regenerate them from the repository
root with:

```powershell
npm run cook:sky --prefix examples
```

The source GLB is generated deterministically by `../cook-assets.mjs`. Native
intermediates and compiler caches remain under `.local/` and are not published.

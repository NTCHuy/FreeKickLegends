# Free Kick Legends

3D football free kick replication game built with **Vite + TypeScript + Three.js**, featuring authentic RK4 aerodynamics (drag crisis, Magnus curl, seam-tracked knuckleball), Verlet goal net physics, 18 famous player profiles, 22 iconic real-life free kick scenarios, FIFA-style player cards, broadcast scorebugs, and side-by-side 3D broadcast comparison.

## Download Android APK

Get the latest signed release APK built by GitHub Actions:

https://github.com/NTCHuy/FreeKickLegends/releases/latest

## Development & Verification

```bash
npm install
npm run dev          # Start local dev server
npm run build        # Type-check and build production bundle
npm run verify:all   # Run physics (42) + catalog (49) checks
npm run apk:build    # Build local debug APK
npm run apk:release  # Build local release APK
```

## GitHub Actions Release Signing

The workflow [`.github/workflows/build-apk.yml`](.github/workflows/build-apk.yml) automatically runs tests, builds `FreeKickLegends-release.apk`, and publishes it to GitHub Releases on pushes to `main`, `v*` tags, or manual dispatch.

By default, it generates a fresh release keystore per run. To keep a consistent signing key across upgrades (so Android installs updates in place without uninstalling), add these optional repository secrets:

- `ANDROID_KEYSTORE_BASE64`: Base64-encoded `.keystore` / `.jks` file
- `KEYSTORE_PASSWORD`: Keystore password
- `KEY_ALIAS`: Key alias inside the keystore
- `KEY_PASSWORD`: Private key password (defaults to `KEYSTORE_PASSWORD` if omitted)

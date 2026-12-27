#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_TYPE="${BUILD_TYPE:-debug}"
if [ "${1:-}" = "--release" ]; then
  BUILD_TYPE="release"
elif [ "${1:-}" = "--debug" ]; then
  BUILD_TYPE="debug"
fi

ANDROID_SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
BUILD_TOOLS_DIR="$(find "$ANDROID_SDK/build-tools" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort -V | tail -n 1 || true)"
if [ -f "$ANDROID_SDK/platforms/android-34/android.jar" ]; then
  PLATFORM_JAR="$ANDROID_SDK/platforms/android-34/android.jar"
else
  PLATFORM_JAR="$(find "$ANDROID_SDK/platforms" -mindepth 2 -maxdepth 2 -type f -name "android.jar" 2>/dev/null | sort -V | tail -n 1 || true)"
fi

# Discover JDK (supports JAVA_HOME, ~/Android/jdk-17, or system PATH)
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
  JDK_HOME="$(cd "$JAVA_HOME" && pwd)"
elif [ -x "$HOME/Android/jdk-17/bin/javac" ]; then
  JDK_HOME="$(cd "$HOME/Android/jdk-17" && pwd)"
elif command -v javac >/dev/null 2>&1; then
  JAVAC_PATH="$(command -v javac)"
  if command -v readlink >/dev/null 2>&1; then
    JAVAC_PATH="$(readlink -f "$JAVAC_PATH" 2>/dev/null || printf '%s' "$JAVAC_PATH")"
  fi
  JDK_HOME="$(cd "$(dirname "$JAVAC_PATH")/.." && pwd)"
else
  echo "ERROR: javac (JDK 17+) not found. Set JAVA_HOME or install JDK 17." >&2
  exit 1
fi
JDK_BIN="$JDK_HOME/bin"

if [ -z "$BUILD_TOOLS_DIR" ] || [ -z "$PLATFORM_JAR" ] || [ ! -f "$PLATFORM_JAR" ]; then
  echo "ERROR: Android SDK (platform android.jar & build-tools) not found under $ANDROID_SDK" >&2
  exit 1
fi

export JAVA_HOME="$JDK_HOME"
export PATH="$JDK_BIN:$PATH"

echo "[1/6] Building web bundle & syncing Android assets..."
cd "$ROOT_DIR"
npm run android:sync

WORK_DIR="$ROOT_DIR/android/build-cli"
rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR/res-flat" "$WORK_DIR/gen" "$WORK_DIR/obj" "$WORK_DIR/dex" "$ROOT_DIR/dist-apk"

echo "[2/6] Compiling Android resources with aapt2..."
"$BUILD_TOOLS_DIR/aapt2" compile \
  --dir "$ROOT_DIR/android/app/src/main/res" \
  -o "$WORK_DIR/res-flat/resources.zip"

echo "[3/6] Linking resources & manifest..."
"$BUILD_TOOLS_DIR/aapt2" link \
  -I "$PLATFORM_JAR" \
  --manifest "$ROOT_DIR/android/app/src/main/AndroidManifest.xml" \
  -A "$ROOT_DIR/android/app/src/main/assets" \
  --java "$WORK_DIR/gen" \
  -o "$WORK_DIR/app-unaligned.apk" \
  "$WORK_DIR/res-flat/resources.zip"

echo "[4/6] Compiling Java sources & generating DEX bytecode..."
JAVA_FILES=()
while IFS= read -r -d '' java_file; do
  JAVA_FILES+=("$java_file")
done < <(find "$WORK_DIR/gen" "$ROOT_DIR/android/app/src/main/java" -type f -name "*.java" -print0)

if [ "${#JAVA_FILES[@]}" -eq 0 ]; then
  echo "ERROR: No .java source files found to compile" >&2
  exit 1
fi

"$JDK_BIN/javac" \
  --release 11 \
  -classpath "$PLATFORM_JAR" \
  -d "$WORK_DIR/obj" \
  "${JAVA_FILES[@]}"

CLASS_FILES=()
while IFS= read -r -d '' class_file; do
  CLASS_FILES+=("$class_file")
done < <(find "$WORK_DIR/obj" -type f -name "*.class" -print0)

if [ "${#CLASS_FILES[@]}" -eq 0 ]; then
  echo "ERROR: No compiled .class files found under $WORK_DIR/obj" >&2
  exit 1
fi

D8_ARGS=(--min-api 24 --lib "$PLATFORM_JAR" --output "$WORK_DIR/dex")
if [ "$BUILD_TYPE" = "release" ]; then
  D8_ARGS=(--release "${D8_ARGS[@]}")
fi

"$BUILD_TOOLS_DIR/d8" "${D8_ARGS[@]}" "${CLASS_FILES[@]}"

echo "[5/6] Packaging DEX files & running zipalign..."
DEX_FILES=()
while IFS= read -r -d '' dex_file; do
  DEX_FILES+=("$(basename "$dex_file")")
done < <(find "$WORK_DIR/dex" -maxdepth 1 -type f -name "*.dex" -print0)

if [ "${#DEX_FILES[@]}" -eq 0 ]; then
  echo "ERROR: No .dex files generated under $WORK_DIR/dex" >&2
  exit 1
fi

(cd "$WORK_DIR/dex" && "$JDK_BIN/jar" uf "$WORK_DIR/app-unaligned.apk" "${DEX_FILES[@]}")
"$BUILD_TOOLS_DIR/zipalign" -f -p 4 "$WORK_DIR/app-unaligned.apk" "$WORK_DIR/app-aligned.apk"

if [ "$BUILD_TYPE" = "release" ]; then
  echo "[6/6] Signing release APK..."
  KEYSTORE="${KEYSTORE_PATH:-$ROOT_DIR/android/release.keystore}"
  KEY_ALIAS="${KEY_ALIAS:-freekickrelease}"
  KEY_STORE_PASS="${KEYSTORE_PASSWORD:-freekickrelease}"
  KEY_PASS="${KEY_PASSWORD:-$KEY_STORE_PASS}"
  OUT_APK="${OUT_APK:-$ROOT_DIR/dist-apk/FreeKickLegends-release.apk}"
  KEY_DNAME="CN=FreeKickLegends,O=Release,C=US"
else
  echo "[6/6] Signing debug APK..."
  KEYSTORE="${KEYSTORE_PATH:-$ROOT_DIR/android/debug.keystore}"
  KEY_ALIAS="${KEY_ALIAS:-androiddebugkey}"
  KEY_STORE_PASS="${KEYSTORE_PASSWORD:-android}"
  KEY_PASS="${KEY_PASSWORD:-android}"
  OUT_APK="${OUT_APK:-$ROOT_DIR/dist-apk/FreeKickLegends-debug.apk}"
  KEY_DNAME="CN=FreeKickLegends,O=Debug,C=US"
fi

if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  "$JDK_BIN/keytool" -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass "$KEY_STORE_PASS" \
    -alias "$KEY_ALIAS" \
    -keypass "$KEY_PASS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "$KEY_DNAME"
fi

"$BUILD_TOOLS_DIR/apksigner" sign \
  --min-sdk-version 24 \
  --ks "$KEYSTORE" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "pass:$KEY_STORE_PASS" \
  --key-pass "pass:$KEY_PASS" \
  --out "$OUT_APK" \
  "$WORK_DIR/app-aligned.apk"

"$BUILD_TOOLS_DIR/zipalign" -c 4 "$OUT_APK"
"$BUILD_TOOLS_DIR/apksigner" verify "$OUT_APK"
echo "SUCCESS: Built signed $BUILD_TYPE APK at $OUT_APK"

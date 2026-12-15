const { withAppBuildGradle } = require('expo/config-plugins');

/**
 * Release signing for the standalone APK.
 *
 * The Expo template signs `release` builds with the debug keystore. This
 * plugin inserts an `upload` signing config and retargets release builds
 * at it, fail-closed on both axes:
 *
 *  - Credentials: `assembleRelease` fails with a clear error when the
 *    MYAPP_UPLOAD_* properties are absent (they live in
 *    ~/.gradle/gradle.properties — never committed). Debug builds keep
 *    working without release credentials because the upload config is
 *    evaluated lazily and the credential check gates only the release
 *    task.
 *  - Template drift: every substitution is validated. If the generated
 *    build.gradle does not match the expected shape — or a partial
 *    previous injection is detected — the plugin throws instead of
 *    silently leaving release signed with the debug keystore.
 *
 * See docs/standalone-build.md.
 */

const UPLOAD_BLOCK = `        upload {
            if (project.hasProperty('MYAPP_UPLOAD_STORE_FILE')) {
                storeFile file(MYAPP_UPLOAD_STORE_FILE)
                storePassword MYAPP_UPLOAD_STORE_PASSWORD
                keyAlias MYAPP_UPLOAD_KEY_ALIAS
                keyPassword MYAPP_UPLOAD_KEY_PASSWORD
            }
        }
`;

const RELEASE_GATE = `
// with-release-signing: fail closed when release credentials are absent
gradle.taskGraph.whenReady { graph ->
    if (graph.allTasks.any { it.name == 'assembleRelease' } &&
        !project.hasProperty('MYAPP_UPLOAD_STORE_FILE')) {
        throw new GradleException(
            'Release build requires the RecipMe upload keystore. ' +
            'Set MYAPP_UPLOAD_* properties in ~/.gradle/gradle.properties ' +
            '(see docs/standalone-build.md).')
    }
}
`;

const DEBUG_IN_RELEASE = /release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.debug/;
const UPLOAD_IN_RELEASE = /release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.upload/;

function fail(message) {
  throw new Error(
    `with-release-signing: ${message} — aborting prebuild instead of shipping a debug-signed release`,
  );
}

/**
 * Pure transformation of app/build.gradle contents. Exported for tests.
 * Returns the new contents; throws on any incompatible or partial state.
 */
function applyReleaseSigning(contents) {
  if (contents.includes('signingConfigs.upload')) {
    // Previously applied — validate the full invariants, stay idempotent.
    if (!UPLOAD_IN_RELEASE.test(contents)) {
      fail('upload signing config exists but release does not reference it');
    }
    if (!contents.includes('MYAPP_UPLOAD_STORE_FILE')) {
      fail('upload signing config exists but credentials gate is missing');
    }
    return contents;
  }
  if (contents.includes('MYAPP_UPLOAD_STORE_FILE')) {
    fail(
      'found MYAPP_UPLOAD_* markers without a complete upload config — refusing to continue on a partially patched build.gradle',
    );
  }
  if (!/signingConfigs\s*\{[\s\S]*?debug\s*\{[\s\S]*?\}/.test(contents)) {
    fail('could not locate the signingConfigs debug block in app/build.gradle');
  }

  const withUpload = contents.replace(
    /(signingConfigs\s*\{[^{}]*debug\s*\{[^{}]*\})/,
    `$1\n${UPLOAD_BLOCK}`,
  );
  if (withUpload === contents) {
    fail('could not insert the upload signing config');
  }

  const swapped = withUpload.replace(
    /(release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.)debug/,
    '$1upload',
  );
  if (swapped === withUpload || DEBUG_IN_RELEASE.test(swapped)) {
    fail('could not retarget the release signingConfig to upload');
  }
  if (!UPLOAD_IN_RELEASE.test(swapped)) {
    fail('release signingConfig retarget did not produce signingConfigs.upload');
  }
  return swapped + RELEASE_GATE;
}

function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    cfg.modResults.contents = applyReleaseSigning(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = withReleaseSigning;
module.exports.applyReleaseSigning = applyReleaseSigning;

const { withAppBuildGradle } = require('expo/config-plugins');

/**
 * Release signing for the standalone APK.
 *
 * The Expo template signs `release` builds with the debug keystore. This
 * plugin inserts an `upload` signing config that reads the internal
 * RecipMe keystore from project properties, and points release builds at
 * it when the properties exist — falling back to the debug config when
 * they do not (e.g. CI machines without credentials).
 *
 * The properties themselves live in ~/.gradle/gradle.properties on the
 * build machine — never committed. See docs/standalone-build.md.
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

function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes('MYAPP_UPLOAD_STORE_FILE')) {
      contents = contents.replace(
        /(signingConfigs\s*\{\s*debug\s*\{[^}]*\}\s*)/,
        `$1${UPLOAD_BLOCK}`,
      );
      contents = contents.replace(
        /(release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
        `$1signingConfig (project.hasProperty('MYAPP_UPLOAD_STORE_FILE') ? signingConfigs.upload : signingConfigs.debug)`,
      );
      cfg.modResults.contents = contents;
    }
    return cfg;
  });
}

module.exports = withReleaseSigning;

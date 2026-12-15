const { applyReleaseSigning } = require('../with-release-signing');

// Shape matching the Expo/RN app/build.gradle template (prebuild output).
const TEMPLATE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution! In production, you need to generate your own keystore file.
            signingConfig signingConfigs.debug
            shrinkResources false
            minifyEnabled true
        }
    }
}
`;

describe('applyReleaseSigning', () => {
  it('inserts the upload config, retargets release and appends the gate', () => {
    const out = applyReleaseSigning(TEMPLATE);
    expect(out).toContain('upload {');
    expect(out).toContain('MYAPP_UPLOAD_STORE_FILE');
    expect(out).toMatch(/release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.upload/);
    expect(out).toContain("it.name == 'assembleRelease'");
    // release must never keep the debug signing config
    expect(out).not.toMatch(/release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.debug/);
  });

  it('keeps the debug build type on the debug keystore', () => {
    const out = applyReleaseSigning(TEMPLATE);
    expect(out).toMatch(/debug\s*\{\s*signingConfig\s+signingConfigs\.debug/);
  });

  it('is idempotent across repeated prebuilds', () => {
    const once = applyReleaseSigning(TEMPLATE);
    expect(applyReleaseSigning(once)).toBe(once);
  });

  it('throws when MYAPP_UPLOAD_* markers exist without a complete config', () => {
    const partial = TEMPLATE.replace(
      'android {',
      'android {\n    // leftover: MYAPP_UPLOAD_STORE_FILE',
    );
    expect(() => applyReleaseSigning(partial)).toThrow(/with-release-signing/);
  });

  it('throws when upload exists but release still points at debug', () => {
    const drift = TEMPLATE.replace(
      'release {',
      'staging {\n            signingConfig signingConfigs.upload\n        }\n        release {',
    );
    expect(() => applyReleaseSigning(drift)).toThrow(/with-release-signing/);
  });

  it('throws when the signingConfigs debug block cannot be located', () => {
    const mutated = TEMPLATE.replace(
      /signingConfigs\s*\{[\s\S]*?debug\s*\{[\s\S]*?\}/,
      'signingConfigs { }',
    );
    expect(() => applyReleaseSigning(mutated)).toThrow(/with-release-signing/);
  });

  it('throws when release cannot be retargeted to upload', () => {
    const noRelease = TEMPLATE.replace(/release\s*\{[\s\S]*?\}/, 'release { }');
    expect(() => applyReleaseSigning(noRelease)).toThrow(/with-release-signing/);
  });
});

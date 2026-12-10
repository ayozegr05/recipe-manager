// Static image assets bundled by Metro — the import resolves to the
// asset's ImageSourcePropType descriptor. Kept import-free on purpose:
// a top-level import would make this a module and the wildcard
// declarations below would stop applying globally.
declare module '*.jpg' {
  const value: import('react-native').ImageSourcePropType;
  export default value;
}

declare module '*.jpeg' {
  const value: import('react-native').ImageSourcePropType;
  export default value;
}

declare module '*.png' {
  const value: import('react-native').ImageSourcePropType;
  export default value;
}

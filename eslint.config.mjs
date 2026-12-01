// Root ESLint config: covers only the repo-level scripts in scripts/. The Worker
// and SPA have their own, much stricter config in worker/eslint.config.js (ESLint
// uses the nearest config file, so nothing under worker/ reads this one), and the
// Android project is not JavaScript. No imports on purpose: the root package
// declares no ESLint plugins, and these scripts are small Node programs.
export default [
  { ignores: ["worker/**", "android/**", "node_modules/**"] },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { console: "readonly", process: "readonly" },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "no-undef": "error",
      "no-unused-vars": "error",
      "no-var": "error",
      "prefer-const": "error",
      eqeqeq: "error",
    },
  },
];

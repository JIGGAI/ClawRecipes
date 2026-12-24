import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "sonarjs/no-os-command-from-path": "off",
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { ecmaVersion: 2022, sourceType: "module" },
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      complexity: ["warn", { max: 15 }],
      "max-lines-per-function": ["warn", { max: 80, skipBlankLines: true, skipComments: true }],
      "max-params": ["warn", { max: 6 }],
    },
  },
  {
    files: ["index.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      complexity: "off",
      "max-lines-per-function": "off",
      "max-params": "off",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // Retain the independent QA fixture byte-for-byte, including its unused
    // create receipt named c. No source rules or test assertions are relaxed.
    files: ["tests/qa-followup-service.test.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { varsIgnorePattern: "^c$" }],
    },
  }
);

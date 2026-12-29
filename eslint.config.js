import stylistic from "@stylistic/eslint-plugin";
import babelParser from "@babel/eslint-parser";

const styleRules = {
  "@stylistic/no-multiple-empty-lines": ["error", { max: 1, maxBOF: 0, maxEOF: 0 }],
  "@stylistic/padded-blocks": ["error", "never"],
  "@stylistic/spaced-comment": ["error", "always", { markers: ["/"] }],
  "@stylistic/brace-style": ["error", "1tbs", { allowSingleLine: true }],
  "@stylistic/space-before-blocks": ["error", "always"],
  "@stylistic/keyword-spacing": ["error", { before: true, after: true }],
  "@stylistic/space-infix-ops": ["error"],
  "@stylistic/comma-spacing": ["error", { before: false, after: true }],
  "@stylistic/comma-dangle": ["error", "always-multiline"],
  "@stylistic/quotes": ["error", "double", { avoidEscape: true }],
  "@stylistic/eol-last": ["error", "always"],
  "@stylistic/no-trailing-spaces": ["error"],
  "@stylistic/no-tabs": ["error"],
  "@stylistic/linebreak-style": ["error", "unix"],
  "@stylistic/padding-line-between-statements": [
    "error",
    { blankLine: "always", prev: "import", next: "*" },
    { blankLine: "any", prev: "import", next: "import" },
    { blankLine: "always", prev: "directive", next: "*" },
    { blankLine: "any", prev: "directive", next: "directive" },
    { blankLine: "always", prev: "function", next: "*" },
    { blankLine: "always", prev: "*", next: "function" },
  ],
};

// typescript-eslint 当前不支持仓库使用的 TypeScript 7，暂用 Babel 解析 TS 语法。
const tsLanguageOptions = {
  parser: babelParser,
  parserOptions: {
    requireConfigFile: false,
    ecmaVersion: "latest",
    sourceType: "module",
    babelOptions: {
      presets: ["@babel/preset-typescript"],
    },
  },
};

export default [
  {
    ignores: ["node_modules/**", "local/**"],
  },
  {
    files: ["**/*.ts"],
    languageOptions: tsLanguageOptions,
    plugins: { "@stylistic": stylistic },
    rules: {
      ...styleRules,
      "@stylistic/semi": ["error", "never"],
    },
  },
  {
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    plugins: { "@stylistic": stylistic },
    rules: {
      ...styleRules,
      "@stylistic/semi": ["error", "always"],
    },
  },
];

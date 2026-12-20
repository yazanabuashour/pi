import policy from "@yazanabuashour/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [policy],
  rules: {
    "project/no-global-process-runtime": [
      "error",
      {
        allowFiles: ["extensions/background-terminals/src/manager-process.ts"],
      },
    ],
  },
});

import {
  getMarkdownTheme,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { BackgroundTerminalDetailsSchema } from "./domain.ts";
import { sanitizeOneLine, sanitizeText } from "./ui/output-view.ts";

const ResultDetails = Type.Partial(
  Type.Pick(BackgroundTerminalDetailsSchema, [
    "status",
    "cleanupIncomplete",
    "signal",
    "exitCode",
    "id",
    "title",
  ]),
);

const TextContent = Type.String();

export function registerResultRenderer(pi: ExtensionAPI) {
  pi.registerMessageRenderer(
    "background-terminal-result",
    (message, { expanded }, theme) => {
      const details = Check(ResultDetails, message.details)
        ? message.details
        : undefined;

      const status = details?.status;
      const incomplete = details?.cleanupIncomplete;
      const failed = status === "failed";
      const killed = status === "killed";

      const icon = incomplete
        ? theme.fg("warning", "■")
        : failed
          ? theme.fg("error", "x")
          : killed
            ? theme.fg("muted", "■")
            : theme.fg("success", "■");

      const signal = sanitizeOneLine(details?.signal ?? "");
      const exitCode = details?.exitCode;

      const how = incomplete
        ? `cleanup incomplete · ${status === "running" ? "exit unobserved" : signal || `exit ${exitCode ?? "?"}`}`
        : killed
          ? "killed"
          : signal || `exit ${exitCode ?? "?"}`;

      const id = sanitizeOneLine(details?.id ?? "?");
      const title = sanitizeOneLine(details?.title ?? "");

      const header =
        `${icon} ` +
        theme.fg("accent", theme.bold(`terminal ${id}`)) +
        theme.fg("muted", ` · ${title} · ${how}`);

      const content = Check(TextContent, message.content)
        ? message.content
        : "";

      const body = sanitizeText(content.split("\n").slice(1).join("\n").trim());

      if (expanded) {
        const markdown = new Markdown(body, 0, 0, getMarkdownTheme());
        const container = new Text(header, 0, 0);

        return {
          render: (width: number) => [
            ...container.render(width),
            ...markdown.render(width),
          ],
          invalidate: () => {
            container.invalidate();
            markdown.invalidate();
          },
        };
      }

      const lines = body.split("\n");
      let text = header;

      for (const line of lines.slice(0, 8)) {
        text += `\n${theme.fg("toolOutput", line)}`;
      }

      if (lines.length > 8) {
        text += `\n${theme.fg("dim", "... (ctrl+o to expand)")}`;
      }

      return new Text(text, 0, 0);
    },
  );
}

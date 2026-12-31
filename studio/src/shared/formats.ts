// What kind of text a file holds, by its name: how an output's main file is shown (§58.6). Agents write text files only.

export type Format = "markdown" | "csv" | "json" | "python" | "text";

export const formatOf = (path: string | null | undefined): Format => {
  const extension = /\.([a-z0-9]+)$/i.exec(path ?? "")?.[1]?.toLowerCase();
  return extension === "md" || extension === "markdown" ? "markdown" : extension === "csv" ? "csv" : extension === "json" ? "json" : extension === "py" ? "python" : "text";
};

/** The format as a reader names it. */
export const FORMAT_NAMES: Record<Format, string> = { markdown: "Markdown", csv: "CSV", json: "JSON", python: "Python", text: "Text" };

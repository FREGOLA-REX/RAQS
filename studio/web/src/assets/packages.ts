// Files the user imports or exports by hand: read as base64 for the engine, saved from the engine's base64.

import { request } from "../api.ts";

export type PackageFile = { filename: string; mime: string; data: string };

function encoded(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** A picked file as the engine reads it. */
export async function upload(file: File): Promise<{ filename: string; data: string }> {
  return { filename: file.name, data: encoded(new Uint8Array(await file.arrayBuffer())) };
}

/** Save an exported package with its own name. */
export function save(file: PackageFile): void {
  const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
  link.download = file.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** A skill the user writes by hand, as the SKILL.md the engine imports. */
export function skillFile(name: string, when: string, body: string): { filename: string; data: string } {
  const text = `---\nname: ${name.trim()}\ndescription: ${when.trim()}\n---\n\n${body.trim()}\n`;
  return { filename: "SKILL.md", data: encoded(new TextEncoder().encode(text)) };
}

export const exportSkill = async (id: string) => save(await request<PackageFile>("GET", `/api/packages/skills/${encodeURIComponent(id)}`));

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const TYPES: Record<string, { mime: string; magic: number[] }> = {
  pdf: { mime: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  jpg: { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  jpeg: { mime: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  png: { mime: "image/png", magic: [0x89, 0x50, 0x4e, 0x47] },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: ZIP },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    magic: ZIP,
  },
  zip: { mime: "application/zip", magic: ZIP },
};

/** The type comes from the extension, never from what the browser claims. */
export const fileType = (name: string) => TYPES[name.split(".").pop()?.toLowerCase() ?? ""];

/** The first bytes must match the extension. */
export function contentMatches(name: string, head: Buffer) {
  const type = fileType(name);
  return Boolean(type?.magic.every((byte, i) => head[i] === byte));
}

export const safeName = (name: string) =>
  name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(-80) || "file";

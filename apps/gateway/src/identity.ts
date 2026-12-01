const encoder = new TextEncoder();

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomCredential(kind: "pair" | "device") {
  const prefix = kind === "pair" ? "knp_" : "knd_";
  const length = kind === "pair" ? 16 : 32;
  return prefix + hex(crypto.getRandomValues(new Uint8Array(length)));
}

export async function hashCredential(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

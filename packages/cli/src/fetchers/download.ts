import { CliUsageError } from "../config.js";

/** Reads a response body, stopping as soon as it passes `maxBytes` (a server can omit or lie about content-length). */
export async function readBodyCapped(response: Response, maxBytes: number, what: string): Promise<Buffer> {
  const tooLarge = (): CliUsageError => new CliUsageError(`${what} exceeds the maximum allowed size (${maxBytes} bytes).`);
  if (Number(response.headers.get("content-length") ?? "0") > maxBytes) throw tooLarge();
  if (!response.body) return Buffer.from(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Limita trabalho pesado sem criar uma fila ilimitada de Promises. */
export class WorkLimit {
  private active = 0;
  private refused = 0;
  private readonly limit: number;
  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Limite inválido");
    this.limit = limit;
  }
  acquire(): (() => void) | null {
    if (this.active >= this.limit) { this.refused++; return null; }
    this.active++;
    let released = false;
    return () => { if (!released) { released = true; this.active--; } };
  }
  stats() { return { active: this.active, limit: this.limit, refused: this.refused }; }
}

/** Lê apenas até o limite, inclusive quando o servidor não informa Content-Length. */
export async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (!response.ok || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || declared > maxBytes || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Arquivo indisponível ou acima do limite permitido.");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("O arquivo ultrapassa o limite permitido.");
      if (value.byteLength) chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
}

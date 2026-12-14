/**
 * Decryption needs contiguous ciphertext. Bound the buffer even if the CDN
 * omits Content-Length or reports fewer bytes than the stream contains.
 * Return null for oversize media; let transport failures propagate for retry.
 */
export async function readMediaBody(resp: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(resp.headers.get("content-length"));
  if (declared > limit) {
    void resp.body?.cancel().catch(() => {});
    return null;
  }

  let bytes = new Uint8Array(0);
  const reader = resp.body?.getReader();
  if (!reader) return bytes;
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, used);
      const end = used + value.byteLength;
      if (end > limit) {
        // Cancellation is best effort. A failed cancel must not trigger a retry.
        void reader.cancel().catch(() => {});
        return null;
      }
      if (end > bytes.length) {
        const hint = Number.isSafeInteger(declared) ? declared : 0;
        const next = new Uint8Array(Math.min(limit, Math.max(end, hint, bytes.length * 2)));
        next.set(bytes.subarray(0, used));
        bytes = next;
      }
      bytes.set(value, used);
      used = end;
    }
  } finally {
    reader.releaseLock();
  }
}

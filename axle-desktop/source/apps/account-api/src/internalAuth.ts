// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

/** Constant-time shared-token check for internal worker-to-worker routes. */
export async function matchesInternalToken(request: Request, expected: string): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  const presented = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? "";
  if (!presented || !expected) return false;
  const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
  const a = Buffer.from(digest(presented), "hex");
  const b = Buffer.from(digest(expected), "hex");
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
}

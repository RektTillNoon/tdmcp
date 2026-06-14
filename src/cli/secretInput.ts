function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

export async function readTrimmedSecretFromStdin(
  stream: NodeJS.ReadableStream,
  flagName: string,
): Promise<string> {
  const secret = (await readAll(stream)).trim();
  if (!secret) throw new Error(`${flagName} received an empty token.`);
  return secret;
}

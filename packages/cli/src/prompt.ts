import { createInterface } from "node:readline";

/** Ask for a secret without echoing it. */
export function promptHidden(question: string, output: NodeJS.WriteStream = process.stdout): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    const writer = rl as unknown as { _writeToOutput: (s: string) => void };
    let asked = false;
    writer._writeToOutput = (s: string) => {
      if (!asked) {
        output.write(s);
        asked = true;
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      output.write("\n");
      resolve(answer.trim());
    });
  });
}

/** Read all of stdin (for --token-stdin). */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

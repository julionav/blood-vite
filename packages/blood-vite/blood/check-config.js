// Does a config file load? The native server asks before it gives a running project to Node, because
// Vite keeps its old server when the new config throws.
//   node check-config.js <mode> <root> <file or "">
import { loadConfigFromFile } from "../dist/node/index.js";

const [mode, root, file] = process.argv.slice(2);
process.env.NODE_ENV ||= "development";
try {
  await loadConfigFromFile({ command: "serve", mode, isSsrBuild: false, isPreview: false }, file || undefined, root, "silent");
  process.exit(0);
} catch (error) {
  // What Vite says of it
  console.error(String(error?.message));
  process.exit(3);
}

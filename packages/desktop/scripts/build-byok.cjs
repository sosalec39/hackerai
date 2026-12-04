const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const folder = path.resolve(__dirname, "../byok");
const source = fs.readFileSync(
  path.resolve(__dirname, "../../../lib/system-prompt.ts"),
  "utf8",
);
const sections = [];
const base = source.match(/const basePrompt = (`[\s\S]*?`);/);
if (!base) throw new Error("Upstream basePrompt changed");
sections.push(vm.runInNewContext(base[1], { agentInstructions: "" }));
for (const name of [
  "LANGUAGE_SECTION",
  "GENERAL_RESPONSE_SECTION",
  "RESPONSE_STYLE_SECTION",
  "EVIDENCE_AND_INFERENCE_SECTION",
]) {
  const found = source.match(
    new RegExp(`const ${name} = (\x60[\\s\\S]*?\x60);`),
  );
  if (!found) throw new Error(`Upstream section changed: ${name}`);
  sections.push(vm.runInNewContext(found[1]));
}
// Cloud tools and hosted account claims do not apply to this standalone build.
sections.push(
  "This is the standalone BYOK desktop edition. You have no terminal, web-search or file-editing tools. Do not claim to execute actions. Answer using the conversation and any text the user supplies.",
);
fs.writeFileSync(
  path.join(folder, "default-prompt.mjs"),
  `export default ${JSON.stringify(sections.join("\n\n"))};\n`,
);
console.log(
  "Prepared embedded BYOK frontend using upstream HackerAI prompt sections.",
);

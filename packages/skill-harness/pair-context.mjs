// Loaded explicitly in a no-tools paired test process only. Pi adds a workspace
// section even to a custom prompt. Supply the exact two arguments as one opaque
// system message, without reading the workspace or the operator's profile.
export default function trialContext(pi) {
  const args = process.argv.slice(2);
  const first = args.indexOf("--system-prompt");
  const extra = args.indexOf("--append-system-prompt");
  if (first < 0 || extra < 0 || !args[first + 1] || !args[extra + 1] ||
      !["--no-session", "--no-tools", "--no-extensions", "--no-context-files", "--no-mcp", "--no-skills"].every(flag => args.includes(flag))) {
    throw new Error("Expected a single isolated evaluation");
  }
  const systemPrompt = args[first + 1] + "\n\n" + args[extra + 1];
  pi.on("before_agent_start", () => ({ systemPrompt }));
}

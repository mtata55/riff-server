#!/usr/bin/env node

// Hook script: blocks open_discussion and reply MCP calls
// until the user reviews the content in the terminal.
//
// Reads tool input JSON from stdin (provided by Claude Code hooks).
// Exit 0 = allow, exit 1 = block.

const { createInterface } = require("readline");
const fs = require("fs");

const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const input = JSON.parse(Buffer.concat(chunks).toString());
  const toolName = input.tool_name;
  const params = input.tool_input;

  // Format the review prompt
  const lines = ["\n\x1b[1;33m── Discussion Review ──\x1b[0m\n"];

  if (toolName.endsWith("open_discussion")) {
    lines.push(`\x1b[1mTopic:\x1b[0m  ${params.topic}`);
    if (params.heading) lines.push(`\x1b[1mSection:\x1b[0m ${params.heading}`);
    lines.push(`\x1b[1mBody:\x1b[0m\n${params.body}`);
  } else if (toolName.endsWith("reply")) {
    lines.push(`\x1b[1mDiscussion:\x1b[0m ${params.discussionId}`);
    lines.push(`\x1b[1mReply:\x1b[0m\n${params.body}`);
  }

  lines.push("\n\x1b[1;33m───────────────────────\x1b[0m");

  process.stderr.write(lines.join("\n") + "\n");

  // stdin is already EOF from the pipe, so we open /dev/tty directly
  const ttyIn = fs.createReadStream("/dev/tty", { encoding: "utf8" });
  const rl = createInterface({ input: ttyIn, output: process.stderr });

  rl.question("\x1b[1mPost this? [y/N]: \x1b[0m", (answer) => {
    rl.close();
    ttyIn.destroy();

    if (answer.trim().toLowerCase() === "y") {
      process.exit(0);
    } else {
      process.stderr.write("\x1b[31mBlocked.\x1b[0m Discussion was not posted.\n");
      process.exit(1);
    }
  });
});

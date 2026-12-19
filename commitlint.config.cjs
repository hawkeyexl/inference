module.exports = {
  extends: ["@commitlint/config-conventional"],
  // Skip commits that automated tooling writes (ADR 01022, as Doc Detective does):
  // semantic-release's chore(release) commit embeds the whole changelog, and
  // Dependabot's bodies carry long compare links.
  ignores: [
    (message) => /^chore\(release\): /.test(message),
    // `Signed-off-by` is a footer line, so match anywhere in the message.
    (message) => /Signed-off-by: dependabot\[bot\]/.test(message),
  ],
  // Line wrapping isn't enforced in the body or footer. Their content still
  // counts: a `BREAKING CHANGE:` footer cuts a major release.
  rules: {
    "body-max-line-length": [0, "always", 100],
    "footer-max-line-length": [0, "always", 100],
  },
};

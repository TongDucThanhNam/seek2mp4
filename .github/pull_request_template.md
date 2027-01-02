<!-- One change per pull request. A security fix does not start here: report it privately first (SECURITY.md). -->

**Before:**

**After:**

**How:**

## Tests

<!-- What you ran and on which machine. CI has no GPU: for the GPU path, say where `npm test` passed. For speed, the command and the time before and after. -->

## Rules

<!-- docs/security-standard.md has the reasons. "PR rules" checks the first three. -->

- [ ] No program, library or archive is added. CI builds binaries from source.
- [ ] No new dependency and no install script, or the reason is above.
- [ ] No command in the code or the docs downloads something and runs it unchecked.
- [ ] If this opens files, listens on a port, starts a program or passes page content to Node.js: what a hostile page or file could do with it is said above.
- [ ] I read every line I am sending, also those an AI wrote.

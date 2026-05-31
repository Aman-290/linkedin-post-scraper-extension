# Contributing

Thanks for helping improve LinkedIn Post Scraper Chrome Extension.

## Development Setup

1. Fork and clone the repository.
2. Open Chrome and go to `chrome://extensions`.
3. Enable Developer mode.
4. Click Load unpacked and select the repository folder.
5. Make changes, reload the extension, and test against a small queue first.

No build step is required.

## Before Opening a Pull Request

- Run JavaScript syntax checks:

```powershell
node --check .\background.js
node --check .\contentScript.js
node --check .\popup.js
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest ok')"
```

- Test at least one personal profile and one company page if your change touches scraping logic.
- Keep changes focused and avoid unrelated formatting churn.
- Update README documentation for user-visible behavior changes.

## Good Contributions

- More resilient LinkedIn selectors.
- Better CSV/JSON exports.
- UI improvements that preserve the existing workflow.
- Clear bug reports with profile/page type, stop reason, and sanitized DOM snippets.
- Tests for URL normalization and CSV generation.

## Responsible Use

Do not contribute features that bypass access controls, collect private data, evade authentication, spam LinkedIn, or infer sensitive personal traits.
